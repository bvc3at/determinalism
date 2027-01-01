// Drives the model server with synthetic requests, so every protocol violation is reproducible.
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { runInNewContext } from "node:vm";
import { claudeProfile } from "../src/agents/claude.ts";
import { codexProfile } from "../src/agents/codex.ts";
import type { AgentProfile, BackgroundRule } from "../src/agents/profile.ts";
import type { CheckpointWait } from "../src/conversation.ts";
import { type ModelEvent, type ModelOptions, startModel } from "../src/model.ts";
import {
  checkpoint,
  conversation,
  type Model,
  read,
  reply,
  scenario,
  shell,
  type ToolExpectation,
  type ToolStep,
  tool,
  turn,
  write,
} from "../src/scenario.ts";

const API_KEY = "dummy";
const PROMPT = "Check status";

type Item = Record<string, unknown>;

async function start(
  t: TestContext,
  profile: AgentProfile,
  model: Model,
  background: BackgroundRule[] = [],
  { prompt, ...options }: { prompt: string | undefined } & Partial<ModelOptions> = { prompt: PROMPT },
) {
  const server = await startModel({
    model,
    profile,
    workspace: "/workspace",
    prompt,
    apiKey: API_KEY,
    background,
    ...options,
  });
  t.after(() => server.stop());
  const send = async (body: unknown, path = profile.endpoint, headers: Record<string, string> = {}) => {
    const response = await fetch(server.url + path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${API_KEY}`,
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    return { status: response.status, text: await response.text() };
  };
  const codes = () => server.verify().issues.map((issue) => issue.code);
  return { ...server, send, codes };
}

const user = (text: string): Item => ({ role: "user", content: [{ type: "input_text", text }] });
const call = (id: string): Item => ({
  type: "function_call",
  call_id: id,
  name: "exec_command",
  arguments: "{}",
});
const output = (id: string, text: string, exitCode = 0): Item => ({
  type: "function_call_output",
  call_id: id,
  output: `Process exited with code ${exitCode}\nOutput:\n${text}`,
});
const codexRequest = (...input: Item[]) => ({
  model: "test",
  stream: true,
  input,
  tools: [{ type: "function", name: "exec_command", parameters: {} }],
});
const claudeRequest = (...messages: Item[]) => ({
  model: "test",
  max_tokens: 100,
  // Streamed tool input is split into chunks, which hides the paths from the assertions.
  stream: false,
  messages,
  tools: ["Write", "Read", "Bash"].map((name) => ({ name, input_schema: { type: "object" } })),
});

const claudeUser = (...content: Item[]): Item => ({ role: "user", content });
const claudeCall = (id: string): Item => ({
  role: "assistant",
  content: [{ type: "tool_use", id, name: "Bash", input: {} }],
});
const claudeOutput = (id: string, text: string): Item => ({
  type: "tool_result",
  tool_use_id: id,
  content: text,
});

const SHELL = scenario([shell("printf OK", { id: "call_a", expect: "OK" }), reply("DONE")]);

test("a complete exchange has no issues", async (t) => {
  const model = await start(t, codexProfile, SHELL);
  assert.match((await model.send(codexRequest(user(PROMPT)))).text, /"call_id":"call_a"/);
  const last = await model.send(codexRequest(user(PROMPT), call("call_a"), output("call_a", "OK")));
  assert.match(last.text, /DONE/);
  assert.deepEqual(model.verify().issues, []);
});

test("no step is served before the prompt is known, and only this prompt counts", async (t) => {
  const model = await start(t, codexProfile, SHELL, [], { prompt: undefined });
  const early = await model.send(codexRequest(user(PROMPT)));
  assert.equal(early.status, codexProfile.rejectStatus);
  const reason = () => model.verify().issues[0]?.message;
  const before = reason();
  assert.match(before ?? "", /no prompt was sent yet/);

  model.expectPrompt(PROMPT);
  assert.equal(reason(), before);
  const other = await model.send(codexRequest(user("Something else")));
  assert.equal(other.status, codexProfile.rejectStatus);
  assert.match((await model.send(codexRequest(user(PROMPT)))).text, /"call_id":"call_a"/);
  const outcomes = model.verify().journal.map(({ outcome }) => outcome);
  assert.deepEqual(outcomes, [
    { kind: "rejected" },
    { kind: "rejected" },
    { kind: "step", step: 1, action: "shell" },
  ]);
});

// The two requests of a complete exchange with the SHELL scenario.
const exchanges: [AgentProfile, unknown, unknown][] = [
  [
    codexProfile,
    codexRequest(user(PROMPT)),
    codexRequest(user(PROMPT), call("call_a"), output("call_a", "OK")),
  ],
  [
    claudeProfile,
    claudeRequest(claudeUser({ type: "text", text: PROMPT })),
    claudeRequest(
      claudeUser({ type: "text", text: PROMPT }),
      claudeCall("call_a"),
      claudeUser(claudeOutput("call_a", "OK")),
    ),
  ],
];
for (const [profile, first, last] of exchanges) {
  test(`${profile.name}: a result that arrives before its call does not release the reply`, async (t) => {
    const model = await start(t, profile, SHELL);
    const early = await model.send(last);
    assert.equal(early.status, profile.rejectStatus);
    assert.doesNotMatch(early.text, /DONE/);
    assert.match((await model.send(first)).text, /call_a/);
    assert.match((await model.send(last)).text, /DONE/);
    assert.deepEqual(model.codes(), ["unexpected-request"]);
  });

  test(`${profile.name}: AIMock test IDs do not make a step available again`, async (t) => {
    const model = await start(t, profile, SHELL);
    const { status } = await model.send(first);
    const header = await model.send(first, profile.endpoint, { "x-test-id": "other" });
    const query = await model.send(first, `${profile.endpoint}?testId=other`);
    assert.deepEqual(
      [status, header.status, query.status],
      [200, profile.rejectStatus, profile.rejectStatus],
    );
    assert.deepEqual(model.codes(), ["duplicate-step", "duplicate-step", "missing-step"]);
  });
}

const invalidIds: [string, string, unknown][] = [
  ["a missing call ID", "undefined", undefined],
  ["a numeric call ID", "123", 123],
];
for (const [name, id, sentId] of invalidIds) {
  const steps = scenario([shell("printf OK", { id, expect: "OK" }), reply("DONE")]);

  test(`codex: ${name} does not match the scripted ID "${id}"`, async (t) => {
    const model = await start(t, codexProfile, steps);
    await model.send(codexRequest(user(PROMPT)));
    const result = { ...output(id, "OK"), call_id: sentId };
    const response = await model.send(codexRequest(user(PROMPT), call(id), result));
    assert.equal(response.status, 400);
    assert.doesNotMatch(response.text, /DONE/);
    assert.deepEqual(model.codes(), ["wrong-call-id", "missing-step"]);
  });

  test(`claude: ${name} does not match the scripted ID "${id}"`, async (t) => {
    const model = await start(t, claudeProfile, steps);
    const prompt = claudeUser({ type: "text", text: PROMPT });
    await model.send(claudeRequest(prompt));
    const result = claudeUser({ ...claudeOutput(id, "OK"), tool_use_id: sentId });
    const response = await model.send(claudeRequest(prompt, claudeCall(id), result));
    assert.equal(response.status, 413);
    assert.doesNotMatch(response.text, /DONE/);
    assert.deepEqual(model.codes(), ["wrong-call-id", "missing-step"]);
  });
}

test("the result of a later call does not complete the current call", async (t) => {
  const steps = scenario([
    shell("printf A", { id: "call_a" }),
    shell("printf B", { id: "call_b" }),
    reply("DONE"),
  ]);
  const model = await start(t, codexProfile, steps);
  const first = [user(PROMPT), call("call_a")];
  await model.send(codexRequest(user(PROMPT)));
  const skipped = await model.send(codexRequest(...first, call("call_b"), output("call_b", "B")));
  assert.equal(skipped.status, 400);
  assert.doesNotMatch(skipped.text, /DONE/);
  const second = [...first, output("call_a", "A")];
  assert.match((await model.send(codexRequest(...second))).text, /"call_id":"call_b"/);
  const last = codexRequest(...second, call("call_b"), output("call_b", "B"));
  assert.match((await model.send(last)).text, /DONE/);
  assert.deepEqual(model.codes(), ["wrong-call-id"]);
});

test("skipped steps are reported", async (t) => {
  const model = await start(t, codexProfile, SHELL);
  assert.deepEqual(model.codes(), ["missing-step", "missing-step"]);
  await model.send(codexRequest(user(PROMPT)));
  assert.deepEqual(model.codes(), ["missing-step"]);
  assert.equal(model.verify().issues[0]?.step, 2);
});

test("each step is served once, even for simultaneous requests", async (t) => {
  const model = await start(t, codexProfile, SHELL);
  const responses = await Promise.all([1, 2, 3].map(() => model.send(codexRequest(user(PROMPT)))));
  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 400, 400]);
  assert.deepEqual(model.codes(), ["duplicate-step", "duplicate-step", "missing-step"]);
});

test("a repeated final request is reported as a duplicate", async (t) => {
  const model = await start(t, codexProfile, SHELL);
  await model.send(codexRequest(user(PROMPT)));
  const last = codexRequest(user(PROMPT), call("call_a"), output("call_a", "OK"));
  await model.send(last);
  assert.equal((await model.send(last)).status, 400);
  assert.deepEqual(model.codes(), ["duplicate-step"]);
});

const wrongResults: [string, Item[], string][] = [
  ["another call ID", [call("call_b"), output("call_b", "OK")], "wrong-call-id"],
  ["the wrong output", [call("call_a"), output("call_a", "NO")], "unexpected-result"],
  ["a failed command", [call("call_a"), output("call_a", "OK", 1)], "unexpected-result"],
  ["no result", [call("call_a"), user("Still there?")], "missing-result"],
  [
    "an extra result",
    [call("call_a"), call("call_b"), output("call_a", "OK"), output("call_b", "OK")],
    "unexpected-request",
  ],
  [
    // The right result is present, but it belongs to an earlier model output.
    "a stale result from the history",
    [call("call_a"), output("call_a", "OK"), { role: "assistant", content: "Old" }, user("Next")],
    "missing-result",
  ],
];
for (const [name, items, code] of wrongResults) {
  test(`${name} does not release the reply`, async (t) => {
    const model = await start(t, codexProfile, SHELL);
    await model.send(codexRequest(user(PROMPT)));
    const response = await model.send(codexRequest(user(PROMPT), ...items));
    assert.equal(response.status, 400);
    assert.doesNotMatch(response.text, /DONE/);
    assert.deepEqual(model.codes(), [code, "missing-step"]);
  });
}

const RUNNING = "Process running with session ID 7\nOutput:\nOK";
const unfinished: [string, string, RegExp, (options: ToolExpectation) => ToolStep][] = [
  ["a running shell() command", RUNNING, /is still running/, (options) => shell("printf OK", options)],
  [
    "a running tool() command",
    RUNNING,
    /is still running/,
    (options) => tool("exec_command", {}, options),
  ],
  ["a refused shell() command", "OK", /has no exit status/, (options) => shell("printf OK", options)],
];
for (const [name, text, message, step] of unfinished) {
  for (const expectError of [false, true]) {
    test(`${name} does not release the reply, expectError: ${expectError}`, async (t) => {
      const steps = [step({ id: "call_a", expect: "OK", expectError }), reply("DONE")];
      const model = await start(t, codexProfile, scenario(steps));
      await model.send(codexRequest(user(PROMPT)));
      const item = { type: "function_call_output", call_id: "call_a", output: text };
      const response = await model.send(codexRequest(user(PROMPT), call("call_a"), item));
      assert.equal(response.status, 400);
      assert.doesNotMatch(response.text, /DONE/);
      assert.deepEqual(model.codes(), ["unexpected-result", "missing-step"]);
      assert.match(model.verify().issues[0]!.message, message);
    });
  }
}

test("a resumed conversation can reuse a call ID from its history", async (t) => {
  const model = await start(t, codexProfile, SHELL);
  const history = [
    user("Earlier prompt"),
    call("call_a"),
    output("call_a", "OK"),
    { role: "assistant", content: [{ type: "output_text", text: "Earlier reply" }] },
    user(PROMPT),
  ];
  assert.match((await model.send(codexRequest(...history))).text, /"call_id":"call_a"/);
  const next = codexRequest(...history, call("call_a"), output("call_a", "OK"));
  assert.match((await model.send(next)).text, /DONE/);
  assert.deepEqual(model.verify().issues, []);
});

const strangers: [string, unknown, RegExp][] = [
  ["without tools", { ...codexRequest(user(PROMPT)), tools: [] }, /offers no tools/],
  ["with another prompt", codexRequest(user("Something else")), /does not contain the prompt/],
  [
    "without the scripted tool",
    { ...codexRequest(user(PROMPT)), tools: [{ type: "function", name: "other" }] },
    /does not offer the tool "exec_command"/,
  ],
  ["with malformed JSON", "{", /is not a model request/],
];
for (const [name, body, message] of strangers) {
  test(`a request ${name} is reported and does not consume a step`, async (t) => {
    const model = await start(t, codexProfile, SHELL);
    assert.equal((await model.send(body)).status, 400);
    const [issue] = model.verify().issues;
    assert.equal(issue?.code, "unexpected-request");
    assert.match(issue!.message, message);
    assert.equal((await model.send(codexRequest(user(PROMPT)))).status, 200);
  });
}

test("a request to an unknown path is reported", async (t) => {
  const model = await start(t, codexProfile, scenario([reply("DONE")]));
  await model.send(codexRequest(user(PROMPT)));
  // AIMock answers this path but does not journal it.
  assert.equal((await fetch(`${model.url}/v1/models`)).status, 404);
  const { issues, journal } = model.verify();
  assert.deepEqual(
    issues.map(({ code, request }) => [code, request]),
    [["unexpected-request", 2]],
  );
  assert.equal(journal[1]?.path, "/v1/models");
});

test("the journal keeps the order of requests to unknown and known paths", async (t) => {
  const model = await start(t, codexProfile, scenario([reply("DONE")]));
  await model.send({}, "/first");
  await model.send({}, "/second");
  await model.send(codexRequest(user(PROMPT)));
  const { issues, journal } = model.verify();
  assert.deepEqual(
    journal.map(({ path, status, outcome }) => [path, status, outcome.kind]),
    [
      ["/first", 404, "rejected"],
      ["/second", 404, "rejected"],
      ["/v1/responses", 200, "step"],
    ],
  );
  assert.deepEqual(
    issues.map(({ code, request }) => [code, request]),
    [
      ["unexpected-request", 1],
      ["unexpected-request", 2],
    ],
  );
});

const foreignCredentials: [AgentProfile, unknown, Record<string, string>][] = [
  [codexProfile, codexRequest(user(PROMPT)), { authorization: "Bearer real-secret" }],
  // The helper also sends the dummy key as a bearer token, which must not hide this header.
  [
    claudeProfile,
    claudeRequest(claudeUser({ type: "text", text: PROMPT })),
    { "x-api-key": "real-secret" },
  ],
];
for (const [profile, request, headers] of foreignCredentials) {
  test(`a foreign credential in ${Object.keys(headers)[0]} is reported without its value`, async (t) => {
    const model = await start(t, profile, scenario([reply("DONE")]));
    await model.send(request, profile.endpoint, headers);
    assert.deepEqual(model.codes(), ["credentials"]);
    assert.doesNotMatch(JSON.stringify(model.verify()), /real-secret/);
  });
}

// The shapes that the TUIs of Codex 0.180.0 and Claude Code 2.1.358 send.
const CODEX_TITLE = "Generate a concise, single-line task title of at most 36 characters.";
const CLAUDE_TITLE = "Write the title in the predominant language of the session.";
const CODEX_TITLE_MESSAGE = `${CODEX_TITLE}\n\nUser prompt:\n${PROMPT}`;
const CLAUDE_TITLE_MESSAGE = `<session>\n${PROMPT}\n</session>\n\n${CLAUDE_TITLE}`;
const environment = user("<environment_context>\n  <shell>zsh</shell>\n</environment_context>");
const codexTitle = {
  ...codexRequest(environment, user(CODEX_TITLE_MESSAGE)),
  tools: [],
};
const claudeText = (text: string) => claudeUser({ type: "text", text });
const claudeTitle = {
  ...claudeRequest(claudeText(CLAUDE_TITLE_MESSAGE)),
  system: [{ type: "text", text: "You are naming a coding session." }],
  tools: [],
};
const claudeTitleAfterTools = {
  ...claudeTitle,
  messages: [
    claudeText(`<tools-used-before-summary>x</tools-used-before-summary>\n${CLAUDE_TITLE_MESSAGE}`),
  ],
};
const titles: [string, AgentProfile, unknown][] = [
  ["codex title requests", codexProfile, codexTitle],
  ["claude title requests", claudeProfile, claudeTitle],
  ["claude title requests after other blocks", claudeProfile, claudeTitleAfterTools],
];
for (const [name, profile, request] of titles) {
  test(`known ${name} are optional and repeatable`, async (t) => {
    const model = await start(t, profile, scenario([reply("DONE")]));
    for (let i = 0; i < 2; i += 1) {
      const title = await model.send(request);
      assert.equal(title.status, 200);
      assert.match(title.text, /Scripted session/);
      assert.doesNotMatch(title.text, /DONE/);
    }
    assert.deepEqual(model.codes(), ["missing-step"]);
    assert.deepEqual(model.verify().journal[0]?.outcome, { kind: "background", rule: "title" });
  });
}

const assistant = (text: string): Item => ({ role: "assistant", content: [{ type: "text", text }] });
const quotedTitles: [string, AgentProfile, Item][] = [
  [
    "the history",
    codexProfile,
    codexRequest(user(CODEX_TITLE_MESSAGE), assistant("Title"), user("Who are you?")),
  ],
  ["an earlier message", codexProfile, codexRequest(user(CODEX_TITLE_MESSAGE), user("Who are you?"))],
  ["the middle of a message", codexProfile, codexRequest(user(`Explain this: ${CODEX_TITLE_MESSAGE}`))],
  [
    "a prompt that starts with it",
    codexProfile,
    codexRequest(user(`${CODEX_TITLE} How many words are in the previous sentence?`)),
  ],
  [
    "a tool result",
    codexProfile,
    codexRequest(user(PROMPT), call("call_a"), output("call_a", CODEX_TITLE_MESSAGE)),
  ],
  [
    "a message next to a tool result",
    codexProfile,
    codexRequest(user(PROMPT), call("call_a"), output("call_a", "OK"), user(CODEX_TITLE_MESSAGE)),
  ],
  ["the instructions", codexProfile, { ...codexRequest(user("Hi")), instructions: CODEX_TITLE_MESSAGE }],
  [
    "the history",
    claudeProfile,
    claudeRequest(claudeText(CLAUDE_TITLE_MESSAGE), assistant("Title"), claudeText("Hi")),
  ],
  ["a prompt", claudeProfile, claudeRequest(claudeText(CLAUDE_TITLE))],
  [
    "a prompt after a closing tag",
    claudeProfile,
    claudeRequest(claudeText(`Explain this fragment: </session>\n${CLAUDE_TITLE}`)),
  ],
  [
    "a prompt that quotes a title request",
    claudeProfile,
    claudeRequest(claudeText(`Explain this:\n${CLAUDE_TITLE_MESSAGE}`)),
  ],
  [
    "a quoted session",
    claudeProfile,
    claudeRequest(claudeText(`<session>\n${CLAUDE_TITLE}\n</session>\n\nSummarize the session.`)),
  ],
  [
    "a tool result",
    claudeProfile,
    claudeRequest(claudeUser(claudeOutput("call_a", CLAUDE_TITLE_MESSAGE))),
  ],
  [
    "the instructions",
    claudeProfile,
    { ...claudeRequest(claudeText("Hi")), system: CLAUDE_TITLE_MESSAGE },
  ],
];
for (const [place, profile, request] of quotedTitles) {
  test(`${profile.name}: the title instruction in ${place} does not excuse a request`, async (t) => {
    const model = await start(t, profile, scenario([reply("DONE")]));
    assert.equal((await model.send({ ...request, tools: [] })).status, profile.rejectStatus);
    assert.deepEqual(model.codes(), ["unexpected-request", "missing-step"]);
  });
}

test("a title request with tools is not a background request", async (t) => {
  const model = await start(t, codexProfile, scenario([reply("DONE")]));
  const request = codexRequest(environment, user(`${CODEX_TITLE}\n\nUser prompt:\nOther`));
  assert.equal((await model.send(request)).status, 400);
  assert.deepEqual(model.codes(), ["unexpected-request", "missing-step"]);
});

test("callers can allow more background requests by any text in them", async (t) => {
  const rule = { name: "summary", textIncludes: "Summarize", reply: "Short" };
  const model = await start(t, codexProfile, scenario([reply("DONE")]), [rule]);
  const requests = [
    codexRequest(user("Summarize this")),
    codexRequest(user("Summarize this"), assistant("Short"), user("Shorter")),
    { ...codexRequest(user("Hi")), instructions: "Summarize every message" },
  ];
  for (const request of requests) {
    assert.match((await model.send({ ...request, tools: [] })).text, /Short/);
  }
  await model.send(codexRequest(user(PROMPT)));
  assert.deepEqual(model.verify().issues, []);
});

test("a background rule that the caller adds after the start has no effect", async (t) => {
  const rules: BackgroundRule[] = [];
  const model = await start(t, codexProfile, scenario([reply("DONE")]), rules);
  rules.push({ name: "summary", textIncludes: "Summarize", reply: "Short" });
  const request = { ...codexRequest(user("Summarize this")), tools: [] };
  assert.equal((await model.send(request)).status, codexProfile.rejectStatus);
  assert.deepEqual(model.codes(), ["unexpected-request", "missing-step"]);
});

/** The tool calls in a Claude response that is not streamed. */
const claudeCalls = (response: string): Item[] =>
  JSON.parse(response).content.filter((block: Item) => block.type === "tool_use");

const NATIVE_INPUT = { plan: [{ step: "Look", done: false }], note: 'a "quoted" word' };
const NATIVE = scenario([tool("custom_tool", NATIVE_INPUT, { id: "call_n" }), reply("DONE")]);

test("codex: a native tool call is passed on unchanged", async (t) => {
  const model = await start(t, codexProfile, NATIVE);
  const { text } = await model.send({
    ...codexRequest(user(PROMPT)),
    stream: false,
    tools: [{ type: "function", name: "custom_tool", parameters: {} }],
  });
  const calls = JSON.parse(text).output.filter((item: Item) => item.type === "function_call");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "custom_tool");
  assert.equal(calls[0].call_id, "call_n");
  assert.deepEqual(JSON.parse(calls[0].arguments), NATIVE_INPUT);
});

test("claude: a native tool call is passed on unchanged", async (t) => {
  const model = await start(t, claudeProfile, NATIVE);
  const { text } = await model.send({
    ...claudeRequest(claudeUser({ type: "text", text: PROMPT })),
    tools: [{ name: "custom_tool", input_schema: { type: "object" } }],
  });
  assert.deepEqual(claudeCalls(text), [
    { type: "tool_use", name: "custom_tool", id: "call_n", input: NATIVE_INPUT },
  ]);
});

test("Claude file steps use absolute paths and check the error flag", async (t) => {
  const steps = scenario([
    write("notes/moon.md", "moon", { id: "w" }),
    read("missing.md", { id: "r", expectError: true }),
    reply("DONE"),
  ]);
  const model = await start(t, claudeProfile, steps);
  const prompt = { role: "user", content: PROMPT };
  const use = (id: string) => ({
    role: "assistant",
    content: [{ type: "tool_use", id, name: "X", input: {} }],
  });
  const result = (id: string, isError: boolean) => ({
    role: "user",
    content: [
      {
        type: "tool_result",
        tool_use_id: id,
        content: [{ type: "text", text: "out" }],
        is_error: isError,
      },
      { type: "text", text: "<system-reminder>extra</system-reminder>" },
    ],
  });
  assert.match((await model.send(claudeRequest(prompt))).text, /\/workspace\/notes\/moon\.md/);
  assert.equal((await model.send(claudeRequest(prompt, use("w"), result("w", true)))).status, 413);
  const second = await model.send(claudeRequest(prompt, use("w"), result("w", false)));
  assert.deepEqual(claudeCalls(second.text), [
    { type: "tool_use", name: "Read", id: "r", input: { file_path: "/workspace/missing.md" } },
  ]);
  const history = [prompt, use("w"), result("w", false), use("r")];
  assert.equal((await model.send(claudeRequest(...history, result("r", false)))).status, 413);
  assert.match((await model.send(claudeRequest(...history, result("r", true)))).text, /DONE/);
  assert.deepEqual(model.codes(), ["unexpected-result", "unexpected-result"]);
});

test("an action without a native tool is rejected before the start", async () => {
  await assert.rejects(
    startModel({
      model: scenario([write("a.txt", "a"), reply("DONE")]),
      profile: codexProfile,
      workspace: "/workspace",
      prompt: PROMPT,
      apiKey: API_KEY,
    }),
    /Step 1 \(write\): codex has no native tool for "write"/,
  );
});

test("a tool input without a JSON form is rejected before the start", async () => {
  const wrong = turn(tool("exec_command", { value: 1n }), reply("DONE"));
  const cases: [Model, RegExp][] = [
    [wrong, /^SetupError: Step 1 \(tool\): "input" has no JSON form: .*BigInt/],
    [conversation(turn(reply("OK")), wrong), /^SetupError: Turn 2, step 1 \(tool\): "input" has no/],
  ];
  for (const [model, message] of cases) {
    const started = startModel({
      model,
      profile: codexProfile,
      workspace: "/workspace",
      prompt: PROMPT,
      apiKey: API_KEY,
    });
    await assert.rejects(
      started.then((server) => server.stop()),
      message,
    );
  }
});

/** Builds the requests of a conversation in the protocol of one agent. */
interface Dialect {
  profile: AgentProfile;
  request(...items: Item[]): Item;
  /** The part of a request that names the conversation. */
  identity(conversationId: string): Item;
  user(text: string): Item;
  /** A call and its result. */
  exchange(id: string, output: string): Item[];
  reply(text: string): Item;
  title(text: string): Item;
}
const dialects: Dialect[] = [
  {
    profile: codexProfile,
    request: codexRequest,
    identity: (thread_id) => ({ client_metadata: { thread_id } }),
    user,
    exchange: (id, text) => [call(id), output(id, text)],
    reply: (text) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] }),
    title: (text) => ({ ...codexRequest(user(`${CODEX_TITLE}\n\nUser prompt:\n${text}`)), tools: [] }),
  },
  {
    profile: claudeProfile,
    request: claudeRequest,
    identity: (session_id) => ({ metadata: { user_id: JSON.stringify({ session_id }) } }),
    user: claudeText,
    exchange: (id, text) => [claudeCall(id), claudeUser(claudeOutput(id, text))],
    reply: assistant,
    title: (text) => ({
      ...claudeRequest(claudeText(`<session>\n${text}\n</session>\n\n${CLAUDE_TITLE}`)),
      tools: [],
    }),
  },
];

/** The same items, but with another tool or another command in every call. */
function changeCall(items: Item[], { name, command }: { name?: unknown; command?: string }): Item[] {
  return items.map((item) => {
    if (item.type === "function_call")
      return {
        ...item,
        ...(name !== undefined && { name }),
        ...(command && { arguments: JSON.stringify({ command }) }),
      };
    if (item.role !== "assistant" || !Array.isArray(item.content)) return item;
    const content = item.content.map((block: Item) =>
      block.type === "tool_use"
        ? { ...block, ...(name !== undefined && { name }), ...(command && { input: { command } }) }
        : block,
    );
    return { ...item, content };
  });
}

const AGAIN = turn(shell("printf OK", { expect: "OK" }), reply("DONE"));

for (const { profile, request, identity, user, exchange, reply: said, title } of dialects) {
  const { name, callIdPrefix: id, rejectStatus } = profile;
  /** The history after a turn whose text is always the same. */
  const past = (callId: string) => [user(PROMPT), ...exchange(callId, "OK"), said("DONE")];
  const first = past(`${id}1`);

  test(`${name}: equal turns are served one after the other`, async (t) => {
    const model = await start(t, profile, conversation(AGAIN, AGAIN, AGAIN));
    const history: Item[] = [];
    for (const [index, callId] of [`${id}1`, `${id}2_1`, `${id}3_1`].entries()) {
      if (index > 0) model.expectPrompt(PROMPT);
      const opening = await model.send(request(...history, user(PROMPT)));
      assert.match(opening.text, new RegExp(`"${callId}"`));
      const closing = await model.send(request(...history, user(PROMPT), ...exchange(callId, "OK")));
      assert.match(closing.text, /DONE/);
      history.push(...past(callId));
    }
    const { journal, issues } = model.verify();
    assert.deepEqual(issues, []);
    assert.deepEqual(
      journal.map(({ outcome }) => outcome),
      [1, 2, 3].flatMap((turn) => [
        { kind: "step", turn, step: 1, action: "shell" },
        { kind: "step", turn, step: 2, action: "reply" },
      ]),
    );
  });

  /** Requests of the first turn, or none of its history. All of them have the prompt of the second turn. */
  const stale: [string, Item[], string, RegExp][] = [
    [
      "the first request of the turn before",
      [user(PROMPT)],
      "duplicate-step",
      /turn 1, step 1 was already served\. A request for turn 2 has the turns before it in its history\.$/,
    ],
    [
      "the last request of the turn before",
      [user(PROMPT), ...exchange(`${id}1`, "OK")],
      "duplicate-step",
      /turn 1, step 2 was already served/,
    ],
    [
      "a history without the last reply",
      [user(PROMPT), ...exchange(`${id}1`, "OK"), user(PROMPT)],
      "duplicate-step",
      /turn 1, step 2 was already served/,
    ],
    [
      "the history of another conversation",
      [...past("call_other"), user(PROMPT)],
      "unexpected-request",
      /does not continue the conversation\. Earlier model outputs: call_other, "DONE"\. Expected: \w+_1, "DONE"/,
    ],
    [
      "a history with one more turn",
      [user(PROMPT), said("DONE"), ...first, user(PROMPT)],
      "unexpected-request",
      /does not continue the conversation\. Earlier model outputs: "DONE", \w+_1, "DONE"/,
    ],
    [
      "a history with another reply",
      [user(PROMPT), ...exchange(`${id}1`, "OK"), said("OTHER"), user(PROMPT)],
      "unexpected-request",
      /does not continue the conversation\. Earlier model outputs: \w+_1, "OTHER"\. Expected: \w+_1, "DONE"/,
    ],
    [
      "a history in another order",
      [user(PROMPT), said("DONE"), exchange(`${id}1`, "OK")[0]!, user(PROMPT)],
      "unexpected-request",
      /does not continue the conversation\. Earlier model outputs: "DONE", \w+_1\. Expected: \w+_1, "DONE"/,
    ],
    [
      "an old result after the last reply",
      [...first, ...exchange(`${id}1`, "OK").slice(-1), user(PROMPT)],
      "duplicate-step",
      /turn 1, step 2 was already served/,
    ],
    [
      "another prompt",
      [...first, user("Something else")],
      "unexpected-request",
      /does not contain the prompt \(waiting for turn 2, step 1\)/,
    ],
  ];
  for (const [what, items, code, message] of stale) {
    test(`${name}: ${what} does not start the next turn`, async (t) => {
      const model = await start(t, profile, conversation(AGAIN, AGAIN));
      await model.send(request(user(PROMPT)));
      await model.send(request(user(PROMPT), ...exchange(`${id}1`, "OK")));
      model.expectPrompt(PROMPT);
      const refused = await model.send(request(...items));
      assert.equal(refused.status, rejectStatus);
      assert.doesNotMatch(refused.text, /DONE|_2_1/);
      assert.deepEqual(model.codes(), [code, "missing-step", "missing-step"]);
      assert.match(model.verify().issues[0]!.message, message);
      // The turn is still available, and what follows does not change the reason.
      const { issues } = model.verify();
      assert.match((await model.send(request(...first, user(PROMPT)))).text, /_2_1/);
      assert.deepEqual(model.verify().issues[0], issues[0]);
    });
  }

  test(`${name}: only the current result with the whole history continues a later turn`, async (t) => {
    const model = await start(t, profile, conversation(AGAIN, AGAIN));
    await model.send(request(user(PROMPT)));
    await model.send(request(user(PROMPT), ...exchange(`${id}1`, "OK")));
    model.expectPrompt(PROMPT);
    await model.send(request(...first, user(PROMPT)));
    const current = exchange(`${id}2_1`, "OK");
    const old = await model.send(request(...first, user(PROMPT), ...exchange(`${id}1`, "OK")));
    const forgotten = await model.send(request(user(PROMPT), ...current));
    for (const refused of [old, forgotten]) {
      assert.equal(refused.status, rejectStatus);
      assert.doesNotMatch(refused.text, /DONE/);
    }
    assert.deepEqual(model.codes(), ["duplicate-step", "unexpected-request", "missing-step"]);
    assert.match(model.verify().issues[1]!.message, /does not continue.*waiting for turn 2, step 2/);
    assert.match((await model.send(request(...first, user(PROMPT), ...current))).text, /DONE/);
  });

  test(`${name}: a prompt that nobody announced does not start a turn`, async (t) => {
    const model = await start(t, profile, conversation(AGAIN, AGAIN));
    await model.send(request(user(PROMPT)));
    await model.send(request(user(PROMPT), ...exchange(`${id}1`, "OK")));
    assert.equal((await model.send(request(...first, user(PROMPT)))).status, rejectStatus);
    const [issue] = model.verify().issues;
    assert.deepEqual([issue?.code, issue?.turn, issue?.step], ["unexpected-request", 2, 1]);
    assert.match(issue!.message, /no prompt was sent for turn 2/);
    // The journal keeps the reason too, whatever follows.
    assert.deepEqual(model.verify().journal[2]?.issue, issue);
    model.expectPrompt(PROMPT);
    await model.send(request(...first, user(PROMPT)));
    const { issues, journal } = model.verify();
    assert.deepEqual(issues[0], issue);
    assert.deepEqual(
      journal.map((record) => record.issue),
      [undefined, undefined, issue, undefined],
    );
  });

  test(`${name}: requests for a title start no turn and end none`, async (t) => {
    const model = await start(t, profile, conversation(AGAIN, AGAIN));
    const ask = async () => assert.match((await model.send(title(PROMPT))).text, /Scripted session/);
    await ask();
    await model.send(request(user(PROMPT)));
    await ask();
    await model.send(request(user(PROMPT), ...exchange(`${id}1`, "OK")));
    model.expectPrompt(PROMPT);
    await ask();
    assert.match((await model.send(request(...first, user(PROMPT)))).text, /_2_1/);
    await ask();
    const second = request(...first, user(PROMPT), ...exchange(`${id}2_1`, "OK"));
    assert.match((await model.send(second)).text, /DONE/);
    assert.deepEqual(model.verify().issues, []);
  });

  test(`${name}: simultaneous requests start the next turn once`, async (t) => {
    const model = await start(t, profile, conversation(AGAIN, AGAIN));
    await model.send(request(user(PROMPT)));
    await model.send(request(user(PROMPT), ...exchange(`${id}1`, "OK")));
    model.expectPrompt(PROMPT);
    const next = request(...first, user(PROMPT));
    const responses = await Promise.all([1, 2, 3].map(() => model.send(next)));
    assert.deepEqual(responses.map(({ status }) => status).sort(), [200, rejectStatus, rejectStatus]);
    assert.deepEqual(model.codes(), ["duplicate-step", "duplicate-step", "missing-step"]);
    assert.match(model.verify().issues[0]!.message, /turn 2, step 1 was already served\.$/);
  });

  /** A request of one of several conversations. */
  const from = (conversationId: string, ...items: Item[]) => ({
    ...request(...items),
    ...identity(conversationId),
  });

  test(`${name}: a turn belongs to the conversation of the turn before`, async (t) => {
    const model = await start(t, profile, conversation(AGAIN, AGAIN));
    await model.send(from("a", user(PROMPT)));
    await model.send(from("a", user(PROMPT), ...exchange(`${id}1`, "OK")));
    model.expectPrompt(PROMPT);
    const next = [...first, user(PROMPT)];
    // The same history, but a copy of the conversation, and then a client that hides where it comes from.
    assert.equal((await model.send(from("b", ...next))).status, rejectStatus);
    assert.equal((await model.send(request(...next))).status, rejectStatus);
    assert.match((await model.send(from("a", ...next))).text, /_2_1/);
    const last = [...next, ...exchange(`${id}2_1`, "OK")];
    assert.equal((await model.send(from("b", ...last))).status, rejectStatus);
    assert.match((await model.send(from("a", ...last))).text, /DONE/);
    const { issues, journal } = model.verify();
    assert.deepEqual(
      issues.map(({ code, turn, step }) => [code, turn, step]),
      [1, 1, 2].map((step) => ["unexpected-request", 2, step]),
    );
    assert.match(issues[0]!.message, /it belongs to the conversation "b" instead of "a"/);
    assert.match(issues[1]!.message, /it belongs to the conversation without an ID instead of "a"/);
    assert.deepEqual(
      journal.map(({ conversationId }) => conversationId),
      ["a", "a", "b", undefined, "a", "b", "a"],
    );
  });

  test(`${name}: every request of the first turn belongs to one conversation`, async (t) => {
    const model = await start(t, profile, conversation(AGAIN, AGAIN));
    await model.send(from("a", user(PROMPT)));
    const last = [user(PROMPT), ...exchange(`${id}1`, "OK")];
    for (const stray of [from("b", ...last), request(...last), from("a", said("Old"), ...last)]) {
      const refused = await model.send(stray);
      assert.equal(refused.status, rejectStatus);
      assert.doesNotMatch(refused.text, /DONE/);
    }
    assert.equal(model.isTurnComplete(), false);
    assert.match((await model.send(from("a", ...last))).text, /DONE/);
    const { issues } = model.verify();
    assert.deepEqual(
      issues.slice(0, 3).map(({ code, turn, step }) => [code, turn, step]),
      [2, 2, 2].map((step) => ["unexpected-request", 1, step]),
    );
    assert.match(issues[0]!.message, /it belongs to the conversation "b" instead of "a"/);
    assert.match(issues[1]!.message, /it belongs to the conversation without an ID instead of "a"/);
    assert.match(
      issues[2]!.message,
      /does not continue the conversation\. Earlier model outputs: "Old", /,
    );
    assert.equal(model.conversationId(), "a");
  });

  test(`${name}: a call in the history keeps its tool and its input`, async (t) => {
    const model = await start(t, profile, conversation(AGAIN, AGAIN));
    await model.send(request(user(PROMPT)));
    await model.send(request(user(PROMPT), ...exchange(`${id}1`, "OK")));
    model.expectPrompt(PROMPT);
    const changes = [{ command: "printf OTHER" }, { name: "Read" }];
    for (const change of changes) {
      const refused = await model.send(request(...changeCall(first, change), user(PROMPT)));
      assert.equal(refused.status, rejectStatus);
    }
    const { issues } = model.verify();
    const what = `does not continue the conversation\\. The call "${id}1" is now `;
    assert.match(
      issues[0]!.message,
      new RegExp(`${what}\\w+ with .*OTHER.*\\. Expected: \\w+ with "{}"`),
    );
    assert.match(issues[1]!.message, new RegExp(`${what}Read with "{}"\\. Expected: \\w+ with "{}"`));
    // The turn is still available.
    assert.match((await model.send(request(...first, user(PROMPT)))).text, /_2_1/);
  });

  test(`${name}: a changed value in the input of a call changes the history`, async (t) => {
    const model = await start(
      t,
      profile,
      conversation(AGAIN, turn(reply("OTHER")), turn(reply("DONE"))),
    );
    const ran = (command: string) => [
      user(PROMPT),
      ...changeCall(exchange(`${id}1`, "OK"), { command }),
    ];
    await model.send(from("a", user(PROMPT)));
    assert.match((await model.send(from("a", ...ran("printf OK")))).text, /DONE/);
    const again = (command: string) => from("a", ...ran(command), said("DONE"), user(PROMPT));
    // In between, another conversation goes on.
    model.expectPrompt(PROMPT, { history: { excludes: ["DONE"] }, inAnyConversation: true });
    assert.match((await model.send(from("b", user(PROMPT)))).text, /OTHER/);
    model.expectPrompt(PROMPT, { history: { includes: ["DONE"] }, inAnyConversation: true });
    assert.equal((await model.send(again("printf NO"))).status, rejectStatus);
    assert.match(
      model.verify().issues[0]!.message,
      /The call "\w+1" is now \w+ with .*printf NO.*\. Expected: \w+ with .*printf OK/,
    );
    assert.match((await model.send(again("printf OK"))).text, /DONE/);
  });

  test(`${name}: the first repetition of a call sets its input, and nothing else`, async (t) => {
    const two = turn(shell("printf OK"), shell("printf OK"), reply("DONE"));
    const model = await start(t, profile, conversation(two));
    await model.send(request(user(PROMPT)));
    const [first, second] = [exchange(`${id}1`, "OK"), exchange(`${id}2`, "OK")];
    const [called, result] = first as [Item, Item];
    const [otherCall] = exchange("call_other", "OK") as [Item, Item];
    const withoutInput = JSON.parse(
      JSON.stringify(called, (key, value) => (/^(arguments|input)$/.test(key) ? undefined : value)),
    );
    const names = ["Read", ["exec_command"], ["Bash"], { toString: 1 }, null];
    const strays = [otherCall, withoutInput, ...names.flatMap((name) => changeCall([called], { name }))];
    for (const stray of strays) {
      const refused = await model.send(request(user(PROMPT), stray, result));
      assert.equal(refused.status, rejectStatus, JSON.stringify(stray));
    }
    // The agent keeps its own form of the input, and then this form counts.
    const own = changeCall(first, { command: "printf 'OK'" });
    assert.match((await model.send(request(user(PROMPT), ...own))).text, new RegExp(`${id}2`));
    assert.equal((await model.send(request(user(PROMPT), ...first, ...second))).status, rejectStatus);
    assert.match((await model.send(request(user(PROMPT), ...own, ...second))).text, /DONE/);
    assert.equal(model.codes().length, strays.length + 1);
  });

  test(`${name}: a turn stays in the conversation that it was started in`, async (t) => {
    const model = await start(t, profile, conversation(turn(reply("ROOT-A")), AGAIN));
    await model.send(from("a", user(PROMPT)));
    model.expectPrompt(PROMPT, { history: { excludes: ["ROOT-A"] }, inAnyConversation: true });
    assert.match((await model.send(from("b", user(PROMPT)))).text, /_2_1/);
    const last = [user(PROMPT), ...exchange(`${id}2_1`, "OK")];
    for (const stray of ["a", "c"]) {
      assert.equal((await model.send(from(stray, ...last))).status, rejectStatus);
    }
    assert.match((await model.send(from("b", ...last))).text, /DONE/);
    assert.deepEqual(model.codes(), ["unexpected-request", "unexpected-request"]);
  });

  const say = (text: string) => turn(reply(text));
  /** Two conversations with the same messages. Only the first replies differ, and no request shows them. */
  const openTwo = async (t: TestContext) => {
    const model = await start(
      t,
      profile,
      conversation(say("ROOT-A"), say("ROOT-B"), say("OK"), say("OK"), say("OK")),
    );
    await model.send(from("a", user(PROMPT)));
    model.expectPrompt(PROMPT, { history: { excludes: ["ROOT-A"] }, inAnyConversation: true });
    assert.match((await model.send(from("b", user(PROMPT)))).text, /ROOT-B/);
    return model;
  };
  const rootA = [user(PROMPT), said("ROOT-A")];
  const rootB = [user(PROMPT), said("ROOT-B")];
  const expectA = { history: { includes: ["ROOT-A"], excludes: ["ROOT-B"] }, inAnyConversation: true };
  const expectB = { history: { includes: ["ROOT-B"], excludes: ["ROOT-A"] }, inAnyConversation: true };
  const go = user("Continue");

  test(`${name}: the expected history tells two conversations apart`, async (t) => {
    const model = await openTwo(t);
    const turns: [string, Item[], typeof expectA][] = [
      ["a", [...rootA, go], expectA],
      ["b", [...rootB, go], expectB],
      ["a", [...rootA, go, said("OK"), go], expectA],
    ];
    for (const [conversationId, items, expected] of turns) {
      model.expectPrompt("Continue", expected);
      assert.match((await model.send(from(conversationId, ...items))).text, /OK/);
    }
    const { issues, journal } = model.verify();
    assert.deepEqual(issues, []);
    assert.deepEqual(
      journal.map(({ conversationId }) => conversationId),
      ["a", "b", "a", "b", "a"],
    );
  });

  const lacksA = /its earlier replies do not include "ROOT-A"\. Earlier model outputs: none/;
  /** Requests with the expected message. None of them comes from the conversation with ROOT-A. */
  const strays: [string, unknown, RegExp][] = [
    [
      "the other conversation",
      from("b", ...rootB, go),
      /its earlier replies do not include "ROOT-A" and include "ROOT-B", which must not be there\. Earlier model outputs: "ROOT-B"/,
    ],
    ["a new conversation", from("c", go), lacksA],
    ["a new conversation that quotes the reply", from("c", user("ROOT-A"), go), lacksA],
    [
      "a new conversation with the reply in its instructions",
      { ...from("c", go), instructions: "ROOT-A", system: "ROOT-A" },
      lacksA,
    ],
    [
      "the right conversation without its history",
      from("a", go),
      /does not continue the conversation\. Earlier model outputs: none\. Expected: "ROOT-A"/,
    ],
    [
      "the right conversation with a reply that the model never gave",
      from("a", ...rootA, go, said("OK"), go),
      /does not continue the conversation\. Earlier model outputs: "ROOT-A", "OK"\. Expected: "ROOT-A"/,
    ],
    [
      "a copy that has both replies",
      from("c", ...rootA, ...rootB, go),
      /its earlier replies include "ROOT-B", which must not be there/,
    ],
  ];
  for (const [what, body, message] of strays) {
    test(`${name}: ${what} does not have the expected history`, async (t) => {
      const model = await openTwo(t);
      model.expectPrompt("Continue", expectA);
      const refused = await model.send(body);
      assert.equal(refused.status, rejectStatus);
      assert.doesNotMatch(refused.text, /OK/);
      assert.match(model.verify().issues[0]!.message, message);
      assert.deepEqual(model.verify().issues[0]!.turn, 3);
      assert.match((await model.send(from("a", ...rootA, go))).text, /OK/);
    });
  }

  test(`${name}: only replies count as the expected history, and no part of a tool call`, async (t) => {
    const tooled = [
      user(PROMPT),
      ...changeCall(exchange("ROOT-A", "ROOT-A"), { command: "ROOT-A" }),
      said("Other"),
      go,
    ];
    const lacks = await openTwo(t);
    lacks.expectPrompt("Continue", expectA);
    assert.equal((await lacks.send(from("c", ...tooled))).status, rejectStatus);
    assert.match(lacks.verify().issues[0]!.message, /do not include "ROOT-A"\. /);
    const excludes = await openTwo(t);
    excludes.expectPrompt("Continue", { history: { excludes: ["ROOT-A"] }, inAnyConversation: true });
    assert.match((await excludes.send(from("c", ...tooled))).text, /OK/);
  });

  test(`${name}: an expected history can come from getters`, async (t) => {
    const reads: string[] = [];
    class Expected {
      get includes() {
        reads.push("includes");
        return reads.length > 2 ? ["OTHER"] : ["ROOT-A"];
      }
      get excludes() {
        reads.push("excludes");
        return reads.length > 2 ? ["ROOT-A"] : ["ROOT-B"];
      }
    }
    const model = await openTwo(t);
    model.expectPrompt("Continue", { history: new Expected(), inAnyConversation: true });
    assert.deepEqual(reads, ["includes", "excludes"]);
    assert.equal((await model.send(from("c", go))).status, rejectStatus);
    assert.match((await model.send(from("a", ...rootA, go))).text, /OK/);
  });

  test(`${name}: a repeated request does not pass as a new conversation`, async (t) => {
    const expected = { history: { excludes: ["OTHER"] }, inAnyConversation: true };
    for (const send of [from.bind(null, "a"), request]) {
      const model = await start(t, profile, conversation(say("OK"), say("OK")));
      await model.send(send(user(PROMPT)));
      model.expectPrompt(PROMPT, expected);
      assert.equal((await model.send(send(user(PROMPT)))).status, rejectStatus);
      assert.deepEqual(model.codes(), ["duplicate-step", "missing-step"]);
      assert.match((await model.send(from("b", user(PROMPT)))).text, /OK/);
    }
  });

  test(`${name}: an expected history does not replace the conversation of the session`, async (t) => {
    const model = await start(t, profile, conversation(say("ROOT-A"), say("OK")));
    await model.send(from("a", user(PROMPT)));
    const includes = ["ROOT-A"];
    model.expectPrompt("Continue", { history: { includes } });
    // The model has its own copy.
    includes[0] = "OTHER";
    assert.equal((await model.send(from("b", ...rootA, go))).status, rejectStatus);
    assert.match((await model.send(from("a", ...rootA, go))).text, /OK/);
    assert.deepEqual(model.codes(), ["unexpected-request"]);
  });

  test(`${name}: a scenario on its own does not look at the conversation`, async (t) => {
    const model = await start(t, profile, AGAIN);
    await model.send(from("a", user(PROMPT)));
    assert.equal((await model.send(from("b", user(PROMPT)))).status, rejectStatus);
    assert.match((await model.send(from("b", user(PROMPT), ...exchange(`${id}1`, "OK")))).text, /DONE/);
    assert.deepEqual(model.codes(), ["duplicate-step"]);
    for (const record of model.verify().journal) assert.ok(!("conversationId" in record));
  });

  test(`${name}: a client can put anything where the agent has its ID`, async (t) => {
    const model = await start(t, profile, conversation(AGAIN, AGAIN));
    const values = [undefined, null, 1, "", [], {}, ["a"]];
    const texts = ["no JSON", "null", '"text"', "{}", '{"session_id":1}', '{"session_id":""}'];
    const fields = [
      ...values.map((value) => ({
        metadata: { user_id: value },
        client_metadata: { thread_id: value },
      })),
      ...texts.map((text) => ({ metadata: { user_id: text } })),
    ];
    for (const extra of fields) {
      await model.send({ ...request(user("Something else")), ...extra });
    }
    await model.send({ ...request(user(PROMPT)), metadata: "text", client_metadata: 1 });
    const { journal } = model.verify();
    assert.equal(journal.at(-1)?.outcome.kind, "step");
    for (const record of journal) assert.equal(record.conversationId, undefined);
  });
}

test("an expected history must name a text", async (t) => {
  const model = await start(t, codexProfile, conversation(AGAIN, AGAIN), [], { prompt: undefined });
  const invalid: [unknown, RegExp][] = [
    [{}, /"history" must have at least one text in "includes" or "excludes"/],
    [{ includes: [], excludes: [] }, /"history" must have at least one text/],
    [{ includes: "ROOT" }, /"history\.includes" must be a list of texts that are not empty/],
    [{ includes: [" "] }, /"history\.includes" must be a list of texts/],
    [{ includes: ["ROOT"], excludes: [/ROOT/] }, /"history\.excludes" must be a list of texts/],
    [null, /"history" must be an object/],
    ["ROOT", /"history" must be an object/],
  ];
  for (const [history, message] of invalid) {
    const options = { history } as Parameters<typeof model.expectPrompt>[1];
    assert.throws(() => model.expectPrompt(PROMPT, options), { name: "SetupError", message });
  }
  // The turn is still free.
  model.expectPrompt(PROMPT);
  assert.equal((await model.send(codexRequest(user(PROMPT)))).status, 200);
});

test("the input of a custom tool is a text, also when it looks like JSON", async (t) => {
  const model = await start(t, codexProfile, conversation(turn(reply("OK")), turn(reply("OK"))));
  const old = (input: string) => [
    user("Earlier prompt"),
    { type: "custom_tool_call", call_id: "call_old", name: "apply_patch", input },
    { type: "custom_tool_call_output", call_id: "call_old", output: "Done" },
    assistant("Earlier reply"),
    user(PROMPT),
  ];
  await model.send(codexRequest(...old('{"a":1}')));
  model.expectPrompt(PROMPT);
  const next = (input: string) => codexRequest(...old(input), assistant("OK"), user(PROMPT));
  assert.equal((await model.send(next('{ "a": 1 }'))).status, 400);
  assert.equal((await model.send(next('{"a":1}'))).status, 200);
});

test("turns without tools need the history too", async (t) => {
  const say = turn(reply("OK"));
  const model = await start(t, codexProfile, conversation(say, say, say));
  const one = [user(PROMPT), assistant("OK")];
  await model.send(codexRequest(user(PROMPT)));
  model.expectPrompt(PROMPT);
  assert.equal((await model.send(codexRequest(user(PROMPT)))).status, 400);
  await model.send(codexRequest(...one, user(PROMPT)));
  model.expectPrompt(PROMPT);
  assert.equal((await model.send(codexRequest(...one, user(PROMPT)))).status, 400);
  await model.send(codexRequest(...one, ...one, user(PROMPT)));
  assert.deepEqual(model.codes(), ["duplicate-step", "duplicate-step"]);
});

test("a resumed conversation keeps its earlier history in every turn", async (t) => {
  const model = await start(t, codexProfile, conversation(AGAIN, AGAIN));
  const old = [user("Earlier prompt"), assistant("Earlier reply")];
  await model.send(codexRequest(...old, user(PROMPT)));
  const first = [user(PROMPT), call("call_det_1"), output("call_det_1", "OK")];
  await model.send(codexRequest(...old, ...first));
  model.expectPrompt(PROMPT);
  // The same turns without the earlier history belong to another conversation.
  const other = await model.send(codexRequest(...first, assistant("DONE"), user(PROMPT)));
  assert.equal(other.status, 400);
  const next = await model.send(codexRequest(...old, ...first, assistant("DONE"), user(PROMPT)));
  assert.match(next.text, /call_det_2_1/);
  assert.deepEqual(model.codes(), ["unexpected-request", "missing-step"]);
});

test("a call ID in the earlier history does not continue a later turn", async (t) => {
  const model = await start(t, codexProfile, conversation(turn(reply("OK")), AGAIN));
  const current = [call("call_det_2_1"), output("call_det_2_1", "OK")];
  const old = [user("Earlier prompt"), ...current];
  const history = [...old, assistant("Earlier reply"), user(PROMPT)];
  await model.send(codexRequest(...history));
  model.expectPrompt(PROMPT);
  history.push(assistant("OK"), user(PROMPT));
  assert.match((await model.send(codexRequest(...history))).text, /call_det_2_1/);
  const replayed = await model.send(codexRequest(...old));
  assert.equal(replayed.status, 400);
  assert.doesNotMatch(replayed.text, /DONE/);
  assert.match((await model.send(codexRequest(...history, ...current))).text, /DONE/);
  assert.deepEqual(model.codes(), ["unexpected-request"]);
});

test("each prompt waits for the end of the turn before", async (t) => {
  const model = await start(t, codexProfile, conversation(AGAIN, AGAIN));
  const early = /cannot take another prompt before it served turn 1, step 1 \(shell\)/;
  assert.throws(() => model.expectPrompt(PROMPT), early);
  await model.send(codexRequest(user(PROMPT)));
  assert.throws(() => model.expectPrompt(PROMPT), /before it served turn 1, step 2 \(reply\)/);
  assert.equal(model.isTurnComplete(), false);
  await model.send(codexRequest(user(PROMPT), call("call_det_1"), output("call_det_1", "OK")));
  assert.equal(model.isTurnComplete(), true);
  model.expectPrompt(PROMPT);
  assert.equal(model.isTurnComplete(), false);
  assert.throws(() => model.expectPrompt(PROMPT), /has no turn after turn 2\. Add turns with conv/);
});

test("a scenario on its own has steps and no turns", async (t) => {
  const model = await start(t, codexProfile, AGAIN);
  await model.send(codexRequest(user(PROMPT)));
  const { journal, issues } = model.verify();
  assert.deepEqual(journal[0]?.outcome, { kind: "step", step: 1, action: "shell" });
  assert.deepEqual(issues, [
    { code: "missing-step", message: "Step 2 (reply) was never served.", step: 2 },
  ]);
  assert.throws(() => model.expectPrompt(PROMPT), /takes one prompt per turn/);
  // The records of a rejected request do not change either.
  await model.send(codexRequest(user("Something else")));
  const last = model.verify().journal.at(-1)!;
  assert.deepEqual(Object.keys(last), ["method", "path", "status", "outcome", "toolResults", "body"]);
});

test("a generated call ID cannot repeat one of the scenario", async () => {
  const taken = turn(shell("printf A", { id: "call_det_2_1" }), reply("DONE"));
  await assert.rejects(
    startModel({
      model: conversation(taken, AGAIN),
      profile: codexProfile,
      workspace: "/workspace",
      prompt: PROMPT,
      apiKey: API_KEY,
    }),
    /^SetupError: Turn 2, step 1 \(shell\): call ID "call_det_2_1" is already used\.$/,
  );
});

/**
 * A wait at a checkpoint that the test ends itself. A test that uses it needs a time limit, because a wait
 * that is broken would block the whole suite.
 */
function barrier() {
  let enter = () => {};
  let release = () => {};
  let fail = (_error: unknown) => {};
  const entered = new Promise<void>((resolve) => (enter = resolve));
  const released = new Promise<void>((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
  // A test can end the wait after the model gave up on it.
  released.catch(() => undefined);
  let ended: Promise<Error> | undefined;
  const positions: unknown[] = [];
  const wait: CheckpointWait = async (position, end) => {
    positions.push(position);
    ended = end;
    enter();
    await released;
  };
  return { wait, entered, release, fail, positions, ended: () => ended! };
}

const HELD = turn(
  checkpoint("asked"),
  shell("printf OK", { expect: "OK" }),
  checkpoint("ran"),
  reply("DONE"),
);

for (const { profile, request, user, exchange, title } of dialects) {
  const { name, callIdPrefix, rejectStatus } = profile;
  const opening = request(user(PROMPT));
  const closing = request(user(PROMPT), ...exchange(`${callIdPrefix}1`, "OK"));
  const waitAt = (at: string, wait: CheckpointWait) => ({
    prompt: PROMPT,
    checkpoints: new Map([[at, wait]]),
  });

  for (const stream of [true, false]) {
    for (const [at, held, content] of [
      ["asked", opening, `${callIdPrefix}1`],
      ["ran", closing, "DONE"],
    ] as const) {
      test(`${name}: nothing of the response passes the checkpoint "${at}", stream: ${stream}`, {
        timeout: 30_000,
      }, async (t) => {
        const { wait, entered, release } = barrier();
        const model = await start(t, profile, HELD, [], waitAt(at, wait));
        if (at === "ran") await model.send(opening);
        let hasResponse = false;
        // fetch() resolves when the headers arrive, so this also notices a status without content.
        const response = fetch(model.url + profile.endpoint, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY}` },
          body: JSON.stringify({ ...held, stream }),
        }).then((answer) => {
          hasResponse = true;
          return answer;
        });
        await entered;
        // Other requests pass at the same time, and the held one still has not even a status.
        for (let i = 0; i < 3; i += 1) {
          assert.match((await model.send(title(PROMPT))).text, /Scripted session/);
        }
        assert.equal(hasResponse, false);
        assert.equal(model.isTurnComplete(), false);
        release();
        const answer = await response;
        const text = await answer.text();
        assert.deepEqual([answer.status, text.includes(content)], [200, true]);
      });
    }
  }

  test(`${name}: a held request is in the journal, and its event follows with the response`, {
    timeout: 30_000,
  }, async (t) => {
    const { wait, entered, release, positions } = barrier();
    const events: ModelEvent[] = [];
    const onEvent = (event: ModelEvent) => events.push(event);
    const model = await start(t, profile, HELD, [], { ...waitAt("ran", wait), onEvent });
    await model.send(opening);
    const response = model.send(closing);
    await entered;
    await model.send(title(PROMPT));
    const [, held, background] = model.verify().journal;
    const outcome = { kind: "step", step: 2, action: "reply" };
    assert.deepEqual([held?.status, held?.outcome], [0, outcome]);
    assert.equal(held?.toolResults[0]?.callId, `${callIdPrefix}1`);
    assert.equal(background?.outcome.kind, "background");
    // The step is not served yet.
    assert.deepEqual(model.codes(), ["missing-step"]);
    assert.deepEqual(
      events.map((event) => event.request),
      [1, 3],
    );
    release();
    await response;
    assert.deepEqual(positions, [{ step: 2 }]);
    assert.deepEqual(
      events.map((event) => [event.request, event.status, event.outcome.kind]),
      [
        [1, 200, "step"],
        [3, 200, "background"],
        [2, 200, "step"],
      ],
    );
    // The order stays the one of the requests.
    assert.deepEqual(
      model.verify().journal.map(({ status, outcome }) => [status, outcome.kind]),
      [
        [200, "step"],
        [200, "step"],
        [200, "background"],
      ],
    );
    assert.deepEqual(model.codes(), []);
  });

  test(`${name}: a credential in the URL of a held request is not in the journal`, {
    timeout: 30_000,
  }, async (t) => {
    const { wait, entered, release } = barrier();
    const model = await start(t, profile, HELD, [], waitAt("asked", wait));
    const response = model.send(opening, `${profile.endpoint}?api_key=MARKER`);
    await entered;
    const { journal } = model.verify();
    assert.equal(journal[0]?.path, profile.endpoint);
    assert.doesNotMatch(JSON.stringify(journal), /MARKER/);
    release();
    assert.equal((await response).status, 200);
    assert.doesNotMatch(JSON.stringify(model.verify().journal), /MARKER/);
  });

  test(`${name}: a failed checkpoint keeps the response back and ends the exchange`, {
    timeout: 30_000,
  }, async (t) => {
    const failure = new Error("The parser is wrong.");
    const { wait, entered, fail } = barrier();
    const model = await start(t, profile, HELD, [], waitAt("ran", wait));
    await model.send(opening);
    const response = model.send(closing);
    await entered;
    fail(failure);
    const { status, text } = await response;
    assert.equal(status, rejectStatus);
    assert.doesNotMatch(text, /DONE/);
    assert.equal(model.checkpointFailure()?.cause, failure);
    assert.equal(model.checkpointFailure()?.isInterrupted, false);
    const { issues, journal } = model.verify();
    assert.deepEqual(issues, [
      {
        code: "checkpoint",
        message:
          'Request 2 was rejected: the checkpoint "ran" before step 2 failed. The parser is wrong.',
        request: 2,
        step: 2,
      },
      { code: "missing-step", message: "Step 2 (reply) was never served.", step: 2 },
    ]);
    assert.deepEqual([journal[1]?.status, journal[1]?.outcome], [rejectStatus, { kind: "rejected" }]);
    // The agent can try again, but the check of the test has failed.
    assert.equal((await model.send(closing)).status, rejectStatus);
    assert.match(
      model.verify().issues[1]!.message,
      /gives no more answers, because the checkpoint "ran" before step 2 failed/,
    );
    assert.equal((await model.send(title(PROMPT))).status, 200);
    assert.deepEqual(model.codes(), ["checkpoint", "unexpected-request", "missing-step"]);
  });

  test(`${name}: a handler can fail with any value`, async (t) => {
    const values: [unknown, RegExp][] = [
      // As from a test runner that gives each file its own globals.
      [runInNewContext('new Error("other")'), / failed\. other$/],
      ["a text", / failed\. a text$/],
      [Object.create(null), / failed\. \[Object: null prototype\] \{\}$/],
      ...[{}, new Error("hidden")].map((value): [unknown, RegExp] => [
        Object.defineProperty(value, "message", {
          get: () => {
            throw new Error("no message");
          },
        }),
        / failed\. The handler threw a value that cannot be shown\.$/,
      ]),
    ];
    for (const [thrown, message] of values) {
      const wait = () => Promise.reject(thrown);
      const model = await start(t, profile, HELD, [], waitAt("ran", wait));
      await model.send(opening);
      assert.equal((await model.send(closing)).status, rejectStatus);
      const { issues, journal } = model.verify();
      assert.deepEqual(journal[1]?.outcome, { kind: "rejected" });
      assert.deepEqual(model.codes(), ["checkpoint", "missing-step"]);
      assert.match(issues[0]!.message, message);
      assert.equal(model.checkpointFailure()?.cause, thrown);
    }
  });

  test(`${name}: a handler that blocks the event loop past the time limit serves nothing`, {
    timeout: 30_000,
  }, async (t) => {
    let end = Infinity;
    let failed = () => {};
    const held = new Promise<void>((resolve) => (failed = resolve));
    const wait = () => {
      // No timer can run meanwhile.
      while (performance.now() < end);
      setImmediate(failed);
      return Promise.resolve();
    };
    const model = await start(t, profile, HELD, [], waitAt("ran", wait));
    await model.send(opening);
    model.interruptAfter(300, "The time is over.");
    end = performance.now() + 350;
    const response = assert.rejects(model.send(closing), TypeError);
    await held;
    assert.equal(model.checkpointFailure()?.detail, "The time is over.");
    // The agent gets no answer at all, also when the timer is done.
    await model.stop();
    await response;
    assert.deepEqual(model.codes(), ["checkpoint", "missing-step"]);
    const { status, outcome } = model.verify().journal[1]!;
    assert.deepEqual([status, outcome], [0, { kind: "rejected" }]);
  });

  test(`${name}: an agent that disconnects during a checkpoint gets no other answer`, {
    timeout: 30_000,
  }, async (t) => {
    const { wait, entered, release, ended } = barrier();
    const events: ModelEvent[] = [];
    const onEvent = (event: ModelEvent) => events.push(event);
    const model = await start(t, profile, HELD, [], { ...waitAt("ran", wait), onEvent });
    await model.send(opening);
    const client = new AbortController();
    const response = fetch(model.url + profile.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY}` },
      body: JSON.stringify(closing),
      signal: client.signal,
    });
    await entered;
    client.abort();
    await assert.rejects(response, { name: "AbortError" });
    await ended();
    // The handler ends later, and nobody listens any more.
    release();
    assert.equal((await model.send(closing)).status, rejectStatus);
    const failed = model.checkpointFailure();
    assert.equal(failed?.isInterrupted, true);
    assert.match(failed!.detail, /^The agent closed the connection before the response\.$/);
    assert.deepEqual(model.codes(), ["checkpoint", "unexpected-request", "missing-step"]);
    assert.equal(model.verify().journal[1]?.status, 0);
    assert.deepEqual(
      events.map(({ request, status }) => [request, status]),
      [
        [1, 200],
        [2, 0],
        [3, rejectStatus],
      ],
    );
  });

  test(`${name}: a repeated request does not pass a checkpoint`, { timeout: 30_000 }, async (t) => {
    const { wait, entered, release, positions } = barrier();
    const model = await start(t, profile, HELD, [], waitAt("asked", wait));
    const response = model.send(opening);
    await entered;
    assert.equal((await model.send(opening)).status, rejectStatus);
    assert.equal((await model.send(closing)).status, rejectStatus);
    release();
    assert.equal((await response).status, 200);
    assert.deepEqual(
      model.verify().issues.map(({ code, message }) => [code, message]),
      [
        ["duplicate-step", "Request 2 was rejected: step 1 still waits at a checkpoint."],
        ["unexpected-request", "Request 3 was rejected: step 1 still waits at a checkpoint."],
        ["missing-step", "Step 2 (reply) was never served."],
      ],
    );
    assert.equal(positions.length, 1);
  });
}

test("the end of the server ends a wait at a checkpoint", { timeout: 30_000 }, async (t) => {
  const { wait, entered, ended } = barrier();
  const checkpoints = new Map([["asked", wait]]);
  const model = await start(t, codexProfile, HELD, [], { prompt: PROMPT, checkpoints });
  const response = assert.rejects(model.send(codexRequest(user(PROMPT))));
  await entered;
  await model.stop();
  await response;
  assert.equal((await ended()).message, "The session ended.");
  assert.match(model.verify().issues[0]!.message, /"asked" before step 1 failed\. The session ended\.$/);
  assert.deepEqual(model.codes(), ["checkpoint", "missing-step", "missing-step"]);
});

test("checkpoints have no number and change none", async (t) => {
  const plain = turn(shell("printf OK", { expect: "OK" }), reply("DONE"));
  const waits: unknown[] = [];
  const wait: CheckpointWait = async (position) => void waits.push(position);
  const responses = async (model: Model) => {
    const checkpoints = new Map([
      ["asked", wait],
      ["ran", wait],
    ]);
    const server = await start(t, codexProfile, model, [], { prompt: PROMPT, checkpoints });
    const history: Item[] = [];
    for (const id of ["call_det_1", "call_det_2_1"]) {
      if (history.length > 0) server.expectPrompt(PROMPT);
      const rest = [user(PROMPT), call(id), output(id, "OK")];
      assert.match((await server.send(codexRequest(...history, user(PROMPT)))).text, new RegExp(id));
      await server.send(codexRequest(...history, ...rest));
      history.push(...rest, assistant("DONE"));
    }
    return server.verify();
  };
  const outcomes = (await responses(conversation(HELD, HELD))).journal.map(({ outcome }) => outcome);
  assert.deepEqual(waits, [
    { turn: 1, step: 1 },
    { turn: 1, step: 2 },
    { turn: 2, step: 1 },
    { turn: 2, step: 2 },
  ]);
  const others = (await responses(conversation(plain, plain))).journal.map(({ outcome }) => outcome);
  assert.deepEqual(outcomes, others);
  assert.equal(waits.length, 4);
});

test("checkpoints before the same step wait one after the other, and one without a wait does nothing", async (t) => {
  const order: string[] = [];
  const checkpoints = new Map(
    ["one", "three"].map((name): [string, CheckpointWait] => [
      name,
      async () => {
        order.push(`${name} starts`);
        await new Promise((resolve) => setImmediate(resolve));
        order.push(`${name} ends`);
      },
    ]),
  );
  const steps = turn(checkpoint("one"), checkpoint("two"), checkpoint("three"), reply("DONE"));
  const model = await start(t, codexProfile, steps, [], { prompt: PROMPT, checkpoints });
  assert.match((await model.send(codexRequest(user(PROMPT)))).text, /DONE/);
  assert.deepEqual(order, ["one starts", "one ends", "three starts", "three ends"]);
  assert.deepEqual(model.codes(), []);
});

test("a held reply does not end its turn", { timeout: 30_000 }, async (t) => {
  const { wait, entered, release } = barrier();
  const checkpoints = new Map([["ran", wait]]);
  const model = await start(t, codexProfile, conversation(HELD, HELD), [], {
    prompt: PROMPT,
    checkpoints,
  });
  await model.send(codexRequest(user(PROMPT)));
  const last = codexRequest(user(PROMPT), call("call_det_1"), output("call_det_1", "OK"));
  const response = model.send(last);
  await entered;
  assert.throws(() => model.expectPrompt(PROMPT), /before it served turn 1, step 2 \(reply\)/);
  release();
  await response;
  model.expectPrompt(PROMPT);
});

test("codex: a long number in the input of a call keeps all its digits", async (t) => {
  const twice = conversation(turn(shell("printf OK"), reply("DONE")), turn(reply("DONE")));
  const model = await start(t, codexProfile, twice);
  const history = (number: string) => [
    user(PROMPT),
    { ...call("call_det_1"), arguments: `{"id": ${number}}` },
    output("call_det_1", "OK"),
  ];
  await model.send(codexRequest(user(PROMPT)));
  await model.send(codexRequest(...history("9007199254740992")));
  model.expectPrompt(PROMPT);
  const again = (number: string) =>
    codexRequest(...history(number), { role: "assistant", content: "DONE" }, user(PROMPT));
  // JavaScript reads the same number from both texts.
  assert.equal((await model.send(again("9007199254740993"))).status, codexProfile.rejectStatus);
  assert.match(model.verify().issues[0]!.message, /9007199254740993.*Expected: .*9007199254740992/);
  // An object with the same digits is another input.
  const wrapped = await model.send(again('{"number": "9007199254740992"}'));
  assert.equal(wrapped.status, codexProfile.rejectStatus);
  const [, issue] = model.verify().issues;
  assert.ok(
    issue!.message.includes(String.raw`{\"id\":{\"number\":\"9007199254740992\"}}". Expected: `),
  );
  assert.ok(issue!.message.includes(String.raw`"{\"id\":9007199254740992}"`), issue!.message);
  assert.match((await model.send(again("9007199254740992"))).text, /DONE/);
});

for (const [kind, first, other] of [
  ["large", "1e400", "2e400"],
  ["small", "1e-400", "2e-400"],
] as const) {
  test(`codex: a number in the input of a call that is too ${kind} for JavaScript keeps its value`, async (t) => {
    const twice = conversation(turn(shell("printf OK"), reply("DONE")), turn(reply("DONE")));
    const model = await start(t, codexProfile, twice);
    const history = (number: string) => [
      user(PROMPT),
      { ...call("call_det_1"), arguments: `{"id": ${number}}` },
      output("call_det_1", "OK"),
    ];
    await model.send(codexRequest(user(PROMPT)));
    await model.send(codexRequest(...history(first)));
    model.expectPrompt(PROMPT);
    const again = (number: string) =>
      codexRequest(...history(number), { role: "assistant", content: "DONE" }, user(PROMPT));
    assert.equal((await model.send(again(other))).status, codexProfile.rejectStatus);
    const { message } = model.verify().issues[0]!;
    assert.ok(message.includes(other) && message.includes(first), message);
    assert.match((await model.send(again(first))).text, /DONE/);
  });
}
