// Which processes get a signal when the evidence about them is weak. The files of /proc make this a test for Linux.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { TerminalLaunch } from "../src/launch.ts";
import {
  findLeader,
  type OwnedProcess,
  ownProcess,
  type ProcessOptions,
  runProcess,
} from "../src/process.ts";
import {
  AGENT,
  COMMAND,
  GROUP,
  LATER_LEADER,
  LAUNCH_ID,
  leftover,
  lostParent,
  MEMBER,
  mockSystem,
  ORPHAN,
  ORPHAN_CHILD,
  ROOT,
  type Row,
  type Signal,
  start,
  targetsOf,
  unprovenGroup,
  unprovenInside,
  VARIABLE,
  WATCHER,
  WATCHER_CHILD,
  WORKSPACE,
} from "./support/synthetic-system.ts";

const skip = process.platform !== "linux";

// Work in the sandbox.

test("an independent process in the sandbox gets no signal, and is reported", { skip }, async (t) => {
  const system = mockSystem(t, AGENT, WATCHER, WATCHER_CHILD);
  const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
  assert.ok(await owned.track());
  owned.kill(true);
  assert.deepEqual(targetsOf(system.signals), [-GROUP, GROUP]);
  system.rows = [WATCHER, WATCHER_CHILD];
  system.signals.length = 0;
  assert.deepEqual(await owned.release(), [leftover(unprovenInside(WATCHER.pid))]);
  assert.deepEqual(await owned.release(), [leftover(unprovenInside(WATCHER.pid))]);
  assert.deepEqual(system.signals, []);
  // Its owner has stopped it, so nothing is uncertain any more.
  system.rows = [];
  assert.deepEqual(await owned.release(), []);
});

test("an uncertain process that ends in time is not reported", { skip }, async (t) => {
  const system = mockSystem(t, WATCHER);
  const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
  setTimeout(() => (system.rows = []), 300);
  assert.deepEqual(await owned.release(), []);
  assert.deepEqual(system.signals, []);
});

test("an uncertain process that cannot be read again is reported", { skip }, async (t) => {
  const system = mockSystem(t, WATCHER);
  const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
  system.beforeCheck = (pid) => {
    if (pid === WATCHER.pid) throw Object.assign(new Error("cannot read"), { code: "EIO" });
  };
  assert.deepEqual(await owned.release(), [leftover(unprovenInside(WATCHER.pid))]);
  assert.deepEqual(system.signals, []);
});

test("an orphan with the ID of the launch is stopped, with its children", { skip }, async (t) => {
  const system = mockSystem(t, ORPHAN, ORPHAN_CHILD, WATCHER);
  const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
  system.onSignal = (target) => (system.rows = system.rows.filter(({ pid }) => pid !== target));
  assert.deepEqual(await owned.release(), [leftover(unprovenInside(WATCHER.pid))]);
  assert.deepEqual(targetsOf(system.signals), [ORPHAN.pid, ORPHAN_CHILD.pid]);
});

test("an orphan of another launch in the same sandbox is foreign", { skip }, async (t) => {
  const system = mockSystem(t, { ...ORPHAN, launch: `${LAUNCH_ID}-2` });
  const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
  assert.deepEqual(await owned.release(), [leftover(unprovenInside(ORPHAN.pid))]);
  assert.deepEqual(system.signals, []);
});

test("the environment is read only for a process that can belong to the agent", { skip }, async (t) => {
  const elsewhere = { ...ORPHAN, cwd: "/elsewhere" };
  const system = mockSystem(t, elsewhere, WATCHER);
  const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
  await owned.track();
  assert.deepEqual([...system.inspected], [WATCHER.pid]);
  owned.kill(false);
  assert.deepEqual(system.signals, []);
  system.rows = [];
  await owned.release();
});

test("the ID of the launch proves nothing for a later process with the same ID", { skip }, async (t) => {
  // It ends while its environment is read, or it has the ID of the agent.
  const system = mockSystem(t, ORPHAN);
  const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
  system.afterInspection = () => (system.rows = [{ ...ORPHAN, start: "993", launch: "none" }]);
  await owned.track();
  owned.kill(false);
  system.afterInspection = () => {};
  system.rows = [{ ...LATER_LEADER, cwd: WORKSPACE, launch: "own" }];
  assert.deepEqual(await owned.release(), [leftover(unprovenInside(GROUP))]);
  assert.deepEqual(system.signals, []);
});

test("the ID of the launch proves nothing for a process that changed its group", { skip }, async (t) => {
  const system = mockSystem(t, ORPHAN);
  const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
  // The ID and the start stay, so only the check after the environment was read can notice it.
  system.afterInspection = () => (system.rows = [{ ...ORPHAN, pgid: 8_000_016, launch: "none" }]);
  await owned.track();
  owned.kill(false);
  assert.deepEqual(system.signals, []);
  system.afterInspection = () => {};
  assert.deepEqual(await owned.release(), [leftover(unprovenInside(ORPHAN.pid))]);
  assert.deepEqual(system.signals, []);
});

test("an environment that cannot be read proves nothing", { skip }, async (t) => {
  const system = mockSystem(t, ORPHAN);
  const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
  system.afterInspection = () => {
    throw Object.assign(new Error("secret"), { code: "EACCES" });
  };
  assert.deepEqual(await owned.release(), [leftover(unprovenInside(ORPHAN.pid))]);
  assert.deepEqual(system.signals, []);
});

test("a known child is stopped after it left the agent and the sandbox", { skip }, async (t) => {
  const child: Row = { pid: 8_000_007, ppid: GROUP, pgid: 8_000_007, start: "130" };
  const system = mockSystem(t, AGENT, child);
  const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
  await owned.track();
  system.rows = [{ ...child, ppid: 1 }];
  await owned.track();
  owned.kill(false);
  assert.deepEqual(targetsOf(system.signals), [child.pid]);
  system.rows = [];
  await owned.release();
});

test("a process that got its ID during the signals to others gets none", { skip }, async (t) => {
  const second: Row = { ...ORPHAN, pid: 8_000_015, pgid: 8_000_015 };
  const system = mockSystem(t, ORPHAN, second);
  const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
  await owned.track();
  system.onSignal = (target) => {
    if (target === ORPHAN.pid) system.rows = [{ ...second, start: "996", launch: "none" }];
  };
  owned.kill(false);
  assert.deepEqual(system.signals, [[ORPHAN.pid, "SIGKILL"]]);
  system.rows = [];
  await owned.release();
});

// The end of the caller, with an agent that the terminal driver started.

test("the end of the caller stops the group of an agent that still runs", { skip }, async (t) => {
  const system = mockSystem(t, AGENT);
  const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
  system.exit();
  await owned.track();
  system.exit();
  assert.deepEqual(targetsOf(system.signals), [-GROUP]);
  assert.equal(system.signals.length, 2);
  system.rows = [];
  await owned.release();
});

test("the end of the caller stops the group of a known process whose leader ended", {
  skip,
}, async (t) => {
  const known: Row = { ...MEMBER, ppid: GROUP };
  const system = mockSystem(t, AGENT, known);
  const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
  await owned.track();
  system.rows = [known];
  system.exit();
  assert.deepEqual(system.signals, [[-GROUP, "SIGKILL"]]);
  system.rows = [];
  await owned.release();
});

test("the end of the caller reads no other process between a proof and the signal", {
  skip,
}, async (t) => {
  const second: Row = { ...MEMBER, ppid: GROUP };
  const system = mockSystem(t, AGENT, second);
  const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
  await owned.track();
  // The group ends after the check of its first process, and another program gets the ID.
  system.beforeCheck = (pid) => {
    if (pid === second.pid) system.rows = [LATER_LEADER];
  };
  const groups: Row[][] = [];
  system.onSignal = () => groups.push(system.rows);
  system.exit();
  assert.deepEqual(system.signals, [[-GROUP, "SIGKILL"]]);
  assert.deepEqual(groups, [[AGENT, second]]);
  system.rows = [];
  await owned.release();
});

const ends: [what: string, inLastList: Row[], atTheEnd: Row[]][] = [
  ["was empty in the last list", [], []],
  ["was empty in the last list and has a later leader", [], [LATER_LEADER]],
  ["got a later leader after the last list", [AGENT], [LATER_LEADER]],
  ["got other members after the last list", [AGENT], [MEMBER]],
];
for (const [what, inLastList, atTheEnd] of ends) {
  test(`the end of the caller sends no signal to a group that ${what}`, { skip }, async (t) => {
    const system = mockSystem(t, AGENT);
    const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
    await owned.track();
    system.rows = inLastList;
    await owned.track();
    system.rows = atTheEnd;
    system.exit();
    assert.deepEqual(system.signals, []);
    system.rows = [];
    assert.deepEqual(await owned.release(), []);
    system.exit();
    assert.deepEqual(system.signals, []);
  });
}

test("the end of the caller during release() sends no signal to a later group", { skip }, async (t) => {
  const system = mockSystem(t, AGENT);
  const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
  // The agent ends by the first signal, and another program gets its ID before the next list.
  system.onSignal = () => (system.rows = [LATER_LEADER]);
  const atTheEnd: Signal[][] = [];
  let lists = 0;
  system.beforeList = async () => {
    lists += 1;
    if (lists !== 2) return;
    const before = system.signals.length;
    system.exit();
    atTheEnd.push(system.signals.slice(before));
  };
  assert.deepEqual(await owned.release(), []);
  assert.deepEqual(atTheEnd, [[]]);
  // The second signal would already reach the other program.
  assert.deepEqual(system.signals, [[-GROUP, "SIGKILL"]]);
});

test("the end of the caller after a failed list still needs a known process", { skip }, async (t) => {
  const system = mockSystem(t, AGENT);
  const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
  system.beforeList = async () => {
    throw new Error("no list");
  };
  assert.equal(await owned.track(), false);
  system.rows = [LATER_LEADER];
  system.exit();
  assert.deepEqual(system.signals, []);
  system.rows = [AGENT];
  system.exit();
  assert.deepEqual(system.signals, [[-GROUP, "SIGKILL"]]);
  await owned.release();
});

// A command that the library started itself.

test("the end of the caller stops a command only while it runs", { skip }, async (t) => {
  const system = mockSystem(t, COMMAND);
  const { result, end } = start(t, system);
  system.exit();
  assert.deepEqual(system.signals, [[-GROUP, "SIGKILL"]]);
  system.signals.length = 0;
  // Its ID already belongs to another process, but Node.js has not reported its end yet.
  system.rows = [LATER_LEADER];
  system.exit();
  assert.deepEqual(system.signals, []);
  let lists = 0;
  system.beforeList = async () => {
    lists += 1;
    system.exit();
  };
  end();
  await result;
  assert.ok(lists > 0);
  assert.deepEqual(system.signals, []);
});

test("after a normal end, a later group with the same ID gets no signal", { skip }, async (t) => {
  const system = mockSystem(t, LATER_LEADER, { ...MEMBER, ppid: GROUP });
  const { result, end } = start(t, system);
  end();
  const { exitCode, survivors, cleanupError } = await result;
  // No new process gets an ID that a group still has. So the group of the command is certainly gone.
  assert.deepEqual([exitCode, survivors, cleanupError, system.signals], [0, [], undefined, []]);
});

test("after a normal end, unknown processes of the group are reported", { skip }, async (t) => {
  const system = mockSystem(t, MEMBER);
  const { result, end } = start(t, system);
  end();
  const { exitCode, survivors, cleanupError } = await result;
  assert.deepEqual([exitCode, survivors, cleanupError], [0, [], unprovenGroup(MEMBER.pid)]);
  assert.deepEqual(system.signals, []);
});

test("after a normal end, an independent process in the sandbox is reported", { skip }, async (t) => {
  const system = mockSystem(t, WATCHER, WATCHER_CHILD);
  const { result, end } = start(t, system);
  end();
  const { survivors, cleanupError } = await result;
  assert.deepEqual([survivors, cleanupError], [[], unprovenInside(WATCHER.pid)]);
  assert.deepEqual(system.signals, []);
});

test("after a normal end, processes with the ID of the launch are stopped", { skip }, async (t) => {
  const member: Row = { ...MEMBER, launch: "own" };
  const system = mockSystem(t, member, ORPHAN, ORPHAN_CHILD);
  system.onSignal = (target) => (system.rows = system.rows.filter(({ pid }) => pid !== target));
  const { result, end } = start(t, system);
  end();
  const { survivors, cleanupError } = await result;
  assert.deepEqual([survivors, cleanupError], [[], undefined]);
  assert.deepEqual(targetsOf(system.signals), [ORPHAN.pid, ORPHAN_CHILD.pid, member.pid]);
});

test("a process with the ID of the launch gives no right to stop its group", { skip }, async (t) => {
  const member: Row = { ...MEMBER, launch: "own" };
  const stranger: Row = { ...MEMBER, pid: 8_000_008 };
  // Both stay, so every list has them.
  const system = mockSystem(t, member, stranger);
  const { result, end } = start(t, system);
  end();
  const { survivors, cleanupError } = await result;
  assert.deepEqual([survivors, cleanupError], [[member.pid], unprovenGroup(stranger.pid)]);
  assert.deepEqual(targetsOf(system.signals), [member.pid]);
});

test("an unknown process that appears in the group during the cleanup is reported", {
  skip,
}, async (t) => {
  const member: Row = { ...MEMBER, launch: "own" };
  const stranger: Row = { ...MEMBER, pid: 8_000_008 };
  const system = mockSystem(t, member);
  system.onSignal = () => (system.rows = [stranger]);
  const { result, end } = start(t, system);
  end();
  const { survivors, cleanupError } = await result;
  assert.deepEqual([survivors, cleanupError], [[], unprovenGroup(stranger.pid)]);
  assert.deepEqual(targetsOf(system.signals), [member.pid]);
});

test("a process of a later group is not reported after the end of its leader", { skip }, async (t) => {
  const system = mockSystem(t, LATER_LEADER, MEMBER);
  const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
  await owned.track();
  system.rows = [MEMBER];
  assert.deepEqual(await owned.release(), []);
  assert.deepEqual(system.signals, []);
});

test("every command has its own ID, which the caller cannot choose", { skip }, async (t) => {
  const system = mockSystem(t);
  const ids = new Set<string>();
  for (let run = 0; run < 2; run += 1) {
    const { result, end } = start(t, system, { env: { [VARIABLE]: "chosen" } });
    end();
    await result;
    ids.add(system.launchId);
  }
  assert.equal(ids.size, 2);
  for (const id of ids) assert.match(id, /^[\da-f-]{36}$/);
});

/** Another program. The system takes long to tell where it works, and holds the list back. */
const SLOW: Row = { pid: 8_000_010, ppid: 1, pgid: 8_000_010, start: "50" };

for (const later of [LATER_LEADER, MEMBER]) {
  const what = later === LATER_LEADER ? "a later leader" : "other members";
  /** The agent ends during the list, after the list has read it. */
  const delayList = (system: ReturnType<typeof mockSystem>, end = () => {}) => {
    system.beforeDirectory = async (pid) => {
      if (pid !== SLOW.pid) return;
      await delay(50);
      end();
      system.rows = [later, SLOW];
    };
  };

  test(`a delayed list gives no right to signal ${what} of the group of an agent`, {
    skip,
  }, async (t) => {
    const system = mockSystem(t, AGENT, SLOW);
    const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
    delayList(system);
    assert.ok(await owned.track());
    owned.kill(true);
    assert.deepEqual(system.signals, []);
    system.rows = [AGENT, SLOW];
    await owned.release();
    assert.deepEqual(system.signals, []);
  });

  test(`a delayed list gives no right to signal ${what} of the group of a command`, {
    skip,
  }, async (t) => {
    const known: Row = { ...MEMBER, pid: 8_000_011, ppid: GROUP };
    const system = mockSystem(t, AGENT, known, SLOW);
    const { result, end } = start(t, system, { timeoutMs: 50 });
    system.onSignal = (target) => {
      if (target !== -GROUP) return;
      // The first list was in time. The next one finds the known process, which then ends.
      system.onSignal = () => {};
      system.rows = [known, SLOW];
      end();
      system.signals.length = 0;
      delayList(system);
    };
    await result;
    // The signals of the first list are still right for the process that was known then.
    const wrong = system.signals.filter(([target, name]) => target !== known.pid || name === "SIGKILL");
    assert.deepEqual(wrong, []);
  });

  test(`a delayed first list gives no right to signal ${what} of the group of a command`, {
    skip,
  }, async (t) => {
    const system = mockSystem(t, AGENT, SLOW);
    const { result, end } = start(t, system, { timeoutMs: 50 });
    delayList(system, end);
    await result;
    assert.deepEqual(system.signals, []);
  });
}

test("a delayed check of another process gives no right to signal a later group", {
  skip,
}, async (t) => {
  const system = mockSystem(t, AGENT, WATCHER);
  const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
  system.afterInspection = () => (system.rows = [LATER_LEADER, WATCHER]);
  await owned.track();
  owned.kill(true);
  assert.deepEqual(system.signals, []);
  system.rows = [];
  await owned.release();
});

/** Lets the list read one process last, after something else happened. */
function readLast(system: ReturnType<typeof mockSystem>, last: number, change: () => void) {
  system.beforeStat = async (pid) => {
    if (pid !== last) return;
    system.beforeStat = async () => {};
    await delay(50);
    change();
  };
}

// The list reads the agent, then the agent ends, and then the list reads a process of a later group with its ID.
const LATE_MEMBER: Row = { ...MEMBER, ppid: GROUP };
const LATE_CHILD: Row = { ...LATE_MEMBER, pgid: LATE_MEMBER.pid };
for (const [what, late] of [
  ["member", LATE_MEMBER],
  ["child", LATE_CHILD],
] as const) {
  test(`a list that still has the agent does not give it a ${what} of a later leader`, {
    skip,
  }, async (t) => {
    const system = mockSystem(t, AGENT, late);
    const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
    readLast(system, late.pid, () => (system.rows = [LATER_LEADER, late]));
    await owned.track();
    owned.kill(true);
    await owned.release();
    assert.deepEqual(system.signals, []);
  });

  test(`a list that still has a known process does not give it a ${what} of a later one`, {
    skip,
  }, async (t) => {
    const known: Row = { pid: 8_000_011, ppid: GROUP, pgid: GROUP, start: "120" };
    const stranger = what === "child" ? { ...late, ppid: known.pid } : late;
    const system = mockSystem(t, AGENT, known);
    const { result, end } = start(t, system, { timeoutMs: 50 });
    system.onSignal = (target) => {
      if (target !== -GROUP) return;
      system.onSignal = () => {};
      system.rows = [known, stranger];
      end();
      readLast(system, stranger.pid, () => {
        system.rows = [{ ...known, start: "994", pgid: known.pid }, LATER_LEADER, stranger];
      });
    };
    await result;
    assert.ok(!targetsOf(system.signals).includes(stranger.pid));
    assert.deepEqual(
      system.signals.filter(([, name]) => name === "SIGKILL"),
      [],
    );
  });
}

test("a list with an old parent ID does not give the agent the child of another process", {
  skip,
}, async (t) => {
  const parent: Row = { pid: 8_000_012, ppid: 1, pgid: 8_000_012, start: "50" };
  const stranger: Row = { pid: 8_000_013, ppid: parent.pid, pgid: 8_000_013, start: "60" };
  const itsChild: Row = { pid: 8_000_014, ppid: stranger.pid, pgid: stranger.pid, start: "70" };
  const system = mockSystem(t, AGENT, stranger, itsChild, parent);
  const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
  // The list reads the other process, then its parent ends, and then the agent starts one with the ID of that parent.
  const reused: Row = { ...parent, ppid: GROUP, start: "995" };
  readLast(system, parent.pid, () => {
    system.rows = [AGENT, { ...stranger, ppid: 1 }, itsChild, reused];
  });
  await owned.track();
  owned.kill(true);
  assert.deepEqual(targetsOf(system.signals), [-GROUP, GROUP, reused.pid]);
  system.rows = [];
  await owned.release();
});

for (const launch of ["own", "none"]) {
  const what = launch === "own" ? "is stopped" : "is reported without a proof";
  test(`a child whose parent ends during the list ${what}`, { skip }, async (t) => {
    // It left the sandbox and the group, so later nothing leads to it.
    const child: Row = { pid: 8_000_007, ppid: GROUP, pgid: 8_000_007, start: "130", launch };
    const system = mockSystem(t, AGENT, child, SLOW);
    const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
    readLast(system, SLOW.pid, () => (system.rows = [{ ...child, ppid: 1 }, SLOW]));
    await owned.track();
    system.onSignal = (target) => (system.rows = system.rows.filter(({ pid }) => pid !== target));
    assert.deepEqual(await owned.release(), launch === "own" ? [] : [leftover(lostParent(child.pid))]);
    assert.deepEqual(targetsOf(system.signals), launch === "own" ? [child.pid] : []);
  });
}

// The child ends after the list has read it, or the list no longer has it because it was known before.
for (const isKnown of [false, true]) {
  for (const launch of ["own", "none"]) {
    const what = launch === "own" ? "is stopped" : "is reported";
    const parent = isKnown ? "known child" : "new child";
    test(`a process whose parent, a ${parent} of the agent, ends during the list ${what}`, {
      skip,
    }, async (t) => {
      const child: Row = { pid: 8_000_007, ppid: GROUP, pgid: 8_000_007, start: "130" };
      // Both left the sandbox and the group, so later nothing leads to them.
      const below: Row = { pid: 8_000_017, ppid: child.pid, pgid: 8_000_017, start: "140", launch };
      const last: Row = { pid: 8_000_018, ppid: below.pid, pgid: 8_000_018, start: "150", launch };
      const system = mockSystem(t, AGENT, child);
      const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
      if (isKnown) await owned.track();
      system.rows = [AGENT, ...(isKnown ? [] : [child]), below, last, SLOW];
      readLast(system, SLOW.pid, () => (system.rows = [AGENT, { ...below, ppid: 1 }, last, SLOW]));
      await owned.track();
      system.onSignal = (target) => {
        system.rows = system.rows.filter(({ pid }) => pid !== Math.abs(target));
      };
      const issues = await owned.release();
      assert.deepEqual(issues, launch === "own" ? [] : [leftover(lostParent(below.pid, last.pid))]);
      const others = launch === "own" ? [below.pid, last.pid] : [];
      assert.deepEqual(targetsOf(system.signals), [-GROUP, ...others]);
    });
  }
}

for (const launch of ["own", "none"]) {
  const what = launch === "own" ? "is stopped" : "is reported";
  test(`a process whose parent ends and passes its ID on during the list ${what}`, {
    skip,
  }, async (t) => {
    const child: Row = { pid: 8_000_007, ppid: GROUP, pgid: 8_000_007, start: "130" };
    const below: Row = { pid: 8_000_017, ppid: child.pid, pgid: 8_000_017, start: "140", launch };
    const later: Row = { ...child, ppid: 1, start: "998" };
    const itsChild: Row = { pid: 8_000_019, ppid: later.pid, pgid: later.pid, start: "999" };
    const system = mockSystem(t, AGENT, child);
    const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
    await owned.track();
    system.rows = [AGENT, below, later, itsChild, SLOW];
    readLast(system, SLOW.pid, () => {
      system.rows = [AGENT, { ...below, ppid: 1 }, later, itsChild, SLOW];
    });
    await owned.track();
    system.onSignal = (target) => {
      system.rows = system.rows.filter(({ pid }) => pid !== Math.abs(target));
    };
    assert.deepEqual(await owned.release(), launch === "own" ? [] : [leftover(lostParent(below.pid))]);
    assert.deepEqual(targetsOf(system.signals), [-GROUP, ...(launch === "own" ? [below.pid] : [])]);
  });
}

test("a child that lost its parent is still reported after it left the sandbox", { skip }, async (t) => {
  const child: Row = { pid: 8_000_007, ppid: GROUP, pgid: 8_000_007, start: "130", cwd: WORKSPACE };
  const system = mockSystem(t, AGENT, child, SLOW);
  const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
  readLast(system, SLOW.pid, () => (system.rows = [{ ...child, ppid: 1 }, SLOW]));
  await owned.track();
  system.rows = [{ ...child, ppid: 1, cwd: "/elsewhere" }, SLOW];
  assert.deepEqual(await owned.release(), [leftover(lostParent(child.pid))]);
  assert.deepEqual(system.signals, []);
});

test("a process of the group and a child without a parent are both reported, also later", {
  skip,
}, async (t) => {
  const child: Row = { pid: 8_000_007, ppid: GROUP, pgid: 8_000_007, start: "130" };
  const system = mockSystem(t, AGENT, MEMBER, child, SLOW);
  const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
  readLast(system, SLOW.pid, () => (system.rows = [MEMBER, { ...child, ppid: 1 }, SLOW]));
  await owned.track();
  const both = [leftover(`${unprovenGroup(MEMBER.pid)}; ${lostParent(child.pid)}`)];
  assert.deepEqual(await owned.release(), both);
  assert.deepEqual(await owned.release(), both);
  assert.deepEqual(system.signals, []);
});

test("a child that ends together with its parent during the list is no problem", { skip }, async (t) => {
  const child: Row = { pid: 8_000_007, ppid: GROUP, pgid: GROUP, start: "130" };
  const system = mockSystem(t, AGENT, child, SLOW);
  const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
  readLast(system, SLOW.pid, () => (system.rows = [SLOW]));
  await owned.track();
  assert.deepEqual(await owned.release(), []);
  assert.deepEqual(system.signals, []);
});

test("a command that never started has no group", { skip }, async (t) => {
  // The processes of the system itself have the group 0.
  const system = mockSystem(t, { pid: 8_000_009, ppid: 0, pgid: 0, start: "1" });
  const child = new EventEmitter();
  Object.assign(child, { pid: undefined, exitCode: null, signalCode: null });
  t.mock.method(childProcess, "spawn", (() => child) as never);
  syncBuiltinESMExports();
  setTimeout(() => child.emit("error", new Error("no such file")), 100);
  const options = { command: "/nonexistent/synthetic", args: [], cwd: "/", env: {}, sandboxRoot: ROOT };
  const interrupt = AbortSignal.abort("SIGTERM");
  await assert.rejects(runProcess({ ...options, timeoutMs: 20_000, interrupt }), /no such file/);
  assert.deepEqual(system.signals, []);
});

for (const how of ["the time limit", "an interruption"]) {
  const limit = (): Partial<ProcessOptions> => {
    if (how === "the time limit") return { timeoutMs: 50 };
    const interrupt = new AbortController();
    setTimeout(() => interrupt.abort("SIGINT"), 50);
    return { interrupt: interrupt.signal };
  };

  test(`${how} stops the command and the processes that it had`, { skip }, async (t) => {
    const known: Row = { ...MEMBER, ppid: GROUP };
    const child: Row = { pid: 8_000_007, ppid: GROUP, pgid: 8_000_007, start: "130" };
    const system = mockSystem(t, AGENT, known, child);
    // Without the ID of the launch, only the list before the end of the command proves that they belong to it.
    const { result, end } = start(t, system, limit());
    system.onSignal = (target, name) => {
      if (name === "SIGKILL") {
        system.rows = system.rows.filter(({ pid, pgid }) => pid !== target && -pgid !== target);
      } else if (target === -GROUP) {
        system.rows = [known, { ...child, ppid: 1 }];
        end();
      }
    };
    const { survivors, cleanupError } = await result;
    assert.deepEqual([survivors, cleanupError, system.rows], [[], undefined, []]);
    assert.deepEqual(system.signals[0], [-GROUP, how === "the time limit" ? "SIGTERM" : "SIGINT"]);
    const targets = targetsOf(system.signals);
    assert.ok(targets.includes(known.pid) && targets.includes(child.pid), String(targets));
  });

  const later: [what: string, rows: Row[], issue: string | undefined][] = [
    ["a later leader", [LATER_LEADER], undefined],
    ["a later leader with a child", [LATER_LEADER, LATE_CHILD], undefined],
    ["other members", [MEMBER], unprovenGroup(MEMBER.pid)],
  ];
  for (const [what, rows, issue] of later) {
    test(`${what} can have the ID of a command that ends during the list after ${how}`, {
      skip,
    }, async (t) => {
      const system = mockSystem(t);
      const { result, end } = start(t, system, limit());
      let lists = 0;
      system.beforeList = async () => {
        lists += 1;
        if (lists > 1) return;
        await delay(50);
        end();
        system.rows = rows;
      };
      const { exitCode, survivors, cleanupError } = await result;
      assert.deepEqual([exitCode, survivors, cleanupError], [0, [], issue]);
      assert.deepEqual(system.signals, []);
    });
  }

  test(`a later group can have the ID of a command that ends by the signal of ${how}`, {
    skip,
  }, async (t) => {
    const system = mockSystem(t, AGENT);
    const { result, end } = start(t, system, limit());
    const last = how === "the time limit" ? "SIGTERM" : "SIGINT";
    let count = 0;
    system.onSignal = (target) => {
      if (target !== GROUP) return;
      system.onSignal = () => {};
      system.rows = [LATER_LEADER, { ...MEMBER, ppid: GROUP }];
      count = system.signals.length;
      end(last);
    };
    const { exitCode, signal, cleanupError } = await result;
    assert.deepEqual([exitCode, signal, cleanupError], [null, last, undefined]);
    // Only the first signals, while the command still ran.
    assert.ok(count > 0);
    assert.deepEqual(system.signals.slice(count), []);
  });
}

// Two launches in the same sandbox, such as an agent and its fork.

const SIBLING: Row = { ...AGENT, pid: 8_000_020, pgid: 8_000_020, start: "300", launch: "sibling" };
const SIBLING_CHILD: Row = { ...SIBLING, pid: 8_000_021, ppid: SIBLING.pid, start: "310" };
/** In a session of its own. */
const SIBLING_HELPER: Row = { ...SIBLING_CHILD, pid: 8_000_022, pgid: 8_000_022, start: "320" };

test("a live launch in the same sandbox is neither stopped nor reported", { skip }, async (t) => {
  const system = mockSystem(t, AGENT, SIBLING, SIBLING_CHILD);
  const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
  const sibling = ownProcess(SIBLING, ROOT, "sibling");
  system.onSignal = (target) =>
    (system.rows = system.rows.filter(({ pid }) => pid !== Math.abs(target)));
  // The sibling started both of its processes after its own last list.
  system.rows.push(SIBLING_HELPER);
  assert.deepEqual(await owned.release(), []);
  assert.deepEqual(targetsOf(system.signals), [-GROUP]);
  system.signals.length = 0;
  assert.deepEqual(await sibling.release(), []);
  assert.deepEqual(targetsOf(system.signals), [-SIBLING.pid, SIBLING_CHILD.pid, SIBLING_HELPER.pid]);
});

test("a helper of a sibling stays its own after its parent ended", { skip }, async (t) => {
  const system = mockSystem(t, AGENT, SIBLING, SIBLING_HELPER);
  const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
  const sibling = ownProcess(SIBLING, ROOT, "sibling");
  await sibling.track();
  system.rows = [{ ...SIBLING_HELPER, ppid: 1, launch: "none" }];
  assert.deepEqual(await owned.release(), []);
  assert.deepEqual(system.signals, []);
  system.onSignal = (target) =>
    (system.rows = system.rows.filter(({ pid }) => pid !== Math.abs(target)));
  assert.deepEqual(await sibling.release(), []);
  assert.deepEqual(targetsOf(system.signals), [SIBLING_HELPER.pid]);
  assert.deepEqual(system.rows, []);
});

test("a watcher next to two launches is reported by both", { skip }, async (t) => {
  const system = mockSystem(t, SIBLING, WATCHER);
  const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
  const sibling = ownProcess(SIBLING, ROOT, "sibling");
  system.onSignal = (target) =>
    (system.rows = system.rows.filter(({ pid }) => pid !== Math.abs(target)));
  assert.deepEqual(await owned.release(), [leftover(unprovenInside(WATCHER.pid))]);
  assert.deepEqual(system.signals, []);
  assert.deepEqual(await sibling.release(), [leftover(unprovenInside(WATCHER.pid))]);
  assert.deepEqual(targetsOf(system.signals), [-SIBLING.pid]);
});

for (const [what, later] of [
  ["a later process with the ID of a sibling", { ...SIBLING, start: "994", launch: "none" }],
  ["a sibling that is already released", SIBLING],
] as const) {
  test(`${what} is reported`, { skip }, async (t) => {
    const system = mockSystem(t);
    const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
    const sibling = ownProcess(SIBLING, ROOT, "sibling");
    if (later === SIBLING) await sibling.release();
    system.rows = [later];
    assert.deepEqual(await owned.release(), [leftover(unprovenInside(SIBLING.pid))]);
    assert.deepEqual(system.signals, []);
    system.rows = [];
    await sibling.release();
  });
}

test("a launch in another sandbox proves nothing here", { skip }, async (t) => {
  const system = mockSystem(t, WATCHER);
  const owned = ownProcess(AGENT, ROOT, LAUNCH_ID);
  const other = ownProcess(WATCHER, "/imaginary/other", "other");
  assert.deepEqual(await owned.release(), [leftover(unprovenInside(WATCHER.pid))]);
  assert.deepEqual(system.signals, []);
  system.rows = [];
  await other.release();
});

test("a reported launcher is refused when it can belong to a sibling", { skip }, async (t) => {
  const system = mockSystem(t, SIBLING, SIBLING_HELPER, WATCHER);
  const sibling = ownProcess(SIBLING, ROOT, "sibling");
  // The sibling has made no list yet, so it does not know its helper.
  assert.equal(await findLeader(SIBLING_HELPER.pid, ROOT), undefined);
  assert.equal((await findLeader(WATCHER.pid, ROOT))?.pid, WATCHER.pid);
  // The list of the sibling fails after the first one.
  let lists = 0;
  system.beforeList = async () => {
    lists += 1;
    if (lists > 1) throw new Error("no list");
  };
  assert.equal(await findLeader(WATCHER.pid, ROOT), undefined);
  assert.equal(lists, 2);
  assert.deepEqual(system.signals, []);
  system.beforeList = async () => {};
  system.rows = [];
  await sibling.release();
});

// The driver reports a helper of a live sibling by mistake.

/** Lost its parent. Only its environment can still lead to the sibling. */
const LOST_HELPER: Row = { ...SIBLING_HELPER, ppid: 1 };
/** Nothing leads to the sibling any more. */
const UNKNOWN_HELPER: Row = { ...LOST_HELPER, launch: "none" };

const unreadable = () => Object.assign(new Error("synthetic failure"), { code: "EIO" });

/** Counts the lists, and fails in the second one. Returns how often it failed. */
function failSecondList(system: ReturnType<typeof mockSystem>, pid?: number): () => number {
  let lists = 0;
  let failures = 0;
  const fail = () => {
    failures += 1;
    throw unreadable();
  };
  system.beforeList = async () => {
    lists += 1;
    if (lists === 2 && pid === undefined) fail();
  };
  system.beforeStat = async (each) => {
    if (lists === 2 && each === pid) fail();
  };
  return () => failures;
}

/** Forgets the processes, so that the launches can be released without a wait. */
async function forget(system: ReturnType<typeof mockSystem>, ...launches: (OwnedProcess | undefined)[]) {
  system.beforeList = system.beforeStat = async () => {};
  system.rows = [];
  for (const each of launches) await each?.release();
}

for (const [what, pid] of [
  ["fails", undefined],
  ["lacks it", LOST_HELPER.pid],
] as const) {
  test(`a reported helper is refused when the second list ${what}`, { skip }, async (t) => {
    const system = mockSystem(t, SIBLING, LOST_HELPER);
    const sibling = ownProcess(SIBLING, ROOT, "sibling");
    try {
      const failures = failSecondList(system, pid);
      assert.equal(await findLeader(LOST_HELPER.pid, ROOT), undefined);
      assert.equal(failures(), 1);
      // The next lists are complete, so the sibling knows it now.
      assert.equal(await findLeader(LOST_HELPER.pid, ROOT), undefined);
      assert.deepEqual(system.signals, []);
    } finally {
      await forget(system, sibling);
    }
  });
}

/** Starts a launch with a driver that reports this process. `workIn` tells in which directory the driver started it. */
async function startWith(t: TestContext, pid: number, workIn: (directory: string) => void = () => {}) {
  const scratch = mkdtempSync(join(tmpdir(), "determinalism-launch-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const tui = {
    run: async (_file: string, _args: string[], { cwd }: { cwd: string }) => {
      workIn(cwd);
      return { shell_pid: pid, recording: null };
    },
    closeQuiet: async () => {},
  };
  const launch = { command: "/nonexistent/synthetic", args: [], env: {}, cwd: WORKSPACE };
  const size = { cols: 80, rows: 24 };
  return TerminalLaunch.start(tui as never, launch as never, { root: ROOT, scratch } as never, size);
}

for (const how of ["release", "kill"] as const) {
  for (const [what, helper, failing] of [
    ["the second list lacks", LOST_HELPER, LOST_HELPER.pid],
    ["nothing leads to the sibling from", UNKNOWN_HELPER, undefined],
  ] as const) {
    test(`a ${how} of a launch never reaches a helper when ${what} it`, { skip }, async (t) => {
      const system = mockSystem(t, SIBLING, helper);
      const sibling = ownProcess(SIBLING, ROOT, "sibling");
      if (failing) failSecondList(system, failing);
      let wrong: TerminalLaunch | undefined;
      try {
        const error = await startWith(t, helper.pid).then(
          (launch) => {
            wrong = launch;
          },
          (reason: Error) => reason,
        );
        system.onSignal = (target) =>
          (system.rows = system.rows.filter(({ pid }) => pid !== Math.abs(target)));
        // What a session does with a launch that it got. Every signal is recorded instead of sent.
        await wrong?.owned.track();
        if (how === "kill") wrong?.owned.kill(false);
        else await wrong?.owned.release();
        assert.deepEqual(system.signals, []);
        assert.match(String(error?.message), /reported the process 8000022, which is not the launcher/);
      } finally {
        await forget(system, wrong?.owned, sibling);
      }
    });
  }

  test(`a ${how} of a sibling never reaches a process that was refused without a proof`, {
    skip,
  }, async (t) => {
    const system = mockSystem(t, SIBLING, UNKNOWN_HELPER);
    const sibling = ownProcess(SIBLING, ROOT, "sibling");
    try {
      const failures = failSecondList(system, UNKNOWN_HELPER.pid);
      assert.equal(await findLeader(UNKNOWN_HELPER.pid, ROOT), undefined);
      assert.equal(failures(), 1);
      system.onSignal = (target) =>
        (system.rows = system.rows.filter(({ pid }) => pid !== Math.abs(target)));
      await sibling.track();
      if (how === "kill") sibling.kill(false);
      else await sibling.release();
      assert.ok(system.signals.length > 0);
      assert.ok(system.signals.every(([target]) => Math.abs(target) === SIBLING.pid));
    } finally {
      await forget(system, sibling);
    }
  });
}

test("a launcher in its own directory is accepted after a list that missed it", { skip }, async (t) => {
  const launcher: Row = { ...WATCHER, ppid: process.pid, launch: "none" };
  const system = mockSystem(t, SIBLING, LOST_HELPER, launcher);
  const sibling = ownProcess(SIBLING, ROOT, "sibling");
  let launch: TerminalLaunch | undefined;
  try {
    const failures = failSecondList(system, launcher.pid);
    let directory = "";
    launch = await startWith(t, launcher.pid, (cwd) => {
      directory = cwd;
      launcher.cwd = cwd;
    });
    assert.deepEqual([launch.pid, failures()], [launcher.pid, 1]);
    assert.notEqual(directory, WORKSPACE);
    system.onSignal = (target) =>
      (system.rows = system.rows.filter(({ pid }) => pid !== Math.abs(target)));
    assert.deepEqual(await launch.owned.release(), []);
    assert.deepEqual(targetsOf(system.signals), [-launcher.pid]);
  } finally {
    await forget(system, launch?.owned, sibling);
  }
});

test("only the exact directory of a start proves its launcher", { skip }, async (t) => {
  const directory = `${ROOT}/scratch/launch-1`;
  const system = mockSystem(t);
  for (const cwd of [`${directory}/below`, `${directory}-2`, `${ROOT}/scratch`, WORKSPACE, undefined]) {
    system.rows = [{ ...WATCHER, ...(cwd && { cwd }) }];
    if (cwd === undefined) delete system.rows[0]!.cwd;
    assert.equal(await findLeader(WATCHER.pid, directory, ROOT), undefined, cwd);
  }
  system.rows = [{ ...WATCHER, cwd: directory }];
  assert.equal((await findLeader(WATCHER.pid, directory, ROOT))?.pid, WATCHER.pid);
});
