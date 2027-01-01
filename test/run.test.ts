// Exercises the public API with a scripted agent, so it needs no agent CLI.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  checkpoint,
  codex,
  RunError,
  type RunOptions,
  type RunResult,
  reply,
  SetupError,
  SnapshotError,
  scenario,
  shell,
} from "determinalism";

const binary = fileURLToPath(new URL("support/scripted-agent.mjs", import.meta.url));
const model = scenario([shell("printf PROOF", { expect: "PROOF" }), reply("DONE")]);

function options(mode: string, extra: Partial<RunOptions> = {}): RunOptions {
  return { model, prompt: "Go", binary, env: { SCRIPTED_AGENT: mode }, ...extra };
}

function cleanUp(t: TestContext, result: RunResult): RunResult {
  t.after(() => rm(result.artifacts.dir, { recursive: true, force: true }));
  return result;
}

async function runFailing(t: TestContext, mode: string, extra?: Partial<RunOptions>): Promise<RunError> {
  const error = await codex.run(options(mode, extra)).then(
    () => assert.fail("The run must fail."),
    (reason: unknown) => reason,
  );
  assert.ok(error instanceof RunError, String(error));
  cleanUp(t, error.result);
  return error;
}

const codes = ({ result }: RunError) => result.issues.map((issue) => issue.code);

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// The runs are independent, so they share the wait for process startup and timeouts.
describe("headless runs", { concurrency: 4 }, () => {
  test("a correct run saves its artifacts and removes the sandbox", async (t) => {
    const result = cleanUp(t, await codex.run(options("correct", { files: { "in/a.txt": "seed" } })));
    const { artifacts } = result;

    assert.equal(existsSync(result.sandboxRoot), false);
    assert.equal(readFileSync(join(artifacts.workspace, "in/a.txt"), "utf8"), "seed");
    assert.equal(artifacts.transcripts.length, 1);
    assert.match(readFileSync(artifacts.transcripts[0]!, "utf8"), /"mode":"correct"/);
    assert.equal(JSON.parse(readFileSync(artifacts.journal, "utf8")).length, 2);
    const report = JSON.parse(readFileSync(artifacts.report, "utf8"));
    assert.equal(report.ok, true);
    assert.equal(report.version, "scripted-agent 1.0.0");
    assert.equal(report.networkIsolation, "proxy-environment");
  });

  test("the agent sees an allowlisted environment", async (t) => {
    process.env.DETERMINALISM_TEST_SECRET = "must-not-leak";
    t.after(() => delete process.env.DETERMINALISM_TEST_SECRET);
    const result = cleanUp(t, await codex.run(options("correct")));
    const environment: Record<string, string> = JSON.parse(
      readFileSync(join(result.artifacts.workspace, "environment.json"), "utf8"),
    );

    assert.equal(environment.PATH, process.env.PATH);
    assert.doesNotMatch(JSON.stringify(environment), /must-not-leak/);
    // Every directory variable points into the sandbox.
    const directories = Object.keys(environment).filter((name) => name.startsWith("XDG_"));
    assert.equal(directories.length, 5);
    for (const name of ["HOME", "TMPDIR", "CODEX_HOME", ...directories]) {
      assert.ok(environment[name]?.startsWith(result.sandboxRoot), `${name}=${environment[name]}`);
    }
    // Otherwise a plain `tmux` command would reach the server of the user.
    assert.match(environment.TMUX_TMPDIR!, /\/det-\w{6}$/);
    assert.equal(existsSync(environment.TMUX_TMPDIR!), false);
    // Requests to other hosts fail at a closed port, and a proxy of the caller is not inherited.
    for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
      assert.equal(environment[name], "http://127.0.0.1:9");
      assert.equal(environment[name.toLowerCase()], "http://127.0.0.1:9");
    }
    assert.equal(environment.NO_PROXY, "127.0.0.1,localhost");
    assert.equal(environment.no_proxy, "127.0.0.1,localhost");
    const allowed =
      /^(PATH|HOME|TMPDIR|TMUX_TMPDIR|XDG_\w+|SHELL|LANG|TZ|NO_COLOR|GIT_CONFIG_\w+|(HTTPS?|ALL|NO)_PROXY|(https?|all|no)_proxy|CODEX_HOME|DETERMINALISM_(API_KEY|LAUNCH_ID)|SCRIPTED_AGENT|__CF_USER_TEXT_ENCODING)$/;
    assert.deepEqual(
      Object.keys(environment).filter((name) => !allowed.test(name)),
      [],
    );
  });

  test("the caller can replace defaults that do not isolate the run", async (t) => {
    const env = { SCRIPTED_AGENT: "correct", TZ: "Asia/Tokyo", CUSTOM: "1" };
    const { artifacts } = cleanUp(t, await codex.run(options("correct", { env })));
    const environment = JSON.parse(readFileSync(join(artifacts.workspace, "environment.json"), "utf8"));
    assert.deepEqual([environment.TZ, environment.CUSTOM], ["Asia/Tokyo", "1"]);
  });

  const failures: [string, string, string[]][] = [
    ["a skipped step", "stops-early", ["missing-step"]],
    ["a repeated request", "duplicate", ["duplicate-step", "exit", "missing-step"]],
    ["an unknown request", "stranger", ["unexpected-request", "exit", "missing-step", "missing-step"]],
    ["a wrong call ID", "wrong-id", ["wrong-call-id", "exit", "missing-step"]],
    ["a wrong tool result", "wrong-output", ["unexpected-result", "exit", "missing-step"]],
    ["a non-zero exit code", "fails-late", ["exit"]],
    ["a wrong final message", "wrong-message", ["final-message"]],
  ];
  for (const [name, mode, expected] of failures) {
    test(`${name} fails the run and keeps the evidence`, async (t) => {
      const error = await runFailing(t, mode);
      assert.deepEqual(codes(error), expected);
      const { result } = error;
      assert.equal(existsSync(result.sandboxRoot), false);
      for (const { code, message } of result.issues)
        assert.ok(error.message.includes(`[${code}] ${message}`));
      assert.ok(error.message.includes(result.artifacts.dir));
      const report = JSON.parse(readFileSync(result.artifacts.report, "utf8"));
      assert.equal(report.ok, false);
      assert.deepEqual(report.issues, result.issues);
      assert.match(
        readFileSync(result.artifacts.transcripts[0]!, "utf8"),
        new RegExp(`"mode":"${mode}"`),
      );
    });
  }

  test("a wrong call ID is named in the diagnostics", async (t) => {
    const { message } = await runFailing(t, "wrong-id");
    assert.match(message, /returns a result for "call_other" instead of the current call "call_det_1"/);
    assert.match(message, /model error 400/);
  });

  test("a known background request is accepted but not required", async (t) => {
    const { journal } = cleanUp(t, await codex.run(options("background")));
    assert.deepEqual(
      journal.map(({ outcome }) => outcome.kind),
      ["background", "step", "step"],
    );
  });

  // Without its own limit, a broken timeout would block the whole suite.
  test("a hanging agent is stopped together with its detached command", {
    timeout: 30_000,
  }, async (t) => {
    const started = performance.now();
    // Long enough for the agent to start and to ignore SIGTERM, also on a busy machine.
    const error = await runFailing(t, "hang", { timeoutMs: 5_000 });
    assert.ok(performance.now() - started < 20_000);
    assert.deepEqual(codes(error), ["timeout", "missing-step", "missing-step"]);
    assert.equal(error.result.timedOut, true);
    assert.equal(error.result.signal, "SIGKILL");
    assert.equal(existsSync(error.result.sandboxRoot), false);
    const pids: number[] = JSON.parse(
      readFileSync(join(error.result.artifacts.workspace, "pids.json"), "utf8"),
    );
    assert.equal(pids.length, 2);
    assert.deepEqual(pids.filter(isAlive), []);
  });

  const held = scenario([shell("printf PROOF", { expect: "PROOF" }), checkpoint("ran"), reply("DONE")]);

  test("a checkpoint sees the history before the reply, and its copies stay", async (t) => {
    const seen: string[][] = [];
    const { artifacts, issues } = cleanUp(
      t,
      await codex.run(
        options("correct", {
          model: held,
          checkpoints: {
            async ran({ name, turn, history }) {
              assert.deepEqual([name, turn], ["ran", 1]);
              seen.push(await history.snapshot(), await history.snapshot());
            },
          },
        }),
      ),
    );
    assert.deepEqual(issues, []);
    assert.deepEqual(
      seen,
      ["1", "2"].map((number) => [join(artifacts.dir, "snapshots", number, "rollout-test.jsonl")]),
    );
    for (const path of [...seen.flat(), ...artifacts.transcripts]) {
      assert.match(readFileSync(path, "utf8"), /"mode":"correct"/);
    }
  });

  for (const [mode, code] of [
    ["wrong-id", "wrong-call-id"],
    ["wrong-output", "unexpected-result"],
  ] as const) {
    test(`a request with the issue ${code} does not reach the checkpoint`, async (t) => {
      let calls = 0;
      const checkpoints = {
        ran: () => {
          calls += 1;
        },
      };
      const error = await runFailing(t, mode, { model: held, checkpoints });
      assert.equal(calls, 0);
      assert.deepEqual(codes(error), [code, "exit", "missing-step"]);
    });
  }

  test("a checkpoint without a handler changes nothing", async (t) => {
    const { journal } = cleanUp(t, await codex.run(options("correct", { model: held })));
    assert.deepEqual(
      journal.map(({ outcome }) => outcome),
      [
        { kind: "step", step: 1, action: "shell" },
        { kind: "step", step: 2, action: "reply" },
      ],
    );
  });

  test("the error of a checkpoint is the cause of the failed run", async (t) => {
    const cause = new assert.AssertionError({ actual: 1, expected: 2, operator: "strictEqual" });
    const checkpoints = { ran: () => Promise.reject(cause) };
    const error = await runFailing(t, "correct", { model: held, checkpoints });
    assert.equal(error.cause, cause);
    assert.deepEqual(codes(error), ["checkpoint", "exit", "missing-step"]);
    assert.ok(error.message.includes(cause.message), error.message);
    const report = JSON.parse(readFileSync(error.result.artifacts.report, "utf8"));
    assert.deepEqual(report.issues, error.result.issues);
  });

  test("the time limit ends a checkpoint that never answers", async (t) => {
    let end: unknown;
    const error = await runFailing(t, "correct", {
      model: held,
      timeoutMs: 3_000,
      checkpoints: {
        async ran({ history }) {
          end = await history.snapshot({ until: () => false }).catch((reason: unknown) => reason);
          await new Promise(() => {});
        },
      },
    });
    // The time limit is the cause, so it comes first.
    assert.deepEqual(codes(error), ["timeout", "checkpoint", "missing-step"]);
    assert.match(error.result.issues[1]!.message, /The run reached its limit of 3000 ms\.$/);
    assert.ok(end instanceof SnapshotError, String(end));
    assert.equal(readFileSync(end.paths[0]!, "utf8").includes('"mode":"correct"'), true);
    assert.equal(existsSync(error.result.sandboxRoot), false);
  });

  test("a handler that is done after the time limit does not let its response through", async (t) => {
    const error = await runFailing(t, "ignores-sigterm", {
      model: held,
      timeoutMs: 3_000,
      // The agent started before the handler, so this is after the limit and before SIGKILL.
      checkpoints: { ran: () => delay(3_500) },
    });
    assert.deepEqual(codes(error), ["timeout", "checkpoint", "missing-step"]);
    const { status, outcome } = error.result.journal.at(-1)!;
    assert.deepEqual([status, outcome], [0, { kind: "rejected" }]);
    assert.equal(error.result.signal, "SIGKILL");
  });

  test("a process left behind by a successful run is stopped, or reported without a proof", async (t) => {
    // Only Linux shows the environment, which proves where a process without a parent comes from.
    const isLinux = process.platform === "linux";
    const result = isLinux
      ? cleanUp(t, await codex.run(options("leaves-process")))
      : (await runFailing(t, "leaves-process")).result;
    const [pid] = JSON.parse(readFileSync(join(result.artifacts.workspace, "pids.json"), "utf8"));
    assert.equal(typeof pid, "number");
    // One that is only reported ends by itself.
    assert.equal(isAlive(pid), !isLinux);
    assert.deepEqual(
      result.issues.map(({ code }) => code),
      isLinux ? [] : ["cleanup"],
    );
    const isReported = result.issues.some(({ message }) =>
      message.includes(`the processes ${pid} work in`),
    );
    assert.equal(isReported, !isLinux);
  });

  test("parallel runs of one scenario do not share state", async (t) => {
    const modes = ["correct", "wrong-id", "background", "duplicate", "correct", "wrong-output"];
    const settled = await Promise.allSettled(modes.map((mode) => codex.run(options(mode))));
    const results = settled.map((outcome) =>
      outcome.status === "fulfilled" ? outcome.value : (outcome.reason as RunError).result,
    );
    for (const result of results) cleanUp(t, result);

    assert.deepEqual(
      results.map(({ issues }) => issues[0]?.code),
      [undefined, "wrong-call-id", undefined, "duplicate-step", undefined, "unexpected-result"],
    );
    assert.equal(new Set(results.map(({ sandboxRoot }) => sandboxRoot)).size, modes.length);
    assert.equal(new Set(results.map(({ artifacts }) => artifacts.dir)).size, modes.length);
    results.forEach(({ artifacts }, index) => {
      assert.match(
        readFileSync(artifacts.transcripts[0]!, "utf8"),
        new RegExp(`"mode":"${modes[index]}"`),
      );
    });
  });

  for (const file of ["stdout.log", "report.json"]) {
    test(`a ${file} that cannot be saved fails the run and keeps the other files`, async (t) => {
      const artifactsDir = await mkdtemp(join(tmpdir(), "determinalism-test-"));
      t.after(() => rm(artifactsDir, { recursive: true, force: true }));
      const env = {
        SCRIPTED_AGENT: "blocks-file",
        SCRIPTED_AGENT_BLOCKED_FILE: join(artifactsDir, file),
      };
      const error = await runFailing(t, "blocks-file", { artifactsDir, env });
      assert.deepEqual(codes(error), ["artifacts"]);
      assert.ok(error.message.includes(file));
      assert.equal(JSON.parse(readFileSync(error.result.artifacts.journal, "utf8")).length, 2);
      assert.equal(existsSync(error.result.sandboxRoot), false);
    });
  }

  test("parallel runs cannot share a requested artifact directory", async (t) => {
    const artifactsDir = await mkdtemp(join(tmpdir(), "determinalism-test-"));
    t.after(() => rm(artifactsDir, { recursive: true, force: true }));
    const modes = ["correct", "background"];
    const settled = await Promise.allSettled(
      modes.map((mode) => codex.run(options(mode, { artifactsDir }))),
    );
    const rejected = settled.filter((outcome) => outcome.status === "rejected");
    assert.equal(rejected.length, 1);
    assert.ok(rejected[0]!.reason instanceof SetupError, String(rejected[0]!.reason));

    const winner = settled.findIndex(({ status }) => status === "fulfilled");
    const { value } = settled[winner] as PromiseFulfilledResult<RunResult>;
    const report = JSON.parse(readFileSync(value.artifacts.report, "utf8"));
    assert.equal(report.sandboxRoot, value.sandboxRoot);
    const journal = JSON.parse(readFileSync(value.artifacts.journal, "utf8"));
    assert.equal(journal.length, value.journal.length);
    assert.equal(value.artifacts.transcripts.length, 1);
    const transcript = readFileSync(value.artifacts.transcripts[0]!, "utf8");
    assert.match(transcript, new RegExp(`"mode":"${modes[winner]}"`));
  });

  test("artifacts go to a requested empty directory", async (t) => {
    const artifactsDir = await mkdtemp(join(tmpdir(), "determinalism-test-"));
    t.after(() => rm(artifactsDir, { recursive: true, force: true }));
    const { artifacts } = await codex.run(options("correct", { artifactsDir }));
    assert.equal(artifacts.dir, artifactsDir);

    // A second run must not overwrite the first one.
    const before = await readFile(artifacts.report, "utf8");
    await assert.rejects(codex.run(options("correct", { artifactsDir })), /is not empty/);
    assert.equal(await readFile(artifacts.report, "utf8"), before);
  });
});
