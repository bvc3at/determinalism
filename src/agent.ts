import { claudeProfile } from "./agents/claude.ts";
import { codexProfile } from "./agents/codex.ts";
import type { AgentProfile } from "./agents/profile.ts";
import { SetupError } from "./errors.ts";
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

const profiles = new WeakMap<Agent, AgentProfile>();

function agent(profile: AgentProfile): Agent {
  const created: Agent = {
    run: (options) => runHeadless(profile, options),
    open: (options) => openAgentSession(profile, options),
    openModel: (options) => openModelSession(profile, options),
  };
  profiles.set(created, profile);
  return created;
}

/** The profile behind a public agent object, for drivers in other entry points of the package. */
export function profileOf(agent: Agent): AgentProfile {
  const profile = profiles.get(agent);
  if (!profile) throw new SetupError("The agent must be one that this package exports, such as codex.");
  return profile;
}

/** OpenAI Codex. `run()` uses `codex exec`. */
export const codex: Agent = agent(codexProfile);
/** Claude Code. `run()` uses `claude --print`. */
export const claude: Agent = agent(claudeProfile);
