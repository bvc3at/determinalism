#!/usr/bin/env node
// Stands in for the Codex TUI in tests of the terminal driver. It draws the same parts of the screen:
// earlier output, the prompt sign, the input area, and a status line with the title of the session.
// SCRIPTED_TUI selects the behavior. The default is a correct run.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

if (process.argv.includes("--version")) {
  console.log("scripted-tui 1.0.0");
  process.exit(0);
}

/** Like the real CLI, it continues or copies a conversation only by its ID. */
const [command, sourceId] = process.argv.slice(2);
const isResumed = command === "resume";
const isFork = command === "fork";
// A mode that starts with "fork-" changes only the process that forks.
const chosen = process.env.SCRIPTED_TUI ?? "correct";
const mode = chosen.startsWith("fork-") ? (isFork ? chosen.slice(5) : "correct") : chosen;
const config = readFileSync(join(process.env.CODEX_HOME, "config.toml"), "utf8");
const setting = process.argv.find((arg) => arg.startsWith("model_providers.determinalism.base_url="));
const baseUrl = setting ? JSON.parse(setting.slice(setting.indexOf("=") + 1)) : undefined;
const endpoint = `${baseUrl ?? /^base_url = "(.+)"$/m.exec(config)[1]}/responses`;
writeFileSync("environment.json", JSON.stringify(process.env));
writeFileSync("arguments.json", JSON.stringify(process.argv.slice(2)));
writeFileSync("pid.json", JSON.stringify(process.pid));
appendFileSync(
  "processes.jsonl",
  `${JSON.stringify({ pid: process.pid, args: process.argv.slice(2), sourceIsSaved: existsSync("saved.txt") })}\n`,
);

const fileOf = (id) => join(process.env.CODEX_HOME, `${id}.json`);
const sessions = join(process.env.CODEX_HOME, "sessions");
const isContinued = isResumed || isFork;
if (isContinued && (mode === "cannot-resume" || !existsSync(fileOf(sourceId)))) {
  console.log(`No conversation with the ID ${sourceId}`);
  process.exit(4);
}
// Like an agent that gets the right ID and still copies another conversation.
const other =
  mode === "copies-another" &&
  readdirSync(process.env.CODEX_HOME).find(
    (name) => /^[\w-]{36}\.json$/.test(name) && name !== `${sourceId}.json`,
  );
const source = other ? join(process.env.CODEX_HOME, other) : fileOf(sourceId);
const saved =
  isContinued && !["resumes-fresh", "starts-fresh"].includes(mode)
    ? JSON.parse(readFileSync(source, "utf8"))
    : undefined;
const keepsId = isResumed ? mode !== "resumes-copy" : mode === "keeps-id";
// An agent can also give the same new ID to every fork.
const newId = mode === "shares-id" ? "00000000-0000-4000-8000-000000000001" : randomUUID();
const id = saved && keepsId ? sourceId : newId;

// The banner has the words that the tests also expect as new output.
const conversation = saved?.conversation ?? ["  Scripted TUI. An earlier session ended with ALL-DONE."];
/** What the agent sends to the model again in every request. */
const history = saved?.history ?? [];
// The history without its last turn, as from a transcript that was not complete.
if (mode === "misses-turn") history.splice(history.findLastIndex(({ role }) => role === "user"));
let turn = saved?.turn ?? 0;
let isBusy = false;
let input = "";
let status = "  ? for shortcuts";
let question;

function draw() {
  // Like Codex, the sign of a reply and the space behind it are dim. Only a reply that looks like progress needs that.
  const styled = conversation.map((line) => line.replace(/^• (?=.*esc to int)/, "\x1b[2m• \x1b[22m"));
  const lines = [...styled, ""];
  if (isBusy && !question) {
    const progress = "• Working (0s • esc to interrupt)";
    const { columns } = process.stdout;
    const row = progress.length > columns ? `${progress.slice(0, columns - 1)}…` : progress;
    // Like Codex, in dim text after the sign.
    lines.push(`•\x1b[2m${row.slice(1)}\x1b[22m`, "");
  }
  if (question) lines.push(...question);
  else
    lines.push(
      ...`› ${input || "Ask anything"}`.split("\n").map((line, i) => (i === 0 ? line : `  ${line}`)),
      "",
      status,
    );
  process.stdout.write(
    `\x1b[?2026h\x1b[H\x1b[2J${lines.slice(-process.stdout.rows).join("\r\n")}\x1b[?2026l`,
  );
}

const commands = [{ type: "function", name: "exec_command", parameters: {} }];

async function send(messages, tools = commands, threadId = id) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${process.env.DETERMINALISM_API_KEY}`,
    },
    body: JSON.stringify({
      model: "scripted",
      input: messages,
      tools,
      ...(mode !== "sends-no-id" && {
        client_metadata: { thread_id: mode === "sends-option" ? "--last" : threadId },
      }),
    }),
  });
  const body = await response.json();
  responseId = body.id;
  if (!response.ok) throw new Error(`model error ${response.status}: ${body.error.message}`);
  return body.output;
}

const user = (content) => ({ role: "user", content });
let answer;
/** ID of the last response of the model. */
let responseId;

/** Writes the last turn to the transcript. */
async function save() {
  if (mode === "never-saves") return;
  const line = JSON.stringify({ type: "turn", id, turn, responseId });
  const file = join(sessions, `rollout-${id}.jsonl`);
  mkdirSync(sessions, { recursive: true });
  // The first turn is saved at once, so that only the last reply can be missing later.
  if (mode === "saves-late" && turn > 1) {
    await delay(500);
    // A line that is not complete.
    appendFileSync(file, line);
    await delay(1_000);
    writeFileSync("saved.txt", "");
    appendFileSync(file, "\n");
  } else appendFileSync(file, `${line}\n`);
}

async function submit(prompt) {
  turn += 1;
  if (mode === "folds-late" && turn > 1) {
    // Like Codex, it replaces the commands above the last reply, here only after the next prompt.
    conversation[conversation.findLastIndex((line) => line.startsWith("  ▸ Ran "))] = "▸ Worked for 1s";
    draw();
    await delay(600);
  }
  if (mode === "ignores-enter" || (mode === "ignores-second-enter" && turn > 1)) return;
  input = "";
  // Real agents add a message to the turn that still runs.
  if (isBusy) writeFileSync("steered.txt", prompt);
  // The echo arrives later than the empty input area, and it is wrapped by the terminal width.
  draw();
  await delay(150);
  conversation.push("", ...`› ${prompt}`.split("\n").map((line, i) => (i === 0 ? line : `  ${line}`)));
  isBusy = true;
  draw();
  if (mode === "crashes" || (mode === "crashes-later" && turn > 1)) process.exit(7);
  const title = `Generate a concise, single-line task title.\n\nUser prompt:\n${prompt}`;
  const nameSession = async () => {
    const [item] = await send([user(title)], [], randomUUID());
    status = `  determinalism default · ${JSON.parse(item.content[0].text).title} ALL-DONE`;
  };
  // Real agents do not wait for the title, so it can arrive while a question is open.
  if (mode === "late-title") delay(600).then(nameSession).then(draw);
  else await nameSession();
  if (mode === "forgets") history.length = 0;
  // The first request of the conversation once more, as after a lost connection.
  if (mode === "replays" && turn > 1) await send(history.slice(0, 1));
  history.push(user(prompt));
  for (;;) {
    const answered = await send(history);
    const call = answered.find(({ type }) => type === "function_call");
    if (!call) {
      const [message] = answered.filter(({ type }) => type === "message");
      history.push(message);
      if (mode !== "instant") await delay(150);
      conversation.push("", `• ${message.content[0].text}`);
      // Codex can end its output with an indented line of its own.
      if (mode === "folds-late") conversation.push("", "  └ Tip: Ask for help");
      draw();
      if (["finishes-late", "looks-idle"].includes(mode)) await delay(600);
      writeFileSync(fileOf(id), JSON.stringify({ conversation, history, turn }));
      void save();
      isBusy = false;
      draw();
      return;
    }
    const output = await run(call);
    if (output === undefined) return;
    history.push(call, { type: "function_call_output", call_id: call.call_id, output });
  }
}

/** Runs a call of the model. Returns its result, or undefined when the turn ends here. */
async function run(call) {
  const { cmd } = JSON.parse(call.arguments);
  if (config.includes('"on-request"')) {
    question = [
      "  Would you like to run the following command?",
      `  $ ${cmd}`,
      "",
      "› 1. Yes, proceed (y)",
      "  2. No (esc)",
    ];
    // Real agents ignore keys for a moment after the question appears.
    const listensAt = Date.now() + (mode === "late-title" ? 1_500 : 250);
    draw();
    if (mode.startsWith("asks-again")) {
      // The first key has no effect, except that the agent draws its question again.
      await new Promise((resolve) => (answer = resolve));
      const again = question.toSpliced(1, 0, "  Reason: Scripted command");
      if (mode === "asks-again-later") {
        question = undefined;
        answer = () => {};
        draw();
        await delay(600);
      }
      question = again;
      draw();
    }
    const approved = await new Promise(
      (resolve) => (answer = (key) => Date.now() > listensAt && resolve(key === "\r")),
    );
    question = undefined;
    answer = undefined;
    if (!approved) {
      conversation.push("", "■ Conversation interrupted");
      isBusy = false;
      draw();
      return undefined;
    }
  }
  if (mode === "hangs") {
    conversation.push("• Running");
    draw();
    return undefined;
  }
  if (mode === "looks-idle") {
    // Without its progress, while the command still runs. The test ends the command with a file.
    isBusy = false;
    conversation.push("", "• Running");
    draw();
    for (let i = 0; i < 600 && !existsSync("continue.txt"); i += 1) await delay(50);
    isBusy = true;
    draw();
  }
  if (mode === "folds-late") conversation.push("", `  ▸ Ran ${cmd}`);
  writeFileSync("ran.txt", cmd);
  const output = mode === "wrong-output" ? "nothing" : "PROOF";
  return `Process exited with code 0\nOutput:\n${output}`;
}

/** The text of a bracketed paste. Undefined for other input. */
function pasted(data) {
  const [start, end] = ["\x1b[200~", "\x1b[201~"];
  const from = data.indexOf(start);
  const to = data.indexOf(end, from + start.length);
  return from === -1 || to === -1 ? undefined : data.slice(from + start.length, to);
}

function receive(data) {
  const paste = pasted(data);
  if (answer) answer(data);
  else if (paste !== undefined) {
    input = paste.replaceAll("\r", "\n");
    draw();
  } else if (data === "\x03") {
    if (!mode.startsWith("ignores-quit")) process.exit(mode === "fails-on-quit" ? 5 : 0);
  } else if (data === "\r" && input !== "") {
    submit(input).catch((error) => {
      isBusy = false;
      conversation.push("", `■ ${error.message}`);
      draw();
    });
  }
}

// Only the recording keeps this line, because the TUI clears the screen. It tells the processes apart.
console.log(`Process ${process.pid} starts`);
process.stdin.setRawMode(true).setEncoding("utf8");
if (mode !== "never-reads") process.stdin.on("data", receive);
process.stdout.on("resize", draw);
process.stdout.write("\x1b[?1049h\x1b[?2004h");
if (mode === "ends-at-once") {
  console.log("no terminal for you");
  process.exit(3);
}
if (mode === "helps") {
  // A helper in its own session that works in the workspace, such as a language server.
  const { pid } = spawn("sleep", ["120"], { detached: true, stdio: "ignore" });
  appendFileSync("helpers.jsonl", `${pid}\n`);
}
if (mode.endsWith("detaches")) {
  // A command in its own session that also left the workspace.
  const { pid } = spawn("sleep", ["120"], { cwd: "/", detached: true, stdio: "ignore" });
  writeFileSync("command.json", JSON.stringify(pid));
}
draw();
// Without a reader, only a timer keeps the process alive.
if (mode === "never-reads") setInterval(() => {}, 1_000);
if (mode !== "never-ready" && !(mode === "stuck-after-resume" && isResumed)) {
  await delay(Number(process.env.READY_MS ?? 200));
  status = "  determinalism default · /workspace";
  draw();
}
