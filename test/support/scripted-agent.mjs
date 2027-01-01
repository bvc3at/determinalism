#!/usr/bin/env node
// Stands in for Codex in tests of failures that the real CLI does not produce on demand.
// SCRIPTED_AGENT selects the behavior. The default is a correct run. SCRIPTED_AGENT_PROMPT replaces the
// prompt of the `codex exec` command line.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const mode = process.env.SCRIPTED_AGENT ?? "correct";
/** A process that the library leaves behind ends by itself. Longer than any cleanup in the tests. */
const LEFTOVER_MS = 60_000;

if (process.argv.includes("--version")) {
  if (mode === "broken-version") {
    const command = `setTimeout(() => {}, ${LEFTOVER_MS})`;
    const child = spawn(process.execPath, ["-e", command], { detached: true, stdio: "ignore" });
    writeFileSync(process.env.SCRIPTED_AGENT_PID_FILE, String(child.pid));
    console.error("no version here");
    process.exit(1);
  }
  console.log("scripted-agent 1.0.0");
  process.exit(0);
}

const config = readFileSync(join(process.env.CODEX_HOME, "config.toml"), "utf8");
const endpoint = `${/^base_url = "(.+)"$/m.exec(config)[1]}/responses`;
const prompt = process.env.SCRIPTED_AGENT_PROMPT ?? process.argv.at(-1);
const lastMessageFlag = process.argv.indexOf("--output-last-message");

const sessions = join(process.env.CODEX_HOME, "sessions");
mkdirSync(sessions, { recursive: true });
writeFileSync(join(sessions, "rollout-test.jsonl"), `${JSON.stringify({ mode, pid: process.pid })}\n`);
writeFileSync("environment.json", JSON.stringify(process.env));

const user = (content) => ({ role: "user", content });
const tools = [{ type: "function", name: "exec_command", parameters: {} }];

async function send(input, offered = tools) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${process.env.DETERMINALISM_API_KEY}`,
    },
    body: JSON.stringify({ model: "scripted", input, tools: offered }),
  });
  const body = await response.json();
  if (!response.ok) {
    console.error(`model error ${response.status}: ${body.error.message}`);
    process.exit(1);
  }
  return body.output;
}

if (mode === "hang") {
  // Neither the agent nor its command reacts to SIGTERM, and the command has its own session.
  process.on("SIGTERM", () => {});
  const command = `process.on('SIGTERM', () => {}); setTimeout(() => {}, ${LEFTOVER_MS})`;
  const child = spawn(process.execPath, ["-e", command], { detached: true, stdio: "inherit" });
  writeFileSync("pids.json", JSON.stringify([process.pid, child.pid]));
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}
// Goes on after the first signal at the time limit.
if (mode === "ignores-sigterm") process.on("SIGTERM", () => {});
if (mode === "blocks-file") {
  // A directory in its place makes it impossible to write the file.
  rmSync(process.env.SCRIPTED_AGENT_BLOCKED_FILE, { force: true });
  mkdirSync(process.env.SCRIPTED_AGENT_BLOCKED_FILE);
}
if (mode === "background") {
  await send([user("Generate a concise, single-line task title.\n\nUser prompt:\nGo")], []);
}
if (mode === "stranger") await send([user("Who are you?")], []);

const [call] = (await send([user(prompt)])).filter((item) => item.type === "function_call");
if (mode === "duplicate") await send([user(prompt)]);
if (mode === "stops-early") process.exit(0);
if (mode === "leaves-process") {
  // The parent of this process exits first, so only its working directory and its environment link it to the run.
  const command = `setTimeout(() => {}, ${LEFTOVER_MS})`;
  const child = spawn(process.execPath, ["-e", command], { detached: true, stdio: "ignore" });
  child.unref();
  writeFileSync("pids.json", JSON.stringify([child.pid]));
}

const result = {
  type: "function_call_output",
  call_id: mode === "wrong-id" ? "call_other" : call.call_id,
  output: `Process exited with code 0\nOutput:\n${mode === "wrong-output" ? "nothing" : "PROOF"}`,
};
const output = await send([user(prompt), call, result]);
const text = output.find((item) => item.type === "message").content[0].text;
if (lastMessageFlag !== -1) {
  const lastMessage = process.argv[lastMessageFlag + 1];
  writeFileSync(lastMessage, mode === "wrong-message" ? "Something else" : text);
}
if (mode === "fails-late") process.exit(3);
