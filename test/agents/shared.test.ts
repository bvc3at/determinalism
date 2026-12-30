// Behavior that both real CLIs must share.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { describe, type TestContext, test } from "node:test";
import { claude, codex, RunError, type RunResult, reply, scenario, shell } from "determinalism";

const agents = { codex, claude };

function cleanUp(t: TestContext, result: RunResult): RunResult {
  t.after(() => rm(result.artifacts.dir, { recursive: true, force: true }));
  return result;
}

async function failure(t: TestContext, run: Promise<RunResult>): Promise<RunError> {
  const error = await run.then(
    () => assert.fail("The run must fail."),
    (reason: unknown) => reason,
  );
  assert.ok(error instanceof RunError, String(error));
  cleanUp(t, error.result);
  return error;
}

describe("real agents", { concurrency: 2 }, () => {
  test("one scenario drives parallel runs of both agents without shared state", async (t) => {
    const model = scenario([
      shell("cat input.txt | tee output.txt", { expect: "PROOF-" }),
      reply("DONE"),
    ]);
    const runs = [codex, claude, codex, claude].map((agent, index) =>
      agent.run({ model, prompt: `Run ${index}`, files: { "input.txt": `PROOF-${index}` } }),
    );
    // Register the cleanup of every run before a failed one ends the test.
    const settled = await Promise.allSettled(runs);
    for (const outcome of settled) {
      if (outcome.status === "fulfilled") cleanUp(t, outcome.value);
      else if (outcome.reason instanceof RunError) cleanUp(t, outcome.reason.result);
    }
    const results = settled.map((outcome) => {
      if (outcome.status === "rejected") throw outcome.reason;
      return outcome.value;
    });

    assert.equal(new Set(results.map(({ sandboxRoot }) => sandboxRoot)).size, runs.length);
    results.forEach(({ artifacts, journal }, index) => {
      assert.equal(journal.length, 2);
      assert.ok(journal[1]?.toolResults[0]?.output.includes(`PROOF-${index}`));
      assert.equal(readFileSync(join(artifacts.workspace, "output.txt"), "utf8"), `PROOF-${index}`);
      assert.equal(artifacts.transcripts.length, 1);
      const transcript = readFileSync(artifacts.transcripts[0]!, "utf8");
      const seen = runs
        .map((_, other) => other)
        .filter((other) => transcript.includes(`PROOF-${other}`));
      assert.deepEqual(seen, [index]);
    });
  });

  for (const [name, agent] of Object.entries(agents)) {
    test(`${name} gets no reply after an unexpected result`, async (t) => {
      const model = scenario([shell("printf ACTUAL", { expect: "EXPECTED" }), reply("DONE")]);
      const { result } = await failure(t, agent.run({ model, prompt: "Go" }));
      assert.deepEqual(
        result.issues.map(({ code }) => code),
        ["unexpected-result", "exit", "missing-step"],
      );
      assert.match(result.issues[0]!.message, /ACTUAL/);
      assert.doesNotMatch(readFileSync(result.artifacts.transcripts[0]!, "utf8"), /"DONE"/);
    });

    test(`${name} reports a failed command as an error`, async (t) => {
      const model = scenario([
        shell("printf BROKEN; exit 7", { expect: "BROKEN", expectError: true }),
        reply("DONE"),
      ]);
      const { journal } = cleanUp(t, await agent.run({ model, prompt: "Go" }));
      assert.equal(journal[1]?.toolResults[0]?.isError, true);
    });

    // Without its own limit, a broken timeout would block the whole suite.
    test(`${name} is stopped on timeout together with its command`, { timeout: 60_000 }, async (t) => {
      // An unusual duration identifies the command in the process list.
      const duration = `${60_000 + process.pid}.${name === "codex" ? 1 : 2}`;
      const command = `echo started > started.txt; sleep ${duration}`;
      const model = scenario([shell(command), reply("DONE")]);
      const timeOut = async (timeoutMs: number) => {
        const { result } = await failure(t, agent.run({ model, prompt: "Go", timeoutMs }));
        return { result, started: existsSync(join(result.artifacts.workspace, "started.txt")) };
      };
      // On a busy machine, an agent can need longer than the short limit to start its command.
      let { result, started } = await timeOut(4_000);
      if (!started) ({ result, started } = await timeOut(25_000));
      assert.deepEqual(
        result.issues.map(({ code }) => code),
        ["timeout", "missing-step"],
      );
      assert.deepEqual(
        result.journal.map(({ outcome }) => outcome.kind),
        ["step"],
      );
      // Otherwise the command may never have run, and its absence below would prove nothing.
      assert.ok(started);
      const processes = execFileSync("ps", ["-axo", "command="], { encoding: "utf8" });
      assert.ok(!processes.includes(`sleep ${duration}`));
      assert.equal(existsSync(result.sandboxRoot), false);
      assert.equal(result.artifacts.transcripts.length, 1);
    });
  }
});
