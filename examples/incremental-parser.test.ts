// Tests a parser that follows a transcript while Claude Code writes it. Needs @microsoft/tui-test.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { checkpoint, claude, conversation, reply, shell, turn } from "determinalism";
import { openTerminal } from "determinalism/terminal";

/** The code under test. Each call returns only the commands that the transcripts got since the last one. */
class CommandReader {
  readonly #offsets = new Map<string, number>();

  newCommands(paths: readonly string[]): string[] {
    return paths.flatMap((path) => {
      // The name of the file is the ID of the session, so it is the same for every copy.
      const id = basename(path);
      const start = this.#offsets.get(id) ?? 0;
      // Bytes and not text, because the last line can end in the middle of a character.
      const unread = readFileSync(path).subarray(start);
      const complete = unread.subarray(0, unread.lastIndexOf("\n") + 1);
      this.#offsets.set(id, start + complete.length);
      return linesOf(complete)
        .flatMap(({ message }) => (Array.isArray(message?.content) ? message.content : []))
        .filter((block) => block.type === "tool_use")
        .map((block) => block.input.command);
    });
  }
}

function linesOf(bytes: Buffer) {
  const lines = bytes.toString("utf8").split("\n");
  return lines.filter((line) => line !== "").map((line) => JSON.parse(line));
}

/** Independent of the parser: a complete record on the disk has the result of this call. */
function hasResult(paths: readonly string[], callId: string): boolean {
  return paths.some((path) => {
    const bytes = readFileSync(path);
    return linesOf(bytes.subarray(0, bytes.lastIndexOf("\n") + 1))
      .flatMap(({ message }) => (Array.isArray(message?.content) ? message.content : []))
      .some((block) => block.type === "tool_result" && block.tool_use_id === callId);
  });
}

const SAVE = "printf 'Crème brûlée' > note.txt";
const READ = "cat note.txt";
const saveNote = turn(shell(SAVE), checkpoint("saved"), reply("SAVED"));
const readNote = turn(shell(READ, { expect: "Crème brûlée" }), reply("It is a dessert."));

test("the parser returns every command once, also after a restart of the agent", async (t) => {
  const reader = new CommandReader();
  /** The call whose result the model got last. */
  const lastCall = () =>
    terminal
      .journal()
      .flatMap(({ toolResults }) => toolResults.map(({ callId }) => callId))
      .at(-1)!;
  const terminal = await openTerminal(claude, {
    model: conversation(saveNote, readNote, readNote),
    checkpoints: {
      // The model has the result of the command now, and holds its reply until this function returns.
      async saved({ history }) {
        const paths = await history.snapshot({ until: (paths) => hasResult(paths, lastCall()) });
        assert.deepEqual(reader.newCommands(paths), [SAVE]);
        assert.deepEqual(reader.newCommands(paths), []);
      },
    },
  });
  t.after(async () => {
    await terminal.close();
    await rm(terminal.artifacts.dir, { recursive: true, force: true });
  });

  await terminal.send("Save a note");
  await terminal.expect("SAVED");
  for (const time of ["first", "second"]) {
    if (time === "second") {
      // A new process continues the same conversation in the same transcript.
      await terminal.stop();
      assert.deepEqual(reader.newCommands(await terminal.history.snapshot()), []);
      await terminal.resume();
    }
    await terminal.send("Read it");
    await terminal.expect("It is a dessert.");
    // The screen can be ahead of the disk, so this waits for the record too.
    const paths = await terminal.history.snapshot({ until: (paths) => hasResult(paths, lastCall()) });
    assert.deepEqual(reader.newCommands(paths), [READ]);
  }
  const { artifacts, processes } = await terminal.finish();
  assert.equal(processes.length, 2);
  assert.deepEqual(reader.newCommands(artifacts.transcripts), []);

  // The agent decides when it writes. These cuts show the parser every kind of incomplete line.
  const [transcript] = artifacts.transcripts;
  assert.ok(transcript);
  const bytes = readFileSync(transcript);
  // Claude Code also names the command in an earlier record, which the parser does not read.
  const command = bytes.indexOf(`"${SAVE}"`, bytes.indexOf('"type":"tool_use"'));
  assert.ok(command > 0);
  /** Where the first read ends, and the commands that it finds. */
  const cuts: [string, number, string[]][] = [
    ["in the middle of a record", command + 5, []],
    ["in the middle of a character", bytes.indexOf("è", command) + 1, []],
    ["before the end of a line", bytes.indexOf("\n", command), []],
    ["after the end of a line", bytes.indexOf("\n", command) + 1, [SAVE]],
  ];
  const live = join(artifacts.dir, "cut", basename(transcript));
  mkdirSync(dirname(live));
  for (const [place, cut, first] of cuts) {
    assert.ok(cut > command, place);
    const reader = new CommandReader();
    writeFileSync(live, bytes.subarray(0, cut));
    assert.deepEqual(reader.newCommands([live]), first, place);
    writeFileSync(live, bytes);
    assert.deepEqual(reader.newCommands([live]), [SAVE, READ, READ].slice(first.length), place);
    assert.deepEqual(reader.newCommands([live]), [], place);
  }
});
