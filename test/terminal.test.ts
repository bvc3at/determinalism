// Drives a scripted TUI through the public API, so it needs no agent CLI.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  checkpoint,
  claude,
  codex,
  conversation,
  reply,
  SetupError,
  SnapshotError,
  scenario,
  shell,
  turn,
} from "determinalism";
import {
  openTerminal,
  ScreenError,
  type SendOptions,
  type Terminal,
  TerminalError,
  type TerminalOptions,
} from "determinalism/terminal";

const binary = fileURLToPath(new URL("support/scripted-tui.mjs", import.meta.url));
const model = scenario([shell("printf PROOF", { expect: "PROOF" }), reply("ALL-DONE")]);

async function open(
  t: TestContext,
  mode: string,
  options: Partial<TerminalOptions> = {},
): Promise<Terminal> {
  const terminal = await openTerminal(codex, { model, binary, env: { SCRIPTED_TUI: mode }, ...options });
  t.after(async () => {
    await terminal.close();
    await rm(terminal.artifacts.dir, { recursive: true, force: true });
  });
  return terminal;
}

async function screenError(wait: Promise<void>): Promise<ScreenError> {
  const error = await wait.then(
    () => assert.fail("The wait must fail."),
    (reason: unknown) => reason,
  );
  assert.ok(error instanceof ScreenError, String(error));
  return error;
}

const codes = (issues: readonly { code: string }[]) => issues.map(({ code }) => code);
const saved = ({ artifacts }: Terminal, name: string) =>
  JSON.parse(readFileSync(join(artifacts.workspace, name), "utf8"));

/** Checks that a process ended. The system can need a moment to remove it. */
async function assertGone(pid: number): Promise<void> {
  assert.ok(Number.isInteger(pid) && pid > 0, String(pid));
  for (const end = performance.now() + 2_000; performance.now() < end; await delay(25)) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    }
  }
  assert.fail(`Process ${pid} is still there.`);
}

// The limit is for all sessions together.
describe("terminal sessions", { concurrency: 4, timeout: 120_000 }, () => {
  test("a correct session saves its evidence and ends the agent", async (t) => {
    const terminal = await open(t, "correct", { args: ["--one", "two  words", ""] });
    assert.equal(terminal.version, "scripted-tui 1.0.0");
    await terminal.ready();
    await terminal.send("Go");
    await terminal.expect("ALL-DONE");
    assert.deepEqual(
      terminal.journal().map(({ outcome }) => outcome.kind),
      ["background", "step", "step"],
    );
    const result = await terminal.finish();
    assert.deepEqual([result.issues, result.exitCode, result.timedOut], [[], 0, false]);
    assert.equal(existsSync(result.sandboxRoot), false);
    assert.deepEqual(saved(terminal, "arguments.json"), ["--one", "two  words", ""]);
    assert.match(readFileSync(result.artifacts.screen, "utf8"), /› Go\n\n• ALL-DONE\n/);
    // The banner has the same words, but not the sign of a reply.
    assert.match(readFileSync(result.artifacts.recording, "utf8"), /• ALL-DONE/);
    const report = JSON.parse(readFileSync(result.artifacts.report, "utf8"));
    assert.deepEqual([report.ok, report.exitCode, report.timedOut], [true, 0, false]);
    assert.equal(await terminal.close(), await terminal.close());
    await assert.rejects(terminal.expect("ALL-DONE"), /already ended/);
  });

  test("only text below the prompt counts as output", async (t) => {
    // The banner and the status line show ALL-DONE all the time, and so does the prompt.
    const terminal = await open(t, "correct", {
      model: scenario([shell("printf PROOF"), reply("Other text")]),
    });
    await terminal.expect("An earlier session ended with ALL-DONE");
    await terminal.send("Say ALL-DONE and\nthen Other things\n!!!");
    await terminal.expect("Other text");
    assert.match(await terminal.screen(), /Scripted session ALL-DONE$/);
    const error = await screenError(terminal.expect("ALL-DONE", { timeoutMs: 300 }));
    assert.match(error.message, /^The agent did not show "ALL-DONE" within 300 ms\.\nScreen:\n/);
    assert.match(error.screen, /• Other text/);
    await screenError(terminal.expect(/Other things/, { timeoutMs: 300 }));
    await screenError(terminal.expect("!!!", { timeoutMs: 300 }));
    await terminal.finish();
  });

  test("the caller's environment does not reach the agent", async (t) => {
    process.env.DETERMINALISM_TERMINAL_SECRET = "must-not-leak";
    t.after(() => delete process.env.DETERMINALISM_TERMINAL_SECRET);
    const terminal = await open(t, "correct", { env: { SCRIPTED_TUI: "correct", CUSTOM: "a b" } });
    await terminal.send("Go");
    await terminal.expect("ALL-DONE");
    const { sandboxRoot, artifacts } = await terminal.finish();
    const environment = saved(terminal, "environment.json");
    assert.deepEqual([environment.CUSTOM, environment.TERM], ["a b", "xterm-256color"]);
    assert.ok(environment.HOME.startsWith(sandboxRoot));
    assert.doesNotMatch(JSON.stringify(environment), /must-not-leak/);
    assert.ok(!("NODE_OPTIONS" in environment));
    assert.ok(!("TMUX" in environment));
    for (const file of [artifacts.report, artifacts.recording, artifacts.screen]) {
      assert.doesNotMatch(readFileSync(file, "utf8"), /must-not-leak/);
    }
  });

  test("a granted permission lets the agent go on", async (t) => {
    const terminal = await open(t, "correct", { permissions: "ask" });
    await terminal.send("Go");
    await terminal.expect("$ printf PROOF");
    await terminal.approve();
    await terminal.expect("ALL-DONE");
    await terminal.finish();
    assert.ok(existsSync(join(terminal.artifacts.workspace, "ran.txt")));
  });

  test("a denied permission is not a successful session", async (t) => {
    const terminal = await open(t, "correct", { permissions: "ask" });
    await terminal.send("Go");
    await terminal.deny();
    await terminal.expect("Conversation interrupted");
    // The turn has no end, and the agent takes input again.
    await terminal.ready();
    const error = await terminal.finish().catch((reason: unknown) => reason);
    assert.ok(error instanceof TerminalError, String(error));
    assert.deepEqual(codes(error.result.issues), ["missing-step"]);
    assert.match(error.message, /Last screen:\n.*■ Conversation interrupted/s);
    assert.equal(existsSync(join(terminal.artifacts.workspace, "ran.txt")), false);
  });

  for (const mode of ["asks-again", "asks-again-later"]) {
    test(`deny() is over only when the agent is idle and asks nothing, mode "${mode}"`, async (t) => {
      const terminal = await open(t, mode, { permissions: "ask" });
      await terminal.send("Go");
      await terminal.deny();
      assert.match(await terminal.screen(), /■ Conversation interrupted/);
      await terminal.ready({ timeoutMs: 5_000 });
      const { issues } = await terminal.close();
      assert.deepEqual(codes(issues), ["missing-step"]);
      assert.equal(existsSync(join(terminal.artifacts.workspace, "ran.txt")), false);
    });
  }

  test("a request for a title does not answer a question", async (t) => {
    const options: Partial<TerminalOptions> = { permissions: "ask" };
    const [granted, denied] = await Promise.all([
      open(t, "late-title", options),
      open(t, "late-title", options),
    ]);
    await Promise.all([granted.send("Go"), denied.send("Go")]);
    await Promise.all([granted.approve(), denied.deny()]);
    await Promise.all([granted.expect("ALL-DONE"), denied.expect("Conversation interrupted")]);
    for (const terminal of [granted, denied]) {
      assert.ok(terminal.journal().some(({ outcome }) => outcome.kind === "background"));
    }
    await granted.finish();
  });

  test("a resized question is not an answered one", async (t) => {
    // This agent ignores keys for a longer time after its question appears.
    const terminal = await open(t, "late-title", { permissions: "ask" });
    await terminal.send("Go");
    await terminal.expect("1. Yes, proceed");
    const approved = terminal.approve();
    await delay(200);
    await terminal.resize(30, 30);
    await approved;
    assert.ok(existsSync(join(terminal.workspace, "ran.txt")));
    await terminal.expect("ALL-DONE");
    await terminal.finish();
  });

  test("a failed wait names the reason that the model gave", async (t) => {
    const terminal = await open(t, "wrong-output");
    await terminal.send("Go");
    await terminal.expect("model error 400");
    const error = await screenError(terminal.expect("ALL-DONE", { timeoutMs: 100 }));
    assert.match(
      error.message,
      /Request 3 was rejected: the result of "call_det_1" does not contain "PROOF"/,
    );
    const { issues } = await terminal.close();
    assert.deepEqual(codes(issues), ["unexpected-result", "missing-step"]);
  });

  test("the time limit stops the agent and ends every wait", async (t) => {
    const terminal = await open(t, "hangs", { timeoutMs: 3_000 });
    await terminal.send("Go");
    const pid = JSON.parse(readFileSync(join(terminal.workspace, "pid.json"), "utf8"));
    const error = await screenError(terminal.expect("ALL-DONE", { timeoutMs: 50_000 }));
    assert.match(
      error.message,
      /^The session reached its limit of 3000 ms before the agent could show "ALL-DONE"/,
    );
    await assertGone(pid);
    // The last screen still has the input area.
    const late = await screenError(terminal.ready());
    assert.match(
      late.message,
      /^The session reached its limit of 3000 ms before the agent could accept a prompt\./,
    );
    const result = await terminal.close();
    assert.deepEqual(codes(result.issues), ["timeout", "missing-step"]);
    assert.deepEqual([result.timedOut, result.exitCode], [true, null]);
    assert.match(readFileSync(result.artifacts.screen, "utf8"), /• Running/);
    assert.match(readFileSync(result.artifacts.recording, "utf8"), /• Running/);
    const journal = JSON.parse(readFileSync(result.artifacts.journal, "utf8"));
    assert.equal(journal.length, result.journal.length);
    const report = JSON.parse(readFileSync(result.artifacts.report, "utf8"));
    assert.deepEqual([report.ok, codes(report.issues)], [false, codes(result.issues)]);
    assert.equal(existsSync(result.sandboxRoot), false);
  });

  test("an agent that does not quit is stopped", async (t) => {
    const terminal = await open(t, "ignores-quit");
    await terminal.send("Go");
    await terminal.expect("ALL-DONE");
    const { exitCode } = await terminal.finish();
    assert.equal(exitCode, null);
    await assertGone(saved(terminal, "pid.json"));
  });

  // More text than the terminal keeps for an agent that does not read it.
  const unread = "word ".repeat(4_000);

  test("the time limit ends a write that the agent does not read", async (t) => {
    const terminal = await open(t, "never-reads", { timeoutMs: 3_000 });
    const error = await screenError(terminal.send(unread));
    assert.match(
      error.message,
      /^The session reached its limit of 3000 ms before the agent could read its input\./,
    );
    const { issues, sandboxRoot } = await terminal.close();
    assert.deepEqual(codes(issues), ["timeout", "missing-step", "missing-step"]);
    assert.equal(existsSync(sandboxRoot), false);
  });

  test("a wait ends on time although the agent does not read its input", async (t) => {
    const terminal = await open(t, "never-reads");
    await terminal.ready();
    const start = performance.now();
    const error = await screenError(terminal.send(unread, { timeoutMs: 500 }));
    const duration = performance.now() - start;
    assert.match(error.message, /^The agent did not read its input within 500 ms\./);
    assert.match(error.screen, /› Ask anything/);
    // The cleanup gives the driver 2 seconds. That time must not extend a wait.
    assert.ok(duration < 1_800, `The wait took ${duration} ms.`);
    const { issues } = await terminal.close();
    assert.deepEqual(codes(issues), ["missing-step", "missing-step"]);
  });

  test("a screen that arrives after the limit leads to no success and no key", async (t) => {
    const terminal = await open(t, "correct", { permissions: "ask" });
    await terminal.send("Go");
    await terminal.expect("1. Yes, proceed");
    const { tui } = terminal;
    const read = tui.state.bind(tui);
    const state = t.mock.method(tui, "state", async () => {
      const screen = await read();
      // Blocks the event loop, so that the screen is there before a timer can end the wait.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
      return screen;
    });
    const press = t.mock.method(tui, "press");
    const shown = await screenError(terminal.expect("1. Yes, proceed", { timeoutMs: 100 }));
    assert.match(shown.message, /^The agent did not show "1\. Yes, proceed" within 100 ms\./);
    const asked = await screenError(terminal.approve({ timeoutMs: 100 }));
    assert.match(asked.message, /^The agent did not ask for a permission within 100 ms\./);
    assert.equal(press.mock.callCount(), 0);
    state.mock.restore();
    await terminal.approve();
    await terminal.expect("ALL-DONE");
    await terminal.finish();
  });

  test("the limit of a wait includes the time until the agent is ready", async (t) => {
    // This agent never shows the submitted prompt.
    const terminal = await open(t, "ignores-enter");
    await terminal.ready();
    const { tui } = terminal;
    const read = tui.state.bind(tui);
    // send() reads the screen first to see whether the agent is ready. The start of the agent is not part
    // of the measured time, because it takes longer on a busy machine.
    const state = t.mock.method(tui, "state");
    state.mock.mockImplementationOnce(async () => {
      await delay(1_200);
      return read();
    });
    const start = performance.now();
    const error = await screenError(terminal.send("Go", { timeoutMs: 2_000 }));
    assert.match(
      error.message,
      /^The agent did not show the prompt in the conversation within 2000 ms\./,
    );
    assert.ok(performance.now() - start < 2_600);
  });

  test("close() ends a write that the agent does not read", async (t) => {
    const terminal = await open(t, "never-reads");
    await terminal.ready();
    const sent = assert.rejects(terminal.send(unread), /already ended/);
    await delay(500);
    const { issues, exitCode, sandboxRoot } = await terminal.close();
    assert.deepEqual([codes(issues), exitCode], [["missing-step", "missing-step"], null]);
    assert.equal(existsSync(sandboxRoot), false);
    await sent;
  });

  for (const end of ["close()", "the time limit"]) {
    test(`a command that left the sandbox does not survive ${end}`, async (t) => {
      const terminal = await open(t, "detaches", { timeoutMs: end === "close()" ? 60_000 : 3_000 });
      await terminal.ready();
      const pid = JSON.parse(readFileSync(join(terminal.workspace, "command.json"), "utf8"));
      if (end !== "close()") {
        await screenError(terminal.expect("NEVER", { timeoutMs: 50_000 }));
        await assertGone(pid);
      }
      const { issues, timedOut } = await terminal.close();
      assert.equal(timedOut, end !== "close()");
      assert.ok(!codes(issues).includes("cleanup"));
      await assertGone(pid);
    });
  }

  const early: [string, RegExp, string[]][] = [
    [
      "ends-at-once",
      /^The agent ended with exit code 3 before it could accept a prompt\./,
      ["exit", "missing-step", "missing-step"],
    ],
    [
      "crashes",
      /^The agent ended with exit code 7 before it could show/,
      ["exit", "missing-step", "missing-step"],
    ],
    [
      "never-ready",
      /^The agent did not accept a prompt within 2000 ms\./,
      ["missing-step", "missing-step"],
    ],
    [
      "ignores-enter",
      /^The agent did not show the prompt in the conversation within 2000 ms\./,
      ["missing-step", "missing-step"],
    ],
  ];
  for (const [mode, message, expected] of early) {
    test(`an agent in mode "${mode}" fails the wait with its last screen`, async (t) => {
      const terminal = await open(t, mode);
      const error = await screenError(
        terminal
          .send("Go", { timeoutMs: 2_000 })
          .then(() => terminal.expect("ALL-DONE", { timeoutMs: 2_000 })),
      );
      assert.match(error.message, message);
      const { issues, sandboxRoot } = await terminal.close();
      assert.deepEqual(codes(issues), expected);
      assert.equal(existsSync(sandboxRoot), false);
    });
  }

  test("text that was on the screen before is not the submitted prompt", async (t) => {
    const terminal = await open(t, "ignores-enter");
    const banner = "Scripted TUI. An earlier session ended with ALL-DONE.";
    const error = await screenError(terminal.send(banner, { timeoutMs: 2_000 }));
    assert.match(error.message, /did not show the prompt in the conversation/);
    assert.ok(!terminal.journal().some(({ outcome }) => outcome.kind === "step"));
  });

  test("an agent that ended does not accept a prompt", async (t) => {
    const terminal = await open(t, "crashes");
    await screenError(terminal.send("Go").then(() => terminal.expect("ALL-DONE")));
    const error = await screenError(terminal.ready());
    assert.match(error.message, /^The agent ended with exit code 7 before it could accept a prompt\./);
    assert.match(error.screen, /› Ask anything/);
  });

  test("a resized terminal shows the same output", async (t) => {
    const terminal = await open(t, "correct", { cols: 60, rows: 20 });
    await terminal.send("Go");
    await terminal.expect("ALL-DONE");
    await terminal.resize(100, 30);
    await terminal.expect("ALL-DONE");
    const { cols, rows } = await terminal.tui.getSize();
    assert.deepEqual([cols, rows], [100, 30]);
    await terminal.finish();
  });

  test("concurrent sessions share nothing", async (t) => {
    const modes = ["correct", "wrong-output", "correct"];
    const terminals = await Promise.all(modes.map((mode) => open(t, mode)));
    await Promise.all(terminals.map((terminal, index) => terminal.send(`Go ${index}`)));
    await Promise.all(
      terminals.map((terminal, index) => terminal.expect(index === 1 ? "model error" : "ALL-DONE")),
    );
    const results = await Promise.all(terminals.map((terminal) => terminal.close()));
    assert.deepEqual(
      results.map(({ issues }) => codes(issues)),
      [[], ["unexpected-result", "missing-step"], []],
    );
    results.forEach(({ artifacts }, index) => {
      const screen = readFileSync(artifacts.screen, "utf8");
      assert.deepEqual(
        [0, 1, 2].filter((other) => screen.includes(`Go ${other}`)),
        [index],
      );
    });
  });

  test("a session takes one prompt and only plain text", async (t) => {
    const terminal = await open(t, "correct");
    await assert.rejects(terminal.send(" "), SetupError);
    for (const prompt of ["Go\x1b[201~", "a\tb", "a\r\nb"]) {
      await assert.rejects(terminal.send(prompt), /must not contain tabs or control characters/);
    }
    await assert.rejects(terminal.send("?!"), /must contain a letter or a digit/);
    await assert.rejects(terminal.expect(""), /must not be empty/);
    await assert.rejects(terminal.expect(" \n"), /must not be empty/);
    await terminal.send("\n  Go  \n");
    await assert.rejects(terminal.send("Go on"), /takes one prompt/);
    await terminal.expect("ALL-DONE");
    await terminal.finish();
  });

  test("only one of two simultaneous prompts is entered", async (t) => {
    const terminal = await open(t, "correct");
    const sent = await Promise.allSettled([terminal.send("Go"), terminal.send("Go on")]);
    const rejected = sent.flatMap((outcome) => (outcome.status === "rejected" ? [outcome.reason] : []));
    assert.equal(rejected.length, 1);
    assert.match(
      String(rejected[0]),
      /only one of send\(\), stop\(\), resume\(\) and fork\(\) at a time/,
    );
    await terminal.expect("ALL-DONE");
    await terminal.finish();
  });

  /** Steps that were served, as "turn.step". */
  const served = (terminal: Terminal) =>
    terminal
      .journal()
      .flatMap(({ outcome }) => (outcome.kind === "step" ? `${outcome.turn}.${outcome.step}` : []));

  // In 12 rows, each turn pushes the one before out of the screen, so the screen always looks the same.
  const sizes: [string, number][] = [
    ["correct", 40],
    ["correct", 12],
    ["instant", 40],
    ["instant", 12],
  ];
  for (const [mode, rows] of sizes) {
    test(`equal turns lead to new output each time, mode "${mode}", ${rows} rows`, async (t) => {
      const terminal = await open(t, mode, { model: conversation(model, model, model), rows });
      const expected: string[] = [];
      for (const turn of [1, 2, 3]) {
        await terminal.send("Go");
        await terminal.expect("ALL-DONE");
        expected.push(`${turn}.1`, `${turn}.2`);
        // An answer of an earlier turn on the screen would be found before the model served this one.
        assert.deepEqual(served(terminal), expected);
      }
      const { journal } = await terminal.finish();
      assert.deepEqual(
        journal.flatMap(({ toolResults }) => toolResults.map(({ callId }) => callId)),
        ["call_det_1", "call_det_2_1", "call_det_3_1"],
      );
      // The agent asked for a title in every turn, and that started no turn.
      assert.equal(journal.filter(({ outcome }) => outcome.kind === "background").length, 3);
      await assert.rejects(terminal.send("Go"), /the model has no turn after turn 3/);
    });
  }

  // A long prompt pushes the turn before out of the screen, until the agent clears its input area.
  const prompts: [string, number][] = [
    ["Go\nline2\nline3\nline4\nline5", 12],
    ["Go", 12],
    ["Go", 40],
  ];
  for (const mode of ["correct", "instant"]) {
    for (const [prompt, rows] of prompts) {
      const lines = prompt.split("\n").length;
      test(`an equal prompt hides the output before it, mode "${mode}", ${rows} rows, prompt lines: ${lines}`, async (t) => {
        const say = (text: string) => turn(shell("printf PROOF", { expect: "PROOF" }), reply(text));
        const terminal = await open(t, mode, { model: conversation(say("OLD"), say("NEW")), rows });
        await terminal.send(prompt);
        await terminal.expect("OLD");
        await terminal.send(prompt);
        await screenError(terminal.expect("OLD", { timeoutMs: 1_000 }));
        await terminal.expect("NEW");
        await terminal.finish();
      });
    }
  }

  for (const rows of [40, 12]) {
    for (const permissions of ["scenario", "ask"] as const) {
      test(`an earlier turn whose output still changes is not the new one, ${rows} rows, permissions "${permissions}"`, async (t) => {
        const options = { model: conversation(model, model, model), rows, permissions };
        const terminal = await open(t, "folds-late", options);
        for (const turn of [1, 2, 3]) {
          await terminal.send("Go");
          if (permissions === "ask") await terminal.approve();
          await terminal.expect("ALL-DONE");
          assert.equal(served(terminal).length, turn * 2);
        }
        await terminal.finish();
      });
    }
  }

  test("the prompt of an earlier turn is not the submitted one", async (t) => {
    const terminal = await open(t, "ignores-second-enter", { model: conversation(model, model) });
    await terminal.send("Go");
    await terminal.expect("ALL-DONE");
    const error = await screenError(terminal.send("Go", { timeoutMs: 2_000 }));
    assert.match(error.message, /^The agent did not show the prompt in the conversation within 2000 ms/);
    assert.deepEqual(served(terminal), ["1.1", "1.2"]);
  });

  // In 30 columns, the agent has no room for its whole progress line.
  for (const cols of [120, 30]) {
    test(`a prompt waits until the agent finished the turn before, ${cols} columns`, async (t) => {
      // This agent shows its reply some time before its turn ends.
      const terminal = await open(t, "finishes-late", { model: conversation(model, model), cols });
      await terminal.send("Go");
      await terminal.expect("ALL-DONE");
      await terminal.send("Go on");
      await terminal.expect("ALL-DONE");
      await terminal.finish();
      assert.equal(existsSync(join(terminal.artifacts.workspace, "steered.txt")), false);
    });
  }

  for (const text of [
    "Elapsed time (12s • escape sequences enabled)",
    "Working (3s • esc to interrupt)",
  ]) {
    test(`a reply that looks like progress does not block the next prompt: ${text}`, async (t) => {
      const say = turn(shell("printf PROOF"), reply(text));
      // In 12 rows, the reply is where the progress was.
      const terminal = await open(t, "correct", { model: conversation(say, say), rows: 12 });
      for (const prompt of ["Go", "Go on"]) {
        await terminal.send(prompt, { timeoutMs: 5_000 });
        // The progress can have the same words, so the next prompt must wait for the end of the turn.
        await terminal.ready();
      }
      await terminal.expect(text);
      await terminal.finish();
      assert.equal(existsSync(join(terminal.artifacts.workspace, "steered.txt")), false);
    });
  }

  test("an agent that looks idle during its turn is not ready", async (t) => {
    const terminal = await open(t, "looks-idle", { model: conversation(model, model) });
    await terminal.send("Go");
    await terminal.expect("Running");
    const error = await screenError(terminal.ready({ timeoutMs: 500 }));
    assert.match(error.message, /^The agent did not accept a prompt within 500 ms/);
    assert.doesNotMatch(error.screen, /esc to interrupt/);
    assert.deepEqual(served(terminal), ["1.1"]);
    writeFileSync(join(terminal.workspace, "continue.txt"), "");
    await terminal.ready();
    assert.deepEqual(served(terminal), ["1.1", "1.2"]);
    // This agent still shows its progress for some time after the reply.
    const screen = await terminal.screen();
    assert.match(screen, /• ALL-DONE/);
    assert.doesNotMatch(screen, /esc to interrupt/);
    await terminal.send("Go on");
    await terminal.expect("ALL-DONE");
    await terminal.finish();
    assert.equal(existsSync(join(terminal.artifacts.workspace, "steered.txt")), false);
  });

  test("a screen from before the end of a turn does not make the agent ready", async (t) => {
    const terminal = await open(t, "looks-idle");
    await terminal.send("Go");
    await terminal.expect("Running");
    const { tui } = terminal;
    const { state } = tui;
    const read = () => Reflect.apply(state, tui, []);
    let isHeld = false;
    t.mock.method(tui, "state", async () => {
      const screen = await read();
      if (isHeld) return screen;
      isHeld = true;
      // The turn ends before the driver delivers this idle screen. The agent shows its progress again then.
      writeFileSync(join(terminal.workspace, "continue.txt"), "");
      for (let i = 0; i < 400 && !(await read()).text.includes("• ALL-DONE"); i += 1) await delay(25);
      return screen;
    });
    await terminal.ready();
    assert.ok(isHeld);
    const screen = await terminal.screen();
    assert.match(screen, /• ALL-DONE/);
    assert.doesNotMatch(screen, /esc to interrupt/);
    await terminal.finish();
  });

  test("a line that looks like progress counts as progress when its style is not known", async (t) => {
    const say = turn(reply("Working (3s • esc to interrupt)"));
    const terminal = await open(t, "correct", { model: conversation(say, say) });
    await terminal.send("Go");
    await terminal.ready();
    const cells = t.mock.method(terminal.tui, "cells", async () => {
      throw new Error("The driver does not tell the style.");
    });
    await screenError(terminal.ready({ timeoutMs: 500 }));
    assert.ok(cells.mock.callCount() > 0);
    cells.mock.restore();
    await terminal.send("Go");
    await terminal.ready();
    await terminal.finish();
  });

  test("a short turn has ended only when the agent stays idle", async (t) => {
    const terminal = await open(t, "instant", { model: conversation(model, model, model), rows: 12 });
    for (let turn = 1; turn < 3; turn += 1) {
      await terminal.send("Go");
      await terminal.expect("ALL-DONE");
    }
    await terminal.ready();
    const { tui } = terminal;
    const { press, state } = tui;
    const read = () => Reflect.apply(state, tui, []);
    const isWorking = (text: string) => text.includes("esc to interrupt");
    // The third turn can look exactly like this one. Then only the idle agent tells that it has ended.
    const idle = await read();
    assert.match(idle.text, /› Go\n.*• ALL-DONE/s);
    assert.equal(isWorking(idle.text), false);
    const busy = { ...idle, text: `${idle.text.trimEnd()} · esc to interrupt` };
    // The agent looks idle for one read, works for longer than the wait, and does both once more.
    const phases = [idle, ...Array(12).fill(busy), idle, ...Array(12).fill(busy)];
    let isOver = false;
    t.mock.method(tui, "press", async (...args: Parameters<typeof press>) => {
      await Reflect.apply(press, tui, args);
      // No read sees the new prompt appear, because the key returns only after the whole turn.
      for (let i = 0; i < 800 && !isOver; i += 1) {
        await delay(25);
        isOver = served(terminal).includes("3.2") && !isWorking((await read()).text);
      }
      assert.ok(isOver, "The third turn did not end.");
    });
    t.mock.method(tui, "state", async () => (isOver ? (phases.shift() ?? idle) : read()));
    await terminal.send("Go");
    assert.equal(phases.length, 0, "The prompt counted as submitted while the agent still worked.");
    await terminal.expect("ALL-DONE");
    await terminal.finish();
  });

  test("prompts that follow each other directly do not mix", async (t) => {
    const terminal = await open(t, "correct", { model: conversation(model, model) });
    await terminal.send("Go");
    await terminal.send("Go on");
    assert.deepEqual(served(terminal).slice(0, 2), ["1.1", "1.2"]);
    await terminal.expect("ALL-DONE");
    await terminal.finish();
    assert.equal(existsSync(join(terminal.artifacts.workspace, "steered.txt")), false);
  });

  test("only one of two simultaneous prompts is entered in a later turn", async (t) => {
    const terminal = await open(t, "correct", { model: conversation(model, model, model) });
    await terminal.send("Go");
    const sent = await Promise.allSettled([terminal.send("Go on"), terminal.send("Go on")]);
    assert.deepEqual(sent.map(({ status }) => status).sort(), ["fulfilled", "rejected"]);
    await terminal.expect("ALL-DONE");
    // The rejected prompt did not use up a turn.
    await terminal.send("Go on");
    await terminal.expect("ALL-DONE");
    await terminal.finish();
  });

  const repeated =
    /Request 5 was rejected: turn 1, step 1 was already served\. A request for turn 2 has the turns before it/;
  const broken: [string, string, RegExp, string][] = [
    ["replays", "Go", repeated, "duplicate-step"],
    ["replays", "Continue", repeated, "duplicate-step"],
    // Without the history, a repeated prompt cannot be told from a repeated request.
    ["forgets", "Go", repeated, "duplicate-step"],
    [
      "forgets",
      "Continue",
      /Request 5 was rejected: it does not continue the conversation\. Earlier model outputs: none\./,
      "unexpected-request",
    ],
  ];
  for (const [mode, prompt, message, code] of broken) {
    test(`an agent in mode "${mode}" does not start the next turn with "${prompt}"`, async (t) => {
      const terminal = await open(t, mode, { model: conversation(model, model) });
      await terminal.send("Go");
      await terminal.expect("ALL-DONE");
      await terminal.send(prompt);
      await terminal.expect("model error 400");
      const error = await screenError(terminal.expect("ALL-DONE", { timeoutMs: 100 }));
      assert.match(error.message, message);
      assert.deepEqual(served(terminal), ["1.1", "1.2"]);
      const { artifacts, issues } = await terminal.close();
      assert.deepEqual(codes(issues), [code, "missing-step", "missing-step"]);
      const saved = JSON.parse(readFileSync(artifacts.journal, "utf8"));
      assert.deepEqual(saved[4].issue, issues[0]);
    });
  }

  const held = turn(shell("printf PROOF", { expect: "PROOF" }), checkpoint("ran"), reply("ALL-DONE"));

  test("a checkpoint holds the reply of each turn until its handler is done", async (t) => {
    const turns: number[] = [];
    const terminal = await open(t, "correct", {
      model: conversation(held, held),
      checkpoints: {
        async ran({ turn }) {
          turns.push(turn);
          assert.equal((await terminal.screen()).split("• ALL-DONE").length, turn);
          // The agent works, so it takes no prompt.
          await screenError(terminal.ready({ timeoutMs: 200 }));
        },
      },
    });
    for (const prompt of ["Go", "Go"]) {
      await terminal.send(prompt);
      await terminal.expect("ALL-DONE");
    }
    await terminal.finish();
    assert.deepEqual(turns, [1, 2]);
  });

  test("send() does not wait for a checkpoint of its turn, also when the screen has room for one turn", async (t) => {
    let release = () => {};
    const sent = new Promise<void>((resolve) => (release = resolve));
    const terminal = await open(t, "folds-late", {
      model: conversation(model, held),
      rows: 12,
      checkpoints: { ran: () => sent },
    });
    await terminal.send("Go");
    await terminal.expect("ALL-DONE");
    await terminal.send("Go", { timeoutMs: 10_000 });
    release();
    await terminal.expect("ALL-DONE");
    assert.equal(served(terminal).length, 4);
    await terminal.finish();
  });

  test("a failed checkpoint ends every wait at once with its error", async (t) => {
    const cause = new assert.AssertionError({ message: "The parser is wrong." });
    const checkpoints = { ran: () => Promise.reject(cause) };
    const terminal = await open(t, "correct", { model: conversation(held, held), checkpoints });
    await terminal.ready();
    const start = performance.now();
    // The checkpoint can fail before send() has seen the prompt on the screen.
    const first = () => terminal.send("Go").then(() => terminal.expect("ALL-DONE"));
    for (const wait of [first, () => terminal.send("Go on")]) {
      const error = await screenError(wait());
      assert.equal(error.cause, cause);
      assert.match(
        error.message,
        /^The agent cannot .*, because the checkpoint "ran" before turn 1, step 2 failed\.\n.*The parser is wrong\./,
      );
    }
    assert.ok(performance.now() - start < 10_000);
    const error = await terminal.finish().catch((reason: unknown) => reason);
    assert.ok(error instanceof TerminalError, String(error));
    assert.equal(error.cause, cause);
    assert.deepEqual(codes(error.result.issues), [
      "checkpoint",
      "missing-step",
      "missing-step",
      "missing-step",
    ]);
  });

  test("after a failed checkpoint, no wait succeeds with what the screen shows", async (t) => {
    const cause = new assert.AssertionError({ message: "The parser is wrong." });
    const checkpoints = { ran: () => Promise.reject(cause) };
    const terminal = await open(t, "correct", { model: held, checkpoints });
    await terminal.send("Go").catch((error) => assert.ok(error instanceof ScreenError, String(error)));
    while (!(await terminal.screen()).includes("model error 400")) await delay(25);
    assert.equal(terminal.journal().at(-1)?.outcome.kind, "rejected");
    // One after the other, because nobody would handle the error of the second one during the first.
    for (const wait of [() => terminal.ready(), () => terminal.expect("model error 400")]) {
      assert.equal((await screenError(wait())).cause, cause);
    }
  });

  for (const end of ["close()", "the time limit"]) {
    test(`${end} ends a checkpoint and a snapshot that still wait`, async (t) => {
      let enter = () => {};
      const entered = new Promise<void>((resolve) => (enter = resolve));
      const checkpoints = {
        ran: () => {
          enter();
          return new Promise<void>(() => {});
        },
      };
      const timeoutMs = end === "close()" ? 60_000 : 4_000;
      const terminal = await open(t, "correct", { model: held, checkpoints, timeoutMs });
      await terminal.send("Go");
      await entered;
      const snapshot = terminal.history.snapshot({ until: () => false, timeoutMs: 50_000 });
      const failed = snapshot.catch((error: unknown) => error);
      if (end !== "close()") {
        const error = await screenError(terminal.expect("ALL-DONE", { timeoutMs: 50_000 }));
        assert.match(error.message, /^The session reached its limit of 4000 ms/);
        // Before close(), which would end the snapshot too.
        await failed;
      }
      const { issues, sandboxRoot } = await terminal.close();
      const error = await failed;
      assert.ok(error instanceof SnapshotError, String(error));
      assert.match(
        error.message,
        end === "close()"
          ? /The session has already ended\./
          : /The session reached its limit of 4000 ms\./,
      );
      const expected = ["checkpoint", "missing-step"];
      assert.deepEqual(codes(issues), end === "close()" ? expected : ["timeout", ...expected]);
      assert.equal(existsSync(sandboxRoot), false);
      await assert.rejects(terminal.history.snapshot(), SnapshotError);
    });
  }

  test("a handler that is done after the start of close() does not let its reply through", async (t) => {
    let enter = () => {};
    let release = () => {};
    const entered = new Promise<void>((resolve) => (enter = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    const checkpoints = {
      ran: () => {
        enter();
        return released;
      },
    };
    const terminal = await open(t, "correct", { model: held, checkpoints });
    await terminal.send("Go");
    await entered;
    const closed = terminal.close();
    release();
    const { issues, journal } = await closed;
    assert.deepEqual(codes(issues), ["checkpoint", "missing-step"]);
    assert.match(issues[0]!.message, /The session ended\.$/);
    assert.deepEqual([journal.at(-1)?.status, journal.at(-1)?.outcome.kind], [0, "rejected"]);
  });

  test("a handler that is done after the time limit does not let its reply through", async (t) => {
    const timeoutMs = 4_000;
    let end = Infinity;
    // The agent is stopped only after its processes are listed, which takes longer than this.
    const checkpoints = { ran: () => delay(end - performance.now() + 20) };
    const terminal = await open(t, "correct", { model: held, checkpoints, timeoutMs });
    end = performance.now() + timeoutMs;
    await terminal.send("Go");
    const error = await screenError(terminal.expect("ALL-DONE"));
    assert.match(error.message, /^The session reached its limit of 4000 ms/);
    const { issues, journal } = await terminal.close();
    assert.deepEqual(codes(issues), ["timeout", "checkpoint", "missing-step"]);
    assert.match(issues[1]!.message, /The session reached its limit of 4000 ms\.$/);
    assert.deepEqual([journal.at(-1)?.status, journal.at(-1)?.outcome.kind], [0, "rejected"]);
  });

  test("close() directly after the time limit does not change why a checkpoint ended", async (t) => {
    const checkpoints = { ran: () => new Promise<void>(() => {}) };
    const terminal = await open(t, "correct", { model: held, checkpoints, timeoutMs: 4_000 });
    await terminal.send("Go");
    await terminal.expect("esc to interrupt");
    // The wait ends in the same moment as the time, and not with the next answer of the driver.
    terminal.tui.state = () => new Promise(() => {});
    await screenError(terminal.expect("ALL-DONE"));
    const { issues } = await terminal.close();
    assert.deepEqual(codes(issues), ["timeout", "checkpoint", "missing-step"]);
    assert.match(issues[1]!.message, /The session reached its limit of 4000 ms\.$/);
  });

  test("no wait succeeds between the time limit and the end of the agent", async (t) => {
    const checkpoints = { ran: () => new Promise<void>(() => {}) };
    const terminal = await open(t, "correct", { model: held, checkpoints, timeoutMs: 4_000 });
    await terminal.send("Go");
    await terminal.expect("esc to interrupt");
    // The model ends the wait at the limit. The agent is stopped only after its processes are listed.
    while (terminal.journal().at(-1)?.outcome.kind !== "rejected") await delay(1);
    const error = await screenError(terminal.expect("esc to interrupt"));
    assert.match(error.message, /^The session reached its limit of 4000 ms/);
    assert.deepEqual(codes((await terminal.close()).issues), ["timeout", "checkpoint", "missing-step"]);
  });

  test("an agent that ends in a later turn fails the wait and the session", async (t) => {
    const terminal = await open(t, "crashes-later", { model: conversation(model, model) });
    await terminal.send("Go");
    await terminal.expect("ALL-DONE");
    const error = await screenError(
      terminal.send("Go").then(() => terminal.expect("ALL-DONE", { timeoutMs: 5_000 })),
    );
    assert.match(error.message, /^The agent ended with exit code 7 before it could show/);
    const { issues } = await terminal.close();
    assert.deepEqual(codes(issues), ["exit", "missing-step", "missing-step"]);
    assert.match(issues[1]!.message, /^Turn 2, step 1 \(shell\) was never served\.$/);
  });

  test("each turn asks for its own permission", async (t) => {
    const terminal = await open(t, "correct", {
      model: conversation(model, model, model),
      permissions: "ask",
    });
    for (const turn of [1, 2]) {
      await terminal.send("Go");
      await terminal.approve();
      await terminal.expect("ALL-DONE");
      assert.equal(served(terminal).length, turn * 2);
    }
    await terminal.send("Go");
    await terminal.deny();
    await terminal.expect("Conversation interrupted");
    const { issues } = await terminal.close();
    assert.deepEqual(codes(issues), ["missing-step"]);
  });

  test("a denied turn has no reply, so no prompt can follow it", async (t) => {
    const terminal = await open(t, "correct", {
      model: conversation(model, model),
      permissions: "ask",
    });
    await terminal.send("Go");
    await terminal.deny();
    const error = await screenError(terminal.send("Go on", { timeoutMs: 1_000 }));
    assert.match(error.message, /^The agent did not finish turn 1 within 1000 ms\./);
    const { issues } = await terminal.close();
    assert.deepEqual(codes(issues), ["missing-step", "missing-step", "missing-step"]);
  });

  /** Every process of the scripted agent in a workspace, in order. */
  const startsIn = (workspace: string): { pid: number; args: string[] }[] =>
    readFileSync(join(workspace, "processes.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));

  /** Plays one turn that looks like every other one. */
  const play = async (terminal: Terminal) => {
    await terminal.send("Go");
    await terminal.expect("ALL-DONE");
  };

  test("a restart continues the conversation in a new process", async (t) => {
    const args = ["--one", "two  words"];
    const terminal = await open(t, "correct", { model: conversation(model, model, model), args });
    await terminal.resize(100, 30);
    await play(terminal);
    const [first] = startsIn(terminal.workspace);
    const { tui } = terminal;
    await terminal.stop();
    await assertGone(first!.pid);

    // The session goes on without a process.
    assert.deepEqual(served(terminal), ["1.1", "1.2"]);
    const paths = await terminal.history.snapshot();
    assert.equal(paths.length, 1);
    assert.equal(readFileSync(paths[0]!, "utf8").trim().split("\n").length, 1);
    const isStopped = /^Error: The agent is stopped\. Call resume\(\) to start it again\.$/;
    const uses = [
      () => terminal.ready(),
      () => terminal.send("Go"),
      () => terminal.expect("ALL-DONE"),
      () => terminal.approve(),
      () => terminal.resize(80, 24),
      () => terminal.screen(),
      () => terminal.stop(),
      async () => terminal.tui,
    ];
    for (const use of uses) await assert.rejects(use(), isStopped);

    await terminal.resume();
    assert.notEqual(terminal.tui, tui);
    assert.deepEqual(await terminal.tui.getSize(), { cols: 100, rows: 30 });
    // Until the next prompt, the whole screen counts, with the turns that the new process draws again.
    await terminal.expect("An earlier session ended");
    for (const turn of [2, 3]) {
      await play(terminal);
      assert.equal(served(terminal).length, turn * 2);
    }

    const { artifacts, journal, processes, exitCode, issues } = await terminal.finish();
    assert.deepEqual([issues, exitCode], [[], 0]);
    const steps = journal.filter(({ outcome }) => outcome.kind === "step");
    const ids = [...new Set(steps.map(({ conversationId }) => conversationId))];
    assert.equal(ids.length, 1);
    const starts = startsIn(artifacts.workspace);
    assert.deepEqual(
      starts.map((start) => start.args),
      [args, ["resume", ids[0], ...args]],
    );
    const file = (name: string) => join(artifacts.dir, name);
    assert.deepEqual(processes, [
      {
        pid: starts[0]!.pid,
        exitCode: 0,
        screen: file("screen-1.txt"),
        recording: file("terminal-1.cast"),
      },
      { pid: starts[1]!.pid, exitCode: 0, screen: artifacts.screen, recording: artifacts.recording },
    ]);
    assert.notEqual(starts[0]!.pid, starts[1]!.pid);
    const replies = processes.map(
      ({ screen }) => readFileSync(screen, "utf8").split("• ALL-DONE").length,
    );
    assert.deepEqual(replies, [2, 4]);
    for (const { pid, recording } of processes) {
      const cast = readFileSync(recording, "utf8");
      assert.match(cast, /• ALL-DONE/);
      const markers = [...cast.matchAll(/Process (\d+) starts/g)].map(([, marker]) => Number(marker));
      assert.deepEqual(markers, [pid]);
    }
    assert.deepEqual(JSON.parse(readFileSync(artifacts.report, "utf8")).processes, processes);
  });

  const wrong: [string, SendOptions, RegExp][] = [
    [
      "resumes-fresh",
      {},
      /Request 5 was rejected: it does not continue the conversation\. Earlier model outputs: none\./,
    ],
    [
      "resumes-copy",
      {},
      /Request 5 was rejected: it has the same history, but it belongs to the conversation "[^"]+" instead of "/,
    ],
    // The copy has the expected replies too, but the option does not allow another conversation.
    [
      "resumes-copy",
      { history: { includes: ["ALL-DONE"] } },
      /Request 5 was rejected: it has the same history, but it belongs to the conversation "/,
    ],
  ];
  for (const [mode, options, message] of wrong) {
    const how = options.history ? "with" : "without";
    test(`an agent in mode "${mode}" does not continue the conversation, ${how} a history`, async (t) => {
      const terminal = await open(t, mode, { model: conversation(model, model) });
      await play(terminal);
      await terminal.stop();
      await terminal.resume();
      await terminal.send("Go", options);
      await terminal.expect("model error 400");
      const { issues } = await terminal.close();
      assert.match(issues[0]!.message, message);
      assert.deepEqual(codes(issues), ["unexpected-request", "missing-step", "missing-step"]);
    });
  }

  test("an agent that does not find the conversation fails resume()", async (t) => {
    const terminal = await open(t, "cannot-resume", { model: conversation(model, model) });
    await play(terminal);
    await terminal.stop();
    const error = await screenError(terminal.resume());
    assert.match(error.message, /^The agent ended with exit code 4 before it could accept a prompt\./);
    assert.match(error.screen, /No conversation with the ID/);
    const { exitCode, issues, processes } = await terminal.close();
    assert.deepEqual(codes(issues), ["exit", "missing-step", "missing-step"]);
    assert.equal(exitCode, 4);
    assert.deepEqual(
      processes.map((process) => process.exitCode),
      [0, 4],
    );
  });

  test("an agent without an ID for its conversation cannot be resumed", async (t) => {
    const terminal = await open(t, "sends-no-id", { model: conversation(model, model) });
    await play(terminal);
    await terminal.stop();
    await assert.rejects(terminal.resume(), /The agent did not send an ID of its conversation/);
    const { issues, processes } = await terminal.close();
    assert.deepEqual([codes(issues), processes.length], [["missing-step", "missing-step"], 1]);
  });

  test("stop() and resume() are possible only between two turns", async (t) => {
    const terminal = await open(t, "finishes-late", { model: conversation(model, model) });
    await assert.rejects(terminal.stop(), /can stop only after a turn/);
    await assert.rejects(terminal.resume(), /The agent still runs\. Call stop\(\) before resume\(\)/);
    const sent = terminal.send("Go");
    await assert.rejects(
      terminal.stop(),
      /only one of send\(\), stop\(\), resume\(\) and fork\(\) at a time/,
    );
    await sent;
    // The turn goes on, and stop() waits for its end.
    await terminal.stop();
    assert.deepEqual(served(terminal), ["1.1", "1.2"]);
    const resumed = terminal.resume();
    await assert.rejects(
      terminal.send("Go"),
      /only one of send\(\), stop\(\), resume\(\) and fork\(\) at a time/,
    );
    await resumed;
    await play(terminal);
    await terminal.finish();
    await assert.rejects(terminal.stop(), /already ended/);
    await assert.rejects(terminal.resume(), /already ended/);
  });

  test("a turn that does not end keeps the agent running", async (t) => {
    const terminal = await open(t, "hangs", { model: conversation(model, model) });
    await terminal.send("Go");
    const error = await screenError(terminal.stop({ timeoutMs: 500 }));
    assert.match(error.message, /^The agent did not finish turn 1 within 500 ms\./);
    await terminal.expect("Running");
    assert.equal((await terminal.close()).processes.length, 1);
  });

  test("an agent that does not quit fails stop(), and the session can still end it", async (t) => {
    const terminal = await open(t, "ignores-quit", { model: conversation(model, model) });
    await play(terminal);
    const error = await screenError(terminal.stop());
    assert.match(error.message, /^The agent did not end itself\./);
    await assert.rejects(terminal.resume(), /still runs/);
    await play(terminal);
    const { exitCode, issues } = await terminal.finish();
    assert.deepEqual([exitCode, issues], [null, []]);
    await assertGone(saved(terminal, "pid.json"));
  });

  test("no process starts when the model has no turn for it", async (t) => {
    const terminal = await open(t, "correct", { model: conversation(model) });
    await play(terminal);
    await terminal.stop();
    await assert.rejects(terminal.resume(), /the model has no turn after turn 1/);
    const { artifacts, issues, processes } = await terminal.finish();
    assert.deepEqual([issues, processes.length], [[], 1]);
    assert.equal(startsIn(artifacts.workspace).length, 1);
  });

  test("a stopped session can end without a restart", async (t) => {
    const terminal = await open(t, "correct", { model: conversation(model) });
    await play(terminal);
    await terminal.stop();
    const { artifacts, exitCode, processes, sandboxRoot } = await terminal.finish();
    assert.equal(exitCode, 0);
    assert.deepEqual(
      processes.map(({ screen, recording }) => [screen, recording]),
      [[artifacts.screen, artifacts.recording]],
    );
    assert.match(readFileSync(artifacts.screen, "utf8"), /• ALL-DONE/);
    assert.equal(existsSync(sandboxRoot), false);
    await assert.rejects(terminal.screen(), /stopped|ended/);
  });

  test("a command that left the sandbox does not survive stop()", async (t) => {
    const terminal = await open(t, "detaches", { model: conversation(model, model) });
    await terminal.ready();
    const command = JSON.parse(readFileSync(join(terminal.workspace, "command.json"), "utf8"));
    await play(terminal);
    await terminal.stop();
    await assertGone(command);
    assert.deepEqual(codes((await terminal.close()).issues), ["missing-step", "missing-step"]);
  });

  test("the time limit goes on while the agent is stopped", async (t) => {
    const terminal = await open(t, "correct", { model: conversation(model, model), timeoutMs: 5_000 });
    await play(terminal);
    await terminal.stop();
    const pending = terminal.history.snapshot({ until: () => false });
    await assert.rejects(pending, /^SnapshotError:.*The session reached its limit of 5000 ms\./);
    const error = await screenError(terminal.resume());
    assert.match(error.message, /^The session reached its limit of 5000 ms/);
    const { issues, processes, timedOut } = await terminal.close();
    assert.deepEqual(codes(issues), ["timeout", "missing-step", "missing-step"]);
    assert.deepEqual([processes.length, processes[0]!.exitCode, timedOut], [1, 0, true]);
  });

  const moments = [0, 60, 200].flatMap((ms) => [["stop", ms] as const, ["resume", ms] as const]);
  for (const [change, ms] of moments) {
    test(`close() ${ms} ms after the start of ${change}() leaves no process behind`, async (t) => {
      const terminal = await open(t, "correct", { model: conversation(model, model) });
      await play(terminal);
      if (change === "resume") await terminal.stop();
      const changed = terminal[change]().catch((error: unknown) => error);
      await delay(ms);
      const { artifacts, issues, processes, sandboxRoot } = await terminal.close();
      // The change was complete, or it says that the session ended. Nothing else may go wrong.
      const error = await changed;
      if (error !== undefined)
        assert.match(String(error), /^Error: The terminal session has already ended/);
      assert.deepEqual(codes(issues), ["missing-step", "missing-step"]);
      assert.equal(processes.length, change === "stop" ? 1 : 2);
      for (const { pid } of [...processes, ...startsIn(artifacts.workspace)]) await assertGone(pid);
      assert.equal(existsSync(sandboxRoot), false);
    });
  }

  test("send() checks the earlier replies of the conversation", async (t) => {
    const say = (text: string) => turn(shell("printf PROOF"), reply(text));
    const terminal = await open(t, "correct", {
      model: conversation(say("ROOT"), say("ALL-DONE"), say("ALL-DONE")),
    });
    await terminal.send("Go");
    await terminal.expect("ROOT");
    await assert.rejects(terminal.send("Go", { history: {} }), {
      name: "SetupError",
      message: /"history" must have at least one text/,
    });
    await terminal.stop();
    await terminal.resume();
    await terminal.send("Go", { history: { includes: ["ROOT"], excludes: ["ALL-DONE"] } });
    await terminal.expect("ALL-DONE");
    // The prompt has the text, but no reply does.
    const prompt = "Go on after OTHER";
    const includes = ["ROOT", "OTHER"];
    const sent = terminal.send(prompt, { history: { includes } });
    // Too late, because send() has its own copy.
    includes.pop();
    await sent;
    await terminal.expect("model error 400");
    const { issues } = await terminal.close();
    assert.match(issues[0]!.message, /its earlier replies do not include "OTHER"\. /);
    assert.deepEqual(codes(issues), ["unexpected-request", "missing-step", "missing-step"]);
  });
});

test("setup errors leave nothing behind", async (t) => {
  const artifactsDir = await mkdtemp(join(tmpdir(), "determinalism-test-"));
  t.after(() => rm(artifactsDir, { recursive: true, force: true }));
  const cases: [Partial<TerminalOptions>, RegExp][] = [
    [{ cols: 5 }, /"cols" and "rows" must be integers/],
    [{ timeoutMs: 0 }, /"timeoutMs" must be an integer/],
    [{ permissions: "Ask" as never }, /"permissions" must be "scenario" or "ask"/],
    [{ binary: "determinalism-no-such-agent" }, /Cannot find the executable/],
    [{ env: { HOME: "/" } }, /"env" cannot replace HOME/],
    [{ model: { turns: [] } }, /A conversation needs at least one turn/],
  ];
  for (const [extra, message] of cases) {
    await assert.rejects(openTerminal(codex, { model, binary, artifactsDir, ...extra }), (error) => {
      return error instanceof SetupError && message.test(error.message);
    });
  }
  await assert.rejects(openTerminal({ ...claude }, { model }), /must be one that this package exports/);
  assert.deepEqual(await readdir(artifactsDir), []);
});

test("without the terminal driver, only openTerminal() fails", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "determinalism-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repository = fileURLToPath(new URL("..", import.meta.url));
  const installed = join(root, "node_modules/determinalism");
  await mkdir(join(root, "node_modules"), { recursive: true });
  await cp(join(repository, "dist"), join(installed, "dist"), { recursive: true });
  await cp(join(repository, "package.json"), join(installed, "package.json"));
  for (const name of ["@copilotkit", "@types"]) {
    await symlink(join(repository, "node_modules", name), join(root, "node_modules", name));
  }
  const run = (command: string, ...args: string[]) => promisify(execFile)(command, args, { cwd: root });
  const script = `
    import { codex, reply, scenario } from "determinalism";
    import { openTerminal } from "determinalism/terminal";
    const model = scenario([reply("DONE")]);
    const session = await codex.openModel({ model, prompt: "Go", artifactsDir: "artifacts" });
    await session.close();
    console.log(await openTerminal(codex, { model }).catch((error) => error.name + ": " + error.message));
  `;
  await writeFile(join(root, "test.mjs"), script);
  const { stdout } = await run(process.execPath, "test.mjs");
  assert.equal(
    stdout.trim(),
    "SetupError: openTerminal() needs the package @microsoft/tui-test. Install it with: npm install --save-dev @microsoft/tui-test",
  );

  // The types of the main entry point are complete. Both commands reject for an exit code other than 0.
  const consumer = `
    import { codex, reply, scenario, type RunResult, type Session } from "determinalism";
    const model = scenario([reply("DONE")]);
    export const session: Session = await codex.openModel({ model, prompt: "Go" });
    export const run = (): Promise<RunResult> => codex.run({ model, prompt: "Go" });
  `;
  await writeFile(join(root, "use.mts"), consumer);
  const options =
    "--noEmit --strict --module nodenext --target es2023 --types node --skipLibCheck false";
  await run(join(repository, "node_modules/.bin/tsc"), ...options.split(" "), "use.mts").catch((error) =>
    assert.fail(error.stdout),
  );

  // The command-line tool works in the model-only mode.
  await writeFile(join(root, "scenario.json"), JSON.stringify(scenario([reply("DONE")])));
  const tools = [{ type: "function", name: "exec_command" }];
  const request = { model: "test", input: [{ role: "user", content: "Go" }], tools };
  await writeFile(join(root, "request.json"), JSON.stringify(request));
  const client = `curl --silent --show-error --fail "$DETERMINALISM_MODEL_URL/v1/responses" \\
    --header "content-type: application/json" \\
    --header "authorization: Bearer $DETERMINALISM_API_KEY" --data-binary @request.json`;
  const answer = await run(
    process.execPath,
    ...[join(installed, "dist/cli.js"), "with", "--agent", "codex", "--model-only"],
    ...["--scenario", "scenario.json", "--prompt", "Go", "--artifacts-dir", "cli-artifacts"],
    ...["--", "bash", "-c", client],
  );
  assert.match(answer.stdout, /DONE/);
});
