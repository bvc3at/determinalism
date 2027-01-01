import { isDeepStrictEqual } from "node:util";
import type { AgentProfile, Permissions } from "./agents/profile.ts";
import { SetupError } from "./errors.ts";
import { isConversation, type Model, type Step, type ToolStep } from "./scenario.ts";
import type { ModelOutput, ModelRequest, ToolResult } from "./wire.ts";

/** Where a step is in the model. Both numbers start at 1. */
export interface Position {
  /** Only for a conversation. A scenario on its own has no turns. */
  turn?: number;
  step: number;
}

/** One response of the model. */
export type PlannedStep = {
  position: Position;
  /** What the history of a later request must have for this step. */
  output: ModelOutput;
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

/** Waits at a checkpoint. `ended` resolves with the reason when nobody needs the response any more. */
export type CheckpointWait = (position: Position, ended: Promise<Error>) => Promise<void>;

export interface ConversationOptions {
  model: Model;
  profile: AgentProfile;
  workspace: string;
  permissions: Permissions;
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
  readonly #prompts: string[] = [];
  /** Number of turns whose reply the agent received completely. */
  #completed = 0;
  /** What the model had said before the first turn. Undefined until the agent starts that turn. */
  #earlier: readonly ModelOutput[] | undefined;

  constructor(options: ConversationOptions) {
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

  /** Throws when the model has no turn for another prompt. */
  checkNextTurn(): void {
    if (this.#prompts.length < this.#turns.length) return;
    throw new Error(
      `The session takes one prompt per turn, and the model has no turn after turn ${this.#turns.length}. ` +
        "Add turns with conversation().",
    );
  }

  /** Sets the user message that starts the next turn. Throws when that turn cannot start yet. */
  expectPrompt(prompt: string): void {
    this.checkNextTurn();
    const index = this.#held ?? this.#next;
    const next = this.#plan[index]!;
    if (this.#turnOf(index) < this.#prompts.length) {
      const step = `${describePosition(next.position)} (${next.action})`;
      throw new Error(`The model cannot take another prompt before it served ${step}.`);
    }
    this.#prompts.push(prompt);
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
    this.#earlier ??= request.outputs;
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
      (this.#turnOf(index) > 0 ? this.#findHistoryMismatch(index, request) : undefined)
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
    if (!request.newUserText.includes(prompt)) {
      return unexpected("its new user message does not contain the prompt");
    }
    return undefined;
  }

  /** Compares what the model said before a step. The agent can start the first turn with any history. */
  #findHistoryMismatch(index: number, { outputs }: ModelRequest): Mismatch | undefined {
    const earlier = this.#earlier;
    if (earlier === undefined) return undefined;
    const length = earlier.length + index;
    const expected = (position: number) =>
      earlier[position] ?? this.#plan[position - earlier.length]!.output;
    // The length first, because refuse() compares a request with every turn that was served.
    if (
      outputs.length === length &&
      outputs.every((output, position) => isDeepStrictEqual(output, expected(position)))
    ) {
      return undefined;
    }
    return unexpected(
      `it does not continue the conversation. ` +
        `Earlier model outputs: ${describeOutputs(outputs.length, (position) => outputs[position]!)}. ` +
        `Expected: ${describeOutputs(length, expected)}`,
    );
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

function planTurns({ model, profile, workspace, permissions }: ConversationOptions): PlannedStep[][] {
  const ids = new Set<string>();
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
        const { text } = step;
        plan.push({ ...common, output: { text: text.trim() }, action: "reply", text });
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
      const callId = step.id ?? `${profile.callIdPrefix}${suffix}`;
      if (ids.has(callId)) throw new SetupError(`${label}: call ID "${callId}" is already used.`);
      ids.add(callId);
      const input = toJson(call.input, label);
      plan.push({
        ...common,
        output: { callId },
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

/** The last outputs are enough to recognize a conversation. */
function describeOutputs(length: number, outputAt: (position: number) => ModelOutput): string {
  if (length === 0) return "none";
  const shown = Math.min(length, 3);
  const last = Array.from({ length: shown }, (_, index) => {
    const output = outputAt(length - shown + index);
    return "text" in output ? quote(output.text, 60) : output.callId;
  });
  return [...(length > shown ? [`${length - shown} more`] : []), ...last].join(", ");
}
