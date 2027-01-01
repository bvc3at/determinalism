import { execFile, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, readFileSync } from "node:fs";
import { access, readdir, readFile, readlink, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { SetupError } from "./errors.ts";

const run = promisify(execFile);

/** Time between SIGTERM and SIGKILL, and time to wait for the exit after SIGKILL. */
const TERMINATE_GRACE_MS = 2_000;
/** Time to wait for output pipes after the agent and its children are gone. */
const DRAIN_MS = 2_000;
/** How often the processes of a launch get SIGKILL before they count as survivors. */
const MAX_KILLS = 5;
/** Time limit for a list of the processes. */
const LIST_TIMEOUT_MS = 5_000;
/** Time limit for the check of single processes that a list left uncertain. */
const INSPECT_TIMEOUT_MS = 1_000;
/** How long all checks of one operation together may block this program. Only the tool of macOS needs time. */
const CHECK_BUDGET_MS = 2_000;
const VERSION_TIMEOUT_MS = 15_000;
/** Largest delay that Node.js timers support. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/**
 * Environment variable with a new random value for every launch. Children inherit it, so it can prove that a process
 * comes from this launch after its parent ended. Another launch in the same sandbox has another value.
 */
const LAUNCH_ID = "DETERMINALISM_LAUNCH_ID";

/** Adds a new identity to the environment of a launch. It replaces one that the caller set. */
export function identifyLaunch(env: Readonly<Record<string, string>>): {
  env: Record<string, string>;
  launchId: string;
} {
  const launchId = randomUUID();
  return { env: { ...env, [LAUNCH_ID]: launchId }, launchId };
}

export function checkTimeout(timeoutMs: number): void {
  if (Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= MAX_TIMEOUT_MS) return;
  throw new SetupError(`"timeoutMs" must be an integer from 1 to ${MAX_TIMEOUT_MS}.`);
}

export interface ProcessOptions {
  command: string;
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  timeoutMs: number;
  /**
   * Processes that work inside this directory can belong to the run. They are stopped when something proves it, and
   * reported otherwise. Leave it out when another program also starts processes there.
   */
  sandboxRoot?: string;
  /** "inherit" connects the command to the streams of the caller. Default: "capture". */
  output?: "capture" | "inherit";
  /** Time between the first signal and SIGKILL. Default: 2 seconds. */
  graceMs?: number;
  /** Stops the command early. The reason of the abort is the signal to send. */
  interrupt?: AbortSignal;
}

export interface ProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  /** The command was still running when `interrupt` was aborted. */
  interrupted: boolean;
  /** Empty when the command wrote to the streams of the caller. */
  stdout: string;
  stderr: string;
  durationMs: number;
  /** Processes of this run that survived SIGKILL. Normally empty. */
  survivors: number[];
  /** Why it is not certain that nothing of this run is left. Some of its processes may still be alive. */
  cleanupError: string | undefined;
}

/** Runs a command to completion, timeout or interruption, then removes every process it left behind. */
export async function runProcess(options: ProcessOptions): Promise<ProcessResult> {
  const { sandboxRoot, interrupt, graceMs = TERMINATE_GRACE_MS } = options;
  const started = performance.now();
  const { env, launchId } = identifyLaunch(options.env);
  const child = launch({ ...options, env });
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));

  const exited = new Promise<void>((resolve, reject) => {
    child.once("exit", () => resolve());
    child.once("error", (error) => {
      reject(new SetupError(`Cannot start ${options.command}: ${error.message}`));
    });
  });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  // The system can free the ID of a child before Node.js reports its end, so this alone allows no signal. A child
  // without an ID never started.
  const isRunning = () =>
    child.pid !== undefined && child.exitCode === null && child.signalCode === null;
  const tracker = new ProcessTracker({ leader: child.pid, isRunning, sandboxRoot, launchId });
  if (child.pid !== undefined) stopAtExit(tracker);

  try {
    let timedOut = false;
    let interrupted = false;
    const budget = newBudget();
    if (!(await settlesWithin(exited, options.timeoutMs, interrupt))) {
      interrupted = interrupt?.aborted ?? false;
      timedOut = !interrupted;
      const firstSignal: NodeJS.Signals = interrupted ? interrupt!.reason : "SIGTERM";
      // Agents run commands in separate sessions. Record them before their parent disappears. The agent must be
      // stopped even when its processes cannot be listed.
      await tracker.track(budget);
      if (isRunning()) tracker.signalGroup(firstSignal, budget);
      // A command that starts processes elsewhere gets the chance to stop them in order.
      if (sandboxRoot !== undefined) tracker.signalListed("SIGTERM", budget);
      if (!(await settlesWithin(exited, graceMs))) {
        if (isRunning()) tracker.signalGroup("SIGKILL", budget);
        await settlesWithin(exited, TERMINATE_GRACE_MS);
      }
    }
    const durationMs = Math.round(performance.now() - started);
    const { survivors, reasons } = await tracker.stop(budget);
    // Without a list, the command itself can still be stopped.
    if (!tracker.isListed && isRunning()) tracker.signalGroup("SIGKILL", budget);
    if (!(await settlesWithin(closed, DRAIN_MS))) {
      child.stdout?.destroy();
      child.stderr?.destroy();
    }
    if (isRunning()) {
      // The caller must be able to end, also when nothing could stop the command.
      child.unref();
      if (!survivors.includes(child.pid!))
        reasons.push(`the end of the command ${child.pid} is not known`);
    }
    return {
      exitCode: child.exitCode,
      signal: child.signalCode,
      timedOut,
      interrupted,
      stdout,
      stderr,
      durationMs,
      survivors,
      cleanupError: joinReasons(reasons),
    };
  } finally {
    running.delete(tracker);
  }
}

function launch({ command, args, cwd, env, output = "capture" }: ProcessOptions) {
  try {
    return spawn(command, args, {
      cwd,
      env,
      stdio: output === "inherit" ? "inherit" : ["ignore", "pipe", "pipe"],
      // A new process group, so signals reach the agent's children and not the caller.
      detached: true,
    });
  } catch (error) {
    // For example, arguments that are too long for the system.
    throw new SetupError(`Cannot start ${command}: ${(error as Error).message}`, { cause: error });
  }
}

/** The launches that are not cleaned up yet. */
const running = new Set<ProcessTracker>();
let exitHookInstalled = false;

/** Makes sure that an agent does not outlive a caller that exits or crashes during a run. */
function stopAtExit(tracker: ProcessTracker): void {
  running.add(tracker);
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", () => {
    const budget = newBudget();
    for (const each of running) each.signalGroup("SIGKILL", budget);
  });
}

export interface OwnedProcess {
  /**
   * Remembers the processes of the leader. After its end, their parent does not lead to them any more.
   * Returns false when the system did not list them.
   */
  track(): Promise<boolean>;
  /**
   * Stops at once what the last `track()` found. Without a list, it stops only the group of an agent that the other
   * library has just seen running, and that is still the same process.
   */
  kill(isRunning: boolean): void;
  /** Stops everything that belongs to the process. Explains what it could not stop. Can be repeated then. */
  release(): Promise<string[]>;
}

/**
 * Finds the process with this ID, but only when it leads its own group and works inside the directory. An ID that
 * another library reported can be wrong, or belong to another process by now. Another launch of the run can work in the
 * same sandbox, so a process that can belong to a live launch is never the new launcher. But a launch
 * does not know all its processes. So with a `sandboxRoot`, `directory` is one that nobody else works in, and the process
 * must work exactly there.
 */
export async function findLeader(
  pid: number,
  directory: string,
  sandboxRoot?: string,
): Promise<ProcessInfo | undefined> {
  // A list that lacks information can only miss the process, so the caller then takes no responsibility.
  const processes = await listProcesses(() => {});
  const isThere = (info: LiveProcess) =>
    sandboxRoot === undefined ? isInside(info, directory) : info.cwd === directory;
  const leader = processes.find((info) => info.pid === pid && info.pgid === pid && isThere(info));
  if (!leader) return undefined;
  for (const tracker of running)
    if (await tracker.canOwn(leader, sandboxRoot ?? directory)) return undefined;
  return leader;
}

/**
 * Takes responsibility for a process group that another library started. `findLeader()` must have found its leader.
 * `launchId` is what `identifyLaunch()` gave to the agent.
 */
export function ownProcess(agent: ProcessInfo, sandboxRoot: string, launchId?: string): OwnedProcess {
  const tracker = new ProcessTracker({ leader: agent.pid, agent, sandboxRoot, launchId });
  stopAtExit(tracker);
  let isKilled = false;
  return {
    track: () => tracker.track(),
    kill: (isRunning) => {
      if (tracker.isListed) tracker.kill();
      else if (isRunning && !isKilled) tracker.signalGroup("SIGKILL");
      isKilled = true;
    },
    release: async () => {
      try {
        const { survivors, reasons } = await tracker.stop();
        return describeLeftovers({ survivors, cleanupError: joinReasons(reasons) });
      } finally {
        running.delete(tracker);
      }
    },
  };
}

/** Finds an executable by path or by name on PATH. */
export async function resolveExecutable(nameOrPath: string): Promise<string> {
  const candidates = nameOrPath.includes(sep)
    ? [resolve(nameOrPath)]
    : (process.env.PATH ?? "")
        .split(delimiter)
        .filter((directory) => isAbsolute(directory))
        .map((directory) => join(directory, nameOrPath));
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      if ((await stat(candidate)).isFile()) return candidate;
    } catch {
      // Try the next directory.
    }
  }
  throw new SetupError(
    `Cannot find the executable "${nameOrPath}". Install it, or pass its path in "binary".`,
  );
}

/**
 * Runs `command --version` and returns its trimmed output. Stops everything it started, and explains
 * in `leftovers` what it could not stop.
 */
export async function readVersion(
  command: string,
  cwd: string,
  env: Readonly<Record<string, string>>,
  sandboxRoot: string,
): Promise<{ version: string; leftovers: string[] }> {
  const { exitCode, signal, timedOut, stdout, stderr, ...cleanup } = await runProcess({
    command,
    args: ["--version"],
    cwd,
    env,
    timeoutMs: VERSION_TIMEOUT_MS,
    sandboxRoot,
  });
  const leftovers = describeLeftovers(cleanup);
  if (!timedOut && exitCode === 0) return { version: stdout.trim(), leftovers };
  const reason = timedOut
    ? `it did not exit within ${VERSION_TIMEOUT_MS} ms`
    : signal
      ? `it was stopped by ${signal}`
      : `it exited with code ${exitCode}`;
  const details = [stderr.trim(), ...leftovers];
  throw new SetupError(
    [`"${command} --version" failed: ${reason}.`, ...details].filter((line) => line !== "").join("\n"),
  );
}

function joinReasons(reasons: readonly string[]): string | undefined {
  return reasons.length > 0 ? reasons.join("; ") : undefined;
}

/** Explains which processes of a finished run may still be alive. Normally empty. */
export function describeLeftovers({
  survivors,
  cleanupError,
}: Pick<ProcessResult, "survivors" | "cleanupError">): string[] {
  return [
    ...(survivors.length > 0 ? [`Could not stop the processes ${survivors.join(", ")}.`] : []),
    ...(cleanupError ? [`Could not check for leftover processes: ${cleanupError}`] : []),
  ];
}

export interface ProcessInfo {
  pid: number;
  ppid: number;
  pgid: number;
  /** When it started, in the form of the system. Tells it apart from a later process with the same ID. */
  start: string;
}

/** What the library knows about a launch from the start. */
interface Launch {
  /** ID of the first process and of its group. Undefined when it did not start. */
  leader: number | undefined;
  /** The first process. Left out for a child of this program, which the tracker reads itself. */
  agent?: ProcessInfo;
  /** Tells whether the first process has not ended. Only known for a child of this program. */
  isRunning?: () => boolean;
  sandboxRoot: string | undefined;
  launchId: string | undefined;
}

/**
 * Finds and stops the processes of one launch. An ID is only a number that the system reuses, and other programs can
 * work in the sandbox too. So a process gets a signal only when something proves that it belongs to the launch:
 *
 * - It is in the group, and the group still has a process that was known before, such as the first one.
 * - It was found before, with the same ID, group and start.
 * - It descends from such a process.
 * - It has the ID of the launch in its environment. This proves nothing about the other processes of its group.
 *
 * Processes that only work in the sandbox, or only have the number of the group, are reported.
 */
class ProcessTracker {
  readonly #launch: Launch;
  /** The first process. Undefined when it could not be read at its start. */
  readonly #agent: ProcessInfo | undefined;
  /**
   * The group that may get a signal. Undefined after its last known process ended, because a later group can get the
   * same ID. Its other processes are still reported.
   */
  #group: number | undefined;
  /** Another process had the ID of the first one. Stays, because the group is gone even after the end of that one. */
  #isReused = false;
  /** Every process that was found so far. An entry only helps to find it again, and allows no signal. */
  readonly #known = new Map<string, ProcessInfo>();
  /** What the last list had. Undefined when it failed. */
  #listed: ProcessInfo[] | undefined;
  /** Processes of the last list that work in the sandbox without any proof. */
  #uncertain: number[] = [];
  /** Processes in the sandbox that lost their parent. No later list shows that, and they can leave the sandbox. */
  readonly #uncertainOrphans = new Set<string>();
  /**
   * Why the last failed or incomplete list missed something. Stays after a later success, because the processes that
   * were missed then have no known parent now.
   */
  #problem: string | undefined;
  /** Processes that had the group without any proof. They stay, because a later list can have no trace of the reason. */
  readonly #unprovenMembers = new Set<number>();
  /** Processes outside the sandbox that lost their parent without any proof. They stay for the same reason. */
  readonly #lostChildren = new Set<number>();

  constructor(launch: Launch) {
    this.#launch = launch;
    this.#group = launch.leader;
    // Node.js has not waited for a child that it just started, so nothing else can have its ID now. That is never certain
    // again. A child that cannot be read now gets no signal later.
    this.#agent = launch.agent ?? this.#readChild();
    if (this.#agent) this.#known.set(identityOf(this.#agent), this.#agent);
  }

  #readChild(): ProcessInfo | undefined {
    const { leader } = this.#launch;
    if (leader === undefined) return undefined;
    return readNow([leader], newBudget()).find(
      ({ ppid, pgid }) => ppid === process.pid && pgid === leader,
    );
  }

  /** Tells whether the last list succeeded. */
  get isListed(): boolean {
    return this.#listed !== undefined;
  }

  /**
   * Tells whether this process belongs to the launch. It can have started after the last list, so a launch in the same
   * sandbox looks again. Without a new list that has the process, it can belong to it.
   */
  async canOwn(info: ProcessInfo, sandboxRoot: string): Promise<boolean> {
    if (this.#isKnown(info)) return true;
    if (this.#launch.sandboxRoot !== sandboxRoot) return false;
    try {
      const { processes } = await this.#find(newBudget(), false);
      const isListed = processes.some(
        (now) => identityOf(now) === identityOf(info) && now.pgid === info.pgid,
      );
      return !isListed || this.#isKnown(info);
    } catch {
      return true;
    }
  }

  /**
   * Remembers the processes of the launch. After the end of their parent, nothing leads to them any more. Returns
   * false when the system did not list them.
   */
  async track(budget = newBudget()): Promise<boolean> {
    this.#listed = undefined;
    this.#uncertain = [];
    try {
      const { listed, uncertain } = await this.#find(budget, true);
      this.#listed = listed;
      this.#uncertain = uncertain;
      return true;
    } catch (error) {
      this.#problem = (error as Error).message;
      return false;
    }
  }

  /** Signals each process of the last list that is still the same. */
  signalListed(name: NodeJS.Signals, budget: CheckBudget): void {
    const { leader, isRunning } = this.#launch;
    for (const info of this.#listed ?? []) {
      if (info.pid === leader && isRunning?.() === false) continue;
      // A list takes time, and so do the signals before this one. The ID can belong to another process by now.
      const isSame = readNow([info.pid], budget).some((now) => identityOf(now) === identityOf(info));
      if (isSame) signal(info.pid, name);
    }
  }

  /** Stops what the last list had. The signal to the group also reaches a process that started after the list. */
  kill(budget = newBudget()): void {
    this.signalGroup("SIGKILL", budget);
    this.signalListed("SIGKILL", budget);
  }

  /** Stops everything that belongs to the launch, and tells what may be left. Can be repeated then. */
  async stop(budget = newBudget()): Promise<{ survivors: number[]; reasons: string[] }> {
    // An uncertain process can be about to end, and then there is nothing to report.
    const end = performance.now() + TERMINATE_GRACE_MS;
    let survivors: number[] = [];
    // Repeat, because a process can fork between the scan and the signal.
    for (let kills = 0; await this.track(budget); ) {
      survivors = this.#listed!.map(({ pid }) => pid);
      if (survivors.length > 0) {
        if (kills === MAX_KILLS) break;
        kills += 1;
        this.kill(budget);
      } else if (this.#uncertain.length === 0 || performance.now() >= end) break;
      await delay(50);
    }
    // Without a list, nothing proves which IDs still belong to the launch.
    if (!this.isListed) survivors = [];
    const reasons: string[] = [];
    if (this.#problem !== undefined) reasons.push(this.#problem);
    if (this.#unprovenMembers.size > 0) {
      reasons.push(
        `the processes ${[...this.#unprovenMembers].join(", ")} have the group of the agent, but nothing proves that they belong to it`,
      );
    }
    if (this.#lostChildren.size > 0) {
      reasons.push(
        `the parent of the processes ${[...this.#lostChildren].join(", ")} ended before it was certain that they belong to the agent`,
      );
    }
    if (this.#uncertain.length > 0) {
      reasons.push(
        `the processes ${this.#uncertain.join(", ")} work in the sandbox, but nothing proves that they belong to the agent`,
      );
    }
    return { survivors, reasons };
  }

  /**
   * Signals the group, but only when a process that was known in it is still there. What a list told can be out of date
   * by now. At the end of the caller, nothing can wait for another list, so this reads only the known processes. One
   * that ended or cannot be read proves nothing.
   */
  signalGroup(name: NodeJS.Signals, budget = newBudget()): void {
    if (this.#group === undefined) return;
    // One at a time, because a member that was read before others can have ended when the group gets the signal.
    const isProven = [...this.#known.values()].some(
      ({ pid, pgid }) => pgid === this.#group && this.#hasKnownMember(readNow([pid], budget)),
    );
    if (isProven) signal(-this.#group, name);
  }

  /** Tells whether the group still has a process that was found in it before, so that its ID cannot be reused. */
  #hasKnownMember(processes: readonly ProcessInfo[]): boolean {
    return processes.some((info) => info.pgid === this.#group && this.#isKnown(info));
  }

  #isKnown(info: ProcessInfo): boolean {
    return this.#known.get(identityOf(info))?.pgid === info.pgid;
  }

  /**
   * Lists the live processes of the launch, and those in the sandbox that only could belong to it. `asksSiblings` is false
   * in the answer to a sibling, which must not ask back.
   */
  async #find(
    budget: CheckBudget,
    asksSiblings: boolean,
  ): Promise<{ processes: ProcessInfo[]; listed: ProcessInfo[]; uncertain: number[] }> {
    const { leader, isRunning, sandboxRoot } = this.#launch;
    const wasRunning = isRunning?.();
    let processes = await listProcesses((reason) => (this.#problem = reason));
    const isStillRunning = isRunning?.();
    const hasEndedMeanwhile = wasRunning === true && !isStillRunning;
    // The list has either the end of it or another process.
    if (hasEndedMeanwhile) processes = processes.filter(({ pid }) => pid !== leader);
    // A list reads one process after the other, so it can have a process that ended and others that came later. What
    // was known proves something about the others only when it is still there after the list.
    const agent = this.#agent;
    const isLater = ({ pid, ppid, start }: ProcessInfo) =>
      pid === leader &&
      (isStillRunning === false || (agent ? start !== agent.start : ppid !== process.pid));
    // No new process gets an ID that a group still has. So with a later leader, the group is certainly gone.
    this.#isReused ||=
      processes.some(isLater) || (leader !== undefined && readNow([leader], budget).some(isLater));
    const members = processes.filter((info) => info.pgid === this.#group && this.#isKnown(info));
    const memberIds = members.map(({ pid }) => pid);
    let isUnclear = false;
    const membersNow = readNow(memberIds, budget, () => (isUnclear = true));
    const isProven = !this.#isReused && this.#hasKnownMember(membersNow);

    const owned = new Set<number>();
    /** Their parent, or one above it, belonged to the launch, but it ended before the end of the list. */
    const orphans = new Set<number>();
    const endedIds = new Set([leader, ...[...this.#known.values()].map(({ pid }) => pid)]);
    for (const info of processes) if (this.#isKnown(info)) endedIds.delete(info.pid);
    const children = processes.filter(({ ppid }) => endedIds.has(ppid)).map(({ pid }) => pid);
    // The system gives a process without a parent another one. So the parent of these is a later process with the ID.
    const foreign = new Set(
      readNow(children, budget)
        .filter(({ ppid }) => endedIds.has(ppid))
        .map(identityOf),
    );
    for (const info of processes) {
      if ((isProven && info.pgid === this.#group) || this.#isKnown(info)) owned.add(info.pid);
      else if (endedIds.has(info.ppid) && !foreign.has(identityOf(info))) orphans.add(info.pid);
      else if (this.#uncertainOrphans.has(identityOf(info))) orphans.add(info.pid);
    }
    addDescendants(owned, orphans, processes, budget);
    const isCandidate = (info: LiveProcess) =>
      !owned.has(info.pid) &&
      (isInside(info, sandboxRoot) ||
        orphans.has(info.pid) ||
        (info.pgid === leader && !this.#isReused));
    // The ID of the first process belongs to nobody else in this launch.
    const candidates = processes.filter((info) => isCandidate(info) && info.pid !== leader);
    const proven = await this.#inspect(candidates);
    if (proven.length > 0) {
      for (const pid of proven) owned.add(pid);
      addDescendants(owned, orphans, processes, budget);
    }

    // A member that could not be read can still prove the group later. Each signal needs a new proof anyway.
    if (this.#isReused || (!isProven && !isUnclear)) this.#group = undefined;
    const listed = processes.filter(({ pid }) => owned.has(pid));
    for (const info of listed) this.#known.set(identityOf(info), info);
    const unclaimed = await this.#withoutSiblings(processes.filter(isCandidate), budget, asksSiblings);
    return { processes, listed, uncertain: this.#report(unclaimed, orphans, budget) };
  }

  /**
   * Leaves out what another launch of the same run proves to be its own. Two conversations of a run work in one sandbox
   * at the same time, and neither of them is a leftover of the other.
   */
  async #withoutSiblings(
    candidates: LiveProcess[],
    budget: CheckBudget,
    asks: boolean,
  ): Promise<LiveProcess[]> {
    const { sandboxRoot } = this.#launch;
    let unclaimed = candidates;
    for (const sibling of running) {
      if (sibling === this || !sandboxRoot || sibling.#launch.sandboxRoot !== sandboxRoot) continue;
      const claim = () => (unclaimed = unclaimed.filter((info) => !sibling.#isKnown(info)));
      claim();
      if (!asks || unclaimed.length === 0) continue;
      // It can have started something since its own last list. Without a new list, that stays uncertain.
      await sibling.#find(budget, false).then(claim, () => undefined);
    }
    return unclaimed;
  }

  /**
   * Notes the processes that can belong to the launch without any proof, and returns those that work in the sandbox. Those
   * that ended meanwhile do not matter.
   */
  #report(
    candidates: readonly LiveProcess[],
    orphans: ReadonlySet<number>,
    budget: CheckBudget,
  ): number[] {
    const { leader, sandboxRoot } = this.#launch;
    const uncertain: number[] = [];
    const unreadable = new Set<number>();
    const pids = candidates.map(({ pid }) => pid);
    const alive = new Map(
      readNow(pids, budget, (pid) => unreadable.add(pid)).map((info) => [identityOf(info), info]),
    );
    for (const info of candidates) {
      const now = alive.get(identityOf(info));
      if (now === undefined && !unreadable.has(info.pid)) continue;
      // Its parent is the later process with the ID of the first one, and not the first one.
      const isForeign = this.#isReused && now?.ppid === leader;
      if (info.pgid === leader && !this.#isReused) this.#unprovenMembers.add(info.pid);
      else if (isInside(info, sandboxRoot)) {
        uncertain.push(info.pid);
        if (orphans.has(info.pid)) this.#uncertainOrphans.add(identityOf(info));
      } else if (orphans.has(info.pid) && !isForeign) this.#lostChildren.add(info.pid);
    }
    return uncertain;
  }

  /** Finds the processes with the ID of the launch. One that cannot be checked in time stays uncertain. */
  async #inspect(candidates: readonly ProcessInfo[]): Promise<number[]> {
    const { launchId } = this.#launch;
    if (launchId === undefined || candidates.length === 0) return [];
    const found: number[] = [];
    const checks = candidates.map(async (info) => {
      if (await hasLaunchId(info, launchId)) found.push(info.pid);
    });
    await settlesWithin(
      Promise.all(checks).then(() => undefined),
      INSPECT_TIMEOUT_MS,
    );
    return [...found];
  }
}

/**
 * Adds the children of the owned processes, and theirs. A list can read a child, and then its parent only after the ID
 * of the parent passed to another process. So both are read again, the child first: a parent that is still the same
 * after that was its parent at that moment. Every other child becomes an orphan, with everything below it. Otherwise
 * nothing would lead to a process whose parent has just ended.
 */
function addDescendants(
  owned: Set<number>,
  orphans: Set<number>,
  processes: readonly ProcessInfo[],
  budget: CheckBudget,
): void {
  const withChildren = new Set(processes.map(({ ppid }) => ppid));
  let parents = processes.filter(({ pid }) => owned.has(pid) && withChildren.has(pid));
  while (parents.length > 0) {
    const byId = new Map(parents.map((parent) => [parent.pid, parent]));
    const children = processes.filter(({ pid, ppid }) => byId.has(ppid) && !owned.has(pid));
    const childrenNow = readNow(
      children.map(({ pid }) => pid),
      budget,
    );
    const parentIds = new Map(childrenNow.map((now) => [identityOf(now), now.ppid]));
    const alive = new Set(
      readNow(
        parents.map(({ pid }) => pid),
        budget,
      ).map(identityOf),
    );
    const added: ProcessInfo[] = [];
    for (const child of children) {
      const isChild =
        parentIds.get(identityOf(child)) === child.ppid && alive.has(identityOf(byId.get(child.ppid)!));
      (isChild ? owned : orphans).add(child.pid);
      if (isChild) added.push(child);
    }
    parents = added.filter(({ pid }) => withChildren.has(pid));
  }
  // The loop also visits the orphans that it adds.
  for (const orphan of orphans) {
    if (owned.has(orphan) || !withChildren.has(orphan)) continue;
    for (const { pid, ppid } of processes) if (ppid === orphan && !owned.has(pid)) orphans.add(pid);
  }
}

/** Tells a process apart from a later one with the same ID. */
function identityOf({ pid, start }: ProcessInfo): string {
  return `${pid} ${start}`;
}

/**
 * Tells whether a process started with the ID of the launch. Only Linux shows the environment as separate values. An
 * error stays silent, because the process is then reported as uncertain.
 */
async function hasLaunchId(info: ProcessInfo, launchId: string): Promise<boolean> {
  if (process.platform !== "linux") return false;
  try {
    let environment = "";
    // The system shows an empty environment for a moment while a process starts a program.
    for (let attempt = 0; environment === "" && attempt < 5; attempt += 1) {
      if (attempt > 0) await delay(10);
      environment = await readFile(`/proc/${info.pid}/environ`, "utf8");
    }
    if (!environment.split("\0").includes(`${LAUNCH_ID}=${launchId}`)) return false;
    // The ID can have passed to another process between the list and this answer.
    const now = parseStat(await readFile(`/proc/${info.pid}/stat`, "utf8"));
    return now !== undefined && identityOf(now) === identityOf(info) && now.pgid === info.pgid;
  } catch {
    return false;
  }
}

/** What is left of the time that the checks of one operation may take. */
interface CheckBudget {
  leftMs: number;
}

function newBudget(): CheckBudget {
  return { leftMs: CHECK_BUDGET_MS };
}

/**
 * Reads these processes without waiting. The answer lacks those that ended or cannot be read. `onUnreadable` gets each
 * process that the system did not tell anything about, because it can still run. After the budget is used up, that is
 * every process.
 */
function readNow(
  pids: readonly number[],
  budget: CheckBudget,
  onUnreadable: (pid: number) => void = () => {},
): ProcessInfo[] {
  if (pids.length === 0) return [];
  if (process.platform !== "linux") {
    const started = performance.now();
    // A time limit of 0 would be none.
    const timeout = Math.floor(budget.leftMs);
    const ps =
      timeout > 0
        ? spawnSync("/bin/ps", ["-o", PS_FIELDS, "-p", pids.join(",")], {
            encoding: "utf8",
            timeout,
            killSignal: "SIGKILL",
          })
        : undefined;
    budget.leftMs -= performance.now() - started;
    // An exit code of 1 without output is no failure. None of the processes exist then.
    if (ps === undefined || ps.error || ps.signal !== null) {
      // An answer that was cut off proves nothing.
      for (const pid of pids) onUnreadable(pid);
      return [];
    }
    return parsePs(ps.stdout);
  }
  return pids.flatMap((pid) => {
    try {
      return parseStat(readFileSync(`/proc/${pid}/stat`, "utf8")) ?? [];
    } catch (error) {
      // ENOENT and ESRCH: the process ended.
      if (!["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) onUnreadable(pid);
      return [];
    }
  });
}

/**
 * Lists the processes that work inside a directory. Waits for them to end, because a program that was
 * just stopped can take a moment.
 */
export async function findProcessesInside(directory: string, waitMs: number): Promise<number[]> {
  const deadline = performance.now() + waitMs;
  for (;;) {
    let incomplete: string | undefined;
    const processes = await listProcesses((reason) => (incomplete = reason));
    const inside = processes.filter((info) => isInside(info, directory));
    if (inside.length === 0 && incomplete !== undefined) throw new Error(incomplete);
    if (inside.length === 0 || performance.now() > deadline) return inside.map(({ pid }) => pid);
    await delay(100);
  }
}

function isInside({ cwd }: LiveProcess, directory: string | undefined): boolean {
  if (cwd === undefined || directory === undefined) return false;
  return cwd === directory || cwd.startsWith(directory + sep);
}

/** Called when a list of processes is usable but lacks information. */
type OnIncomplete = (reason: string) => void;

interface LiveProcess extends ProcessInfo {
  /** Undefined when the system does not reveal it, for example for other users' processes. */
  cwd: string | undefined;
}

/** Lists the processes, but not longer than the time limit. A later answer is dropped, with all that it lacks. */
async function listProcesses(onIncomplete: OnIncomplete): Promise<LiveProcess[]> {
  const timer = new AbortController();
  const isLinux = process.platform === "linux";
  // The tools of other systems have the same limit, and need a moment to report it themselves.
  const limit = isLinux ? LIST_TIMEOUT_MS : LIST_TIMEOUT_MS + 500;
  const late = delay(limit, undefined, { signal: timer.signal }).then(() => {
    throw new Error(`the system did not list its processes within ${LIST_TIMEOUT_MS} ms`);
  });
  const reasons: string[] = [];
  const add = (reason: string) => reasons.push(reason);
  const list = isLinux ? listFromProc(add, timer.signal) : listWithTools(add);
  try {
    const processes = await Promise.race([list, late]);
    reasons.forEach((reason) => {
      onIncomplete(reason);
    });
    return processes;
  } finally {
    timer.abort();
    late.catch(() => undefined);
  }
}

/** Reads nothing more after `ended`, when nobody waits for the list. */
async function listFromProc(onIncomplete: OnIncomplete, ended: AbortSignal): Promise<LiveProcess[]> {
  const pids = (await readdir("/proc")).filter((entry) => /^\d+$/.test(entry));
  ended.throwIfAborted();
  const processes = await Promise.all(
    pids.map(async (pid) => {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch((error: NodeJS.ErrnoException) => {
        // ENOENT and ESRCH: the process ended. EACCES and EPERM: it belongs to another user, whose processes the
        // system can hide. After any other error, the process can still run.
        if (!["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(error.code ?? "")) {
          onIncomplete(`the process ${pid} could not be read. ${error.message}`);
        }
        return undefined;
      });
      if (stat === undefined || ended.aborted) return [];
      const info = parseStat(stat);
      if (info === undefined) return [];
      const cwd = await readlink(`/proc/${pid}/cwd`).catch(() => undefined);
      return [{ ...info, cwd }];
    }),
  );
  return processes.flat();
}

/** Reads the stat file of a Linux process. Returns undefined for a process that has ended. */
function parseStat(stat: string): ProcessInfo | undefined {
  // The command name is in parentheses and can contain spaces and parentheses itself.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const [state, ppid, pgid] = fields;
  if (state === "Z") return undefined;
  // Field 22 of the whole line is the start, in clock ticks since the start of the system.
  return { pid: Number.parseInt(stat, 10), ppid: Number(ppid), pgid: Number(pgid), start: fields[19]! };
}

const PS_FIELDS = "pid=,ppid=,pgid=,stat=,lstart=";

async function listWithTools(onIncomplete: OnIncomplete): Promise<LiveProcess[]> {
  const options = { maxBuffer: 1 << 24, timeout: LIST_TIMEOUT_MS, killSignal: "SIGKILL" } as const;
  const user = String(process.getuid!());
  const [ps, lsof] = await Promise.all([
    run("/bin/ps", ["-axo", PS_FIELDS], options),
    run("/usr/sbin/lsof", ["-w", "-a", "-u", user, "-d", "cwd", "-Fpn"], options).catch(
      (error: Error & { code?: unknown; stdout?: string }) => {
        // lsof exits with 1 when it cannot inspect some process, and its output is still valid. After
        // any other failure, the list from ps still finds most processes.
        if (error.code !== 1) onIncomplete(`working directories are unknown. ${error.message}`);
        return { stdout: error.stdout ?? "" };
      },
    ),
  ]);
  const directories = new Map<number, string>();
  let current = 0;
  for (const line of lsof.stdout.split("\n")) {
    if (line.startsWith("p")) current = Number(line.slice(1));
    else if (line.startsWith("n")) directories.set(current, line.slice(1));
  }
  return parsePs(ps.stdout).map((info) => ({ ...info, cwd: directories.get(info.pid) }));
}

function parsePs(output: string): ProcessInfo[] {
  return output
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((fields) => fields.length > 4 && !fields[3]!.startsWith("Z"))
    .map(([pid, ppid, pgid, , ...start]) => ({
      pid: Number(pid),
      ppid: Number(ppid),
      pgid: Number(pgid),
      start: start.join(" "),
    }));
}

function signal(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(pid, name);
  } catch (error) {
    // ESRCH: already gone. EPERM: macOS returns it for zombies. Real survivors are reported.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH" && code !== "EPERM") throw error;
  }
}

async function settlesWithin(
  promise: Promise<void>,
  ms: number,
  interrupt?: AbortSignal,
): Promise<boolean> {
  const timer = new AbortController();
  const signals = interrupt ? [timer.signal, interrupt] : [timer.signal];
  try {
    return await Promise.race([
      promise.then(() => true),
      delay(ms, false, { signal: AbortSignal.any(signals) }).catch(() => false),
    ]);
  } finally {
    timer.abort();
  }
}
