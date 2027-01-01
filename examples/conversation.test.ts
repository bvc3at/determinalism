// Tests a transcript parser with several turns of one Claude Code session. Needs @microsoft/tui-test.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import { claude, conversation, reply, shell, turn } from "determinalism";
import { openTerminal } from "determinalism/terminal";

/** The code under test. It groups the commands by the message that led to them. */
function listTurns(transcript: string): { prompt: string; commands: string[] }[] {
  const turns: { prompt: string; commands: string[] }[] = [];
  for (const line of transcript.trim().split("\n")) {
    const { type, message } = JSON.parse(line);
    if (type === "user" && typeof message.content === "string") {
      turns.push({ prompt: message.content, commands: [] });
    }
    if (type !== "assistant") continue;
    for (const block of message.content) {
      if (block.type === "tool_use") turns.at(-1)?.commands.push(block.input.command);
    }
  }
  return turns;
}

const saveNote = turn(shell("echo one > note.txt"), reply("SAVED"));
const readNote = turn(shell("cat note.txt", { expect: "one" }), reply("It says one."));

test("the parser keeps equal turns apart", async (t) => {
  const terminal = await openTerminal(claude, { model: conversation(saveNote, readNote, readNote) });
  t.after(async () => {
    await terminal.close();
    await rm(terminal.artifacts.dir, { recursive: true, force: true });
  });

  await terminal.send("Save a note");
  await terminal.expect("SAVED");
  await terminal.send("Read it");
  await terminal.expect("It says one.");
  // The same message, command and reply again. expect() accepts only the new reply.
  await terminal.send("Read it");
  await terminal.expect("It says one.");
  const { artifacts } = await terminal.finish();

  const [transcript] = artifacts.transcripts;
  assert.ok(transcript);
  assert.deepEqual(listTurns(readFileSync(transcript, "utf8")), [
    { prompt: "Save a note", commands: ["echo one > note.txt"] },
    { prompt: "Read it", commands: ["cat note.txt"] },
    { prompt: "Read it", commands: ["cat note.txt"] },
  ]);
});
