// Changes TMPDIR of the test process, so it must not share a file with other runs.
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { codex, reply, scenario, SetupError, shell, write, type RunOptions } from "determinalism";

const binary = fileURLToPath(new URL("support/scripted-agent.mjs", import.meta.url));

test("setup errors name the problem and leave nothing behind", async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), "determinalism-test-"));
  const notExecutable = join(temporary, "plain.txt");
  await writeFile(notExecutable, "");
  const model = scenario([shell("true"), reply("DONE")]);
  const original = process.env.TMPDIR;
  process.env.TMPDIR = temporary;
  t.after(async () => {
    if (original === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = original;
    await rm(temporary, { recursive: true, force: true });
  });

  const cases: [Partial<RunOptions>, RegExp][] = [
    [{ binary: "determinalism-no-such-agent" }, /Cannot find the executable "determinalism-no-such-agent"/],
    [{ binary: notExecutable }, /Cannot find the executable/],
    [{ timeoutMs: 0 }, /"timeoutMs" must be an integer/],
    [{ timeoutMs: Number.POSITIVE_INFINITY }, /"timeoutMs" must be an integer/],
    [{ prompt: "" }, /"prompt" must not be empty/],
    [{ files: { "../escape.txt": "" } }, /inside the workspace/],
    [{ model: scenario([write("a.txt", "a"), reply("DONE")]) }, /codex has no native tool for "write"/],
  ];
  for (const [extra, message] of cases) {
    await assert.rejects(
      codex.run({ model, prompt: "Go", binary, ...extra }),
      (error) => error instanceof SetupError && message.test(error.message),
    );
  }
  assert.deepEqual(await readdir(temporary), ["plain.txt"]);
});
