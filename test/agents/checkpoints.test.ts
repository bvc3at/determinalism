// What both real CLIs have on the disk while the model holds a response.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { describe, type TestContext, test } from "node:test";
import {
  type Checkpoint,
  checkpoint,
  claude,
  codex,
  conversation,
  RunError,
  reply,
  SnapshotError,
  shell,
  turn,
} from "determinalism";
import { openTerminal, ScreenError, TerminalError, type TerminalOptions } from "determinalism/terminal";
import { hasPrompt, hasReply, hasToolResult } from "../support/transcripts.ts";

const agents = { codex, claude };

const saveNote = turn(
  shell("printf one | tee note.txt", { id: "save", expect: "one" }),
  checkpoint("written"),
  reply("SAVED"),
);

function removeLater(t: TestContext, { artifacts }: { artifacts: { dir: string } }): void {
  t.after(() => rm(artifacts.dir, { recursive: true, force: true }));
}

async function open(t: TestContext, name: keyof typeof agents, options: TerminalOptions) {
  const terminal = await openTerminal(agents[name], options);
  t.after(async () => {
    await terminal.close();
    await rm(terminal.artifacts.dir, { recursive: true, force: true });
  });
  return terminal;
}

describe("real agents at checkpoints", { concurrency: 4, timeout: 90_000 }, () => {
  for (const name of ["codex", "claude"] as const) {
    const agent = agents[name];

    test(`${name}: a result is on the disk before the model replies, also without a terminal`, async (t) => {
      const seen: string[][] = [];
      const result = await agent.run({
        model: saveNote,
        prompt: "Save a note",
        checkpoints: {
          async written({ name, turn, history }) {
            assert.deepEqual([name, turn], ["written", 1]);
            const paths = await history.snapshot({ until: (paths) => hasToolResult(paths, "save") });
            assert.ok(!hasReply(paths, "SAVED"));
            seen.push(paths);
          },
        },
      });
      removeLater(t, result);
      assert.equal(result.finalMessage, "SAVED");
      assert.equal(seen.length, 1);
      // The copies stay, and the final transcript continues them byte by byte.
      const [copy] = seen[0]!;
      const [transcript] = result.artifacts.transcripts;
      assert.ok(hasReply([transcript!], "SAVED"));
      assert.equal(
        copy!.slice(join(result.artifacts.dir, "snapshots", "1").length),
        transcript!.slice(join(result.artifacts.dir, "transcripts").length),
      );
      const bytes = readFileSync(copy!);
      assert.deepEqual(readFileSync(transcript!).subarray(0, bytes.length), bytes);
    });

    test(`${name}: every turn stops at its checkpoint, before a call and before a reply`, async (t) => {
      // Every turn has its own texts, so a record of one turn cannot stand for one of another turn.
      const promptOf = (number: number) => `Count the runs, part ${number}`;
      const replyOf = (number: number) => `COUNTED ${number}`;
      const countRuns = (number: number) =>
        turn(
          checkpoint("asked"),
          shell("echo run >> runs.txt; grep -c run runs.txt"),
          checkpoint("ran"),
          reply(replyOf(number)),
        );
      const events: string[] = [];
      const terminal = await open(t, name, {
        model: conversation(countRuns(1), countRuns(2)),
        checkpoints: {
          async asked({ turn, history }) {
            const runs = join(terminal.workspace, "runs.txt");
            const count = existsSync(runs) ? readFileSync(runs, "utf8").split("\n").length - 1 : 0;
            assert.equal(count, turn - 1);
            // Claude Code can write the reply of the turn before a moment after its next request.
            const paths = await history.snapshot({
              until: (paths) =>
                hasPrompt(paths, promptOf(turn)) && (turn === 1 || hasReply(paths, replyOf(turn - 1))),
            });
            const replies = [1, 2].filter((number) => hasReply(paths, replyOf(number)));
            events.push(`asked ${turn}, replies on the disk: ${replies}`);
          },
          async ran({ turn, history }) {
            // The ID comes from the request that waits, and not from the transcript.
            const { toolResults, status } = terminal
              .journal()
              .findLast((record) => record.toolResults.length > 0)!;
            assert.equal(status, 0);
            const { callId } = toolResults[0]!;
            await history.snapshot({ until: (paths) => hasToolResult(paths, callId) });
            const screen = await terminal.screen();
            const replies = [1, 2].filter((number) => screen.includes(replyOf(number)));
            assert.deepEqual(replies, turn === 1 ? [] : [1], screen);
            events.push(`ran ${turn}, ${toolResults[0]!.output.trim().split("\n").at(-1)}`);
          },
        },
      });
      for (const number of [1, 2]) {
        await terminal.send(promptOf(number));
        await terminal.expect(replyOf(number));
      }
      // The reply of the last turn arrives on the disk without a response of the model.
      const paths = await terminal.history.snapshot({ until: (paths) => hasReply(paths, replyOf(2)) });
      assert.equal(paths.length, 1);
      await terminal.finish();
      assert.deepEqual(events, [
        "asked 1, replies on the disk: ",
        "ran 1, 1",
        "asked 2, replies on the disk: 1",
        "ran 2, 2",
      ]);
    });

    test(`${name}: a failed check keeps its error and the reply back`, async (t) => {
      const failure = new assert.AssertionError({ message: "The parser is wrong." });
      const checkpoints = {
        written: () => {
          throw failure;
        },
      };
      const run = await agent
        .run({ model: saveNote, prompt: "Save a note", checkpoints })
        .catch((error: unknown) => error);
      assert.ok(run instanceof RunError, String(run));
      removeLater(t, run.result);
      assert.equal(run.cause, failure);
      assert.deepEqual(
        run.result.issues.map(({ code }) => code),
        ["checkpoint", "exit", "missing-step"],
      );
      assert.ok(hasToolResult(run.result.artifacts.transcripts, "save"));
      assert.ok(!hasReply(run.result.artifacts.transcripts, "SAVED"));

      const terminal = await open(t, name, { model: saveNote, checkpoints });
      // The checkpoint can fail before send() has seen the prompt on the screen.
      const wait = await terminal
        .send("Save a note")
        .then(() => terminal.expect("SAVED"))
        .catch((error: unknown) => error);
      assert.ok(wait instanceof ScreenError, String(wait));
      assert.equal(wait.cause, failure);
      const end = await terminal.finish().catch((error: unknown) => error);
      assert.ok(end instanceof TerminalError, String(end));
      assert.equal(end.cause, failure);
      assert.deepEqual(
        end.result.issues.map(({ code }) => code),
        ["checkpoint", "missing-step"],
      );
    });

    test(`${name}: a record that never arrives fails the check with the last copies`, async (t) => {
      const error = await agent
        .run({
          model: saveNote,
          prompt: "Save a note",
          checkpoints: {
            async written({ history }) {
              // The agent can create its transcript after the request, so the short limit starts later.
              await history.snapshot({ until: (paths) => hasToolResult(paths, "save") });
              await history.snapshot({
                until: (paths) => hasToolResult(paths, "other"),
                timeoutMs: 700,
              });
            },
          },
        })
        .catch((reason: unknown) => reason);
      assert.ok(error instanceof RunError, String(error));
      removeLater(t, error.result);
      assert.ok(error.cause instanceof SnapshotError, String(error.cause));
      assert.match(error.cause.message, /^The history did not meet the condition within 700 ms\./);
      assert.equal(error.cause.paths.length, 1);
      assert.ok(existsSync(error.cause.paths[0]!));
    });
  }

  test("checkpoints of concurrent sessions see only their own history", async (t) => {
    const runs = [codex, claude, codex, claude].map(async (agent, index) => {
      let paths: string[] = [];
      const own = `printf OWN-${index}`;
      const { artifacts } = await agent.run({
        model: turn(shell(own, { id: "same" }), checkpoint("ran"), reply("DONE")),
        prompt: `Run ${index}`,
        checkpoints: {
          ran: async ({ history }: Checkpoint) => {
            paths = await history.snapshot({ until: (paths) => hasToolResult(paths, "same") });
          },
        },
      });
      return { artifacts, paths };
    });
    // Register the cleanup of every run before a failed one ends the test.
    const settled = await Promise.allSettled(runs);
    for (const outcome of settled) {
      if (outcome.status === "fulfilled") removeLater(t, outcome.value);
      else if (outcome.reason instanceof RunError) removeLater(t, outcome.reason.result);
    }
    const seen = settled.map((outcome) => {
      if (outcome.status === "rejected") throw outcome.reason;
      const text = outcome.value.paths.map((path) => readFileSync(path, "utf8")).join("");
      return [0, 1, 2, 3].filter((other) => text.includes(`OWN-${other}`));
    });
    assert.deepEqual(seen, [[0], [1], [2], [3]]);
  });
});
