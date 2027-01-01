import { join } from "node:path";
import type { AgentProfile } from "./agents/profile.ts";
import type { Artifacts } from "./artifacts.ts";
import { SetupError } from "./errors.ts";
import type { Issue, JournalRecord } from "./model.ts";
import { checkTimeout, describeLeftovers, runProcess } from "./process.ts";
import { copyModel, isConversation, type Scenario } from "./scenario.ts";
import {
  causeOf,
  checkPrompt,
  cleanupIssue,
  describeFailure,
  type OpenOptions,
  prepareSession,
  type SessionResult,
} from "./session.ts";

const DEFAULT_TIMEOUT_MS = 60_000;

export interface RunOptions extends OpenOptions {
  /** What the model does. A run has one turn. */
  model: Scenario;
  /** Time limit for the agent process. Default: 60 seconds. */
  timeoutMs?: number;
}

export interface RunResult extends SessionResult {
  /** Output of the agent's `--version`. */
  version: string;
  exitCode: number | null;
  /** Name of the signal that stopped the agent, such as "SIGKILL". */
  signal: string | null;
  timedOut: boolean;
  /** Last assistant message, as the agent reported it. */
  finalMessage: string | undefined;
  stdout: string;
  stderr: string;
  artifacts: Artifacts;
}

/**
 * The agent ran, but at least one check failed. `result` holds everything that was collected. When a
 * checkpoint failed, `cause` is the error of its handler.
 */
export class RunError extends Error {
  override name = "RunError";
  readonly result: RunResult;

  constructor(message: string, result: RunResult, options?: ErrorOptions) {
    super(message, options);
    this.result = result;
  }
}

/**
 * Runs an agent once without a terminal: prepare, launch, verify, save, clean up.
 *
 * @throws {SetupError} when the agent could not be started.
 * @throws {RunError} when a check failed. The error carries the complete result.
 */
export async function runHeadless(profile: AgentProfile, options: RunOptions): Promise<RunResult> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  checkTimeout(timeoutMs);
  checkPrompt(options.prompt);
  const model = copyModel(options.model);
  if (isConversation(model)) {
    throw new SetupError(
      'run() has one turn, but "model" is a conversation. Use a scenario, or drive the conversation ' +
        "with open() or openTerminal().",
    );
  }
  const session = await prepareSession(profile, {
    ...options,
    model,
    withAgent: true,
    permissions: "scenario",
  });
  const { binary, version } = session.agent!;
  const artifacts: Artifacts = Object.assign(session.artifacts, {
    stdout: join(session.artifacts.dir, "stdout.log"),
    stderr: join(session.artifacts.dir, "stderr.log"),
  });
  const { args, finalMessage: readFinalMessage } = profile.headless({
    prompt: options.prompt,
    scratch: session.sandbox.scratch,
    tools: session.server.tools,
    extraArgs: options.args ?? [],
  });
  let output: Pick<RunResult, "stdout" | "stderr">;
  let outcome: ObservedOutcome;
  const issues: Issue[] = [];
  try {
    // The agent can go on for a moment after the limit, and no held response may reach it then.
    session.server.interruptAfter(timeoutMs, `The run reached its limit of ${timeoutMs} ms.`);
    const { stdout, stderr, survivors, cleanupError, interrupted, ...ended } = await runProcess({
      command: binary,
      args,
      cwd: session.sandbox.workspace,
      env: session.env,
      timeoutMs,
      sandboxRoot: session.sandbox.root,
    });
    output = { stdout, stderr };
    outcome = { ...ended, finalMessage: await readFinalMessage(stdout) };
    issues.push(...checkOutcome(model, session.server.verify().journal, outcome, timeoutMs));
    issues.push(...describeLeftovers({ survivors, cleanupError }).map(cleanupIssue));
  } catch (error) {
    await session.discard(error);
    throw error;
  }
  const files = { [artifacts.stdout]: output.stdout, [artifacts.stderr]: output.stderr };
  const verified = await session.conclude({ issues, files, summary: outcome });
  const result: RunResult = { ...verified, version, ...outcome, ...output, artifacts };
  if (result.issues.length > 0) {
    const tail = result.stderr.trim().split("\n").slice(-15).join("\n");
    const details = tail === "" ? [] : ["Last lines of stderr:", tail];
    throw new RunError(
      describeFailure(`${result.agent} run`, result, details),
      result,
      causeOf(session),
    );
  }
  return result;
}

type ObservedOutcome = Pick<
  RunResult,
  "exitCode" | "signal" | "timedOut" | "durationMs" | "finalMessage"
>;

function checkOutcome(
  model: Scenario,
  journal: readonly JournalRecord[],
  { exitCode, signal, timedOut, finalMessage }: ObservedOutcome,
  timeoutMs: number,
): Issue[] {
  if (timedOut) {
    const message = `The agent did not exit within ${timeoutMs} ms and was stopped.`;
    return [{ code: "timeout", message }];
  }
  const issues: Issue[] = [];
  if (exitCode !== 0) {
    const status = signal ? `was stopped by ${signal}` : `exited with code ${exitCode}`;
    issues.push({ code: "exit", message: `The agent ${status}.` });
  }
  // A reply that was never served is already reported as a missing step.
  const replied = journal.some(({ outcome }) => outcome.kind === "step" && outcome.action === "reply");
  const reply = model.steps.at(-1);
  if (replied && reply?.type === "reply" && finalMessage?.trim() !== reply.text.trim()) {
    const actual = finalMessage === undefined ? "nothing" : JSON.stringify(finalMessage);
    issues.push({
      code: "final-message",
      message: `The agent reported ${actual} instead of ${JSON.stringify(reply.text)}.`,
    });
  }
  return issues;
}
