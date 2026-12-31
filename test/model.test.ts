// Drives the model server with synthetic requests, so every protocol violation is reproducible.
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { claudeProfile } from "../src/agents/claude.ts";
import { codexProfile } from "../src/agents/codex.ts";
import type { AgentProfile, BackgroundRule } from "../src/agents/profile.ts";
import { startModel } from "../src/model.ts";
import {
  read,
  reply,
  type Scenario,
  scenario,
  shell,
  type ToolExpectation,
  type ToolStep,
  tool,
  write,
} from "../src/scenario.ts";

const API_KEY = "dummy";
const PROMPT = "Check status";

type Item = Record<string, unknown>;

async function start(
  t: TestContext,
  profile: AgentProfile,
  model: Scenario,
  background: BackgroundRule[] = [],
  { prompt }: { prompt: string | undefined } = { prompt: PROMPT },
) {
  const server = await startModel({
    scenario: model,
    profile,
    workspace: "/workspace",
    prompt,
    apiKey: API_KEY,
    background,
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
      scenario: scenario([write("a.txt", "a"), reply("DONE")]),
      profile: codexProfile,
      workspace: "/workspace",
      prompt: PROMPT,
      apiKey: API_KEY,
    }),
    /Step 1 \(write\): codex has no native tool for "write"/,
  );
});
