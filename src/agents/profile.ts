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

/**
 * "scenario" lets the agent use the scripted tools without asking. "ask" makes it ask the user before a
 * tool changes something.
 */
export type Permissions = "scenario" | "ask";

export interface ConfigContext {
  /** Model server origin, without a trailing slash. */
  modelUrl: string;
  /** Dummy credential. The model server reports any other value. */
  apiKey: string;
  home: string;
  workspace: string;
  /** Native tools that the scenario calls. */
  tools: readonly string[];
  permissions: Permissions;
}

export interface AgentConfig {
  /** Variables that point the agent to the configuration and to the model server. */
  env: Record<string, string>;
  /** Directory where the agent writes its transcripts. */
  transcripts: string;
}

export interface Connection {
  env: Record<string, string>;
  args: string[];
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

/** How to read the screen of the agent and which keys it understands. */
export interface TerminalProfile {
  /** Precedes the input area, and the prompt in the conversation. */
  promptSign: string;
  /** The agent accepts a prompt. */
  isReady(lines: readonly string[]): boolean;
  /** The agent works on a turn. It can show its input area at the same time. */
  isBusy(lines: readonly string[]): boolean;
  /**
   * Index of the line that made `isBusy()` return true, when a reply can have the same text at the same place. The agent
   * draws only its own progress in dim text. Undefined when no reply can look like that.
   */
  findProgress?(lines: readonly string[]): number | undefined;
  /**
   * The end of the output of a turn that stays as it is, for an agent that changes the rest after the turn. Undefined
   * when the agent only adds to its output.
   */
  keptOutput?(output: string): string;
  /** Index of the first line of the input area. Undefined while there is none, as during a dialog. */
  findInput(lines: readonly string[]): number | undefined;
  /** What the input area shows instead of a long pasted prompt. */
  collapsedPaste: RegExp;
  /** The open question for a permission, from its text to its options. Undefined when there is none. */
  findPermission(screen: string): string | undefined;
  approveKey: string;
  denyKey: string;
  /** Keys that end the agent, pressed one after the other until it exits. */
  quitKeys: readonly string[];
  /** Command line that continues a conversation of the agent. `args` are the ones of the first start. */
  resumeArgs(conversationId: string, args: readonly string[]): string[];
  /** Command line that continues a copy of a conversation under a new ID, and leaves the conversation as it is. */
  forkArgs(conversationId: string, args: readonly string[]): string[];
  /**
   * Gives a process a model server and scripted tools of its own. The files of `configure()` stay as they are, because
   * the other conversations of the run use them at the same time.
   */
  connect(context: Pick<ConfigContext, "modelUrl" | "tools" | "permissions">): Connection;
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
  toNativeCall(step: ToolStep, workspace: string, permissions: Permissions): NativeCall | undefined;
  /**
   * Writes the agent configuration into the sandbox. It is complete, so the agent starts without
   * questions and needs no command-line arguments, whoever starts it.
   */
  configure(context: ConfigContext): Promise<AgentConfig>;
  /** Command line of one run without a terminal. */
  headless(context: HeadlessContext): HeadlessLaunch;
  terminal: TerminalProfile;
}
