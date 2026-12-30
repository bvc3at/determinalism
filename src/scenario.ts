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
  if (steps.length === 0) throw new SetupError("A scenario needs at least one step.");
  const copy = structuredClone(steps) as Step[];
  const ids = new Set<string>();
  copy.forEach((step, index) => {
    const label = `Step ${index + 1} (${step.type})`;
    const isLast = index === copy.length - 1;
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
  return deepFreeze({ steps: copy });
}

function validateToolStep(step: ToolStep, label: string): void {
  if (step.id !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(step.id)) {
    throw new SetupError(
      `${label}: call ID "${step.id}" must be 1 to 64 letters, digits, "_" or "-".`,
    );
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
