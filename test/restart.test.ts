// What stop(), resume() and the end of a session do when the terminal driver or a process does not cooperate. The
// tests change the driver for the whole process, so they run one after the other.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import files, { rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { describe, type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { TuiTest } from "@microsoft/tui-test";
import { codex, conversation, reply, shell, turn } from "determinalism";
import {
  openTerminal,
  ScreenError,
  type Terminal,
  type TerminalOptions,
  type TerminalResult,
} from "determinalism/terminal";

const binary = fileURLToPath(new URL("support/scripted-tui.mjs", import.meta.url));
const go = turn(shell("printf PROOF", { expect: "PROOF" }), reply("ALL-DONE"));

/** Opens a session with two turns. */
async function open(
  t: TestContext,
  mode = "correct",
  options: Partial<TerminalOptions> = {},
): Promise<Terminal> {
  const terminal = await openTerminal(codex, {
    model: conversation(go, go),
    binary,
    env: { SCRIPTED_TUI: mode },
    ...options,
  });
  t.after(async () => {
    await terminal.close();
    await rm(terminal.artifacts.dir, { recursive: true, force: true });
  });
  return terminal;
}

/** Opens a session with two turns and plays the first one. */
async function openAfterTurn(...options: Parameters<typeof open>): Promise<Terminal> {
  const terminal = await open(...options);
  await play(terminal);
  return terminal;
}

async function play(terminal: Terminal): Promise<void> {
  await terminal.send("Go");
  await terminal.expect("ALL-DONE");
  await terminal.ready();
}

async function failure(call: Promise<unknown>): Promise<Error> {
  const error = await call.then(
    () => assert.fail("The call must fail."),
    (reason: unknown) => reason,
  );
  assert.ok(error instanceof Error, String(error));
  return error;
}

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
};

async function assertGone(pid: number, waitMs = 2_000): Promise<void> {
  assert.ok(Number.isInteger(pid) && pid > 1, String(pid));
  for (const end = performance.now() + waitMs; isAlive(pid); await delay(25)) {
    assert.ok(performance.now() < end, `Process ${pid} is still there.`);
  }
}

/** Every process of the scripted agent in a workspace, in order. */
const pidsIn = (directory: string): number[] =>
  readFileSync(join(directory, "processes.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).pid);

const read = (directory: string, name: string) =>
  JSON.parse(readFileSync(join(directory, name), "utf8"));
/** The process that started last. */
const pidIn = (directory: string): number => read(directory, "pid.json");

/** Replaces the keyboard of the current process with one that never answers. Resolves with the first key. */
function blockKeys(terminal: Terminal): Promise<void> {
  return new Promise((resolve) => {
    terminal.tui.press = () => {
      resolve();
      return new Promise(() => {});
    };
  });
}

type Kill = [pid: number, signal?: string | number];

/** Records every signal of this process. `intercept` returns true for one that must not be sent. */
function watchSignals(t: TestContext, intercept: (...signal: Kill) => boolean = () => false) {
  const { kill } = process;
  const signals: Kill[] = [];
  const mock = t.mock.method(process, "kill", (...signal: Kill) => {
    // Signal 0 only asks whether a process exists.
    if (signal[1] !== 0) signals.push(signal);
    return intercept(...signal) || Reflect.apply(kill, process, signal);
  });
  return { signals, restore: () => mock.mock.restore() };
}

/** Other systems list the processes with their own tools. */
const isLinux = process.platform === "linux";

/** Runs something before the library lists the processes of a Linux system. An error of it is the answer. */
function beforeList(t: TestContext, before: () => void | Promise<void>): void {
  const { readdir } = files;
  t.mock.method(files, "readdir", async (...args: never[]) => {
    if (String(args[0]) === "/proc") await before();
    return Reflect.apply(readdir, files, args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

const codes = ({ issues }: TerminalResult) => issues.map(({ code }) => code);
const MISSING = ["missing-step", "missing-step"];

// The tests replace functions of the process, so they run one after the other, and that takes almost five minutes.
describe("a restart that does not go well", { timeout: 600_000 }, () => {
  test("stop() ends at its own time limit, and the agent goes on", async (t) => {
    const terminal = await openAfterTurn(t, "ignores-quit");
    const started = performance.now();
    const error = await failure(terminal.stop({ timeoutMs: 300 }));
    // All keys together need more than 2 seconds.
    assert.ok(performance.now() - started < 1_500);
    assert.ok(error instanceof ScreenError);
    assert.match(error.message, /^The agent did not end within 300 ms\./);
    await play(terminal);
    const { processes } = await terminal.finish();
    assert.equal(processes.length, 1);
    await assertGone(processes[0]!.pid);
  });

  test("stop() ends at its time limit when the driver does not answer", async (t) => {
    const terminal = await openAfterTurn(t);
    let isPressed = false;
    void blockKeys(terminal).then(() => (isPressed = true));
    const started = performance.now();
    const error = await failure(terminal.stop({ timeoutMs: 1_000 }));
    // The driver itself gets 2 seconds after the key.
    assert.ok(performance.now() - started < 1_900);
    assert.match(error.message, /^The agent did not end within 1000 ms\./);
    assert.ok(isPressed, "The library pressed no key within the limit.");
    const result = await terminal.close();
    assert.deepEqual(codes(result), MISSING);
    await assertGone(result.processes[0]!.pid);
    assert.equal(existsSync(result.sandboxRoot), false);
  });

  test("close() ends the agent while the driver holds stop() back", async (t) => {
    const terminal = await openAfterTurn(t);
    const pressed = blockKeys(terminal);
    const stopped = failure(terminal.stop());
    await pressed;
    const started = performance.now();
    const result = await terminal.close();
    assert.ok(performance.now() - started < 15_000);
    assert.match((await stopped).message, /already ended/);
    assert.deepEqual([codes(result), result.timedOut], [MISSING, false]);
    await assertGone(result.processes[0]!.pid);
    assert.equal(existsSync(result.sandboxRoot), false);
  });

  test("the limit of the session ends the agent while the driver holds stop() back", async (t) => {
    const terminal = await open(t, "correct", { timeoutMs: 8_000 });
    const opened = performance.now();
    await play(terminal);
    const pid = pidIn(terminal.workspace);
    void blockKeys(terminal);
    // The driver gets 2 seconds for an answer, and the limit comes in between.
    await delay(opened + 7_000 - performance.now());
    const error = await failure(terminal.stop());
    assert.match(
      error.message,
      /^The session reached its limit of 8000 ms before the agent could end\./,
    );
    // Before anybody closes the session.
    await assertGone(pid, 10_000);
    const result = await terminal.close();
    assert.deepEqual([codes(result), result.timedOut], [["timeout", ...MISSING], true]);
  });

  test("close() directly after the limit of the session still reports the limit", async (t) => {
    const terminal = await openAfterTurn(t, "correct", { timeoutMs: 5_000 });
    // The library reads the last screen before it ends the agent, and here it waits for the answer.
    const { tui } = terminal;
    const asked = new Promise<void>((resolve) => {
      tui.state = () => {
        resolve();
        return new Promise(() => {});
      };
    });
    await asked;
    const result = await terminal.close();
    assert.deepEqual([codes(result), result.timedOut], [["timeout", ...MISSING], true]);
    const { ok, timedOut } = JSON.parse(readFileSync(result.artifacts.report, "utf8"));
    assert.deepEqual([ok, timedOut], [false, true]);
    await assertGone(result.processes[0]!.pid);
  });

  /** Lets the driver start a process, but holds back its answer. Resolves when the driver got the order. */
  const holdStart = (t: TestContext, held: Promise<unknown>): Promise<void> => {
    const { run } = TuiTest.prototype;
    return new Promise((resolve) => {
      t.mock.method(TuiTest.prototype, "run", async function (this: TuiTest, ...args: never[]) {
        resolve();
        const started = await Reflect.apply(run, this, args);
        await held;
        return started;
      });
    });
  };

  test("a process that starts after the limit of resume() belongs to the session", async (t) => {
    const terminal = await openAfterTurn(t);
    await terminal.stop();
    const first = pidIn(terminal.workspace);
    let release = () => {};
    void holdStart(t, new Promise<void>((resolve) => (release = resolve)));
    const started = performance.now();
    const error = await failure(terminal.resume({ timeoutMs: 300 }));
    assert.ok(performance.now() - started < 1_500);
    assert.match(error.message, /^The agent did not start within 300 ms\./);
    // The next calls wait for the start, and do not start another process.
    const again = failure(terminal.resume());
    const late = await failure(terminal.ready({ timeoutMs: 200 }));
    assert.match(late.message, /^The agent did not complete the call before within 200 ms\./);
    const ready = terminal.ready();
    release();
    await ready;
    assert.match((await again).message, /The agent still runs/);
    await play(terminal);
    const { processes } = await terminal.finish();
    assert.equal(processes.length, 2);
    for (const { pid } of processes) await assertGone(pid);
    assert.equal(processes[0]!.pid, first);
  });

  test("close() waits for a process that still starts, and ends it", async (t) => {
    const terminal = await openAfterTurn(t);
    await terminal.stop();
    const starting = holdStart(t, delay(1_000));
    const resumed = failure(terminal.resume());
    await starting;
    const result = await terminal.close();
    assert.match((await resumed).message, /already ended/);
    assert.deepEqual([codes(result), result.processes.length], [MISSING, 2]);
    for (const { pid } of result.processes) await assertGone(pid);
    assert.equal(existsSync(result.sandboxRoot), false);
  });

  test("a wait after the limit of the session ends at once while a process still starts", async (t) => {
    const terminal = await openAfterTurn(t, "correct", { timeoutMs: 6_000 });
    await terminal.stop();
    let release = () => {};
    void holdStart(t, new Promise<void>((resolve) => (release = resolve)));
    const limit = /^The session reached its limit of 6000 ms before/;
    assert.match((await failure(terminal.resume())).message, limit);
    const started = performance.now();
    assert.match((await failure(terminal.ready())).message, limit);
    assert.ok(performance.now() - started < 1_000);
    release();
    const result = await terminal.close();
    assert.deepEqual([codes(result), result.processes.length], [["timeout", ...MISSING], 2]);
    for (const { pid } of result.processes) await assertGone(pid);
  });

  /** Lets the agent that was stopped start again, and checks that no other process of it ever ran. */
  const resumeAsSecond = async (
    terminal: Terminal,
    whileRunning: () => Promise<void> = async () => {},
  ): Promise<void> => {
    await terminal.resume();
    await whileRunning();
    await play(terminal);
    const { processes, artifacts, sandboxRoot } = await terminal.finish();
    assert.deepEqual(
      processes.map(({ exitCode }) => exitCode),
      [0, 0],
    );
    assert.deepEqual(
      processes.map(({ pid }) => pid),
      pidsIn(artifacts.workspace),
    );
    assert.equal(existsSync(sandboxRoot), false);
  };

  for (const isLaunched of [true, false]) {
    const what = isLaunched ? "reports too late" : "starts too late";
    test(`a process that the driver ${what} never becomes an agent`, async (t) => {
      const terminal = await openAfterTurn(t);
      await terminal.stop();
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      const { run, closeQuiet } = TuiTest.prototype;
      let first: TuiTest | undefined;
      let report!: (starting: Promise<{ shell_pid: number }>) => void;
      const late = new Promise<{ shell_pid: number }>((resolve) => (report = resolve));
      t.mock.method(TuiTest.prototype, "run", async function (this: TuiTest, ...args: never[]) {
        first = this;
        if (!isLaunched) await held;
        const starting = Reflect.apply(run, this, args) as Promise<{ shell_pid: number }>;
        report(starting);
        const started = await starting;
        await held;
        return started;
      });
      // The driver does not close the terminal either.
      const close = t.mock.method(TuiTest.prototype, "closeQuiet", () => held);
      const { signals, restore } = watchSignals(t);
      const error = await failure(terminal.resume());
      assert.equal(error.name, "SetupError");
      assert.match(
        error.message,
        /Cannot start the terminal: the driver did not report a process within/,
      );
      // The library knows no process, so it sends no signal. The launcher ends itself.
      assert.deepEqual(signals, []);
      restore();
      assert.equal(close.mock.callCount(), 1);
      t.mock.restoreAll();
      if (!isLaunched) release();
      const { shell_pid } = await late;
      await assertGone(shell_pid);
      const closed = new Promise<void>((resolve) => {
        t.mock.method(TuiTest.prototype, "closeQuiet", async function (this: TuiTest) {
          await Reflect.apply(closeQuiet, this, []);
          if (this === first) resolve();
        });
      });
      // The answer to the first start comes only while the next process runs, and must not end it.
      await resumeAsSecond(terminal, async () => {
        if (!isLaunched) return;
        release();
        await closed;
      });
    });
  }

  /** Answers of a driver that did start a process. */
  const answers: [string, (started: object) => object, RegExp][] = [
    [
      "an error",
      () => {
        throw new Error("The driver lost its process.");
      },
      /Cannot start the terminal: The driver lost its process\./,
    ],
    ["no ID", (started) => ({ ...started, shell_pid: null }), /the terminal reported no process/],
    ...[0, 1, -1, -4_000_000, 1.5, Number.NaN, 2 ** 60].map(
      (id): [string, (started: object) => object, RegExp] => [
        `the ID ${id}`,
        (started) => ({ ...started, shell_pid: id }),
        /which is not the ID of a process/,
      ],
    ),
  ];
  test("a start with an answer that names no process sends no signal and leaves no agent", async (t) => {
    const terminal = await openAfterTurn(t);
    await terminal.stop();
    for (const [what, change, message] of answers) {
      const { run } = TuiTest.prototype;
      let launcher = 0;
      t.mock.method(TuiTest.prototype, "run", async function (this: TuiTest, ...args: never[]) {
        const started = (await Reflect.apply(run, this, args)) as { shell_pid: number };
        launcher = started.shell_pid;
        return change(started);
      });
      // The driver does not close the terminal either.
      t.mock.method(TuiTest.prototype, "closeQuiet", async () => {});
      // Nothing is sent, because a wrong target could be any process of the user.
      const { signals } = watchSignals(t, (_, signal) => signal !== 0);
      const error = await failure(terminal.resume());
      assert.equal(error.name, "SetupError", what);
      assert.match(error.message, message, what);
      await assertGone(launcher);
      assert.deepEqual(signals, [], what);
      t.mock.restoreAll();
    }
    await resumeAsSecond(terminal);
  });

  for (const isRunning of [true, false]) {
    const what = isRunning ? "another program" : "no process";
    test(`a start whose reported ID belongs to ${what} sends no signal to it`, async (t) => {
      const terminal = await openAfterTurn(t);
      await terminal.stop();
      // Larger than the ID of any process.
      let wrong = 2 ** 30;
      if (isRunning) {
        // Leads a group, as an agent does, but does not work in the sandbox.
        const other = spawn("sleep", ["60"], { cwd: "/", detached: true, stdio: "ignore" });
        t.after(() => other.kill("SIGKILL"));
        await once(other, "spawn");
        wrong = other.pid!;
      }
      const { run } = TuiTest.prototype;
      let launcher = 0;
      t.mock.method(TuiTest.prototype, "run", async function (this: TuiTest, ...args: never[]) {
        const started = (await Reflect.apply(run, this, args)) as { shell_pid: number };
        launcher = started.shell_pid;
        return { ...started, shell_pid: wrong };
      });
      const { signals } = watchSignals(t, (pid) => Math.abs(pid) === wrong);
      const error = await failure(terminal.resume());
      assert.equal(error.name, "SetupError");
      assert.match(
        error.message,
        new RegExp(`the terminal reported the process ${wrong}, which is not the launcher`),
      );
      await assertGone(launcher);
      assert.equal(pidsIn(terminal.workspace).length, 1);
      assert.deepEqual(codes(await terminal.close()), MISSING);
      assert.deepEqual(
        signals.filter(([pid]) => Math.abs(pid) === wrong),
        [],
      );
    });
  }

  test("a file with the ID of another process gives no right to stop it", async (t) => {
    const terminal = await openAfterTurn(t);
    await terminal.stop();
    // What an agent could leave behind. The test itself stands for the other process.
    const scratch = join(terminal.workspace, "../scratch");
    const { signals } = watchSignals(t, (pid) => Math.abs(pid) === process.pid);
    const { run } = TuiTest.prototype;
    t.mock.method(TuiTest.prototype, "run", async function (this: TuiTest, ...args: never[]) {
      const [directory] = readdirSync(scratch).filter((name) => name.startsWith("launch-"));
      await writeFile(join(scratch, `${directory}.${process.pid}`), "");
      await writeFile(join(scratch, directory!, `launch.json.${process.pid}`), "");
      await Reflect.apply(run, this, args);
      throw new Error("The driver lost its process.");
    });
    const error = await failure(terminal.resume());
    assert.equal(error.name, "SetupError");
    // The driver fails only after both files were written.
    assert.match(error.message, /Cannot start the terminal: The driver lost its process\./);
    const { issues } = await terminal.close();
    assert.deepEqual(
      signals.filter(([pid]) => Math.abs(pid) === process.pid),
      [],
    );
    assert.deepEqual(codes({ issues } as TerminalResult), MISSING);
  });

  test("the start and the first screen share the limit of resume()", async (t) => {
    const terminal = await openAfterTurn(t, "stuck-after-resume");
    await terminal.stop();
    void holdStart(t, delay(1_000));
    const started = performance.now();
    const error = await failure(terminal.resume({ timeoutMs: 2_000 }));
    assert.match(error.message, /^The agent did not accept a prompt within 2000 ms\./);
    assert.ok(performance.now() - started < 2_900);
    const { processes } = await terminal.close();
    assert.equal(processes.length, 2);
    for (const { pid } of processes) await assertGone(pid);
  });

  for (const ms of [1_500, 3_000]) {
    test(`an agent that quits, which the driver confirms after ${ms} ms, can be resumed`, async (t) => {
      const terminal = await openAfterTurn(t);
      const { tui } = terminal;
      const press = tui.press.bind(tui);
      // The agent gets the key, but the driver confirms it too late.
      tui.press = async (...keys) => {
        await press(...keys);
        await delay(ms);
      };
      const error = await failure(terminal.stop({ timeoutMs: 1_000 }));
      assert.match(error.message, /^The agent did not end within 1000 ms\./);
      await resumeAsSecond(terminal);
    });
  }

  test("an agent that quits only after stop() failed can be resumed", async (t) => {
    const terminal = await openAfterTurn(t);
    const pid = pidIn(terminal.workspace);
    const { tui } = terminal;
    const press = tui.press.bind(tui);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    tui.press = async (...keys) => {
      await held;
      await press(...keys);
    };
    await failure(terminal.stop({ timeoutMs: 1_000 }));
    // Until the library gave up on the driver too.
    await delay(2_500);
    assert.ok(isAlive(pid));
    release();
    await assertGone(pid, 10_000);
    await resumeAsSecond(terminal);
  });

  test("an agent that quits only after stop() failed keeps its screen from before the end", async (t) => {
    const terminal = await openAfterTurn(t);
    const { tui } = terminal;
    const press = tui.press.bind(tui);
    // The agent gets the key, but the driver never confirms it.
    tui.press = async (...keys) => {
      await press(...keys);
      return new Promise(() => {});
    };
    const state = tui.state.bind(tui);
    let ends = 0;
    tui.state = async () => {
      const answer = await state();
      if (answer.exited === null) return answer;
      ends += 1;
      return { ...answer, text: "Goodbye" };
    };
    await failure(terminal.stop({ timeoutMs: 1_000 }));
    await terminal.resume();
    assert.equal(ends, 1);
    const { processes } = await terminal.close();
    assert.deepEqual([processes.length, processes[0]!.exitCode], [2, 0]);
    const screen = readFileSync(processes[0]!.screen, "utf8");
    assert.match(screen, /• ALL-DONE/);
    assert.doesNotMatch(screen, /Goodbye/);
  });

  test("close() accepts the end that a failed stop() asked for", async (t) => {
    const terminal = await openAfterTurn(t, "fails-on-quit");
    const pid = pidIn(terminal.workspace);
    const { tui } = terminal;
    const press = tui.press.bind(tui);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    tui.press = async (...keys) => {
      await held;
      await press(...keys);
    };
    await failure(terminal.stop({ timeoutMs: 1_000 }));
    await delay(2_500);
    release();
    await assertGone(pid, 10_000);
    const result = await terminal.close();
    assert.deepEqual([codes(result), result.exitCode], [MISSING, 5]);
    assert.match(readFileSync(result.artifacts.screen, "utf8"), /• ALL-DONE/);
  });

  test("a key that the driver refused does not explain a later crash", async (t) => {
    const terminal = await openAfterTurn(t);
    const pid = pidIn(terminal.workspace);
    terminal.tui.press = () => Promise.reject(new Error("The driver refuses the key."));
    const error = await failure(terminal.stop());
    assert.match(error.message, /^The agent did not end itself\./);
    process.kill(pid, "SIGKILL");
    await assertGone(pid);
    assert.deepEqual(codes(await terminal.close()), ["exit", ...MISSING]);
  });

  test("without a list, a newer answer that the agent runs allows the signal", {
    skip: !isLinux,
  }, async (t) => {
    const terminal = await openAfterTurn(t, "correct", { timeoutMs: 6_000 });
    const pid = pidIn(terminal.workspace);
    beforeList(t, () => {
      throw new Error("no list");
    });
    const { tui } = terminal;
    const running = { ...(await tui.state()), text: "The last words" };
    let calls = 0;
    tui.state = async () => {
      calls += 1;
      if (calls === 1) return new Promise(() => {});
      if (calls === 2) await terminal.screen().catch(() => undefined);
      return running;
    };
    const { signals } = watchSignals(t);
    // Before anybody closes the session.
    await assertGone(pid, 12_000);
    assert.deepEqual(signals, [[-pid, "SIGKILL"]]);
    const result = await terminal.close();
    assert.deepEqual(codes(result), ["timeout", "cleanup", ...MISSING]);
    assert.match(readFileSync(result.artifacts.screen, "utf8"), /The last words/);
  });

  test("without a list, an answer to another read allows no signal", {
    skip: !isLinux,
  }, async (t) => {
    const terminal = await openAfterTurn(t, "correct", { timeoutMs: 6_000 });
    let isBroken = true;
    beforeList(t, () => {
      if (isBroken) throw new Error("no list");
    });
    const { tui } = terminal;
    const running = await tui.state();
    let calls = 0;
    tui.state = async () => {
      calls += 1;
      if (calls === 1) return new Promise(() => {});
      if (calls > 2) return running;
      // The library asks whether the agent runs, and only another read gets an answer.
      await terminal.screen().catch(() => undefined);
      return new Promise(() => {});
    };
    const { signals, restore } = watchSignals(t, (_, signal) => signal !== 0);
    await delay(11_000);
    assert.equal(calls, 3);
    assert.deepEqual(signals, []);
    restore();
    isBroken = false;
    const result = await terminal.close();
    assert.deepEqual(codes(result), ["timeout", "cleanup", ...MISSING]);
    await assertGone(result.processes[0]!.pid);
  });

  test("the last question of close() keeps the screen from before a late end", {
    skip: !isLinux,
  }, async (t) => {
    const terminal = await openAfterTurn(t, "fails-on-quit");
    const pid = pidIn(terminal.workspace);
    const { tui } = terminal;
    const press = tui.press.bind(tui);
    // The agent gets the key, but the driver never confirms it.
    tui.press = async (...keys) => {
      await press(...keys);
      return new Promise(() => {});
    };
    await failure(terminal.stop({ timeoutMs: 1_000 }));
    await assertGone(pid, 10_000);
    let isBroken = true;
    beforeList(t, () => {
      if (isBroken) throw new Error("no list");
    });
    const state = tui.state.bind(tui);
    let calls = 0;
    tui.state = async () => {
      calls += 1;
      if (calls === 1) return new Promise(() => {});
      isBroken = false;
      return { ...(await state()), text: "Goodbye" };
    };
    const result = await terminal.close();
    assert.equal(calls, 2);
    assert.deepEqual([codes(result), result.exitCode], [["cleanup", ...MISSING], 5]);
    const screen = readFileSync(result.artifacts.screen, "utf8");
    assert.match(screen, /• ALL-DONE/);
    assert.doesNotMatch(screen, /Goodbye/);
  });

  test("close() reports a crash that only its last question shows", { skip: !isLinux }, async (t) => {
    const terminal = await openAfterTurn(t);
    let isBroken = true;
    beforeList(t, () => {
      if (isBroken) throw new Error("no list");
    });
    const { tui } = terminal;
    const ended = { ...(await tui.state()), exited: 5 };
    let calls = 0;
    tui.state = async () => {
      calls += 1;
      if (calls === 1) return new Promise(() => {});
      isBroken = false;
      return ended;
    };
    const result = await terminal.close();
    assert.deepEqual([codes(result), result.exitCode], [["exit", "cleanup", ...MISSING], 5]);
    await assertGone(result.processes[0]!.pid);
  });

  for (const isNewer of [true, false]) {
    const what = isNewer ? "a newer answer" : "the last answer";
    test(`without a list, ${what} with the end of the agent allows no signal`, {
      skip: !isLinux,
    }, async (t) => {
      const terminal = await openAfterTurn(t, "correct", { timeoutMs: 6_000 });
      let isBroken = true;
      beforeList(t, () => {
        if (isBroken) throw new Error("no list");
      });
      const { tui } = terminal;
      const running = await tui.state();
      assert.equal(running.exited, null);
      const ended = { ...running, exited: 5 };
      let calls = 0;
      tui.state = async () => {
        calls += 1;
        // The last read before the end.
        if (calls === 1) return new Promise(() => {});
        if (calls > 2 || !isNewer) return ended;
        // The library asks whether the agent runs, and another read overtakes the answer.
        await terminal.screen().catch(() => undefined);
        await delay(200);
        return running;
      };
      const { signals, restore } = watchSignals(t, (_, signal) => signal !== 0);
      await delay(9_000);
      assert.equal(calls, isNewer ? 3 : 2);
      assert.deepEqual(signals, []);
      restore();
      isBroken = false;
      const result = await terminal.close();
      assert.deepEqual([codes(result), result.exitCode], [["timeout", "cleanup", ...MISSING], 5]);
      await assertGone(result.processes[0]!.pid);
    });
  }

  test("a terminal that fails to close does not hold back the cleanup", async (t) => {
    const terminal = await openAfterTurn(t, "detaches");
    const pid = pidIn(terminal.workspace);
    const command: number = read(terminal.workspace, "command.json");
    terminal.tui.closeQuiet = () => Promise.reject(new Error("The driver cannot close."));
    assert.deepEqual(codes(await terminal.close()), MISSING);
    await assertGone(pid);
    await assertGone(command);
  });

  test("an old answer of the driver does not hide the end of the agent", async (t) => {
    const terminal = await openAfterTurn(t);
    const { tui } = terminal;
    const state = tui.state.bind(tui);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let capture = () => {};
    const captured = new Promise<void>((resolve) => (capture = resolve));
    let isFirst = true;
    tui.state = async () => {
      const isOld = isFirst;
      isFirst = false;
      const answer = await state();
      if (!isOld) return answer;
      assert.equal(answer.exited, null);
      capture();
      await held;
      return answer;
    };
    const reading = terminal.screen();
    await captured;
    process.kill(pidIn(terminal.workspace), "SIGKILL");
    await assert.rejects(terminal.expect("no such text"), /The agent ended with a signal/);
    release();
    await reading;
    // The first of the two answers says that the agent runs.
    tui.state = () => new Promise(() => {});
    assert.deepEqual(codes(await terminal.close()), ["exit", ...MISSING]);
  });

  test("a crash after a stop() that had no time for a key is no success of stop()", async (t) => {
    const terminal = await openAfterTurn(t);
    const pid = pidIn(terminal.workspace);
    const { tui } = terminal;
    const press = t.mock.method(tui, "press");
    // The library waits 2 seconds for the size, and the time of stop() is over by then.
    tui.getSize = () => new Promise(() => {});
    const error = await failure(terminal.stop({ timeoutMs: 1_000 }));
    assert.match(error.message, /^The agent did not end within 1000 ms\./);
    // Waits for the rest of stop().
    await terminal.ready();
    assert.equal(press.mock.callCount(), 0);
    process.kill(pid, "SIGKILL");
    // Until the driver saw the end. Before, the agent still looks ready.
    await assert.rejects(terminal.expect("no such text"), /^ScreenError: The agent ended with a signal/);
    await assert.rejects(terminal.resume(), /The agent still runs/);
    const result = await terminal.close();
    assert.deepEqual([codes(result), result.processes.length], [["exit", ...MISSING], 1]);
  });

  test("a crash directly before the first key of stop() is no success of stop()", async (t) => {
    const terminal = await openAfterTurn(t, "correct", { model: conversation(go) });
    const pid = pidIn(terminal.workspace);
    const { tui } = terminal;
    const getSize = tui.getSize.bind(tui);
    // The library asks for the size before it presses a key.
    tui.getSize = async () => {
      process.kill(pid, "SIGKILL");
      await assertGone(pid);
      return getSize();
    };
    const error = await failure(terminal.stop());
    assert.match(error.message, /^The agent ended with a signal before it could be asked to end\./);
    const result = await terminal.close();
    assert.deepEqual([codes(result), result.processes.length], [["exit"], 1]);
  });

  test("stop() does not succeed after the limit of the session", async (t) => {
    const terminal = await open(t, "correct", { timeoutMs: 6_000 });
    const opened = performance.now();
    await play(terminal);
    const pid = pidIn(terminal.workspace);
    let isClosing = () => {};
    const closing = new Promise<void>((resolve) => (isClosing = resolve));
    const { tui } = terminal;
    const close = tui.closeQuiet.bind(tui);
    // The agent ends in time, but its terminal does not.
    tui.closeQuiet = async () => {
      isClosing();
      await terminal.history.snapshot({ until: () => false }).catch(() => undefined);
      await close();
    };
    // The library waits 2 seconds for the terminal, and the limit comes in between.
    await delay(opened + 4_800 - performance.now());
    const stopped = failure(terminal.stop());
    const early = stopped.then((error) => assert.fail(`stop() failed too early: ${error.message}`));
    await Promise.race([closing, early]);
    assert.match((await stopped).message, /^The session reached its limit of 6000 ms before/);
    const result = await terminal.close();
    assert.deepEqual([codes(result), result.timedOut], [["timeout", ...MISSING], true]);
    await assertGone(pid);
  });

  test("a resumed agent cannot stop before a request showed its conversation", async (t) => {
    const terminal = await openAfterTurn(t);
    await terminal.stop();
    await terminal.resume();
    await assert.rejects(terminal.stop(), /^Error: The agent can stop only after a turn of its own/);
    // The agent goes on.
    await play(terminal);
    await terminal.stop();
    assert.equal((await terminal.finish()).processes.length, 2);
  });

  test("a late answer of the driver does not replace the evidence of a process", async (t) => {
    const terminal = await openAfterTurn(t);
    const { tui } = terminal;
    const state = tui.state.bind(tui);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    // One read of the screen while the agent runs, whose answer comes after its end.
    tui.state = async () => {
      tui.state = state;
      const answer = await state();
      await held;
      return { ...answer, text: "An old screen" };
    };
    const reading = terminal.screen().catch(() => undefined);
    await terminal.stop();
    release();
    await reading;
    await terminal.resume();
    const { processes } = await terminal.close();
    assert.equal(processes[0]!.exitCode, 0);
    assert.match(readFileSync(processes[0]!.screen, "utf8"), /• ALL-DONE/);
  });

  test("an ID that looks like an option does not start a process", async (t) => {
    const terminal = await openAfterTurn(t, "sends-option");
    await terminal.stop();
    await assert.rejects(terminal.resume(), /sent the ID "--last", which cannot name a conversation/);
    assert.equal(pidsIn(terminal.workspace).length, 1);
  });

  test("each of three processes has its own evidence", async (t) => {
    const terminal = await openAfterTurn(t, "correct", { model: conversation(go, go, go) });
    for (const _ of [2, 3]) {
      await terminal.stop();
      await terminal.resume();
      await play(terminal);
    }
    const { processes } = await terminal.finish();
    const files = processes.flatMap(({ screen, recording }) => [screen, recording]);
    assert.equal(new Set(files).size, 6);
    for (const [index, { pid, screen, recording }] of processes.entries()) {
      const markers = readFileSync(recording, "utf8").matchAll(/Process (\d+) starts/g);
      assert.deepEqual(
        [...markers].map(([, marker]) => Number(marker)),
        [pid],
      );
      assert.equal(readFileSync(screen, "utf8").split("• ALL-DONE").length, index + 2);
    }
  });

  test("a resumed agent that never gets ready stays in the session", async (t) => {
    const terminal = await openAfterTurn(t, "stuck-after-resume");
    await terminal.stop();
    const error = await failure(terminal.resume({ timeoutMs: 1_500 }));
    assert.match(error.message, /^The agent did not accept a prompt within 1500 ms\./);
    await assert.rejects(terminal.resume(), /The agent still runs/);
    const result = await terminal.close();
    assert.deepEqual([codes(result), result.processes.length], [MISSING, 2]);
    for (const { pid } of result.processes) await assertGone(pid);
  });

  test("the limit of the session ends a resumed agent that never gets ready", async (t) => {
    const terminal = await openAfterTurn(t, "stuck-after-resume", { timeoutMs: 8_000 });
    await terminal.stop();
    const first = pidIn(terminal.workspace);
    const error = await failure(terminal.resume());
    assert.match(
      error.message,
      /^The session reached its limit of 8000 ms before the agent could accept/,
    );
    const second = pidIn(terminal.workspace);
    assert.notEqual(second, first);
    await assertGone(second);
    const result = await terminal.close();
    assert.deepEqual(codes(result), ["timeout", ...MISSING]);
    assert.deepEqual(
      result.processes.map(({ pid, exitCode }) => [pid, exitCode]),
      [
        [first, 0],
        [second, null],
      ],
    );
  });

  test("the limit of the session ends resume() while the driver does not answer", async (t) => {
    const terminal = await open(t, "correct", { timeoutMs: 8_000 });
    const opened = performance.now();
    await play(terminal);
    await terminal.stop();
    t.mock.method(TuiTest.prototype, "state", () => new Promise(() => {}));
    const error = await failure(terminal.resume({ timeoutMs: 50_000 }));
    // The driver itself gets 2 seconds for the last screen.
    assert.ok(performance.now() - opened < 9_000);
    assert.match(error.message, /^The session reached its limit of 8000 ms before/);
    const result = await terminal.close();
    assert.deepEqual([codes(result), result.processes.length], [["timeout", ...MISSING], 2]);
    for (const { pid } of result.processes) await assertGone(pid);
  });

  test("no new process starts next to one that could not be stopped", async (t) => {
    const terminal = await openAfterTurn(t, "detaches");
    const command: number = read(terminal.workspace, "command.json");
    // Stands for a process that the system does not end, such as one that waits for a device.
    const { restore } = watchSignals(t, (pid) => pid === command);
    const error = await failure(terminal.stop());
    assert.match(
      error.message,
      new RegExp(`^The agent ended\\. Could not stop the processes ${command}\\.`),
    );
    const refused = await failure(terminal.resume());
    assert.match(refused.message, /^The agent cannot start again\. Could not stop the processes/);
    restore();
    assert.ok(isAlive(command));
    // The end of the session tries again.
    const result = await terminal.close();
    assert.deepEqual([codes(result), result.processes.length], [MISSING, 1]);
    await assertGone(command);
  });

  test("close() reports a process that it could not stop", async (t) => {
    const terminal = await openAfterTurn(t, "detaches");
    const command: number = read(terminal.workspace, "command.json");
    const { restore } = watchSignals(t, (pid) => pid === command);
    t.after(() => {
      restore();
      if (isAlive(command)) process.kill(command, "SIGKILL");
    });
    const leftover = `Could not stop the processes ${command}.`;
    const error = await failure(terminal.stop());
    assert.ok(error.message.startsWith(`The agent ended. ${leftover}`), error.message);
    const result = await terminal.close();
    assert.deepEqual([codes(result), result.processes.length], [["cleanup", ...MISSING], 1]);
    assert.ok(result.issues[0]!.message.includes(leftover), result.issues[0]!.message);
    const report = JSON.parse(readFileSync(result.artifacts.report, "utf8"));
    assert.deepEqual(report.issues, result.issues);
    restore();
    assert.ok(isAlive(command));
    process.kill(command, "SIGKILL");
    await assertGone(command);
  });

  test("no new process starts next to an independent one in the workspace", async (t) => {
    const terminal = await openAfterTurn(t);
    // For example a program that watches the files. Nothing connects it with the agent.
    const watcher = spawn("sleep", ["120"], {
      cwd: terminal.workspace,
      detached: true,
      stdio: "ignore",
    });
    t.after(() => watcher.kill("SIGKILL"));
    await once(watcher, "spawn");
    // A wrong signal is recorded and not sent.
    const { signals } = watchSignals(t, (pid) => Math.abs(pid) === watcher.pid);
    const uncertain = `the processes ${watcher.pid} work in the sandbox, but nothing proves`;
    const error = await failure(terminal.stop());
    assert.ok(error.message.startsWith("The agent ended. "), error.message);
    assert.ok(error.message.includes(uncertain), error.message);
    const refused = await failure(terminal.resume());
    assert.ok(refused.message.startsWith("The agent cannot start again. "), refused.message);
    assert.ok(refused.message.includes(uncertain), refused.message);
    assert.equal(pidsIn(terminal.workspace).length, 1);
    // Its owner stops it, and then the agent can start again.
    const exited = once(watcher, "exit");
    watcher.kill("SIGKILL");
    await exited;
    const launchId = () => read(terminal.workspace, "environment.json").DETERMINALISM_LAUNCH_ID;
    const first = launchId();
    await resumeAsSecond(terminal, async () => {
      assert.match(first, /^[\da-f-]{36}$/);
      assert.match(launchId(), /^[\da-f-]{36}$/);
      assert.notEqual(launchId(), first);
    });
    assert.deepEqual(
      signals.filter(([pid]) => Math.abs(pid) === watcher.pid),
      [],
    );
  });

  test("close() reports an independent process in the workspace", async (t) => {
    const terminal = await openAfterTurn(t);
    const watcher = spawn("sleep", ["120"], {
      cwd: terminal.workspace,
      detached: true,
      stdio: "ignore",
    });
    t.after(() => watcher.kill("SIGKILL"));
    await once(watcher, "spawn");
    const { signals } = watchSignals(t, (pid) => Math.abs(pid) === watcher.pid);
    const result = await terminal.close();
    assert.deepEqual(codes(result), ["cleanup", ...MISSING]);
    assert.ok(result.issues[0]!.message.includes(`the processes ${watcher.pid} work in the sandbox`));
    assert.deepEqual(
      signals.filter(([pid]) => Math.abs(pid) === watcher.pid),
      [],
    );
    assert.equal(watcher.exitCode ?? watcher.signalCode, null);
  });

  test("stop() stops a process with the ID of the launch, but close() reports one of an earlier launch", {
    skip: !isLinux,
  }, async (t) => {
    const terminal = await openAfterTurn(t);
    const launchId: string = read(terminal.workspace, "environment.json").DETERMINALISM_LAUNCH_ID;
    // The parent of it is this test, so only the ID connects it with the agent.
    const spawnWithId = async () => {
      const child = spawn("sleep", ["120"], {
        cwd: terminal.workspace,
        detached: true,
        env: { ...process.env, DETERMINALISM_LAUNCH_ID: launchId },
        stdio: "ignore",
      });
      t.after(() => child.kill("SIGKILL"));
      await once(child, "spawn");
      return child;
    };
    const own = await spawnWithId();
    let foreign: number | undefined;
    // A wrong signal is recorded and not sent.
    const { signals } = watchSignals(t, (pid) => Math.abs(pid) === foreign);
    const targets = (pid?: number) =>
      new Set(signals.map(([target]) => target).filter((target) => Math.abs(target) === pid));
    const exited = once(own, "exit");
    await terminal.stop();
    assert.deepEqual(await exited, [null, "SIGKILL"]);
    // The ID proves nothing about the group.
    assert.deepEqual([...targets(own.pid)], [own.pid]);

    await terminal.resume();
    await play(terminal);
    const earlier = await spawnWithId();
    foreign = earlier.pid;
    const result = await terminal.close();
    assert.deepEqual(codes(result), ["cleanup"]);
    assert.ok(result.issues[0]!.message.includes(`the processes ${foreign} work in the sandbox`));
    assert.deepEqual([...targets(foreign)], []);
    assert.equal(earlier.exitCode ?? earlier.signalCode, null);
  });

  test("no new process starts after a list of processes failed", { skip: !isLinux }, async (t) => {
    const terminal = await openAfterTurn(t);
    const { tui } = terminal;
    const close = tui.closeQuiet.bind(tui);
    let isEnding = false;
    let failures = 0;
    // The agent has ended by now, and the library looks for what it left behind.
    tui.closeQuiet = async () => {
      isEnding = true;
      await close();
    };
    beforeList(t, () => {
      if (!isEnding || failures > 0) return;
      failures += 1;
      throw new Error("no list");
    });
    const error = await failure(terminal.stop());
    assert.match(error.message, /^The agent ended\. Could not check for leftover processes: no list/);
    assert.equal(failures, 1);
    // The next list works, but it cannot know what the first one missed.
    const refused = await failure(terminal.resume());
    assert.match(
      refused.message,
      /^The agent cannot start again\. Could not check for leftover processes/,
    );
    assert.equal(pidsIn(terminal.workspace).length, 1);
    assert.deepEqual(codes(await terminal.close()), ["cleanup", ...MISSING]);
  });

  test("without a list and an answer of the driver, no process gets a signal", {
    skip: !isLinux,
  }, async (t) => {
    const terminal = await openAfterTurn(t, "correct", { timeoutMs: 6_000 });
    const pid = pidIn(terminal.workspace);
    let isBroken = true;
    beforeList(t, () => {
      if (isBroken) throw new Error("no list");
    });
    // The driver last reported a running agent. Nobody knows whether this is still true.
    terminal.tui.state = () => new Promise(() => {});
    const { signals } = watchSignals(t);
    // The limit, and then the time of the driver for two answers.
    await delay(11_000);
    assert.deepEqual(signals, []);
    assert.ok(isAlive(pid));
    // The next list works, and proves that this process is still the agent.
    isBroken = false;
    assert.deepEqual(codes(await terminal.close()), ["timeout", "cleanup", ...MISSING]);
    await assertGone(pid);
  });

  test("an old answer of the driver does not replace the one that is missing", {
    skip: !isLinux,
  }, async (t) => {
    const terminal = await openAfterTurn(t, "correct", { timeoutMs: 6_000 });
    const pid = pidIn(terminal.workspace);
    let isBroken = true;
    beforeList(t, () => {
      if (isBroken) throw new Error("no list");
    });
    const { tui } = terminal;
    const state = tui.state.bind(tui);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    // The first answer says that the agent runs, but it arrives only after the library asked again.
    tui.state = async () => {
      calls += 1;
      if (calls > 1) {
        release();
        return new Promise(() => {});
      }
      const answer = await state();
      await held;
      return answer;
    };
    const { signals, restore } = watchSignals(t, (_, signal) => signal !== 0);
    // The limit, and then the time of the driver for two answers.
    await delay(11_000);
    assert.equal(calls, 2);
    assert.deepEqual(signals, []);
    assert.ok(isAlive(pid));
    restore();
    isBroken = false;
    assert.deepEqual(codes(await terminal.close()), ["timeout", "cleanup", ...MISSING]);
    await assertGone(pid);
  });

  test("a start whose process is found too late leaves no agent", { skip: !isLinux }, async (t) => {
    const terminal = await openAfterTurn(t);
    await terminal.stop();
    let isSlow = true;
    beforeList(t, async () => {
      if (isSlow) await delay(8_000);
    });
    const started = performance.now();
    const error = await failure(terminal.resume());
    assert.match(
      error.message,
      /Cannot start the terminal: (.* is not the launcher|the system did not list)/,
    );
    assert.ok(performance.now() - started < 7_500);
    isSlow = false;
    await resumeAsSecond(terminal);
  });

  test("a child of an agent that ends while stop() asks for the size does not survive", async (t) => {
    const terminal = await openAfterTurn(t, "detaches");
    const pid = pidIn(terminal.workspace);
    const command: number = read(terminal.workspace, "command.json");
    const { tui } = terminal;
    const getSize = tui.getSize.bind(tui);
    let isAlone = false;
    tui.getSize = async () => {
      process.kill(pid, "SIGKILL");
      await assertGone(pid);
      isAlone = isAlive(command);
      return getSize();
    };
    const error = await failure(terminal.stop());
    assert.match(error.message, /ended with a signal before it could be asked to end/);
    assert.ok(isAlone, "The child did not outlive the agent.");
    await terminal.close();
    await assertGone(command);
  });

  test("the limit of the session stops what stop() left behind", async (t) => {
    const terminal = await openAfterTurn(t, "detaches", { timeoutMs: 8_000 });
    const command: number = read(terminal.workspace, "command.json");
    const { restore } = watchSignals(t, (pid) => pid === command);
    await failure(terminal.stop());
    restore();
    assert.ok(isAlive(command));
    // Before anybody closes the session.
    await assertGone(command, 10_000);
    assert.deepEqual(codes(await terminal.close()), ["timeout", ...MISSING]);
  });

  test("the end of the session signals no process that is already gone", async (t) => {
    const terminal = await openAfterTurn(t, "detaches", { timeoutMs: 6_000 });
    const command: number = read(terminal.workspace, "command.json");
    await assertGone(command, 10_000);
    await delay(500);
    // By now, the system could have given this ID to another program.
    const { signals } = watchSignals(t, (pid) => Math.abs(pid) === command);
    const result = await terminal.close();
    assert.deepEqual(codes(result), ["timeout", ...MISSING]);
    assert.deepEqual(
      signals.filter(([pid]) => Math.abs(pid) === command),
      [],
    );
  });

  test("the limit signals no process that ended after a failed stop()", async (t) => {
    const terminal = await openAfterTurn(t, "ignores-quit-and-detaches", { timeoutMs: 9_000 });
    const pid = pidIn(terminal.workspace);
    const command: number = read(terminal.workspace, "command.json");
    const error = await failure(terminal.stop());
    assert.match(error.message, /^The agent did not end itself\./);
    process.kill(command, "SIGKILL");
    await assertGone(command);
    const { signals } = watchSignals(t, (pid) => Math.abs(pid) === command);
    await assertGone(pid, 12_000);
    assert.deepEqual(codes(await terminal.close()), ["timeout", ...MISSING]);
    assert.ok(signals.length > 0);
    assert.deepEqual(
      signals.filter(([target]) => Math.abs(target) === command),
      [],
    );
  });

  test("the limit and close() clean up one after the other", async (t) => {
    const terminal = await openAfterTurn(t, "detaches", { timeoutMs: 8_000 });
    const command: number = read(terminal.workspace, "command.json");
    const { tui } = terminal;
    const { restore } = watchSignals(t, (pid) => pid === command);
    await failure(terminal.stop());
    restore();
    const close = tui.closeQuiet.bind(tui);
    let running = 0;
    let atOnce = 0;
    const retried = new Promise<void>((resolve) => {
      tui.closeQuiet = async () => {
        atOnce = Math.max(atOnce, ++running);
        resolve();
        await delay(500);
        await close();
        running -= 1;
      };
    });
    await retried;
    assert.deepEqual(codes(await terminal.close()), ["timeout", ...MISSING]);
    assert.equal(atOnce, 1);
    await assertGone(command);
  });

  test("a restart keeps a size that was set through the driver", async (t) => {
    const terminal = await openAfterTurn(t);
    await terminal.tui.resize(90, 25);
    await terminal.stop();
    await terminal.resume();
    assert.deepEqual(await terminal.tui.getSize(), { cols: 90, rows: 25 });
  });

  test("a restart keeps the size of resize() when the driver does not tell it", async (t) => {
    const terminal = await openAfterTurn(t);
    await terminal.resize(90, 25);
    terminal.tui.getSize = () => Promise.reject(new Error("The driver does not know the size."));
    await terminal.stop();
    await terminal.resume();
    assert.deepEqual(await terminal.tui.getSize(), { cols: 90, rows: 25 });
  });

  test("a file that an earlier process left does not get the next launch", async (t) => {
    const terminal = await openAfterTurn(t);
    await terminal.stop();
    const target = join(terminal.workspace, "target.txt");
    await writeFile(target, "untouched");
    await symlink(target, join(terminal.workspace, "../scratch/launch.json"));
    await terminal.resume();
    assert.equal(readFileSync(target, "utf8"), "untouched");
    await play(terminal);
    await terminal.finish();
  });
});
