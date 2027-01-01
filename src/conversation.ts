import { isDeepStrictEqual } from "node:util";
import type { AgentProfile, Permissions } from "./agents/profile.ts";
import { SetupError } from "./errors.ts";
import { isConversation, type Model, type Step, type ToolStep } from "./scenario.ts";
import type { CallOutput, ModelOutput, ModelRequest, ToolResult } from "./wire.ts";

/** Where a step is in the model. Both numbers start at 1. */
export interface Position {
  /** Only for a conversation. A scenario on its own has no turns. */
  turn?: number;
  step: number;
}

/** One response of the model. */
export type PlannedStep = {
  position: Position;
  /** Names of the checkpoints directly before it. */
  checkpoints: readonly string[];
} & (
  | {
      action: ToolStep["type"];
      step: ToolStep;
      callId: string;
      tool: string;
      /** The JSON form of the input. */
      input: string;
    }
  | { action: "reply"; text: string }
);

export type MismatchCode =
  "unexpected-request" | "duplicate-step" | "missing-result" | "wrong-call-id" | "unexpected-result";

interface Mismatch {
  code: MismatchCode;
  message: string;
}

/** Why no step answers a request, and the step that it repeats or that the model waits for. */
export type Refusal = Mismatch & Partial<Position>;

/** What the model must have said before a turn. Only earlier replies count, and not the new prompt. */
export interface HistoryExpectation {
  /** Texts that must each occur in an earlier reply. */
  includes?: readonly string[];
  /** Texts that must not occur in any earlier reply. */
  excludes?: readonly string[];
}

export interface PromptOptions {
  history?: HistoryExpectation | undefined;
  /**
   * The turn can start in every conversation of the agent that has the expected history. Otherwise it must
   * continue the conversation of the turn before.
   */
  inAnyConversation?: boolean;
}

/**
 * What the model said. The input of a call is missing until the agent repeats the call for the first time. An
 * agent can change the form of an input before it runs the call, and then it keeps its own form.
 */
export type SaidOutput = Exclude<ModelOutput, CallOutput> | SaidCall;
type SaidCall = Pick<CallOutput, "callId" | "tool"> & Partial<Pick<CallOutput, "input">>;

/** A conversation as the agent knows it. */
interface NativeConversation {
  id: string | undefined;
  /** What the model said in it so far, also before the session. */
  outputs: SaidOutput[];
}

/** The state of a native conversation at one request. */
interface Moment {
  native: NativeConversation;
  /** Number of outputs that the request must have in its history. */
  length: number;
  /** The history comes from another conversation, and the request must start a new one with it. */
  isFork?: boolean;
}

/** Where a conversation begins that the agent forks from another one. */
export interface ForkPoint {
  /** Number of the fork in its run, from 1. */
  number: number;
  /** What the model said in the other conversation until then. */
  outputs: readonly SaidOutput[];
  /**
   * The conversations that the agent already has. The fork is none of them. Read only when its first request arrives,
   * because another fork can have started a turn since this one began.
   */
  knownIds(): readonly string[];
}

/**
 * Checks an expectation and returns a copy with plain lists, because the caller can change its own later. Accepts
 * any value, because plain JavaScript does not respect the types.
 */
export function copyHistory(history: HistoryExpectation | undefined): HistoryExpectation | undefined {
  if (history === undefined) return undefined;
  if (typeof history !== "object" || history === null)
    throw new SetupError('"history" must be an object.');
  // Each list is read once, because a getter can return another one the next time.
  const { includes = [], excludes = [] }: { includes?: unknown; excludes?: unknown } = history;
  const copy = { includes: copyTexts("includes", includes), excludes: copyTexts("excludes", excludes) };
  if (copy.includes.length + copy.excludes.length > 0) return copy;
  throw new SetupError('"history" must have at least one text in "includes" or "excludes".');
}

function copyTexts(name: string, value: unknown): string[] {
  const texts: unknown[] | undefined = Array.isArray(value) ? [...value] : undefined;
  if (texts?.every((text): text is string => typeof text === "string" && text.trim() !== ""))
    return texts;
  throw new SetupError(`"history.${name}" must be a list of texts that are not empty.`);
}

/** Waits at a checkpoint. `ended` resolves with the reason when nobody needs the response any more. */
export type CheckpointWait = (position: Position, ended: Promise<Error>) => Promise<void>;

export interface ConversationOptions {
  model: Model;
  profile: AgentProfile;
  workspace: string;
  permissions: Permissions;
  /** Undefined for a conversation that the agent starts itself. */
  fork?: ForkPoint | undefined;
}

/** How far one conversation with an agent has come. It serves each step once and in order. */
export class ConversationState {
  readonly #turns: readonly (readonly PlannedStep[])[];
  readonly #plan: readonly PlannedStep[];
  /** Position of the next step in the plan. */
  #next = 0;
  /** Position of a step that was taken and waits at a checkpoint. */
  #held: number | undefined;
  /** Why the model gives no more answers. */
  #stopped: string | undefined;
  /** The user message of each turn that the agent may start. */
  readonly #prompts: ({ text: string } & PromptOptions)[] = [];
  /** Number of turns whose reply the agent received completely. */
  #completed = 0;
  /** The conversations of the agent in which it started a turn. */
  readonly #natives: NativeConversation[] = [];
  /** Where each step was served. */
  readonly #served: Moment[] = [];
  readonly #fork: ForkPoint | undefined;

  constructor(options: ConversationOptions) {
    this.#fork = options.fork;
    this.#turns = planTurns(options);
    this.#plan = this.#turns.flat();
  }

  /** False when the model is a scenario on its own. */
  get hasTurns(): boolean {
    return this.#plan[0]?.position.turn !== undefined;
  }

  /** Native tools that the model calls. */
  get tools(): string[] {
    const names = this.#plan.flatMap((step) => (step.action === "reply" ? [] : [step.tool]));
    return [...new Set(names)];
  }

  /** Steps that were not served yet. */
  get missing(): readonly PlannedStep[] {
    return this.#plan.slice(this.#held ?? this.#next);
  }

  /** Tells whether the agent received the whole reply of every turn that has a prompt. */
  get isTurnComplete(): boolean {
    return this.#completed === this.#prompts.length;
  }

  /** The agent's own ID of the conversation that has the last step. */
  get nativeId(): string | undefined {
    return this.#served.at(-1)?.native.id;
  }

  /** The agent's own IDs of all conversations in which it started a turn. */
  get nativeIds(): string[] {
    return this.#natives.flatMap(({ id }) => id ?? []);
  }

  /** What the model said so far in the conversation that has the last step. */
  get outputs(): readonly SaidOutput[] {
    return [...(this.#served.at(-1)?.native.outputs ?? [])];
  }

  /** Throws when the model has no turn for another prompt. */
  checkNextTurn(): void {
    if (this.#prompts.length < this.#turns.length) return;
    throw new Error(
      `The session takes one prompt per turn, and the model has no turn after turn ${this.#turns.length}. ` +
        "Add turns with conversation().",
    );
  }

  /** Sets the user message that starts the next turn. Throws when that turn cannot start yet. */
  expectPrompt(text: string, options: PromptOptions = {}): void {
    const history = copyHistory(options.history);
    const { inAnyConversation = false } = options;
    this.checkNextTurn();
    const index = this.#held ?? this.#next;
    const next = this.#plan[index]!;
    if (this.#turnOf(index) < this.#prompts.length) {
      const step = `${describePosition(next.position)} (${next.action})`;
      throw new Error(`The model cannot take another prompt before it served ${step}.`);
    }
    this.#prompts.push({ text, history, inAnyConversation });
  }

  /** Notes that the agent received a whole reply. */
  completeTurn(): void {
    this.#completed += 1;
  }

  /** Returns the next step when the request is the one that it answers, and moves on. */
  take(request: ModelRequest): PlannedStep | undefined {
    const index = this.#next;
    const step = this.#plan[index];
    if (!step || this.#stopped || this.#held !== undefined) return undefined;
    if (this.#findMismatch(index, request)) return undefined;
    const moment = this.#findMoment(index, request);
    let native = moment?.native;
    if (!native || moment?.isFork) {
      native = { id: request.conversationId, outputs: [...request.outputs] };
      this.#natives.push(native);
    } else if (!this.#startsTurn(index)) {
      // The call before this step, now in the form in which the agent keeps it. Without turns, nothing checked it.
      const call = request.outputs.at(-1);
      if (call && isSameOutput(call, native.outputs.at(-1)!)) native.outputs.splice(-1, 1, call);
    }
    this.#served.push({ native, length: native.outputs.length });
    native.outputs.push(
      step.action === "reply" ? { text: step.text.trim() } : { callId: step.callId, tool: step.tool },
    );
    this.#next += 1;
    return step;
  }

  /** Holds the step that was taken last. It is not served before `release()`. */
  hold(): void {
    this.#held = this.#next - 1;
  }

  release(): void {
    this.#held = undefined;
  }

  /** Gives up the held step. The model answers no other request of the conversation. */
  abort(reason: string): void {
    this.#next = this.#held!;
    this.#held = undefined;
    this.#stopped = reason;
  }

  /** Explains why `take()` returned no step for a request. */
  refuse(request: ModelRequest): Refusal {
    if (this.#stopped) return unexpected(`the model gives no more answers, because ${this.#stopped}`);
    const repeated = this.#plan.find(
      (_, index) => index < this.#next && this.#findMismatch(index, request) === undefined,
    );
    const next = this.#plan[this.#next];
    const held = this.#held === undefined ? undefined : this.#plan[this.#held];
    if (held && (!repeated || repeated === held)) {
      const code = repeated ? "duplicate-step" : "unexpected-request";
      const message = `${describePosition(held.position)} still waits at a checkpoint`;
      return { code, message, ...held.position };
    }
    if (repeated) {
      let message = `${describePosition(repeated.position)} was already served`;
      // A new conversation with the prompt of an earlier turn also looks like a repetition.
      if (next?.position.turn !== undefined && this.#startsTurn(this.#next)) {
        message += `. A request for turn ${next.position.turn} has the turns before it in its history`;
      }
      return { code: "duplicate-step", message, ...repeated.position };
    }
    if (!next) return unexpected("the scenario is already complete");
    const { code, message } = this.#findMismatch(this.#next, request)!;
    const waiting = `${message} (waiting for ${describePosition(next.position)})`;
    return { code, message: waiting, ...next.position };
  }

  /** Explains why a request is not the one that a step answers. Undefined means it is. */
  #findMismatch(index: number, request: ModelRequest): Mismatch | undefined {
    if (request.tools.length === 0) {
      return unexpected("it offers no tools and matches no background rule");
    }
    const current = this.#plan[index]!;
    if (current.action !== "reply" && !request.tools.includes(current.tool)) {
      return unexpected(
        `the agent does not offer the tool "${current.tool}". Offered: ${request.tools.join(", ")}`,
      );
    }
    if (this.#startsTurn(index)) return this.#findPromptMismatch(index, request);
    const previous = this.#plan[index - 1] as Extract<PlannedStep, { callId: string }>;
    return (
      findResultMismatch(previous.callId, previous.step, request.toolResults) ??
      (this.#needsHistory(index) ? this.#findHistoryMismatch(index, request) : undefined)
    );
  }

  #findPromptMismatch(index: number, request: ModelRequest): Mismatch | undefined {
    if (request.toolResults.length > 0) {
      return unexpected(`it returns ${describeResults(request.toolResults)} before any tool call`);
    }
    const turn = this.#turnOf(index);
    const prompt = this.#prompts[turn];
    if (prompt === undefined) {
      return unexpected(
        turn === 0 ? "no prompt was sent yet" : `no prompt was sent for turn ${turn + 1}`,
      );
    }
    // The text of a turn can be the same as before. Only the history proves that the turn is new.
    const mismatch = this.#findHistoryMismatch(index, request);
    if (mismatch) return mismatch;
    const unmet = findUnmetExpectation(prompt.history, request.outputs);
    if (unmet) return unexpected(unmet);
    if (!request.newUserText.includes(prompt.text)) {
      return unexpected("its new user message does not contain the prompt");
    }
    return undefined;
  }

  /** Compares what the model said before a step in the conversation of the request. */
  #findHistoryMismatch(index: number, request: ModelRequest): Mismatch | undefined {
    const moment = this.#findMoment(index, request);
    if (moment === undefined) return undefined;
    const { outputs, conversationId } = request;
    const { native, length, isFork } = moment;
    // The length first, because refuse() compares a request with every turn that was served.
    const other =
      outputs.length === length
        ? outputs.findIndex((output, position) => !isSameOutput(output, native.outputs[position]!))
        : 0;
    if (other !== -1) {
      const change = outputs.length === length && describeChange(outputs[other], native.outputs[other]);
      return unexpected(
        `it does not continue the conversation. ` +
          (change ||
            `Earlier model outputs: ${describeOutputs(outputs)}. ` +
              `Expected: ${describeOutputs(native.outputs, length)}`),
      );
    }
    if (isFork) return this.#findForkMismatch(conversationId);
    // Without turns, a repeated request stays one, whichever conversation repeats it.
    if (!this.hasTurns || conversationId === native.id) return undefined;
    return unexpected(
      `it has the same history, but it belongs to the conversation ${describeId(conversationId)} ` +
        `instead of ${describeId(native.id)}`,
    );
  }

  /** The history of a fork is the one of its source, so only the ID tells them apart. */
  #findForkMismatch(id: string | undefined): Mismatch | undefined {
    if (id === undefined) {
      return unexpected("it has no ID of its conversation, so nothing shows that the agent forked it");
    }
    if (!this.#fork!.knownIds().includes(id)) return undefined;
    return unexpected(
      `it comes from the conversation ${describeId(id)}, which the agent already had, and not from a new one`,
    );
  }

  /**
   * Finds where the request for a step must continue. Undefined when nothing is known about its history: in
   * the first turn, and in a conversation that the agent has not used before.
   */
  #findMoment(index: number, { conversationId }: ModelRequest): Moment | undefined {
    const served = this.#served[index];
    if (served) return served;
    if (this.#fork && this.#natives.length === 0) {
      const outputs = [...this.#fork.outputs];
      return { native: { id: undefined, outputs }, length: outputs.length, isFork: true };
    }
    const canChange = this.#startsTurn(index) && this.#prompts[this.#turnOf(index)]?.inAnyConversation;
    const native = canChange
      ? this.#natives.find(({ id }) => id === conversationId)
      : this.#served.at(-1)?.native;
    return native && { native, length: native.outputs.length };
  }

  /**
   * Tells whether the result of a call counts only with the history before it. Without turns, no later request
   * depends on the history. In the first turn, a late repetition of a result stays one, whatever follows it.
   */
  #needsHistory(index: number): boolean {
    return this.hasTurns && (this.#turnOf(index) > 0 || this.#served[index] === undefined);
  }

  #startsTurn(index: number): boolean {
    return this.#plan[index]?.position.step === 1;
  }

  #turnOf(index: number): number {
    return (this.#plan[index]?.position.turn ?? 1) - 1;
  }
}

/** Names a step in the middle of a sentence. */
export function describePosition({ turn, step }: Position): string {
  return turn === undefined ? `step ${step}` : `turn ${turn}, step ${step}`;
}

export function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function planTurns(options: ConversationOptions): PlannedStep[][] {
  const { model, profile, workspace, permissions, fork } = options;
  // A fork repeats the calls before it in every request, so its own calls need other IDs.
  const ids = new Set(fork?.outputs.flatMap((output) => ("text" in output ? [] : output.callId)));
  const idPrefix = `${profile.callIdPrefix}${fork ? `fork${fork.number}_` : ""}`;
  const planTurn = (steps: readonly Step[], turn: number | undefined): PlannedStep[] => {
    const plan: PlannedStep[] = [];
    let checkpoints: string[] = [];
    for (const step of steps) {
      if (step.type === "checkpoint") {
        checkpoints.push(step.name);
        continue;
      }
      const number = plan.length + 1;
      const common = { position: { ...(turn !== undefined && { turn }), step: number }, checkpoints };
      checkpoints = [];
      if (step.type === "reply") {
        plan.push({ ...common, action: "reply", text: step.text });
        continue;
      }
      const label = `${capitalize(describePosition(common.position))} (${step.type})`;
      const call = profile.toNativeCall(step, workspace, permissions);
      if (!call) {
        throw new SetupError(
          `${label}: ${profile.name} has no native tool for "${step.type}". ` +
            "Use shell(), or call a native tool with tool(name, input).",
        );
      }
      // The IDs of the first turn are the ones of the same scenario on its own.
      const suffix = turn === undefined || turn === 1 ? number : `${turn}_${number}`;
      const callId = step.id ?? `${idPrefix}${suffix}`;
      if (ids.has(callId)) throw new SetupError(`${label}: call ID "${callId}" is already used.`);
      ids.add(callId);
      const input = toJson(call.input, label);
      plan.push({
        ...common,
        action: step.type,
        step,
        callId,
        tool: call.name,
        input,
      });
    }
    return plan;
  };
  if (!isConversation(model)) return [planTurn(model.steps, undefined)];
  return model.turns.map(({ steps }, index) => planTurn(steps, index + 1));
}

/** A scenario that was not read from a file can have an input that JSON cannot express, such as a BigInt. */
function toJson(input: Record<string, unknown>, label: string): string {
  try {
    return JSON.stringify(input);
  } catch (error) {
    throw new SetupError(`${label}: "input" has no JSON form: ${(error as Error).message}`, {
      cause: error,
    });
  }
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

function unexpected(message: string): Mismatch {
  return { code: "unexpected-request", message };
}

function describeResults(results: readonly ToolResult[]): string {
  return `a result for ${results.map((result) => `"${result.callId}"`).join(", ")}`;
}

function quote(text: string, limit = 400): string {
  return JSON.stringify(text.length > limit ? `${text.slice(0, limit)}…` : text);
}

function isSameOutput(actual: ModelOutput, expected: SaidOutput): boolean {
  if ("text" in actual || "text" in expected) return isDeepStrictEqual(actual, expected);
  if (actual.callId !== expected.callId || actual.tool !== expected.tool) return false;
  // The first repetition must have an input, or a missing one would count from now on.
  if (!("input" in expected)) return actual.input !== undefined;
  return isDeepStrictEqual(actual.input, expected.input);
}

/** Explains the difference between two forms of the same call. Undefined when they are not the same call. */
function describeChange(
  actual: ModelOutput | undefined,
  expected: SaidOutput | undefined,
): string | undefined {
  if (!actual || !expected || "text" in actual || "text" in expected) return undefined;
  if (actual.callId !== expected.callId) return undefined;
  const describe = ({ tool, input }: SaidCall) =>
    input === undefined ? tool : `${tool} with ${quote(JSON.stringify(input), 200)}`;
  return `The call "${actual.callId}" is now ${describe(actual)}. Expected: ${describe(expected)}`;
}

/** The last outputs are enough to recognize a conversation. */
function describeOutputs(outputs: readonly SaidOutput[], length = outputs.length): string {
  if (length === 0) return "none";
  const last = outputs.slice(Math.max(length - 3, 0), length);
  const others = length - last.length;
  const texts = last.map((output) => ("text" in output ? quote(output.text, 60) : output.callId));
  return [...(others > 0 ? [`${others} more`] : []), ...texts].join(", ");
}

function describeId(id: string | undefined): string {
  return id === undefined ? "without an ID" : quote(id, 60);
}

/** Compares the earlier replies with what the test expects of them. */
function findUnmetExpectation(
  { includes = [], excludes = [] }: HistoryExpectation = {},
  outputs: readonly ModelOutput[],
): string | undefined {
  const isIncluded = (text: string) =>
    outputs.some((output) => "text" in output && output.text.includes(text));
  const missing = includes.filter((text) => !isIncluded(text));
  const present = excludes.filter(isIncluded);
  if (missing.length === 0 && present.length === 0) return undefined;
  const list = (texts: string[]) => texts.map((text) => quote(text, 60)).join(", ");
  const reasons = [
    ...(missing.length > 0 ? [`do not include ${list(missing)}`] : []),
    ...(present.length > 0 ? [`include ${list(present)}, which must not be there`] : []),
  ];
  return `its earlier replies ${reasons.join(" and ")}. Earlier model outputs: ${describeOutputs(outputs)}`;
}
