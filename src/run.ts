import { rm, writeFile } from "node:fs/promises";
import type { AgentProfile, BackgroundRule } from "./agents/profile.ts";
import { type Artifacts, createArtifacts, saveArtifacts } from "./artifacts.ts";
import { SetupError } from "./errors.ts";
import { type Issue, type JournalRecord, startModel } from "./model.ts";
import { describeLeftovers, readVersion, resolveExecutable, runProcess } from "./process.ts";
import { createSandbox, discardSandbox } from "./sandbox.ts";
import { type Scenario, scenario } from "./scenario.ts";

const DEFAULT_TIMEOUT_MS = 60_000;
/** Largest delay that Node.js timers support. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
const API_KEY = "determinalism-dummy-key";
/** Defaults that the caller may replace, because they do not isolate the run. */
const REPLACEABLE = new Set(["PATH", "SHELL", "LANG", "TZ", "NO_COLOR"]);

export interface RunOptions {
  /** What the model does. */
  model: Scenario;
  /** The user message for the agent. */
  prompt: string;
  /** Files to create in the workspace before the start, by relative path. */
  files?: Readonly<Record<string, string>>;
  /** Extra command-line arguments for the agent. */
  args?: readonly string[];
  /**
   * Extra environment variables. The agent sees no other variable of the caller except PATH.
   * Variables that isolate the run, such as HOME, cannot be replaced.
   */
  env?: Readonly<Record<string, string>>;
  /** Extra optional requests to accept, next to the ones that the agent profile knows. */
  background?: readonly BackgroundRule[];
  /** Path or name of the agent executable. Default: the agent name, looked up on PATH. */
  binary?: string;
  /** Time limit for the agent process. Default: 60 seconds. */
  timeoutMs?: number;
  /** Directory for the saved files. Default: a new directory in the system temp directory. */
  artifactsDir?: string;
}

export interface RunResult {
  agent: string;
  /** Output of the agent's `--version`. */
  version: string;
  exitCode: number | null;
  /** Name of the signal that stopped the agent, such as "SIGKILL". */
  signal: string | null;
  timedOut: boolean;
  durationMs: number;
  /** Last assistant message, as the agent reported it. */
  finalMessage: string | undefined;
  stdout: string;
  stderr: string;
  /** Requests received by the model server, in order. */
  journal: JournalRecord[];
  /** Failed checks. Empty for a successful run. */
  issues: Issue[];
  artifacts: Artifacts;
  /** Location of the sandbox during the run. It is removed before the run settles. */
  sandboxRoot: string;
}

/** The agent ran, but at least one check failed. `result` holds everything that was collected. */
export class RunError extends Error {
  override name = "RunError";
  readonly result: RunResult;

  constructor(message: string, result: RunResult) {
    super(message);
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
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new SetupError(`"timeoutMs" must be an integer from 1 to ${MAX_TIMEOUT_MS}.`);
  }
  if (options.prompt.trim() === "") throw new SetupError('"prompt" must not be empty.');
  // `Scenario` is plain data, so the caller may have built it without scenario().
  const model = scenario(options.model.steps);
  const binary = await resolveExecutable(options.binary ?? profile.name);

  const sandbox = await prepare("create the sandbox", createSandbox(options.files ?? {}));
  let result: RunResult;
  try {
    const server = await prepare(
      "start the model server",
      startModel({
        scenario: model,
        profile,
        workspace: sandbox.workspace,
        prompt: options.prompt,
        apiKey: API_KEY,
        background: options.background ?? [],
      }),
    );
    try {
      const launch = await prepare(
        "configure the agent",
        profile.prepare({
          modelUrl: server.url,
          apiKey: API_KEY,
          home: sandbox.home,
          workspace: sandbox.workspace,
          scratch: sandbox.scratch,
          prompt: options.prompt,
          tools: server.tools,
          extraArgs: options.args ?? [],
        }),
      );
      const defaults = { ...sandbox.env, ...launch.env };
      const reserved = Object.keys(options.env ?? {}).filter(
        (name) => Object.hasOwn(defaults, name) && !REPLACEABLE.has(name),
      );
      if (reserved.length > 0) {
        throw new SetupError(
          `"env" cannot replace ${reserved.join(", ")}. The run needs its own values.`,
        );
      }
      const env = { ...defaults, ...options.env };
      const version = await readVersion(binary, sandbox.workspace, env, sandbox.root);
      const artifacts = await prepare(
        "create the artifact directory",
        createArtifacts(options.artifactsDir),
      );
      const { survivors, cleanupError, ...outcome } = await runProcess({
        command: binary,
        args: launch.args,
        cwd: sandbox.workspace,
        env,
        timeoutMs,
        sandboxRoot: sandbox.root,
      }).catch(async (error: unknown) => {
        // Nothing was saved, so a requested directory becomes available again.
        await rm(artifacts.report, { force: true }).catch(() => undefined);
        throw error;
      });
      const { journal, issues: modelIssues } = server.verify();
      const finalMessage = await launch.finalMessage(outcome.stdout);
      // Missing steps are usually a consequence of the other issues, so they come last.
      const issues = [
        ...modelIssues.filter(({ code }) => code !== "missing-step"),
        ...checkOutcome(model, journal, { ...outcome, finalMessage }, timeoutMs),
        ...modelIssues.filter(({ code }) => code === "missing-step"),
      ];
      for (const message of describeLeftovers({ survivors, cleanupError })) {
        issues.push({ code: "cleanup", message });
      }
      const errors = await saveArtifacts(artifacts, {
        workspace: sandbox.workspace,
        transcripts: launch.transcripts,
        journal,
        stdout: outcome.stdout,
        stderr: outcome.stderr,
      });
      issues.push(...errors.map(artifactIssue));
      result = {
        agent: profile.name,
        version,
        ...outcome,
        finalMessage,
        journal,
        issues,
        artifacts,
        sandboxRoot: sandbox.root,
      };
    } finally {
      await server.stop();
    }
  } catch (error) {
    await discardSandbox(sandbox, error);
    throw error;
  }

  try {
    await sandbox.remove();
  } catch (error) {
    const message = `Could not remove the sandbox: ${(error as Error).message}`;
    result.issues.push({ code: "cleanup", message });
  }
  try {
    await writeFile(result.artifacts.report, `${JSON.stringify(toReport(result), null, 2)}\n`);
  } catch (error) {
    result.issues.push(artifactIssue(error as Error));
  }
  if (result.issues.length > 0) throw new RunError(describeFailure(result), result);
  return result;
}

/** Reports a failure before the launch as a SetupError. */
async function prepare<T>(what: string, action: Promise<T>): Promise<T> {
  try {
    return await action;
  } catch (error) {
    if (error instanceof SetupError) throw error;
    throw new SetupError(`Cannot ${what}: ${(error as Error).message}`, { cause: error });
  }
}

type ObservedOutcome = Pick<RunResult, "exitCode" | "signal" | "timedOut" | "finalMessage">;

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

function artifactIssue(error: Error): Issue {
  return { code: "artifacts", message: `Could not save an artifact: ${error.message}` };
}

/** The report leaves out bulky data that has its own artifact file. */
function toReport({ stdout, stderr, journal, ...summary }: RunResult): object {
  return {
    ok: summary.issues.length === 0,
    ...summary,
    // The proxy settings stop well-behaved clients only. The system does not enforce them.
    networkIsolation: "proxy-environment",
    requests: journal.map(({ body, ...request }) => request),
  };
}

function describeFailure({ agent, version, issues, stderr, artifacts }: RunResult): string {
  const tail = stderr.trim().split("\n").slice(-15).join("\n");
  return [
    `${agent} run failed (${version}):`,
    ...issues.map(({ code, message }) => `  - [${code}] ${message}`),
    ...(tail === "" ? [] : ["Last lines of stderr:", tail]),
    `Artifacts: ${artifacts.dir}`,
  ].join("\n");
}
