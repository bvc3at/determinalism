// Tests a Claude Code hook. The real CLI decides when the hook runs and what it receives.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { claude, reply, scenario, write } from "determinalism";

const settings = {
  hooks: {
    PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "sh audit.sh" }] }],
  },
};

/** The hook under test. It gets the event as JSON on standard input. */
const hook = `cat >> "$CLAUDE_PROJECT_DIR/audit.jsonl"\n`;

test("the hook records every written file", async (t) => {
  const model = scenario([write("moon.md", "Full moon\n"), reply("DONE")]);

  const { artifacts } = await claude.run({
    model,
    prompt: "Write the note",
    files: { ".claude/settings.json": JSON.stringify(settings), "audit.sh": hook },
  });
  t.after(() => rm(artifacts.dir, { recursive: true, force: true }));

  const event = JSON.parse(readFileSync(join(artifacts.workspace, "audit.jsonl"), "utf8"));
  assert.equal(event.hook_event_name, "PostToolUse");
  assert.equal(event.tool_name, "Write");
  assert.equal(event.tool_input.content, "Full moon\n");
});
