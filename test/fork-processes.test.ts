// Forks whose driver or file system fails, and who stops which process. The tests change the driver, the file system and
// the signals of this program, so they run one after the other.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import files from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { connect, Server } from "node:net";
import { join } from "node:path";
import { describe, type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { TuiTest } from "@microsoft/tui-test";
import { checkpoint, conversation, reply, shell, turn } from "determinalism";
import type { Terminal, TerminalResult } from "determinalism/terminal";
import {
  assertGone,
  codes,
  failure,
  go,
  isAlive,
  linesIn,
  open,
  play,
  startsIn,
} from "./support/scripted-fork.ts";

/**
 * Records the signals of this process, without the questions whether a process exists. A signal to `protectedPid` or its
 * group is not sent.
 */
function watchSignals(t: TestContext, protectedPid?: number) {
  const { kill } = process;
  const signals: number[] = [];
  t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
    if (signal !== 0) signals.push(Math.abs(pid));
    if (signal !== 0 && Math.abs(pid) === protectedPid) return true;
    return Reflect.apply(kill, process, [pid, signal]);
  });
  return signals;
}

describe("a fork that fails at its start", { timeout: 300_000 }, () => {
  test("a driver that refuses to start leaves the parent and no trace of the fork", async (t) => {
    const parent = await open(t);
    const run = t.mock.method(TuiTest.prototype, "run", async () => {
      throw new Error("The driver starts nothing.");
    });
    const error = await failure(parent.fork({ model: go }));
    assert.equal(error.name, "SetupError");
    assert.match(error.message, /Cannot start the terminal: The driver starts nothing\./);
    run.mock.restore();
    assert.equal(existsSync(join(parent.artifacts.dir, "fork-1")), false);
    const fork = await parent.fork({ model: go });
    await play(fork);
    await play(parent);
    await play(parent);
    assert.equal((await parent.finish()).forks.length, 1);
  });

  test("a fork whose report cannot be created leaves no directory", async (t) => {
    const parent = await open(t);
    const directory = join(parent.artifacts.dir, "fork-1");
    const { writeFile } = files;
    const mock = t.mock.method(files, "writeFile", async (...args: never[]) => {
      if (String(args[0]) === join(directory, "report.json")) throw new Error("The disk is full.");
      return Reflect.apply(writeFile, files, args);
    });
    const restore = () => {
      mock.mock.restore();
      syncBuiltinESMExports();
    };
    t.after(restore);
    syncBuiltinESMExports();
    const error = await failure(parent.fork({ model: go }));
    assert.match(error.message, /^Cannot create the artifact directory of the fork: The disk is full\./);
    assert.equal(existsSync(directory), false);
    restore();
    const fork = await parent.fork({ model: go });
    assert.equal(fork.artifacts.dir, directory);
    await play(fork);
  });

  for (const content of [undefined, "note.txt"]) {
    test(`a directory that was there before the fork survives, ${content ? "with its files" : "also empty"}`, async (t) => {
      const parent = await open(t);
      const directory = join(parent.artifacts.dir, "fork-1");
      await files.mkdir(directory);
      if (content) await files.writeFile(join(directory, content), "mine");
      const error = await failure(parent.fork({ model: go }));
      assert.equal(error.name, "SetupError");
      assert.match(error.message, /^Cannot create the artifact directory of the fork: EEXIST/);
      assert.deepEqual(await files.readdir(directory), content ? [content] : []);
      assert.equal(startsIn(parent.workspace).length, 1);
      await play(parent);
    });
  }

  test("a start that reports the process of the parent gives no right to stop it", async (t) => {
    const parent = await open(t);
    const { pid } = startsIn(parent.workspace)[0]!;
    const { run } = TuiTest.prototype;
    let launcher = 0;
    t.mock.method(TuiTest.prototype, "run", async function (this: TuiTest, ...args: never[]) {
      const started = (await Reflect.apply(run, this, args)) as { shell_pid: number };
      launcher = started.shell_pid;
      return { ...started, shell_pid: pid };
    });
    const signals = watchSignals(t, pid);
    const error = await failure(parent.fork({ model: go }));
    assert.equal(error.name, "SetupError");
    assert.match(
      error.message,
      new RegExp(`the terminal reported the process ${pid}, which is not the launcher`),
    );
    await assertGone(launcher);
    assert.equal(signals.includes(pid), false);
    t.mock.restoreAll();
    await play(parent);
  });

  test("a fork that starts after the limit of fork() ends too", async (t) => {
    const parent = await open(t);
    const { run } = TuiTest.prototype;
    const mock = t.mock.method(
      TuiTest.prototype,
      "run",
      async function (this: TuiTest, ...args: never[]) {
        const started = await Reflect.apply(run, this, args);
        await delay(1_500);
        return started;
      },
    );
    const error = await failure(parent.fork({ model: go, timeoutMs: 1_000 }));
    assert.match(error.message, /^The agent did not start its fork within 1000 ms\./);
    // Waits for the start and the end of the fork.
    await parent.ready();
    mock.mock.restore();
    await play(parent);
    await play(parent);
    const { forks } = await parent.finish();
    assert.equal(forks.length, 1);
    await assertGone(forks[0]!.processes[0]!.pid);
  });
});

/** Waits for an event that the test needs, so that a missing one ends the test and not the whole file. */
async function reached<T>(event: Promise<T>, what: string): Promise<T> {
  const over = new AbortController();
  const late = delay(20_000, undefined, { signal: over.signal }).then(() => {
    throw new Error(`The test never saw this: ${what}.`);
  });
  try {
    return await Promise.race([event, late]);
  } finally {
    over.abort();
    late.catch(() => undefined);
  }
}

/**
 * Holds back calls of a file function while `check` runs. Releases them also after a failure, because the end of the test
 * closes the terminals, and that can wait for them.
 */
async function whileHeld(
  t: TestContext,
  name: "cp" | "mkdir" | "readFile",
  isHeld: (...paths: string[]) => boolean,
  check: (started: Promise<void>) => Promise<void>,
): Promise<void> {
  const original = files[name];
  let begin = () => {};
  let release = () => {};
  const started = new Promise<void>((resolve) => (begin = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  const { mock } = t.mock.method(files, name, (async (...args: never[]) => {
    if (isHeld(...args.map(String))) {
      begin();
      await released;
    }
    return Reflect.apply(original, files, args);
  }) as never);
  syncBuiltinESMExports();
  try {
    await check(reached(started, `a held ${name}()`));
  } finally {
    // Also ends the wait for a call that never came.
    begin();
    release();
    mock.restore();
    syncBuiltinESMExports();
  }
}

/** Resolves when another call waits for the files of a terminal. Only such a wait uses this promise in this way. */
function watchWait(t: TestContext, closing: Promise<unknown>): Promise<void> {
  const watched = new Promise<void>((resolve) => {
    t.mock.method(closing, "catch", (...args: never[]) => {
      resolve();
      return Reflect.apply(Promise.prototype.catch, closing, args);
    });
  });
  return reached(watched, "the wait for the files of a terminal");
}

/** Holds back the copy of the workspace into this directory. */
const whileCopyIsHeld = (
  t: TestContext,
  directory: string,
  check: (started: Promise<void>) => Promise<void>,
) => whileHeld(t, "cp", (_, target) => target === join(directory, "workspace"), check);

describe("a call that waits for the other conversation", { timeout: 300_000 }, () => {
  /** Opens a session whose fork runs a command that does not end. */
  const openWithHangingFork = async (t: TestContext) => {
    const parent = await open(t, "fork-hangs");
    const fork = await parent.fork({ model: go });
    await fork.send("Go");
    await fork.expect("Running");
    return { parent, fork };
  };

  test("a turn starts only after the process of a closed terminal is gone", async (t) => {
    const { parent, fork } = await openWithHangingFork(t);
    const { pid } = startsIn(parent.workspace)[1]!;
    const { tui } = fork;
    const { press } = TuiTest.prototype;
    const mock = t.mock.method(
      TuiTest.prototype,
      "press",
      async function (this: TuiTest, ...args: never[]) {
        // Without the wait, the other turn starts in this time.
        if (this === tui) await delay(1_000);
        return Reflect.apply(press, this, args);
      },
    );
    const closing = fork.close();
    await parent.send("Go");
    assert.equal(isAlive(pid), false);
    mock.mock.restore();
    assert.deepEqual(codes(await closing), ["missing-step"]);
    await parent.expect("ALL-DONE");
  });

  test("no process or turn starts while the files of a closed terminal are saved", async (t) => {
    const parent = await open(t, "correct", { model: conversation(go, go) });
    const fork = await parent.fork({ model: go });
    await play(fork);
    await parent.stop();
    const late =
      /^The agent did not get its turn, because a closed conversation still ends or saves its files, within 500 ms\./;
    const limit = { timeoutMs: 500 };
    let closing: Promise<unknown> | undefined;
    await whileCopyIsHeld(t, fork.artifacts.dir, async (started) => {
      closing = fork.finish();
      await started;
      assert.match((await failure(parent.resume(limit))).message, late);
      assert.match((await failure(parent.fork({ model: go, ...limit }))).message, late);
      assert.equal(startsIn(parent.workspace).length, 2);
    });
    await closing;
    await parent.resume();
    const second = await parent.fork({ model: go });
    await play(second);
    await whileCopyIsHeld(t, second.artifacts.dir, async (started) => {
      closing = second.finish();
      await started;
      assert.match((await failure(parent.send("Go", limit))).message, late);
    });
    await closing;
    // The prompt is not used up.
    await play(parent);
    await parent.finish();
  });

  /** The error of a call that gave up because another terminal still saves its files. */
  const gaveUp =
    /^The agent did not get its turn, because a closed conversation still ends or saves its files,/;
  const commandIn = (directory: string) => readFileSync(join(directory, "ran.txt"), "utf8");

  for (const call of ["send", "resume", "fork"] as const) {
    test(`${call}() sees a terminal that starts to close while it waits for another one`, async (t) => {
      const later = turn(shell("printf LATER", { expect: "PROOF" }), reply("LATER-DONE"));
      const parent = await open(t, "correct", { model: conversation(go, later) });
      const first = await parent.fork({ model: go });
      await play(first);
      const second = await parent.fork({ model: go });
      await play(second);
      if (call === "resume") await parent.stop();
      const run = async (timeoutMs: number) => {
        if (call === "send") await parent.send("Go", { timeoutMs });
        else if (call === "resume") await parent.resume({ timeoutMs });
        else await parent.fork({ model: go, timeoutMs });
      };
      let closings: Promise<unknown>[] = [];
      await whileCopyIsHeld(t, first.artifacts.dir, async (firstCopies) => {
        let waiting: Promise<Error> | undefined;
        let isOver = false;
        let started = 0;
        await whileCopyIsHeld(t, second.artifacts.dir, async (secondCopies) => {
          const closing = second.close();
          closings = [closing];
          await secondCopies;
          // The call has looked at the first terminal before it waits for the second one.
          const isWaiting = watchWait(t, closing);
          started = performance.now();
          waiting = failure(run(8_000));
          void waiting.then(
            () => (isOver = true),
            () => (isOver = true),
          );
          await isWaiting;
          closings.push(first.close());
          await firstCopies;
          // A part of the limit that a new one would add.
          await delay(Math.max(started + 3_000 - performance.now(), 0));
        });
        await closings[0];
        assert.equal(isOver, false);
        assert.match((await waiting!).message, gaveUp);
        const waited = performance.now() - started;
        assert.ok(waited < 11_000, `The limit of 8000 ms ended after ${waited} ms.`);
        assert.equal(startsIn(parent.workspace).length, 3);
        assert.equal(commandIn(parent.workspace), "printf PROOF");
      });
      await Promise.all(closings);
      assert.equal(startsIn(first.artifacts.workspace).length, 3);
      assert.equal(commandIn(first.artifacts.workspace), "printf PROOF");
      // The call left everything as it was, also the prompt.
      await run(30_000);
      if (call !== "send") await parent.ready();
      if (call === "resume") await parent.send("Go");
      if (call !== "fork") await parent.expect("LATER-DONE");
    });
  }

  for (const [what, name, isHeld, message] of [
    ["waits for the transcript", "readFile", (path: string) => path.endsWith(".jsonl"), gaveUp],
    // Its start has begun for the caller, but there is no process yet.
    [
      "prepares its files",
      "mkdir",
      (path: string) => path.endsWith("fork-2"),
      /^The agent did not start its fork within 8000 ms\./,
    ],
  ] as const) {
    test(`a fork that ${what} sees a terminal that starts to close`, async (t) => {
      const parent = await open(t);
      const first = await parent.fork({ model: go });
      await play(first);
      let closing: Promise<TerminalResult> | undefined;
      await whileCopyIsHeld(t, first.artifacts.dir, async (copies) => {
        let forking: Promise<Error> | undefined;
        await whileHeld(t, name, isHeld, async (isWaiting) => {
          forking = failure(parent.fork({ model: go, timeoutMs: 8_000 }));
          forking.catch(() => undefined);
          await isWaiting;
          closing = first.close();
          await copies;
        });
        assert.match((await forking!).message, message);
        assert.equal(startsIn(parent.workspace).length, 2);
      });
      const { artifacts } = await closing!;
      assert.equal(startsIn(artifacts.workspace).length, 2);
      // The start that failed still cleans up, and the next call waits for that.
      await parent.ready();
      assert.equal(existsSync(join(parent.artifacts.dir, "fork-2")), false);
      await play(await parent.fork({ model: go }));
      assert.equal((await parent.close()).forks.length, 2);
    });
  }

  test("a fork whose preparation uses up the time starts no process", async (t) => {
    const parent = await open(t);
    const run = t.mock.method(TuiTest.prototype, "run");
    const isLast = (path: string) => path.endsWith("fork-1");
    await whileHeld(t, "mkdir", isLast, async (isHeld) => {
      const forking = failure(parent.fork({ model: go, timeoutMs: 1_500 }));
      forking.catch(() => undefined);
      await isHeld;
      assert.match((await forking).message, /^The agent did not start its fork within 1500 ms\./);
    });
    // Waits for the rest of the start.
    await parent.ready();
    assert.equal(run.mock.callCount(), 0);
    await play(await parent.fork({ model: go }));
    assert.equal((await parent.close()).forks.length, 1);
  });

  test("a restart that first cleans up sees a terminal that starts to close", async (t) => {
    const parent = await open(t);
    const first = await parent.fork({ model: go });
    await play(first);
    const watcher = spawn("sleep", ["120"], {
      cwd: parent.workspace,
      detached: true,
      stdio: "ignore",
    });
    t.after(() => watcher.kill("SIGKILL"));
    await once(watcher, "spawn");
    const { tui } = parent;
    assert.match((await failure(parent.stop())).message, /nothing proves that they belong/);
    const exited = once(watcher, "exit");
    watcher.kill("SIGKILL");
    await exited;
    const { closeQuiet } = TuiTest.prototype;
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    const cleans = new Promise<void>((resolve) => {
      t.mock.method(TuiTest.prototype, "closeQuiet", async function (this: TuiTest, ...args: never[]) {
        if (this === tui) {
          resolve();
          await released;
        }
        return Reflect.apply(closeQuiet, this, args);
      });
    });
    let closing: Promise<TerminalResult> | undefined;
    try {
      await whileCopyIsHeld(t, first.artifacts.dir, async (copies) => {
        const resuming = failure(parent.resume({ timeoutMs: 8_000 }));
        resuming.catch(() => undefined);
        await reached(cleans, "the cleanup of the last process");
        closing = first.close();
        await copies;
        release();
        assert.match((await resuming).message, /^The agent did not start within 8000 ms\./);
        assert.equal(startsIn(parent.workspace).length, 2);
      });
    } finally {
      release();
    }
    assert.equal(startsIn((await closing!).artifacts.workspace).length, 2);
    await parent.resume();
    await play(parent);
  });

  for (const call of ["fork", "resume"] as const) {
    test(`the files of a closed terminal are saved after the agent of ${call}() is ready`, async (t) => {
      const parent = await open(t);
      const first = await parent.fork({ model: go });
      await play(first);
      const known = [parent.tui, first.tui];
      if (call === "resume") await parent.stop();
      const { pid } = startsIn(parent.workspace)[1]!;
      const { state } = TuiTest.prototype;
      let release = () => {};
      const released = new Promise<void>((resolve) => (release = resolve));
      const asked = new Promise<void>((resolve) => {
        t.mock.method(TuiTest.prototype, "state", async function (this: TuiTest, ...args: never[]) {
          if (!known.includes(this)) {
            resolve();
            await released;
          }
          return Reflect.apply(state, this, args);
        });
      });
      let isSaved = false;
      let closing: Promise<TerminalResult> | undefined;
      try {
        const starting = call === "fork" ? parent.fork({ model: go }) : parent.resume();
        starting.catch(() => undefined);
        await reached(asked, "the question whether the agent is ready");
        closing = first.close();
        void closing.then(() => (isSaved = true));
        await assertGone(pid, 20_000);
        // Without the wait, the copy is complete in this time.
        await delay(1_500);
        assert.equal(isSaved, false);
        release();
        await starting;
      } finally {
        release();
      }
      const { artifacts } = await closing;
      assert.equal(startsIn(artifacts.workspace).length, 3);
    });
  }

  test("the end of the parent stops a fork that waits for a copy", async (t) => {
    const parent = await open(t);
    const first = await parent.fork({ model: go });
    await play(first);
    const servers: Server[] = [];
    const { listen } = Server.prototype;
    t.mock.method(Server.prototype, "listen", function (this: Server, ...args: never[]) {
      servers.push(this);
      return Reflect.apply(listen, this, args);
    });
    const pids = startsIn(parent.workspace).map(({ pid }) => pid);
    let closing: Promise<TerminalResult> | undefined;
    await whileCopyIsHeld(t, first.artifacts.dir, async (copies) => {
      let forking: Promise<Error> | undefined;
      let isWaiting: Promise<void> | undefined;
      // The last directory of the fork. Its model server already listens then.
      const isLast = (path: string) => path.startsWith(join(parent.artifacts.dir, "fork-2"));
      await whileHeld(
        t,
        "mkdir",
        (path) => isLast(path) && servers.length > 0,
        async (isPrepared) => {
          forking = failure(parent.fork({ model: go, timeoutMs: 30_000 }));
          forking.catch(() => undefined);
          await isPrepared;
          isWaiting = watchWait(t, first.close());
          await copies;
        },
      );
      await isWaiting;
      closing = parent.close();
      assert.match((await reached(forking!, "the end of the call")).message, /already ended/);
      for (const pid of pids) await assertGone(pid, 20_000);
      for (const end = performance.now() + 5_000; servers.some(({ listening }) => listening); ) {
        assert.ok(performance.now() < end, "The server of the fork still listens.");
        await delay(25);
      }
      assert.equal(servers.length, 1);
      assert.equal(startsIn(parent.workspace).length, 2);
      assert.ok(existsSync(parent.workspace), "The sandbox went away before the files were saved.");
    });
    const result = await closing!;
    assert.equal(result.forks.length, 1);
    assert.equal(existsSync(result.sandboxRoot), false);
  });

  test("a turn that waited too long for a closed terminal uses up no prompt", async (t) => {
    const { parent, fork } = await openWithHangingFork(t);
    const { tui } = fork;
    const { state } = TuiTest.prototype;
    const asked = new Promise<void>((resolve) => {
      t.mock.method(TuiTest.prototype, "state", function (this: TuiTest, ...args: never[]) {
        if (this !== tui) return Reflect.apply(state, this, args);
        resolve();
        return new Promise(() => {});
      });
    });
    const sending = failure(parent.send("Go", { timeoutMs: 1_000 }));
    await Promise.race([asked, sending]);
    const closing = fork.close();
    assert.match((await sending).message, /within 1000 ms\./);
    t.mock.restoreAll();
    assert.deepEqual(codes(await closing), ["missing-step"]);
    await play(parent);
    await play(parent);
    await parent.finish();
  });

  test("a call waits for a process of the other terminal that starts too late", async (t) => {
    const parent = await open(t);
    const fork = await parent.fork({ model: conversation(go, go) });
    await play(fork);
    await fork.stop();
    const { run } = TuiTest.prototype;
    const mock = t.mock.method(
      TuiTest.prototype,
      "run",
      async function (this: TuiTest, ...args: never[]) {
        const started = await Reflect.apply(run, this, args);
        // Longer than the limit below, and than the 2 seconds in which an unknown process can end without a report.
        await delay(5_000);
        return started;
      },
    );
    const error = await failure(fork.resume({ timeoutMs: 1_000 }));
    assert.match(error.message, /^The agent did not start within 1000 ms\./);
    await parent.stop();
    await fork.ready();
    mock.mock.restore();
    await play(fork);
    await parent.resume();
    await play(parent);
  });

  test("a terminal that closes while it waits for another one enters no prompt", async (t) => {
    const { parent, fork } = await openWithHangingFork(t);
    const { tui } = fork;
    const write = t.mock.method(TuiTest.prototype, "write");
    const state = t.mock.method(TuiTest.prototype, "state");
    const sending = failure(parent.send("Go"));
    // Only the other turn asks for the screen of the fork now.
    while (!state.mock.calls.some((call) => call.this === tui)) await delay(25);
    const result = await parent.close();
    assert.match((await sending).message, /already ended/);
    assert.equal(write.mock.callCount(), 0);
    assert.deepEqual(codes(result.forks[0]!), ["missing-step"]);
  });
});

describe("the end of the parent", { timeout: 300_000 }, () => {
  /** The addresses of the model servers, which the agents got. */
  const serversOf = (parent: Terminal): string[] => {
    const { CODEX_HOME } = JSON.parse(readFileSync(join(parent.workspace, "environment.json"), "utf8"));
    const config = readFileSync(join(CODEX_HOME, "config.toml"), "utf8");
    const args = startsIn(parent.workspace).flatMap((start) => start.args);
    return [config, ...args].flatMap((text) => /base_url ?= ?"([^"]+)"/.exec(text)?.[1] ?? []);
  };

  /** Only connects, because the journal would have a request. */
  const listens = async (url: string): Promise<boolean> => {
    const { hostname, port } = new URL(url);
    const socket = connect(Number(port), hostname);
    try {
      await once(socket, "connect");
      return true;
    } catch {
      return false;
    } finally {
      socket.destroy();
    }
  };

  for (const isOpen of [true, false]) {
    const state = isOpen ? "an open" : "a closing";
    test(`all processes and servers end before the files of ${state} fork are saved`, async (t) => {
      const parent = await open(t, "correct", { model: go });
      const forks = [await parent.fork({ model: go }), await parent.fork({ model: go })];
      for (const fork of forks) await play(fork);
      const pids = startsIn(parent.workspace).map(({ pid }) => pid);
      const servers = serversOf(parent);
      assert.deepEqual([pids.length, new Set(servers).size], [3, 3]);
      let closing: Promise<TerminalResult> | undefined;
      await whileCopyIsHeld(t, forks[0]!.artifacts.dir, async (started) => {
        if (!isOpen) {
          void forks[0]!.close();
          await started;
        }
        closing = parent.close();
        await started;
        // No agent can change the workspace during the copy.
        if (isOpen) assert.deepEqual(pids.filter(isAlive), []);
        for (const pid of pids) await assertGone(pid, 20_000);
        for (const url of servers) {
          for (const end = performance.now() + 5_000; await listens(url); await delay(25)) {
            assert.ok(performance.now() < end, `${url} still listens.`);
          }
        }
        assert.ok(existsSync(parent.workspace), "The sandbox went away before the files were saved.");
      });
      const result = await closing!;
      assert.deepEqual([result.issues, result.forks.length], [[], 2]);
      assert.ok(existsSync(join(result.forks[0]!.artifacts.workspace, "ran.txt")));
      assert.equal(existsSync(result.sandboxRoot), false);
    });
  }

  test("a fork that cannot be ended correctly holds back nothing else", async (t) => {
    const parent = await open(t, "correct", { model: go });
    const fork = await parent.fork({ model: go });
    await play(fork);
    const pids = startsIn(parent.workspace).map(({ pid }) => pid);
    const { tui } = fork;
    const { state } = TuiTest.prototype;
    t.mock.method(TuiTest.prototype, "state", function (this: TuiTest, ...args: never[]) {
      if (this === tui) throw new Error("The driver is broken.");
      return Reflect.apply(state, this, args);
    });
    const result = await parent.close();
    for (const pid of pids) await assertGone(pid);
    assert.equal(result.forks.length, 1);
    assert.ok(result.issues.every(({ message }) => message.startsWith("Fork 1: ")));
    assert.equal(existsSync(result.sandboxRoot), false);
  });

  test("the end during a late start of a fork ends the fork too", async (t) => {
    const parent = await open(t, "correct", { model: go });
    const { run } = TuiTest.prototype;
    t.mock.method(TuiTest.prototype, "run", async function (this: TuiTest, ...args: never[]) {
      const started = await Reflect.apply(run, this, args);
      await delay(1_500);
      return started;
    });
    await failure(parent.fork({ model: go, timeoutMs: 500 }));
    const { forks, sandboxRoot } = await parent.close();
    assert.equal(forks.length, 1);
    await assertGone(forks[0]!.processes[0]!.pid);
    assert.equal(existsSync(sandboxRoot), false);
  });

  test("a fork gets no held response while the process of the parent still ends", async (t) => {
    const parent = await open(t);
    let reach = () => {};
    let pass = () => {};
    const reached = new Promise<void>((resolve) => (reach = resolve));
    const passed = new Promise<void>((resolve) => (pass = resolve));
    const fork = await parent.fork({
      model: turn(checkpoint("before"), shell("printf PROOF"), reply("ALL-DONE")),
      checkpoints: {
        before: () => {
          reach();
          return passed;
        },
      },
    });
    await fork.send("Go");
    await reached;
    const { tui } = parent;
    const { press } = TuiTest.prototype;
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    const asked = new Promise<void>((resolve) => {
      t.mock.method(TuiTest.prototype, "press", async function (this: TuiTest, ...args: never[]) {
        if (this === tui) {
          resolve();
          await released;
        }
        return Reflect.apply(press, this, args);
      });
    });
    // What becomes of this call does not matter here.
    const stopping = Promise.allSettled([parent.stop()]);
    await asked;
    const closing = parent.close();
    pass();
    // Time for a response that must not come.
    await delay(300);
    release();
    await stopping;
    const [forked] = (await closing).forks;
    assert.deepEqual(codes(forked!), ["checkpoint", "missing-step", "missing-step"]);
    assert.ok(forked!.journal.every(({ outcome }) => outcome.kind !== "step"));
  });
});

describe("the processes of a fork", { timeout: 300_000 }, () => {
  for (const [mode, file] of [
    ["helps", "helpers.jsonl"],
    ["detaches", undefined],
  ] as const) {
    test(`neither conversation stops or reports the processes of the other (${mode})`, async (t) => {
      const parent = await open(t, mode);
      const commandOf = (index: number): number =>
        file
          ? linesIn<number>(parent.workspace, file)[index]!
          : JSON.parse(readFileSync(join(parent.workspace, "command.json"), "utf8"));
      const parentPids = [startsIn(parent.workspace)[0]!.pid, commandOf(0)];
      const fork = await parent.fork({ model: conversation(go, go) });
      const forkPids = [startsIn(parent.workspace)[1]!.pid, commandOf(1)];
      const signals = watchSignals(t);
      const hasSignal = (pids: number[]) => pids.some((pid) => signals.includes(pid));
      await play(fork);

      await parent.stop();
      for (const pid of parentPids) await assertGone(pid);
      assert.deepEqual([forkPids.every(isAlive), hasSignal(forkPids)], [true, false]);
      await parent.resume();
      const resumedPids = [startsIn(parent.workspace)[2]!.pid, commandOf(2)];
      await play(parent);

      signals.length = 0;
      assert.deepEqual(codes(await fork.close()), ["missing-step", "missing-step"]);
      for (const pid of forkPids) await assertGone(pid);
      assert.deepEqual([resumedPids.every(isAlive), hasSignal(resumedPids)], [true, false]);
      await play(parent);
      await parent.finish();
      for (const pid of resumedPids) await assertGone(pid);
    });
  }

  test("an independent process in the workspace is still reported next to a fork", async (t) => {
    const parent = await open(t, "correct", { model: go });
    const fork = await parent.fork({ model: go });
    await play(fork);
    const watcher = spawn("sleep", ["120"], {
      cwd: parent.workspace,
      detached: true,
      stdio: "ignore",
    });
    t.after(() => watcher.kill("SIGKILL"));
    await once(watcher, "spawn");
    const signals = watchSignals(t);
    const reason = `the processes ${watcher.pid} work in the sandbox, but nothing proves`;
    for (const terminal of [fork, parent]) {
      const { issues } = await terminal.close();
      // At the end of the run, it is still left from the fork too.
      const prefixes = terminal === fork ? [""] : ["Fork 1: ", ""];
      assert.deepEqual(
        codes({ issues }),
        prefixes.map(() => "cleanup"),
      );
      for (const [index, { message }] of issues.entries()) {
        assert.ok(message.startsWith(`${prefixes[index]}Could not check`), message);
        assert.ok(message.includes(reason), message);
      }
    }
    assert.equal(signals.includes(watcher.pid!), false);
    assert.equal(watcher.exitCode ?? watcher.signalCode, null);
  });
});
