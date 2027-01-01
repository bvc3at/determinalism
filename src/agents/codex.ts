import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseResponsesRequest, type RequestContent, textAt } from "../wire.ts";
import type { AgentProfile } from "./profile.ts";

const API_KEY_VARIABLE = "DETERMINALISM_API_KEY";

export const codexProfile: AgentProfile = {
  name: "codex",
  endpoint: "/v1/responses",
  // Codex retries every other client error for several seconds.
  rejectStatus: 400,
  callIdPrefix: "call_det_",
  background: [
    // Sent by the TUI. `codex exec` does not send it. It is the second user message, after the
    // environment, and it quotes the prompt after its first line.
    {
      name: "title",
      matches: ({ lastUserText }) =>
        /^Generate a concise, single-line task title[^\n]*\n\nUser prompt:\n/.test(lastUserText),
      reply: JSON.stringify({ title: "Scripted session" }),
    },
  ],

  parseRequest(body) {
    const content = parseResponsesRequest(body);
    if (!content) return undefined;
    const conversationId = textAt(body, "client_metadata", "thread_id");
    return { ...withCommandStatus(content), conversationId };
  },

  toNativeCall(step, _workspace, permissions) {
    switch (step.type) {
      case "shell":
        return {
          name: "exec_command",
          input: {
            cmd: step.command,
            // The longest wait Codex allows. A shorter one returns before slow commands finish.
            yield_time_ms: 30_000,
            // Codex asks when the model wants to leave the sandbox, and not for other commands.
            ...(permissions === "ask" && {
              sandbox_permissions: "require_escalated",
              justification: "Scripted command",
            }),
          },
        };
      case "tool":
        return { name: step.name, input: step.input };
      default:
        return undefined;
    }
  },

  async configure({ modelUrl, apiKey, home, workspace, permissions }) {
    const codexHome = join(home, ".codex");
    await mkdir(codexHome, { recursive: true });
    // JSON strings are valid TOML basic strings.
    await writeFile(
      join(codexHome, "config.toml"),
      [
        // Codex has no metadata for this name, so its tool set does not depend on a real model.
        'model = "determinalism"',
        'model_provider = "determinalism"',
        `approval_policy = "${permissions === "ask" ? "on-request" : "never"}"`,
        'sandbox_mode = "workspace-write"',
        "check_for_update_on_startup = false",
        "[analytics]",
        "enabled = false",
        "[features]",
        // The TUI would start a server that keeps running after the TUI ends.
        "daemon_auto_start = false",
        "[model_providers.determinalism]",
        'name = "determinalism"',
        `base_url = ${baseUrl(modelUrl)}`,
        'wire_api = "responses"',
        `env_key = "${API_KEY_VARIABLE}"`,
        `[projects.${JSON.stringify(workspace)}]`,
        'trust_level = "trusted"',
        "",
      ].join("\n"),
    );
    return {
      env: { CODEX_HOME: codexHome, [API_KEY_VARIABLE]: apiKey },
      transcripts: join(codexHome, "sessions"),
    };
  },

  headless({ prompt, scratch, extraArgs }) {
    const lastMessage = join(scratch, "last-message.txt");
    return {
      args: [
        "exec",
        "--skip-git-repo-check",
        "--output-last-message",
        lastMessage,
        ...extraArgs,
        "--",
        prompt,
      ],
      finalMessage: () => readFile(lastMessage, "utf8").catch(() => undefined),
    };
  },

  terminal: {
    promptSign: "›",
    // The shortcuts appear earlier. The model is shown only when the session can take a prompt.
    isReady: (lines) =>
      findInput(lines) !== undefined && lines.some((line) => /^ *determinalism \w+ · /.test(line)),
    isBusy: (lines) => hasBusyStatus(lines) || findProgress(lines) !== undefined,
    findProgress: (lines) => (hasBusyStatus(lines) ? undefined : findProgress(lines)),
    // After the turn, a line such as "▸ Worked for 3s" replaces the commands above the last reply.
    keptOutput: (output) => output.trimEnd().split("\n\n").at(-1)!.replace(/^\n/, ""),
    findInput,
    collapsedPaste: /\[Pasted Content \d+ chars\]/,
    findPermission,
    approveKey: "Enter",
    denyKey: "Escape",
    quitKeys: ["Ctrl+C", "Ctrl+C", "Ctrl+C"],
    resumeArgs: (conversationId, args) => ["resume", conversationId, ...args],
    forkArgs: (conversationId, args) => ["fork", conversationId, ...args],
    // Codex reads the address only from its configuration.
    connect: ({ modelUrl }) => ({
      env: {},
      args: ["--config", `model_providers.determinalism.base_url=${baseUrl(modelUrl)}`],
    }),
  },
};

/** The address of the model server as a TOML string. */
function baseUrl(modelUrl: string): string {
  return JSON.stringify(`${modelUrl}/v1`);
}

/**
 * An open question replaces the input area. Above an input area, it is only text that quotes a question.
 * The last question counts.
 */
function findPermission(screen: string): string | undefined {
  const [open] = /^ *Would you like to\s[^?]*\?\n.*^ *› 1\. Yes(?!.*^›).*/ms.exec(screen) ?? [];
  // An earlier line, such as one of the prompt, can start with the same words.
  return open && (findPermission(open.slice(open.indexOf("\n") + 1)) ?? open);
}

/** Codex marks the input area and earlier prompts with the same sign. The input area is the last one. */
function findInput(lines: readonly string[]): number | undefined {
  if (findPermission(lines.join("\n")) !== undefined) return undefined;
  const index = lines.findLastIndex((line) => line.startsWith("›"));
  return index === -1 ? undefined : index;
}

/** Codex can show its progress for a moment in the status line. */
function hasBusyStatus(lines: readonly string[]): boolean {
  const input = findInput(lines);
  return input !== undefined && lines.slice(input).some((line) => line.includes("esc to interrupt"));
}

/**
 * Codex shows its progress directly above the input area. A reply with these words is further up or has no time. But a
 * reply that is nothing but such a line has the same text, and on a low screen also the same place.
 */
function findProgress(lines: readonly string[]): number | undefined {
  const input = findInput(lines);
  if (input === undefined) return undefined;
  const above = lines.slice(0, input);
  const last = above.findLastIndex((line) => line !== "");
  const first = above.lastIndexOf("", last) + 1;
  const index = above.slice(first, last + 1).findIndex(isProgress);
  return index === -1 ? undefined : first + index;
}

/** For example "• Working (3s • esc to interrupt)". In a narrow terminal, Codex ends the row early with "…". */
function isProgress(line: string): boolean {
  const label = " • esc to interrupt)";
  const end = /^\S \w.*\(.*\d+s( • .*)$/.exec(line)?.[1];
  if (end === undefined) return false;
  return end.startsWith(label) || (end.endsWith("…") && label.startsWith(end.slice(0, -1)));
}

/**
 * Codex reports the status of a command as text above its output. A command that it refused or could
 * not start has no status, and then `isError` stays undefined.
 */
function withCommandStatus(request: RequestContent): RequestContent {
  return {
    ...request,
    toolResults: request.toolResults.map((result) => {
      const header = result.output.split(/^Output:$/m, 1)[0]!;
      const exitCode = /^Process exited with code (-?\d+)$/m.exec(header)?.[1];
      return {
        ...result,
        isError: exitCode === undefined ? undefined : exitCode !== "0",
        isRunning: /^Process running with session ID /m.test(header),
      };
    }),
  };
}
