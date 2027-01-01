/** Letters of the end of a prompt that identify it in an input area that is too small for all of it. */
const TAIL_LENGTH = 60;

/** Lines of a terminal screen without the padding at their ends. */
export function linesOf(text: string): string[] {
  return text.split("\n").map((line) => line.trimEnd());
}

/**
 * The letters and digits of a text. The agents wrap a prompt, draw it as Markdown and leave out some
 * special characters, but they keep these in their order.
 */
export function lettersOf(text: string): string {
  return text.normalize("NFKD").replace(/[^\p{L}\p{N}]/gu, "");
}

/** Finds the lines where the prompt can start. Several turns can have the same prompt. */
export function startsOfPrompt(lines: readonly string[], prompt: string, sign: string): number[] {
  const letters = lettersOf(prompt);
  return lines.flatMap((line, index) =>
    line.startsWith(sign) && letters.includes(lettersOf(line)) ? [index] : [],
  );
}

/**
 * Finds the submitted prompt in a conversation. Returns the index of the first line after it, or
 * undefined when the conversation does not show it. In the first turn, the first occurrence counts,
 * because the agent can repeat the prompt in its output. In a later turn, the last one counts, because
 * an earlier turn can have the same prompt.
 */
export function endOfPrompt(
  lines: readonly string[],
  prompt: string,
  sign: string,
  occurrence: "first" | "last" = "first",
): number | undefined {
  const letters = lettersOf(prompt);
  const start = startsOfPrompt(lines, prompt, sign).at(occurrence === "first" ? 0 : -1) ?? -1;
  // The start of a long prompt can have left the screen. Then the screen begins with the rest of it.
  let end: number | undefined;
  let position = 0;
  // Symbols after the last letter of the prompt can have rows of their own.
  let symbols = prompt.split(/[\p{L}\p{N}]/u).at(-1)!;
  for (let index = Math.max(start, 0); index < lines.length; index += 1) {
    // The agents indent every row of a prompt after its first one, and start their own output with a symbol.
    if (index !== start && /^[^\p{L}\p{N}\s]/u.test(lines[index]!)) break;
    const line = lettersOf(lines[index]!);
    if (line === "" && index !== start) {
      const row = lines[index]!.trim();
      if (row === "" || position < letters.length) continue;
      const found = symbols.indexOf(row);
      if (found === -1) break;
      symbols = symbols.slice(found + row.length);
      end = index + 1;
      continue;
    }
    const found = letters.indexOf(line, position);
    if (found === -1) break;
    position = found + line.length;
    end = index + 1;
  }
  return end;
}

/** Tells whether an input area shows the end of the prompt. A small area scrolls to it. */
export function showsEndOf(prompt: string, input: string): boolean {
  return lettersOf(input).includes(lettersOf(prompt).slice(-TAIL_LENGTH));
}

/** Searches for text, ignoring how lines are wrapped, or for a regular expression in the lines as they are. */
export function includesText(output: string, expected: string | RegExp): boolean {
  if (typeof expected !== "string") {
    // Without the flags that remember a position between two searches.
    return new RegExp(expected.source, expected.flags.replace(/[gy]/g, "")).test(output);
  }
  const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
  return normalize(output).includes(normalize(expected));
}
