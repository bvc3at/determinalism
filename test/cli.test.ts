// The installed command, used by an independent Bash script. Needs no agent CLI.
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { describe, type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkpoint, conversation, reply, type SessionResult, scenario, shell } from "determinalism";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const binary = fileURLToPath(new URL("support/scripted-agent.mjs", import.meta.url));
const model = scenario([shell("printf PROOF", { expect: "PROOF" }), reply("DONE")]);

/** The parts of report.json that the tests check. */
interface Report extends Pick<SessionResult, "issues" | "sandboxRoot"> {
  ok: boolean;
  /** Missing when the command was not started. */
  command?: { exitCode: number | null; signal: string | null; timedOut: boolean };
}

interface Outcome {
  code: number | null;
  stdout: string;
  stderr: string;
  report?: Report;
}

/** A caller with its own directory. The space checks that paths are never split. */
async function caller(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "determinalism test-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "moon.json"), JSON.stringify(model));
  const start = (
    script: string,
    options: string[] = [],
    command = ["bash", "test script.sh", "one  two", "$HOME", ""],
    env: NodeJS.ProcessEnv = process.env,
  ): ChildProcess => {
    writeFileSync(join(dir, "test script.sh"), `set -eu\n${script}\n`);
    return spawn(
      process.execPath,
      [
        cli,
        "with",
        ...["--agent", "codex", "--scenario", "moon.json", "--prompt", "Go"],
        ...["--artifacts-dir", "out dir"],
        ...(options.includes("--model-only") ? [] : ["--binary", binary]),
        ...options,
        "--",
        ...command,
      ],
      { cwd: dir, env, stdio: ["pipe", "pipe", "pipe"] },
    );
  };
  const finish = async (child: ChildProcess, input = ""): Promise<Outcome> => {
    child.stdin!.on("error", () => {}).end(input);
    const exited = new Promise<number | null>((resolve) => child.once("close", resolve));
    const [stdout, stderr] = await Promise.all([text(child.stdout!), text(child.stderr!)]);
    const file = join(dir, "out dir", "report.json");
    const report = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
    return { code: await exited, stdout, stderr, report };
  };
  const run = (script: string, options?: string[], input?: string) =>
    finish(start(script, options), input);
  return { dir, start, finish, run };
}

const codes = ({ report }: Outcome) => report?.issues.map(({ code }) => code);

async function waitForFile(path: string): Promise<string> {
  for (;;) {
    if (existsSync(path)) {
      const content = readFileSync(path, "utf8");
      if (content.endsWith("\n")) return content.trim();
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Starts the agent from Bash, as any other program would. */
const AGENT = 'cd "$DETERMINALISM_WORKSPACE" && SCRIPTED_AGENT_PROMPT="$DETERMINALISM_PROMPT"';

// Without its own limit, a broken timeout would block the whole suite.
describe("determinalism with", { concurrency: 4, timeout: 60_000 }, () => {
  test("a Bash script starts the agent and reads the live journal", async (t) => {
    const { dir, run } = await caller(t);
    const { code, stdout, stderr, report } = await run(
      `
      pwd
      printf '<%s>' "$@"
      cat
      (${AGENT} "$DETERMINALISM_COMMAND")
      cat "$DETERMINALISM_EVENTS"
      echo "to stderr" >&2
      `,
      [],
      "from stdin\n",
    );
    assert.equal(code, 0, stderr);
    const [cwd, args, ...events] = stdout.trim().split("\n");
    // The script runs where the caller is, and its arguments and streams are untouched.
    assert.equal(cwd, dir);
    assert.equal(args, "<one  two><$HOME><>from stdin");
    assert.match(stderr, /^to stderr$/m);
    // Both requests were visible to the script before it returned.
    assert.deepEqual(
      events
        .map((line) => JSON.parse(line))
        .map(({ request, status, outcome }) => [request, status, outcome]),
      [
        [1, 200, { kind: "step", step: 1, action: "shell" }],
        [2, 200, { kind: "step", step: 2, action: "reply" }],
      ],
    );
    assert.equal(report?.ok, true);
    assert.deepEqual([report?.command?.exitCode, report?.command?.timedOut], [0, false]);
    assert.ok(!("exitCode" in report!));
    assert.ok(!("finalMessage" in report!));
    // The agent ran in the isolated workspace and not next to the script.
    assert.deepEqual((await readdir(dir)).sort(), ["moon.json", "out dir", "test script.sh"]);
    assert.ok(existsSync(join(dir, "out dir/workspace/environment.json")));
    assert.equal(existsSync(report!.sandboxRoot), false);
  });

  test("a checkpoint in the file has no handler, so it does not wait", async (t) => {
    const { dir, run } = await caller(t);
    const steps = [checkpoint("asked"), model.steps[0]!, checkpoint("ran"), model.steps[1]!];
    writeFileSync(join(dir, "held.json"), JSON.stringify({ steps }));
    const options = ["--scenario", "held.json"];
    const { code, stderr, report } = await run(`(${AGENT} "$DETERMINALISM_COMMAND")`, options);
    assert.equal(code, 0, stderr);
    assert.deepEqual(report?.issues, []);
  });

  test("a failed command fails a correct exchange", async (t) => {
    const { run } = await caller(t);
    const outcome = await run(`(${AGENT} "$DETERMINALISM_COMMAND"); exit 7`);
    assert.equal(outcome.code, 1);
    assert.deepEqual(codes(outcome), ["exit"]);
    assert.match(outcome.stderr, /\[exit\] The command exited with code 7\./);
    assert.equal(outcome.report?.command?.exitCode, 7);
  });

  test("a broken scenario fails a successful command", async (t) => {
    const { run } = await caller(t);
    const outcome = await run(`(${AGENT} SCRIPTED_AGENT=wrong-id "$DETERMINALISM_COMMAND") || true`);
    assert.equal(outcome.code, 1);
    assert.deepEqual(codes(outcome), ["wrong-call-id", "missing-step"]);
    assert.equal(outcome.report?.command?.exitCode, 0);
  });

  test("a failed command does not hide a broken scenario", async (t) => {
    const { dir, run } = await caller(t);
    const outcome = await run(
      `(${AGENT} SCRIPTED_AGENT=duplicate "$DETERMINALISM_COMMAND") || status=$?
      tail -n 1 "$DETERMINALISM_EVENTS"
      exit "$status"`,
    );
    assert.equal(outcome.code, 1);
    assert.deepEqual(codes(outcome), ["duplicate-step", "exit", "missing-step"]);
    for (const code of ["duplicate-step", "exit"]) assert.ok(outcome.stderr.includes(`[${code}]`));
    // The live event already explains the rejection.
    const event = JSON.parse(outcome.stdout);
    assert.deepEqual([event.outcome.kind, event.issue.code], ["rejected", "duplicate-step"]);
    // The evidence is saved before the cleanup.
    assert.ok(existsSync(join(dir, "out dir/transcripts/rollout-test.jsonl")));
    assert.equal(JSON.parse(readFileSync(join(dir, "out dir/journal.json"), "utf8")).length, 2);
  });

  test("the command gets the isolated environment and only the requested variables", async (t) => {
    const { dir, start, finish } = await caller(t);
    const options = ["--model-only", "--env", "PASSED_ON", "--env", "SET=a=b c"];
    const env = {
      ...process.env,
      DETERMINALISM_TEST_SECRET: "must-not-leak",
      PASSED_ON: "from the caller",
    };
    const child = start("env", options, undefined, env);
    const { stdout } = await finish(child);
    const lines = stdout.split("\n");
    assert.ok(lines.includes("PASSED_ON=from the caller"));
    assert.ok(lines.includes("SET=a=b c"));
    assert.doesNotMatch(stdout, /must-not-leak/);
    assert.ok(!lines.includes(`HOME=${process.env.HOME}`));
    assert.ok(lines.includes(`DETERMINALISM_ARTIFACTS=${join(dir, "out dir")}`));
    assert.ok(!lines.some((line) => /^(TMUX|DETERMINALISM_COMMAND)=/.test(line)));
  });

  test("a model-only client completes an exchange without an agent CLI", async (t) => {
    const { dir, finish, start } = await caller(t);
    const prompt = { role: "user", content: "Go" };
    const call = { type: "function_call", call_id: "call_det_1", name: "exec_command", arguments: "{}" };
    const output = "Process exited with code 0\nOutput:\nPROOF";
    const result = { type: "function_call_output", call_id: "call_det_1", output };
    const tools = [{ type: "function", name: "exec_command" }];
    for (const [file, input] of [
      ["1.json", [prompt]],
      ["2.json", [prompt, call, result]],
    ] as const) {
      writeFileSync(join(dir, file), JSON.stringify({ model: "test", input, tools }));
    }
    const child = start(
      `for file in 1.json 2.json; do
        curl --silent --show-error --fail "$DETERMINALISM_MODEL_URL/v1/responses" \\
          --header "content-type: application/json" \\
          --header "authorization: Bearer $DETERMINALISM_API_KEY" --data-binary "@$file"
        echo
        # Some versions of wc pad the number.
        echo "events: $(($(wc -l < "$DETERMINALISM_EVENTS")))"
      done`,
      ["--model-only"],
      undefined,
      // No agent is installed in these directories.
      { ...process.env, PATH: "/usr/bin:/bin" },
    );
    const { code, stdout, stderr, report } = await finish(child);
    assert.equal(code, 0, stderr);
    // The script sees each event as soon as it has the response, and not only at the end.
    assert.match(stdout, /call_det_1.*\nevents: 1\n.*DONE.*\nevents: 2\n/s);
    assert.equal(report?.ok, true);
    assert.ok(!("version" in report!));
  });

  test("a named pipe in place of the events file does not block the run", {
    timeout: 20_000,
  }, async (t) => {
    const { start, finish } = await caller(t);
    const child = start(
      `mkfifo "$DETERMINALISM_EVENTS"
      curl --silent "$DETERMINALISM_MODEL_URL/unknown"`,
      ["--model-only"],
    );
    t.after(() => child.kill("SIGKILL"));
    const outcome = await finish(child);
    assert.equal(outcome.code, 1);
    assert.match(outcome.stdout, /unknown path/);
    assert.ok(codes(outcome)?.includes("artifacts"), outcome.stderr);
    assert.match(outcome.stderr, /Could not save an event: /);
    assert.equal(existsSync(outcome.report!.sandboxRoot), false);
  });

  test("a command that exceeds the time limit can still clean up", async (t) => {
    const { dir, run } = await caller(t);
    const outcome = await run(
      `trap 'echo cleaned > cleaned.txt' EXIT
      sleep 1000 & echo "$!" > pid.txt
      sleep 1000`,
      ["--timeout-ms", "3000"],
    );
    assert.equal(outcome.code, 1);
    assert.deepEqual(codes(outcome), ["timeout", "missing-step", "missing-step"]);
    assert.equal(outcome.report?.command?.timedOut, true);
    assert.equal(readFileSync(join(dir, "cleaned.txt"), "utf8"), "cleaned\n");
    assert.equal(existsSync(outcome.report!.sandboxRoot), false);
    assert.equal(isAlive(Number(readFileSync(join(dir, "pid.txt"), "utf8"))), false);
  });

  test("a command that ignores SIGTERM is killed after the grace period", {
    timeout: 30_000,
  }, async (t) => {
    const { dir, start, finish } = await caller(t);
    const started = performance.now();
    const child = start(
      `trap "" TERM
      sleep 1000 & echo "$!" > pid.txt
      while :; do sleep 1; done`,
      ["--timeout-ms", "1000"],
    );
    t.after(() => child.kill("SIGKILL"));
    const outcome = await finish(child);
    const duration = performance.now() - started;
    assert.equal(outcome.code, 1);
    assert.equal(codes(outcome)?.[0], "timeout");
    assert.equal(outcome.report?.command?.signal, "SIGKILL");
    assert.equal(isAlive(Number(readFileSync(join(dir, "pid.txt"), "utf8"))), false);
    assert.equal(existsSync(outcome.report!.sandboxRoot), false);
    assert.ok(duration < 20_000, `The run took ${duration} ms.`);
  });

  for (const [name, exitCode] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const) {
    test(`${name} reaches the command, and the session is cleaned up`, async (t) => {
      const { dir, start, finish } = await caller(t);
      const child = start(`
        trap 'echo cleaned > cleaned.txt' EXIT
        for name in INT TERM HUP; do trap "echo SIG$name > signal.txt; exit 9" "$name"; done
        sleep 1000 & echo "$! $DETERMINALISM_WORKSPACE" > started.txt
        wait`);
      const outcome = finish(child);
      const [pid, workspace] = (await waitForFile(join(dir, "started.txt"))).split(" ");
      child.kill(name);
      const { code, stderr, report } = await outcome;
      assert.equal(code, exitCode, stderr);
      assert.equal(report?.issues[0]?.code, "interrupted");
      assert.ok(stderr.includes(`The run was interrupted by ${name}.`));
      assert.equal(readFileSync(join(dir, "signal.txt"), "utf8"), `${name}\n`);
      assert.equal(report?.command?.exitCode, 9);
      assert.ok(existsSync(join(dir, "cleaned.txt")));
      assert.equal(isAlive(Number(pid)), false);
      assert.equal(existsSync(workspace!), false);
    });
  }

  test("a signal ends a scenario read that is blocked", async (t) => {
    const { dir, start } = await caller(t);
    // Nobody writes to this pipe, so the read never ends.
    execFileSync("mkfifo", [join(dir, "pipe")]);
    const child = start("touch started.txt", ["--scenario", "pipe"]);
    t.after(() => child.kill("SIGKILL"));
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    assert.equal(child.exitCode, null);
    const exited = once(child, "exit", { signal: AbortSignal.timeout(5_000) });
    child.kill("SIGTERM");
    assert.deepEqual(await exited, [null, "SIGTERM"]);
    assert.equal(existsSync(join(dir, "started.txt")), false);
  });

  test("a signal during the setup starts nothing and leaves nothing", async (t) => {
    const { dir, start, finish } = await caller(t);
    // This agent reports its version slowly, so the signal arrives during the setup.
    const slow = `#!/bin/sh\necho "$HOME" > "${dir}/home.txt"\nsleep 1\necho 1.0.0\n`;
    writeFileSync(join(dir, "slow agent"), slow, { mode: 0o755 });
    const child = start("touch started.txt", ["--binary", "./slow agent"]);
    const outcome = finish(child);
    const home = await waitForFile(join(dir, "home.txt"));
    child.kill("SIGTERM");
    const { code, report } = await outcome;
    assert.equal(code, 143);
    assert.equal(report?.issues[0]?.code, "interrupted");
    assert.ok(!("command" in report!));
    assert.equal(existsSync(join(dir, "started.txt")), false);
    assert.equal(existsSync(home), false);
  });

  test("a signal after the end of the command changes nothing", async (t) => {
    const { dir, start, finish } = await caller(t);
    // The session waits for this process, because it still works in the sandbox. Job control puts it
    // into its own process group, so it is not stopped together with the script.
    const child = start(`
      (${AGENT} "$DETERMINALISM_COMMAND")
      set -m
      (cd "$DETERMINALISM_WORKSPACE" && exec sleep 1.8) < /dev/null > /dev/null 2>&1 &
      echo ended > ended.txt`);
    const outcome = finish(child);
    await waitForFile(join(dir, "ended.txt"));
    await new Promise((resolve) => setTimeout(resolve, 750));
    assert.ok(child.kill("SIGTERM"));
    const { code, stderr, report } = await outcome;
    assert.equal(code, 0, stderr);
    assert.equal(report?.ok, true);
    assert.deepEqual(report?.issues, []);
  });

  test("competing runs share nothing", async (t) => {
    const callers = await Promise.all([1, 2, 3].map(() => caller(t)));
    const outcomes = await Promise.all(
      callers.map(({ run }, index) => {
        const mode = index === 1 ? "wrong-output" : "correct";
        return run(`(${AGENT} SCRIPTED_AGENT=${mode} "$DETERMINALISM_COMMAND") || true`);
      }),
    );
    assert.deepEqual(
      outcomes.map(({ code }) => code),
      [0, 1, 0],
    );
    assert.equal(new Set(outcomes.map(({ report }) => report?.sandboxRoot)).size, 3);
  });

  const errors: [string, string[], RegExp][] = [
    [
      "an environment entry that undoes the isolation",
      ["--env", "HOME=must-not-leak"],
      /cannot replace HOME\./,
    ],
    ["the tmux server of the caller", ["--env", "TMUX=must-not-leak"], /cannot replace TMUX\./],
    [
      "a reserved variable",
      ["--env", "DETERMINALISM_EVENTS=must-not-leak"],
      /cannot replace DETERMINALISM_EVENTS\./,
    ],
    ["a malformed variable", ["--env", "=must-not-leak"], /--env needs a variable name/],
    [
      "a variable that is not set",
      ["--env", "DET_NOT_SET"],
      /--env DET_NOT_SET: the variable is not set/,
    ],
    [
      "an unset variable with the name of an object property",
      ["--env", "constructor"],
      /--env constructor: the variable is not set/,
    ],
    ["a missing scenario", ["--scenario", "sun.json"], /Cannot read the scenario: ENOENT.*sun\.json/],
    [
      "an invalid scenario",
      ["--scenario", "broken.json"],
      /Step 1 \(shell\): "command" must be a string, not 7\./,
    ],
    [
      "a conversation",
      ["--scenario", "conversation.json"],
      /The file has a conversation, but `determinalism with` plays one turn\./,
    ],
    ["an unknown agent", ["--agent", "toString"], /--agent must be one of codex, claude/],
    [
      "a missing agent CLI",
      ["--binary", "./no-such-agent"],
      /Cannot find the executable "\.\/no-such-agent"/,
    ],
    ["an invalid time limit", ["--timeout-ms", "1.5"], /"timeoutMs" must be an integer/],
    ["an unknown option", ["--unknown", "x"], /Unknown option '--unknown'/],
    ["an argument before the separator", ["bash"], /Put the command to run after "--"/],
  ];
  for (const [name, options, message] of errors) {
    test(`${name} is reported before the command starts`, async (t) => {
      const { dir, run } = await caller(t);
      writeFileSync(
        join(dir, "broken.json"),
        '{"steps":[{"type":"shell","command":7},{"type":"reply","text":"DONE"}]}',
      );
      writeFileSync(join(dir, "conversation.json"), JSON.stringify(conversation(model, model)));
      const { code, stdout, stderr } = await run("echo started; touch started.txt", options);
      assert.equal(code, 2);
      assert.equal(stdout, "");
      assert.match(stderr, message);
      assert.match(stderr, /^determinalism: /);
      assert.doesNotMatch(stderr, /must-not-leak|\n {4}at /);
      assert.equal(existsSync(join(dir, "started.txt")), false);
    });
  }

  test("a command without the separator is reported and not started", async (t) => {
    const { dir, finish } = await caller(t);
    writeFileSync(join(dir, "test script.sh"), "touch started.txt\n");
    const options = ["--agent", "codex", "--scenario", "moon.json", "--prompt", "Go"];
    const child = spawn(process.execPath, [cli, "with", ...options, "bash", "test script.sh"], {
      cwd: dir,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const { code, stderr } = await finish(child);
    assert.equal(code, 2);
    assert.match(stderr, /Put the command to run after "--"/);
    assert.equal(existsSync(join(dir, "started.txt")), false);
  });

  test("a command that cannot start leaves an empty artifact directory", async (t) => {
    const { dir, start, finish } = await caller(t);
    mkdirSync(join(dir, "out dir"));
    const { code, stderr } = await finish(start("", [], ["./no such command"]));
    assert.equal(code, 2);
    assert.match(stderr, /Cannot start \.\/no such command: /);
    assert.deepEqual(await readdir(join(dir, "out dir")), []);
  });

  test("a command that cannot start leaves no events of the version check", async (t) => {
    const { dir, start, finish } = await caller(t);
    const early = join(dir, "early agent.mjs");
    const agent = `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
const config = readFileSync(process.env.CODEX_HOME + "/config.toml", "utf8");
const url = /^base_url = "(.+)"$/m.exec(config)[1] + "/responses";
const response = await fetch(url, { method: "POST", body: "{}" });
writeFileSync(${JSON.stringify(join(dir, "asked.txt"))}, String(response.status));
console.log("early-agent 1.0.0");
`;
    writeFileSync(early, agent, { mode: 0o755 });
    const { code, stderr } = await finish(start("", ["--binary", early], ["./no such command"]));
    assert.equal(code, 2);
    assert.match(stderr, /Cannot start \.\/no such command: /);
    assert.ok(existsSync(join(dir, "asked.txt")));
    assert.deepEqual(await readdir(join(dir, "out dir")), []);
  });
});
