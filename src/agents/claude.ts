import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { parseMessagesRequest } from "../wire.ts";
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
      textIncludes: "Write the title in the predominant language",
      reply: "Scripted session",
    },
  ],

  parseRequest: parseMessagesRequest,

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

  async prepare({ modelUrl, apiKey, home, prompt, tools, extraArgs }) {
    const configDir = join(home, ".claude");
    await mkdir(configDir, { recursive: true });
    return {
      args: [
        "--print",
        "--output-format",
        "json",
        // Without a terminal nobody can approve a tool. Only the scenario's tools are allowed.
        ...(tools.length > 0 ? [`--allowedTools=${tools.join(",")}`] : []),
        ...extraArgs,
        "--",
        prompt,
      ],
      env: {
        CLAUDE_CONFIG_DIR: configDir,
        ANTHROPIC_BASE_URL: modelUrl,
        ANTHROPIC_API_KEY: apiKey,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_AUTOUPDATER: "1",
      },
      transcripts: join(configDir, "projects"),
      finalMessage: async (stdout) => {
        try {
          const { result } = JSON.parse(stdout) as { result?: unknown };
          return typeof result === "string" ? result : undefined;
        } catch {
          return undefined;
        }
      },
    };
  },
};
