import { randomUUID } from "node:crypto";
import { renameSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { TuiTest } from "@microsoft/tui-test";
import type { AgentLaunch } from "./external.ts";
import {
  findLeader,
  identifyLaunch,
  type OwnedProcess,
  ownProcess,
  type ProcessInfo,
} from "./process.ts";
import type { Sandbox } from "./sandbox.ts";
import { linesOf } from "./screen.ts";

export const POLL_MS = 25;
/** Time for the agent to exit after one of its quit keys. */
const QUIT_MS = 700;
/**
 * Time for one answer of the driver while a process ends. The driver does not answer while the agent leaves its
 * input unread.
 */
const ANSWER_MS = 2_000;
/** Time to find the process that the driver reported. The tools that list processes can be slow. */
const CHECK_MS = 5_000;
/** Time for the driver to start a process. The agent can take longer until it is ready. */
const START_MS = 15_000;
const LAUNCHER = fileURLToPath(new URL("./launcher.js", import.meta.url));

export interface Screen {
  text: string;
  lines: string[];
  /** Undefined while the agent runs. */
  exit: { code: number | null } | undefined;
}

export interface Size {
  cols: number;
  rows: number;
}

/** One process of an agent and its terminal. The conversation and the model do not belong to it. */
export class TerminalLaunch {
  readonly tui: TuiTest;
  /** Process ID of the agent. */
  readonly pid: number;
  /** Every process that this launch started. */
  readonly owned: OwnedProcess;
  /** File with everything that the terminal received. */
  readonly recording: string | undefined;
  /** Size of the terminal at the start. */
  readonly size: Size;
  #last: Screen = { text: "", lines: [], exit: undefined };
  /** The screen before the agent was asked to quit. */
  #beforeQuit: Screen | undefined;
  #frozen = false;
  /** The last `quit()` pressed a key that the driver did not refuse, so the agent can still end because of it. */
  isAsked = false;
  #reads = 0;
  /** Number of the read that gave the last screen. */
  #lastRead = 0;

  private constructor(
    tui: TuiTest,
    launcher: ProcessInfo,
    launchId: string,
    sandbox: Sandbox,
    recording: string | undefined,
    size: Size,
  ) {
    this.tui = tui;
    this.pid = launcher.pid;
    this.owned = ownProcess(launcher, sandbox.root, launchId);
    this.recording = recording;
    this.size = size;
  }

  /**
   * Starts the agent. `tui` is a new terminal without a process. Only the driver can tell the ID of the process,
   * because everything in the sandbox can be changed by an agent. So the launcher waits until the driver did, and a
   * start that fails before leaves no agent behind.
   */
  static async start(
    tui: TuiTest,
    launch: AgentLaunch,
    sandbox: Sandbox,
    size: Size,
  ): Promise<TerminalLaunch> {
    // A new directory each time, because an earlier process of the agent could have left something at a known path.
    // It stays until the sandbox goes away, because a process can work in it. Only the part for the launch is removed.
    const directory = join(sandbox.scratch, `launch-${randomUUID()}`);
    const handoff = join(directory, "handoff");
    await mkdir(directory, { mode: 0o700 });
    await mkdir(handoff, { mode: 0o700 });
    try {
      const starting = tui.run(
        process.execPath,
        ["--no-warnings", LAUNCHER, handoff],
        // No other process works in this directory, so it proves which one is the launcher. The options of the caller's
        // Node.js are not meant for it.
        { ...size, cwd: directory, waitReady: false, env: { NODE_OPTIONS: "" } },
      );
      const started = await within(starting, START_MS);
      if (!started) {
        // A late answer must only close its own terminal, because a later process can already run in the sandbox.
        starting.then(() => tui.closeQuiet()).catch(() => undefined);
        throw new Error(`the driver did not report a process within ${START_MS} ms`);
      }
      const { shell_pid: pid, recording } = started;
      if (pid === null) throw new Error("the terminal reported no process");
      // As the target of a signal, 0, 1 and negative numbers mean other processes than the agent.
      if (!Number.isSafeInteger(pid) || pid <= 1) {
        throw new Error(`the terminal reported ${pid}, which is not the ID of a process`);
      }
      const launcher = await untilWorking(pid, directory, sandbox.root);
      if (!launcher) {
        throw new Error(`the terminal reported the process ${pid}, which is not the launcher`);
      }
      const draft = join(handoff, "draft.json");
      const { env, launchId } = identifyLaunch(launch.env);
      await writeFile(draft, JSON.stringify({ ...launch, env, pid }), { mode: 0o600, flag: "wx" });
      // The launcher must not read a part of the file. Nothing can fail between this and the ownership.
      renameSync(draft, join(handoff, "launch.json"));
      return new TerminalLaunch(tui, launcher, launchId, sandbox, recording ?? undefined, size);
    } catch (error) {
      // Ends the launcher. If this fails, it still gets no agent to start, and ends later.
      await rm(handoff, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  /**
   * The last screen that was read, and how the agent ended. It stays available after the terminal is gone. After
   * `quit()`, it is the screen before.
   */
  get last(): Screen {
    return this.#last;
  }

  /**
   * Goes back to the screen before `quit()`, which is the evidence also when the agent ended only later. An agent can
   * write something when it exits.
   */
  keepScreen(): void {
    this.#last = { ...(this.#beforeQuit ?? this.#last), exit: this.#last.exit };
  }

  /** Keeps the last screen from now on. */
  freeze(): void {
    this.#frozen = true;
  }

  async read(): Promise<Screen> {
    if (this.#frozen) return this.#last;
    const number = ++this.#reads;
    const { text, exited, exit_signal: signal } = await this.tui.state();
    // The answer can arrive after the end of the process, and must not replace its evidence.
    if (this.#frozen || number < this.#lastRead) return this.#last;
    this.#lastRead = number;
    const lines = linesOf(text);
    const ended = exited !== null || signal !== null;
    this.#last = {
      // An agent that ended has cleared its screen.
      ...(ended && text.trim() === "" ? this.#last : { text: lines.join("\n").trimEnd(), lines }),
      exit: ended ? { code: signal === null ? exited : null } : undefined,
    };
    return this.#last;
  }

  /** Reads the screen a last time. Returns false when the driver does not answer in time. */
  async readLast(): Promise<boolean> {
    // The caller can have closed the terminal itself through `tui`.
    const read = this.read().then(
      () => true,
      () => true,
    );
    return (await within(read, ANSWER_MS)) ?? false;
  }

  /**
   * Finds what `owned.kill()` may stop. Without a list of the processes, only the answer to a new question proves that
   * the agent still runs and that its ID is not reused. Returns true then.
   */
  async prepareKill(): Promise<boolean> {
    if ((await this.owned.track()) || this.#frozen) return false;
    const answer = this.read().then(
      () => true,
      () => false,
    );
    // Without this answer, one to another read is too old. With it, the newest of them counts.
    if (!(await within(answer, ANSWER_MS))) return false;
    return !this.#frozen && this.#last.exit === undefined;
  }

  /** The size of the terminal now. The caller can have changed it through `tui`. */
  readSize(): Promise<Size | undefined> {
    return within(this.tui.getSize(), ANSWER_MS).catch(() => undefined);
  }

  /**
   * Lets the agent end itself, so that it completes its files. Presses no key after the `end`, but still waits for
   * the effect of the last one. Returns false when the agent still runs, or when the driver does not answer.
   */
  async quit(keys: readonly string[], end = Infinity): Promise<boolean> {
    const before = this.#last;
    this.#beforeQuit = before;
    this.isAsked = false;
    const answer = <T>(call: Promise<T>) => within(call, ANSWER_MS);
    try {
      for (const key of keys) {
        if (performance.now() >= end) break;
        const pressed = await answer(this.tui.press(key).then(() => true));
        // Also without an answer, because the key can still arrive.
        this.isAsked = true;
        if (!pressed) break;
        const next = performance.now() + QUIT_MS;
        for (; performance.now() < next; await delay(POLL_MS)) {
          const screen = await answer(this.read());
          if (!screen) return false;
          if (screen.exit) return true;
        }
      }
    } catch {
      // The agent exited between the check and the key.
      await this.readLast();
    } finally {
      // The evidence is the screen before the end.
      this.#last = { ...before, exit: this.#last.exit };
      if (this.#last.exit) this.freeze();
    }
    return this.#last.exit !== undefined;
  }

  /**
   * Closes the terminal and ends everything that the agent left behind. Explains what it could not end. Can be
   * repeated then.
   */
  async release(): Promise<string[]> {
    this.freeze();
    await closeDriver(this.tui);
    return this.owned.release();
  }
}

/** Closes a terminal. A driver that fails or does not answer must not hold back the rest of the cleanup. */
export async function closeDriver(tui: TuiTest): Promise<void> {
  const close = async () => tui.closeQuiet();
  await within(
    close().catch(() => undefined),
    ANSWER_MS,
  );
}

/**
 * Waits until the reported process works in the directory of this start, as only the launcher does. The driver can report
 * its ID before it has changed its directory. Without this proof, a signal could reach another process of the user or of
 * another conversation.
 */
async function untilWorking(
  pid: number,
  directory: string,
  sandboxRoot: string,
): Promise<ProcessInfo | undefined> {
  for (const end = performance.now() + CHECK_MS; performance.now() < end; await delay(POLL_MS)) {
    const launcher = await within(findLeader(pid, directory, sandboxRoot), end - performance.now());
    if (launcher) return launcher;
  }
  return undefined;
}

/** Waits for a result, but not longer than the time. Then the result is undefined. */
async function within<T>(result: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => {
    // A timer can fire up to a millisecond early. Then the caller would find some time left.
    timer = setTimeout(resolve, Math.ceil(ms) + 1, undefined);
  });
  try {
    return await Promise.race([result, late]);
  } finally {
    clearTimeout(timer);
  }
}
