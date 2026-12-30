// The entry point "determinalism/terminal". Only this file needs the optional package @microsoft/tui-test.
import { copyFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { TuiTest } from "@microsoft/tui-test";
import { type Agent, profileOf } from "./agent.ts";
import type { Permissions, TerminalProfile } from "./agents/profile.ts";
import type { SessionArtifacts } from "./artifacts.ts";
import { SetupError } from "./errors.ts";
import type { AgentLaunch } from "./external.ts";
import type { Issue, JournalRecord } from "./model.ts";
import { checkTimeout, type OwnedProcess, ownProcess } from "./process.ts";
import { endOfPrompt, includesText, lettersOf, linesOf, showsEndOf } from "./screen.ts";
import {
  checkPrompt,
  cleanupIssue,
  describeFailure,
  type OpenOptions,
  type Preparation,
  prepareSession,
  type SessionResult,
} from "./session.ts";

const DRIVER = "@microsoft/tui-test";
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_WAIT_MS = 30_000;
const POLL_MS = 25;
/** Time for the agent to react to one key before the key is pressed again. */
const KEY_MS = 150;
/** Time for which a question must be gone. The redraw after a new terminal size can hide it for a moment. */
const GONE_MS = 150;
/** Time for the agent to exit after one of its quit keys. */
const QUIT_MS = 700;
/** Time to read the last screen. The driver does not answer while the agent leaves its input unread. */
const LAST_READ_MS = 2_000;
const LAUNCHER = fileURLToPath(new URL("./launcher.js", import.meta.url));

export type { Permissions } from "./agents/profile.ts";

export interface TerminalOptions extends Omit<OpenOptions, "prompt"> {
  /** Size of the terminal. Default: 120 columns and 40 rows. */
  cols?: number;
  rows?: number;
  /**
   * "scenario" lets the agent use the scripted tools without asking. "ask" makes it ask, so that a test
   * can call `approve()` or `deny()`. Default: "scenario".
   */
  permissions?: Permissions;
  /** Time limit for the whole session, from the start of the agent. Default: 60 seconds. */
  timeoutMs?: number;
}

export interface WaitOptions {
  /** Time limit for the whole call. Default: 30 seconds. */
  timeoutMs?: number;
}

/** The files of a terminal session. */
export interface TerminalArtifacts extends SessionArtifacts {
  /** The screen at the end of the session, before the agent was asked to quit. */
  screen: string;
  /** Everything that the terminal received, with times, in the asciicast format. */
  recording: string;
}

export interface TerminalResult extends SessionResult {
  /** Output of the agent's `--version`. */
  version: string;
  /** Exit code of the agent. Null when a signal ended it. */
  exitCode: number | null;
  /** The session exceeded its time limit. */
  timedOut: boolean;
  artifacts: TerminalArtifacts;
}

/** A real agent in a terminal. Every wait has a time limit. */
export interface Terminal {
  /** Output of the agent's `--version`. */
  readonly version: string;
  readonly workspace: string;
  readonly artifacts: TerminalArtifacts;
  /** The terminal itself, for input and checks that this interface does not offer. */
  readonly tui: TuiTest;
  /** Waits until the agent accepts a prompt. */
  ready(options?: WaitOptions): Promise<void>;
  /**
   * Waits until the agent is ready, enters the prompt, submits it, and waits until the conversation
   * shows it. The model accepts exactly this prompt, without the whitespace around it. A session takes
   * one prompt.
   */
  send(prompt: string, options?: WaitOptions): Promise<void>;
  /**
   * Waits until the agent shows a text. After `send()`, only text below the prompt counts, and neither
   * the input area nor the status line does. A string also matches when it is wrapped between two words,
   * but not when a word is split. Use a regular expression for that.
   */
  expect(text: string | RegExp, options?: WaitOptions): Promise<void>;
  /** Waits until the agent asks for a permission, and grants it once. */
  approve(options?: WaitOptions): Promise<void>;
  /** Waits until the agent asks for a permission, and cancels the request. */
  deny(options?: WaitOptions): Promise<void>;
  resize(cols: number, rows: number): Promise<void>;
  /** The text on the screen now. */
  screen(): Promise<string>;
  /** The requests so far, each with the step or rule that answered it. */
  journal(): JournalRecord[];
  /**
   * Ends the session like `close()` and checks the result.
   *
   * @throws {TerminalError} when a check failed. The error carries the complete result.
   */
  finish(): Promise<TerminalResult>;
  /**
   * Ends the agent, saves the evidence and deletes the sandbox. It does not throw when a check failed,
   * so it is safe in a `finally` block. After the first call, the result stays the same.
   */
  close(): Promise<TerminalResult>;
}

/** At least one check of a terminal session failed. `result` holds everything that was collected. */
export class TerminalError extends Error {
  override name = "TerminalError";
  readonly result: TerminalResult;

  constructor(message: string, result: TerminalResult) {
    super(message);
    this.result = result;
  }
}

/** The screen did not show what a wait needs. */
export class ScreenError extends Error {
  override name = "ScreenError";
  /** The last screen of the wait. */
  readonly screen: string;

  constructor(message: string, screen: string) {
    super(message);
    this.screen = screen;
  }
}

/**
 * Starts a real agent in a terminal.
 *
 * @throws {SetupError} when the agent could not be started, or when @microsoft/tui-test is missing.
 */
export async function openTerminal(agent: Agent, options: TerminalOptions): Promise<Terminal> {
  const profile = profileOf(agent);
  const { timeoutMs = DEFAULT_TIMEOUT_MS, cols = 120, rows = 40, permissions = "scenario" } = options;
  checkTimeout(timeoutMs);
  checkSize(cols, rows);
  if (permissions !== "scenario" && permissions !== "ask") {
    throw new SetupError('"permissions" must be "scenario" or "ask".');
  }
  const driver = await loadDriver();
  const session = await prepareSession(profile, { ...options, prompt: undefined, withAgent: true });
  const { sandbox, env } = session;
  let tui: TuiTest | undefined;
  try {
    const file = join(sandbox.scratch, "launch.json");
    const launch: AgentLaunch = {
      command: session.agent!.binary,
      args: [...(options.args ?? [])],
      env: { TERM: "xterm-256color", ...env },
      cwd: sandbox.workspace,
    };
    await writeFile(file, JSON.stringify(launch), { mode: 0o600 });
    tui = driver.TuiTest.ephemeral("determinalism", {
      recording: { mode: "always", directory: sandbox.scratch, format: "cast" },
    });
    const { shell_pid: pid, recording } = await tui.run(
      process.execPath,
      ["--no-warnings", LAUNCHER, file],
      // The options of the caller's Node.js are not meant for the launcher.
      { cols, rows, cwd: launch.cwd, waitReady: false, env: { NODE_OPTIONS: "" } },
    );
    if (pid === null) throw new Error("the terminal reported no process");
    const owned = ownProcess(pid, sandbox.root);
    return new AgentTerminal(profile.terminal, session, tui, owned, recording ?? undefined, timeoutMs);
  } catch (error) {
    await tui?.closeQuiet();
    const message = `Cannot start the terminal: ${(error as Error).message}`;
    const failure = error instanceof SetupError ? error : new SetupError(message, { cause: error });
    await session.discard(failure);
    throw failure;
  }
}

/** The end of a call. All its waits share it. */
interface Limit {
  timeoutMs: number;
  end: number;
}

interface Screen {
  text: string;
  lines: string[];
  /** Undefined while the agent runs. */
  exit: { code: number | null } | undefined;
}

class AgentTerminal implements Terminal {
  readonly version: string;
  readonly workspace: string;
  readonly artifacts: TerminalArtifacts;
  readonly tui: TuiTest;
  readonly #profile: TerminalProfile;
  readonly #session: Preparation;
  readonly #owned: OwnedProcess;
  readonly #recording: string | undefined;
  readonly #timeoutMs: number;
  readonly #timer: NodeJS.Timeout;
  #prompt: string | undefined;
  /** The last screen that was read. It stays available after the terminal is gone. */
  #last: Screen = { text: "", lines: [], exit: undefined };
  #timedOut = false;
  /** Ends the calls that wait for the driver. On Linux, the end of the agent does not end its blocked input. */
  readonly #stopped = new AbortController();
  #ended: Promise<TerminalResult> | undefined;

  constructor(
    profile: TerminalProfile,
    session: Preparation,
    tui: TuiTest,
    owned: OwnedProcess,
    recording: string | undefined,
    timeoutMs: number,
  ) {
    this.version = session.agent!.version;
    this.workspace = session.sandbox.workspace;
    this.artifacts = Object.assign(session.artifacts, {
      screen: join(session.artifacts.dir, "screen.txt"),
      recording: join(session.artifacts.dir, "terminal.cast"),
    });
    this.tui = tui;
    this.#profile = profile;
    this.#session = session;
    this.#owned = owned;
    this.#recording = recording;
    this.#timeoutMs = timeoutMs;
    this.#timer = setTimeout(() => void this.#stopInTime(), timeoutMs);
  }

  async ready(options?: WaitOptions): Promise<void> {
    await this.#untilReady(limitOf(options));
  }

  async send(message: string, options?: WaitOptions): Promise<void> {
    checkPrompt(message);
    // The agents remove the whitespace around a message, and Claude Code replaces tabs.
    const prompt = message.trim();
    if (/[^\P{Cc}\n]/u.test(prompt)) {
      throw new SetupError('"prompt" must not contain tabs or control characters other than newlines.');
    }
    if (lettersOf(prompt) === "") {
      throw new SetupError('"prompt" must contain a letter or a digit, to be found on the screen.');
    }
    const limit = limitOf(options);
    this.#checkFirstPrompt();
    await this.#untilReady(limit);
    // Another call can have waited at the same time.
    this.#checkFirstPrompt();
    this.#prompt = prompt;
    this.#session.server.expectPrompt(prompt);
    // A paste, because both agents treat fast typing and the Enter after it in their own way.
    await this.#input(() => this.tui.write(`\x1b[200~${prompt}\x1b[201~`), limit);
    await this.#until(
      "show the prompt in its input area",
      (screen) => this.#isEntered(screen, prompt),
      limit,
    );
    // Earlier text on the screen can look like the end of the prompt.
    const before = this.#endOfPrompt(this.#last.lines);
    await this.#input(() => this.tui.press("Enter"), limit);
    const isSubmitted = ({ lines }: Screen) => {
      const end = this.#endOfPrompt(lines);
      return end !== undefined && end !== before;
    };
    await this.#until("show the prompt in the conversation", isSubmitted, limit);
  }

  async expect(text: string | RegExp, options?: WaitOptions): Promise<void> {
    if (typeof text === "string" && text.trim() === "")
      throw new TypeError("The expected text must not be empty.");
    const what = `show ${typeof text === "string" ? JSON.stringify(text) : String(text)}`;
    await this.#until(what, (screen) => includesText(this.#output(screen), text), limitOf(options));
  }

  approve(options?: WaitOptions): Promise<void> {
    return this.#answer(this.#profile.approveKey, options);
  }

  deny(options?: WaitOptions): Promise<void> {
    return this.#answer(this.#profile.denyKey, options);
  }

  async resize(cols: number, rows: number): Promise<void> {
    checkSize(cols, rows);
    await this.#input(() => this.tui.resize(cols, rows), limitOf());
  }

  async screen(): Promise<string> {
    return (await this.#inTime(this.#read(), "read its input", limitOf())).text;
  }

  journal(): JournalRecord[] {
    return structuredClone(this.#session.server.verify().journal);
  }

  async finish(): Promise<TerminalResult> {
    const result = await this.close();
    if (result.issues.length > 0) {
      const details = ["Last screen:", this.#last.text];
      throw new TerminalError(
        describeFailure(`${result.agent} terminal session`, result, details),
        result,
      );
    }
    return result;
  }

  close(): Promise<TerminalResult> {
    this.#ended ??= this.#end();
    return this.#ended;
  }

  async #end(): Promise<TerminalResult> {
    clearTimeout(this.#timer);
    const issues: Issue[] = [];
    if (!this.#timedOut) await this.#owned.track();
    const isBlocked = !(await this.#readLast());
    let { exit } = this.#last;
    if (this.#timedOut) {
      const message = `The session did not end within ${this.#timeoutMs} ms, so the agent was stopped.`;
      issues.push({ code: "timeout", message });
    } else if (exit && exit.code !== 0) {
      const message = `The agent ended before the session, with ${describeExit(exit)}.`;
      issues.push({ code: "exit", message });
    }
    if (isBlocked) this.#owned.kill();
    else if (!this.#timedOut) exit ??= await this.#quit();
    await this.tui.closeQuiet();
    issues.push(...(await this.#owned.release()).map(cleanupIssue));
    try {
      if (this.#recording === undefined) throw new Error("The terminal was not recorded.");
      await copyFile(this.#recording, this.artifacts.recording);
    } catch (error) {
      const message = `Could not save the recording: ${(error as Error).message}`;
      issues.push({ code: "artifacts", message });
    }
    const summary = { exitCode: exit?.code ?? null, timedOut: this.#timedOut };
    const files = { [this.artifacts.screen]: `${this.#last.text}\n` };
    const result = await this.#session.conclude({ issues, files, summary });
    return { ...result, ...summary, version: this.version, artifacts: this.artifacts };
  }

  /** Lets the agent end itself, so that it completes its files. */
  async #quit(): Promise<Screen["exit"]> {
    const last = this.#last;
    try {
      for (const key of this.#profile.quitKeys) {
        await this.tui.press(key);
        for (const end = performance.now() + QUIT_MS; performance.now() < end; await delay(POLL_MS)) {
          const { exit } = await this.#read();
          if (exit) return exit;
        }
      }
    } catch {
      // The agent exited between the check and the key.
      return (await this.#read().catch(() => this.#last)).exit;
    } finally {
      // The evidence is the screen before the end.
      this.#last = last;
    }
    return undefined;
  }

  async #stopInTime(): Promise<void> {
    await this.#readLast();
    if (!this.#ended) await this.#owned.track();
    if (this.#ended) return;
    this.#timedOut = true;
    this.#owned.kill();
    this.#stopped.abort();
  }

  /** Reads the screen a last time. Returns false when the driver does not answer in time. */
  #readLast(): Promise<boolean> {
    // The caller can have closed the terminal itself through `tui`.
    const read = this.#read().then(
      () => true,
      () => true,
    );
    return Promise.race([read, delay(LAST_READ_MS, false, { ref: false })]);
  }

  #checkFirstPrompt(): void {
    if (this.#prompt !== undefined) throw new Error("A terminal session takes one prompt.");
  }

  async #answer(key: string, options?: WaitOptions): Promise<void> {
    const limit = limitOf(options);
    // Without spaces and new lines, because a new terminal size wraps the same question in another way.
    const find = ({ text }: Screen) => {
      const question = this.#profile.findPermission(text);
      return question && lettersOf(question);
    };
    const question = await this.#until("ask for a permission", find, limit);
    const countResults = () =>
      this.#session.server.verify().journal.filter(({ toolResults }) => toolResults.length > 0).length;
    const before = countResults();
    let pressed = -Infinity;
    let gone: number | undefined;
    await this.#until(
      "take the answer to its question",
      async (screen) => {
        // A new tool result proves that the agent went on, even when it already asks the same question again.
        // Other requests, such as one for a title, prove nothing.
        if (countResults() > before) return true;
        const now = performance.now();
        if (find(screen) !== question) {
          gone ??= now;
          return now - gone > GONE_MS;
        }
        gone = undefined;
        // The agents ignore keys for a moment after the question appears.
        if (now - pressed > KEY_MS) {
          pressed = now;
          await this.#input(() => this.tui.press(key), limit);
        }
        return undefined;
      },
      limit,
    );
  }

  /** The text that `expect()` searches. */
  #output({ lines, text }: Screen): string {
    if (this.#prompt === undefined) return text;
    // Without the prompt on the screen, the output below it pushed it out.
    return this.#conversation(lines)
      .slice(this.#endOfPrompt(lines) ?? 0)
      .join("\n");
  }

  #conversation(lines: readonly string[]): readonly string[] {
    return lines.slice(0, this.#profile.findInput(lines));
  }

  #endOfPrompt(lines: readonly string[]): number | undefined {
    return endOfPrompt(this.#conversation(lines), this.#prompt!, this.#profile.promptSign);
  }

  #isEntered({ lines }: Screen, prompt: string): boolean {
    const start = this.#profile.findInput(lines);
    if (start === undefined) return false;
    const input = lines.slice(start).join("\n");
    return this.#profile.collapsedPaste.test(input) || showsEndOf(prompt, input);
  }

  async #untilReady(limit: Limit): Promise<void> {
    await this.#until(
      "accept a prompt",
      ({ lines, exit }) => !exit && this.#profile.isReady(lines),
      limit,
    );
  }

  /** Repeats a check on the current screen until it returns something other than false or undefined. */
  async #until<T>(
    what: string,
    check: (screen: Screen) => T | undefined | Promise<T | undefined>,
    limit: Limit,
  ): Promise<T> {
    for (;;) {
      this.#checkOpen();
      const screen = await this.#inTime(this.#read(), what, limit);
      if (this.#timedOut) throw this.#tooLate(what);
      const found = await check(screen);
      this.#checkTime(what, limit);
      if (found !== undefined && found !== false) return found;
      if (screen.exit) throw this.#ending(what, screen.exit);
      await delay(POLL_MS);
    }
  }

  /** Stops waiting for a driver that does not answer, and does not accept an answer after the limit. */
  async #inTime<T>(answer: Promise<T>, what: string, limit: Limit): Promise<T> {
    const { signal } = this.#stopped;
    let release = () => {};
    const failed = new Promise<never>((_, reject) => {
      const time = Math.max(limit.end - performance.now(), 0);
      const timer = setTimeout(() => reject(this.#late(what, limit)), time);
      const stop = () => reject(this.#tooLate(what));
      signal.addEventListener("abort", stop);
      release = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
      };
    });
    const result = await Promise.race([answer, failed]).finally(release);
    this.#checkTime(what, limit);
    return result;
  }

  #checkTime(what: string, limit: Limit): void {
    if (performance.now() < limit.end) return;
    throw this.#timedOut ? this.#tooLate(what) : this.#late(what, limit);
  }

  #checkOpen(): void {
    if (this.#ended) throw new Error("The terminal session has already ended.");
  }

  #late(what: string, { timeoutMs }: Limit): ScreenError {
    const { exit } = this.#last;
    if (exit) return this.#ending(what, exit);
    return this.#failure(`The agent did not ${what} within ${timeoutMs} ms.`);
  }

  #ending(what: string, exit: NonNullable<Screen["exit"]>): ScreenError {
    return this.#failure(`The agent ended with ${describeExit(exit)} before it could ${what}.`);
  }

  #tooLate(what: string): ScreenError {
    return this.#failure(
      `The session reached its limit of ${this.#timeoutMs} ms before the agent could ${what}.`,
    );
  }

  #failure(message: string): ScreenError {
    const { issues } = this.#session.server.verify();
    // Missing steps are normal while the session is open.
    const rejected = issues.filter(({ code }) => code !== "missing-step");
    const { text } = this.#last;
    return new ScreenError(
      [message, ...rejected.map((issue) => issue.message), "Screen:", text].join("\n"),
      text,
    );
  }

  async #read(): Promise<Screen> {
    if (this.#timedOut) return this.#last;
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

  async #input(action: () => Promise<void>, limit: Limit): Promise<void> {
    const what = "read its input";
    if (this.#timedOut) throw this.#tooLate(what);
    // The last wait can have used up the time. No key may follow.
    this.#checkTime(what, limit);
    try {
      await this.#inTime(action(), what, limit);
    } catch (error) {
      if (error instanceof ScreenError) throw error;
      this.#checkOpen();
      const { exit } = await this.#inTime(this.#read(), what, limit);
      if (this.#timedOut) throw this.#tooLate(what);
      if (!exit) throw error;
      throw this.#failure(`The agent ended with ${describeExit(exit)} before it received the input.`);
    }
  }
}

function limitOf({ timeoutMs = DEFAULT_WAIT_MS }: WaitOptions = {}): Limit {
  checkTimeout(timeoutMs);
  return { timeoutMs, end: performance.now() + timeoutMs };
}

function describeExit({ code }: { code: number | null }): string {
  return code === null ? "a signal" : `exit code ${code}`;
}

function checkSize(cols: number, rows: number): void {
  const isValid = (value: number) => Number.isInteger(value) && value >= 10 && value <= 1_000;
  if (!isValid(cols) || !isValid(rows)) {
    throw new SetupError('"cols" and "rows" must be integers from 10 to 1000.');
  }
}

async function loadDriver(): Promise<typeof import("@microsoft/tui-test")> {
  try {
    return await import("@microsoft/tui-test");
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    const isMissing = code === "ERR_MODULE_NOT_FOUND" && message.includes(DRIVER);
    throw new SetupError(
      isMissing
        ? `openTerminal() needs the package ${DRIVER}. Install it with: npm install --save-dev ${DRIVER}`
        : `Cannot load ${DRIVER}: ${message}`,
      { cause: error },
    );
  }
}
