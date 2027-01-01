// A TypeScript program that owns the terminal of an agent, like tmux-owner.sh does for a shell script. It
// uses only the public parts of a session.
import { execFile } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { AgentSession } from "determinalism";

const run = promisify(execFile);
/** An agent starts slowly on a busy machine. */
const WAIT_MS = 30_000;
/** One tmux command only talks to a local server. */
const COMMAND_MS = 5_000;
/** Both agents show it while they work, but not at the very start of a request. */
const BUSY = "esc to interrupt";
/** How long an agent must be idle without a break and without another request. */
const IDLE_MS = 500;
/** The answer to a rejected request. Both agents save it at the end of its turn. */
const REJECTION = "this request is not part of the scenario";
/** The "=" stops tmux from accepting another session whose name only starts with this one. */
const SESSION = "=agent";
/** tmux needs the colon to read the name of a session where it expects a pane. */
const PANE = "=agent:";

/** Refuses a directory that is missing, is a link, or is open to other users. */
function assertPrivate(directory: string): void {
  const info = lstatSync(directory, { throwIfNoEntry: false });
  const isPrivate = info?.isDirectory() && info.uid === process.geteuid?.() && (info.mode & 0o077) === 0;
  if (!isPrivate) throw new Error(`The tmux directory is missing or not private: ${directory}`);
}

const countRejections = (paths: readonly string[]): number =>
  paths.reduce((sum, path) => sum + readFileSync(path, "utf8").split(REJECTION).length - 1, 0);

export class TmuxOwner {
  readonly #session: AgentSession;
  readonly #size: { cols: number; rows: number };
  /** The socket of the current start. Without it, there is nothing to talk to and nothing to stop. */
  #socket: string | undefined;
  #starting: Promise<string> | undefined;
  #stopping: Promise<void> | undefined;

  constructor(session: AgentSession, size = { cols: 150, rows: 45 }) {
    this.#session = session;
    this.#size = size;
  }

  /** The private directory of the session. A socket is never anywhere else. */
  #directory(): string {
    const { TMUX_TMPDIR: directory, TMUX: outer } = this.#session.launch.env;
    if (!directory || resolve(directory) !== directory || outer)
      throw new Error("The session must provide its own tmux directory.");
    assertPrivate(directory);
    return directory;
  }

  /**
   * Every command names its socket. tmux can choose the server of the user when it has to find a socket
   * itself, for example after the private directory was removed.
   */
  async #tmux(socket: string | undefined, ...args: string[]): Promise<string> {
    if (!socket || socket !== this.#socket) throw new Error("The agent is not running.");
    this.#directory();
    assertPrivate(dirname(socket));
    const { stdout } = await run("tmux", ["-f", "/dev/null", "-S", socket, ...args], {
      env: this.#session.launch.env,
      timeout: COMMAND_MS,
      killSignal: "SIGKILL",
    });
    return stdout;
  }

  /** Starts the agent and waits until it takes a prompt. Can be repeated after `stop()`. */
  async start(ready: string, args = this.#session.launch.args): Promise<void> {
    if (this.#socket || this.#stopping) throw new Error("Stop the agent before you start it again.");
    const { command, cwd } = this.#session.launch;
    const { cols, rows } = this.#size;
    const quoted = [command, ...args].map((part) => `'${part.replaceAll("'", "'\\''")}'`).join(" ");
    const size = ["-x", String(cols), "-y", String(rows)];
    // A new directory for each start, so an old command can never reach a new agent.
    const socket = join(mkdtempSync(join(this.#directory(), "t-")), "s");
    this.#socket = socket;
    this.#starting = this.#tmux(
      socket,
      "new-session",
      "-d",
      "-s",
      "agent",
      ...size,
      "-c",
      cwd,
      `exec ${quoted}`,
    );
    try {
      await this.#starting;
    } catch (error) {
      // A command that ran out of time may still have made the session, so stop() must look for it.
      const isUnknown = error instanceof Error && "killed" in error && error.killed === true;
      if (!isUnknown) this.#socket = undefined;
      throw error;
    }
    await this.waitFor(ready);
  }

  #capture(socket: string | undefined): Promise<string> {
    return this.#tmux(socket, "capture-pane", "-p", "-t", PANE);
  }

  screen(): Promise<string> {
    return this.#capture(this.#socket);
  }

  async waitFor(text: string): Promise<void> {
    const socket = this.#socket;
    await this.#until(socket, `show ${JSON.stringify(text)}`, async () =>
      (await this.#capture(socket)).includes(text),
    );
  }

  /** Types a prompt and waits until the model answered it completely and the agent is idle again. */
  async ask(prompt: string): Promise<void> {
    const socket = this.#socket;
    const countReplies = () =>
      this.#session
        .journal()
        .filter(({ outcome }) => outcome.kind === "step" && outcome.action === "reply").length;
    const listRejected = () =>
      this.#session.journal().filter(({ outcome }) => outcome.kind === "rejected");
    const before = countReplies();
    const rejectedBefore = listRejected().length;
    const { history } = this.#session;
    const savedBefore = countRejections(await history.snapshot());
    await this.#tmux(socket, "send-keys", "-t", PANE, "-l", prompt);
    await this.#until(socket, "show the prompt in the input area", async () => {
      const lines = (await this.#capture(socket)).split("\n");
      return lines.findLast((line) => /^[›❯]/.test(line))?.includes(prompt) ?? false;
    });
    // Codex reads an Enter that directly follows other keys as a part of pasted text.
    await delay(500);
    await this.#tmux(socket, "send-keys", "-t", PANE, "Enter");
    const findRejected = () => listRejected()[rejectedBefore];
    await this.#until(
      socket,
      "get an answer",
      async () => findRejected() !== undefined || countReplies() > before,
    );
    // Claude Code adds a reply of its own to a conversation whose last request was open when its terminal closed.
    // It can also send another request after a rejection. So the turn must be over, also after a rejection.
    if (findRejected()) {
      const until = (paths: string[]) => countRejections(paths) > savedBefore;
      await history.snapshot({ until, timeoutMs: WAIT_MS });
    }
    let requests = -1;
    let idleSince = 0;
    await this.#until(socket, "finish the turn", async () => {
      const count = this.#session.journal().length;
      const isBusy = (await this.#capture(socket)).includes(BUSY);
      if (isBusy || count !== requests) idleSince = performance.now();
      requests = count;
      return performance.now() - idleSince > IDLE_MS;
    });
    const rejected = findRejected();
    if (rejected) throw new Error(`The model rejected a request. ${rejected.issue?.message ?? ""}`);
  }

  /**
   * Closes the terminal and waits until the agent has exited. Can be called at any time and more than once,
   * also after the session has removed its directory.
   */
  async stop(): Promise<void> {
    if (!this.#socket) return;
    this.#stopping ??= this.#shutDown(this.#socket).finally(() => {
      this.#socket = undefined;
      this.#stopping = undefined;
    });
    await this.#stopping;
  }

  async #shutDown(socket: string): Promise<void> {
    // During a start, wait for the answer of tmux first. Otherwise the session could appear after this.
    await this.#starting?.catch(() => undefined);
    const answer = await this.#tmux(socket, "display-message", "-p", "-t", PANE, "#{pane_pid}").catch(
      () => "",
    );
    const pid = answer.trim();
    // kill-session does not wait for the agent, so the agent gets the signal of a closed terminal first.
    // Only a normal process ID is safe here, because 0 and 1 would reach other processes.
    if (/^[1-9]\d{0,8}$/.test(pid) && pid !== "1") {
      try {
        process.kill(-Number(pid), "SIGHUP");
      } catch {
        // The agent has already exited.
      }
    }
    const isOpen = () =>
      this.#tmux(socket, "has-session", "-t", SESSION).then(
        () => true,
        () => false,
      );
    // tmux ends when the agent has exited.
    for (const end = performance.now() + 8_000; await isOpen(); await delay(100)) {
      if (performance.now() < end) continue;
      await this.#tmux(socket, "kill-session", "-t", SESSION).catch(() => undefined);
      return;
    }
  }

  async #until(socket: string | undefined, what: string, check: () => Promise<boolean>): Promise<void> {
    for (const end = performance.now() + WAIT_MS; performance.now() < end; await delay(50)) {
      if (await check()) return;
    }
    throw new Error(`The agent did not ${what}. Screen:\n${await this.#capture(socket)}`);
  }
}
