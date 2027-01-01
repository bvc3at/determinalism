// Small checks of the transcripts of both agents. They are independent of any parser under test.
import { readFileSync } from "node:fs";

/** The complete records of a JSONL file. The agent can still be writing the last line. */
export function readRecords(path: string): unknown[] {
  const text = readFileSync(path, "utf8");
  return text
    .slice(0, text.lastIndexOf("\n") + 1)
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line));
}

/** Objects at any depth of a value. */
function* objectsIn(value: unknown): Generator<Record<string, unknown>> {
  if (typeof value !== "object" || value === null) return;
  if (!Array.isArray(value)) yield value as Record<string, unknown>;
  for (const child of Object.values(value)) yield* objectsIn(child);
}

function hasObject(
  paths: readonly string[],
  matches: (object: Record<string, unknown>) => boolean,
): boolean {
  return paths.some((path) => [...objectsIn(readRecords(path))].some(matches));
}

/** Tells whether a result of a tool call is on the disk. The call itself does not count. */
export function hasToolResult(paths: readonly string[], callId: string): boolean {
  return hasObject(
    paths,
    ({ type, tool_use_id, call_id }) =>
      (type === "tool_result" && tool_use_id === callId) ||
      (type === "function_call_output" && call_id === callId),
  );
}

/** Tells whether a text of the model is on the disk. */
export function hasReply(paths: readonly string[], reply: string): boolean {
  return hasObject(
    paths,
    ({ type, text }) => (type === "text" || type === "output_text") && text === reply,
  );
}

/** Tells whether a message of the user is on the disk. */
export function hasPrompt(paths: readonly string[], prompt: string): boolean {
  return hasObject(
    paths,
    ({ role, content }) =>
      role === "user" &&
      (content === prompt || (Array.isArray(content) && content.some(({ text }) => text === prompt))),
  );
}
