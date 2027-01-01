// Real agents in a terminal that the library drives. Needs codex and claude.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { describe, type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  type Agent,
  claude,
  codex,
  conversation,
  RunError,
  reply,
  scenario,
  shell,
  turn,
} from "determinalism";
import {
  openTerminal,
  ScreenError,
  type Terminal,
  TerminalError,
  type TerminalOptions,
} from "determinalism/terminal";

const agents = {
  codex: {
    agent: codex,
    version: "OpenAI Codex",
    denied: "You canceled the request to run touch asked.txt",
  },
  claude: { agent: claude, version: "Claude Code v", denied: "Interrupted" },
};
/** The same data as in the other ways of driving an agent. */
const model = scenario([
  shell("printf TERMINAL-PROOF | tee proof.txt", { id: "call_proof", expect: "TERMINAL-PROOF" }),
  reply("TERMINAL-DONE"),
]);
/** Always the same data. Only the number of lines in the file tells how often the command ran. */
const count = turn(shell("echo run >> runs.txt; grep -c run runs.txt"), reply("COUNTED"));

async function open(
  t: TestContext,
  agent: Agent,
  options: Partial<TerminalOptions> = {},
): Promise<Terminal> {
  const terminal = await openTerminal(agent, { model, ...options });
  t.after(async () => {
    await terminal.close();
    await rm(terminal.artifacts.dir, { recursive: true, force: true });
  });
  return terminal;
}

const codes = (issues: readonly { code: string }[]) => issues.map(({ code }) => code);

describe("real agents in a terminal", { concurrency: 4, timeout: 90_000 }, () => {
  for (const [name, { agent, version, denied }] of Object.entries(agents)) {
    test(`${name}: a prompt leads to a tool call and new output`, async (t) => {
      const terminal = await open(t, agent);
      await terminal.ready();
      await terminal.send("Check the terminal status");
      await terminal.expect("TERMINAL-DONE");
      const result = await terminal.finish();

      assert.deepEqual(result.issues, []);
      const steps = result.journal.filter(({ outcome }) => outcome.kind === "step");
      assert.equal(steps.length, 2);
      assert.deepEqual(
        steps[1]!.toolResults.map(({ callId }) => callId),
        ["call_proof"],
      );
      const { artifacts } = result;
      assert.equal(readFileSync(join(artifacts.workspace, "proof.txt"), "utf8"), "TERMINAL-PROOF");
      assert.match(readFileSync(artifacts.screen, "utf8"), /TERMINAL-DONE/);
      assert.match(readFileSync(artifacts.recording, "utf8"), /TERMINAL-DONE/);
      assert.equal(artifacts.transcripts.length, 1);
      assert.match(readFileSync(artifacts.transcripts[0]!, "utf8"), /TERMINAL-DONE/);
      assert.equal(existsSync(result.sandboxRoot), false);
    });

    test(`${name}: one scenario drives a headless run and a terminal at the same time`, async (t) => {
      const prompt =
        '# First line\n\n- `code`, "quotes" & **bold**\n    let x = [1];\n\nthe *last* line: äöü 日本語 👩‍🚀';
      const terminal = await open(t, agent);
      // Register the cleanup of the run before a failure ends the test.
      const [ran, sent] = await Promise.allSettled([
        agent.run({ model, prompt }),
        terminal.send(prompt),
      ]);
      const saved =
        ran.status === "fulfilled"
          ? ran.value
          : ran.reason instanceof RunError
            ? ran.reason.result
            : undefined;
      if (saved) t.after(() => rm(saved.artifacts.dir, { recursive: true, force: true }));
      if (ran.status === "rejected") throw ran.reason;
      if (sent.status === "rejected") throw sent.reason;
      const run = ran.value;
      await terminal.expect("TERMINAL-DONE");
      const result = await terminal.finish();
      assert.equal(run.finalMessage, "TERMINAL-DONE");
      const steps = [run, result].map(({ journal }) =>
        journal.filter(({ outcome }) => outcome.kind === "step").map(({ outcome }) => outcome),
      );
      assert.deepEqual(steps[0], steps[1]);
      assert.notEqual(run.sandboxRoot, result.sandboxRoot);
    });

    test(`${name}: a granted permission runs the tool`, async (t) => {
      const asked = scenario([
        shell("touch asked.txt && printf ASKED", { id: "call_asked", expect: "ASKED" }),
        reply("PERMISSION-DONE"),
      ]);
      const terminal = await open(t, agent, { model: asked, permissions: "ask" });
      await terminal.send("Create the file");
      await terminal.expect("touch asked.txt && printf ASKED");
      assert.equal(existsSync(join(terminal.workspace, "asked.txt")), false);
      await terminal.approve();
      await terminal.expect("PERMISSION-DONE");
      const { artifacts, journal } = await terminal.finish();
      assert.ok(existsSync(join(artifacts.workspace, "asked.txt")));
      const last = journal.findLast(({ outcome }) => outcome.kind === "step");
      assert.deepEqual(
        last?.toolResults.map(({ callId, isError }) => [callId, isError]),
        [["call_asked", false]],
      );
    });

    test(`${name}: a denied permission runs nothing and is no success`, async (t) => {
      const asked = scenario([shell("touch asked.txt"), reply("PERMISSION-DONE")]);
      const terminal = await open(t, agent, { model: asked, permissions: "ask" });
      await terminal.send("Create the file");
      await terminal.deny();
      await terminal.expect(denied);
      // The agent waits for the user again.
      await terminal.ready();
      const error = await terminal.finish().catch((reason: unknown) => reason);
      assert.ok(error instanceof TerminalError, String(error));
      const { artifacts, issues, journal } = error.result;
      assert.deepEqual(codes(issues), ["missing-step"]);
      assert.equal(existsSync(join(artifacts.workspace, "asked.txt")), false);
      assert.deepEqual(
        journal.flatMap(({ outcome }) => (outcome.kind === "step" ? outcome.step : [])),
        [1],
      );
      assert.doesNotMatch(readFileSync(artifacts.screen, "utf8"), /PERMISSION-DONE/);
    });

    test(`${name}: equal turns in one process run their command again`, async (t) => {
      const model = conversation(count, count, count);
      // The low terminal has room for one turn only, so its screen looks the same after each of them. The
      // narrow one wraps and cuts what the agent shows while it works.
      const sizes = [{}, { rows: 14 }, { cols: 40, rows: 24 }];
      const terminals = await Promise.all(sizes.map((size) => open(t, agent, { model, ...size })));
      await Promise.all(
        terminals.map(async (terminal) => {
          const results = () =>
            terminal.journal().flatMap(({ toolResults }) => toolResults.map(({ output }) => output));
          for (const turn of [1, 2, 3]) {
            await terminal.send("Count the runs");
            await terminal.expect("COUNTED");
            // The answer of an earlier turn would be found before this result arrived.
            assert.equal(results().length, turn);
            assert.equal(results().at(-1)!.trim().split("\n").at(-1), String(turn));
          }
          const { artifacts, issues, journal } = await terminal.finish();
          assert.deepEqual(issues, []);
          assert.equal(readFileSync(join(artifacts.workspace, "runs.txt"), "utf8"), "run\n".repeat(3));
          const steps = journal.flatMap(({ outcome }) => (outcome.kind === "step" ? [outcome] : []));
          assert.deepEqual(
            steps.map(({ turn, step }) => `${turn}.${step}`),
            ["1.1", "1.2", "2.1", "2.2", "3.1", "3.2"],
          );
          // One native conversation has all turns, each with its own call.
          assert.equal(artifacts.transcripts.length, 1);
          const transcript = readFileSync(artifacts.transcripts[0]!, "utf8");
          const ids = journal.flatMap(({ toolResults }) => toolResults.map(({ callId }) => callId));
          assert.equal(new Set(ids).size, 3);
          for (const id of ids) assert.ok(transcript.includes(id), id);
        }),
      );
    });

    test(`${name}: every turn asks for its own permission`, async (t) => {
      const terminal = await open(t, agent, {
        model: conversation(count, count, count),
        permissions: "ask",
      });
      const file = join(terminal.workspace, "runs.txt");
      const runs = () => (existsSync(file) ? readFileSync(file, "utf8").split("\n").length - 1 : 0);
      for (const turn of [1, 2]) {
        await terminal.send("Count the runs");
        await terminal.expect(/Do you want to|Would you like to/);
        assert.equal(runs(), turn - 1);
        await terminal.approve();
        await terminal.expect("COUNTED");
        assert.equal(runs(), turn);
      }
      await terminal.send("Count the runs");
      await terminal.deny();
      await terminal.ready();
      const { artifacts, issues } = await terminal.close();
      assert.deepEqual(
        issues.map(({ code, turn, step }) => [code, turn, step]),
        [["missing-step", 3, 2]],
      );
      assert.equal(readFileSync(join(artifacts.workspace, "runs.txt"), "utf8"), "run\n".repeat(2));
    });

    test(`${name}: only a turn that goes on holds back the next prompt`, async (t) => {
      // In a low terminal, this reply has the same place as the progress.
      const terminal = await open(t, agent, {
        model: conversation(
          turn(shell("echo started > started.txt; sleep 6"), reply("Working (3s • esc to interrupt)")),
          turn(reply("SECOND")),
        ),
        rows: 15,
      });
      await terminal.send("Go");
      const end = performance.now() + 30_000;
      while (!existsSync(join(terminal.workspace, "started.txt"))) {
        assert.ok(performance.now() < end, "The command did not start within 30 seconds.");
        await delay(25);
      }
      await assert.rejects(terminal.ready({ timeoutMs: 1_000 }), ScreenError);
      await terminal.send("Go on");
      const steps = terminal.journal().filter(({ outcome }) => outcome.kind === "step");
      assert.ok(steps.length >= 2, "The prompt did not wait for the end of the turn.");
      await terminal.expect("SECOND");
      await terminal.finish();
    });

    test(`${name}: send() returns while the turn goes on, also when the screen has room for one turn`, async (t) => {
      const slow = turn(shell("sleep 4"), reply("SLOW-DONE"));
      const terminal = await open(t, agent, { model: conversation(slow, slow), rows: 14 });
      for (const turns of [1, 2]) {
        await terminal.send("Go");
        const steps = terminal.journal().filter(({ outcome }) => outcome.kind === "step");
        assert.ok(steps.length < turns * 2, "The prompt counted as submitted only after its turn.");
        await terminal.expect("SLOW-DONE");
        assert.equal(terminal.journal().at(-1)!.toolResults.length, 1);
      }
      await terminal.finish();
    });

    test(`${name}: a reply can repeat the prompt behind its sign`, async (t) => {
      const text = `PROOF\n${agent === codex ? "›" : "❯"} Go\nCOUNTED`;
      const terminal = await open(t, agent, {
        model: conversation(turn(reply("FIRST")), turn(reply(text))),
      });
      for (const expected of [["FIRST"], ["COUNTED", "PROOF"]]) {
        await terminal.send("Go");
        for (const each of expected) await terminal.expect(each);
      }
      await assert.rejects(terminal.expect("FIRST", { timeoutMs: 300 }), ScreenError);
      await terminal.finish();
    });

    test(`${name}: only new output counts, also after a resize`, async (t) => {
      const terminal = await open(t, agent, { cols: 90, rows: 30 });
      // The banner is visible all the time, the prompt has a part of the reply, and the title is known.
      await terminal.expect(version);
      await terminal.send("Do not say TERMINAL-ECHO.\n\nSay something else.");
      await terminal.expect("TERMINAL-DONE");
      for (const [cols, rows] of [
        [120, 40],
        [80, 24],
      ] as const) {
        await terminal.resize(cols, rows);
        await terminal.expect("TERMINAL-DONE");
        for (const stale of [version, "TERMINAL-ECHO", "Scripted session"]) {
          await assert.rejects(terminal.expect(stale, { timeoutMs: 300 }), ScreenError);
        }
      }
      await terminal.finish();
    });

    test(`${name}: the environment of the caller stays outside`, async (t) => {
      process.env[`DETERMINALISM_SECRET_${name}`] = "must-not-leak";
      t.after(() => delete process.env[`DETERMINALISM_SECRET_${name}`]);
      const environment = scenario([shell("env > environment.txt"), reply("ENVIRONMENT-DONE")]);
      const terminal = await open(t, agent, { model: environment });
      await terminal.send("Save the environment");
      await terminal.expect("ENVIRONMENT-DONE");
      const { artifacts, sandboxRoot } = await terminal.finish();
      const saved = readFileSync(join(artifacts.workspace, "environment.txt"), "utf8");
      assert.ok(saved.includes(`HOME=${sandboxRoot}`));
      assert.doesNotMatch(saved, /must-not-leak/);
      assert.ok(!saved.split("\n").some((line) => /^(SSH_AUTH_SOCK|TMUX|NODE_OPTIONS)=/.test(line)));
    });

    test(`${name}: the time limit stops the agent and its command`, async (t) => {
      // An unusual duration identifies the command in the process list.
      const duration = `${70_000 + process.pid}.${name.length}`;
      const endless = scenario([shell(`echo started > started.txt; sleep ${duration}`), reply("NEVER")]);
      const terminal = await open(t, agent, { model: endless, timeoutMs: 12_000 });
      await terminal.send("Wait");
      await assert.rejects(
        terminal.expect("NEVER", { timeoutMs: 60_000 }),
        /reached its limit of 12000 ms/,
      );
      const result = await terminal.close();
      assert.deepEqual([codes(result.issues), result.timedOut], [["timeout", "missing-step"], true]);
      assert.ok(existsSync(join(result.artifacts.workspace, "started.txt")));
      const processes = execFileSync("ps", ["-axo", "command="], { encoding: "utf8" });
      assert.ok(!processes.includes(`sleep ${duration}`));
      assert.equal(existsSync(result.sandboxRoot), false);
    });
  }
});
