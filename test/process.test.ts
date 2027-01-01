// Which processes the library may stop. A process ID is only a number, and the system reuses it, so these tests send
// no signal to a process that they did not start. Needs no agent CLI.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import syncFiles from "node:fs";
import files from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
  findLeader,
  findProcessesInside,
  type OwnedProcess,
  ownProcess,
  runProcess,
} from "../src/process.ts";

const isLinux = process.platform === "linux";
/** No process works in it. */
const NOWHERE = "/determinalism-no-such-directory";

/** Starts a process in a group of its own, as the terminal driver does. */
async function startLeader(t: TestContext): Promise<ChildProcess & { pid: number }> {
  const child = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
  t.after(() => child.kill("SIGKILL"));
  await once(child, "spawn");
  return child as ChildProcess & { pid: number };
}

/** Records the signals of this process instead of sending them. */
function catchSignals(t: TestContext): number[] {
  const targets: number[] = [];
  t.mock.method(process, "kill", (pid: number) => targets.push(pid) > 0);
  return targets;
}

/** Changes what the library reads about a process of a Linux system. */
function mockFiles(
  t: TestContext,
  name: "readFile" | "readdir" | "readlink",
  mock: (...args: never[]) => unknown,
) {
  t.mock.method(files, name, mock as never);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

/** Owns a process that works in the directory of the tests. */
async function own(pid: number): Promise<OwnedProcess> {
  const leader = await findLeader(pid, process.cwd());
  assert.ok(leader, `Process ${pid} leads no group here.`);
  return ownProcess(leader, NOWHERE);
}

test("a running process gets the signal, with its group", async (t) => {
  const { pid } = await startLeader(t);
  const owned = await own(pid);
  await owned.track();
  const targets = catchSignals(t);
  owned.kill(true);
  assert.deepEqual(targets, [-pid, pid]);
  t.mock.restoreAll();
  assert.deepEqual(await owned.release(), []);
});

test("a process that ended gets no signal", async (t) => {
  const child = await startLeader(t);
  const owned = await own(child.pid);
  await owned.track();
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
  const targets = catchSignals(t);
  await owned.track();
  owned.kill(true);
  assert.deepEqual(await owned.release(), []);
  assert.deepEqual(targets, []);
});

test("a later process with the same ID gets no signal", { skip: !isLinux }, async (t) => {
  const { pid } = await startLeader(t);
  const owned = await own(pid);
  await owned.track();
  const { readFile } = files;
  mockFiles(t, "readFile", async (...args) => {
    const text = (await Reflect.apply(readFile, files, args)) as unknown as string;
    if (String(args[0]) !== `/proc/${pid}/stat`) return text;
    // The ID and the group stay the same, and only the start is another one.
    const fields = text.trim().split(" ");
    const start = fields.length - (52 - 21);
    return fields.with(start, String(Number(fields[start]) + 1)).join(" ");
  });
  const targets = catchSignals(t);
  await owned.track();
  owned.kill(true);
  assert.deepEqual(await owned.release(), []);
  assert.deepEqual(targets, []);
});

test("a later process with the same ID that works in the sandbox gets no signal, and is reported", {
  skip: !isLinux,
}, async (t) => {
  const { pid } = await startLeader(t);
  // Stands for a process of the later group. It works outside the sandbox.
  const { pid: member } = await startLeader(t);
  const owned = await own(pid);
  await owned.track();
  mockStats(t, (id) =>
    id === pid ? { [START]: "1" } : id === member ? { [GROUP]: String(pid) } : undefined,
  );
  const { readlink } = files;
  mockFiles(t, "readlink", async (...args) =>
    String(args[0]) === `/proc/${pid}/cwd` ? NOWHERE : Reflect.apply(readlink, files, args),
  );
  const targets = catchSignals(t);
  // The second list must not take the later process for the leader either.
  await owned.track();
  await owned.track();
  owned.kill(true);
  const issue =
    `Could not check for leftover processes: the processes ${pid} work in the sandbox, ` +
    "but nothing proves that they belong to the agent";
  assert.deepEqual(await owned.release(), [issue]);
  assert.deepEqual(targets, []);
});

for (const isRunning of [true, false]) {
  const what = isRunning ? "only the agent" : "nothing";
  const when = isRunning ? "that certainly runs" : "in an unknown state";
  test(`without a list, ${what} gets a signal, with an agent ${when}`, { skip: !isLinux }, async (t) => {
    const { pid } = await startLeader(t);
    const owned = await own(pid);
    await owned.track();
    mockFiles(t, "readdir", async () => {
      throw new Error("no list");
    });
    const targets = catchSignals(t);
    await owned.track();
    owned.kill(isRunning);
    // The driver has closed the terminal by now, so a second signal could reach another process.
    owned.kill(isRunning);
    const expected = "Could not check for leftover processes: no list";
    assert.deepEqual(await owned.release(), [expected]);
    assert.deepEqual(await owned.release(), [expected]);
    assert.deepEqual(targets, isRunning ? [-pid] : []);
  });
}

test("a failed list is reported again after a later success", { skip: !isLinux }, async (t) => {
  const { pid } = await startLeader(t);
  const owned = await own(pid);
  await owned.track();
  const { readdir } = files;
  let isBroken = true;
  mockFiles(t, "readdir", async (...args) => {
    if (isBroken) throw new Error("no list");
    return Reflect.apply(readdir, files, args);
  });
  const expected = "Could not check for leftover processes: no list";
  assert.deepEqual(await owned.release(), [expected]);
  isBroken = false;
  // What the first list missed can still run, and has no known parent any more.
  assert.deepEqual(await owned.release(), [expected]);
});

for (const [code, isReported] of [
  ["EIO", true],
  ["ENOENT", false],
] as const) {
  const what = isReported ? "is reported" : "has ended";
  test(`a process whose file fails with ${code} ${what}`, { skip: !isLinux }, async (t) => {
    const { pid } = await startLeader(t);
    const owned = await own(pid);
    await owned.track();
    const { readFile } = files;
    mockFiles(t, "readFile", async (...args) => {
      if (String(args[0]) !== `/proc/${pid}/stat`) return Reflect.apply(readFile, files, args);
      throw Object.assign(new Error("no answer"), { code });
    });
    const issue = `Could not check for leftover processes: the process ${pid} could not be read. no answer`;
    assert.deepEqual(await owned.release(), isReported ? [issue] : []);
  });
}

/** Changes fields of the stat files of processes, by the number of the field after the name. */
function mockStats(t: TestContext, change: (pid: number) => Record<number, string> | undefined): void {
  const edit = (path: unknown, text: string): string => {
    const pid = Number(/^\/proc\/(\d+)\/stat$/.exec(String(path))?.[1]);
    const changes = change(pid);
    if (changes === undefined) return text;
    const end = text.lastIndexOf(")") + 2;
    const fields = text.slice(end).split(" ");
    for (const [index, value] of Object.entries(changes)) fields[Number(index)] = value;
    return text.slice(0, end) + fields.join(" ");
  };
  const { readFile } = files;
  const { readFileSync } = syncFiles;
  t.mock.method(syncFiles, "readFileSync", ((...args: never[]) =>
    edit(args[0], Reflect.apply(readFileSync, syncFiles, args) as unknown as string)) as never);
  mockFiles(t, "readFile", async (...args) =>
    edit(args[0], (await Reflect.apply(readFile, files, args)) as unknown as string),
  );
}
const STATE = 0;
const GROUP = 2;
const START = 19;

test("without a known process, the ID of the group gives no right to stop its members", {
  skip: !isLinux,
}, async (t) => {
  const { pid } = await startLeader(t);
  // Has the number of the group, but nobody saw it before the end of the leader.
  const { pid: stranger } = await startLeader(t);
  const owned = await own(pid);
  await owned.track();
  mockStats(t, (id) =>
    id === pid ? { [STATE]: "Z" } : id === stranger ? { [GROUP]: String(pid) } : undefined,
  );
  const targets = catchSignals(t);
  await owned.track();
  owned.kill(true);
  const issue =
    `Could not check for leftover processes: the processes ${stranger} have the group of the agent, ` +
    "but nothing proves that they belong to it";
  // The issue stays, so that no other agent starts next to them.
  assert.deepEqual(await owned.release(), [issue]);
  assert.deepEqual(await owned.release(), [issue]);
  assert.deepEqual(targets, []);
});

test("a known process proves the group after the end of the leader", { skip: !isLinux }, async (t) => {
  const { pid } = await startLeader(t);
  const { pid: known } = await startLeader(t);
  const { pid: later } = await startLeader(t);
  const owned = await own(pid);
  let hasEnded = false;
  mockStats(t, (id) => {
    if (id === pid && hasEnded) return { [STATE]: "Z" };
    if (id === later && !hasEnded) return { [STATE]: "Z" };
    return id === known || id === later ? { [GROUP]: String(pid) } : undefined;
  });
  await owned.track();
  hasEnded = true;
  const targets = catchSignals(t);
  await owned.track();
  owned.kill(false);
  assert.deepEqual(
    targets.sort((a, b) => a - b),
    [-pid, known, later].sort((a, b) => a - b),
  );
});

test("a later leader has another group, also next to a known process", { skip: !isLinux }, async (t) => {
  const { pid } = await startLeader(t);
  const { pid: known } = await startLeader(t);
  const owned = await own(pid);
  let isReused = false;
  // The system reads one process after the other, so one list can have the old and the new state.
  mockStats(t, (id) => {
    if (id === known) return { [GROUP]: String(pid) };
    return id === pid && isReused ? { [START]: "1" } : undefined;
  });
  await owned.track();
  isReused = true;
  const targets = catchSignals(t);
  await owned.track();
  owned.kill(true);
  await owned.release();
  assert.deepEqual([...new Set(targets)], [known]);
});

test("a process that had the ID of the leader and left the sandbox is not taken for the agent", {
  skip: !isLinux,
}, async (t) => {
  const { pid } = await startLeader(t);
  const owned = await own(pid);
  await owned.track();
  let isInside = true;
  mockStats(t, (id) => (id === pid ? { [START]: "1" } : undefined));
  const { readlink } = files;
  mockFiles(t, "readlink", async (...args) =>
    isInside && String(args[0]) === `/proc/${pid}/cwd` ? NOWHERE : Reflect.apply(readlink, files, args),
  );
  const targets = catchSignals(t);
  await owned.track();
  isInside = false;
  assert.deepEqual(await owned.release(), []);
  assert.deepEqual(targets, []);
});

test("a list that takes too long fails", { skip: !isLinux }, async (t) => {
  const { pid } = await startLeader(t);
  const owned = await own(pid);
  mockFiles(t, "readdir", () => new Promise(() => {}));
  const targets = catchSignals(t);
  const started = performance.now();
  const [issue, ...others] = await owned.release();
  assert.ok(performance.now() - started < 8_000);
  assert.match(issue!, /the system did not list its processes within 5000 ms/);
  assert.deepEqual([others, targets], [[], []]);
});

test("a list that is too late does not change the reported problem", { skip: !isLinux }, async (t) => {
  const { pid } = await startLeader(t);
  const owned = await own(pid);
  let fail = () => {};
  let isHeld = true;
  const { readFile } = files;
  mockFiles(t, "readFile", async (...args) => {
    if (!isHeld || String(args[0]) !== `/proc/${pid}/stat`) return Reflect.apply(readFile, files, args);
    await new Promise<void>((resolve) => (fail = resolve));
    throw Object.assign(new Error("no answer"), { code: "EIO" });
  });
  const [issue] = await owned.release();
  assert.match(issue!, /did not list its processes/);
  isHeld = false;
  fail();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(await owned.release(), [issue]);
});

const LATE = /the system did not list its processes within 5000 ms/;

test("a list that takes too long does not hold back the time limit of a command", {
  skip: !isLinux,
}, async (t) => {
  mockFiles(t, "readdir", () => new Promise(() => {}));
  const options = { command: "/bin/sleep", args: ["60"], cwd: "/", env: {}, sandboxRoot: NOWHERE };
  const result = await runProcess({ ...options, timeoutMs: 300 });
  assert.deepEqual([result.timedOut, result.signal], [true, "SIGTERM"]);
  assert.match(result.cleanupError ?? "", LATE);
});

test("without a list, nothing gets a signal after the end of a command", {
  skip: !isLinux,
}, async (t) => {
  mockFiles(t, "readdir", async () => {
    throw new Error("no list");
  });
  const targets = catchSignals(t);
  const options = { command: "/bin/true", args: [], cwd: "/", env: {}, sandboxRoot: NOWHERE };
  const result = await runProcess({ ...options, timeoutMs: 30_000 });
  assert.deepEqual([result.exitCode, result.cleanupError, targets], [0, "no list", []]);
});

test("a command that ends during a list that is too late gets no signal", {
  skip: !isLinux,
}, async (t) => {
  mockFiles(t, "readdir", () => new Promise(() => {}));
  const targets = catchSignals(t);
  const options = { command: "/bin/sleep", args: ["1"], cwd: "/", env: {}, sandboxRoot: NOWHERE };
  const result = await runProcess({ ...options, timeoutMs: 300 });
  assert.deepEqual([result.timedOut, result.exitCode, targets], [true, 0, []]);
  assert.match(result.cleanupError ?? "", LATE);
});

test("the ID of a group is no proof after a list that was too late", { skip: !isLinux }, async (t) => {
  const directory = await files.mkdtemp(join(tmpdir(), "determinalism-"));
  t.after(() => files.rm(directory, { recursive: true, force: true }));
  const path = join(directory, "pid");
  // Stands for a process of a later group with the same ID.
  const { pid: member } = await startLeader(t);
  const { readFile } = files;
  let lists = 0;
  mockFiles(t, "readdir", () => {
    lists += 1;
    return lists === 1 ? new Promise(() => {}) : Promise.resolve([String(member)]);
  });
  mockFiles(t, "readFile", async (...args) => {
    const text = (await Reflect.apply(readFile, files, args)) as unknown as string;
    if (String(args[0]) !== `/proc/${member}/stat`) return text;
    const leader = (await Reflect.apply(readFile, files, [path, "utf8"])) as unknown as string;
    return text.split(" ").with(4, leader.trim()).join(" ");
  });
  const targets = catchSignals(t);
  const args = ["-c", 'echo $$ > "$0"; sleep 1', path];
  // A launch of an earlier test that was never released would be a sibling in the same sandbox.
  const options = { command: "/bin/sh", args, cwd: "/", env: {}, sandboxRoot: join(directory, "run") };
  const result = await runProcess({ ...options, timeoutMs: 300 });
  assert.deepEqual([result.timedOut, result.exitCode, lists, targets], [true, 0, 2, []]);
  // The later list does not replace the reason of the first one.
  assert.equal(
    result.cleanupError,
    `the system did not list its processes within 5000 ms; the processes ${member} have the group of the agent, but nothing proves that they belong to it`,
  );
});

test("the search for processes of another owner has a time limit", { skip: !isLinux }, async (t) => {
  let answer = (_: string[]) => {};
  mockFiles(t, "readdir", () => new Promise<string[]>((resolve) => (answer = resolve)));
  await assert.rejects(findProcessesInside(NOWHERE, 0), LATE);
  // Nobody waits for the rest of the list now.
  const reads: string[] = [];
  mockFiles(t, "readFile", async (...args) => reads.push(String(args[0])));
  answer([String(process.pid)]);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(reads, []);
});
