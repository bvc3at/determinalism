// Replaces the processes of a Linux system, every signal and the end of the caller, so that no test can reach a real
// process.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import syncFiles from "node:fs";
import files from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import type { TestContext } from "node:test";
import { type ProcessOptions, runProcess } from "../../src/process.ts";

export const ROOT = "/imaginary/determinalism-test";
export const WORKSPACE = `${ROOT}/workspace`;
export const LAUNCH_ID = "4c1d0a53-synthetic";
/** The library gives every launch another value of it. */
export const VARIABLE = "DETERMINALISM_LAUNCH_ID";

export interface Row {
  pid: number;
  ppid: number;
  pgid: number;
  start: string;
  cwd?: string;
  /** "own" stands for the ID of the launch under test. */
  launch?: string;
  /** "Z" stands for a process that ended, but still has its ID. */
  state?: string;
}

/** Larger than the ID of any real process. */
export const AGENT: Row = {
  pid: 8_000_001,
  ppid: 1,
  pgid: 8_000_001,
  start: "100",
  cwd: WORKSPACE,
  launch: "own",
};
export const GROUP = AGENT.pid;
/** The same as a child of this program. */
export const COMMAND: Row = { ...AGENT, ppid: process.pid };
/** Started by another program, but works in the sandbox. */
export const WATCHER: Row = { pid: 8_000_002, ppid: 1, pgid: 8_000_002, start: "700", cwd: WORKSPACE };
export const WATCHER_CHILD: Row = { pid: 8_000_003, ppid: WATCHER.pid, pgid: WATCHER.pid, start: "710" };
/** Left behind by the agent. Its parent and its group are gone. */
export const ORPHAN: Row = { ...WATCHER, pid: 8_000_004, pgid: 8_000_004, launch: "own" };
export const ORPHAN_CHILD: Row = { pid: 8_000_005, ppid: ORPHAN.pid, pgid: ORPHAN.pid, start: "720" };
/** Another program that got the ID of the agent. */
export const LATER_LEADER: Row = { ...AGENT, start: "991", cwd: "/elsewhere", launch: "none" };
/** A process of a group with the number of the agent. Its leader has ended. */
export const MEMBER: Row = { pid: 8_000_006, ppid: 1, pgid: GROUP, start: "992" };

export type Signal = [target: number, name: unknown];

/** What the library does at the end of the caller. It installs this once for each program. */
let exitHook: (() => void) | undefined;

/** Replaces the processes of the system, and records the signals. */
export function mockSystem(t: TestContext, ...first: Row[]) {
  const system = {
    rows: first,
    launchId: LAUNCH_ID,
    /** Processes whose environment was read. */
    inspected: new Set<number>(),
    /** Runs after the environment of a process was read. */
    afterInspection: () => {},
    signals: [] as Signal[],
    /** Runs before each list. */
    beforeList: async () => {},
    /** Runs before the data of a process is read. */
    beforeStat: async (_pid: number) => {},
    /** Runs before the data of a process is read without waiting, which happens directly before a signal. */
    beforeCheck: (_pid: number) => {},
    /** Runs before the working directory of a process is read, after its other data. */
    beforeDirectory: async (_pid: number) => {},
    /** Runs instead of each signal. */
    onSignal: (_target: number, _name: unknown) => {},
    exit: () => {
      assert.ok(exitHook, "Nothing is prepared for the end of the caller.");
      exitHook();
    },
  };
  const read = (path: unknown): string => {
    const [, pid, name] = /^\/proc\/(\d+)\/(stat|environ)$/.exec(String(path)) ?? [];
    const row = system.rows.find((other) => String(other.pid) === pid);
    if (!row) throw Object.assign(new Error(`no file ${path}`), { code: "ENOENT" });
    if (name === "environ") {
      system.inspected.add(row.pid);
      system.afterInspection();
      const id = row.launch === "own" ? system.launchId : row.launch;
      return `HOME=${ROOT}/home\0OTHER=${VARIABLE}=${system.launchId}\0${VARIABLE}=${id}\0`;
    }
    const zeros = Array(16).fill("0");
    return [
      row.pid,
      "(a (synthetic) name)",
      row.state ?? "S",
      row.ppid,
      row.pgid,
      ...zeros,
      row.start,
    ].join(" ");
  };
  const { on } = process;
  t.mock.method(process, "on", (event: string, hook: () => void) => {
    // Kept away from the real end of this program.
    if (event === "exit") exitHook = hook;
    else Reflect.apply(on, process, [event, hook]);
    return process;
  });
  t.mock.method(process, "kill", (target: number, name: unknown) => {
    system.signals.push([target, name]);
    system.onSignal(target, name);
    return true;
  });
  t.mock.method(files, "readdir", (async () => {
    await system.beforeList();
    return system.rows.map(({ pid }) => String(pid));
  }) as never);
  t.mock.method(files, "readFile", (async (path: unknown) => {
    if (String(path).endsWith("/stat")) await system.beforeStat(Number(String(path).split("/")[2]));
    return read(path);
  }) as never);
  t.mock.method(files, "readlink", (async (path: unknown) => {
    await system.beforeDirectory(Number(String(path).split("/")[2]));
    return system.rows.find(({ pid }) => path === `/proc/${pid}/cwd`)?.cwd ?? "/elsewhere";
  }) as never);
  t.mock.method(syncFiles, "readFileSync", ((path: unknown) => {
    system.beforeCheck(Number(String(path).split("/")[2]));
    return read(path);
  }) as never);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return system;
}

/** Runs a command that never starts. The test decides when it ends. */
export function start(
  t: TestContext,
  system: ReturnType<typeof mockSystem>,
  options: Partial<ProcessOptions> = {},
) {
  const child = Object.assign(new EventEmitter(), {
    pid: GROUP,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    isReleased: false,
    unref: () => (child.isReleased = true),
  });
  t.mock.method(childProcess, "spawn", ((_command: string, _args: string[], { env }: ProcessOptions) => {
    system.launchId = env[VARIABLE]!;
    return child;
  }) as never);
  syncBuiltinESMExports();
  const end = (signal: NodeJS.Signals | null = null) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.exitCode = signal === null ? 0 : null;
    child.signalCode = signal;
    child.emit("exit", child.exitCode, signal);
    child.emit("close", child.exitCode, signal);
  };
  // At its start, the command certainly has its ID. The test decides what the system has later.
  const { rows } = system;
  system.rows = [COMMAND];
  const result = runProcess({
    command: "/nonexistent/synthetic",
    args: [],
    cwd: "/",
    env: {},
    timeoutMs: 20_000,
    graceMs: 200,
    sandboxRoot: ROOT,
    ...options,
  });
  system.rows = rows;
  return { result, end, child };
}

export const targetsOf = (signals: Signal[]) =>
  [...new Set(signals.map(([target]) => target))].sort((a, b) => a - b);
export const unprovenInside = (...pids: number[]) =>
  `the processes ${pids.join(", ")} work in the sandbox, but nothing proves that they belong to the agent`;
export const unprovenGroup = (...pids: number[]) =>
  `the processes ${pids.join(", ")} have the group of the agent, but nothing proves that they belong to it`;
export const lostParent = (...pids: number[]) =>
  `the parent of the processes ${pids.join(", ")} ended before it was certain that they belong to the agent`;
export const leftover = (reason: string) => `Could not check for leftover processes: ${reason}`;
