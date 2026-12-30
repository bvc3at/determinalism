import assert from "node:assert/strict";
import { test } from "node:test";
import { reply, scenario, SetupError, shell, tool, write, type Step } from "determinalism";

test("a scenario is an immutable copy that survives JSON", () => {
  const input = { nested: { value: 1 } };
  const model = scenario([tool("Custom", input, { id: "a" }), reply("done")]);
  input.nested.value = 2;

  assert.deepEqual(JSON.parse(JSON.stringify(model)), {
    steps: [
      { type: "tool", name: "Custom", input: { nested: { value: 1 } }, id: "a" },
      { type: "reply", text: "done" },
    ],
  });
  assert.throws(() => (model.steps as Step[]).push(reply("more")), TypeError);
});

const invalid: [string, Step[], RegExp][] = [
  ["no steps", [], /at least one step/],
  ["no final reply", [shell("true")], /last step must be a reply/],
  ["a reply in the middle", [reply("a"), reply("b")], /must be the last step/],
  ["an empty reply", [reply(" ")], /must not be empty/],
  ["an empty command", [shell(""), reply("a")], /command is empty/],
  ["a repeated call ID", [shell("a", { id: "x" }), shell("b", { id: "x" }), reply("a")], /already used/],
  ["a malformed call ID", [shell("a", { id: "x y" }), reply("a")], /1 to 64/],
  ["an expectation that matches anything", [shell("a", { expect: "" }), reply("a")], /match any result/],
  ["an absolute path", [write("/etc/motd", "x"), reply("a")], /inside the workspace/],
  ["a path outside the workspace", [write("a/../../b", "x"), reply("a")], /inside the workspace/],
];

for (const [name, steps, message] of invalid) {
  test(`a scenario with ${name} is rejected`, () => {
    assert.throws(
      () => scenario(steps),
      (error) => error instanceof SetupError && message.test(error.message),
    );
  });
}
