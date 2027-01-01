// A command that Node.js still reports as running, while nothing proves that its ID is still its own. The files of
// /proc make this a test for Linux.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  COMMAND,
  GROUP,
  LATER_LEADER,
  MEMBER,
  mockSystem,
  type Row,
  start,
} from "./support/synthetic-system.ts";

const skip = process.platform !== "linux";

/** What the system can tell about the ID of a command whose end Node.js has not reported yet. */
const noProof: [what: string, leader: Row[], error?: string][] = [
  ["is gone", []],
  ["has ended", [{ ...LATER_LEADER, state: "Z" }]],
  ["cannot be read", [COMMAND], "EIO"],
  ["belongs to another program", [LATER_LEADER]],
  ["belongs to a later child of this program", [{ ...COMMAND, start: "997" }]],
];
/** Makes the checks directly before a signal fail for the command. */
const failChecks = (system: ReturnType<typeof mockSystem>, code: string | undefined) => {
  if (code === undefined) return;
  system.beforeCheck = (pid) => {
    if (pid === GROUP) throw Object.assign(new Error("cannot read"), { code });
  };
};

for (const [what, leader, error] of noProof) {
  test(`the end of the caller sends no signal when the process of a command ${what}`, {
    skip,
  }, async (t) => {
    const system = mockSystem(t, ...leader, MEMBER);
    const { result, end } = start(t, system);
    failChecks(system, error);
    system.exit();
    assert.deepEqual(system.signals, []);
    system.rows = [];
    end();
    await result;
  });

  for (const isListed of [true, false]) {
    const list = isListed ? "a list" : "no list";
    const how = isListed ? "the time limit" : "an interruption";
    test(`with ${list}, ${how} sends no signal when the process of a command ${what}`, {
      skip,
    }, async (t) => {
      const system = mockSystem(t, ...leader, MEMBER);
      if (!isListed) {
        system.beforeList = async () => {
          throw new Error("no list");
        };
      }
      // Node.js never reports the end of the command, and that must not hold back the result.
      const interrupt = isListed ? undefined : AbortSignal.abort("SIGINT");
      const { result, child } = start(t, system, { timeoutMs: 50, ...(interrupt && { interrupt }) });
      failChecks(system, error);
      const started = performance.now();
      const { timedOut, interrupted, exitCode, cleanupError = "" } = await result;
      assert.ok(performance.now() - started < 12_000);
      assert.deepEqual([timedOut, interrupted], [isListed, !isListed]);
      assert.deepEqual([exitCode, system.signals], [null, []]);
      // The command does not keep the program of the caller running either.
      assert.ok(child.isReleased);
      if (!isListed) assert.match(cleanupError, /^no list; /);
      if (!isListed || error === undefined) {
        assert.match(cleanupError, new RegExp(`the end of the command ${GROUP} is not known$`));
      }
      // With a later leader, the other process belongs to its group.
      const isReported = cleanupError.includes("have the group of the agent");
      assert.equal(
        isReported,
        isListed && !leader.some(({ state, start }) => !state && start !== "100"),
      );
    });
  }
}

test("a command that could not be read at its start is not taken for a later child of this program", {
  skip,
}, async (t) => {
  const system = mockSystem(t, { ...COMMAND, start: "997" }, MEMBER);
  failChecks(system, "EIO");
  const { result } = start(t, system, { timeoutMs: 50 });
  system.beforeCheck = () => {};
  system.exit();
  const { exitCode, cleanupError = "" } = await result;
  system.exit();
  assert.deepEqual([exitCode, system.signals], [null, []]);
  assert.match(cleanupError, new RegExp(`the end of the command ${GROUP} is not known$`));
});

test("the end of the caller stops the group of a command that a known process still proves", {
  skip,
}, async (t) => {
  const known: Row = { ...MEMBER, ppid: GROUP };
  const system = mockSystem(t, COMMAND, known);
  const { result, end } = start(t, system, { timeoutMs: 50, graceMs: 100 });
  system.onSignal = () => {
    system.onSignal = () => {};
    // The command has ended, but Node.js does not know it yet.
    system.rows = [{ ...COMMAND, state: "Z" }, known];
    system.signals.length = 0;
    system.exit();
    assert.deepEqual(system.signals, [[-GROUP, "SIGKILL"]]);
    system.rows = [];
    end("SIGTERM");
  };
  assert.equal((await result).cleanupError, undefined);
});
