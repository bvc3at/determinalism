// How long the checks before a signal may block the program on macOS, where each one runs a tool. The system, the time
// of the tool, every process and every signal are synthetic, so this also runs on Linux.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { afterEach, mock, test } from "node:test";
import { promisify } from "node:util";

/** What all checks of one operation may take together. */
const BUDGET_MS = 2_000;
const ROOT = "/imaginary/determinalism-test";
const AGENT = { pid: 8_000_001, ppid: 1, pgid: 8_000_001, start: "Thu Jan 1 10:00:00 2026" };
const CHILDREN = Array.from({ length: 50 }, (_, index) => {
  const pid = 8_000_100 + index;
  return { pid, ppid: AGENT.pid, pgid: pid, start: AGENT.start };
});

let rows = [AGENT];
/** How long each check takes. One that needs more than its limit fails. */
let checkMs = 0;
let checks = 0;
/** What the checks took, added to the real time. */
let blockedMs = 0;
let signals: number[] = [];
let exitHook = () => {};

const print = (pids?: readonly number[]) =>
  rows
    .filter(({ pid }) => pids?.includes(pid) ?? true)
    .map(({ pid, ppid, pgid, start }) => `${pid} ${ppid} ${pgid} S ${start}\n`)
    .join("");

const { platform } = process;
Object.defineProperty(process, "platform", { value: "darwin" });
const { now } = performance;
mock.method(performance, "now", () => Reflect.apply(now, performance, []) + blockedMs);
const { on } = process;
mock.method(process, "on", (event: string, hook: () => void) => {
  if (event === "exit") exitHook = hook;
  else Reflect.apply(on, process, [event, hook]);
  return process;
});
mock.method(process, "kill", (target: number) => signals.push(target) > 0);
// The library waits for the list of all processes, but not for these checks.
const execFile = Object.assign(() => assert.fail("not promisified"), {
  [promisify.custom]: async (tool: string) => ({
    stdout: tool === "/bin/ps" ? print() : "",
    stderr: "",
  }),
});
// Not mock.method(), because its function can keep the promisified form of the real one.
Object.assign(childProcess, { execFile });
mock.method(childProcess, "spawnSync", ((
  _tool: string,
  args: string[],
  options: { timeout: number },
) => {
  checks += 1;
  assert.ok(options.timeout > 0, "The check has no time limit.");
  const isLate = checkMs >= options.timeout;
  blockedMs += Math.min(checkMs, options.timeout);
  const stdout = print(args.at(-1)!.split(",").map(Number));
  // A tool that was stopped can have printed something before.
  if (isLate) return { stdout, status: null, signal: "SIGKILL", error: new Error("ETIMEDOUT") };
  return { stdout, status: stdout === "" ? 1 : 0, signal: null };
}) as never);
// A command that never ends.
const command = Object.assign(new EventEmitter(), {
  pid: AGENT.pid,
  exitCode: null,
  signalCode: null,
  unref: () => {},
});
mock.method(childProcess, "spawn", (() => command) as never);
syncBuiltinESMExports();
// Otherwise the library would list the real processes.
assert.equal((await import("node:child_process")).execFile, execFile);
const { ownProcess, runProcess } = await import("../src/process.ts");

/** Starts with fast checks and a list of the agent and its children. */
async function own(count: number) {
  rows = [AGENT, ...CHILDREN.slice(0, count)];
  const owned = ownProcess(AGENT, ROOT);
  assert.ok(await owned.track());
  checks = 0;
  blockedMs = 0;
  return owned;
}

afterEach(() => {
  checkMs = 0;
  signals = [];
});
process.once("beforeExit", () => {
  Object.defineProperty(process, "platform", { value: platform });
});

test("fast checks stop every process", async () => {
  const owned = await own(CHILDREN.length);
  checkMs = 5;
  owned.kill(true);
  assert.deepEqual(signals, [-AGENT.pid, AGENT.pid, ...CHILDREN.map(({ pid }) => pid)]);
  rows = [];
  assert.deepEqual(await owned.release(), []);
});

test("checks without an answer share one time limit and allow no signal", async () => {
  const owned = await own(CHILDREN.length);
  checkMs = 60_000;
  owned.kill(true);
  assert.deepEqual([blockedMs, checks, signals], [BUDGET_MS, 1, []]);
  checkMs = 0;
  rows = [];
  assert.deepEqual(await owned.release(), []);
});

test("slow checks stop at the shared time limit", async () => {
  const owned = await own(CHILDREN.length);
  checkMs = 300;
  owned.kill(true);
  assert.ok(blockedMs <= BUDGET_MS, String(blockedMs));
  // The first checks were in time.
  assert.deepEqual(signals.slice(0, 2), [-AGENT.pid, AGENT.pid]);
  assert.ok(signals.length < 10);
  checkMs = 0;
  rows = [];
  assert.deepEqual(await owned.release(), []);
});

test("the whole cleanup has one time limit, and reports what it could not check", async () => {
  const owned = await own(3);
  checkMs = 60_000;
  const [survivors] = await owned.release();
  const pids = rows.map(({ pid }) => pid).join(", ");
  assert.equal(survivors, `Could not stop the processes ${pids}.`);
  assert.ok(blockedMs <= BUDGET_MS, String(blockedMs));
  assert.deepEqual(signals, []);
  checkMs = 0;
  rows = [];
  await owned.release();
});

for (const isLater of [false, true]) {
  const what = isLater ? "no later group" : "the group of an agent that is still the same";
  test(`the end of the caller stops ${what} after checks without an answer`, async () => {
    const owned = await own(0);
    checkMs = 60_000;
    assert.ok(await owned.track());
    checkMs = 5;
    if (isLater) rows = [{ ...AGENT, start: "Thu Jan 1 11:00:00 2026" }];
    exitHook();
    assert.deepEqual(signals, isLater ? [] : [-AGENT.pid]);
    checkMs = 0;
    rows = [];
    await owned.release();
  });
}

test("all checks after the time limit of a command share one time limit", async () => {
  rows = [{ ...AGENT, ppid: process.pid }];
  const options = { command: "/nonexistent/synthetic", args: [], cwd: "/", env: {}, sandboxRoot: ROOT };
  const result = runProcess({ ...options, timeoutMs: 50, graceMs: 50 });
  blockedMs = 0;
  checkMs = 300;
  const { timedOut, survivors } = await result;
  assert.ok(blockedMs <= BUDGET_MS, String(blockedMs));
  assert.deepEqual([timedOut, survivors], [true, [AGENT.pid]]);
  assert.equal(signals[0], -AGENT.pid);
});

test("the end of the caller has one time limit for all launches", async () => {
  const launches = [await own(3), await own(3), await own(3)];
  checkMs = 60_000;
  exitHook();
  assert.deepEqual([blockedMs, checks, signals], [BUDGET_MS, 1, []]);
  checkMs = 5;
  exitHook();
  assert.deepEqual(signals, [-AGENT.pid, -AGENT.pid, -AGENT.pid]);
  checkMs = 0;
  rows = [];
  for (const owned of launches) await owned.release();
});
