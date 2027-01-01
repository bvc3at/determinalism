import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Conversation,
  checkpoint,
  conversation,
  read,
  reply,
  type Scenario,
  SetupError,
  type Step,
  scenario,
  shell,
  tool,
  turn,
  write,
} from "determinalism";
import { copyModel, parseScenario } from "../src/scenario.ts";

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
    "several turns",
    { turns: [{ steps: [DONE] }] },
    /^The file has a conversation, but `determinalism with` plays one turn\./,
  ],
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
    "a checkpoint without a name",
    { steps: [{ type: "checkpoint" }, DONE] },
    /^Checkpoint before step 1: "name" must be a string, not missing\.$/,
  ],
  [
    "a checkpoint with an empty name",
    { steps: [{ type: "checkpoint", name: " " }, DONE] },
    /^Checkpoint before step 1: the name must not be empty\.$/,
  ],
  [
    "an expectation on a checkpoint",
    { steps: [{ type: "checkpoint", name: "x", expect: "y" }, DONE] },
    /^Checkpoint before step 1: unknown field "expect"\. Known fields: type, name\.$/,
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

test("a turn is a scenario, and a conversation is an immutable list of them", () => {
  const input = { nested: { value: 1 } };
  const steps = [tool("Custom", input), reply("done")] as const;
  const custom = turn(...steps);
  assert.deepEqual(custom, scenario(steps));

  const model = conversation(custom, turn(reply("next")), custom);
  assert.deepEqual(JSON.parse(JSON.stringify(model)), {
    turns: [
      {
        steps: [
          { type: "tool", name: "Custom", input: { nested: { value: 1 } } },
          { type: "reply", text: "done" },
        ],
      },
      { steps: [{ type: "reply", text: "next" }] },
      {
        steps: [
          { type: "tool", name: "Custom", input: { nested: { value: 1 } } },
          { type: "reply", text: "done" },
        ],
      },
    ],
  });
  assert.throws(() => (model.turns as Scenario[]).push(custom), TypeError);
  assert.throws(() => (model.turns[0]!.steps as Step[]).pop(), TypeError);
  // The JSON form is a model too.
  assert.deepEqual(copyModel(JSON.parse(JSON.stringify(model))), model);
});

test("a conversation copies turns that were built by hand", () => {
  const byHand = { steps: [reply("one")] };
  const model = conversation(byHand);
  byHand.steps.push(reply("two"));
  assert.deepEqual(model, { turns: [{ steps: [{ type: "reply", text: "one" }] }] });
});

test("a checkpoint is data, and its name belongs to one turn", () => {
  const step = turn(checkpoint("asked"), shell("ls"), checkpoint("listed"), reply("done"));
  const json = JSON.stringify(step);
  assert.deepEqual(JSON.parse(json).steps[2], { type: "checkpoint", name: "listed" });
  assert.deepEqual(parseScenario(json), step);
  assert.deepEqual(conversation(step, step).turns, [step, step]);
});

const wrongTurns: [string, unknown[], RegExp][] = [
  [
    "a repeated checkpoint",
    [turn(reply("a")), { steps: [checkpoint("x"), shell("ls"), checkpoint("x"), reply("b")] }],
    /^Checkpoint before turn 2, step 2: the turn already has a checkpoint "x"\.$/,
  ],
  [
    "a checkpoint at the end",
    [{ steps: [shell("ls"), checkpoint("x")] }],
    /^Checkpoint before turn 1, step 2: the last step must be a reply\.$/,
  ],
  [
    "a mistake after a checkpoint",
    [{ steps: [checkpoint("x"), shell(""), reply("a")] }],
    /^Turn 1, step 1 \(shell\): the command is empty\.$/,
  ],
  ["no turns", [], /^A conversation needs at least one turn\.$/],
  [
    "another conversation",
    [turn(reply("a")), conversation(turn(reply("b")))],
    /^Turn 2 is a conversation\. A conversation contains only turns\.$/,
  ],
  ["a list of steps", [[reply("a")]], /^Turn 1 must be a scenario with "steps", not a list\.$/],
  ["a step", [reply("a")], /^Turn 1 must be a scenario with "steps", not an object without them\.$/],
  ["a turn without steps", [{ steps: [] }], /^Turn 1: A scenario needs at least one step\.$/],
  [
    "a turn without a reply",
    [turn(reply("a")), { steps: [shell("ls")] }],
    /^Turn 2, step 1 \(shell\): the last step must be a reply\.$/,
  ],
  [
    "a turn with a hole",
    [turn(reply("a")), { steps: new Array(1) }],
    /^Turn 2, step 1 must be an object with a "type", not missing\.$/,
  ],
  [
    "a call ID of an earlier turn",
    [turn(shell("a", { id: "x" }), reply("a")), turn(shell("b", { id: "x" }), reply("b"))],
    /^Turn 2, step 1 \(shell\): call ID "x" is already used\. Leave it out to get a generated one\.$/,
  ],
];
for (const [name, turns, message] of wrongTurns) {
  test(`a conversation with ${name} is rejected`, () => {
    assert.throws(
      () => conversation(...(turns as Scenario[])),
      (error) => error instanceof SetupError && message.test(error.message),
    );
  });
}

const wrongModels: [string, unknown, RegExp][] = [
  ["nothing", undefined, /"model" must be a scenario or a conversation, not missing\./],
  ["a list of steps", [reply("a")], /"model" must be a scenario or a conversation, not a list\./],
  ["steps and turns", { steps: [reply("a")], turns: [] }, /either "steps" or "turns", not both/],
  ["turns that are no list", { turns: {} }, /The turns of a conversation must be a list, not an object/],
];
for (const [name, model, message] of wrongModels) {
  test(`a model with ${name} is rejected`, () => {
    assert.throws(() => copyModel(model as Conversation), message);
  });
}
