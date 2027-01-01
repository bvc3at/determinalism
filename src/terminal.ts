// The entry point "determinalism/terminal". Only this file needs the optional package @microsoft/tui-test.
import { copyFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { TuiTest } from "@microsoft/tui-test";
import { type Agent, profileOf } from "./agent.ts";
import type { Permissions, TerminalProfile } from "./agents/profile.ts";
import type { SessionArtifacts } from "./artifacts.ts";
import { copyHistory, type HistoryExpectation } from "./conversation.ts";
import { SetupError } from "./errors.ts";
import type { History } from "./history.ts";
import { closeDriver, POLL_MS, type Screen, type Size, TerminalLaunch } from "./launch.ts";
import type { Issue, JournalRecord } from "./model.ts";
import { checkTimeout } from "./process.ts";
import { endOfPrompt, includesText, lettersOf, showsEndOf, startsOfPrompt } from "./screen.ts";
import {
  causeOf,
  checkPrompt,
  cleanupIssue,
  copyForkPlan,
  describeFailure,
  type ForkPlan,
  type ModelSessionOptions,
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
  /** Time limit for the whole session, from the first start of the agent. Default: 60 seconds. */
  timeoutMs?: number;
}

export interface WaitOptions {
  /** Time limit for the whole call. Default: 30 seconds. */
  timeoutMs?: number;
}

export interface SendOptions extends WaitOptions {
  /**
   * What the model said earlier in the conversation. The first request of the turn must agree with it. In
   * any case, the agent must continue the conversation of the session with its whole history.
   */
  history?: HistoryExpectation;
}

export interface ForkOptions extends WaitOptions, Pick<ModelSessionOptions, "model" | "checkpoints"> {}

/** The files of a terminal session. After a restart, they come from the last process of the agent. */
export interface TerminalArtifacts extends SessionArtifacts {
  /** The screen at the end of the session, before the agent was asked to quit. */
  screen: string;
  /** Everything that the terminal received, with times, in the asciicast format. */
  recording: string;
}

/** One process of the agent. A session has more than one after `stop()` and `resume()`. */
export interface TerminalProcess {
  pid: number;
  /** Null when a signal ended it, or when the terminal did not report its end. */
  exitCode: number | null;
  /** File with its last screen, before it was asked to quit. */
  screen: string;
  /** File with everything that its terminal received. */
  recording: string;
}

export interface TerminalResult extends SessionResult {
  /** Output of the agent's `--version`. */
  version: string;
  /**
   * Exit code of the last agent process. Null when a signal ended it, or when the terminal did not report its
   * end.
   */
  exitCode: number | null;
  /** The session exceeded its time limit. */
  timedOut: boolean;
  /** Every process of the agent, in order. */
  processes: TerminalProcess[];
  /** The results of the conversations that `fork()` started, in order. */
  forks: TerminalResult[];
  artifacts: TerminalArtifacts;
}

/** A real agent in a terminal. Every wait has a time limit. */
export interface Terminal {
  /** Output of the agent's `--version`. */
  readonly version: string;
  readonly workspace: string;
  readonly artifacts: TerminalArtifacts;
  /**
   * The terminal itself, for input and checks that this interface does not offer. Every process of the agent
   * has its own, so read this property again after `resume()`.
   */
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
  send(prompt: string, options?: SendOptions): Promise<void>;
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
  /**
   * Waits until the agent finished its turn, and ends it together with its terminal. The files, the model and
   * the history stay available. Then only `resume()`, `fork()`, `finish()` and `close()` can follow.
   */
  stop(options?: WaitOptions): Promise<void>;
  /**
   * Starts the agent again after `stop()`, and waits until it accepts a prompt. The new process continues the
   * conversation by the ID that the agent gave it. The next turn proves that it has the whole history.
   */
  resume(options?: WaitOptions): Promise<void>;
  /**
   * Lets the agent copy its conversation, and continues the copy in a process of its own. Waits until all turns ended
   * and until the new agent accepts a prompt. `model` has only the turns after this point. The first turn proves that
   * the new conversation has another ID and exactly the history until now.
   *
   * Both conversations work in the same workspace and take their turns one after the other. `close()` of the fork
   * leaves this terminal open. The end of this terminal also ends the fork. A fork cannot fork again.
   *
   * @throws {SetupError} when the agent could not be started. This terminal stays usable.
   */
  fork(options: ForkOptions): Promise<Terminal>;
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
  try {
    const launch = await startAgent(driver, session, session.args, { cols, rows });
    const deadline = performance.now() + timeoutMs;
    return new AgentTerminal(profile.terminal, session, launch, {
      driver,
      timeoutMs,
      deadline,
      terminals: [],
      isBusy: false,
    });
  } catch (error) {
    await session.discard(error);
    throw error;
  }
}

type Driver = typeof import("@microsoft/tui-test");

/** Starts a process of the agent in a new terminal. */
async function startAgent(
  driver: Driver,
  { sandbox, env, agent }: Preparation,
  args: readonly string[],
  size: Size,
): Promise<TerminalLaunch> {
  let tui: TuiTest | undefined;
  try {
    tui = driver.TuiTest.ephemeral("determinalism", {
      recording: { mode: "always", directory: sandbox.scratch, format: "cast" },
    });
    const launch = {
      command: agent!.binary,
      args: [...args],
      env: { TERM: "xterm-256color", ...env },
      cwd: sandbox.workspace,
    };
    return await TerminalLaunch.start(tui, launch, sandbox, size);
  } catch (error) {
    if (tui) await closeDriver(tui);
    const message = `Cannot start the terminal: ${(error as Error).message}`;
    throw error instanceof SetupError ? error : new SetupError(message, { cause: error });
  }
}

/** What the end of the parent knows about a fork whose processes have ended. */
interface ForkEnd {
  fork: AgentTerminal;
  /** The caller did not close it. */
  wasOpen: boolean;
  /** What is still left of a fork that the caller closed. */
  leftovers: Issue[];
}

function incompleteEnd(error: unknown): Issue[] {
  return [cleanupIssue(`Could not end it completely: ${(error as Error).message}`)];
}

/** What all conversations of a run share. */
interface TerminalRun {
  driver: Driver;
  timeoutMs: number;
  /** When the run reaches its time limit. */
  deadline: number;
  /** The first terminal, which owns the run, and then its forks. */
  terminals: AgentTerminal[];
  /** One of `send()`, `stop()`, `resume()` and `fork()` goes on in one of them. */
  isBusy: boolean;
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
  readonly #run: TerminalRun;
  /** Size of the terminal of the next process. */
  #size: Size;
  /** Every process of the agent, in order. */
  readonly #launches: TerminalLaunch[];
  /** The last process has ended, and `resume()` can start another one. */
  #isStopped = false;
  /**
   * The end of a process or the start of the next one, while it goes on. It has its own time limits, and it can
   * outlast the call that began it.
   */
  #change: Promise<unknown> | undefined;
  /** `stop()` failed after it asked the agent to quit, so the agent can still do it. */
  #canEndLate = false;
  /** The process that `stop()` ended, but could not clean up completely. */
  #unclean: TerminalLaunch | undefined;
  readonly #timer: NodeJS.Timeout;
  /** Number of the last turn that got a prompt. */
  #turn = 0;
  /** The prompt of that turn. Undefined until the current process gets one. */
  #prompt: string | undefined;
  /** Number of the last turn that `deny()` ended. The agent does not ask the model for the rest of it. */
  #deniedTurn = 0;
  #timedOut = false;
  /** Ends the calls that wait for the driver. On Linux, the end of the agent does not end its blocked input. */
  readonly #limitReached = new AbortController();
  #ended: Promise<TerminalResult> | undefined;
  /** Ends the waits of this terminal for the files of another one. */
  #noteClose = () => {};
  readonly #closes = new Promise<void>((resolve) => {
    this.#noteClose = resolve;
  });
  /** `#ended` is over, with all saved files. */
  #isSaved = false;
  /** A new process of this terminal, or of its fork, starts and can already change the shared files. */
  #isStarting = false;
  /** The first part of `#ended`, before any file is saved. Returns what went wrong, and never fails. */
  #halted: Promise<Issue[]> | undefined;
  /** The failed checkpoint of a fork that this terminal ended. */
  #forkCause: ErrorOptions = {};

  constructor(profile: TerminalProfile, session: Preparation, launch: TerminalLaunch, run: TerminalRun) {
    this.version = session.agent!.version;
    this.workspace = session.sandbox.workspace;
    this.artifacts = Object.assign(session.artifacts, {
      screen: join(session.artifacts.dir, "screen.txt"),
      recording: join(session.artifacts.dir, "terminal.cast"),
    });
    this.#profile = profile;
    this.#session = session;
    this.#launches = [launch];
    this.#size = launch.size;
    this.#run = run;
    run.terminals.push(this);
    // The start of a fork can have outlasted the limit.
    const left = Math.max(Math.ceil(run.deadline - performance.now()), 1);
    this.#timer = setTimeout(() => void this.#stopInTime(), left);
    // No held response may reach the agent between the limit and its end.
    session.server.interruptAfter(left, `The session reached its limit of ${run.timeoutMs} ms.`);
    this.history = session.historyUntil(reasonOf(this.#limitReached.signal));
  }

  /** The process that runs, or the last one. */
  get #launch(): TerminalLaunch {
    return this.#launches.at(-1)!;
  }

  get #isFork(): boolean {
    return this !== this.#run.terminals[0];
  }

  get tui(): TuiTest {
    this.#checkRunning();
    return this.#launch.tui;
  }

  async ready(options?: WaitOptions): Promise<void> {
    await this.#untilReady(limitOf(options));
  }

  async send(message: string, options: SendOptions = {}): Promise<void> {
    checkPrompt(message);
    // The agents remove the whitespace around a message, and Claude Code replaces tabs.
    const prompt = message.trim();
    if (/[^\P{Cc}\n]/u.test(prompt)) {
      throw new SetupError('"prompt" must not contain tabs or control characters other than newlines.');
    }
    if (lettersOf(prompt) === "") {
      throw new SetupError('"prompt" must contain a letter or a digit, to be found on the screen.');
    }
    // A copy, because the caller can change its lists while this call waits.
    const history = copyHistory(options.history);
    const limit = limitOf(options);
    await this.#alone(limit, async () => {
      this.#session.server.checkNextTurn();
      await this.#submit(prompt, history, limit);
    });
  }

  async stop(options?: WaitOptions): Promise<void> {
    const limit = limitOf(options);
    await this.#alone(limit, async () => {
      this.#checkOpen();
      if (this.#turn === 0) {
        throw new Error("The agent can stop only after a turn, because it has no conversation before.");
      }
      if (this.#prompt === undefined) {
        throw new Error(
          "The agent can stop only after a turn of its own, because no request showed yet that it " +
            "continues the conversation.",
        );
      }
      await this.#untilTurnEnds(limit);
      const leftovers = await this.#changeProcess("end", limit, async () => {
        const launch = this.#launch;
        // The children of the agent have no parent after its end, and it can end while the driver tells the size.
        await launch.owned.track();
        this.#size = (await launch.readSize()) ?? this.#size;
        await launch.owned.track();
        await launch.readLast();
        // An end before the first key is a crash, as in #endProcess().
        const { exit } = launch.last;
        if (exit && exit.code !== 0) return [];
        const end = Math.min(limit.end, this.#run.deadline);
        const hasEnded = await launch.quit(this.#profile.quitKeys, end);
        // Without a key, the agent was not asked to quit, and its end has another reason.
        if (!hasEnded) this.#canEndLate ||= launch.isAsked;
        const isCrash = !launch.isAsked && launch.last.exit?.code !== 0;
        if (!hasEnded || isCrash) return [];
        this.#isStopped = true;
        return this.#release(launch);
      });
      if (leftovers.length > 0) throw this.#failure(`The agent ended. ${leftovers.join(" ")}`);
      if (!this.#isStopped) this.#checkOpen();
      if (this.#timedOut || performance.now() >= this.#run.deadline) throw this.#tooLate("end");
      const { exit } = this.#launch.last;
      if (!this.#isStopped && exit) throw this.#ending("be asked to end", exit);
      if (!this.#isStopped) throw this.#failure("The agent did not end itself.");
    });
  }

  async resume(options?: WaitOptions): Promise<void> {
    const limit = limitOf(options);
    await this.#alone(limit, async () => {
      if (!this.#isStopped) {
        this.#checkOpen();
        throw new Error("The agent still runs. Call stop() before resume().");
      }
      // Without another turn, no request would show which conversation the new process has.
      this.#session.server.checkNextTurn();
      const id = this.#nativeId("resume");
      await this.#untilOthersSaved(limit);
      await this.#whileStarting(async () => {
        const leftovers = await this.#changeProcess("start", limit, async () => {
          // What the last process left behind must not work next to the new one.
          const left = this.#unclean ? await this.#release(this.#unclean) : [];
          if (left.length > 0) return left;
          const args = this.#profile.resumeArgs(id, this.#session.args);
          await this.#beginStart(limit);
          this.#launches.push(await startAgent(this.#run.driver, this.#session, args, this.#size));
          this.#isStopped = false;
          this.#canEndLate = false;
          // The new process draws the earlier turns again, so everything on its screen is new output.
          this.#prompt = undefined;
          return [];
        });
        if (leftovers.length > 0) {
          throw this.#failure(`The agent cannot start again. ${leftovers.join(" ")}`);
        }
        await this.#untilReady(limit);
      });
    });
  }

  /** The agent's own ID of the conversation, for its command line. */
  #nativeId(what: string): string {
    const id = this.#session.server.conversationId();
    if (id === undefined) {
      throw new Error(`The agent did not send an ID of its conversation, so it cannot ${what} it.`);
    }
    // Any client can send an ID, and one like "--last" would be an option of the agent.
    if (!/^\w[\w-]*$/.test(id)) {
      throw new Error(`The agent sent the ID ${JSON.stringify(id)}, which cannot name a conversation.`);
    }
    return id;
  }

  async fork(options: ForkOptions): Promise<Terminal> {
    if (this.#isFork) {
      throw new Error("A fork cannot fork again. Call fork() of the terminal from openTerminal().");
    }
    // A copy, because the caller can change its model while this call waits.
    const plan = copyForkPlan({ ...options });
    const limit = limitOf(options);
    let fork: Terminal | undefined;
    await this.#alone(limit, async () => {
      if (this.#ended) throw new Error("The terminal session has already ended.");
      if (this.#turn === 0) {
        throw new Error("The agent can fork only after a turn, because it has no conversation before.");
      }
      if (!this.#isStopped) await this.#untilTurnEnds(limit);
      await this.#untilOthersEnd(limit);
      const id = this.#nativeId("fork");
      await this.#untilSaved(limit);
      // Another conversation can have started to close meanwhile.
      await this.#untilOthersSaved(limit);
      fork = await this.#whileStarting(() => this.#startFork(id, plan, limit));
    });
    return fork!;
  }

  /** Waits until a new process can read the whole conversation. The screen and the model can be ahead of the disk. */
  async #untilSaved(limit: Limit): Promise<void> {
    const what = "write its last reply to its transcript";
    for (;;) {
      // After the end, the transcript is gone. Without #checkOpen(), because an agent that is stopped can fork.
      if (this.#ended) throw new Error("The terminal session has already ended.");
      if (await this.#inTime(this.#session.isReplySaved(), what, limit)) return;
      await delay(POLL_MS);
    }
  }

  /** Starts the agent with a copy of the conversation. Nobody gets the fork when this fails, so it ends then. */
  async #startFork(id: string, plan: ForkPlan, limit: Limit): Promise<AgentTerminal> {
    const { terminals } = this.#run;
    let fork: AgentTerminal | undefined;
    let isAbandoned = false;
    try {
      const leftovers = await this.#changeProcess("start its fork", limit, async () => {
        const left = this.#unclean ? await this.#release(this.#unclean) : [];
        if (left.length > 0) return left;
        const session = await this.#session.fork({
          ...plan,
          point: {
            // The first terminal is no fork.
            number: terminals.length,
            outputs: this.#session.server.outputs(),
            knownIds: () => terminals.flatMap((terminal) => terminal.#session.server.conversationIds()),
          },
        });
        try {
          const args = this.#profile.forkArgs(id, session.args);
          await this.#beginStart(limit);
          const launch = await startAgent(this.#run.driver, session, args, this.#size);
          fork = new AgentTerminal(this.#profile, session, launch, this.#run);
        } catch (error) {
          await session.discard(error);
          throw error;
        }
        if (isAbandoned) await fork.#abandon();
        return [];
      });
      if (leftovers.length > 0) {
        throw this.#failure(`The agent cannot fork. ${leftovers.join(" ")}`);
      }
      await fork!.#untilReady(limit);
      return fork!;
    } catch (error) {
      isAbandoned = true;
      if (fork) void this.#remember(fork.#abandon());
      throw error;
    }
  }

  /** Waits for the turns of the other conversations. All of them work with the same files. */
  async #untilOthersEnd(limit: Limit): Promise<void> {
    for (const other of this.#run.terminals) {
      if (other === this) continue;
      const what = `finish turn ${other.#turn} of another conversation of the run`;
      while (await other.#isInTurn(what, limit)) await delay(POLL_MS);
    }
    await this.#untilOthersSaved(limit);
    // The caller registers a prompt or starts a process next, and nobody could take that back.
    const what = "wait for the other conversations of the run";
    if (this.#timedOut) throw this.#tooLate(what);
    this.#checkTime(what, limit);
  }

  /**
   * Waits for the other terminals that close. Until its process is gone, an agent can change the shared files, and after
   * that, its copy of the workspace must not change halfway.
   */
  async #untilOthersSaved(limit: Limit): Promise<void> {
    const what = "get its turn, because a closed conversation still ends or saves its files,";
    // From the first one again each time, because another one can have started to close during the wait.
    for (;;) {
      // Without #checkOpen(), because an agent that is stopped can fork.
      if (this.#ended) throw new Error("The terminal session has already ended.");
      const other = this.#findSaving();
      if (!other) return;
      const saved = other.#ended!.catch(() => undefined);
      // The end of this terminal must not wait for the files of another one.
      await this.#inTime(Promise.race([saved, this.#closes]), what, limit);
    }
  }

  /** Another terminal that closes and has not saved all its files. */
  #findSaving(): AgentTerminal | undefined {
    return this.#run.terminals.find((other) => other !== this && other.#ended && !other.#isSaved);
  }

  /**
   * The last step before a new process. Nothing waits between the check of the other terminals and the note that makes
   * their copies wait.
   */
  async #beginStart(limit: Limit): Promise<void> {
    while (this.#ended || this.#findSaving()) await this.#untilOthersSaved(limit);
    // The preparation can have used up the time. The call has failed then, and nobody waits for the process.
    if (this.#timedOut) throw this.#tooLate("start");
    this.#checkTime("start", limit);
    this.#isStarting = true;
  }

  /** Runs a call that starts a process. At its limit, the start can go on, and then it is over later. */
  async #whileStarting<T>(start: () => Promise<T>): Promise<T> {
    const end = () => {
      this.#isStarting = false;
    };
    try {
      return await start();
    } finally {
      if (this.#change) void this.#change.then(end, end);
      else end();
    }
  }

  /** Waits for a process that another terminal has begun to start, so that the copy has all or nothing of its start. */
  async #untilOthersStarted(): Promise<void> {
    while (this.#run.terminals.some((other) => other !== this && other.#isStarting)) {
      await delay(POLL_MS);
    }
  }

  /** Tells whether the agent can still work on a turn. After its end or a failed checkpoint, it cannot. */
  async #isInTurn(what: string, limit: Limit): Promise<boolean> {
    if (this.#ended || this.#isStopped || this.#turn === 0) return false;
    let screen: Screen;
    try {
      screen = await this.#read(what, limit);
    } catch (error) {
      // The caller can have closed this terminal during the read.
      if (this.#ended) return false;
      throw error;
    }
    const { server } = this.#session;
    const isOver = server.isTurnComplete() || server.checkpointFailure() !== undefined;
    return !screen.exit && !(isOver && (await this.#isIdle(screen, limit)));
  }

  /** Runs an operation that must not overlap with another one of the run. */
  async #alone(limit: Limit, operation: () => Promise<void>): Promise<void> {
    if (this.#run.isBusy) {
      throw new Error("A run does only one of send(), stop(), resume() and fork() at a time.");
    }
    this.#run.isBusy = true;
    try {
      // A call of another terminal can also have run out of time, and its process would look like a leftover here.
      for (const terminal of this.#run.terminals) {
        const rest = terminal.#change?.catch(() => undefined);
        if (rest) await this.#inTime(rest, "complete the call before", limit);
      }
      await this.#noteLateEnd(limit);
      await operation();
    } finally {
      this.#run.isBusy = false;
    }
  }

  /** Waits for the rest of a stop() or resume() that ran out of time. Its error went to its own caller. */
  async #afterChange(limit: Limit): Promise<void> {
    const rest = this.#change?.catch(() => undefined);
    if (rest) await this.#inTime(rest, "complete the call before", limit);
  }

  /** Completes a stop() that failed, when the agent ended after all. */
  async #noteLateEnd(limit: Limit): Promise<void> {
    const launch = this.#launch;
    if (this.#ended || this.#isStopped || !this.#canEndLate) return;
    if (!(await this.#read("end", limit)).exit) return;
    await this.#changeProcess("end", limit, () => {
      this.#isStopped = true;
      launch.keepScreen();
      return this.#release(launch);
    });
  }

  /**
   * Ends or starts a process. Returns what could not be cleaned up. At the limit, only the call ends. The end of
   * the session waits for the change, so that no process stays behind.
   */
  async #changeProcess(what: string, limit: Limit, change: () => Promise<string[]>): Promise<string[]> {
    if (this.#ended) throw new Error("The terminal session has already ended.");
    if (this.#timedOut) throw this.#tooLate(what);
    return this.#inTime(this.#remember(change()), what, limit);
  }

  /** Lets the next call and the end of the session wait for a change. */
  #remember<T>(change: Promise<T>): Promise<T> {
    const changed = change.finally(() => {
      this.#change = undefined;
    });
    this.#change = changed;
    return changed;
  }

  /** Cleans up after a process. Explains what is left, and remembers the process then. */
  async #release(launch: TerminalLaunch): Promise<string[]> {
    const leftovers = await launch.release();
    this.#unclean = leftovers.length > 0 ? launch : undefined;
    return leftovers;
  }

  /** Waits until the agent received the reply of its turn and is idle. */
  async #untilTurnEnds(limit: Limit): Promise<void> {
    if (this.#turn > 0) {
      const isComplete = () => this.#session.server.isTurnComplete();
      await this.#until(`finish turn ${this.#turn}`, isComplete, limit);
    }
    await this.#untilReady(limit);
  }

  async #submit(prompt: string, history: SendOptions["history"], limit: Limit): Promise<void> {
    const { server } = this.#session;
    // While the agent works, it would add the prompt to the current turn.
    await this.#untilTurnEnds(limit);
    await this.#untilOthersEnd(limit);
    // Nothing waits between the last check and the prompt. Another terminal can start to close before it.
    while (this.#ended || this.#findSaving()) await this.#untilOthersSaved(limit);
    server.expectPrompt(prompt, { history });
    // The agent ignored the quit keys, so its end would now have another reason.
    this.#canEndLate = false;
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
    this.#size = { cols, rows };
  }

  async screen(): Promise<string> {
    this.#checkRunning();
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
        { ...this.#forkCause, ...causeOf(this.#session) },
      );
    }
    return result;
  }

  close(): Promise<TerminalResult> {
    this.#noteClose();
    this.#ended ??= this.#end().finally(() => {
      this.#isSaved = true;
    });
    return this.#ended;
  }

  async #end(): Promise<TerminalResult> {
    // The agents that end here still run for a moment, and no held response may reach them now.
    for (const terminal of this.#isFork ? [this] : this.#run.terminals) {
      terminal.#session.server.interrupt("The session ended.");
    }
    clearTimeout(this.#timer);
    const endings: ForkEnd[] = [];
    this.#halted = this.#halt(endings);
    const own = await this.#halted;
    if (this.#isFork) {
      await this.#untilOthersStarted();
      // When the run ends, no agent may change the workspace during the copy.
      await this.#run.terminals[0]!.#halted;
    }
    const issues: Issue[] = [];
    if (this.#timedOut) {
      const message = `The session did not end within ${this.#run.timeoutMs} ms, so the agent was stopped.`;
      issues.push({ code: "timeout", message });
    }
    const forks: TerminalResult[] = [];
    // The forks still copy files from the sandbox, which goes away at the end.
    issues.push(...(await this.#collectForks(endings, forks)), ...own);
    const files: Record<string, string> = {};
    const processes: TerminalProcess[] = [];
    for (const [index, { pid, last, recording: source }] of this.#launches.entries()) {
      const { screen, recording } = this.#pathsOf(index);
      processes.push({ pid, exitCode: last.exit?.code ?? null, screen, recording });
      files[screen] = `${last.text}\n`;
      try {
        if (source === undefined) throw new Error("The terminal was not recorded.");
        await copyFile(source, recording);
      } catch (error) {
        const message = `Could not save the recording: ${(error as Error).message}`;
        issues.push({ code: "artifacts", message });
      }
    }
    const { exitCode } = processes.at(-1)!;
    const summary = { exitCode, timedOut: this.#timedOut, processes };
    // Each fork has a report of its own.
    const reports = forks.map(({ artifacts }) => artifacts.report);
    const result = await this.#session.conclude({
      issues,
      files,
      summary: { ...summary, forks: reports },
    });
    return { ...result, ...summary, forks, version: this.version, artifacts: this.artifacts };
  }

  /**
   * Ends the processes and the model servers of this terminal, after those of its forks. Saves no files, because that has
   * no time limit. A failure holds back nothing else.
   */
  async #halt(endings: ForkEnd[]): Promise<Issue[]> {
    // An error belongs to the caller of stop() or resume().
    await this.#change?.catch(() => undefined);
    if (!this.#isFork)
      for (const fork of this.#run.terminals.slice(1)) endings.push(await fork.#haltFork());
    const issues = await (this.#isStopped ? this.#releaseAgain() : this.#endProcess()).catch(
      incompleteEnd,
    );
    await this.#session.stop();
    return issues;
  }

  /** Tries once more to stop what a process left behind. */
  async #releaseAgain(): Promise<Issue[]> {
    return this.#unclean ? (await this.#release(this.#unclean)).map(cleanupIssue) : [];
  }

  /** Ends a fork that nobody gets. Does not wait for its files, because they can wait for the end of the parent. */
  async #abandon(): Promise<void> {
    this.close().catch(() => undefined);
    await this.#halted;
  }

  /** Ends the processes of a fork for its parent. What a closed fork could not stop gets another chance. */
  async #haltFork(): Promise<ForkEnd> {
    const wasOpen = this.#ended === undefined;
    await this.#abandon();
    const leftovers = wasOpen ? [] : await this.#releaseAgain().catch(incompleteEnd);
    return { fork: this, wasOpen, leftovers };
  }

  /** Collects the results of the forks. Nobody has seen the issues of a fork that was still open. */
  async #collectForks(endings: readonly ForkEnd[], results: TerminalResult[]): Promise<Issue[]> {
    const issues: Issue[] = [];
    for (const [index, { fork, wasOpen, leftovers }] of endings.entries()) {
      const own = [...leftovers];
      try {
        const result = await fork.close();
        results.push(result);
        if (wasOpen) {
          own.push(...result.issues);
          this.#forkCause = { ...causeOf(fork.#session), ...this.#forkCause };
        }
      } catch (error) {
        // The first conversation still needs its own end.
        own.push(...incompleteEnd(error));
      }
      issues.push(
        ...own.map(({ code, message }) => ({ code, message: `Fork ${index + 1}: ${message}` })),
      );
    }
    return issues;
  }

  /** Ends the process that still runs, with everything that it started. */
  async #endProcess(): Promise<Issue[]> {
    const launch = this.#launch;
    const issues: Issue[] = [];
    await launch.owned.track();
    const isBlocked = !(await launch.readLast());
    // stop() can have asked the agent to quit, and it did so only now.
    let isAsked = this.#canEndLate;
    if (launch.last.exit) {
      if (isAsked) launch.keepScreen();
    } else {
      const canQuit = !isBlocked && !this.#timedOut;
      const hasEnded = canQuit && (await launch.quit(this.#profile.quitKeys));
      isAsked ||= canQuit && launch.isAsked;
      if (!hasEnded) {
        const isRunning = await launch.prepareKill();
        if (canQuit || (isAsked && launch.last.exit)) launch.keepScreen();
        // The end by the signal is no crash.
        launch.freeze();
        launch.owned.kill(isRunning);
      }
    }
    const { exit } = launch.last;
    if (!this.#timedOut && !isAsked && exit && exit.code !== 0) {
      const message = `The agent ended before the session, with ${describeExit(exit)}.`;
      issues.push({ code: "exit", message });
    }
    issues.push(...(await this.#release(launch)).map(cleanupIssue));
    return issues;
  }

  /** The files of a process. The last one has the paths of a session without a restart. */
  #pathsOf(index: number): Pick<TerminalProcess, "screen" | "recording"> {
    const { dir, screen, recording } = this.artifacts;
    if (index === this.#launches.length - 1) return { screen, recording };
    return {
      screen: join(dir, `screen-${index + 1}.txt`),
      recording: join(dir, `terminal-${index + 1}.cast`),
    };
  }

  async #stopInTime(): Promise<void> {
    // Every wait ends now, also when the driver does not answer. The cleanup goes on.
    this.#reachLimit();
    await this.#change?.catch(() => undefined);
    // Between two processes, only the rest of the last one can still run.
    if (this.#unclean && !this.#ended) {
      await this.#remember(this.#release(this.#unclean)).catch(() => undefined);
    }
    const launch = this.#isStopped ? undefined : this.#launch;
    await launch?.readLast();
    const isRunning = !this.#ended && (await launch?.prepareKill());
    if (this.#ended) return;
    launch?.freeze();
    launch?.owned.kill(isRunning === true);
  }

  #reachLimit(): void {
    this.#timedOut = true;
    const reason = `The session reached its limit of ${this.#run.timeoutMs} ms.`;
    // First, because close() can follow the end of a wait at once, and has another reason.
    this.#session.server.interrupt(reason);
    this.#limitReached.abort(new Error(reason));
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
    const isDenial = key === this.#profile.denyKey;
    let pressed = -Infinity;
    let gone: number | undefined;
    await this.#until(
      "take the answer to its question",
      async (screen) => {
        // A new tool result proves that the agent went on, even when it already asks the same question again.
        // Other requests, such as one for a title, prove nothing.
        if (!isDenial && countResults() > before) return true;
        const open = find(screen);
        // A denied turn is over, so the agent is idle. While it works, it can show its question again.
        const isTaken = isDenial
          ? !open && this.#profile.isReady(screen.lines) && (await this.#isIdle(screen, limit))
          : open !== question;
        const now = performance.now();
        if (isTaken) {
          gone ??= now;
          return now - gone > STABLE_MS;
        }
        gone = undefined;
        // The agents ignore keys for a moment after the question appears.
        if (open && now - pressed > KEY_MS) {
          pressed = now;
          // Before the key, because the agent can take it even when the driver does not confirm it in time.
          if (isDenial) this.#deniedTurn = this.#turn;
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
    // A fork also shows the turns before it.
    const occurrence = this.#turn === 1 && !this.#isFork ? "first" : "last";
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
    // A resume() that ran out of time can still start the process that this wait is about.
    await this.#afterChange(limit);
    for (;;) {
      this.#checkOpen();
      const screen = await this.#read(what, limit);
      if (this.#timedOut) throw this.#tooLate(what);
      const found = await check(screen);
      this.#checkTime(what, limit);
      // Before a match, because the agent can look ready again after the error of the model.
      // After the time limit, it is only a consequence. The wait takes no match then and reports the limit soon.
      const failure = this.#timedOut ? undefined : this.#session.server.checkpointFailure();
      if (failure) {
        throw screen.exit
          ? this.#ending(what, screen.exit)
          : this.#failure(`The agent cannot ${what}, because ${failure.message}.`);
      }
      const isFound = found !== undefined && found !== false;
      if (isFound && !this.#timedOut) return found;
      if (screen.exit) throw this.#ending(what, screen.exit);
      await delay(POLL_MS);
    }
  }

  async #read(what: string, limit: Limit): Promise<Screen> {
    try {
      return await this.#inTime(this.#launch.read(), what, limit);
    } catch (error) {
      // stop() or close() can have closed the terminal during the wait.
      this.#checkOpen();
      throw error;
    }
  }

  /** Stops waiting for a driver that does not answer, and does not accept an answer after the limit. */
  async #inTime<T>(answer: Promise<T>, what: string, limit: Limit): Promise<T> {
    const { signal } = this.#limitReached;
    let release = () => {};
    const failed = new Promise<never>((_, reject) => {
      const time = Math.max(limit.end - performance.now(), 0);
      const timer = setTimeout(() => reject(this.#late(what, limit)), time);
      const stop = () => reject(this.#tooLate(what));
      signal.addEventListener("abort", stop);
      // The event does not come again for a wait that starts after the limit.
      if (signal.aborted) stop();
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
    this.#checkRunning();
  }

  #checkRunning(): void {
    if (this.#isStopped) throw new Error("The agent is stopped. Call resume() to start it again.");
  }

  #late(what: string, { timeoutMs }: Limit): ScreenError {
    const { exit } = this.#launch.last;
    if (exit && !this.#isStopped) return this.#ending(what, exit);
    return this.#failure(`The agent did not ${what} within ${timeoutMs} ms.`);
  }

  #ending(what: string, exit: NonNullable<Screen["exit"]>): ScreenError {
    return this.#failure(`The agent ended with ${describeExit(exit)} before it could ${what}.`);
  }

  #tooLate(what: string): ScreenError {
    return this.#failure(
      `The session reached its limit of ${this.#run.timeoutMs} ms before the agent could ${what}.`,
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

async function loadDriver(): Promise<Driver> {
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
