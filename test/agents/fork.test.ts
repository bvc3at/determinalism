// How both real CLIs fork a conversation. Needs codex, claude and tmux.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { describe, test } from "node:test";
import { claude, codex, conversation, type JournalRecord, reply, shell, turn } from "determinalism";
import { openTerminal, type Terminal } from "determinalism/terminal";
import { TmuxOwner } from "../support/tmux-owner.ts";
import { hasReply } from "../support/transcripts.ts";

const agents = {
  codex: {
    agent: codex,
    ready: "determinalism default",
    resume: (id: string) => ["resume", id],
    fork: (id: string) => ["fork", id],
  },
  claude: {
    agent: claude,
    ready: "? for shortcuts",
    resume: (id: string) => ["--resume", id],
    fork: (id: string) => ["--resume", id, "--fork-session"],
  },
};
const say = (text: string) => turn(reply(text));
/** Always the same command. The number of lines tells how often it ran in the shared workspace. */
const count = (text: string) => turn(shell("echo run >> runs.txt; grep -c run runs.txt"), reply(text));

const stepsOf = (journal: readonly JournalRecord[]) =>
  journal.filter(({ outcome }) => outcome.kind === "step");

/** What the agent repeats of the model in a request: the texts and the IDs of the calls. Reads both protocols. */
function historyOf({ body }: JournalRecord): string[] {
  type Block = { type?: string; text?: string; id?: string };
  type Item = { type?: string; role?: string; call_id?: string; content?: string | Block[] };
  const { input, messages } = body as { input?: Item[]; messages?: Item[] };
  return (input ?? messages ?? []).flatMap((item) => {
    if (item.type === "function_call") return [item.call_id!];
    if (item.role !== "assistant") return [];
    if (typeof item.content === "string") return [item.content];
    return item.content!.flatMap(({ type, text, id }) => (type === "tool_use" ? id! : (text ?? [])));
  });
}

// Each test has two agents at the same time. With more tests at once, a system can run out of processes.
describe("real agents that fork", { concurrency: 2, timeout: 120_000 }, () => {
  for (const [name, { agent, ready, resume, fork }] of Object.entries(agents)) {
    const call = name === "codex" ? "call_det_" : "toolu_det_";

    test(`${name}: an owner forks a restarted conversation, and continues the right one`, async (t) => {
      const session = await agent.open({
        model: conversation(
          say("ROOT"),
          say("OTHER"),
          say("CHILD"),
          say("PARENT"),
          say("OK"),
          say("OK"),
        ),
        prompt: "Continue",
      });
      const owner = new TmuxOwner(session);
      t.after(async () => {
        await owner.stop();
        await session.close();
        await rm(session.artifacts.dir, { recursive: true, force: true });
      });
      /** Sends the same message in a process of its own. Returns the conversation and its earlier replies. */
      const ask = async (args: string[] = []) => {
        await owner.start(ready, args);
        try {
          await owner.ask("Continue");
        } finally {
          await owner.stop();
        }
        const last = stepsOf(session.journal()).at(-1)!;
        return { id: last.conversationId!, history: historyOf(last) };
      };
      const expect = (includes: string[], excludes: string[]) =>
        session.expectPrompt("Continue", { history: { includes, excludes } });

      const { id: root } = await ask();
      expect([], ["ROOT"]);
      const { id: other } = await ask();
      // The other conversation is the newer one in the same directory.
      expect(["ROOT"], ["OTHER"]);
      await assert.rejects(ask(fork(other)), /do not include "ROOT"/);
      const child = await ask(fork(root));
      assert.deepEqual(child.history, ["ROOT"]);
      assert.equal(new Set([root, other, child.id]).size, 3);
      expect(["ROOT"], ["CHILD"]);
      await assert.rejects(ask(resume(child.id)), /include "CHILD", which must not be there/);
      assert.deepEqual(await ask(resume(root)), { id: root, history: ["ROOT"] });
      // The parent was active last, and the next message and reply are the same for both.
      expect(["CHILD"], ["PARENT"]);
      await assert.rejects(ask(resume(root)), /do not include "CHILD"/);
      await assert.rejects(ask(), /do not include "CHILD"/);
      assert.deepEqual(await ask(resume(child.id)), { id: child.id, history: ["ROOT", "CHILD"] });
      expect(["PARENT"], ["CHILD"]);
      await assert.rejects(ask(resume(child.id)), /do not include "PARENT"/);
      assert.deepEqual(await ask(resume(root)), { id: root, history: ["ROOT", "PARENT"] });

      const { issues } = await session.close();
      assert.deepEqual(
        issues.filter(({ request }) => request === undefined),
        [],
      );
    });

    // The low terminal has room for one turn only, so its screen looks the same after each of them.
    for (const rows of [40, 14]) {
      test(`${name}: both conversations go on and restart, ${rows} rows`, async (t) => {
        const parent = await openTerminal(agent, {
          model: conversation(count("SAME"), count("PARENT"), count("SAME")),
          rows,
          timeoutMs: 100_000,
        });
        t.after(async () => {
          await parent.close();
          await rm(parent.artifacts.dir, { recursive: true, force: true });
        });
        const file = join(parent.workspace, "runs.txt");
        let runs = 0;
        const play = async (terminal: Terminal, text: string) => {
          await terminal.send("Count the runs");
          await terminal.expect(text);
          runs += 1;
          assert.equal(readFileSync(file, "utf8").split("\n").length - 1, runs);
        };
        await play(parent, "SAME");
        // The parent runs, and its transcript can still be behind its screen.
        const child = await parent.fork({ model: conversation(count("CHILD"), count("SAME")) });
        await play(child, "CHILD");
        await play(parent, "PARENT");
        const { tui } = child;
        await child.stop();
        // The parent still runs, and its transcript can be behind its screen.
        await child.history.snapshot({
          until: (paths) => hasReply(paths, "CHILD") && hasReply(paths, "PARENT"),
        });
        await child.resume();
        assert.notEqual(child.tui, tui);
        await play(child, "SAME");
        const forked = await child.finish();
        // The child was active last.
        await parent.stop();
        await parent.resume();
        await play(parent, "SAME");
        const result = await parent.finish();

        const own = ({ journal }: { journal: JournalRecord[] }) => stepsOf(journal);
        const idOf = (journal: { journal: JournalRecord[] }) => {
          const [id, ...others] = new Set(own(journal).map(({ conversationId }) => conversationId));
          assert.deepEqual(others, []);
          return id!;
        };
        const ids = [idOf(result), idOf(forked)];
        assert.notEqual(ids[0], ids[1]);
        // Every request of a branch has exactly the earlier calls and replies of this branch.
        const base = [`${call}1`, "SAME"];
        const first = [...base, `${call}fork1_1`, "CHILD", `${call}fork1_2_1`];
        assert.deepEqual(own(forked).map(historyOf), [
          first.slice(0, 2),
          first.slice(0, 3),
          first.slice(0, 4),
          first,
        ]);
        const second = [...base, `${call}2_1`, "PARENT", `${call}3_1`];
        assert.deepEqual(
          own(result).map(historyOf),
          [0, 1, 2, 3, 4, 5].map((length) => second.slice(0, length)),
        );
        for (const id of ids) {
          assert.ok(
            result.artifacts.transcripts.some((path) => basename(path).includes(id)),
            id,
          );
        }
        assert.equal(result.artifacts.transcripts.length, 2);
        assert.deepEqual(
          [...result.processes, ...forked.processes].map(({ exitCode }) => exitCode),
          [0, 0, 0, 0],
        );
        assert.equal(existsSync(result.sandboxRoot), false);
      });
    }

    test(`${name}: a fork of a restarted parent uses tools that the parent does not have`, async (t) => {
      const parent = await openTerminal(agent, { model: conversation(say("ROOT"), say("DONE")) });
      t.after(async () => {
        await parent.close();
        await rm(parent.artifacts.dir, { recursive: true, force: true });
      });
      await parent.send("Continue");
      await parent.expect("ROOT");
      await parent.stop();
      await parent.resume();
      // The new process of the parent has not sent a request yet.
      const child = await parent.fork({
        model: turn(shell("echo child > note.txt; cat note.txt", { expect: "child" }), reply("DONE")),
      });
      await child.send("Continue", { history: { includes: ["ROOT"] } });
      await child.expect("DONE");
      await child.finish();
      assert.equal(readFileSync(join(parent.workspace, "note.txt"), "utf8"), "child\n");
      await parent.send("Continue");
      await parent.expect("DONE");
      await parent.finish();
    });

    test(`${name}: a fork and its parent ask for their own permissions`, async (t) => {
      const touch = (file: string) =>
        turn(shell(`touch ${file} && printf ASKED`, { expect: "ASKED" }), reply("DONE"));
      const parent = await openTerminal(agent, {
        model: conversation(say("ROOT"), touch("parent.txt")),
        permissions: "ask",
      });
      t.after(async () => {
        await parent.close();
        await rm(parent.artifacts.dir, { recursive: true, force: true });
      });
      await parent.send("Continue");
      await parent.expect("ROOT");
      const child = await parent.fork({ model: touch("child.txt") });
      for (const [terminal, file] of [
        [child, "child.txt"],
        [parent, "parent.txt"],
      ] as const) {
        await terminal.send("Create the file");
        await terminal.expect(`touch ${file}`);
        assert.equal(existsSync(join(parent.workspace, file)), false);
        await terminal.approve();
        await terminal.expect("DONE");
        assert.ok(existsSync(join(parent.workspace, file)));
      }
      await child.finish();
      await parent.finish();
    });
  }
});
