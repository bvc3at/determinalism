import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { claude, reply, scenario, write } from "determinalism";

const CONTENT = "# Moon\n\nRe-enable the moon at 21:00.\n";

test("real Claude Code writes moon.md and persists its transcript", async (t) => {
  const model = scenario([
    write("moon.md", CONTENT, { id: "toolu_moon", expect: "moon.md" }),
    reply("MOON-RE-ENABLED"),
  ]);

  const result = await claude.run({
    model,
    prompt: "Write the moon re-enable note to moon.md using the Write tool.",
  });
  t.after(() => rm(result.artifacts.dir, { recursive: true, force: true }));

  assert.equal(result.exitCode, 0);
  assert.equal(result.timedOut, false);
  assert.equal(result.finalMessage, "MOON-RE-ENABLED");
  assert.match(result.version, /\d+\.\d+\.\d+/);
  assert.deepEqual(result.issues, []);

  // The model released the reply only after the current call returned its result.
  assert.deepEqual(
    result.journal.map((entry) => entry.outcome),
    [
      { kind: "step", step: 1, action: "write" },
      { kind: "step", step: 2, action: "reply" },
    ],
  );
  assert.deepEqual(result.journal[0]?.toolResults, []);
  const [toolResult, ...others] = result.journal[1]?.toolResults ?? [];
  assert.deepEqual(others, []);
  assert.equal(toolResult?.callId, "toolu_moon");
  assert.equal(toolResult?.isError, false);

  // The sandbox is gone. Every check below reads the saved copy.
  assert.equal(existsSync(result.sandboxRoot), false);
  assert.equal(readFileSync(join(result.artifacts.workspace, "moon.md"), "utf8"), CONTENT);

  assert.equal(result.artifacts.transcripts.length, 1);
  const transcript = readFileSync(result.artifacts.transcripts[0]!, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const blocks = transcript.flatMap((line) =>
    Array.isArray(line.message?.content) ? line.message.content : [],
  );
  const call = blocks.find((block) => block.type === "tool_use");
  assert.equal(call?.id, "toolu_moon");
  assert.equal(call?.name, "Write");
  assert.equal(blocks.find((block) => block.type === "tool_result")?.tool_use_id, "toolu_moon");
  assert.equal(blocks.findLast((block) => block.type === "text")?.text, "MOON-RE-ENABLED");
});

test("the scripted tools stay allowed when the caller excludes the user settings", async (t) => {
  const result = await claude.run({
    model: scenario([write("moon.md", CONTENT), reply("DONE")]),
    prompt: "Write the note",
    args: ["--setting-sources", "project"],
  });
  t.after(() => rm(result.artifacts.dir, { recursive: true, force: true }));
  assert.deepEqual(result.issues, []);
  assert.equal(readFileSync(join(result.artifacts.workspace, "moon.md"), "utf8"), CONTENT);
});
