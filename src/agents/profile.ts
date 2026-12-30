import type { ToolStep } from "../scenario.ts";
import type { ModelRequest } from "../wire.ts";

export interface NativeCall {
  name: string;
  input: Record<string, unknown>;
}

/**
 * A request the agent may send next to the scenario, such as a title request. It may arrive any
 * number of times or not at all, and it never consumes a scenario step.
 */
export interface BackgroundRule {
  name: string;
  /** Text that identifies the request. The request must also offer no tools. */
  textIncludes: string;
  reply: string;
}

export interface LaunchContext {
  /** Model server origin, without a trailing slash. */
  modelUrl: string;
  /** Dummy credential. The model server reports any other value. */
  apiKey: string;
  home: string;
  workspace: string;
  /** Scratch directory outside the workspace. */
  scratch: string;
  prompt: string;
  /** Native tools that the scenario calls. */
  tools: string[];
  extraArgs: readonly string[];
}

export interface Launch {
  args: string[];
  env: Record<string, string>;
  /** Directory where the agent writes its transcripts. */
  transcripts: string;
  /** Extracts the final assistant message after the agent exits. */
  finalMessage(stdout: string): Promise<string | undefined>;
}

/** Everything that is specific to one agent CLI. */
export interface AgentProfile {
  /** Agent name and default executable name. */
  name: string;
  /** Path of the model endpoint. */
  endpoint: string;
  /** Status for a request outside the scenario. The agent must not retry it. */
  rejectStatus: number;
  callIdPrefix: string;
  background: readonly BackgroundRule[];
  parseRequest(body: unknown): ModelRequest | undefined;
  /** Maps a scenario step to a native tool call. Returns undefined when there is no such tool. */
  toNativeCall(step: ToolStep, workspace: string): NativeCall | undefined;
  /** Writes the agent configuration into the sandbox and returns the launch parameters. */
  prepare(context: LaunchContext): Promise<Launch>;
}
