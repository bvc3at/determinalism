import { posix } from "node:path";
import { SetupError } from "./errors.ts";

/** What the model requires from a tool call before it continues. */
export interface ToolExpectation {
  /** Call ID sent to the agent. Generated from the numbers of the turn and the step when omitted. */
  id?: string;
  /** Text that the tool result must contain. */
  expect?: string;
  /** Set to true when the tool call is supposed to fail. Default: false. */
  expectError?: boolean;
}

export interface ShellStep extends ToolExpectation {
  type: "shell";
  command: string;
}

export interface ReadStep extends ToolExpectation {
  type: "read";
  /** Path relative to the workspace. */
  path: string;
}

export interface WriteStep extends ToolExpectation {
  type: "write";
  /** Path relative to the workspace. */
  path: string;
  content: string;
}

/** A native tool call, passed to the agent unchanged. */
export interface NativeToolStep extends ToolExpectation {
  type: "tool";
  name: string;
  input: Record<string, unknown>;
}

export interface ReplyStep {
  type: "reply";
  text: string;
}

/**
 * Names the moment before the next response of the model. A session can have a handler for this name. The
 * response waits for it. Without a handler, a checkpoint does nothing.
 */
export interface CheckpointStep {
  type: "checkpoint";
  name: string;
}

export type ToolStep = ShellStep | ReadStep | WriteStep | NativeToolStep;
export type Step = ToolStep | ReplyStep | CheckpointStep;

/**
 * What the model does, as plain data. A scenario knows nothing about the prompt, the process,
 * or the screen, so the same object can serve any way of driving an agent.
 */
export interface Scenario {
  readonly steps: readonly Step[];
}

/** Scenarios that follow each other in one conversation. Each one answers a new user message. */
export interface Conversation {
  readonly turns: readonly Scenario[];
}

/** Everything that can describe a model: one turn, or a conversation of several turns. */
export type Model = Scenario | Conversation;

export function shell(command: string, expectation: ToolExpectation = {}): ShellStep {
  return { type: "shell", command, ...expectation };
}

export function read(path: string, expectation: ToolExpectation = {}): ReadStep {
  return { type: "read", path, ...expectation };
}

export function write(path: string, content: string, expectation: ToolExpectation = {}): WriteStep {
  return { type: "write", path, content, ...expectation };
}

export function tool(
  name: string,
  input: Record<string, unknown>,
  expectation: ToolExpectation = {},
): NativeToolStep {
  return { type: "tool", name, input, ...expectation };
}

export function reply(text: string): ReplyStep {
  return { type: "reply", text };
}

export function checkpoint(name: string): CheckpointStep {
  return { type: "checkpoint", name };
}

/** Validates the steps and returns an immutable copy, so concurrent runs can share it. */
export function scenario(steps: readonly Step[]): Scenario {
  validateSteps(steps);
  return deepFreeze({ steps: structuredClone(steps) as Step[] });
}

/** Short form of `scenario()` for the turns of a conversation. */
export function turn(...steps: Step[]): Scenario {
  return scenario(steps);
}

/** Puts turns in an order. The same turn can occur several times. Returns an immutable copy. */
export function conversation(...turns: Scenario[]): Conversation {
  if (turns.length === 0) throw new SetupError("A conversation needs at least one turn.");
  const ids = new Set<string>();
  const copies = turns.map((value: unknown, index) => {
    if (isPlainObject(value) && "turns" in value) {
      throw new SetupError(`Turn ${index + 1} is a conversation. A conversation contains only turns.`);
    }
    if (!isPlainObject(value) || !("steps" in value)) {
      const actual = isPlainObject(value) ? "an object without them" : describe(value);
      throw new SetupError(`Turn ${index + 1} must be a scenario with "steps", not ${actual}.`);
    }
    validateSteps(value.steps, { turn: index + 1, ids });
    return { steps: structuredClone(value.steps) };
  });
  return deepFreeze({ turns: copies });
}

export function isConversation(model: Model): model is Conversation {
  return "turns" in model;
}

/** Copies and validates a model. It is plain data, so the caller may have built it without a constructor. */
export function copyModel(model: Model): Model {
  const value: unknown = model;
  if (!isPlainObject(value)) {
    throw new SetupError(`"model" must be a scenario or a conversation, not ${describe(value)}.`);
  }
  if ("steps" in value && "turns" in value) {
    throw new SetupError('"model" must have either "steps" or "turns", not both.');
  }
  if (!isConversation(model)) return scenario(model.steps);
  if (!Array.isArray(model.turns)) {
    throw new SetupError(`The turns of a conversation must be a list, not ${describe(model.turns)}.`);
  }
  return conversation(...model.turns);
}

/**
 * Reads the JSON form of a scenario, which is what `JSON.stringify()` writes for one. In a file, a
 * field that no step has is a mistake, so it is rejected.
 */
export function parseScenario(json: string): Scenario {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (error) {
    throw new SetupError(`The scenario is not valid JSON: ${(error as Error).message}`);
  }
  if (isPlainObject(value) && "turns" in value) {
    throw new SetupError(
      "The file has a conversation, but `determinalism with` plays one turn. Use a scenario with " +
        '"steps", or drive the conversation with open() or openTerminal() in TypeScript.',
    );
  }
  if (!isPlainObject(value) || !Array.isArray(value.steps)) {
    throw new SetupError(`A scenario must be an object with a list of "steps", not ${describe(value)}.`);
  }
  rejectUnknownFields(value, ["steps"], "Scenario");
  const label = labels();
  for (const step of value.steps) {
    const type = isPlainObject(step) ? step.type : undefined;
    const name = label(type);
    if (!isStepType(type)) continue; // Reported by scenario().
    const known = [
      "type",
      ...Object.keys(FIELDS[type]),
      ...(isToolType(type) ? EXPECTATION_FIELDS : []),
    ];
    rejectUnknownFields(step as object, known, name);
  }
  return scenario(value.steps as Step[]);
}

type FieldType = "string" | "object";

/** The required fields of every step type. */
const FIELDS: Record<Step["type"], Record<string, FieldType>> = {
  shell: { command: "string" },
  read: { path: "string" },
  write: { path: "string", content: "string" },
  tool: { name: "string", input: "object" },
  reply: { text: "string" },
  checkpoint: { name: "string" },
};
const EXPECTATION_FIELDS = ["id", "expect", "expectError"];

/** Names the entries of a list of steps. A checkpoint has no number, because it is no response. */
function labels(turn?: number): (type: unknown) => string {
  const place = turn === undefined ? "" : `turn ${turn}, `;
  let responses = 0;
  return (type) => {
    if (type !== "checkpoint") responses += 1;
    const number = type === "checkpoint" ? responses + 1 : responses;
    const label =
      type === "checkpoint"
        ? `checkpoint before ${place}step ${number}`
        : `${place}step ${number}${isStepType(type) ? ` (${type})` : ""}`;
    return label.charAt(0).toUpperCase() + label.slice(1);
  };
}

/**
 * Accepts any value, because plain JavaScript and JSON do not respect the types. The turns of a
 * conversation share their call IDs.
 */
function validateSteps(
  steps: unknown,
  { turn, ids = new Set() }: { turn?: number; ids?: Set<string> } = {},
): asserts steps is Step[] {
  const place = turn === undefined ? "" : `Turn ${turn}: `;
  if (!Array.isArray(steps)) {
    throw new SetupError(`${place}The steps of a scenario must be a list, not ${describe(steps)}.`);
  }
  if (steps.length === 0) throw new SetupError(`${place}A scenario needs at least one step.`);
  const nameOf = labels(turn);
  const checkpoints = new Set<string>();
  // Other than forEach(), entries() does not skip the holes of a sparse list.
  for (const [index, value] of (steps as unknown[]).entries()) {
    const label = nameOf(isPlainObject(value) ? value.type : undefined);
    const step = validateShape(value, label);
    const isLast = index === steps.length - 1;
    if (step.type === "reply") {
      if (!isLast) {
        throw new SetupError(`${label}: a reply ends the turn, so it must be the last step.`);
      }
      if (step.text.trim() === "") throw new SetupError(`${label}: the text must not be empty.`);
      continue;
    }
    if (isLast) throw new SetupError(`${label}: the last step must be a reply.`);
    if (step.type === "checkpoint") {
      if (step.name.trim() === "") throw new SetupError(`${label}: the name must not be empty.`);
      if (checkpoints.has(step.name)) {
        throw new SetupError(`${label}: the turn already has a checkpoint "${step.name}".`);
      }
      checkpoints.add(step.name);
      continue;
    }
    validateToolStep(step, label);
    if (step.id !== undefined) {
      if (ids.has(step.id)) {
        throw new SetupError(
          `${label}: call ID "${step.id}" is already used. Leave it out to get a generated one.`,
        );
      }
      ids.add(step.id);
    }
  }
}

function validateShape(step: unknown, label: string): Step {
  if (!isPlainObject(step)) {
    throw new SetupError(`${label} must be an object with a "type", not ${describe(step)}.`);
  }
  const { type } = step;
  if (!isStepType(type)) {
    const known = Object.keys(FIELDS)
      .map((name) => `"${name}"`)
      .join(", ");
    throw new SetupError(`${label}: "type" must be one of ${known}, not ${describe(type)}.`);
  }
  const check = (name: string, isValid: boolean, expected: string) => {
    if (isValid) return;
    throw new SetupError(`${label}: "${name}" must be ${expected}, not ${describe(step[name])}.`);
  };
  for (const [name, kind] of Object.entries(FIELDS[type])) {
    if (kind === "string") check(name, typeof step[name] === "string", "a string");
    else check(name, isPlainObject(step[name]), "an object");
  }
  if (isToolType(type)) {
    for (const name of ["id", "expect"]) {
      check(name, step[name] === undefined || typeof step[name] === "string", "a string");
    }
    const { expectError } = step;
    check("expectError", expectError === undefined || typeof expectError === "boolean", "true or false");
  }
  return step as unknown as Step;
}

function isToolType(type: Step["type"]): type is ToolStep["type"] {
  return type !== "reply" && type !== "checkpoint";
}

function isStepType(type: unknown): type is Step["type"] {
  return typeof type === "string" && Object.hasOwn(FIELDS, type);
}

function rejectUnknownFields(value: object, known: readonly string[], label: string): void {
  const unknown = Object.keys(value).filter((name) => !known.includes(name));
  if (unknown.length === 0) return;
  throw new SetupError(
    `${label}: unknown field ${unknown.map((name) => JSON.stringify(name)).join(", ")}. ` +
      `Known fields: ${known.join(", ")}.`,
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Names a wrong value without repeating a long one. */
function describe(value: unknown): string {
  if (value === undefined) return "missing";
  if (value === null) return "null";
  if (Array.isArray(value)) return "a list";
  if (typeof value === "object") return "an object";
  const text = JSON.stringify(value) ?? typeof value;
  return text.length > 60 ? `a ${typeof value}` : text;
}

function validateToolStep(step: ToolStep, label: string): void {
  if (step.id !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(step.id)) {
    throw new SetupError(`${label}: call ID "${step.id}" must be 1 to 64 letters, digits, "_" or "-".`);
  }
  if (step.expect === "") {
    throw new SetupError(`${label}: "expect" must not be empty, because it would match any result.`);
  }
  switch (step.type) {
    case "shell":
      if (step.command.trim() === "") throw new SetupError(`${label}: the command is empty.`);
      break;
    case "read":
    case "write":
      assertWorkspacePath(step.path, label);
      break;
    case "tool":
      if (step.name === "") throw new SetupError(`${label}: the tool name is empty.`);
      break;
  }
}

/** Rejects paths that would leave the workspace. */
export function assertWorkspacePath(path: string, label: string): void {
  const normalized = posix.normalize(path);
  if (
    path === "" ||
    path.includes("\0") ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    posix.isAbsolute(path)
  ) {
    throw new SetupError(`${label}: "${path}" must be a relative path inside the workspace.`);
  }
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}
