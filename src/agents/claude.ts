import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseMessagesRequest, textAt } from "../wire.ts";
import type { AgentProfile } from "./profile.ts";

export const claudeProfile: AgentProfile = {
  name: "claude",
  endpoint: "/v1/messages",
  // Claude Code retries a 400 up to 12 times with changed request options.
  rejectStatus: 413,
  callIdPrefix: "toolu_det_",
  background: [
    // Sent by the TUI. `claude -p` does not send it.
    {
      name: "title",
      matches: ({ lastUserText }) => isTitleRequest(lastUserText),
      reply: JSON.stringify({ title: "Scripted session" }),
    },
  ],

  parseRequest(body) {
    const content = parseMessagesRequest(body);
    return content && { ...content, conversationId: findSessionId(body) };
  },

  toNativeCall(step, workspace) {
    switch (step.type) {
      case "shell":
        return { name: "Bash", input: { command: step.command, description: "Scripted command" } };
      case "read":
        return { name: "Read", input: { file_path: join(workspace, step.path) } };
      case "write":
        return {
          name: "Write",
          input: { file_path: join(workspace, step.path), content: step.content },
        };
      case "tool":
        return { name: step.name, input: step.input };
    }
  },

  async configure({ modelUrl, apiKey, home, workspace, tools, permissions }) {
    const configDir = join(home, ".claude");
    await mkdir(configDir, { recursive: true });
    const save = (name: string, value: object) =>
      writeFile(join(configDir, name), `${JSON.stringify(value, null, 2)}\n`);
    // Answers to the questions that the TUI asks on its first start.
    await save(".claude.json", {
      hasCompletedOnboarding: true,
      customApiKeyResponses: { approved: [apiKey.slice(-20)], rejected: [] },
      projects: { [workspace]: { hasTrustDialogAccepted: true } },
    });
    // In auto mode, a model decides about permissions, and a scenario has no such model. Claude also
    // offers that mode on its first start unless it is disabled.
    await save("settings.json", {
      permissions: {
        defaultMode: "default",
        disableAutoMode: "disable",
        allow: permissions === "scenario" ? tools : [],
      },
    });
    return {
      env: {
        CLAUDE_CONFIG_DIR: configDir,
        ANTHROPIC_BASE_URL: modelUrl,
        ANTHROPIC_API_KEY: apiKey,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_AUTOUPDATER: "1",
      },
      transcripts: join(configDir, "projects"),
    };
  },

  headless: ({ prompt, tools, extraArgs }) => ({
    args: [
      "--print",
      "--output-format",
      "json",
      // Also in settings.json, but the arguments of the caller can exclude the user settings.
      ...allowTools(tools),
      ...extraArgs,
      "--",
      prompt,
    ],
    finalMessage: async (stdout) => {
      try {
        const { result } = JSON.parse(stdout) as { result?: unknown };
        return typeof result === "string" ? result : undefined;
      } catch {
        return undefined;
      }
    },
  }),

  terminal: {
    promptSign: "❯",
    isReady: (lines) => findInput(lines) !== undefined,
    // Only in the status, so a reply or a typed prompt with these words does not count. A narrow terminal wraps it.
    isBusy: (lines) => /esc\s+to\s+interrupt/.test(findStatus(lines)),
    findInput,
    collapsedPaste: /\[Pasted text #\d+[^\]]*\]/,
    findPermission,
    approveKey: "Enter",
    denyKey: "Escape",
    quitKeys: ["Ctrl+C", "Ctrl+C", "Ctrl+C"],
    resumeArgs: (conversationId, args) => ["--resume", conversationId, ...args],
    forkArgs: (conversationId, args) => ["--resume", conversationId, "--fork-session", ...args],
    connect: ({ modelUrl, tools, permissions }) => ({
      env: { ANTHROPIC_BASE_URL: modelUrl },
      args: permissions === "scenario" ? allowTools(tools) : [],
    }),
  },
};

function allowTools(tools: readonly string[]): string[] {
  return tools.length > 0 ? [`--allowedTools=${tools.join(",")}`] : [];
}

/** The field for the user has a JSON object, and one of its members is the ID of the session. */
function findSessionId(body: unknown): string | undefined {
  try {
    return textAt(JSON.parse(textAt(body, "metadata", "user_id") ?? "null"), "session_id");
  } catch {
    // Another client can send any text.
    return undefined;
  }
}

/**
 * An open question replaces the input area. Above an input area, it is only text that quotes a question.
 * The question can wrap, and it can have the name of a file with a question mark. The last question counts.
 */
function findPermission(screen: string): string | undefined {
  const [open] =
    /^ *Do you want to\s(?:[^?]|\?(?!\n))*\?\n *❯ 1\. Yes(?!.*^─{10}[^\n]*\n❯).*/ms.exec(screen) ?? [];
  // An earlier line, such as one of the prompt, can start with the same words.
  return open && (findPermission(open.slice(open.indexOf("\n") + 1)) ?? open);
}

/** The input area starts with a horizontal rule. No other prompt sign is directly below one. */
function findInput(lines: readonly string[]): number | undefined {
  const index = lines.findLastIndex(
    (line, position) => line.startsWith("❯") && /^─{10}/.test(lines[position - 1] ?? ""),
  );
  return index === -1 ? undefined : index - 1;
}

/** The text below the rule that ends the input area. */
function findStatus(lines: readonly string[]): string {
  const input = findInput(lines);
  if (input === undefined) return "";
  const below = lines.slice(input + 1);
  return below.slice(below.findIndex((line) => /^─{10}/.test(line)) + 1).join("\n");
}

/**
 * The whole message is a <session> block with the conversation and the instruction after it. Other
 * tagged blocks may come first. A conversation can quote all of this, so the text alone proves nothing.
 */
function isTitleRequest(message: string): boolean {
  const end = message.lastIndexOf("\n</session>");
  if (end === -1) return false;
  const instruction = message.slice(end + "\n</session>".length).trim();
  if (!/^Write the title in the predominant language[^\n]*$/.test(instruction)) return false;
  let start = 0;
  while (!message.startsWith("<session>\n", start)) {
    const tag = /<([\w-]+)>/y;
    tag.lastIndex = start;
    const name = tag.exec(message)?.[1];
    if (name === undefined) return false;
    const close = message.indexOf(`</${name}>`, tag.lastIndex);
    if (close === -1) return false;
    start = close + `</${name}>`.length;
    while (/\s/.test(message.charAt(start))) start += 1;
  }
  return start < end;
}
