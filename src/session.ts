import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentConfig, AgentProfile, BackgroundRule, Permissions } from "./agents/profile.ts";
import { createArtifacts, type SessionArtifacts, saveArtifacts } from "./artifacts.ts";
import type { CheckpointWait, ForkPoint } from "./conversation.ts";
import { SetupError } from "./errors.ts";
import { createSnapshots, type History, hasLineWith, type TakeSnapshot } from "./history.ts";
import {
  type Issue,
  type IssueCode,
  type JournalRecord,
  type ModelEvent,
  type ModelOptions,
  type ModelServer,
  startModel,
} from "./model.ts";
import { readVersion, resolveExecutable } from "./process.ts";
import { createSandbox, discardSandbox, type Sandbox } from "./sandbox.ts";
import { type Conversation, conversation, copyModel, isConversation, type Model } from "./scenario.ts";
import { reasonOf } from "./signal.ts";

const API_KEY = "determinalism-dummy-key";
/** Defaults that the caller may replace, because they do not isolate the run. */
const REPLACEABLE = new Set(["PATH", "SHELL", "LANG", "TZ", "NO_COLOR"]);
/** Not set by the session, but it would lead tmux past the private TMUX_TMPDIR. */
const FORBIDDEN = new Set(["TMUX"]);

/** What a checkpoint handler gets. */
export interface Checkpoint {
  name: string;
  /** Turn of the conversation, from 1. Always 1 when the model is a single scenario. */
  turn: number;
  /** The transcripts as they are now. */
  history: History;
}

/**
 * Called when the model got the request that follows a checkpoint, and before it answers. The agent gets
 * the response when the handler is done. When the handler fails, it gets none, and the session fails.
 */
export type CheckpointHandler = (checkpoint: Checkpoint) => void | Promise<void>;

/** What a session needs without an agent CLI. */
export interface ModelSessionOptions {
  /** What the model does: a scenario for one turn, or a conversation. */
  model: Model;
  /** The user message for the agent. In a conversation, it starts the first turn. */
  prompt: string;
  /** Files to create in the workspace before the start, by relative path. */
  files?: Readonly<Record<string, string>>;
  /** Extra optional requests to accept, next to the ones that the agent profile knows. */
  background?: readonly BackgroundRule[];
  /** What to do at the checkpoints of the model, by name. A checkpoint without a handler does not wait. */
  checkpoints?: Readonly<Record<string, CheckpointHandler>>;
  /** Directory for the saved files. Default: a new directory in the system temp directory. */
  artifactsDir?: string;
}

export interface OpenOptions extends ModelSessionOptions {
  /** Extra command-line arguments for the agent. */
  args?: readonly string[];
  /**
   * Extra environment variables. The agent sees no other variable of the caller except PATH.
   * Variables that isolate the run, such as HOME, cannot be replaced.
   */
  env?: Readonly<Record<string, string>>;
  /** Path or name of the agent executable. Default: the agent name, looked up on PATH. */
  binary?: string;
}

/** What every kind of session reports at its end. */
export interface SessionResult {
  agent: string;
  /** Output of the agent's `--version`. Undefined for a session without an agent CLI. */
  version: string | undefined;
  durationMs: number;
  /** Requests received by the model server, in order. */
  journal: JournalRecord[];
  /** Failed checks. Empty for a successful session. */
  issues: Issue[];
  artifacts: SessionArtifacts;
  /** Location of the sandbox during the session. It is removed at the end. */
  sandboxRoot: string;
}

/** What the driver of the agent observed itself. */
export interface Evidence {
  issues?: readonly Issue[];
  /** More text files to save, by path. */
  files?: Readonly<Record<string, string>>;
  /** More fields for the report. */
  summary?: object;
}

/** The part that every way of driving an agent shares: model, sandbox, profile, evidence, cleanup. */
export interface Preparation {
  sandbox: Sandbox;
  server: ModelServer;
  /** The whole environment for the agent. */
  env: Record<string, string>;
  /** Undefined for a session without an agent CLI. */
  agent: { binary: string; version: string } | undefined;
  apiKey: string;
  /** A driver can add the paths of its own files. */
  artifacts: SessionArtifacts;
  /** Ends the model server and the checkpoints, without a wait for files. Can be repeated. */
  stop(): Promise<void>;
  /** The arguments of the caller for every process of the agent, after those that the library needs. */
  args: readonly string[];
  /** Snapshots of the transcripts until the session ends, or until `ended` resolves with a reason. */
  historyUntil(ended?: Promise<Error>): History;
  /** Verifies the exchange, saves the evidence and releases everything. Call it once. */
  conclude(evidence?: Evidence): Promise<SessionResult>;
  /** Releases everything after `error`, when the agent never ran and there is nothing to save. */
  discard(error: unknown): Promise<void>;
  /** Tells whether the transcripts have the last reply on the disk, where a new process of the agent reads it. */
  isReplySaved(): Promise<boolean>;
  /**
   * Prepares another conversation in the same sandbox, with its own model server, evidence and artifact directory. Its
   * end leaves the sandbox alone.
   */
  fork(options: ForkPlan & { point: ForkPoint }): Promise<Preparation>;
}

/** What the model does in a fork, checked and copied. */
export interface ForkPlan {
  model: Conversation;
  handlers: Map<string, CheckpointHandler>;
}

/** Always has turns, because every request of a fork must have the history and the ID of its conversation. */
export function copyForkPlan({
  model,
  checkpoints = {},
}: Pick<ModelSessionOptions, "model" | "checkpoints">): ForkPlan {
  const copy = copyModel(model);
  const turns = isConversation(copy) ? copy : conversation(copy);
  return { model: turns, handlers: copyHandlers(checkpoints, turns) };
}

export interface PreparationOptions extends Omit<OpenOptions, "prompt"> {
  /** Undefined when the driver learns the prompt later. It then calls `server.expectPrompt()`. */
  prompt: string | undefined;
  withAgent: boolean;
  permissions?: Permissions;
  onEvent?: (event: ModelEvent) => void;
}

/** Accepts any value, because plain JavaScript does not respect the types. */
export function checkPrompt(prompt: unknown): void {
  if (typeof prompt === "string" && prompt.trim() !== "") return;
  throw new SetupError('"prompt" must not be empty.');
}

/** Prepares a run up to the point where somebody can start the agent. */
export async function prepareSession(
  profile: AgentProfile,
  options: PreparationOptions,
): Promise<Preparation> {
  const started = performance.now();
  const { permissions = "scenario" } = options;
  const args: unknown = options.args ?? [];
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) {
    throw new SetupError('"args" must be a list of strings.');
  }
  // A copy, because the caller can change its list before a restart.
  const extraArgs = [...(args as string[])];
  const model = copyModel(options.model);
  const handlers = copyHandlers(options.checkpoints ?? {}, model);
  const binary = options.withAgent ? await resolveExecutable(options.binary ?? profile.name) : undefined;

  const sandbox = await orSetupError("create the sandbox", createSandbox(options.files ?? {}));
  let branch: Branch | undefined;
  /** What the version check could not clean up. Reported also when a later step fails. */
  const cleanup: Issue[] = [];
  const discard = async (error: unknown) => {
    await branch?.end();
    await discardSandbox(sandbox, error);
    if (!(error instanceof Error)) return;
    for (const { message } of cleanup) error.message += `\n${message}`;
  };
  try {
    // A copy, because the caller can change its list before a fork.
    const copyRules = async () => (options.background ?? []).map((rule) => ({ ...rule }));
    const background = await orSetupError("read the background rules", copyRules());
    const common = { profile, workspace: sandbox.workspace, apiKey: API_KEY, permissions, background };
    branch = await startBranch(
      {
        ...common,
        model,
        prompt: options.prompt,
        ...(options.onEvent && { onEvent: options.onEvent }),
      },
      handlers,
    );
    const { server } = branch;
    const config = await orSetupError(
      "configure the agent",
      profile.configure({
        modelUrl: server.url,
        apiKey: API_KEY,
        home: sandbox.home,
        workspace: sandbox.workspace,
        tools: server.tools,
        permissions,
      }),
    );
    const env = mergeEnvironment({ ...sandbox.env, ...config.env }, options.env ?? {});
    let agent: Preparation["agent"];
    if (binary !== undefined) {
      const { version, leftovers } = await readVersion(binary, sandbox.workspace, env, sandbox.root);
      agent = { binary, version };
      cleanup.push(...leftovers.map(cleanupIssue));
    }
    const artifacts = await orSetupError(
      "create the artifact directory",
      createArtifacts(options.artifactsDir),
    );
    const complete = (
      { server, stop, end, openHistory, historyUntil }: Branch,
      parts: Pick<Preparation, "sandbox" | "env" | "args" | "artifacts">,
      { startedAt, earlier, discard }: Completion,
    ): Preparation => {
      openHistory(config.transcripts, join(parts.artifacts.dir, "snapshots"));
      return {
        ...parts,
        server,
        agent,
        apiKey: API_KEY,
        historyUntil,
        stop,
        discard,
        isReplySaved: async () => {
          const id = server.replyId();
          return id !== undefined && hasLineWith(config.transcripts, id);
        },
        fork,
        conclude: async (evidence = {}) => {
          await end();
          const issues = [...earlier, ...(evidence.issues ?? [])];
          const agentInfo = { agent: profile.name, version: agent?.version };
          const all = { ...evidence, issues };
          return conclude({ ...parts, server }, config, agentInfo, startedAt, all);
        },
      };
    };
    const fork: Preparation["fork"] = async ({ model, handlers, point }) => {
      const startedAt = performance.now();
      const directory = join(artifacts.dir, `fork-${point.number}`);
      // Fails when it exists, because a directory of somebody else must survive the cleanup below.
      await orSetupError("create the artifact directory of the fork", mkdir(directory));
      let forked: Branch | undefined;
      const discard = async () => {
        await forked?.end();
        await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      };
      try {
        forked = await startBranch({ ...common, model, prompt: undefined, fork: point }, handlers);
        const { url: modelUrl, tools } = forked.server;
        const connection = profile.terminal.connect({ modelUrl, tools, permissions });
        const parts = {
          // Only the end of the run removes it.
          sandbox: { ...sandbox, remove: async () => {} },
          env: { ...env, ...connection.env },
          args: [...connection.args, ...extraArgs],
          artifacts: await orSetupError(
            "create the artifact directory of the fork",
            createArtifacts(directory),
          ),
        };
        return complete(forked, parts, { startedAt, earlier: [], discard });
      } catch (error) {
        await discard();
        throw error;
      }
    };
    return complete(
      branch,
      { sandbox, env, args: extraArgs, artifacts },
      {
        startedAt: started,
        earlier: cleanup,
        discard: async (error) => {
          // A requested directory becomes available again.
          const created = options.artifactsDir === undefined ? artifacts.dir : artifacts.report;
          await rm(created, { recursive: true, force: true }).catch(() => undefined);
          await discard(error);
        },
      },
    );
  } catch (error) {
    await discard(error);
    throw error;
  }
}

/** What differs at the end of a run and of a fork. */
interface Completion extends Pick<Preparation, "discard"> {
  startedAt: number;
  /** Issues from before the first process of the agent. */
  earlier: readonly Issue[];
}

/** One conversation with the agent: its model server, and what its test does meanwhile. */
interface Branch extends Pick<Preparation, "server" | "historyUntil" | "stop"> {
  /** Allows snapshots of the transcripts in `source`. */
  openHistory(source: string, target: string): void;
  /** Ends the server, the checkpoints and the snapshots. The caller can use the saved files after that. */
  end(): Promise<void>;
}

async function startBranch(
  options: Omit<ModelOptions, "checkpoints">,
  handlers: ReadonlyMap<string, CheckpointHandler>,
): Promise<Branch> {
  const over = new AbortController();
  const sessionEnded = reasonOf(over.signal);
  let takeSnapshot: TakeSnapshot | undefined;
  /** Snapshots that can still change the saved files. */
  const snapshots = new Set<Promise<string[]>>();
  const historyUntil = (ended = sessionEnded): History => ({
    snapshot: async (snapshotOptions = {}) => {
      if (!takeSnapshot) throw new Error("The session is not open yet.");
      const snapshot = takeSnapshot(snapshotOptions, Promise.race([sessionEnded, ended]));
      snapshots.add(snapshot);
      try {
        return await snapshot;
      } finally {
        snapshots.delete(snapshot);
      }
    },
  });
  const checkpoints = new Map(
    [...handlers].map(([name, handler]): [string, CheckpointWait] => [
      name,
      async ({ turn = 1 }, ended) => handler({ name, turn, history: historyUntil(ended) }),
    ]),
  );
  const server = await orSetupError("start the model server", startModel({ ...options, checkpoints }));
  const stop = async () => {
    // The server first, so that it knows why a checkpoint ends.
    const stopped = server.stop().catch(() => undefined);
    over.abort(new Error("The session has already ended."));
    await stopped;
  };
  return {
    server,
    historyUntil,
    stop,
    openHistory: (source, target) => {
      takeSnapshot = createSnapshots(source, target);
    },
    end: async () => {
      await stop();
      await Promise.allSettled(snapshots);
    },
  };
}

/** Rejects a handler that could never run, because of a wrong name. */
function copyHandlers(
  handlers: Readonly<Record<string, CheckpointHandler>>,
  model: Model,
): Map<string, CheckpointHandler> {
  const turns = isConversation(model) ? model.turns : [model];
  const names = new Set(
    turns.flatMap(({ steps }) => steps.flatMap((step) => (step.type === "checkpoint" ? step.name : []))),
  );
  const copies = new Map(Object.entries(handlers));
  for (const [name, handler] of copies) {
    if (!names.has(name)) {
      const known = names.size === 0 ? "It has none" : `It has ${[...names].map(quote).join(", ")}`;
      throw new SetupError(`"checkpoints": the model has no checkpoint ${quote(name)}. ${known}.`);
    }
    if (typeof handler !== "function") {
      throw new SetupError(`"checkpoints": the handler for ${quote(name)} must be a function.`);
    }
  }
  return copies;
}

function quote(text: string): string {
  return JSON.stringify(text);
}

/** The error that explains a failed session best, for the `cause` of the error that reports it. */
export function causeOf({ server }: Pick<Preparation, "server">): ErrorOptions {
  const failure = server.checkpointFailure();
  return failure ? { cause: failure.cause } : {};
}

async function conclude(
  { server, sandbox, artifacts }: Pick<Preparation, "server" | "sandbox" | "artifacts">,
  config: AgentConfig,
  agent: Pick<SessionResult, "agent" | "version">,
  started: number,
  evidence: Evidence,
): Promise<SessionResult> {
  let result: SessionResult;
  try {
    // First, so that the evidence cannot miss a late request.
    await server.stop();
    const { journal, issues: modelIssues } = server.verify();
    // Consequences of the other issues, so they come last.
    const late = new Set<IssueCode>(["missing-step"]);
    // The agent is gone, and the driver knows why.
    if (server.checkpointFailure()?.isInterrupted) late.add("checkpoint");
    result = {
      ...agent,
      durationMs: Math.round(performance.now() - started),
      journal,
      issues: [
        ...modelIssues.filter(({ code }) => !late.has(code)),
        ...(evidence.issues ?? []),
        ...modelIssues.filter(({ code }) => late.has(code)),
      ],
      artifacts,
      sandboxRoot: sandbox.root,
    };
    const errors = await saveArtifacts(artifacts, {
      workspace: sandbox.workspace,
      transcripts: config.transcripts,
      journal,
      files: evidence.files ?? {},
    });
    result.issues.push(...errors.map(artifactIssue));
  } catch (error) {
    await discardSandbox(sandbox, error);
    throw error;
  }
  try {
    await sandbox.remove();
  } catch (error) {
    result.issues.push(cleanupIssue(`Could not remove the sandbox: ${(error as Error).message}`));
  }
  try {
    const report = toReport(result, evidence.summary);
    await writeFile(artifacts.report, `${JSON.stringify(report, null, 2)}\n`);
  } catch (error) {
    result.issues.push(artifactIssue(error as Error));
  }
  return result;
}

/** The report leaves out bulky data that has its own artifact file. */
function toReport({ journal, ...result }: SessionResult, summary: object | undefined): object {
  return {
    ok: result.issues.length === 0,
    ...result,
    ...summary,
    // The proxy settings stop well-behaved clients only. The system does not enforce them.
    networkIsolation: "proxy-environment",
    requests: journal.map(({ body, ...request }) => request),
  };
}

function mergeEnvironment(
  defaults: Record<string, string>,
  extra: Readonly<Record<string, string>>,
): Record<string, string> {
  for (const [name, value] of Object.entries(extra)) {
    // The name stays out of the message, because a malformed one can contain a value.
    if (name === "" || /[=\0]/.test(name)) {
      throw new SetupError('A name in "env" must not be empty or contain "=" or a null byte.');
    }
    // Node.js would report it together with the value.
    if (String(value).includes("\0")) {
      throw new SetupError(`The value of ${name} in "env" must not contain a null byte.`);
    }
  }
  const reserved = Object.keys(extra).filter(
    (name) => FORBIDDEN.has(name) || (Object.hasOwn(defaults, name) && !REPLACEABLE.has(name)),
  );
  if (reserved.length > 0) {
    throw new SetupError(`"env" cannot replace ${reserved.join(", ")}. The run needs its own values.`);
  }
  return { ...defaults, ...extra };
}

export function cleanupIssue(message: string): Issue {
  return { code: "cleanup", message };
}

function artifactIssue(error: Error): Issue {
  return { code: "artifacts", message: `Could not save an artifact: ${error.message}` };
}

/** The message of a RunError or a SessionError. */
export function describeFailure(
  title: string,
  { version, issues, artifacts }: SessionResult,
  details: readonly string[] = [],
): string {
  return [
    `${title} failed${version === undefined ? "" : ` (${version})`}:`,
    ...issues.map(({ code, message }) => `  - [${code}] ${message}`),
    ...details,
    `Artifacts: ${artifacts.dir}`,
  ].join("\n");
}

/** Reports a failure before the launch as a SetupError. */
async function orSetupError<T>(what: string, action: Promise<T>): Promise<T> {
  try {
    return await action;
  } catch (error) {
    if (error instanceof SetupError) throw error;
    throw new SetupError(`Cannot ${what}: ${(error as Error).message}`, { cause: error });
  }
}
