import { appendFileSync, closeSync, constants, openSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import type { AgentProfile } from "./agents/profile.ts";
import type { SessionArtifacts } from "./artifacts.ts";
import type { HistoryExpectation } from "./conversation.ts";
import type { History } from "./history.ts";
import type { Issue, JournalRecord } from "./model.ts";
import { findProcessesInside } from "./process.ts";
import {
  causeOf,
  checkPrompt,
  cleanupIssue,
  describeFailure,
  type ModelSessionOptions,
  type OpenOptions,
  prepareSession,
  type SessionResult,
} from "./session.ts";

/** Time for the processes of the owner to end after the owner said that it is done. */
const EXIT_WAIT_MS = 2_000;
/**
 * The command knows the path of the events file and can put a named pipe there. Without O_NONBLOCK,
 * opening a pipe that nobody reads would block the model server and every time limit.
 */
const APPEND = constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NONBLOCK;

/** The files of a session that another program drives. */
export interface ExternalArtifacts extends SessionArtifacts {
  /**
   * One JSON line per request, written before the agent receives the response. Other programs can
   * read the file while the session is open.
   */
  events: string;
}

export interface ExternalResult extends SessionResult {
  artifacts: ExternalArtifacts;
}

/** A model server and a sandbox that wait for a client. */
export interface Session {
  /** Origin of the model server, without a trailing slash. */
  readonly modelUrl: string;
  /** The key that a client must send. Any other credential fails the session. */
  readonly apiKey: string;
  /** Directory for the agent to work in. It is deleted at the end, and a copy is saved. */
  readonly workspace: string;
  readonly artifacts: ExternalArtifacts;
  /** The requests so far, each with the step or rule that answered it. */
  journal(): JournalRecord[];
  /**
   * Sets the message that starts the next turn of a conversation. The `prompt` option covers the first
   * turn. Call this after the model served the reply of the turn before, and before you send the
   * message to the agent. Without `history`, the agent must continue the conversation of the turn before.
   */
  expectPrompt(prompt: string, options?: ExpectPromptOptions): void;
  /**
   * Ends the session like `close()` and checks the result. Stop the agent first.
   *
   * @throws {SessionError} when a check failed. The error carries the complete result.
   */
  finish(): Promise<ExternalResult>;
  /**
   * Stops the model server, saves the evidence and deletes the sandbox. It does not throw when a
   * check failed, so it is safe in a `finally` block. After the first call, the result stays the same.
   */
  close(): Promise<ExternalResult>;
}

export interface ExpectPromptOptions {
  /**
   * What the model said earlier in the conversation that gets the message. With it, the message can go to
   * another conversation of the agent, for example a new one or one that you resumed. A conversation that
   * already had a turn in this session must still have its whole history.
   */
  history?: HistoryExpectation;
}

/** How to start the agent. Use `env` as the whole environment, not as an addition to your own. */
export interface AgentLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
  /** The workspace. */
  cwd: string;
}

/** A session for an agent that you start yourself. */
export interface AgentSession extends Session {
  /** Output of the agent's `--version`. */
  readonly version: string;
  readonly launch: AgentLaunch;
  /** The transcripts of the agent, while the session is open. */
  readonly history: History;
}

/**
 * At least one check of a session failed. `result` holds everything that was collected. When a checkpoint
 * failed, `cause` is the error of its handler.
 */
export class SessionError extends Error {
  override name = "SessionError";
  readonly result: ExternalResult;

  constructor(message: string, result: ExternalResult, options?: ErrorOptions) {
    super(message, options);
    this.result = result;
  }
}

/** A session with the parts that only the command-line tool needs. */
export interface ExternalSession {
  session: Session;
  agent: { binary: string; version: string } | undefined;
  env: Record<string, string>;
  history: History;
  /** Ends the session and adds what the caller knows about the program that drove the agent. */
  settle(issues: readonly Issue[], summary: object): Promise<ExternalResult>;
  discard(error: unknown): Promise<void>;
}

export async function openExternal(
  profile: AgentProfile,
  options: OpenOptions & { withAgent: boolean },
): Promise<ExternalSession> {
  checkPrompt(options.prompt);
  // The version check already knows the address, so events can arrive before the file has a path.
  let events: string | undefined;
  const early: string[] = [];
  let eventsError: Error | undefined;
  /** Only this session made the file, so it can remove it again. */
  let ownsEvents = false;
  const openEvents = (path: string) => {
    try {
      const file = openSync(path, APPEND | constants.O_EXCL);
      ownsEvents = true;
      return file;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      return openSync(path, APPEND);
    }
  };
  const saveEvent = (line: string) => {
    if (events === undefined) {
      early.push(line);
      return;
    }
    try {
      const file = openEvents(events);
      try {
        appendFileSync(file, line);
      } finally {
        closeSync(file);
      }
    } catch (error) {
      eventsError ??= error as Error;
    }
  };
  const prepared = await prepareSession(profile, {
    ...options,
    permissions: "scenario",
    onEvent: (event) => saveEvent(`${JSON.stringify(event)}\n`),
  });
  const { sandbox, server, env, agent, apiKey } = prepared;
  const artifacts: ExternalArtifacts = Object.assign(prepared.artifacts, {
    events: join(prepared.artifacts.dir, "events.jsonl"),
  });
  events = artifacts.events;
  early.forEach(saveEvent);

  let settled: Promise<ExternalResult> | undefined;
  const settle = (issues: readonly Issue[] = [], summary: object = {}) =>
    (settled ??= (async () => {
      // The agent can still run, and no held response may reach it now.
      server.interrupt("The session ended.");
      const remaining = await findRemaining(sandbox.root, sandbox.sockets);
      // The event of a request that still waits at a checkpoint is written only now.
      await server.stop();
      if (eventsError) {
        remaining.push({
          code: "artifacts",
          message: `Could not save an event: ${eventsError.message}`,
        });
      }
      const evidence = { issues: [...issues, ...remaining], summary };
      return { ...(await prepared.conclude(evidence)), artifacts };
    })());
  const session: Session = {
    modelUrl: server.url,
    apiKey,
    workspace: sandbox.workspace,
    artifacts,
    // A copy, because the final verification reads the original records again.
    journal: () => structuredClone(server.verify().journal),
    expectPrompt: (prompt, { history } = {}) => {
      checkPrompt(prompt);
      if (settled) throw new Error("The session has already ended.");
      server.expectPrompt(prompt, { history, inAnyConversation: history !== undefined });
    },
    finish: async () => {
      const result = await settle();
      if (result.issues.length > 0) {
        const message = describeFailure(`${result.agent} session`, result);
        throw new SessionError(message, result, causeOf(prepared));
      }
      return result;
    },
    close: () => settle(),
  };
  return {
    session,
    agent,
    env,
    history: prepared.historyUntil(),
    settle,
    discard: async (error) => {
      // A request of the version check can have an event. No other one can follow after the end of the server.
      await server.stop().catch(() => undefined);
      if (ownsEvents) await rm(artifacts.events, { force: true }).catch(() => undefined);
      await prepared.discard(error);
    },
  };
}

/** Prepares everything for an agent that the caller starts. */
export async function openAgentSession(
  profile: AgentProfile,
  options: OpenOptions,
): Promise<AgentSession> {
  const { session, agent, env, history } = await openExternal(profile, { ...options, withAgent: true });
  const { binary, version } = agent!;
  const args = [...(options.args ?? [])];
  const launch = { command: binary, args, env, cwd: session.workspace };
  return { ...session, version, launch, history };
}

/** Serves the model of a scenario in the protocol of one agent, without that agent. */
export async function openModelSession(
  profile: AgentProfile,
  options: ModelSessionOptions,
): Promise<Session> {
  return (await openExternal(profile, { ...options, withAgent: false })).session;
}

/**
 * Finds what the owner left running. It belongs to the owner, so it is reported and never stopped.
 */
async function findRemaining(root: string, sockets: string): Promise<Issue[]> {
  const issues: Issue[] = [];
  try {
    const pids = await findProcessesInside(root, EXIT_WAIT_MS);
    if (pids.length > 0) {
      const message = `The processes ${pids.join(", ")} still run in the sandbox. Stop them before the session ends.`;
      issues.push(cleanupIssue(message));
    }
  } catch (error) {
    const message = `Could not check for processes in the sandbox: ${(error as Error).message}`;
    issues.push(cleanupIssue(message));
  }
  try {
    for (const socket of await findListeners(sockets)) {
      const message = `A tmux server still listens on ${socket}. Stop it before the session ends.`;
      issues.push(cleanupIssue(message));
    }
  } catch (error) {
    issues.push(cleanupIssue(`Could not check for tmux servers: ${(error as Error).message}`));
  }
  return issues;
}

async function findListeners(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  const sockets = entries.filter((entry) => entry.isSocket());
  const paths = sockets.map((entry) => join(entry.parentPath, entry.name));
  const listening = await Promise.all(
    paths.map(
      (path) =>
        new Promise<boolean>((resolve, reject) => {
          const connection = connect(path);
          connection.once("connect", () => {
            resolve(true);
            connection.destroy();
          });
          connection.once("error", (error: NodeJS.ErrnoException) => {
            // A stopped server can leave its socket file behind.
            if (error.code === "ECONNREFUSED" || error.code === "ENOENT") resolve(false);
            else reject(error);
          });
        }),
    ),
  );
  return paths.filter((_, index) => listening[index]);
}
