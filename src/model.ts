import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { type FixtureResponse, type JournalEntry, LLMock, type SentRequest } from "@copilotkit/aimock";
import type { AgentProfile, BackgroundRule, Permissions } from "./agents/profile.ts";
import {
  type CheckpointWait,
  ConversationState,
  capitalize,
  describePosition,
  type ForkPoint,
  type MismatchCode,
  type PlannedStep,
  type Position,
  type PromptOptions,
  type Refusal,
  type SaidOutput,
} from "./conversation.ts";
import type { Model, Step } from "./scenario.ts";
import { reasonOf } from "./signal.ts";
import type { ModelRequest, ToolResult } from "./wire.ts";

export type Outcome =
  /** Served by a scenario step. Steps are numbered from 1, and so are the turns of a conversation. */
  | { kind: "step"; turn?: number; step: number; action: Exclude<Step["type"], "checkpoint"> }
  /** Served by a known optional background rule. */
  | { kind: "background"; rule: string }
  /** Not part of the scenario, or its checkpoint failed. */
  | { kind: "rejected" };

/** One request in the live event file: a journal record without its body, plus its verdict. */
export interface ModelEvent extends Omit<JournalRecord, "body"> {
  /** Position in the journal, from 1. */
  request: number;
  /** Why the request was rejected. */
  issue?: Issue;
}

/** One HTTP request that the agent sent to the model server. */
export interface JournalRecord {
  method: string;
  path: string;
  /** 0 as long as there is no response, for example during a checkpoint. */
  status: number;
  outcome: Outcome;
  /** Tool results that this request added to the conversation. */
  toolResults: ToolResult[];
  /**
   * The agent's own ID of the conversation that sent the request. The agent needs it to resume the
   * conversation. Only for a model with turns, and only when the client sends an ID.
   */
  conversationId?: string;
  /** Request body as sent. Undefined for requests outside the model endpoint. */
  body?: unknown;
  /**
   * Why a request of a conversation was rejected. It is the same issue as in the result. When the model
   * is a single scenario, only the result has it.
   */
  issue?: Issue;
}

export type IssueCode =
  | MismatchCode
  | "missing-step"
  | "checkpoint"
  | "credentials"
  | "timeout"
  | "interrupted"
  | "exit"
  | "final-message"
  | "artifacts"
  | "cleanup";

export interface Issue {
  code: IssueCode;
  message: string;
  /** Position in the journal, from 1. */
  request?: number;
  /** Turn of a conversation, from 1. Undefined when the model is a single scenario. */
  turn?: number;
  /** Position in the scenario of the turn, from 1. */
  step?: number;
}

export interface ModelOptions {
  model: Model;
  profile: AgentProfile;
  workspace: string;
  /** Undefined when nobody knows it yet. Then no step is served before `expectPrompt()`. */
  prompt: string | undefined;
  apiKey: string;
  permissions?: Permissions;
  /** Where the conversation begins when the agent forks it from another one. */
  fork?: ForkPoint | undefined;
  background?: readonly BackgroundRule[];
  /** What to wait for at the checkpoints of the model, by name. */
  checkpoints?: ReadonlyMap<string, CheckpointWait>;
  /** Called once per request, before the agent receives the response. */
  onEvent?: (event: ModelEvent) => void;
}

export interface ModelVerification {
  journal: JournalRecord[];
  issues: Issue[];
}

export interface ModelServer {
  url: string;
  /** Native tools that the scenario calls. */
  tools: string[];
  /** Sets the user message that the first request of the next turn must contain. */
  expectPrompt(prompt: string, options?: PromptOptions): void;
  /** The agent's own ID of the conversation that has the last step. */
  conversationId(): string | undefined;
  /** The agent's own IDs of all conversations in which it started a turn. */
  conversationIds(): string[];
  /** What the model said so far in the conversation that has the last step. */
  outputs(): readonly SaidOutput[];
  /** The ID of the last reply. No other reply has it, so a transcript with it has the whole turn. */
  replyId(): string | undefined;
  /** Throws when the model has no turn for another prompt. */
  checkNextTurn(): void;
  /** Tells whether the agent received the whole reply of every turn that has a prompt. */
  isTurnComplete(): boolean;
  /** The checkpoint that failed. There is at most one, because the model gives no more answers then. */
  checkpointFailure(): CheckpointFailure | undefined;
  /** Compares the requests received so far with the scenario. Also works after stop(). */
  verify(): ModelVerification;
  /**
   * Ends every wait at a checkpoint, now and later. Such a request gets no answer until the server stops or
   * the agent closes the connection. Other requests do not change.
   */
  interrupt(reason: string): void;
  /**
   * Interrupts when the time is over. The server also compares the clock after each handler, because a handler
   * that blocks the event loop holds back every timer.
   */
  interruptAfter(timeoutMs: number, reason: string): void;
  /** Closes the server and its connections. Can be repeated. */
  stop(): Promise<void>;
}

/** How the server answers one model request. */
type Decision = { response: FixtureResponse } & (
  | { outcome: Exclude<Outcome, { kind: "rejected" }> }
  | { outcome: { kind: "rejected" }; refusal: Refusal | CheckpointFailure }
);

/** Why a request got no answer although a step belongs to it. */
export interface CheckpointFailure extends Position {
  code: "checkpoint";
  message: string;
  /** What the handler threw, or why the wait ended early. */
  cause: unknown;
  /** The text of the cause. Read only once, because the cause can be any value. */
  detail: string;
  /** The agent or the session ended first. Otherwise the cause comes from the handler. */
  isInterrupted: boolean;
}

/** One request, in the order in which the server decided about it. */
interface Exchange {
  /** Undefined for a request outside the model endpoint, and for one that AIMock refused itself. */
  sent?: SentRequest;
  decision?: Decision;
  /** Complete for a request that never reached AIMock. */
  record?: JournalRecord;
  isReported: boolean;
}

/** Time for the requests to end after their connections. They need it only when AIMock misses the end of one. */
const HANDLER_MS = 1_000;

/** The end of a wait at a checkpoint. */
interface Wait {
  /** The reason says why nobody needs the response any more. */
  over: AbortController;
  /** The connection is gone. */
  closed: AbortController;
}

const STRAY_STATUS = 404;
/** Connects the journal of AIMock with the decisions of this module. The agent never sends it. */
const REQUEST_ID = "x-determinalism-request";

/** Starts a fresh model server on loopback. All of its state belongs to one run. */
export async function startModel(options: ModelOptions): Promise<ModelServer> {
  const { profile, model, workspace, permissions = "scenario", fork } = options;
  const conversation = new ConversationState({ model, profile, workspace, permissions, fork });
  if (options.prompt !== undefined) conversation.expectPrompt(options.prompt);

  // A copy, because the caller can change its list during the session.
  const background = (options.background ?? []).map(({ name, textIncludes, reply }) => ({
    name,
    textIncludes,
    reply,
  }));

  let replyId: string | undefined;
  const decide = (request: ModelRequest): Decision & { step?: PlannedStep } => {
    const step = conversation.take(request);
    if (step) {
      const id = step.action === "reply" ? `msg_det_${randomUUID()}` : undefined;
      replyId = id ?? replyId;
      return {
        step,
        outcome: { kind: "step", ...step.position, action: step.action },
        response: { ...toResponse(step), ...(id !== undefined && { id }) },
      };
    }
    const rule = findBackgroundRule(request, profile, background);
    if (rule) {
      return { outcome: { kind: "background", rule: rule.name }, response: { content: rule.reply } };
    }
    return {
      outcome: { kind: "rejected" },
      refusal: conversation.refuse(request),
      response: reject(profile),
    };
  };

  /** Requests by their ID. The order of the journal is the order of the decisions. */
  const exchanges = new Map<string, Exchange>();
  const noteExchange = (id: string, exchange: Partial<Exchange> = {}) => {
    if (!exchanges.has(id)) exchanges.set(id, { ...exchange, isReported: false });
    return exchanges.get(id)!;
  };
  const waits = new Map<string, Wait>();
  /** Requests that AIMock still works on. */
  const handlers = new Map<string, Promise<void>>();
  let interruption: Error | undefined;
  let limit: { end: number; reason: string; timer: NodeJS.Timeout } | undefined;
  let failure: CheckpointFailure | undefined;

  const interrupt = (reason: string) => {
    interruption ??= new Error(reason);
    for (const { over } of waits.values()) over.abort(interruption);
  };
  /** Throws when nobody needs the held response any more. */
  const checkWait = (signal: AbortSignal) => {
    if (limit && performance.now() >= limit.end) interrupt(limit.reason);
    signal.throwIfAborted();
  };

  /** Waits at the checkpoints before a step. Without a success, the step is not served. */
  const hold = async (id: string, exchange: Exchange, step: PlannedStep) => {
    const { over, closed } = waits.get(id)!;
    const { signal } = over;
    const ended = reasonOf(signal);
    conversation.hold();
    for (const name of step.checkpoints) {
      try {
        checkWait(signal);
        await Promise.race([options.checkpoints?.get(name)?.(step.position, ended), ended]);
        // The wait can end at the same moment as the connection.
        checkWait(signal);
      } catch (thrown) {
        const message = `the checkpoint "${name}" before ${describePosition(step.position)} failed`;
        conversation.abort(message);
        failure = {
          code: "checkpoint",
          message,
          cause: thrown,
          detail: textOf(thrown),
          isInterrupted: signal.aborted,
          ...step.position,
        };
        exchange.decision = {
          outcome: { kind: "rejected" },
          refusal: failure,
          response: reject(profile),
        };
        // Nobody wants this agent to go on, so it gets no answer while its connection is still open.
        if (signal.aborted) await reasonOf(closed.signal);
        return;
      }
    }
    conversation.release();
  };

  // AIMock calls the response factory at most once per request, and a decision is synchronous, so
  // simultaneous requests cannot take the same step. Later prompts and steps do not change a decision.
  const mock = new LLMock({ listen: false, journalBodyCapBytes: 0, journalMaxEntries: 0 });
  mock.addFixture({
    match: { predicate: () => true },
    response: async (_, sent) => {
      const request = profile.parseRequest(sent?.body);
      const id = sent?.headers[REQUEST_ID];
      if (request === undefined || sent === undefined || id === undefined) return reject(profile);
      const { step, ...decision } = decide(request);
      const exchange = noteExchange(id, { sent, decision });
      if (step?.checkpoints.some((name) => options.checkpoints?.has(name))) {
        await hold(id, exchange, step);
      }
      return exchange.decision!.response;
    },
  });

  let foreignCredentials = 0;
  // AIMock does not return its journal after it stopped.
  let entries = () => mock.getRequests();
  const verify = () => verifyJournal(conversation, profile, entries(), exchanges);
  let received = 0;
  /** Reports the requests that have a response, or never get one. That is sure for the `lost` ones. */
  const reportEvents = (lost?: ReadonlySet<string>) => {
    if (!options.onEvent) return;
    const answered = new Set(entries().map(({ headers }) => headers[REQUEST_ID]));
    const { journal, issues } = verify();
    for (const [position, [id, exchange]] of [...exchanges].entries()) {
      if (exchange.isReported || !(exchange.record || answered.has(id) || lost?.has(id))) continue;
      exchange.isReported = true;
      const { body, ...record } = journal[position]!;
      const issue = issues.find(({ request }) => request === position + 1);
      options.onEvent({ request: position + 1, ...record, ...(issue && { issue }) });
    }
  };
  // AIMock does not journal unknown paths and answers some of them, so only the model endpoint
  // reaches it. This server records everything else.
  const server = createServer((request, response) => {
    received += 1;
    const id = String(received);
    // Every request is journaled before its response starts, so whoever sees an effect of the
    // response also finds the event.
    const writeHead = response.writeHead;
    response.writeHead = function (this: typeof response, ...args: unknown[]) {
      noteExchange(id);
      reportEvents();
      return Reflect.apply(writeHead, this, args);
    } as typeof writeHead;
    const method = request.method ?? "GET";
    const path = (request.url ?? "/").split("?")[0]!;
    const credentials = [
      request.headers["x-api-key"],
      request.headers.authorization?.replace(/^Bearer /i, ""),
    ].filter((value) => value !== undefined);
    if (credentials.some((value) => value !== options.apiKey)) foreignCredentials += 1;
    if (method === "POST" && path === profile.endpoint) {
      request.headers[REQUEST_ID] = id;
      const wait: Wait = { over: new AbortController(), closed: new AbortController() };
      waits.set(id, wait);
      if (interruption) wait.over.abort(interruption);
      response.once("close", () => {
        waits.delete(id);
        wait.over.abort(new Error("The agent closed the connection before the response."));
        wait.closed.abort();
      });
      response.once("finish", () => {
        const outcome = exchanges.get(id)?.decision?.outcome;
        if (outcome?.kind === "step" && outcome.action === "reply") conversation.completeTurn();
      });
      const handler = mock
        .requestHandler(request, response)
        .finally(() => {
          // AIMock sends no response when the client disconnects during the upload.
          noteExchange(id);
          reportEvents();
        })
        .catch((error: unknown) => {
          response.destroy(error instanceof Error ? error : new Error(String(error)));
        })
        .finally(() => handlers.delete(id));
      handlers.set(id, handler);
      return;
    }
    const outcome: Outcome = { kind: "rejected" };
    noteExchange(id, { record: { method, path, status: STRAY_STATUS, outcome, toolResults: [] } });
    request.resume();
    response.writeHead(STRAY_STATUS, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: "determinalism: unknown path" } }));
  });

  await mock.start();
  try {
    await listen(server);
  } catch (error) {
    await mock.stop();
    throw error;
  }

  let stopped: Promise<void> | undefined;
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    tools: conversation.tools,
    expectPrompt: (prompt, promptOptions) => conversation.expectPrompt(prompt, promptOptions),
    conversationId: () => conversation.nativeId,
    conversationIds: () => conversation.nativeIds,
    outputs: () => conversation.outputs,
    replyId: () => replyId,
    checkNextTurn: () => conversation.checkNextTurn(),
    isTurnComplete: () => conversation.isTurnComplete,
    checkpointFailure: () => failure,
    verify: () => {
      const verification = verify();
      if (foreignCredentials > 0) {
        verification.issues.unshift({
          code: "credentials",
          message:
            `${foreignCredentials} request(s) carried a credential other than the dummy key. ` +
            "The agent found real credentials outside its sandbox.",
        });
      }
      return verification;
    },
    interrupt,
    interruptAfter: (timeoutMs, reason) => {
      const timer = setTimeout(() => interrupt(reason), timeoutMs);
      limit = { end: performance.now() + timeoutMs, reason, timer };
    },
    stop: () =>
      (stopped ??= (async () => {
        clearTimeout(limit?.timer);
        for (const { over, closed } of waits.values()) {
          over.abort(new Error("The session ended."));
          closed.abort();
        }
        const closed = new Promise<void>((resolve) => server.close(() => resolve()));
        server.closeAllConnections();
        await closed;
        // A request whose connection just ended gets into the journal only when its handler ends.
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise<void>((resolve) => (timer = setTimeout(resolve, HANDLER_MS)));
        await Promise.race([Promise.all(handlers.values()), late]);
        clearTimeout(timer);
        const last = mock.getRequests();
        entries = () => last;
        const lost = new Set(handlers.keys());
        for (const id of lost) noteExchange(id);
        reportEvents(lost);
        await mock.stop();
      })()),
  };
}

function findBackgroundRule(
  request: ModelRequest,
  profile: AgentProfile,
  extra: readonly BackgroundRule[],
): Pick<BackgroundRule, "name" | "reply"> | undefined {
  if (request.tools.length > 0) return undefined;
  const known = profile.background.find(
    ({ matches }) => request.toolResults.length === 0 && matches(request),
  );
  return known ?? extra.find(({ textIncludes }) => request.text.includes(textIncludes));
}

function toResponse(planned: PlannedStep): FixtureResponse {
  if (planned.action === "reply") return { content: planned.text };
  const { callId, tool, input } = planned;
  return { toolCalls: [{ id: callId, name: tool, arguments: input }] };
}

function reject({ rejectStatus }: AgentProfile): FixtureResponse {
  return {
    status: rejectStatus,
    error: {
      type: "invalid_request_error",
      message: "determinalism: this request is not part of the scenario",
    },
  };
}

/** A handler can throw any value, also an error of another realm or a value that has no text. */
function textOf(thrown: unknown): string {
  try {
    const message = (thrown as { message?: unknown } | null | undefined)?.message;
    if (typeof message === "string") return message;
    return typeof thrown === "string" ? thrown : inspect(thrown);
  } catch {
    return "The handler threw a value that cannot be shown.";
  }
}

function verifyJournal(
  conversation: ConversationState,
  profile: AgentProfile,
  entries: readonly JournalEntry[],
  exchanges: ReadonlyMap<string, Exchange>,
): ModelVerification {
  const answered = new Map(entries.map((entry) => [entry.headers[REQUEST_ID], entry]));
  const issues: Issue[] = [];
  const journal = [...exchanges].map(([id, exchange], index): JournalRecord => {
    const { decision } = exchange;
    const record =
      exchange.record ?? toRecord(exchange, answered.get(id), profile, conversation.hasTurns);
    const refusal = decision ? "refusal" in decision && decision.refusal : refusalOf(record, profile);
    if (!refusal) return { ...record };
    const request = index + 1;
    const { code, message, turn, step } = refusal;
    const details = "detail" in refusal ? ` ${refusal.detail}` : "";
    const issue: Issue = {
      code,
      message: `Request ${request} was rejected: ${message}.${details}`,
      request,
      ...(turn !== undefined && { turn }),
      ...(step !== undefined && { step }),
    };
    issues.push(issue);
    // Without turns, the records keep their form.
    return { ...record, ...(conversation.hasTurns && { issue }) };
  });
  for (const { position, action } of conversation.missing) {
    const message = `${capitalize(describePosition(position))} (${action}) was never served.`;
    issues.push({ code: "missing-step", message, ...position });
  }
  return { journal, issues };
}

/** Without an entry in the journal of AIMock, the request has no response yet. */
function toRecord(
  { sent, decision }: Exchange,
  entry: JournalEntry | undefined,
  profile: AgentProfile,
  hasTurns: boolean,
): JournalRecord {
  const body = entry ? entry.requestBody : sent?.body;
  const refusal = decision && "refusal" in decision ? decision.refusal : undefined;
  const wasInterrupted = refusal !== undefined && "isInterrupted" in refusal && refusal.isInterrupted;
  const request = profile.parseRequest(body);
  const conversationId = hasTurns ? request?.conversationId : undefined;
  return {
    method: entry?.method ?? "POST",
    // The URL can have a credential, which AIMock masks only in its journal. Its path is the endpoint.
    path: entry?.path ?? profile.endpoint,
    // Nobody received the response to a request whose checkpoint was interrupted.
    status: wasInterrupted ? 0 : (entry?.response.status ?? 0),
    outcome: decision?.outcome ?? { kind: "rejected" },
    toolResults: request?.toolResults ?? [],
    ...(conversationId !== undefined && { conversationId }),
    body,
  };
}

/** Explains a request without a decision: AIMock answers malformed bodies itself. */
function refusalOf({ method, path, status, body }: JournalRecord, profile: AgentProfile): Refusal {
  const message = profile.parseRequest(body)
    ? `AIMock refused it (status ${status})`
    : `${method} ${path} (status ${status}) is not a model request`;
  return { code: "unexpected-request", message };
}

function listen(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
}
