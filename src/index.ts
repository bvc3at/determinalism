import { claudeProfile } from "./agents/claude.ts";
import { codexProfile } from "./agents/codex.ts";
import type { AgentProfile } from "./agents/profile.ts";
import { type RunOptions, type RunResult, runHeadless } from "./run.ts";

export interface Agent {
  /** Runs the agent once without a terminal and verifies the run. */
  run(options: RunOptions): Promise<RunResult>;
}

function agent(profile: AgentProfile): Agent {
  return { run: (options) => runHeadless(profile, options) };
}

/** OpenAI Codex, through `codex exec`. */
export const codex: Agent = agent(codexProfile);
/** Claude Code, through `claude --print`. */
export const claude: Agent = agent(claudeProfile);

export type { BackgroundRule } from "./agents/profile.ts";
export type { Artifacts } from "./artifacts.ts";
export { SetupError } from "./errors.ts";
export type { Issue, IssueCode, JournalRecord, Outcome } from "./model.ts";
export type { RunOptions, RunResult } from "./run.ts";
export { RunError } from "./run.ts";
export type {
  NativeToolStep,
  ReadStep,
  ReplyStep,
  Scenario,
  ShellStep,
  Step,
  ToolExpectation,
  ToolStep,
  WriteStep,
} from "./scenario.ts";
export { read, reply, scenario, shell, tool, write } from "./scenario.ts";
export type { ToolResult } from "./wire.ts";
