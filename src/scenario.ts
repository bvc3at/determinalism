import { posix } from "node:path";
import { SetupError } from "./errors.ts";

/** What the model requires from a tool call before it continues. */
export interface ToolExpectation {
  /** Call ID sent to the agent. Generated from the step number when omitted. */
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

export type ToolStep = ShellStep | ReadStep | WriteStep | NativeToolStep;
export type Step = ToolStep | ReplyStep;

/**
 * What the model does, as plain data. A scenario knows nothing about the prompt, the process,
 * or the screen, so the same object can serve any way of driving an agent.
 */
export interface Scenario {
  readonly steps: readonly Step[];
}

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

/** Validates the steps and returns an immutable copy, so concurrent runs can share it. */
export function scenario(steps: readonly Step[]): Scenario {
  validateSteps(steps);
  return deepFreeze({ steps: structuredClone(steps) as Step[] });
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
  if (!isPlainObject(value) || !Array.isArray(value.steps)) {
    throw new SetupError(`A scenario must be an object with a list of "steps", not ${describe(value)}.`);
  }
  rejectUnknownFields(value, ["steps"], "Scenario");
  value.steps.forEach((step: unknown, index) => {
    const type = isPlainObject(step) ? step.type : undefined;
    if (!isStepType(type)) return; // Reported by scenario().
    const known = [
      "type",
      ...Object.keys(FIELDS[type]),
      ...(type === "reply" ? [] : EXPECTATION_FIELDS),
    ];
    rejectUnknownFields(step as object, known, `Step ${index + 1} (${type})`);
  });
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
};
const EXPECTATION_FIELDS = ["id", "expect", "expectError"];

/** Accepts any value, because plain JavaScript and JSON do not respect the types. */
function validateSteps(steps: unknown): asserts steps is Step[] {
  if (!Array.isArray(steps)) {
    throw new SetupError(`The steps of a scenario must be a list, not ${describe(steps)}.`);
  }
  if (steps.length === 0) throw new SetupError("A scenario needs at least one step.");
  const ids = new Set<string>();
  steps.forEach((value: unknown, index) => {
    const position = `Step ${index + 1}`;
    const step = validateShape(value, position);
    const label = `${position} (${step.type})`;
    const isLast = index === steps.length - 1;
    if (step.type === "reply") {
      if (!isLast) {
        throw new SetupError(`${label}: a reply ends the turn, so it must be the last step.`);
      }
      if (step.text.trim() === "") throw new SetupError(`${label}: the text must not be empty.`);
      return;
    }
    if (isLast) throw new SetupError(`${label}: the last step must be a reply.`);
    validateToolStep(step, label);
    if (step.id !== undefined) {
      if (ids.has(step.id)) throw new SetupError(`${label}: call ID "${step.id}" is already used.`);
      ids.add(step.id);
    }
  });
}

function validateShape(step: unknown, position: string): Step {
  if (!isPlainObject(step)) {
    throw new SetupError(`${position} must be an object with a "type", not ${describe(step)}.`);
  }
  const { type } = step;
  if (!isStepType(type)) {
    const known = Object.keys(FIELDS)
      .map((name) => `"${name}"`)
      .join(", ");
    throw new SetupError(`${position}: "type" must be one of ${known}, not ${describe(type)}.`);
  }
  const check = (name: string, isValid: boolean, expected: string) => {
    if (isValid) return;
    throw new SetupError(
      `${position} (${type}): "${name}" must be ${expected}, not ${describe(step[name])}.`,
    );
  };
  for (const [name, kind] of Object.entries(FIELDS[type])) {
    if (kind === "string") check(name, typeof step[name] === "string", "a string");
    else check(name, isPlainObject(step[name]), "an object");
  }
  if (type !== "reply") {
    for (const name of ["id", "expect"]) {
      check(name, step[name] === undefined || typeof step[name] === "string", "a string");
    }
    const { expectError } = step;
    check("expectError", expectError === undefined || typeof expectError === "boolean", "true or false");
  }
  return step as unknown as Step;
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
