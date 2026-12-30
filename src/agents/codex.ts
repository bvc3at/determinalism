import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type ModelRequest, parseResponsesRequest } from "../wire.ts";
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
    const request = parseResponsesRequest(body);
    return request && withCommandStatus(request);
  },

  toNativeCall(step) {
    switch (step.type) {
      case "shell":
        // The longest wait Codex allows. A shorter one returns before slow commands finish.
        return { name: "exec_command", input: { cmd: step.command, yield_time_ms: 30_000 } };
      case "tool":
        return { name: step.name, input: step.input };
      default:
        return undefined;
    }
  },

  async configure({ modelUrl, apiKey, home, workspace }) {
    const codexHome = join(home, ".codex");
    await mkdir(codexHome, { recursive: true });
    // JSON strings are valid TOML basic strings.
    await writeFile(
      join(codexHome, "config.toml"),
      [
        // Codex has no metadata for this name, so its tool set does not depend on a real model.
        'model = "determinalism"',
        'model_provider = "determinalism"',
        'approval_policy = "never"',
        'sandbox_mode = "workspace-write"',
        "check_for_update_on_startup = false",
        "[analytics]",
        "enabled = false",
        "[features]",
        // The TUI would start a server that keeps running after the TUI ends.
        "daemon_auto_start = false",
        "[model_providers.determinalism]",
        'name = "determinalism"',
        `base_url = ${JSON.stringify(`${modelUrl}/v1`)}`,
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
};

/**
 * Codex reports the status of a command as text above its output. A command that it refused or could
 * not start has no status, and then `isError` stays undefined.
 */
function withCommandStatus(request: ModelRequest): ModelRequest {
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
