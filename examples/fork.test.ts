// Tests a function that reads one of two conversations after a fork. Needs @microsoft/tui-test.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename } from "node:path";
import { test } from "node:test";
import { claude, conversation, reply, turn } from "determinalism";
import { openTerminal, type Terminal } from "determinalism/terminal";

/** The code under test: the replies of one Claude Code session, in order. */
function repliesOf(sessionId: string, paths: readonly string[]): string[] {
  const path = paths.find((candidate) => basename(candidate) === `${sessionId}.jsonl`);
  if (path === undefined) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line))
    .filter(({ type }) => type === "assistant")
    .flatMap(({ message }) => message.content)
    .flatMap((block) => (block.type === "text" ? [block.text] : []));
}

/** The ID that the agent gave to its conversation, from its last request for a step. */
function idOf(terminal: Terminal): string {
  const last = terminal.journal().findLast(({ outcome }) => outcome.kind === "step");
  assert.ok(last?.conversationId);
  return last.conversationId;
}

const say = (text: string) => turn(reply(text));

test("each conversation has the common start and its own turns", async (t) => {
  const parent = await openTerminal(claude, { model: conversation(say("PLAN"), say("PLAN A")) });
  t.after(async () => {
    await parent.close();
    await rm(parent.artifacts.dir, { recursive: true, force: true });
  });
  await parent.send("Make a plan");
  await parent.expect("PLAN");

  // The model of the fork has only the turns after this point.
  const fork = await parent.fork({ model: conversation(say("PLAN B"), say("DONE")) });
  await fork.send("Go on");
  await fork.expect("PLAN B");
  // The same message, but the parent does not know the turn of the fork.
  await parent.send("Go on");
  await parent.expect("PLAN A");

  // The parent was active last, and the fork still continues its own conversation.
  await fork.stop();
  await fork.resume();
  await fork.send("Finish");
  await fork.expect("DONE");

  const [parentId, forkId] = [idOf(parent), idOf(fork)];
  await fork.finish();
  const { artifacts } = await parent.finish();
  assert.notEqual(parentId, forkId);
  assert.deepEqual(repliesOf(parentId, artifacts.transcripts), ["PLAN", "PLAN A"]);
  assert.deepEqual(repliesOf(forkId, artifacts.transcripts), ["PLAN", "PLAN B", "DONE"]);
});
