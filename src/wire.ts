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

/** A tool call as the agent repeats it in its history. */
export interface CallOutput {
  callId: string;
  tool: string;
  /** Its JSON value, or a text that is not JSON. */
  input: unknown;
}

/** Something that the model said earlier: a tool call, or a text. */
export type ModelOutput = CallOutput | { text: string };

/** The parts of a model request that its protocol defines. */
export interface RequestContent {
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

/** The parts of a model request that decide which scenario step it belongs to. */
export interface ModelRequest extends RequestContent {
  /** The agent's own ID of the conversation. Undefined when the client sends none. */
  conversationId: string | undefined;
}

type Json = Record<string, unknown>;

/** Parses an OpenAI Responses request body. Returns undefined when it has another shape. */
export function parseResponsesRequest(body: unknown): RequestContent | undefined {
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
        callId: stringOf(item.call_id),
        output: textOf(item.output),
        isError: undefined,
        isRunning: false,
      })),
    outputs: items.filter(isModelOutput).flatMap((item): ModelOutput[] => {
      if (item.role === "assistant") return outputText(item.content);
      if (item.type === "reasoning") return [];
      // Only the arguments of a function are JSON. The input of a custom tool is any text.
      const input =
        item.type === "function_call" ? parseJson(item.arguments) : (item.input ?? item.action);
      return [{ callId: stringOf(item.call_id), tool: stringOf(item.name ?? item.type), input }];
    }),
  };
}

/** Parses an Anthropic Messages request body. Returns undefined when it has another shape. */
export function parseMessagesRequest(body: unknown): RequestContent | undefined {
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
        callId: stringOf(block.tool_use_id),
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
        block.type === "tool_use"
          ? [{ callId: stringOf(block.id), tool: stringOf(block.name), input: block.input }]
          : outputText(block.text),
      ),
  };
}

/** Reads a text inside nested objects of a request body. Agents add such fields to a protocol. */
export function textAt(body: unknown, ...path: readonly string[]): string | undefined {
  let value = body;
  for (const key of path) value = isObject(value) ? value[key] : undefined;
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * The arguments of a function are a text with JSON. Its spaces and the order of its keys mean nothing. A number that
 * is too long, too large or too close to 0 for JavaScript stays a text, because another number could otherwise look the
 * same. This text is in an object without a prototype, which no parsed JSON value is. An error message shows it as a
 * number.
 */
function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value, (_key, item: unknown, context?: { source?: string }) => {
      if (typeof item !== "number" || context?.source === undefined) return item;
      const { source } = context;
      const digits = source.replace(/e.*$/i, "").replace(/\D/g, "");
      // Below the smallest normal number, JavaScript keeps fewer digits.
      const isLost = /[1-9]/.test(digits) && (!Number.isFinite(item) || Math.abs(item) < 2 ** -1022);
      if (digits.length <= 15 && !isLost) return item;
      // TypeScript does not know this function yet.
      return (JSON as typeof JSON & { rawJSON(text: string): unknown }).rawJSON(source);
    });
  } catch {
    return value;
  }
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

/**
 * An ID or a name. Another value becomes "", which equals no scripted one. A conversion would make a list with one
 * name look like the name.
 */
function stringOf(value: unknown): string {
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
