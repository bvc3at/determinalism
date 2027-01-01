// The entry point "determinalism/terminal". Only this file needs the optional package @microsoft/tui-test.
import { copyFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { TuiTest } from "@microsoft/tui-test";
import { type Agent, profileOf } from "./agent.ts";
import type { Permissions, TerminalProfile } from "./agents/profile.ts";
import type { SessionArtifacts } from "./artifacts.ts";
import { SetupError } from "./errors.ts";
import type { AgentLaunch } from "./external.ts";
import type { History } from "./history.ts";
import { POLL_MS, type Screen, TerminalLaunch } from "./launch.ts";
import type { Issue, JournalRecord } from "./model.ts";
import { checkTimeout } from "./process.ts";
import { endOfPrompt, includesText, lettersOf, showsEndOf, startsOfPrompt } from "./screen.ts";
import {
  causeOf,
  checkPrompt,
  cleanupIssue,
  describeFailure,
  type OpenOptions,
  type Preparation,
  prepareSession,
  type SessionResult,
} from "./session.ts";
import { reasonOf } from "./signal.ts";

const DRIVER = "@microsoft/tui-test";
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_WAIT_MS = 30_000;
/** Time for the agent to react to one key before the key is pressed again. */
const KEY_MS = 150;
/** Time for which a state of the screen must last. The agent can draw a new state in several parts. */
const STABLE_MS = 150;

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
  /**
   * Waits until the agent accepts a prompt and no longer works on an earlier one. The agent must have received the
   * last reply of its turn, except after `deny()`.
   */
  ready(options?: WaitOptions): Promise<void>;
  /**
   * Waits until the agent finished the turn before and is ready, enters the prompt, submits it, and
   * waits until the conversation shows it. The model accepts exactly this prompt, without the whitespace
   * around it. Each turn of the model takes one prompt.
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
  /** The transcripts of the agent, while the session is open. The time limit of the session ends a wait. */
  readonly history: History;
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

/**
 * At least one check of a terminal session failed. `result` holds everything that was collected. When a
 * checkpoint failed, `cause` is the error of its handler.
 */
export class TerminalError extends Error {
  override name = "TerminalError";
  readonly result: TerminalResult;

  constructor(message: string, result: TerminalResult, options?: ErrorOptions) {
    super(message, options);
    this.result = result;
  }
}

/** The screen did not show what a wait needs. When a checkpoint failed, `cause` is the error of its handler. */
export class ScreenError extends Error {
  override name = "ScreenError";
  /** The last screen of the wait. */
  readonly screen: string;

  constructor(message: string, screen: string, options?: ErrorOptions) {
    super(message, options);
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
    const launch: AgentLaunch = {
      command: session.agent!.binary,
      args: [...(options.args ?? [])],
      env: { TERM: "xterm-256color", ...env },
      cwd: sandbox.workspace,
    };
    tui = driver.TuiTest.ephemeral("determinalism", {
      recording: { mode: "always", directory: sandbox.scratch, format: "cast" },
    });
    const started = await TerminalLaunch.start(tui, launch, sandbox, { cols, rows });
    return new AgentTerminal(profile.terminal, session, started, timeoutMs);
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

/** Where the screen shows the text of a prompt. */
interface PromptOnScreen {
  /** How often it occurs. */
  count: number;
  /** Index of the first line after the occurrence that belongs to the current turn. */
  end: number | undefined;
  /** The text below that occurrence. */
  output: string;
}

class AgentTerminal implements Terminal {
  readonly version: string;
  readonly workspace: string;
  readonly artifacts: TerminalArtifacts;
  readonly history: History;
  readonly #profile: TerminalProfile;
  readonly #session: Preparation;
  readonly #launch: TerminalLaunch;
  readonly #timeoutMs: number;
  readonly #timer: NodeJS.Timeout;
  /** Number of the last turn that got a prompt. */
  #turn = 0;
  #prompt: string | undefined;
  #isSending = false;
  /** The time is over, but the agent can still run. */
  #isExpired = false;
  /** Number of the last turn that `deny()` ended. The agent does not ask the model for the rest of it. */
  #deniedTurn = 0;
  #timedOut = false;
  /** Ends the calls that wait for the driver. On Linux, the end of the agent does not end its blocked input. */
  readonly #stopped = new AbortController();
  #ended: Promise<TerminalResult> | undefined;

  constructor(
    profile: TerminalProfile,
    session: Preparation,
    launch: TerminalLaunch,
    timeoutMs: number,
  ) {
    this.version = session.agent!.version;
    this.workspace = session.sandbox.workspace;
    this.artifacts = Object.assign(session.artifacts, {
      screen: join(session.artifacts.dir, "screen.txt"),
      recording: join(session.artifacts.dir, "terminal.cast"),
    });
    this.#profile = profile;
    this.#session = session;
    this.#launch = launch;
    this.#timeoutMs = timeoutMs;
    this.#timer = setTimeout(() => void this.#stopInTime(), timeoutMs);
    // No held response may reach the agent between the limit and its end.
    session.server.interruptAfter(timeoutMs, `The session reached its limit of ${timeoutMs} ms.`);
    this.history = session.historyUntil(reasonOf(this.#stopped.signal));
  }

  get tui(): TuiTest {
    return this.#launch.tui;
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
    if (this.#isSending) throw new Error("The terminal takes one prompt at a time.");
    this.#session.server.checkNextTurn();
    this.#isSending = true;
    try {
      await this.#submit(prompt, limit);
    } finally {
      this.#isSending = false;
    }
  }

  async #submit(prompt: string, limit: Limit): Promise<void> {
    const { server } = this.#session;
    // While the agent works, it would add the prompt to the current turn.
    if (this.#turn > 0) {
      await this.#until(`finish turn ${this.#turn}`, () => server.isTurnComplete(), limit);
    }
    await this.#untilReady(limit);
    server.expectPrompt(prompt);
    this.#prompt = prompt;
    this.#turn += 1;
    // Enter clears the input area. That can uncover the prompt of an earlier turn that the pasted text had
    // pushed out, so the new prompt must differ from the screens before and after the paste.
    const idle = this.#findPrompt(this.#launch.last.lines);
    // A paste, because both agents treat fast typing and the Enter after it in their own way.
    await this.#input(() => this.tui.write(`\x1b[200~${prompt}\x1b[201~`), limit);
    await this.#until(
      "show the prompt in its input area",
      (screen) => this.#isEntered(screen, prompt),
      limit,
    );
    const entered = this.#findPrompt(this.#launch.last.lines);
    await this.#input(() => this.tui.press("Enter"), limit);
    let completed: number | undefined;
    const isSubmitted = async (screen: Screen) => {
      const now = this.#findPrompt(screen.lines);
      if (this.#isNewPrompt(now, idle) && this.#isNewPrompt(now, entered)) return true;
      // A short turn can end between two reads and look the same as the turn before.
      if (!server.isTurnComplete() || !(await this.#isIdle(screen, limit))) {
        // The agent can look idle for a moment before it goes on, so only the time without a break counts.
        completed = undefined;
        return false;
      }
      completed ??= performance.now();
      const isShown = idle.end !== undefined || now.end !== undefined;
      return isShown && performance.now() - completed > STABLE_MS;
    };
    await this.#until("show the prompt in the conversation", isSubmitted, limit);
  }

  /** Tells whether the screen shows the prompt once more than before. */
  #isNewPrompt(now: PromptOnScreen, before: PromptOnScreen): boolean {
    if (now.end === undefined) return false;
    const isMore = now.count > before.count;
    // An earlier prompt with its last output can come into view, or the rest of its output can change.
    const kept = this.#profile.keptOutput?.(before.output);
    if (kept && !(isMore && before.count > 0) && `\n${now.output}\n`.includes(`\n${kept}\n`))
      return false;
    if (isMore || before.end === undefined) return true;
    // Other text on the first screen can look like the end of the prompt.
    const output = before.output.trimEnd();
    if (output === "") return now.end !== before.end;
    // The new prompt can push the one of an earlier turn out of the screen. An earlier one keeps its output.
    return !now.output.startsWith(output);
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
    return (await this.#inTime(this.#launch.read(), "read its input", limitOf())).text;
  }

  journal(): JournalRecord[] {
    return structuredClone(this.#session.server.verify().journal);
  }

  async finish(): Promise<TerminalResult> {
    const result = await this.close();
    if (result.issues.length > 0) {
      const details = ["Last screen:", this.#launch.last.text];
      throw new TerminalError(
        describeFailure(`${result.agent} terminal session`, result, details),
        result,
        causeOf(this.#session),
      );
    }
    return result;
  }

  close(): Promise<TerminalResult> {
    this.#ended ??= this.#end();
    return this.#ended;
  }

  async #end(): Promise<TerminalResult> {
    // The agent still runs for a moment, and no held response may reach it now.
    this.#session.server.interrupt("The session ended.");
    clearTimeout(this.#timer);
    const issues: Issue[] = [];
    const launch = this.#launch;
    if (!this.#timedOut) await launch.owned.track();
    const isBlocked = !(await launch.readLast());
    let { exit } = launch.last;
    if (this.#timedOut) {
      const message = `The session did not end within ${this.#timeoutMs} ms, so the agent was stopped.`;
      issues.push({ code: "timeout", message });
    } else if (exit && exit.code !== 0) {
      const message = `The agent ended before the session, with ${describeExit(exit)}.`;
      issues.push({ code: "exit", message });
    }
    if (isBlocked) launch.owned.kill();
    else if (!this.#timedOut) exit ??= await launch.quit(this.#profile.quitKeys);
    await launch.tui.closeQuiet();
    issues.push(...(await launch.owned.release()).map(cleanupIssue));
    try {
      if (launch.recording === undefined) throw new Error("The terminal was not recorded.");
      await copyFile(launch.recording, this.artifacts.recording);
    } catch (error) {
      const message = `Could not save the recording: ${(error as Error).message}`;
      issues.push({ code: "artifacts", message });
    }
    const summary = { exitCode: exit?.code ?? null, timedOut: this.#timedOut };
    const files = { [this.artifacts.screen]: `${launch.last.text}\n` };
    const result = await this.#session.conclude({ issues, files, summary });
    return { ...result, ...summary, version: this.version, artifacts: this.artifacts };
  }

  async #stopInTime(): Promise<void> {
    const launch = this.#launch;
    this.#isExpired = true;
    await launch.readLast();
    if (!this.#ended) await launch.owned.track();
    if (this.#ended) return;
    this.#timedOut = true;
    launch.freeze();
    launch.owned.kill();
    this.#stopped.abort(new Error(`The session reached its limit of ${this.#timeoutMs} ms.`));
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
          return now - gone > STABLE_MS;
        }
        gone = undefined;
        // The agents ignore keys for a moment after the question appears.
        if (now - pressed > KEY_MS) {
          pressed = now;
          // Before the key, because the agent can take it even when the driver does not confirm it in time.
          if (key === this.#profile.denyKey) this.#deniedTurn = this.#turn;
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
    return this.#findPrompt(lines).output;
  }

  #findPrompt(lines: readonly string[]): PromptOnScreen {
    const { findInput, promptSign } = this.#profile;
    const conversation = lines.slice(0, findInput(lines));
    const occurrence = this.#turn === 1 ? "first" : "last";
    const end = endOfPrompt(conversation, this.#prompt!, promptSign, occurrence);
    return {
      count: startsOfPrompt(conversation, this.#prompt!, promptSign).length,
      end,
      // Without the prompt on the screen, the output below it pushed it out.
      output: conversation.slice(end ?? 0).join("\n"),
    };
  }

  #isEntered({ lines }: Screen, prompt: string): boolean {
    const start = this.#profile.findInput(lines);
    if (start === undefined) return false;
    const input = lines.slice(start).join("\n");
    return this.#profile.collapsedPaste.test(input) || showsEndOf(prompt, input);
  }

  async #untilReady(limit: Limit): Promise<void> {
    // The agent can look idle for a moment while a command of its turn runs, so the screen is not enough.
    const isOver = () =>
      this.#session.server.isTurnComplete() || (this.#turn > 0 && this.#deniedTurn === this.#turn);
    // A screen from before the end of the turn proves nothing, so the turn must be over before the read.
    let wasOver = isOver();
    await this.#until(
      "accept a prompt",
      async (screen) => {
        const isCurrent = wasOver && isOver();
        wasOver = isOver();
        if (!isCurrent || screen.exit || !this.#profile.isReady(screen.lines)) return false;
        return this.#isIdle(screen, limit);
      },
      limit,
    );
  }

  async #isIdle({ lines }: Screen, limit: Limit): Promise<boolean> {
    if (!this.#profile.isBusy(lines)) return true;
    const row = this.#profile.findProgress?.(lines);
    if (row === undefined) return false;
    return this.#inTime(this.#isReply(row, lines[row]!), "show whether it works", limit);
  }

  /**
   * Tells whether a line that looks like progress is a reply. Only progress has dim text after its sign and the
   * space behind it. Without a clear answer, the agent still works. The line can have changed since the last read, and
   * then it proves nothing.
   */
  async #isReply(row: number, line: string): Promise<boolean> {
    const { tui } = this.#launch;
    try {
      const { cols } = await tui.getSize();
      const cells = await tui.cells(0, row, cols, 1);
      const text = cells.map(({ char }) => char).join("");
      return text.trimEnd() === line && cells.slice(2).every(({ dim }) => !dim);
    } catch {
      return false;
    }
  }

  /** Repeats a check on the current screen until it returns something other than false or undefined. */
  async #until<T>(
    what: string,
    check: (screen: Screen) => T | undefined | Promise<T | undefined>,
    limit: Limit,
  ): Promise<T> {
    for (;;) {
      this.#checkOpen();
      const screen = await this.#inTime(this.#launch.read(), what, limit);
      if (this.#timedOut) throw this.#tooLate(what);
      const found = await check(screen);
      this.#checkTime(what, limit);
      // Before a match, because the agent can look ready again after the error of the model.
      // After the time limit, it is only a consequence. The wait takes no match then and reports the limit soon.
      const failure = this.#isExpired ? undefined : this.#session.server.checkpointFailure();
      if (failure) {
        throw screen.exit
          ? this.#ending(what, screen.exit)
          : this.#failure(`The agent cannot ${what}, because ${failure.message}.`);
      }
      const isFound = found !== undefined && found !== false;
      if (isFound && !this.#isExpired) return found;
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
    const { exit } = this.#launch.last;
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
    const { text } = this.#launch.last;
    return new ScreenError(
      [message, ...rejected.map((issue) => issue.message), "Screen:", text].join("\n"),
      text,
      causeOf(this.#session),
    );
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
      const { exit } = await this.#inTime(this.#launch.read(), what, limit);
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
