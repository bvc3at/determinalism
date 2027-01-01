import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { type FixtureResponse, type JournalEntry, LLMock } from "@copilotkit/aimock";
import type { AgentProfile, BackgroundRule, Permissions } from "./agents/profile.ts";
import {
  ConversationState,
  capitalize,
  describePosition,
  type MismatchCode,
  type PlannedStep,
  type Refusal,
} from "./conversation.ts";
import type { Model, Step } from "./scenario.ts";
import type { ModelRequest, ToolResult } from "./wire.ts";

export type Outcome =
  /** Served by a scenario step. Steps are numbered from 1, and so are the turns of a conversation. */
  | { kind: "step"; turn?: number; step: number; action: Step["type"] }
  /** Served by a known optional background rule. */
  | { kind: "background"; rule: string }
  /** Not part of the scenario. */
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
  status: number;
  outcome: Outcome;
  /** Tool results that this request added to the conversation. */
  toolResults: ToolResult[];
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
  background?: readonly BackgroundRule[];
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
  expectPrompt(prompt: string): void;
  /** Throws when the model has no turn for another prompt. */
  checkNextTurn(): void;
  /** Tells whether the agent received the whole reply of every turn that has a prompt. */
  isTurnComplete(): boolean;
  /** Compares the requests received so far with the scenario. Also works after stop(). */
  verify(): ModelVerification;
  /** Closes the server and its connections. Can be repeated. */
  stop(): Promise<void>;
}

/** How the server answers one model request. */
type Decision = { response: FixtureResponse } & (
  | { outcome: Exclude<Outcome, { kind: "rejected" }> }
  | { outcome: { kind: "rejected" }; refusal: Refusal }
);

/** A request that never reached the model endpoint. */
interface StrayRequest {
  /** Number of model requests that AIMock had journaled before it. */
  before: number;
  record: JournalRecord;
}

const STRAY_STATUS = 404;
/** Connects the journal of AIMock with the decisions of this module. The agent never sends it. */
const REQUEST_ID = "x-determinalism-request";

/** Starts a fresh model server on loopback. All of its state belongs to one run. */
export async function startModel(options: ModelOptions): Promise<ModelServer> {
  const { profile, model, workspace, permissions = "scenario" } = options;
  const conversation = new ConversationState({ model, profile, workspace, permissions });
  if (options.prompt !== undefined) conversation.expectPrompt(options.prompt);

  // A copy, because the caller can change its list during the session.
  const background = (options.background ?? []).map(({ name, textIncludes, reply }) => ({
    name,
    textIncludes,
    reply,
  }));

  const decide = (request: ModelRequest): Decision => {
    const step = conversation.take(request);
    if (step) {
      return {
        outcome: { kind: "step", ...step.position, action: step.action },
        response: toResponse(step),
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

  // AIMock calls the response factory at most once per request, and a decision is synchronous, so
  // simultaneous requests cannot take the same step. Later prompts and steps do not change a decision.
  const decisions = new Map<string, Decision>();
  const mock = new LLMock({ listen: false, journalBodyCapBytes: 0, journalMaxEntries: 0 });
  mock.addFixture({
    match: { predicate: () => true },
    response: (_, sent) => {
      const request = profile.parseRequest(sent?.body);
      const id = sent?.headers[REQUEST_ID];
      if (request === undefined || id === undefined) return reject(profile);
      const decision = decide(request);
      decisions.set(id, decision);
      return decision.response;
    },
  });

  // AIMock does not journal unknown paths and answers some of them, so only the model endpoint
  // reaches it. This server records everything else.
  const strays: StrayRequest[] = [];
  let foreignCredentials = 0;
  // AIMock does not return its journal after it stopped.
  let entries = () => mock.getRequests();
  const verify = () => verifyJournal(conversation, profile, entries(), strays, decisions);
  let received = 0;
  let reported = 0;
  const reportEvents = () => {
    if (!options.onEvent) return;
    const { journal, issues } = verify();
    for (const { body, ...record } of journal.slice(reported)) {
      reported += 1;
      const issue = issues.find(({ request }) => request === reported);
      options.onEvent({ request: reported, ...record, ...(issue && { issue }) });
    }
  };
  const server = createServer((request, response) => {
    // Every request is journaled before its response starts, so whoever sees an effect of the
    // response also finds the event.
    const writeHead = response.writeHead;
    response.writeHead = function (this: typeof response, ...args: unknown[]) {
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
      received += 1;
      const id = String(received);
      request.headers[REQUEST_ID] = id;
      response.once("finish", () => {
        const outcome = decisions.get(id)?.outcome;
        if (outcome?.kind === "step" && outcome.action === "reply") conversation.completeTurn();
      });
      mock
        .requestHandler(request, response)
        // AIMock sends no response when the client disconnects during the upload.
        .finally(reportEvents)
        .catch((error: unknown) => {
          response.destroy(error instanceof Error ? error : new Error(String(error)));
        });
      return;
    }
    strays.push({
      before: mock.getRequests().length,
      record: { method, path, status: STRAY_STATUS, outcome: { kind: "rejected" }, toolResults: [] },
    });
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
    expectPrompt: (prompt) => conversation.expectPrompt(prompt),
    checkNextTurn: () => conversation.checkNextTurn(),
    isTurnComplete: () => conversation.isTurnComplete,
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
    stop: () =>
      (stopped ??= (async () => {
        const closed = new Promise<void>((resolve) => server.close(() => resolve()));
        server.closeAllConnections();
        await closed;
        const last = mock.getRequests();
        entries = () => last;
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

function verifyJournal(
  conversation: ConversationState,
  profile: AgentProfile,
  entries: readonly JournalEntry[],
  strays: readonly StrayRequest[],
  decisions: ReadonlyMap<string, Decision>,
): ModelVerification {
  const requests = entries.map((entry): { record: JournalRecord; refusal: Refusal | undefined } => {
    // AIMock answers malformed bodies itself, without a decision.
    const decision = decisions.get(entry.headers[REQUEST_ID] ?? "");
    const { method, path, requestBody: body, response } = entry;
    const { status } = response;
    const parsed = profile.parseRequest(body);
    const record: JournalRecord = {
      method,
      path,
      status,
      outcome: decision?.outcome ?? { kind: "rejected" },
      toolResults: parsed?.toolResults ?? [],
      body,
    };
    if (decision) return { record, refusal: "refusal" in decision ? decision.refusal : undefined };
    const message = parsed ? `AIMock refused it (status ${status})` : notModelRequest(record);
    return { record, refusal: { code: "unexpected-request", message } };
  });
  // From the last to the first, so an insertion does not shift the positions still to come.
  for (const { before, record } of strays.toReversed()) {
    const message = notModelRequest(record);
    requests.splice(before, 0, { record, refusal: { code: "unexpected-request", message } });
  }
  const refusals = requests.flatMap(({ record, refusal }, index): Issue[] => {
    if (!refusal) return [];
    const request = index + 1;
    const { code, message, ...position } = refusal;
    const text = `Request ${request} was rejected: ${message}.`;
    const issue: Issue = { code, message: text, request, ...position };
    // Without turns, the records keep their form.
    if (conversation.hasTurns) record.issue = issue;
    return [issue];
  });
  const missing = conversation.missing.map(({ position, action }): Issue => {
    const message = `${capitalize(describePosition(position))} (${action}) was never served.`;
    return { code: "missing-step", message, ...position };
  });
  return { journal: requests.map(({ record }) => record), issues: [...refusals, ...missing] };
}

function notModelRequest({ method, path, status }: JournalRecord): string {
  return `${method} ${path} (status ${status}) is not a model request`;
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
