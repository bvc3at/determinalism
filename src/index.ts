import { codexProfile } from "./agents/codex.ts";
import type { AgentProfile } from "./agents/profile.ts";
import { runHeadless, type RunOptions, type RunResult } from "./run.ts";

export interface Agent {
  /** Runs the agent once without a terminal and verifies the run. */
  run(options: RunOptions): Promise<RunResult>;
}

function agent(profile: AgentProfile): Agent {
  return { run: (options) => runHeadless(profile, options) };
}

/** OpenAI Codex, through `codex exec`. */
export const codex: Agent = agent(codexProfile);

export { read, reply, scenario, shell, tool, write } from "./scenario.ts";
export { SetupError } from "./errors.ts";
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
export type { BackgroundRule } from "./agents/profile.ts";
export type { Artifacts } from "./artifacts.ts";
export type { Issue, IssueCode, JournalRecord, Outcome } from "./model.ts";
export type { RunOptions, RunResult } from "./run.ts";
export type { ToolResult } from "./wire.ts";
