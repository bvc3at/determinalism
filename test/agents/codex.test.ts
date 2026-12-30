import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import { codex, RunError, reply, scenario, shell, tool } from "determinalism";

const PROOF = "FRIRING-CODEX-PROOF";

test("real codex exec runs the scripted command and persists its rollout", async (t) => {
  const model = scenario([
    shell(`printf ${PROOF}`, { id: "call_f9", expect: PROOF }),
    reply("STUB-DONE"),
  ]);

  const result = await codex.run({ model, prompt: "Check status" });
  t.after(() => rm(result.artifacts.dir, { recursive: true, force: true }));

  assert.equal(result.exitCode, 0);
  assert.equal(result.timedOut, false);
  assert.equal(result.finalMessage, "STUB-DONE");
  assert.match(result.version, /\d+\.\d+\.\d+/);
  assert.deepEqual(result.issues, []);

  // The model released the reply only after the current call returned its output.
  assert.deepEqual(
    result.journal.map((entry) => entry.outcome),
    [
      { kind: "step", step: 1, action: "shell" },
      { kind: "step", step: 2, action: "reply" },
    ],
  );
  assert.deepEqual(result.journal[0]?.toolResults, []);
  const [toolResult, ...others] = result.journal[1]?.toolResults ?? [];
  assert.deepEqual(others, []);
  assert.equal(toolResult?.callId, "call_f9");
  assert.equal(toolResult?.isError, false);
  assert.ok(toolResult?.output.endsWith(PROOF));

  // The sandbox is gone. Every check below reads the saved copy.
  assert.equal(existsSync(result.sandboxRoot), false);
  assert.equal(result.artifacts.transcripts.length, 1);
  const rollout = readFileSync(result.artifacts.transcripts[0]!, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(rollout[0].type, "session_meta");
  assert.ok(result.version.includes(rollout[0].payload.cli_version));

  const command = rollout.find((line) => line.payload?.item?.type === "CommandExecution")?.payload.item;
  assert.equal(command?.id, "call_f9");
  assert.equal(command?.exit_code, 0);
  assert.equal(command?.aggregated_output, PROOF);

  const output = rollout.find((line) => line.payload?.type === "function_call_output")?.payload;
  assert.equal(output?.call_id, "call_f9");
  const finished = rollout.find((line) => line.payload?.type === "task_complete")?.payload;
  assert.equal(finished?.last_agent_message, "STUB-DONE");
});

test("real codex exec gets no reply while its command is still running", async (t) => {
  const input = { cmd: "printf PARTIAL; sleep 60", yield_time_ms: 250 };
  const model = scenario([tool("exec_command", input, { expect: "PARTIAL" }), reply("DONE")]);

  const error = await codex.run({ model, prompt: "Go" }).catch((reason: unknown) => reason);
  assert.ok(error instanceof RunError, String(error));
  const { artifacts, issues } = error.result;
  t.after(() => rm(artifacts.dir, { recursive: true, force: true }));

  assert.deepEqual(
    issues.map(({ code }) => code),
    ["unexpected-result", "exit", "missing-step"],
  );
  assert.match(issues[0]!.message, /is still running, .*PARTIAL/);
});
