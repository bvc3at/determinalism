import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createArtifacts, saveArtifacts } from "../src/artifacts.ts";

// Root can read every directory.
const skip = process.getuid?.() === 0;

test("an unreadable source is reported, but a missing one is not", { skip }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "determinalism-test-"));
  const locked = join(root, "locked");
  await mkdir(join(locked, "workspace"), { recursive: true });
  await chmod(locked, 0o000);
  t.after(async () => {
    await chmod(locked, 0o700);
    await rm(root, { recursive: true, force: true });
  });

  const artifacts = await createArtifacts(join(root, "artifacts"));
  const errors = await saveArtifacts(artifacts, {
    workspace: join(locked, "workspace"),
    transcripts: join(root, "missing"),
    journal: [],
    stdout: "",
    stderr: "",
  });
  assert.deepEqual(
    errors.map((error) => (error as NodeJS.ErrnoException).code),
    ["EACCES"],
  );
  assert.deepEqual(artifacts.transcripts, []);
});
