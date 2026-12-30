import { claudeProfile } from "./agents/claude.ts";
import { codexProfile } from "./agents/codex.ts";
import type { AgentProfile } from "./agents/profile.ts";
import { type AgentSession, openAgentSession, openModelSession, type Session } from "./external.ts";
import { type RunOptions, type RunResult, runHeadless } from "./run.ts";
import type { ModelSessionOptions, OpenOptions } from "./session.ts";

export interface Agent {
  /** Runs the agent once without a terminal and verifies the run. */
  run(options: RunOptions): Promise<RunResult>;
  /** Prepares everything for an agent that you start yourself, for example in a terminal. */
  open(options: OpenOptions): Promise<AgentSession>;
  /** Serves the model only. The agent CLI is not needed. */
  openModel(options: ModelSessionOptions): Promise<Session>;
}

function agent(profile: AgentProfile): Agent {
  return {
    run: (options) => runHeadless(profile, options),
    open: (options) => openAgentSession(profile, options),
    openModel: (options) => openModelSession(profile, options),
  };
}

/** OpenAI Codex. `run()` uses `codex exec`. */
export const codex: Agent = agent(codexProfile);
/** Claude Code. `run()` uses `claude --print`. */
export const claude: Agent = agent(claudeProfile);

export type { BackgroundRule } from "./agents/profile.ts";
export type { Artifacts, SessionArtifacts } from "./artifacts.ts";
export { SetupError } from "./errors.ts";
export type {
  AgentLaunch,
  AgentSession,
  ExternalArtifacts,
  ExternalResult,
  Session,
} from "./external.ts";
export { SessionError } from "./external.ts";
export type { Issue, IssueCode, JournalRecord, ModelEvent, Outcome } from "./model.ts";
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
export type { ModelSessionOptions, OpenOptions, SessionResult } from "./session.ts";
export type { ToolResult } from "./wire.ts";
