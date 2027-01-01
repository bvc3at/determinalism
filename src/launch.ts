import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { TuiTest } from "@microsoft/tui-test";
import type { AgentLaunch } from "./external.ts";
import { type OwnedProcess, ownProcess } from "./process.ts";
import type { Sandbox } from "./sandbox.ts";
import { linesOf } from "./screen.ts";

export const POLL_MS = 25;
/** Time for the agent to exit after one of its quit keys. */
const QUIT_MS = 700;
/** Time to read the last screen. The driver does not answer while the agent leaves its input unread. */
const LAST_READ_MS = 2_000;
const LAUNCHER = fileURLToPath(new URL("./launcher.js", import.meta.url));

export interface Screen {
  text: string;
  lines: string[];
  /** Undefined while the agent runs. */
  exit: { code: number | null } | undefined;
}

/** One process of an agent and its terminal. The conversation and the model do not belong to it. */
export class TerminalLaunch {
  readonly tui: TuiTest;
  /** Every process that this launch started. */
  readonly owned: OwnedProcess;
  /** File with everything that the terminal received. */
  readonly recording: string | undefined;
  #last: Screen = { text: "", lines: [], exit: undefined };
  #frozen = false;

  private constructor(tui: TuiTest, owned: OwnedProcess, recording: string | undefined) {
    this.tui = tui;
    this.owned = owned;
    this.recording = recording;
  }

  /** Starts the agent. `tui` is a new terminal without a process. */
  static async start(
    tui: TuiTest,
    launch: AgentLaunch,
    sandbox: Sandbox,
    size: { cols: number; rows: number },
  ): Promise<TerminalLaunch> {
    const file = join(sandbox.scratch, "launch.json");
    await writeFile(file, JSON.stringify(launch), { mode: 0o600 });
    const { shell_pid: pid, recording } = await tui.run(
      process.execPath,
      ["--no-warnings", LAUNCHER, file],
      // The options of the caller's Node.js are not meant for the launcher.
      { ...size, cwd: launch.cwd, waitReady: false, env: { NODE_OPTIONS: "" } },
    );
    if (pid === null) throw new Error("the terminal reported no process");
    return new TerminalLaunch(tui, ownProcess(pid, sandbox.root), recording ?? undefined);
  }

  /** The last screen that was read. It stays available after the terminal is gone. */
  get last(): Screen {
    return this.#last;
  }

  /** Keeps the last screen from now on. */
  freeze(): void {
    this.#frozen = true;
  }

  async read(): Promise<Screen> {
    if (this.#frozen) return this.#last;
    const { text, exited, exit_signal: signal } = await this.tui.state();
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
  readLast(): Promise<boolean> {
    // The caller can have closed the terminal itself through `tui`.
    const read = this.read().then(
      () => true,
      () => true,
    );
    return Promise.race([read, delay(LAST_READ_MS, false, { ref: false })]);
  }

  /** Lets the agent end itself, so that it completes its files. */
  async quit(keys: readonly string[]): Promise<Screen["exit"]> {
    const last = this.#last;
    try {
      for (const key of keys) {
        await this.tui.press(key);
        for (const end = performance.now() + QUIT_MS; performance.now() < end; await delay(POLL_MS)) {
          const { exit } = await this.read();
          if (exit) return exit;
        }
      }
    } catch {
      // The agent exited between the check and the key.
      return (await this.read().catch(() => this.#last)).exit;
    } finally {
      // The evidence is the screen before the end.
      this.#last = last;
    }
    return undefined;
  }
}
