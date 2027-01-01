// Changes TMPDIR of the test process, so it must not share a file with other runs.
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  type Agent,
  checkpoint,
  claude,
  codex,
  conversation,
  type RunOptions,
  reply,
  SetupError,
  scenario,
  shell,
  write,
} from "determinalism";

const binary = fileURLToPath(new URL("support/scripted-agent.mjs", import.meta.url));
const model = scenario([shell("true"), reply("DONE")]);

/** Points TMPDIR to a new directory, so a test sees everything that a run leaves behind. */
async function useTemporary(t: TestContext): Promise<string> {
  const temporary = await mkdtemp(join(tmpdir(), "determinalism-test-"));
  const original = process.env.TMPDIR;
  process.env.TMPDIR = temporary;
  t.after(async () => {
    if (original === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = original;
    await rm(temporary, { recursive: true, force: true });
  });
  return temporary;
}

test("setup errors name the problem and leave nothing behind", async (t) => {
  const temporary = await useTemporary(t);
  const notExecutable = join(temporary, "plain.txt");
  await writeFile(notExecutable, "");

  const cases: [Partial<RunOptions>, RegExp, Agent?][] = [
    [
      { binary: "determinalism-no-such-agent" },
      /Cannot find the executable "determinalism-no-such-agent"/,
    ],
    [{ binary: notExecutable }, /Cannot find the executable/],
    [{ timeoutMs: 0 }, /"timeoutMs" must be an integer/],
    [{ timeoutMs: Number.POSITIVE_INFINITY }, /"timeoutMs" must be an integer/],
    [{ prompt: "" }, /"prompt" must not be empty/],
    [{ args: 5 as never }, /"args" must be a list of strings/],
    // The turns are checked before the library even looks for the agent.
    [
      { model: conversation(model) as never, binary: "determinalism-no-such-agent" },
      /^run\(\) has one turn, but "model" is a conversation\./,
    ],
    [{ files: { "../escape.txt": "" } }, /inside the workspace/],
    [{ model: scenario([write("a.txt", "a"), reply("DONE")]) }, /codex has no native tool for "write"/],
    [{ files: { a: "", "a/b": "" } }, /Cannot create the sandbox: /],
    [{ artifactsDir: notExecutable }, /Cannot create the artifact directory: /],
    // Variables that isolate the run. Other names stay allowed.
    [{ env: { HOME: temporary, TZ: "UTC", CUSTOM: "1" } }, /"env" cannot replace HOME\. /],
    [{ env: { CODEX_HOME: temporary, https_proxy: "" } }, /cannot replace CODEX_HOME, https_proxy\. /],
    [
      { env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9" } },
      /cannot replace ANTHROPIC_BASE_URL\. /,
      claude,
    ],
    [
      { checkpoints: { ran: () => {} } },
      /^"checkpoints": the model has no checkpoint "ran"\. It has none\.$/,
    ],
    [
      { model: scenario([checkpoint("ran"), reply("DONE")]), checkpoints: { run: () => {} } },
      /^"checkpoints": the model has no checkpoint "run"\. It has "ran"\.$/,
    ],
    [
      { model: scenario([checkpoint("ran"), reply("DONE")]), checkpoints: { ran: true as never } },
      /^"checkpoints": the handler for "ran" must be a function\.$/,
    ],
    // Plain objects that scenario() did not check.
    [{ model: { steps: [] } }, /needs at least one step/],
    [{ model: { steps: [shell("true")] } }, /the last step must be a reply/],
    [{ model: { steps: [reply("DONE"), shell("true")] } }, /it must be the last step/],
    [
      { model: { steps: [write("../../outside", ""), reply("DONE")] } },
      /must be a relative path inside the workspace/,
      claude,
    ],
  ];
  for (const [extra, message, agent = codex] of cases) {
    await assert.rejects(
      agent.run({ model, prompt: "Go", binary, ...extra }),
      (error) => error instanceof SetupError && message.test(error.message),
    );
  }
  assert.deepEqual(await readdir(temporary), ["plain.txt"]);
});

test("a failed version check stops or reports the processes that it started", async (t) => {
  const temporary = await useTemporary(t);
  const pidFile = join(temporary, "pid.txt");
  const env = { SCRIPTED_AGENT: "broken-version", SCRIPTED_AGENT_PID_FILE: pidFile };
  const run = codex.run({ model, prompt: "Go", binary, env });
  const error = await run.catch((reason: unknown) => reason);
  const pid = Number(await readFile(pidFile, "utf8"));
  assert.ok(pid > 0);
  const alive = isAlive(pid);

  assert.ok(error instanceof SetupError, String(error));
  assert.match(error.message, /--version" failed: it exited with code 1\.\nno version here/);
  // Only Linux shows the environment of a process, which proves where a process without a parent comes from.
  const isLinux = process.platform === "linux";
  assert.equal(alive, !isLinux);
  assert.equal(error.message.includes(`the processes ${pid} work in the sandbox`), !isLinux);
  assert.equal(error.message.endsWith("no version here"), isLinux);
  assert.deepEqual(await readdir(temporary), ["pid.txt"]);
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
