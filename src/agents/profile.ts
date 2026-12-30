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
  /**
   * Text that identifies the request. It may appear anywhere in the instructions or the
   * conversation. The request must also offer no tools.
   */
  textIncludes: string;
  reply: string;
}

/**
 * A background request that the agent is known to send. The rule sees the parsed request, so it can
 * recognize the request itself and not only a text that a conversation may quote.
 */
export interface KnownRequest {
  name: string;
  /** Called only for requests that offer no tools and return no tool results. */
  matches(request: ModelRequest): boolean;
  reply: string;
}

export interface ConfigContext {
  /** Model server origin, without a trailing slash. */
  modelUrl: string;
  /** Dummy credential. The model server reports any other value. */
  apiKey: string;
  home: string;
  workspace: string;
  /** Native tools that the scenario calls. */
  tools: readonly string[];
}

export interface AgentConfig {
  /** Variables that point the agent to the configuration and to the model server. */
  env: Record<string, string>;
  /** Directory where the agent writes its transcripts. */
  transcripts: string;
}

export interface HeadlessContext {
  prompt: string;
  /** Scratch directory outside the workspace. */
  scratch: string;
  /** Native tools that the scenario calls. */
  tools: readonly string[];
  extraArgs: readonly string[];
}

export interface HeadlessLaunch {
  args: string[];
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
  background: readonly KnownRequest[];
  parseRequest(body: unknown): ModelRequest | undefined;
  /** Maps a scenario step to a native tool call. Returns undefined when there is no such tool. */
  toNativeCall(step: ToolStep, workspace: string): NativeCall | undefined;
  /**
   * Writes the agent configuration into the sandbox. It is complete, so the agent starts without
   * questions and needs no command-line arguments, whoever starts it.
   */
  configure(context: ConfigContext): Promise<AgentConfig>;
  /** Command line of one run without a terminal. */
  headless(context: HeadlessContext): HeadlessLaunch;
}
