/** A tool result sent back by the agent. */
export interface ToolResult {
  /** Empty when the agent sent no valid call ID. */
  callId: string;
  output: string;
  /** Undefined when the agent does not say whether the call failed. */
  isError: boolean | undefined;
  /** The agent returned this result before the command finished. */
  isRunning: boolean;
}

/** Something that the model said earlier: the ID of a tool call, or a text. */
export type ModelOutput = { callId: string } | { text: string };

/** The parts of a model request that decide which scenario step it belongs to. */
export interface ModelRequest {
  /** Names of the tools the agent offers. */
  tools: string[];
  /** All system, developer and user text in the request. */
  text: string;
  /** User text added after the last model output. */
  newUserText: string;
  /** Text of the last message. Empty when somebody other than the user sent it. */
  lastUserText: string;
  /**
   * Tool results added after the last model output. Results of earlier calls and earlier turns
   * stay in the history before that output, so they never appear here.
   */
  toolResults: ToolResult[];
  /** The earlier outputs of the model in the conversation, in order. */
  outputs: ModelOutput[];
}

type Json = Record<string, unknown>;

/** Parses an OpenAI Responses request body. Returns undefined when it has another shape. */
export function parseResponsesRequest(body: unknown): ModelRequest | undefined {
  if (!isObject(body)) return undefined;
  const input = typeof body.input === "string" ? [{ role: "user", content: body.input }] : body.input;
  if (!Array.isArray(input)) return undefined;
  const items = input.filter(isObject);
  const isModelOutput = (item: Json) =>
    item.role === "assistant" || item.type === "reasoning" || String(item.type).endsWith("_call");
  const recent = items.slice(items.findLastIndex(isModelOutput) + 1);
  return {
    tools: toolNames(body.tools),
    text: joinText([
      body.instructions,
      ...items.filter((item) => !isModelOutput(item)).map((item) => item.content),
    ]),
    newUserText: joinText(recent.filter((item) => item.role === "user").map((item) => item.content)),
    lastUserText: lastUserTextOf(items),
    toolResults: recent
      .filter((item) => String(item.type).endsWith("_output"))
      .map((item) => ({
        callId: callIdOf(item.call_id),
        output: textOf(item.output),
        isError: undefined,
        isRunning: false,
      })),
    outputs: items.filter(isModelOutput).flatMap((item): ModelOutput[] => {
      if (item.role === "assistant") return outputText(item.content);
      return item.type === "reasoning" ? [] : [{ callId: callIdOf(item.call_id) }];
    }),
  };
}

/** Parses an Anthropic Messages request body. Returns undefined when it has another shape. */
export function parseMessagesRequest(body: unknown): ModelRequest | undefined {
  if (!isObject(body) || !Array.isArray(body.messages)) return undefined;
  const messages = body.messages.filter(isObject);
  const recent = messages.slice(messages.findLastIndex((message) => message.role === "assistant") + 1);
  const recentUser = recent.filter((message) => message.role === "user");
  return {
    tools: toolNames(body.tools),
    text: joinText([
      body.system,
      ...messages.filter((message) => message.role !== "assistant").map((message) => message.content),
    ]),
    newUserText: joinText(recentUser.map((message) => message.content)),
    lastUserText: lastUserTextOf(messages),
    toolResults: recentUser
      .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
      .filter((block): block is Json => isObject(block) && block.type === "tool_result")
      .map((block) => ({
        callId: callIdOf(block.tool_use_id),
        output: textOf(block.content),
        isError: block.is_error === true,
        isRunning: false,
      })),
    outputs: messages
      .filter((message) => message.role === "assistant")
      .flatMap(({ content }) =>
        Array.isArray(content) ? content.filter(isObject) : [{ text: content }],
      )
      .flatMap((block) =>
        block.type === "tool_use" ? [{ callId: callIdOf(block.id) }] : outputText(block.text),
      ),
  };
}

/** Agents can change the whitespace around a text. */
function outputText(content: unknown): ModelOutput[] {
  const text = textOf(content).trim();
  return text === "" ? [] : [{ text }];
}

function lastUserTextOf(messages: readonly Json[]): string {
  const last = messages.at(-1);
  return last?.role === "user" ? textOf(last.content) : "";
}

/** An ID that is not a string becomes "", which no scripted call ID equals. */
function callIdOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function toolNames(tools: unknown): string[] {
  if (!Array.isArray(tools)) return [];
  return tools.filter(isObject).map((tool) => String(tool.name ?? tool.type));
}

function joinText(contents: unknown[]): string {
  return contents
    .map(textOf)
    .filter((text) => text !== "")
    .join("\n");
}

/** Text of a string or of a list of text blocks. Other blocks, such as images, are ignored. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is Json & { text: string } => isObject(part) && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
