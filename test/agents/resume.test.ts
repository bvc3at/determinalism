// How both real CLIs continue a conversation in a new process. Needs codex, claude and tmux.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, test } from "node:test";
import { claude, codex, conversation, read, reply, shell, turn, write } from "determinalism";
import { openTerminal } from "determinalism/terminal";
import { TmuxOwner } from "../support/tmux-owner.ts";
import { hasReply, hasToolResult } from "../support/transcripts.ts";

/** An instruction from the command line. Every request of a process that got it has this text. */
const INSTRUCTION = "Mention the restart.";
const agents = {
  codex: {
    agent: codex,
    ready: "determinalism default",
    resume: (id: string) => ["resume", id],
    args: ["--config", `developer_instructions=${JSON.stringify(INSTRUCTION)}`],
  },
  claude: {
    agent: claude,
    ready: "? for shortcuts",
    resume: (id: string) => ["--resume", id],
    args: ["--append-system-prompt", INSTRUCTION],
  },
};
/** Always the same data. Only the number of lines in the file tells how often the command ran. */
const count = turn(shell("echo run >> runs.txt; grep -c run runs.txt"), reply("COUNTED"));
const say = (text: string) => turn(reply(text));

const livePids = (): Set<number> =>
  new Set(execFileSync("ps", ["-axo", "pid="], { encoding: "utf8" }).trim().split("\n").map(Number));

/** The arguments of a process, from a file with its ID, its arguments and an empty line. */
const readStart = (file: string, pid: number): string[] | undefined => {
  const blocks = readFileSync(file, "utf8").split("\n\n");
  return blocks
    .map((block) => block.split("\n"))
    .find(([id]) => id === String(pid))
    ?.slice(1);
};

describe("real agents after a restart", { concurrency: 4, timeout: 120_000 }, () => {
  for (const [name, { agent, ready, resume, args }] of Object.entries(agents)) {
    // The low terminal has room for one turn only, so its screen looks the same after each of them.
    for (const rows of [40, 14]) {
      test(`${name}: a new process continues the conversation, ${rows} rows`, async (t) => {
        const directory = await mkdtemp(join(tmpdir(), "determinalism-test-"));
        t.after(() => rm(directory, { recursive: true, force: true }));
        // Writes down the arguments of each process, and becomes the agent.
        const binary = join(directory, name);
        const starts = join(directory, "starts.txt");
        const log = `'${starts.replaceAll("'", "'\\''")}'`;
        const script = `#!/bin/sh\nprintf '%s\\n' "$$" "$@" "" >> ${log}\nexec ${name} "$@"\n`;
        await writeFile(binary, script, { mode: 0o755 });
        const terminal = await openTerminal(agent, {
          model: conversation(count, count, count),
          args,
          rows,
          binary,
        });
        t.after(async () => {
          await terminal.close();
          await rm(terminal.artifacts.dir, { recursive: true, force: true });
        });
        const file = join(terminal.workspace, "runs.txt");
        const runs = () => readFileSync(file, "utf8").split("\n").length - 1;
        /** The processes of the system during each turn and after it. */
        const during: Set<number>[] = [];
        const after: Set<number>[] = [];

        for (const turn of [1, 2, 3]) {
          during.push(livePids());
          await terminal.send(
            "Count the runs",
            turn === 1 ? {} : { history: { includes: ["COUNTED"] } },
          );
          await terminal.expect("COUNTED");
          assert.equal(runs(), turn);
          if (turn === 3) break;

          await terminal.stop();
          after.push(livePids());
          // The agent wrote everything before it ended, so this needs no condition.
          const paths = await terminal.history.snapshot();
          assert.equal(paths.length, 1);
          assert.ok(hasReply(paths, "COUNTED"));
          // Every turn says the same, so only the ID of its call shows that the copy is new.
          const { callId } = terminal.journal().findLast(({ toolResults }) => toolResults.length > 0)!
            .toolResults[0]!;
          assert.ok(callId.endsWith(turn === 1 ? "_1" : `_${turn}_1`), callId);
          assert.ok(hasToolResult(paths, callId));
          await terminal.resume();
        }

        const { artifacts, issues, journal, processes } = await terminal.finish();
        assert.deepEqual(issues, []);
        assert.deepEqual(
          processes.map(({ exitCode }) => exitCode),
          [0, 0, 0],
        );
        after.push(livePids());
        assert.equal(new Set(processes.map(({ pid }) => pid)).size, 3);
        for (const [index, { pid }] of processes.entries()) {
          assert.deepEqual([during[index]!.has(pid), after[index]!.has(pid)], [true, false]);
        }
        for (const { recording } of processes) assert.match(readFileSync(recording, "utf8"), /COUNTED/);
        // One native conversation has all turns, and its ID is the one in the name of the transcript.
        const steps = journal.filter(({ outcome }) => outcome.kind === "step");
        const [id, ...others] = new Set(steps.map(({ conversationId }) => conversationId));
        assert.deepEqual(others, []);
        for (const { body } of steps) assert.ok(JSON.stringify(body).includes(INSTRUCTION));
        assert.equal(artifacts.transcripts.length, 1);
        assert.ok(id && basename(artifacts.transcripts[0]!).includes(id));
        // Every restart named this conversation, and did not ask for the newest one.
        assert.deepEqual(
          processes.map(({ pid }) => readStart(starts, pid)),
          [args, [...resume(id), ...args], [...resume(id), ...args]],
        );
        const transcript = readFileSync(artifacts.transcripts[0]!, "utf8");
        const calls = journal.flatMap(({ toolResults }) => toolResults.map(({ callId }) => callId));
        assert.equal(new Set(calls).size, 3);
        for (const callId of calls) assert.ok(transcript.includes(callId), callId);
      });
    }

    test(`${name}: every kind of call stays the same after a restart`, async (t) => {
      const calls = {
        codex: [shell("printf 'a  b' > note.md && cat note.md", { expect: "a  b" })],
        claude: [
          write("note.md", "a  b\n"),
          read("note.md", { expect: "a  b" }),
          shell('cd . && printf "%s;" "$PWD" \\\n  && cat ./note.md', { expect: "a  b" }),
        ],
      }[name]!;
      const terminal = await openTerminal(agent, {
        model: conversation(turn(...calls, reply("SAVED")), turn(...calls, reply("SAVED AGAIN"))),
      });
      t.after(async () => {
        await terminal.close();
        await rm(terminal.artifacts.dir, { recursive: true, force: true });
      });
      await terminal.send("Save it");
      await terminal.expect("SAVED");
      await terminal.stop();
      await terminal.resume();
      await terminal.send("Save it");
      await terminal.expect("SAVED AGAIN");
      await terminal.finish();
    });

    test(`${name}: an owner continues the right one of two conversations`, async (t) => {
      const session = await agent.open({
        model: conversation(say("ROOT-A"), say("ROOT-B"), say("OK"), say("OK"), say("OK")),
        prompt: "Start",
      });
      const owner = new TmuxOwner(session);
      t.after(async () => {
        await owner.stop();
        await session.close();
        await rm(session.artifacts.dir, { recursive: true, force: true });
      });
      /** Sends one message in a process of its own. Returns the ID of the conversation. */
      const ask = async (prompt: string, args: string[] = []): Promise<string> => {
        await owner.start(ready, args);
        try {
          await owner.ask(prompt);
        } finally {
          await owner.stop();
        }
        const last = session.journal().findLast(({ outcome }) => outcome.kind === "step");
        return last!.conversationId!;
      };

      const a = await ask("Start");
      session.expectPrompt("Start", { history: { excludes: ["ROOT-A"] } });
      const b = await ask("Start");
      assert.notEqual(a, b);

      // The conversation B is the newer one in the same directory, and the message is always the same.
      const lacks = (text: string) =>
        new RegExp(`The model rejected a request\\. .*its earlier replies do not include "${text}"`);
      const expectA = { history: { includes: ["ROOT-A"], excludes: ["ROOT-B"] } };
      session.expectPrompt("Continue", expectA);
      await assert.rejects(ask("Continue", resume(b)), lacks("ROOT-A"));
      await assert.rejects(ask("Continue"), lacks("ROOT-A"));
      assert.equal(await ask("Continue", resume(a)), a);
      session.expectPrompt("Continue", { history: { includes: ["ROOT-B"], excludes: ["ROOT-A"] } });
      await assert.rejects(ask("Continue", resume(a)), lacks("ROOT-B"));
      assert.equal(await ask("Continue", resume(b)), b);
      // Now both conversations end with the same message and the same reply.
      session.expectPrompt("Continue", expectA);
      await assert.rejects(ask("Continue", resume(b)), lacks("ROOT-A"));
      assert.equal(await ask("Continue", resume(a)), a);

      const { artifacts, issues, journal, sandboxRoot } = await session.close();
      // The model rejected the requests of the wrong conversations. No other issue means that no process is left.
      assert.deepEqual(
        issues.filter(({ request }) => request === undefined),
        [],
      );
      // Claude Code adds this reply to a conversation that it was stopped in.
      for (const { body } of journal) assert.ok(!JSON.stringify(body).includes("No response requested"));
      const steps = journal.filter(({ outcome }) => outcome.kind === "step");
      assert.deepEqual(
        steps.map(({ conversationId }) => conversationId),
        [a, b, a, b, a],
      );
      // The third one belongs to the conversation that started without a history.
      assert.equal(artifacts.transcripts.length, 3);
      assert.equal(existsSync(sandboxRoot), false);
    });
  }
});
