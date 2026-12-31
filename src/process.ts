import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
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
/** Time limit for the system tools that list processes. */
const LIST_TIMEOUT_MS = 5_000;
const VERSION_TIMEOUT_MS = 15_000;
/** Largest delay that Node.js timers support. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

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
   * Processes whose working directory is inside this directory belong to the run. Leave it out when
   * another program also starts processes there.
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
  /** Why the processes of this run could not all be listed. Some of them may still be alive. */
  cleanupError: string | undefined;
}

/** Runs a command to completion, timeout or interruption, then removes every process it left behind. */
export async function runProcess(options: ProcessOptions): Promise<ProcessResult> {
  const { sandboxRoot, interrupt, graceMs = TERMINATE_GRACE_MS } = options;
  const started = performance.now();
  const child = launch(options);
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
  if (child.pid !== undefined) trackLeader(child.pid);

  try {
    let timedOut = false;
    let interrupted = false;
    let survivors: number[] = [];
    let cleanupError: string | undefined;
    const tracked = new Map<number, ProcessInfo>();
    const scope: Scope = {
      leader: child.pid!,
      sandboxRoot,
      tracked,
      onIncomplete: (reason) => (cleanupError = reason),
    };
    if (!(await settlesWithin(exited, options.timeoutMs, interrupt))) {
      interrupted = interrupt?.aborted ?? false;
      timedOut = !interrupted;
      const firstSignal: NodeJS.Signals = interrupted ? interrupt!.reason : "SIGTERM";
      // Agents run commands in separate sessions. Record them before their parent disappears.
      try {
        for (const info of await findOwned(scope)) tracked.set(info.pid, info);
      } catch (error) {
        // The agent must be stopped even when its processes cannot be listed.
        cleanupError = (error as Error).message;
      }
      signalGroup(child.pid, firstSignal);
      // A command that starts processes elsewhere gets the chance to stop them in order.
      if (sandboxRoot !== undefined) for (const { pid } of tracked.values()) signal(pid, "SIGTERM");
      if (!(await settlesWithin(exited, graceMs))) {
        signalGroup(child.pid, "SIGKILL");
        await settlesWithin(exited, TERMINATE_GRACE_MS);
      }
    }
    const durationMs = Math.round(performance.now() - started);
    try {
      survivors = await killOwned(scope);
    } catch (error) {
      cleanupError = (error as Error).message;
      signalGroup(child.pid, "SIGKILL");
      for (const { pid } of tracked.values()) signal(pid, "SIGKILL");
    }
    if (!(await settlesWithin(closed, DRAIN_MS))) {
      child.stdout?.destroy();
      child.stderr?.destroy();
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
      cleanupError,
    };
  } finally {
    if (child.pid !== undefined) leaders.delete(child.pid);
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

/** Agents that are running now. */
const leaders = new Set<number>();
let exitHookInstalled = false;

/** Makes sure that an agent does not outlive a caller that exits or crashes during a run. */
function trackLeader(pid: number): void {
  leaders.add(pid);
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", () => {
    for (const leader of leaders) signalGroup(leader, "SIGKILL");
  });
}

export interface OwnedProcess {
  /** Remembers the processes of the leader. After its end, their parent does not lead to them any more. */
  track(): Promise<void>;
  /** Stops the process group and the remembered processes at once. */
  kill(): void;
  /** Stops everything that belongs to the process. Explains what it could not stop. */
  release(): Promise<string[]>;
}

/** Takes responsibility for a process group that another library started. */
export function ownProcess(leader: number, sandboxRoot: string): OwnedProcess {
  trackLeader(leader);
  let cleanupError: string | undefined;
  const tracked = new Map<number, ProcessInfo>();
  const scope: Scope = {
    leader,
    sandboxRoot,
    tracked,
    onIncomplete: (reason) => (cleanupError = reason),
  };
  const kill = () => {
    signalGroup(leader, "SIGKILL");
    for (const { pid } of tracked.values()) signal(pid, "SIGKILL");
  };
  return {
    track: async () => {
      try {
        for (const info of await findOwned(scope)) tracked.set(info.pid, info);
      } catch (error) {
        cleanupError = (error as Error).message;
      }
    },
    kill,
    release: async () => {
      let survivors: number[] = [];
      try {
        survivors = await killOwned(scope);
      } catch (error) {
        cleanupError = (error as Error).message;
        kill();
      } finally {
        leaders.delete(leader);
      }
      return describeLeftovers({ survivors, cleanupError });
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

interface ProcessInfo {
  pid: number;
  ppid: number;
  pgid: number;
}

/** What identifies the processes of one run. */
interface Scope {
  leader: number;
  sandboxRoot: string | undefined;
  tracked: ReadonlyMap<number, ProcessInfo>;
  /** Called when a list of processes is usable but lacks information. */
  onIncomplete: (reason: string) => void;
}

async function killOwned(scope: Scope): Promise<number[]> {
  let owned: ProcessInfo[] = [];
  // Repeat, because a process can fork between the scan and the signal.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    owned = await findOwned(scope);
    if (owned.length === 0) return [];
    for (const { pid } of owned) signal(pid, "SIGKILL");
    await delay(50);
  }
  return owned.map(({ pid }) => pid);
}

/**
 * Lists live processes of a run: the agent's process group, its descendants, processes tracked
 * earlier, and processes whose working directory is inside the sandbox.
 */
async function findOwned(scope: Scope): Promise<ProcessInfo[]> {
  const { leader, sandboxRoot, tracked, onIncomplete } = scope;
  const processes = await listProcesses(onIncomplete);
  // A live leader is found through its group, which has the same ID. The ID alone proves nothing,
  // because the system can reuse it after the exit.
  const owned = new Set<number>();
  for (const info of processes) {
    const known = tracked.get(info.pid);
    // The group must match too, in case the system reused the process ID.
    if (info.pgid === leader || isInside(info, sandboxRoot) || known?.pgid === info.pgid) {
      owned.add(info.pid);
    }
  }
  for (let size = 0; size !== owned.size; ) {
    size = owned.size;
    for (const info of processes) if (owned.has(info.ppid)) owned.add(info.pid);
  }
  return processes.filter((info) => owned.has(info.pid));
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

function listProcesses(onIncomplete: Scope["onIncomplete"]): Promise<LiveProcess[]> {
  return process.platform === "linux" ? listFromProc() : listWithTools(onIncomplete);
}

interface LiveProcess extends ProcessInfo {
  /** Undefined when the system does not reveal it, for example for other users' processes. */
  cwd: string | undefined;
}

async function listFromProc(): Promise<LiveProcess[]> {
  const pids = (await readdir("/proc")).filter((entry) => /^\d+$/.test(entry));
  const processes = await Promise.all(
    pids.map(async (pid) => {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => undefined);
      if (stat === undefined) return [];
      // The command name is in parentheses and can contain spaces and parentheses itself.
      const [state, ppid, pgid] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (state === "Z") return [];
      const cwd = await readlink(`/proc/${pid}/cwd`).catch(() => undefined);
      return [{ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), cwd }];
    }),
  );
  return processes.flat();
}

async function listWithTools(onIncomplete: Scope["onIncomplete"]): Promise<LiveProcess[]> {
  const options = { maxBuffer: 1 << 24, timeout: LIST_TIMEOUT_MS, killSignal: "SIGKILL" } as const;
  const user = String(process.getuid!());
  const [ps, lsof] = await Promise.all([
    run("/bin/ps", ["-axo", "pid=,ppid=,pgid=,stat="], options),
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
  return ps.stdout
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((fields) => fields.length === 4 && !fields[3]!.startsWith("Z"))
    .map(([pid, ppid, pgid]) => ({
      pid: Number(pid),
      ppid: Number(ppid),
      pgid: Number(pgid),
      cwd: directories.get(Number(pid)),
    }));
}

function signalGroup(pid: number | undefined, name: NodeJS.Signals): void {
  if (pid !== undefined) signal(-pid, name);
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
