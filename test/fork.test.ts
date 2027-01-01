// Two conversations of a scripted agent in one run.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { checkpoint, codex, conversation, type Model, read, reply, shell, turn } from "determinalism";
import {
  type ForkOptions,
  openTerminal,
  ScreenError,
  type Terminal,
  TerminalError,
  type TerminalResult,
} from "determinalism/terminal";
import {
  assertGone,
  binary,
  codes,
  failure,
  go,
  idsOf,
  open,
  play,
  startsIn,
} from "./support/scripted-fork.ts";

describe("a fork", { concurrency: 4, timeout: 300_000 }, () => {
  for (const first of ["fork", "parent"] as const) {
    test(`both conversations go on and restart, and the ${first} takes the next turn`, async (t) => {
      const parent = await open(t, "correct", { model: conversation(go, go, go, go) });
      const fork = await parent.fork({ model: conversation(go, go) });
      const order = first === "fork" ? [fork, parent] : [parent, fork];
      assert.notEqual(fork.tui, parent.tui);
      for (const terminal of order) await play(terminal);

      // The other conversation was active last each time.
      for (const terminal of order) {
        const { tui } = terminal;
        await terminal.stop();
        await terminal.resume();
        assert.notEqual(terminal.tui, tui);
        await play(terminal);
      }
      const [parentId, ...others] = idsOf(parent);
      const [forkId, ...forkOthers] = idsOf(fork);
      assert.deepEqual([others, forkOthers], [[], []]);
      assert.ok(parentId && forkId && parentId !== forkId);
      const base = startsIn(parent.workspace)[1]!.args.slice(2);
      assert.match(base.join(" "), /^--config model_providers\.determinalism\.base_url="http/);
      const resumed = { fork: ["resume", forkId, ...base], parent: ["resume", parentId] };
      assert.deepEqual(
        startsIn(parent.workspace).map(({ args }) => args),
        [[], ["fork", parentId, ...base], resumed[first], resumed[first === "fork" ? "parent" : "fork"]],
      );

      const forked = await fork.finish();
      assert.ok(existsSync(parent.workspace), "The fork removed the sandbox of the run.");
      await play(parent);
      const result = await parent.finish();
      assert.deepEqual(result.forks, [forked]);
      assert.equal(existsSync(result.sandboxRoot), false);
      assert.deepEqual([result.processes.length, forked.processes.length], [2, 2]);

      // Each conversation has only its own requests and files.
      const stepsOf = ({ journal }: TerminalResult) =>
        journal.flatMap(({ outcome }) =>
          outcome.kind === "step" ? [[outcome.turn, outcome.step]] : [],
        );
      assert.deepEqual(stepsOf(result).length, 8);
      assert.deepEqual(stepsOf(forked), [
        [1, 1],
        [1, 2],
        [2, 1],
        [2, 2],
      ]);
      const callsOf = ({ journal }: TerminalResult) =>
        journal.flatMap(({ toolResults }) => toolResults.map(({ callId }) => callId));
      assert.deepEqual(callsOf(forked), ["call_det_fork1_1", "call_det_fork1_2_1"]);
      assert.equal(new Set([...callsOf(result), ...callsOf(forked)]).size, 6);
      assert.equal(forked.artifacts.dir, join(result.artifacts.dir, "fork-1"));
      const saved = [result, forked].flatMap(({ artifacts, processes }) => [
        artifacts.report,
        artifacts.journal,
        ...processes.flatMap(({ screen, recording }) => [screen, recording]),
      ]);
      assert.equal(new Set(saved).size, 12);
      for (const path of saved) assert.ok(existsSync(path), path);
      const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));
      for (const { artifacts, journal, processes } of [result, forked]) {
        // The file has no fields that are undefined.
        assert.deepEqual(readJson(artifacts.journal), JSON.parse(JSON.stringify(journal)));
        assert.deepEqual(readJson(artifacts.report).processes, processes);
        for (const { pid, recording } of processes) {
          const starts = readFileSync(recording, "utf8").matchAll(/Process (\d+) starts/g);
          assert.deepEqual(
            [...starts].map(([, marker]) => Number(marker)),
            [pid],
          );
        }
      }
      const report = readJson(result.artifacts.report);
      assert.deepEqual([report.ok, report.forks], [true, [forked.artifacts.report]]);
      for (const { pid } of [...result.processes, ...forked.processes]) await assertGone(pid);
      assert.ok(forked.artifacts.transcripts.some((path) => basename(path).includes(forkId)));
    });
  }

  test("a parent that is stopped or was just restarted can fork, more than once", async (t) => {
    const parent = await open(t);
    await parent.stop();
    const first = await parent.fork({ model: go });
    await play(first);
    await parent.resume();
    // The other conversation is the newer one now, and no request of the new process showed its conversation yet.
    const second = await parent.fork({ model: go });
    await play(second);
    await play(parent);
    assert.equal(new Set([parent, first, second].flatMap(idsOf)).size, 3);
    const sources = startsIn(parent.workspace).flatMap(({ args }) =>
      args[0] === "fork" ? args[1] : [],
    );
    assert.deepEqual(sources, [idsOf(parent)[0], idsOf(parent)[0]]);
    await play(parent);
    const { forks } = await parent.finish();
    assert.deepEqual(
      forks.map(({ artifacts }) => basename(artifacts.dir)),
      ["fork-1", "fork-2"],
    );
  });

  test("a session with a single scenario can fork, and the first turn needs its whole history", async (t) => {
    const parent = await open(t, "correct", { model: go });
    const fork = await parent.fork({ model: go });
    await fork.send("Go", { history: { includes: ["ALL-DONE"] } });
    await fork.expect("ALL-DONE");
    await parent.finish();
  });

  for (const [mode, reason] of [
    [
      "keeps-id",
      /it comes from the conversation ".+", which the agent already had, and not from a new one/,
    ],
    [
      "starts-fresh",
      /it does not continue the conversation\. Earlier model outputs: none\. Expected: call_det_1, "ALL-DONE"/,
    ],
    [
      "misses-turn",
      /it does not continue the conversation\. Earlier model outputs: call_det_1, "ALL-DONE"\. Expected: 1 more, "ALL-DONE", call_det_2_1, "ALL-DONE"/,
    ],
    ["sends-no-id", /it has no ID of its conversation, so nothing shows that the agent forked it/],
  ] as const) {
    test(`an agent that ${mode} instead of forking fails, although the parent goes on`, async (t) => {
      const parent = await open(t, `fork-${mode}`);
      // With a second turn, the fork still has the first one, and its history is not empty.
      const isStale = mode === "misses-turn";
      if (isStale) await play(parent);
      const fork = await parent.fork({ model: go });
      await fork.send("Go");
      const error = await failure(
        fork.expect("ALL-DONE\n\n", { timeoutMs: 1_500 }).then(() => fork.finish()),
      );
      assert.match(error.message, reason);
      const { issues } = await fork.close();
      assert.deepEqual(codes({ issues }), ["unexpected-request", "missing-step", "missing-step"]);
      assert.match(issues[0]!.message, reason);
      await play(parent);
      if (!isStale) await play(parent);
      // The caller has already seen the failure of the fork.
      assert.deepEqual((await parent.finish()).issues, []);
    });
  }

  test("two forks that are open before their first prompts cannot have the same conversation", async (t) => {
    const parent = await open(t, "fork-shares-id");
    const first = await parent.fork({ model: go });
    const second = await parent.fork({ model: go });
    await play(first);
    await second.send("Go");
    await second.expect("model error");
    const { issues, journal } = await second.close();
    assert.deepEqual(codes({ issues }), ["unexpected-request", "missing-step", "missing-step"]);
    assert.match(
      issues[0]!.message,
      /it comes from the conversation ".+", which the agent already had, and not from a new one/,
    );
    assert.ok(journal.every(({ outcome }) => outcome.kind !== "step"));
  });

  // The last prompt and the last reply are the same in every case. Only the marker tells the branches apart.
  for (const marker of ["PLAN B", "PLAN A"]) {
    const isSame = marker === "PLAN A";
    const title = isSame
      ? "passes when the model said the same in both"
      : "fails at a distinct earlier reply";
    test(`a copy of the wrong conversation ${title}`, async (t) => {
      const say = (text: string) => turn(reply(text));
      const parent = await open(t, "fork-copies-another", { model: conversation(go, say("PLAN A")) });
      const first = await parent.fork({ model: say(marker) });
      await first.send("Choose the other plan");
      await first.expect(marker);
      await first.finish();
      await parent.send("Choose a plan");
      await parent.expect("PLAN A");
      const second = await parent.fork({ model: say("END") });
      await second.send("Go on");
      if (isSame) {
        // The limit of the proof, which the documentation names.
        await second.expect("END");
        await second.finish();
        return;
      }
      await second.expect("model error 400");
      const { issues } = await second.close();
      assert.deepEqual(codes({ issues }), ["unexpected-request", "missing-step"]);
      assert.match(
        issues[0]!.message,
        /it does not continue the conversation\. Earlier model outputs: .*"PLAN B"/,
      );
    });
  }

  test("a turn of the parent after the fork is no part of the fork", async (t) => {
    const parent = await open(t);
    const fork = await parent.fork({ model: go });
    await play(parent);
    await fork.send("Go");
    await fork.expect("ALL-DONE");
    const { journal } = await fork.finish();
    const { body } = journal.find(({ outcome }) => outcome.kind === "step")!;
    const { input } = body as { input: { role?: string }[] };
    // One turn before the fork, and the new prompt.
    assert.equal(input.filter(({ role }) => role === "user").length, 2);
    await play(parent);
    await parent.finish();
  });

  test("a fork needs a turn, a valid model and a free terminal", async (t) => {
    const idle = await openTerminal(codex, { model: go, binary });
    t.after(async () => {
      await idle.close();
      await rm(idle.artifacts.dir, { recursive: true, force: true });
    });
    await assert.rejects(idle.fork({ model: go }), /can fork only after a turn/);
    await idle.close();
    await assert.rejects(idle.fork({ model: go }), /already ended/);

    const parent = await open(t, "correct", {
      model: conversation(turn(shell("printf PROOF", { id: "save" }), reply("ALL-DONE")), go),
    });
    const wrong: [ForkOptions | undefined, RegExp][] = [
      [undefined, /"model" must be a scenario or a conversation, not missing/],
      [{ model: { turns: [] } as Model }, /at least one turn/],
      [{ model: turn(read("note.md"), reply("DONE")) }, /codex has no native tool for "read"/],
      [{ model: turn(shell("ls", { id: "save" }), reply("DONE")) }, /call ID "save" is already used/],
      [{ model: go, checkpoints: { late: () => {} } }, /the model has no checkpoint "late"/],
      [{ model: go, timeoutMs: 0 }, /"timeoutMs" must be an integer/],
    ];
    for (const [options, message] of wrong) {
      const error = await failure(parent.fork(options as ForkOptions));
      assert.equal(error.name, "SetupError");
      assert.match(error.message, message);
    }
    assert.equal(startsIn(parent.workspace).length, 1);
    assert.deepEqual(
      readdirSync(parent.artifacts.dir).filter((name) => name.startsWith("fork-")),
      [],
    );
    const forking = parent.fork({ model: conversation(go, go) });
    await assert.rejects(parent.send("Go"), /only one of send\(\), stop\(\), resume\(\) and fork\(\)/);
    const fork = await forking;
    await play(fork);
    await assert.rejects(fork.fork({ model: go }), /A fork cannot fork again/);
    const sending = parent.send("Go");
    await assert.rejects(fork.send("Go"), /only one of send/);
    await sending;
    await play(fork);
    await fork.finish();
    await parent.finish();
  });

  test("a fork waits until the last turn is completely in the transcript", async (t) => {
    const parent = await open(t, "saves-late");
    await play(parent);
    await parent.fork({ model: go });
    const [, start] = startsIn(parent.workspace);
    assert.equal(start!.sourceIsSaved, true);
  });

  test("a turn that never reaches the transcript ends fork(), and starts no process", async (t) => {
    const parent = await open(t, "never-saves");
    const error = await failure(parent.fork({ model: go, timeoutMs: 1_500 }));
    assert.ok(error instanceof ScreenError);
    assert.match(
      error.message,
      /^The agent did not write its last reply to its transcript within 1500 ms\./,
    );
    assert.equal(startsIn(parent.workspace).length, 1);
    await play(parent);
    await play(parent);
    await parent.finish();
  });

  test("close() ends a fork() that waits for the transcript", async (t) => {
    const parent = await open(t, "never-saves");
    const forking = failure(parent.fork({ model: go, timeoutMs: 30_000 }));
    // Time for the wait to begin. An earlier one ends in the same way.
    await delay(500);
    const starts = startsIn(parent.workspace);
    const { sandboxRoot } = await parent.close();
    assert.match((await forking).message, /already ended/);
    assert.equal(starts.length, 1);
    assert.equal(existsSync(sandboxRoot), false);
  });

  test("a turn waits for the one of the other conversation", async (t) => {
    const parent = await open(t, "finishes-late");
    const fork = await parent.fork({ model: conversation(go, go) });
    for (const [active, waiting] of [
      [fork, parent],
      [parent, fork],
    ] as const) {
      const count = () => active.journal().filter(({ outcome }) => outcome.kind === "step").length;
      const before = count();
      await active.send("Go");
      await waiting.send("Go");
      // The scripted agent works for a moment after its reply.
      assert.equal(count(), before + 2);
      assert.ok(!(await active.screen()).includes("esc to interrupt"));
      await waiting.expect("ALL-DONE");
    }
    await parent.finish();
  });

  test("a turn that does not end holds the other conversation back until its terminal closes", async (t) => {
    const parent = await open(t, "fork-hangs");
    const fork = await parent.fork({ model: go });
    await fork.send("Go");
    const limited = { timeoutMs: 1_000 };
    for (const call of [
      () => parent.send("Go", limited),
      () => parent.fork({ model: go, ...limited }),
    ]) {
      const error = await failure(call());
      assert.match(
        error.message,
        /^The agent did not finish turn 1 of another conversation of the run within 1000 ms\./,
      );
    }
    assert.equal(startsIn(parent.workspace).length, 2);
    assert.deepEqual(codes(await fork.close()), ["missing-step"]);
    await play(parent);
    await play(parent);
    await parent.finish();
  });

  for (const [mode, message] of [
    ["cannot-resume", /^The agent ended with exit code 4 before it could accept a prompt\./],
    ["never-ready", /^The agent did not accept a prompt within 2500 ms\./],
  ] as const) {
    test(`a fork that ${mode} ends, and the parent goes on`, async (t) => {
      const parent = await open(t, `fork-${mode}`);
      const error = await failure(parent.fork({ model: go, timeoutMs: 2_500 }));
      assert.ok(error instanceof ScreenError);
      assert.match(error.message, message);
      // Waits for the end of the fork.
      await play(parent);
      await play(parent);
      const { forks } = await parent.finish();
      assert.equal(forks.length, 1);
      await assertGone(forks[0]!.processes[0]!.pid);
    });
  }

  test("the end of the parent ends its fork, and reports what is missing there", async (t) => {
    const parent = await open(t, "correct", { model: go });
    const fork = await parent.fork({ model: go });
    const error = await failure(parent.finish());
    assert.ok(error instanceof TerminalError);
    const { issues, forks, sandboxRoot, processes } = error.result;
    assert.deepEqual(issues, [
      { code: "missing-step", message: "Fork 1: Turn 1, step 1 (shell) was never served." },
      { code: "missing-step", message: "Fork 1: Turn 1, step 2 (reply) was never served." },
    ]);
    assert.equal(await fork.close(), forks[0]);
    for (const { pid } of [...processes, ...forks[0]!.processes]) await assertGone(pid);
    assert.equal(existsSync(sandboxRoot), false);
    await assert.rejects(fork.send("Go"), /already ended/);
  });

  test("a fork whose files cannot be saved does not hold back the end of the run", async (t) => {
    const parent = await open(t, "correct", { model: go });
    const fork = await parent.fork({ model: go });
    const { pid } = startsIn(parent.workspace)[1]!;
    await rm(fork.artifacts.dir, { recursive: true });
    const result = await parent.close();
    assert.ok(codes(result).includes("artifacts"));
    for (const { message } of result.issues) assert.match(message, /^Fork 1: /);
    await assertGone(pid);
    await assertGone(result.processes[0]!.pid);
    assert.equal(existsSync(result.sandboxRoot), false);
  });

  test("a crash of the fork leaves the parent usable", async (t) => {
    const parent = await open(t, "fork-crashes");
    const fork = await parent.fork({ model: go });
    await assert.rejects(play(fork), /The agent ended with exit code 7/);
    await play(parent);
    assert.deepEqual(codes(await fork.close()), ["exit", "missing-step", "missing-step"]);
    await play(parent);
    await parent.finish();
  });

  test("the limit of the session ends both processes", async (t) => {
    const parent = await open(t, "correct", { timeoutMs: 6_000 });
    const fork = await parent.fork({ model: go });
    const untilLimit = async (terminal: Terminal) => {
      const error = await failure(terminal.expect("no such text"));
      assert.match(error.message, /^The session reached its limit of 6000 ms before/);
      return performance.now();
    };
    const [parentEnd, forkEnd] = await Promise.all([untilLimit(parent), untilLimit(fork)]);
    // A limit of its own would end the fork later, by the first turn of the parent and the start of a process.
    const difference = Math.abs(forkEnd - parentEnd);
    assert.ok(difference < 300, `The limits are ${difference} ms apart.`);
    // Before anybody closes the session.
    for (const { pid } of startsIn(parent.workspace)) await assertGone(pid, 10_000);
    const result = await parent.close();
    assert.deepEqual([result.timedOut, result.forks[0]!.timedOut], [true, true]);
    assert.deepEqual(codes(result.forks[0]!), ["timeout", "missing-step", "missing-step"]);
    assert.deepEqual(
      codes(result).filter((code) => code === "cleanup"),
      [],
    );
  });

  test("the checkpoints of a fork are its own", async (t) => {
    const held = turn(shell("printf PROOF"), checkpoint("ran"), reply("ALL-DONE"));
    const calls: string[] = [];
    const parent = await open(t, "correct", {
      model: conversation(held, go),
      checkpoints: { ran: () => void calls.push("parent") },
    });
    const wrong = new Error("not what the test expects");
    const fork = await parent.fork({
      model: held,
      checkpoints: {
        ran: async ({ turn, history }) => {
          calls.push(`fork ${turn}`);
          const [path] = await history.snapshot();
          assert.ok(path?.startsWith(join(fork.artifacts.dir, "snapshots", "1")), path);
          throw wrong;
        },
      },
    });
    await fork.send("Go").catch(() => undefined);
    assert.equal((await failure(fork.expect("ALL-DONE\n\n"))).cause, wrong);
    assert.deepEqual(calls, ["parent", "fork 1"]);
    // The failed checkpoint ended the turn of the fork.
    await play(parent);
    const error = await failure(parent.finish());
    assert.ok(error instanceof TerminalError);
    assert.deepEqual(codes(error.result), ["checkpoint", "missing-step"]);
    assert.equal(error.cause, wrong);
  });
});
