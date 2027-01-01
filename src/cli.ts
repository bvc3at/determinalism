#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { constants } from "node:os";
import { parseArgs } from "node:util";
import { claudeProfile } from "./agents/claude.ts";
import { codexProfile } from "./agents/codex.ts";
import type { AgentProfile } from "./agents/profile.ts";
import { SetupError } from "./errors.ts";
import { openExternal } from "./external.ts";
import type { Issue } from "./model.ts";
import { checkTimeout, describeLeftovers, runProcess } from "./process.ts";
import { parseScenario } from "./scenario.ts";
import { cleanupIssue, describeFailure, type OpenOptions } from "./session.ts";

const PROFILES: Record<string, AgentProfile> = { codex: codexProfile, claude: claudeProfile };
const DEFAULT_TIMEOUT_MS = 120_000;
/** Time for the command to stop its agent and its terminal after a signal. */
const GRACE_MS = 10_000;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const FAILED = 1;
const NOT_STARTED = 2;

const HELP = `Usage: determinalism with [options] -- <command> [arguments]

Serves a scripted model, runs the command, and verifies the model exchange. The command starts the
agent itself. It runs in the current directory, with the isolated environment of the session.

Options:
  --agent <name>          codex or claude. Required
  --scenario <file>       The scenario as JSON, with one turn. Required
  --prompt <text>         The message that the command will send to the agent. Required
  --binary <path>         The agent executable. Default: the agent name, looked up on PATH
  --model-only            Do not look for an agent executable
  --env <name[=value]>    Pass a variable to the command. Without a value, pass the current one.
                          Can be repeated
  --artifacts-dir <dir>   An empty or new directory for the saved files. Default: a temp directory
  --timeout-ms <number>   Time limit for the command. Default: ${DEFAULT_TIMEOUT_MS}
  --help                  Show this text

Variables for the command:
  DETERMINALISM_WORKSPACE   Directory where the agent must work
  DETERMINALISM_COMMAND     Path of the agent executable. Not set with --model-only
  DETERMINALISM_PROMPT      The text of --prompt
  DETERMINALISM_EVENTS      File with one JSON line per model request, updated during the run
  DETERMINALISM_ARTIFACTS   Directory for the saved files
  DETERMINALISM_MODEL_URL   Origin of the model server
  DETERMINALISM_API_KEY     Dummy key for the model server

Exit codes:
  0  The command and every check passed
  1  The command or a check failed. report.json in the artifact directory has the details
  2  The command was not started
  128 + number of the signal that interrupted the run
`;

interface Invocation {
  profile: AgentProfile;
  options: OpenOptions & { withAgent: boolean };
  timeoutMs: number;
  command: string;
  args: string[];
}

async function main(argv: string[]): Promise<number> {
  const invocation = await parse(argv);
  if (invocation === undefined) {
    process.stdout.write(HELP);
    return 0;
  }
  // Installed before the setup, so that a signal during it also ends in a cleanup. While the options
  // are read, there is nothing to clean up, and the default action also ends a blocked read.
  const interrupt = new AbortController();
  for (const name of SIGNALS) process.on(name, () => interrupt.abort(name));

  const { profile, options, timeoutMs, command, args } = invocation;
  const { session, agent, env, settle, discard } = await openExternal(profile, options);
  const { workspace, artifacts, modelUrl, apiKey } = session;

  const issues: Issue[] = [];
  let summary = {};
  // A signal that arrives after the end of the command changes nothing.
  let interrupted = interrupt.signal.aborted;
  if (!interrupted) {
    const { survivors, cleanupError, stdout, stderr, ...outcome } = await runProcess({
      command,
      args,
      cwd: process.cwd(),
      env: {
        ...(process.env.TERM === undefined ? {} : { TERM: process.env.TERM }),
        ...env,
        ...(agent && { DETERMINALISM_COMMAND: agent.binary }),
        DETERMINALISM_WORKSPACE: workspace,
        DETERMINALISM_PROMPT: options.prompt,
        DETERMINALISM_EVENTS: artifacts.events,
        DETERMINALISM_ARTIFACTS: artifacts.dir,
        DETERMINALISM_MODEL_URL: modelUrl,
        DETERMINALISM_API_KEY: apiKey,
      },
      timeoutMs,
      output: "inherit",
      graceMs: GRACE_MS,
      interrupt: interrupt.signal,
    }).catch(async (error: unknown) => {
      await discard(error);
      throw error;
    });
    // Only the command was observed. How the agent ended is known to the command alone.
    summary = { command: outcome };
    const { exitCode, signal, timedOut } = outcome;
    interrupted = outcome.interrupted;
    if (timedOut) {
      const message = `The command did not exit within ${timeoutMs} ms and was stopped.`;
      issues.push({ code: "timeout", message });
    } else if (!interrupted && exitCode !== 0) {
      const status = signal ? `was stopped by ${signal}` : `exited with code ${exitCode}`;
      issues.push({ code: "exit", message: `The command ${status}.` });
    }
    issues.push(...describeLeftovers({ survivors, cleanupError }).map(cleanupIssue));
  }
  const signalName = interrupt.signal.reason as NodeJS.Signals;
  if (interrupted) {
    issues.unshift({ code: "interrupted", message: `The run was interrupted by ${signalName}.` });
  }

  const result = await settle(issues, summary);
  const passed = result.issues.length === 0;
  const text = passed
    ? `Passed. Artifacts: ${artifacts.dir}`
    : describeFailure(`${profile.name} session`, result);
  process.stderr.write(`determinalism: ${text}\n`);
  if (interrupted) return 128 + constants.signals[signalName];
  return passed ? 0 : FAILED;
}

/** Reads the command line. Returns undefined when the user asked for help. */
async function parse(argv: string[]): Promise<Invocation | undefined> {
  const separator = argv.indexOf("--");
  const own = separator === -1 ? argv : argv.slice(0, separator);
  const [command, ...args] = separator === -1 ? [] : argv.slice(separator + 1);
  const { values, positionals } = parseOwn(own);
  if (values.help) return undefined;
  const [subcommand, ...rest] = positionals;
  if (subcommand !== "with") {
    throw new SetupError('The only command is "with". See determinalism --help.');
  }
  if (rest.length > 0 || command === undefined) {
    throw new SetupError('Put the command to run after "--". See determinalism --help.');
  }
  const required = (name: "agent" | "scenario" | "prompt") => {
    const value = values[name];
    if (value === undefined) throw new SetupError(`--${name} is required.`);
    return value;
  };
  const agent = required("agent");
  if (!Object.hasOwn(PROFILES, agent)) {
    throw new SetupError(`--agent must be one of ${Object.keys(PROFILES).join(", ")}.`);
  }
  const timeoutMs =
    values["timeout-ms"] === undefined ? DEFAULT_TIMEOUT_MS : Number(values["timeout-ms"]);
  checkTimeout(timeoutMs);
  const modelOnly = values["model-only"] ?? false;
  if (modelOnly && values.binary !== undefined) {
    throw new SetupError("--binary and --model-only exclude each other.");
  }
  const file = required("scenario");
  const json = await readFile(file, "utf8").catch((error: Error) => {
    throw new SetupError(`Cannot read the scenario: ${error.message}`, { cause: error });
  });
  return {
    profile: PROFILES[agent]!,
    options: {
      model: parseScenario(json),
      prompt: required("prompt"),
      env: parseEnvironment(values.env ?? []),
      withAgent: !modelOnly,
      ...(values.binary !== undefined && { binary: values.binary }),
      ...(values["artifacts-dir"] !== undefined && { artifactsDir: values["artifacts-dir"] }),
    },
    timeoutMs,
    command,
    args,
  };
}

function parseOwn(args: string[]) {
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      options: {
        agent: { type: "string" },
        scenario: { type: "string" },
        prompt: { type: "string" },
        binary: { type: "string" },
        "model-only": { type: "boolean" },
        env: { type: "string", multiple: true },
        "artifacts-dir": { type: "string" },
        "timeout-ms": { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    throw new SetupError((error as Error).message);
  }
}

/** The messages name a variable, but never its value. */
function parseEnvironment(entries: readonly string[]): Record<string, string> {
  // Names such as "constructor" and "__proto__" are valid, but plain objects inherit them.
  const env: Record<string, string> = Object.create(null);
  for (const entry of entries) {
    const separator = entry.indexOf("=");
    const name = separator === -1 ? entry : entry.slice(0, separator);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new SetupError("--env needs a variable name, or a name and a value as NAME=VALUE.");
    }
    if (name.startsWith("DETERMINALISM_")) {
      throw new SetupError(`"env" cannot replace ${name}. The run needs its own values.`);
    }
    const current = Object.hasOwn(process.env, name) ? process.env[name] : undefined;
    const value = separator === -1 ? current : entry.slice(separator + 1);
    if (value === undefined) throw new SetupError(`--env ${name}: the variable is not set.`);
    env[name] = value;
  }
  return env;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    // Anything else is a defect of this tool, so its stack is useful.
    const text = error instanceof SetupError ? error.message : ((error as Error).stack ?? String(error));
    process.stderr.write(`determinalism: ${text}\n`);
    process.exitCode = NOT_STARTED;
  },
);
