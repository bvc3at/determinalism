import assert from "node:assert/strict";
import { test } from "node:test";
import { read, reply, SetupError, type Step, scenario, shell, tool, write } from "determinalism";
import { parseScenario } from "../src/scenario.ts";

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

test("the JSON form of a scenario describes the same scenario", () => {
  const model = scenario([
    shell("printf '%s' \"$HOME\"", { id: "a", expect: "/" }),
    read("missing file.md", { expectError: true }),
    write("notes/ü.md", "line\n\ttab\n"),
    tool("Custom", { nested: { list: [1, null, "x"] } }),
    reply("done"),
  ]);
  assert.deepEqual(parseScenario(JSON.stringify(model)), model);
  assert.deepEqual(parseScenario(JSON.stringify(model, null, 2)), model);
});

const DONE = { type: "reply", text: "done" };
const malformed: [string, unknown, RegExp][] = [
  ["null", null, /^A scenario must be an object with a list of "steps", not null\.$/],
  ["a list", [DONE], /^A scenario must be an object with a list of "steps", not a list\.$/],
  ["no steps", {}, /with a list of "steps", not an object\.$/],
  ["steps of another type", { steps: "shell" }, /with a list of "steps"/],
  [
    "an unknown field",
    { steps: [DONE], prompt: "Go" },
    /^Scenario: unknown field "prompt"\. Known fields: steps\.$/,
  ],
  [
    "a step that is text",
    { steps: ["ls", DONE] },
    /^Step 1 must be an object with a "type", not "ls"\.$/,
  ],
  [
    "a step that is null",
    { steps: [null, DONE] },
    /^Step 1 must be an object with a "type", not null\.$/,
  ],
  [
    "no type",
    { steps: [{ command: "ls" }, DONE] },
    /^Step 1: "type" must be one of "shell".*, not missing\.$/,
  ],
  ["an unknown type", { steps: [{ type: "bash" }, DONE] }, /^Step 1: "type" must be .*, not "bash"\.$/],
  ["an inherited name", { steps: [{ type: "toString" }, DONE] }, /not "toString"\.$/],
  [
    "a missing command",
    { steps: [{ type: "shell" }, DONE] },
    /^Step 1 \(shell\): "command" must be a string, not missing\.$/,
  ],
  [
    "a numeric path",
    { steps: [{ type: "read", path: 7 }, DONE] },
    /^Step 1 \(read\): "path" must be a string, not 7\.$/,
  ],
  [
    "no content",
    { steps: [{ type: "write", path: "a" }, DONE] },
    /"content" must be a string, not missing/,
  ],
  [
    "a list as input",
    { steps: [{ type: "tool", name: "X", input: [] }, DONE] },
    /"input" must be an object, not a list/,
  ],
  [
    "a numeric ID",
    { steps: [{ type: "shell", command: "ls", id: 1 }, DONE] },
    /"id" must be a string, not 1/,
  ],
  [
    "null as expect",
    { steps: [{ type: "shell", command: "ls", expect: null }, DONE] },
    /"expect" must be a string, not null/,
  ],
  [
    "text as expectError",
    { steps: [{ type: "shell", command: "ls", expectError: "yes" }, DONE] },
    /"expectError" must be true or false, not "yes"/,
  ],
  [
    "a misspelled field",
    { steps: [{ type: "shell", command: "ls", expects: "x" }, DONE] },
    /^Step 1 \(shell\): unknown field "expects"\. Known fields: type, command, id, expect, expectError\.$/,
  ],
  [
    "an expectation on a reply",
    { steps: [{ ...DONE, expect: "x" }] },
    /^Step 1 \(reply\): unknown field "expect"/,
  ],
  [
    "a numeric reply",
    { steps: [{ type: "reply", text: 1 }] },
    /^Step 1 \(reply\): "text" must be a string, not 1/,
  ],
];
for (const [name, value, message] of malformed) {
  test(`a JSON scenario with ${name} is rejected`, () => {
    assert.throws(
      () => parseScenario(JSON.stringify(value)),
      // The function is internal, so its errors come from the sources and not from the package.
      (error: Error) => error.name === "SetupError" && message.test(error.message),
    );
  });
}

test("a file that is not JSON is rejected without a stack of parser details", () => {
  assert.throws(() => parseScenario("steps: []"), /^SetupError: The scenario is not valid JSON: /);
});

test("plain JavaScript gets the same type checks", () => {
  const steps = [{ type: "shell", command: 7 }, DONE] as unknown as Step[];
  assert.throws(() => scenario(steps), /"command" must be a string, not 7/);
  assert.throws(() => scenario(undefined as unknown as Step[]), /must be a list, not missing/);
});
