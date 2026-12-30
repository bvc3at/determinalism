import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { type Fixture, type FixtureResponse, type JournalEntry, LLMock } from "@copilotkit/aimock";
import type { AgentProfile, BackgroundRule, NativeCall, Permissions } from "./agents/profile.ts";
import { SetupError } from "./errors.ts";
import type { Scenario, Step, ToolStep } from "./scenario.ts";
import type { ModelRequest, ToolResult } from "./wire.ts";

export type Outcome =
  /** Served by a scenario step. Steps are numbered from 1. */
  | { kind: "step"; step: number; action: Step["type"] }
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
}

export type IssueCode =
  | "unexpected-request"
  | "duplicate-step"
  | "missing-result"
  | "wrong-call-id"
  | "unexpected-result"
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
  /** Position in the scenario, from 1. */
  step?: number;
}

export interface ModelOptions {
  scenario: Scenario;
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
  /** Sets the user message that the first request must contain. */
  expectPrompt(prompt: string): void;
  /** Compares the requests received so far with the scenario. Also works after stop(). */
  verify(): ModelVerification;
  /** Closes the server and its connections. Can be repeated. */
  stop(): Promise<void>;
}

type PlannedStep =
  | { action: ToolStep["type"]; step: ToolStep; callId: string; call: NativeCall }
  | { action: "reply"; text: string };

type Mismatch = Pick<Issue, "code" | "message">;

/** A request that never reached the model endpoint. */
interface StrayRequest {
  /** Number of model requests that AIMock had journaled before it. */
  before: number;
  record: JournalRecord;
}

const STRAY_STATUS = 404;

/** Starts a fresh model server on loopback. All of its state belongs to one run. */
export async function startModel(options: ModelOptions): Promise<ModelServer> {
  const { profile } = options;
  let { prompt } = options;
  /** Requests received before the prompt was known. */
  let unprompted = 0;
  const plan = planSteps(options);
  const outcomes = new Map<Fixture, Outcome>();
  const mock = new LLMock({ listen: false, journalBodyCapBytes: 0, journalMaxEntries: 0 });

  const addRule = (
    outcome: Outcome,
    response: FixtureResponse,
    matches: (request: ModelRequest) => boolean,
  ) => {
    const fixture: Fixture = {
      match: {
        predicate: (_, sent) => {
          const request = profile.parseRequest(sent?.body);
          return request !== undefined && matches(request);
        },
      },
      response,
    };
    outcomes.set(fixture, outcome);
    mock.addFixture(fixture);
  };

  // Only the next step can be served. AIMock evaluates every rule at most once per request and
  // synchronously, so simultaneous requests cannot take the same step. One request cannot match two
  // adjacent steps either, because call IDs are unique.
  let next = 0;
  plan.forEach((planned, index) => {
    addRule(
      { kind: "step", step: index + 1, action: planned.action },
      toResponse(planned),
      (request) => {
        if (index !== next || findMismatch(plan, index, request, prompt)) return false;
        next += 1;
        return true;
      },
    );
  });
  for (const { name, reply, matches } of profile.background) {
    addRule(
      { kind: "background", rule: name },
      { content: reply },
      (request) => request.tools.length === 0 && request.toolResults.length === 0 && matches(request),
    );
  }
  for (const { name, reply, textIncludes } of options.background ?? []) {
    addRule(
      { kind: "background", rule: name },
      { content: reply },
      (request) => request.tools.length === 0 && request.text.includes(textIncludes),
    );
  }
  const rejection: Fixture = {
    match: { predicate: () => true },
    response: {
      status: profile.rejectStatus,
      error: {
        type: "invalid_request_error",
        message: "determinalism: this request is not part of the scenario",
      },
    },
  };
  outcomes.set(rejection, { kind: "rejected" });
  mock.addFixture(rejection);

  // AIMock does not journal unknown paths and answers some of them, so only the model endpoint
  // reaches it. This server records everything else.
  const strays: StrayRequest[] = [];
  let foreignCredentials = 0;
  // AIMock does not return its journal after it stopped.
  let entries = () => mock.getRequests();
  const verify = () =>
    verifyJournal(plan, prompt, unprompted, profile, toRecords(entries(), strays, outcomes, profile));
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
    tools: [...new Set(plan.flatMap((step) => (step.action === "reply" ? [] : [step.call.name])))],
    expectPrompt: (sent) => {
      unprompted = entries().length + strays.length;
      prompt = sent;
    },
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
        const received = mock.getRequests();
        entries = () => received;
        await mock.stop();
      })()),
  };
}

function planSteps({
  scenario,
  profile,
  workspace,
  permissions = "scenario",
}: ModelOptions): PlannedStep[] {
  const ids = new Set<string>();
  return scenario.steps.map((step, index) => {
    if (step.type === "reply") return { action: "reply", text: step.text };
    const label = `Step ${index + 1} (${step.type})`;
    const call = profile.toNativeCall(step, workspace, permissions);
    if (!call) {
      throw new SetupError(
        `${label}: ${profile.name} has no native tool for "${step.type}". ` +
          "Use shell(), or call a native tool with tool(name, input).",
      );
    }
    const callId = step.id ?? `${profile.callIdPrefix}${index + 1}`;
    if (ids.has(callId)) throw new SetupError(`${label}: call ID "${callId}" is already used.`);
    ids.add(callId);
    return { action: step.type, step, callId, call };
  });
}

function toResponse(planned: PlannedStep): FixtureResponse {
  if (planned.action === "reply") return { content: planned.text };
  const { callId, call } = planned;
  return {
    toolCalls: [{ id: callId, name: call.name, arguments: JSON.stringify(call.input) }],
  };
}

/** Explains why a request is not the one that `plan[index]` answers. Undefined means it is. */
function findMismatch(
  plan: readonly PlannedStep[],
  index: number,
  request: ModelRequest,
  prompt: string | undefined,
): Mismatch | undefined {
  if (request.tools.length === 0) {
    return unexpected("it offers no tools and matches no background rule");
  }
  const current = plan[index]!;
  if (current.action !== "reply" && !request.tools.includes(current.call.name)) {
    return unexpected(
      `the agent does not offer the tool "${current.call.name}". Offered: ${request.tools.join(", ")}`,
    );
  }
  const previous = plan[index - 1];
  if (previous === undefined || previous.action === "reply") {
    if (request.toolResults.length > 0) {
      return unexpected(`it returns ${describeResults(request.toolResults)} before any tool call`);
    }
    if (prompt === undefined) return unexpected("no prompt was sent yet");
    if (!request.newUserText.includes(prompt)) {
      return unexpected("its new user message does not contain the prompt");
    }
    return undefined;
  }
  return findResultMismatch(previous.callId, previous.step, request.toolResults);
}

function findResultMismatch(
  callId: string,
  step: ToolStep,
  results: readonly ToolResult[],
): Mismatch | undefined {
  if (results.length === 0) {
    return { code: "missing-result", message: `it has no result for the current call "${callId}"` };
  }
  const result = results.find((candidate) => candidate.callId === callId);
  if (!result) {
    return {
      code: "wrong-call-id",
      message: `it returns ${describeResults(results)} instead of the current call "${callId}"`,
    };
  }
  if (results.length > 1) {
    return unexpected(`it returns ${describeResults(results)}, but only "${callId}" was called`);
  }
  // Also for native calls: the scenario cannot name the session in which the command continues.
  if (result.isRunning) {
    return {
      code: "unexpected-result",
      message:
        `the command of "${callId}" is still running, so its result is incomplete. ` +
        `Output: ${quote(result.output)}`,
    };
  }
  if (step.type === "shell" && result.isError === undefined) {
    return {
      code: "unexpected-result",
      message:
        `the result of "${callId}" has no exit status, so the command did not run to its end. ` +
        `Output: ${quote(result.output)}`,
    };
  }
  const expectError = step.expectError ?? false;
  if (result.isError !== undefined && result.isError !== expectError) {
    return {
      code: "unexpected-result",
      message:
        `the call "${callId}" ${result.isError ? "failed" : "succeeded"}, ` +
        `but the scenario expects it to ${expectError ? "fail" : "succeed"}. ` +
        `Output: ${quote(result.output)}`,
    };
  }
  if (step.expect !== undefined && !result.output.includes(step.expect)) {
    return {
      code: "unexpected-result",
      message:
        `the result of "${callId}" does not contain ${quote(step.expect)}. ` +
        `Output: ${quote(result.output)}`,
    };
  }
  return undefined;
}

function toRecords(
  entries: readonly JournalEntry[],
  strays: readonly StrayRequest[],
  outcomes: ReadonlyMap<Fixture, Outcome>,
  profile: AgentProfile,
): JournalRecord[] {
  const records = entries.map(
    (entry): JournalRecord => ({
      method: entry.method,
      path: entry.path,
      status: entry.response.status,
      // AIMock answers malformed bodies itself, without a fixture.
      outcome: (entry.response.fixture && outcomes.get(entry.response.fixture)) ?? {
        kind: "rejected",
      },
      toolResults: profile.parseRequest(entry.requestBody)?.toolResults ?? [],
      body: entry.requestBody,
    }),
  );
  // From the last to the first, so an insertion does not shift the positions still to come.
  for (const { before, record } of strays.toReversed()) records.splice(before, 0, record);
  return records;
}

function verifyJournal(
  plan: readonly PlannedStep[],
  latestPrompt: string | undefined,
  unprompted: number,
  profile: AgentProfile,
  journal: JournalRecord[],
): ModelVerification {
  const issues: Issue[] = [];
  const served = new Set<number>();
  journal.forEach(({ outcome, method, path, status, body }, position) => {
    if (outcome.kind === "step") served.add(outcome.step - 1);
    if (outcome.kind !== "rejected") return;
    // The reason of a rejection does not change when the prompt becomes known later.
    const prompt = position < unprompted ? undefined : latestPrompt;
    const request = position + 1;
    const describe = (message: string) => `Request ${request} was rejected: ${message}.`;
    const parsed = profile.parseRequest(body);
    if (!parsed) {
      const message = describe(`${method} ${path} (status ${status}) is not a model request`);
      issues.push({ code: "unexpected-request", message, request });
      return;
    }
    const repeated = [...served].find(
      (index) => findMismatch(plan, index, parsed, prompt) === undefined,
    );
    if (repeated !== undefined) {
      const message = describe(`step ${repeated + 1} was already served`);
      issues.push({ code: "duplicate-step", message, request, step: repeated + 1 });
      return;
    }
    const next = plan.findIndex((_, index) => !served.has(index));
    if (next === -1) {
      const message = describe("the scenario is already complete");
      issues.push({ code: "unexpected-request", message, request });
      return;
    }
    const mismatch =
      findMismatch(plan, next, parsed, prompt) ?? unexpected(`AIMock refused it (status ${status})`);
    issues.push({
      code: mismatch.code,
      message: describe(`${mismatch.message} (waiting for step ${next + 1})`),
      request,
      step: next + 1,
    });
  });
  plan.forEach((planned, index) => {
    if (served.has(index)) return;
    issues.push({
      code: "missing-step",
      message: `Step ${index + 1} (${planned.action}) was never served.`,
      step: index + 1,
    });
  });
  return { journal, issues };
}

function unexpected(message: string): Mismatch {
  return { code: "unexpected-request", message };
}

function describeResults(results: readonly ToolResult[]): string {
  return `a result for ${results.map((result) => `"${result.callId}"`).join(", ")}`;
}

function quote(text: string, limit = 400): string {
  return JSON.stringify(text.length > limit ? `${text.slice(0, limit)}…` : text);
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
