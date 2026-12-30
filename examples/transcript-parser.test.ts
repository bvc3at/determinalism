// Tests a transcript parser with a transcript that the real Claude Code wrote.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import { claude, reply, scenario, shell } from "determinalism";

/** The code under test. Yours is probably imported from your own project. */
function listCommands(transcript: string): string[] {
  const entries = transcript
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  return entries
    .flatMap(({ message }) => (Array.isArray(message?.content) ? message.content : []))
    .filter((block) => block.type === "tool_use" && block.name === "Bash")
    .map((block) => block.input.command);
}

test("the parser lists the commands of a session in order", async (t) => {
  const model = scenario([
    shell("echo one > log.txt"),
    shell("cat log.txt", { expect: "one" }),
    reply("DONE"),
  ]);

  const { artifacts } = await claude.run({ model, prompt: "Write and read a log" });
  t.after(() => rm(artifacts.dir, { recursive: true, force: true }));

  const [transcript] = artifacts.transcripts;
  assert.ok(transcript);
  assert.deepEqual(listCommands(readFileSync(transcript, "utf8")), [
    "echo one > log.txt",
    "cat log.txt",
  ]);
});
