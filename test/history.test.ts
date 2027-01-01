// Takes snapshots of a directory that the test changes itself. No test waits for a fixed time: the files
// change inside the condition, so the order of events is always the same.
import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createSnapshots, SnapshotError, type SnapshotOptions } from "../src/history.ts";

async function prepare(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "determinalism-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "sessions");
  const target = join(root, "snapshots");
  const file = join(source, "2026", "one.jsonl");
  mkdirSync(join(source, "2026"), { recursive: true });
  const take = createSnapshots(source, target);
  let end = (_reason: Error) => {};
  const ended = new Promise<Error>((resolve) => (end = resolve));
  return {
    source,
    target,
    file,
    end: (reason: Error) => end(reason),
    snapshot: (options: SnapshotOptions = {}) => take(options, ended),
  };
}

const read = (path: string) => readFileSync(path, "utf8");

async function failure(wait: Promise<unknown>): Promise<SnapshotError> {
  const error = await wait.then(
    () => assert.fail("The snapshot must fail."),
    (reason: unknown) => reason,
  );
  assert.ok(error instanceof SnapshotError, String(error));
  return error;
}

test("a snapshot is an independent copy of the bytes on the disk", async (t) => {
  const { target, file, snapshot } = await prepare(t);
  // The last line is incomplete, and it ends in the middle of a character.
  const partial = Buffer.concat([Buffer.from('{"a":1}\n{"b":"'), Buffer.from("é").subarray(0, 1)]);
  writeFileSync(file, partial);
  const [first, ...others] = await snapshot();
  assert.deepEqual([first, others], [join(target, "1", "2026", "one.jsonl"), []]);
  assert.deepEqual(readFileSync(first!), partial);

  appendFileSync(file, Buffer.concat([Buffer.from("é").subarray(1), Buffer.from('"}\n')]));
  const [second] = await snapshot();
  assert.equal(second, join(target, "2", "2026", "one.jsonl"));
  assert.equal(read(second!), '{"a":1}\n{"b":"é"}\n');
  // An earlier copy does not follow the original.
  assert.deepEqual(readFileSync(first!), partial);
});

test("without transcripts, a snapshot is empty", async (t) => {
  const { source, snapshot } = await prepare(t);
  assert.deepEqual(await snapshot(), []);
  await rm(source, { recursive: true });
  assert.deepEqual(await snapshot(), []);
});

test("a snapshot has exactly the copies that met the condition", async (t) => {
  const { target, file, source, snapshot } = await prepare(t);
  writeFileSync(file, "1\n");
  const seen: string[] = [];
  const paths = await snapshot({
    until: async ([path]) => {
      seen.push(read(path!));
      // What the agent writes now belongs to the next copy, also after the condition is met.
      appendFileSync(file, `${seen.length + 1}\n`);
      if (seen.length === 2) writeFileSync(join(source, "late.jsonl"), "");
      return seen.length === 3;
    },
  });
  assert.deepEqual(seen, ["1\n", "1\n2\n", "1\n2\n3\n"]);
  assert.deepEqual(paths, [join(target, "1", "2026", "one.jsonl"), join(target, "1", "late.jsonl")]);
  assert.equal(read(paths[0]!), "1\n2\n3\n");
  assert.equal(read(file), "1\n2\n3\n4\n");
  // The rejected copies are gone.
  assert.deepEqual(readdirSync(target), ["1"]);
});

test("a snapshot in time keeps the last copies that the condition saw", async (t) => {
  const { target, file, snapshot } = await prepare(t);
  writeFileSync(file, "1\n");
  const seen: string[] = [];
  const error = await failure(
    snapshot({
      timeoutMs: 400,
      until: ([path]) => {
        seen.push(read(path!));
        appendFileSync(file, "+\n");
        return false;
      },
    }),
  );
  assert.match(
    error.message,
    /^The history did not meet the condition within 400 ms\. The last copy has /,
  );
  assert.ok(error.message.includes(`${error.paths[0]} (${seen.at(-1)!.length} bytes)`), error.message);
  assert.deepEqual(error.paths, [join(target, "1", "2026", "one.jsonl")]);
  assert.equal(read(error.paths[0]!), seen.at(-1));
  assert.deepEqual(readdirSync(target), ["1"]);
});

test("the time limit also covers a condition that never answers", async (t) => {
  const { file, snapshot } = await prepare(t);
  writeFileSync(file, "1\n");
  const start = performance.now();
  const error = await failure(snapshot({ timeoutMs: 300, until: () => new Promise(() => {}) }));
  assert.ok(performance.now() - start < 2_000);
  assert.equal(read(error.paths[0]!), "1\n");
});

test("a condition that blocks the timer cannot accept a copy after the time limit", async (t) => {
  const { file, snapshot } = await prepare(t);
  writeFileSync(file, "1\n");
  const seen: string[][] = [];
  const error = await failure(
    snapshot({
      timeoutMs: 100,
      until: (paths) => {
        seen.push(paths);
        for (const end = performance.now() + 150; performance.now() < end; );
        return true;
      },
    }),
  );
  assert.match(
    error.message,
    /^The history did not meet the condition within 100 ms\. The last copy has /,
  );
  assert.deepEqual(seen, [error.paths]);
  assert.equal(read(error.paths[0]!), "1\n");
});

test("the time limit also covers the copy itself", async (t) => {
  const { source, target, snapshot } = await prepare(t);
  for (let i = 0; i < 300; i += 1) writeFileSync(join(source, `${i}.jsonl`), "1\n");
  const error = await failure(snapshot({ timeoutMs: 1 }));
  assert.match(error.message, /within 1 ms\. The last copy has no transcript\.$/);
  assert.deepEqual(error.paths, []);
  assert.deepEqual(readdirSync(target), []);
});

test("a copy that is complete only after the end does not replace the last one", async (t) => {
  const { source, target, file, end, snapshot } = await prepare(t);
  writeFileSync(file, "1\n");
  // Many files, so the next copy still runs when its directory is there.
  for (let i = 0; i < 300; i += 1) writeFileSync(join(source, `${i}.jsonl`), "");
  const endDuringCopy = () => {
    if (existsSync(join(target, "1.next"))) end(new Error("The agent is gone."));
    else setImmediate(endDuringCopy);
  };
  const seen: string[] = [];
  const isFirst = (path: string) => path.endsWith("one.jsonl");
  const error = await failure(
    snapshot({
      until: (paths) => {
        seen.push(read(paths.find(isFirst)!));
        appendFileSync(file, "2\n");
        endDuringCopy();
        return false;
      },
    }),
  );
  assert.match(error.message, /^The wait for the history ended early\. The agent is gone\. /);
  assert.deepEqual(seen, ["1\n"]);
  assert.equal(read(error.paths.find(isFirst)!), "1\n");
  assert.deepEqual(readdirSync(target), ["1"]);
});

test("only the value true meets the condition, and its error ends the wait", async (t) => {
  const { file, snapshot } = await prepare(t);
  writeFileSync(file, "1\n");
  let calls = 0;
  const until = () => {
    calls += 1;
    return (calls === 3 ? true : "yes") as boolean;
  };
  await snapshot({ until });
  assert.equal(calls, 3);

  const reason = new assert.AssertionError({ message: "Wrong record" });
  const wait = snapshot({
    until: () => {
      throw reason;
    },
  });
  await assert.rejects(wait, (error) => error === reason);
  await assert.rejects(snapshot({ until: 5 as never }), /^TypeError: "until" must be a function\./);
  await assert.rejects(snapshot({ timeoutMs: 0 }), /"timeoutMs" must be an integer/);
});

test("the end of the session ends the wait and keeps the last copies", async (t) => {
  const { file, end, snapshot } = await prepare(t);
  writeFileSync(file, "1\n");
  const error = await failure(
    snapshot({
      until: () => {
        end(new Error("The agent is gone."));
        return new Promise(() => {});
      },
    }),
  );
  assert.match(
    error.message,
    /^The wait for the history ended early\. The agent is gone\. The last copy/,
  );
  assert.ok(existsSync(error.paths[0]!));
  const late = await failure(snapshot());
  assert.deepEqual([late.message, late.paths], ["The agent is gone.", []]);
});

test("simultaneous snapshots do not disturb each other", async (t) => {
  const { target, file, snapshot } = await prepare(t);
  writeFileSync(file, "1\n");
  const waits = [1, 2, 3].map((count) => {
    let calls = 0;
    return snapshot({
      until: () => {
        calls += 1;
        return calls === count;
      },
    });
  });
  const paths = await Promise.all(waits);
  assert.deepEqual(
    paths.flat(),
    [1, 2, 3].map((number) => join(target, String(number), "2026", "one.jsonl")),
  );
  for (const path of paths.flat()) assert.equal(read(path), "1\n");
});
