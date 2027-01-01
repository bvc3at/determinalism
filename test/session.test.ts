// A TypeScript consumer that starts the agent itself. Needs no agent CLI.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  type AgentSession,
  checkpoint,
  claude,
  codex,
  conversation,
  type OpenOptions,
  reply,
  type Session,
  SessionError,
  SetupError,
  SnapshotError,
  scenario,
  shell,
  turn,
  write,
} from "determinalism";

const binary = fileURLToPath(new URL("support/scripted-agent.mjs", import.meta.url));
const model = scenario([shell("printf PROOF", { id: "call_a", expect: "PROOF" }), reply("DONE")]);

const user = { role: "user", content: "Go" };
const callResult = "Process exited with code 0\nOutput:\nPROOF";
/** The requests of a complete exchange, as each agent sends them. */
const codexRequests = [
  [user],
  [
    user,
    { type: "function_call", call_id: "call_a", name: "exec_command", arguments: "{}" },
    { type: "function_call_output", call_id: "call_a", output: callResult },
  ],
].map((input) => ({ model: "test", input, tools: [{ type: "function", name: "exec_command" }] }));
const claudeRequests = [
  [user],
  [
    user,
    { role: "assistant", content: [{ type: "tool_use", id: "call_a", name: "Bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_a", content: "PROOF" }] },
  ],
].map((messages) => ({
  model: "test",
  max_tokens: 100,
  messages,
  tools: [{ name: "Bash", input_schema: { type: "object" } }],
}));

/** Asks for a title while it reports its version, and otherwise behaves like the scripted agent. */
const EARLY_AGENT = `#!/usr/bin/env node
import { readFileSync } from "node:fs";
if (process.argv.includes("--version")) {
  const config = readFileSync(process.env.CODEX_HOME + "/config.toml", "utf8");
  const content = "Generate a concise, single-line task title.\\n\\nUser prompt:\\nGo";
  await fetch(/^base_url = "(.+)"$/m.exec(config)[1] + "/responses", {
    method: "POST",
    headers: { authorization: "Bearer " + process.env.DETERMINALISM_API_KEY },
    body: JSON.stringify({ model: "test", input: [{ role: "user", content }] }),
  });
  console.log("early-agent 1.0.0");
} else {
  await import(${JSON.stringify(new URL("support/scripted-agent.mjs", import.meta.url).href)});
}
`;

/** Closes the session even when a test fails, and removes its files. */
function track<T extends Session>(t: TestContext, session: T): T {
  t.after(async () => {
    await session.close();
    await rm(session.artifacts.dir, { recursive: true, force: true });
  });
  return session;
}

/** The external program: it starts the agent in its own way and waits for it. */
async function runAgent({ launch }: AgentSession, mode = "correct"): Promise<number | null> {
  const child = spawn(launch.command, launch.args, {
    cwd: launch.cwd,
    env: { ...launch.env, SCRIPTED_AGENT: mode, SCRIPTED_AGENT_PROMPT: "Go" },
    stdio: "ignore",
  });
  const [exitCode] = await once(child, "exit");
  return exitCode as number | null;
}

async function failure(session: Session): Promise<SessionError> {
  const error = await session.finish().then(
    () => assert.fail("The session must fail."),
    (reason: unknown) => reason,
  );
  assert.ok(error instanceof SessionError, String(error));
  return error;
}

const codes = ({ result }: SessionError) => result.issues.map(({ code }) => code);

// Without a limit, a session or an agent that never ends would block the whole suite.
describe("sessions for an external owner", { concurrency: 4, timeout: 60_000 }, () => {
  test("the owner starts the agent, and the session verifies the model exchange", async (t) => {
    const options: OpenOptions = { model, prompt: "Go", binary, files: { "in/a.txt": "seed" } };
    const session = track(t, await codex.open(options));
    const { launch } = session;

    // Nothing ran yet, and the launch contains no prompt and no headless flags.
    assert.deepEqual(session.journal(), []);
    assert.equal(session.version, "scripted-agent 1.0.0");
    assert.deepEqual([launch.command, launch.args, launch.cwd], [binary, [], session.workspace]);
    assert.equal(readFileSync(join(launch.cwd, "in/a.txt"), "utf8"), "seed");

    assert.equal(await runAgent(session), 0);
    // The journal is available before the session ends.
    assert.deepEqual(
      session.journal().map(({ outcome }) => outcome),
      [
        { kind: "step", step: 1, action: "shell" },
        { kind: "step", step: 2, action: "reply" },
      ],
    );
    assert.equal(session.journal()[1]?.toolResults[0]?.callId, "call_a");

    const result = await session.finish();
    assert.deepEqual(result.issues, []);
    assert.equal(existsSync(result.sandboxRoot), false);
    assert.equal(readFileSync(join(result.artifacts.workspace, "in/a.txt"), "utf8"), "seed");
    assert.equal(result.artifacts.transcripts.length, 1);
    const report = JSON.parse(readFileSync(result.artifacts.report, "utf8"));
    assert.equal(report.ok, true);
    assert.equal(report.version, "scripted-agent 1.0.0");
    // The session did not start the agent, so it must not claim to know these.
    for (const name of ["exitCode", "finalMessage", "timedOut", "stdout"]) {
      assert.ok(!(name in report), name);
      assert.ok(!(name in result), name);
    }
    await assert.rejects(fetch(session.modelUrl), TypeError);
  });

  const failures: [string, string[]][] = [
    ["stops-early", ["missing-step"]],
    ["duplicate", ["duplicate-step", "missing-step"]],
    ["wrong-id", ["wrong-call-id", "missing-step"]],
    ["wrong-output", ["unexpected-result", "missing-step"]],
    ["stranger", ["unexpected-request", "missing-step", "missing-step"]],
  ];
  for (const [mode, expected] of failures) {
    test(`finish() rejects an agent in mode "${mode}" and keeps the evidence`, async (t) => {
      const session = track(t, await codex.open({ model, prompt: "Go", binary }));
      await runAgent(session, mode);
      const error = await failure(session);
      assert.deepEqual(codes(error), expected);
      const { artifacts, issues, sandboxRoot } = error.result;
      for (const { code, message } of issues) assert.ok(error.message.includes(`[${code}] ${message}`));
      assert.ok(error.message.includes(artifacts.dir));
      assert.equal(existsSync(sandboxRoot), false);
      const report = JSON.parse(readFileSync(artifacts.report, "utf8"));
      assert.deepEqual([report.ok, report.issues], [false, issues]);
      assert.equal(artifacts.transcripts.length, 1);
    });
  }

  test("close() releases a session after the owner failed, and keeps the evidence", async (t) => {
    const session = track(t, await codex.open({ model, prompt: "Go", binary }));
    await assert.rejects(async () => {
      try {
        throw new Error("The driver failed.");
      } finally {
        await session.close();
      }
    }, /The driver failed/);
    assert.equal(existsSync(session.workspace), false);
    const report = JSON.parse(readFileSync(session.artifacts.report, "utf8"));
    assert.equal(report.ok, false);
    // Both can be repeated and in any order. They always describe the same end.
    assert.equal((await failure(session)).result, await session.close());
  });

  test("an agent that still runs is reported and not killed", async (t) => {
    const session = track(t, await codex.open({ model, prompt: "Go", binary }));
    const { command, cwd, env } = session.launch;
    const child = spawn(command, [], { cwd, env: { ...env, SCRIPTED_AGENT: "hang" }, stdio: "ignore" });
    let pids: number[] = [];
    t.after(() => {
      child.kill("SIGKILL");
      // The first one is the agent itself.
      for (const pid of pids.slice(1)) process.kill(pid, "SIGKILL");
    });
    while (pids.length === 0) {
      assert.equal(child.exitCode, null, "The agent ended before it wrote pids.json.");
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (existsSync(join(cwd, "pids.json"))) {
        pids = JSON.parse(readFileSync(join(cwd, "pids.json"), "utf8") || "[]");
      }
    }
    const { result } = await failure(session);
    const cleanup = result.issues.find(({ code }) => code === "cleanup");
    assert.match(cleanup?.message ?? "", new RegExp(`\\b${child.pid}\\b.*still run`));
    for (const pid of pids) assert.doesNotThrow(() => process.kill(pid, 0));
  });

  test("a server that still listens in the socket directory is reported and not stopped", async (t) => {
    // Like a tmux server that the owner started elsewhere, this one does not work in the sandbox.
    const listen = async (session: AgentSession) => {
      const socket = join(session.launch.env.TMUX_TMPDIR!, "s");
      const server = createServer().listen(socket);
      t.after(() => server.close());
      await once(server, "listening");
      assert.equal(await runAgent(session), 0);
      return { socket, server };
    };

    const abandoned = track(t, await codex.open({ model, prompt: "Go", binary }));
    const { socket, server } = await listen(abandoned);
    const { result } = await failure(abandoned);
    assert.deepEqual(
      result.issues.map(({ code }) => code),
      ["cleanup"],
    );
    assert.ok(result.issues[0]!.message.includes(socket), result.issues[0]!.message);
    assert.equal(server.listening, true);

    const stopped = track(t, await codex.open({ model, prompt: "Go", binary }));
    const other = await listen(stopped);
    await once(other.server.close(), "close");
    assert.deepEqual((await stopped.finish()).issues, []);
  });

  test("a model-only client needs no agent CLI", async (t) => {
    const exchanges = [
      [codex, "/v1/responses", codexRequests],
      [claude, "/v1/messages", claudeRequests],
    ] as const;
    for (const [agent, path, requests] of exchanges) {
      const session = track(t, await agent.openModel({ model, prompt: "Go" }));
      assert.ok(!("launch" in session));
      const replies: string[] = [];
      for (const body of requests) {
        const response = await fetch(session.modelUrl + path, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${session.apiKey}` },
          body: JSON.stringify(body),
        });
        replies.push(await response.text());
      }
      assert.match(replies[0]!, /call_a/);
      assert.match(replies[1]!, /DONE/);
      assert.deepEqual((await session.finish()).issues, []);
    }
  });

  test("the owner announces the prompt of every turn after the first one", async (t) => {
    const again = turn(shell("printf PROOF", { expect: "PROOF" }), reply("DONE"));
    // The JSON form of a conversation works like the original.
    const model = JSON.parse(JSON.stringify(conversation(again, again)));
    const session = track(t, await codex.openModel({ model, prompt: "Go" }));
    const history: object[] = [];
    /** Plays one turn as Codex would. */
    const play = async (callId: string, prompt: string) => {
      const message = { ...user, content: prompt };
      const input = [
        message,
        ...codexRequests[1]!.input.slice(1).map((item) => ({ ...item, call_id: callId })),
      ];
      for (const items of [[message], input]) {
        const response = await fetch(`${session.modelUrl}/v1/responses`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${session.apiKey}` },
          body: JSON.stringify({ ...codexRequests[0], input: [...history, ...items] }),
        });
        assert.equal(response.status, 200, await response.text());
      }
      history.push(...input, { role: "assistant", content: "DONE" });
    };

    assert.throws(() => session.expectPrompt("Go"), /before it served turn 1, step 1 \(shell\)/);
    await play("call_det_1", "Go");
    assert.throws(() => session.expectPrompt(" "), SetupError);
    session.expectPrompt("Continue");
    await play("call_det_2_1", "Continue");
    assert.throws(() => session.expectPrompt("Go"), /no turn after turn 2/);
    const { artifacts } = await session.finish();
    assert.throws(() => session.expectPrompt("Go"), /already ended/);

    const events = readFileSync(artifacts.events, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).outcome);
    assert.deepEqual(
      events.map(({ turn, step }) => [turn, step]),
      [
        [1, 1],
        [1, 2],
        [2, 1],
        [2, 2],
      ],
    );
  });

  test("an owner names the conversation of the next message by its history", async (t) => {
    const say = (text: string) => turn(reply(text));
    const session = track(
      t,
      await codex.openModel({
        model: conversation(say("ROOT-A"), say("ROOT-B"), say("OK"), say("OK")),
        prompt: "Start",
      }),
    );
    const ask = async (thread_id: string, ...messages: string[]) => {
      // Every second message is one of the model.
      const input = messages.map((content, index) => ({
        role: index % 2 === 0 ? "user" : "assistant",
        content,
      }));
      const response = await fetch(`${session.modelUrl}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${session.apiKey}` },
        body: JSON.stringify({ ...codexRequests[0], input, client_metadata: { thread_id } }),
      });
      return { status: response.status, text: await response.text() };
    };

    assert.match((await ask("a", "Start")).text, /ROOT-A/);
    session.expectPrompt("Start", { history: { excludes: ["ROOT-A"] } });
    assert.match((await ask("b", "Start")).text, /ROOT-B/);
    // Without a history, the conversation of the turn before must go on.
    session.expectPrompt("Continue");
    assert.equal((await ask("a", "Start", "ROOT-A", "Continue")).status, 400);
    assert.match((await ask("b", "Start", "ROOT-B", "Continue")).text, /OK/);
    const invalid = { history: { includes: "ROOT-A" } } as unknown as {
      history: { includes: string[] };
    };
    assert.throws(() => session.expectPrompt("Continue", invalid), SetupError);
    const expected = { includes: ["ROOT-A"], excludes: ["ROOT-B"] };
    let reads = 0;
    session.expectPrompt("Continue", {
      get history() {
        reads += 1;
        // Another read could give another list, or let the message go to any conversation.
        if (reads > 1) throw new Error("The session reads the history more than once.");
        return expected;
      },
    });
    assert.equal(reads, 1);
    // Too late, because the session has its own copy.
    expected.includes.pop();
    expected.excludes[0] = "ROOT-A";
    assert.equal((await ask("b", "Start", "ROOT-B", "Continue", "OK", "Continue")).status, 400);
    assert.match((await ask("a", "Start", "ROOT-A", "Continue")).text, /OK/);

    const { artifacts, issues, journal } = await session.close();
    assert.deepEqual(
      issues.map(({ code, turn }) => [code, turn]),
      [
        ["unexpected-request", 3],
        ["unexpected-request", 4],
      ],
    );
    assert.match(issues[0]!.message, /does not continue the conversation/);
    assert.match(issues[1]!.message, /do not include "ROOT-A" and include "ROOT-B"/);
    const ids = ["a", "b", "a", "b", "b", "a"];
    assert.deepEqual(
      journal.map(({ conversationId }) => conversationId),
      ids,
    );
    const events = readFileSync(artifacts.events, "utf8").trim().split("\n");
    assert.deepEqual(
      events.map((line) => JSON.parse(line).conversationId),
      ids,
    );
  });

  const held = scenario([shell("printf PROOF", { id: "call_a" }), checkpoint("ran"), reply("DONE")]);

  test("the owner's agent waits at a checkpoint, and the history is open until the end", async (t) => {
    const seen: string[][] = [];
    const session = track(
      t,
      await codex.open({
        model: held,
        prompt: "Go",
        binary,
        checkpoints: {
          ran: async ({ history }) => void seen.push(await history.snapshot()),
        },
      }),
    );
    assert.deepEqual(await session.history.snapshot(), []);
    assert.equal(await runAgent(session), 0);
    seen.push(await session.history.snapshot());
    const { artifacts } = await session.finish();
    assert.deepEqual(
      seen,
      ["2", "3"].map((number) => [join(artifacts.dir, "snapshots", number, "rollout-test.jsonl")]),
    );
    assert.ok(seen.flat().every((path) => existsSync(path)));
    await assert.rejects(session.history.snapshot(), /^SnapshotError: The session has already ended\.$/);
  });

  test("close() waits for a snapshot that still runs", async (t) => {
    const session = track(t, await codex.open({ model, prompt: "Go", binary }));
    let enter = () => {};
    const entered = new Promise<void>((resolve) => (enter = resolve));
    let error: unknown;
    const until = () => {
      enter();
      return new Promise<boolean>(() => {});
    };
    session.history.snapshot({ until }).catch((reason: unknown) => (error = reason));
    await entered;
    const { artifacts } = await session.close();
    assert.ok(error instanceof SnapshotError, String(error));
    assert.match(error.message, /The session has already ended\./);
    assert.deepEqual(await readdir(join(artifacts.dir, "snapshots")), ["1"]);
  });

  for (const [end, isDone] of [
    ["finish", false],
    ["close", false],
    ["finish", true],
    ["close", true],
  ] as const) {
    const handler = isDone ? "is done a moment later" : "never ends";
    test(`${end}() ends a checkpoint whose handler ${handler}`, async (t) => {
      let enter = () => {};
      let release = () => {};
      const entered = new Promise<void>((resolve) => (enter = resolve));
      const released = new Promise<void>((resolve) => (release = resolve));
      const checkpoints = {
        ran: () => {
          enter();
          return released;
        },
      };
      const session = track(t, await codex.openModel({ model: held, prompt: "Go", checkpoints }));
      const send = (body: object) =>
        fetch(`${session.modelUrl}/v1/responses`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${session.apiKey}` },
          body: JSON.stringify(body),
        });
      await send(codexRequests[0]!);
      const response = assert.rejects(send(codexRequests[1]!), TypeError);
      await entered;
      const ended = end === "close" ? session.close() : failure(session).then((error) => error.result);
      if (isDone) release();
      const result = await ended;
      await response;
      assert.deepEqual(
        result.issues.map(({ code }) => code),
        ["checkpoint", "missing-step"],
      );
      assert.match(result.issues[0]!.message, /"ran" before step 2 failed\. The session ended\.$/);
      assert.equal(existsSync(result.sandboxRoot), false);
    });
  }

  test("an event that cannot be saved while the session ends is reported", async (t) => {
    let enter = () => {};
    const entered = new Promise<void>((resolve) => (enter = resolve));
    const checkpoints = {
      asked: () => {
        enter();
        return new Promise<void>(() => {});
      },
    };
    const model = scenario([checkpoint("asked"), reply("DONE")]);
    const session = track(t, await codex.openModel({ model, prompt: "Go", checkpoints }));
    const response = assert.rejects(
      fetch(`${session.modelUrl}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${session.apiKey}` },
        body: JSON.stringify(codexRequests[0]),
      }),
      TypeError,
    );
    await entered;
    // A directory in its place makes it impossible to write the file.
    mkdirSync(session.artifacts.events);
    const { issues, artifacts } = await session.close();
    await response;
    assert.deepEqual(
      issues.map(({ code }) => code),
      ["artifacts", "checkpoint", "missing-step"],
    );
    assert.match(issues[0]!.message, /^Could not save an event: /);
    assert.deepEqual(JSON.parse(readFileSync(artifacts.report, "utf8")).issues, issues);
  });

  test("a failed check is the cause of the failed session", async (t) => {
    const cause = new Error("The parser is wrong.");
    const checkpoints = { ran: () => Promise.reject(cause) };
    const session = track(t, await codex.open({ model: held, prompt: "Go", binary, checkpoints }));
    assert.equal(await runAgent(session), 1);
    const error = await failure(session);
    assert.equal(error.cause, cause);
    assert.deepEqual(codes(error), ["checkpoint", "missing-step"]);
  });

  test("the permissions option of a terminal has no effect on another session", async (t) => {
    // TypeScript accepts an unknown field when the options come from a variable.
    const options = { model, prompt: "Go", permissions: "ask" };
    const session = track(t, await codex.openModel(options));
    const response = await fetch(`${session.modelUrl}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${session.apiKey}` },
      body: JSON.stringify(codexRequests[0]),
    });
    const { output } = (await response.json()) as { output: { type: string; arguments: string }[] };
    const call = output.find(({ type }) => type === "function_call");
    assert.match(call!.arguments, /printf PROOF/);
    assert.ok(!("sandbox_permissions" in JSON.parse(call!.arguments)));
  });

  test("changes to a returned journal do not reach the verification", async (t) => {
    const session = track(t, await codex.openModel({ model: scenario([reply("DONE")]), prompt: "Go" }));
    await fetch(`${session.modelUrl}/unknown`);
    const journal = session.journal();
    assert.equal(journal.length, 1);
    for (const record of journal) record.outcome = { kind: "background", rule: "title" };
    assert.deepEqual(codes(await failure(session)), ["unexpected-request", "missing-step"]);
  });

  test("a request that the client aborts during the upload is a live event", async (t) => {
    const session = track(t, await codex.openModel({ model, prompt: "Go" }));
    const client = request(`${session.modelUrl}/v1/responses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${session.apiKey}`,
        "content-length": 100,
        expect: "100-continue",
      },
    });
    client.flushHeaders();
    // The server has the request now and waits for the body.
    await once(client, "continue");
    client.on("error", () => {});
    client.write("{");
    client.destroy();
    const deadline = performance.now() + 5_000;
    while (!existsSync(session.artifacts.events)) {
      assert.ok(performance.now() < deadline, "The event was never written.");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const [event] = readFileSync(session.artifacts.events, "utf8").split("\n");
    const { status, outcome } = JSON.parse(event!);
    assert.deepEqual([status, outcome], [0, { kind: "rejected" }]);
  });

  /** Sends a part of a request, for whose rest the server waits. Returns the end of its connection. */
  const startUpload = async (session: Session): Promise<{ closed: Promise<void> }> => {
    const client = request(`${session.modelUrl}/v1/responses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${session.apiKey}`,
        "content-length": 100,
        expect: "100-continue",
      },
    });
    client.on("error", () => {});
    const closed = new Promise<void>((resolve) => client.once("close", () => resolve()));
    client.flushHeaders();
    await once(client, "continue");
    client.write("{");
    return { closed };
  };

  test("close() records a request whose body is not complete", async (t) => {
    const session = track(t, await codex.openModel({ model, prompt: "Go" }));
    const uploads = [await startUpload(session), await startUpload(session)];
    const { issues, journal, artifacts } = await session.close();
    await Promise.all(uploads.map(({ closed }) => closed));
    const lost = [0, { kind: "rejected" }];
    assert.deepEqual(
      journal.map(({ status, outcome }) => [status, outcome]),
      [lost, lost],
    );
    assert.deepEqual(
      issues.map(({ code }) => code),
      ["unexpected-request", "unexpected-request", "missing-step", "missing-step"],
    );
    const events = readFileSync(artifacts.events, "utf8").trim().split("\n");
    assert.deepEqual(
      events.map((line) => JSON.parse(line)).map(({ request, status }) => [request, status]),
      [
        [1, 0],
        [2, 0],
      ],
    );
    assert.equal(JSON.parse(readFileSync(artifacts.journal, "utf8")).length, 2);
  });

  test("close() reports the event of an incomplete request that it cannot save", async (t) => {
    const session = track(t, await codex.openModel({ model, prompt: "Go" }));
    const { closed } = await startUpload(session);
    mkdirSync(session.artifacts.events);
    const { issues } = await session.close();
    await closed;
    const message = issues.find(({ code }) => code === "artifacts")?.message;
    assert.match(message ?? "", /^Could not save an event: /);
  });

  test("close() ends a held checkpoint and an incomplete request at once", async (t) => {
    let enter = () => {};
    const entered = new Promise<void>((resolve) => (enter = resolve));
    const checkpoints = {
      asked: () => {
        enter();
        return new Promise<void>(() => {});
      },
    };
    const model = scenario([checkpoint("asked"), reply("DONE")]);
    const session = track(t, await codex.openModel({ model, prompt: "Go", checkpoints }));
    const held = assert.rejects(
      fetch(`${session.modelUrl}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${session.apiKey}` },
        body: JSON.stringify(codexRequests[0]),
      }),
      TypeError,
    );
    await entered;
    const { closed } = await startUpload(session);
    const started = performance.now();
    const { issues, journal, artifacts } = await session.close();
    assert.ok(performance.now() - started < 10_000);
    await Promise.all([held, closed]);
    assert.deepEqual(issues.map(({ code }) => code).sort(), [
      "checkpoint",
      "missing-step",
      "unexpected-request",
    ]);
    assert.equal(journal.length, 2);
    assert.equal(readFileSync(artifacts.events, "utf8").trim().split("\n").length, 2);
  });

  test("a request during the version check is a normal event", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "determinalism-test-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const early = join(dir, "early-agent.mjs");
    writeFileSync(early, EARLY_AGENT, { mode: 0o755 });
    const session = track(t, await codex.open({ model, prompt: "Go", binary: early }));
    assert.equal(await runAgent(session), 0);
    const { artifacts } = await session.finish();
    const events = readFileSync(artifacts.events, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      events.map(({ request, outcome }) => [request, outcome.kind]),
      [
        [1, "background"],
        [2, "step"],
        [3, "step"],
      ],
    );
  });

  test("concurrent sessions share no state", async (t) => {
    const modes = ["correct", "wrong-id", "correct", "duplicate"];
    const sessions = await Promise.all(
      modes.map(async () => track(t, await codex.open({ model, prompt: "Go", binary }))),
    );
    await Promise.all(sessions.map((session, index) => runAgent(session, modes[index])));
    const results = await Promise.all(sessions.map((session) => session.close()));
    assert.deepEqual(
      results.map(({ issues }) => issues[0]?.code),
      [undefined, "wrong-call-id", undefined, "duplicate-step"],
    );
    for (const value of ["modelUrl", "workspace"] as const) {
      assert.equal(new Set(sessions.map((session) => session[value])).size, modes.length);
    }
  });

  // Root can delete from every directory.
  const skip = process.getuid?.() === 0;
  test("a sandbox that cannot be removed does not keep the socket directory", { skip }, async (t) => {
    const session = track(t, await codex.open({ model, prompt: "Go", binary }));
    const { HOME, TMUX_TMPDIR } = session.launch.env;
    const locked = join(HOME!, "locked");
    mkdirSync(join(locked, "directory"), { recursive: true });
    chmodSync(locked, 0o500);
    const { result } = await failure(session);
    t.after(async () => {
      chmodSync(locked, 0o700);
      await rm(result.sandboxRoot, { recursive: true, force: true });
    });
    const cleanup = result.issues.find(({ code }) => code === "cleanup");
    assert.match(cleanup?.message ?? "", /^Could not remove the sandbox: .*locked/);
    assert.equal(existsSync(TMUX_TMPDIR!), false);
  });

  test("setup errors leave no session behind", async (t) => {
    const artifactsDir = await mkdtemp(join(tmpdir(), "determinalism-test-"));
    t.after(() => rm(artifactsDir, { recursive: true, force: true }));
    // Leaves a trace of every start, also of one with --version.
    const dir = await mkdtemp(join(tmpdir(), "determinalism-test-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const probe = join(dir, "agent");
    writeFileSync(probe, `#!/bin/sh\necho started >> "${dir}/started"\necho 1.0.0\n`, { mode: 0o755 });
    const cases: [Partial<OpenOptions>, RegExp][] = [
      [{ env: { HOME: "/", CUSTOM: "must-not-leak" } }, /"env" cannot replace HOME\. /],
      [{ env: { TMUX_TMPDIR: "/tmp" } }, /"env" cannot replace TMUX_TMPDIR\. /],
      [{ env: { TMUX: "/must-not-leak,1,0" } }, /"env" cannot replace TMUX\. /],
      [{ env: { "HOME=/must-not-leak": "" } }, /A name in "env" must not be empty or contain "="/],
      [
        { env: { CUSTOM: "must-not-leak\0" } },
        /The value of CUSTOM in "env" must not contain a null byte/,
      ],
      [{ binary: "determinalism-no-such-agent" }, /Cannot find the executable/],
      [{ prompt: " " }, /"prompt" must not be empty/],
      [{ args: 5 as never }, /"args" must be a list of strings/],
      [{ model: scenario([write("a", ""), reply("DONE")]) }, /has no native tool for "write"/],
      [{ checkpoints: { ran: () => {} } }, /the model has no checkpoint "ran"/],
      [
        {
          model: scenario([checkpoint("ran"), reply("DONE")]),
          checkpoints: { ran: true as never },
        },
        /the handler for "ran" must be a function/,
      ],
    ];
    for (const [extra, message] of cases) {
      const options = { model, prompt: "Go", binary: probe, artifactsDir, ...extra };
      await assert.rejects(codex.open(options), (error) => {
        assert.ok(error instanceof SetupError, String(error));
        assert.match(error.message, message);
        assert.doesNotMatch(error.message, /must-not-leak/);
        return true;
      });
    }
    assert.deepEqual(await readdir(artifactsDir), []);
    assert.equal(existsSync(join(dir, "started")), false);
    // The probe works: without an error, it is started.
    track(t, await codex.open({ model, prompt: "Go", binary: probe }));
    assert.equal(existsSync(join(dir, "started")), true);
  });
});
