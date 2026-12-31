# Getting started

In this guide you write a test that runs the real Claude Code, break it on purpose, and read the files
that it leaves behind.

You need Node.js 22.18 or later on macOS or Linux, and `claude` on your `PATH`. You do not have to sign
in, because the agent talks to a model on your machine. To use Codex, replace `claude` with `codex` in the
code. The steps below work with both.

## Install

```sh
npm install --save-dev determinalism
```

## Write a test

Save this as `moon.test.ts`:

```ts
import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { claude, reply, scenario, shell } from "determinalism";

const model = scenario([
  shell("echo 'Full moon' > moon.md"),
  shell("cat moon.md", { expect: "Full moon" }),
  reply("The moon is on file."),
]);

test("the agent notes the phase of the moon", async (t) => {
  const { artifacts } = await claude.run({ model, prompt: "Note the phase of the moon" });
  t.after(() => rm(artifacts.dir, { recursive: true, force: true }));

  const note = await readFile(join(artifacts.workspace, "moon.md"), "utf8");
  assert.equal(note, "Full moon\n");
});
```

The [scenario](scenarios.md) has everything that the model says. It asks for two commands and ends the turn
with a reply. The agent runs the commands for real, in a temporary workspace.

Run the test:

```sh
node --test moon.test.ts
```

## Break it

Change `expect` to `"New moon"` and run the test again. The command still prints `Full moon`, so the model
does not continue, and the error says why:

```text
claude run failed (2.1.358 (Claude Code)):
  - [unexpected-result] Request 3 was rejected: the result of "toolu_det_2" does not contain "New moon". Output: "Full moon" (waiting for step 3).
```

More issues can follow, because the agent stops when the model rejects its request. Start with the first
one. [Troubleshooting](troubleshooting.md) explains every code.

## Look at the files

The last line of the error names a directory. It has the transcript that the agent wrote, the workspace,
and every request to the model. [Saved files](runs.md#saved-files) describes them.

A passing run saves the same files. Your test reads them to check the code that you care about, and then
deletes them, as `t.after()` does above.

## Next steps

- Test a [transcript parser](../examples/transcript-parser.test.ts) or a
  [Claude Code hook](../examples/claude-hook.test.ts) with a complete example.
- [Drive the agent in a terminal](terminal.md) to type, read the screen, and answer permission prompts.
- [Start the agent yourself](external.md) when your program or a shell script owns it.
- [Run the tests in CI](ci.md) with fixed versions of the agents.
