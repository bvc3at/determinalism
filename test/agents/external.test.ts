// Real agents that another program starts and drives. Needs codex, claude and tmux.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { describe, type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  type Agent,
  claude,
  codex,
  conversation,
  type Model,
  reply,
  type Scenario,
  SessionError,
  scenario,
  shell,
  turn,
} from "determinalism";
import { TmuxOwner } from "../support/tmux-owner.ts";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const owner = fileURLToPath(new URL("../support/tmux-owner.sh", import.meta.url));

const agents = {
  codex: { agent: codex, ready: "determinalism default", headless: ["exec", "--skip-git-repo-check"] },
  claude: { agent: claude, ready: "? for shortcuts", headless: ["--print"] },
};
/** The same data for both agents and for every way of driving them. */
const model = scenario([
  shell("printf EXTERNAL-PROOF | tee proof.txt", { id: "call_proof", expect: "EXTERNAL-PROOF" }),
  reply("EXTERNAL-DONE"),
]);

/** With `lingerSeconds`, the agent needs that much longer to exit. */
async function runOwner(
  t: TestContext,
  agent: string,
  scenarioData: Scenario,
  screens: string[],
  lingerSeconds?: number,
) {
  // The space and the dollar sign check that no program on the way to the agent splits or expands its path.
  const dir = await mkdtemp(join(tmpdir(), "determinalism $test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "scenario.json"), JSON.stringify(scenarioData));
  const installed = execFileSync("/bin/sh", ["-c", `command -v ${agent}`], { encoding: "utf8" }).trim();
  if (lingerSeconds === undefined) symlinkSync(installed, join(dir, agent));
  else {
    // The script finds the agent through its own name, because a path in its source would be expanded.
    symlinkSync(installed, join(dir, `${agent}.real`));
    // The trap keeps this shell alive when the terminal closes. The agent itself still gets the signal.
    const script = `#!/bin/sh
[ "$1" = --version ] && exec "$0.real" "$@"
trap : HUP
"$0.real" "$@"
sleep ${lingerSeconds}
`;
    writeFileSync(join(dir, agent), script, { mode: 0o755 });
  }
  const child = spawn(
    process.execPath,
    [
      cli,
      "with",
      ...["--agent", agent, "--scenario", "scenario.json", "--prompt", "Check the external status"],
      ...["--binary", `./${agent}`],
      ...["--artifacts-dir", "out", "--timeout-ms", "60000", "--", "bash", owner, ...screens],
    ],
    { cwd: dir, stdio: ["ignore", "inherit", "pipe"] },
  );
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
  const stderr = await text(child.stderr);
  const read = (name: string) => readFileSync(join(dir, "out", name), "utf8");
  return { code: await closed, stderr, read, report: JSON.parse(read("report.json")) };
}

/** A session whose agent runs in the terminal of a TypeScript program. */
async function openOwned(t: TestContext, agent: Agent, model: Model, prompt: string) {
  const session = await agent.open({ model, prompt });
  const owner = new TmuxOwner(session);
  t.after(async () => {
    await owner.stop();
    await session.close();
    await rm(session.artifacts.dir, { recursive: true, force: true });
  });
  return { session, owner };
}

describe("real agents with an external owner", { concurrency: 4, timeout: 90_000 }, () => {
  for (const [name, { agent, ready, headless }] of Object.entries(agents)) {
    test(`a Bash script drives the ${name} TUI in its own tmux`, async (t) => {
      const { code, stderr, read, report } = await runOwner(t, name, model, [ready, "EXTERNAL-DONE"]);
      assert.equal(code, 0, stderr);
      assert.equal(read("workspace/proof.txt"), "EXTERNAL-PROOF");
      assert.match(read("screen.txt"), /EXTERNAL-DONE/);
      const events = read("events.jsonl")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const steps = events.filter(({ outcome }) => outcome.kind === "step");
      assert.deepEqual(
        steps.map(({ outcome }) => outcome.step),
        [1, 2],
      );
      assert.deepEqual(
        steps[1].toolResults.map(({ callId }: { callId: string }) => callId),
        ["call_proof"],
      );
      // The TUI may also ask for titles, but for nothing else.
      const others = events.filter(({ outcome }) => outcome.kind !== "step");
      for (const { outcome } of others) assert.deepEqual(outcome, { kind: "background", rule: "title" });
      assert.equal(report.artifacts.transcripts.length, 1);
      assert.match(readFileSync(report.artifacts.transcripts[0], "utf8"), /call_proof/);
      assert.equal(existsSync(report.sandboxRoot), false);
    });

    test(`a ${name} TUI with an unexpected result fails a successful script`, async (t) => {
      const broken = scenario([shell("printf ACTUAL", { expect: "EXPECTED" }), reply("DONE")]);
      const rejection = '"kind":"rejected"';
      const { code, stderr, report } = await runOwner(t, name, broken, [ready, rejection]);
      assert.equal(code, 1);
      assert.equal(report.command.exitCode, 0, stderr);
      assert.deepEqual(
        [...new Set(report.issues.map(({ code }: { code: string }) => code))],
        ["unexpected-result", "missing-step"],
      );
      assert.match(stderr, /does not contain \\?"EXPECTED/);
    });

    test(`a TypeScript program starts ${name} itself`, async (t) => {
      const session = await agent.open({ model, prompt: "Check the external status" });
      t.after(async () => {
        await session.close();
        await rm(session.artifacts.dir, { recursive: true, force: true });
      });
      const { command, args, cwd, env } = session.launch;
      const child = spawn(command, [...args, ...headless, "Check the external status"], {
        cwd,
        env,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const exited = once(child, "exit");
      t.after(() => child.kill("SIGKILL"));
      const output = await text(child.stdout);
      assert.match(output, /EXTERNAL-DONE/);
      const [exitCode] = await exited;
      assert.equal(exitCode, 0);
      const result = await session.finish().catch((error: unknown) => {
        assert.ok(error instanceof SessionError);
        assert.fail(error.message);
      });
      assert.deepEqual(
        result.journal.map(({ outcome }) => outcome.kind),
        ["step", "step"],
      );
      assert.equal(
        readFileSync(join(result.artifacts.workspace, "proof.txt"), "utf8"),
        "EXTERNAL-PROOF",
      );
    });

    test(`a TypeScript program sends equal messages to one ${name} TUI`, async (t) => {
      const count = turn(shell("echo run >> runs.txt; grep -c run runs.txt"), reply("COUNTED"));
      const prompt = "Count the runs";
      const { session, owner } = await openOwned(t, agent, conversation(count, count, count), prompt);
      await owner.start(ready);
      await owner.ask(prompt);
      for (const _ of [2, 3]) {
        session.expectPrompt(prompt);
        await owner.ask(prompt);
      }
      assert.match(await owner.screen(), /COUNTED/);
      await owner.stop();
      const { artifacts, journal } = await session.finish();
      const outputs = journal.flatMap(({ toolResults }) => toolResults.map(({ output }) => output));
      assert.deepEqual(
        outputs.map((output) => output.trim().split("\n").at(-1)),
        ["1", "2", "3"],
      );
      assert.equal(readFileSync(join(artifacts.workspace, "runs.txt"), "utf8"), "run\n".repeat(3));
      assert.equal(artifacts.transcripts.length, 1);
    });

    test(`a message that nobody announced starts no turn of ${name}`, async (t) => {
      const say = turn(reply("SAID"));
      const { session, owner } = await openOwned(t, agent, conversation(say, say), "Say it");
      await owner.start(ready);
      await owner.ask("Say it");
      await assert.rejects(owner.ask("Say it"), /The model rejected/);
      await owner.stop();
      const { issues } = await session.close();
      assert.match(issues[0]!.message, /no prompt was sent for turn 2 \(waiting for turn 2, step 1\)/);
    });
  }

  test("a Bash script waits for a claude that exits slowly", async (t) => {
    const screens = [agents.claude.ready, "EXTERNAL-DONE"];
    // Longer than the 2 seconds that the library gives to the processes of an owner that is done.
    const { code, stderr, report } = await runOwner(t, "claude", model, screens, 3);
    assert.equal(code, 0, stderr);
    assert.deepEqual(report.issues, []);
  });
});
