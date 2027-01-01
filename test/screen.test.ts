// Reads screens in the shapes that Codex 0.180.0 and Claude Code 2.1.358 draw.
import assert from "node:assert/strict";
import { test } from "node:test";
import { claudeProfile } from "../src/agents/claude.ts";
import { codexProfile } from "../src/agents/codex.ts";
import type { AgentProfile } from "../src/agents/profile.ts";
import { endOfPrompt, includesText, linesOf, showsEndOf } from "../src/screen.ts";

const RULE = "─".repeat(60);
const CLAUDE_INPUT = `${RULE}\n❯\n${RULE}\n  ⏸ manual mode on · ? for shortcuts`;
const CODEX_INPUT =
  "› Ask Codex to do anything\n\n  determinalism default · /workspace · Scripted session\n  ? for shortcuts";
const claude = `
 ▐▛███▛█   Claude Code v2.1.358
 ▝▝   ▝▝   /workspace
❯ Check the status
  Ran 1 shell command
⏺ DONE
✻ Cogitated for 1s
${CLAUDE_INPUT}`;
const codex = `
  >_ OpenAI Codex (v0.180.0)
     /workspace

› Check the status

▸ Worked for <1s • 09:18

• DONE

${CODEX_INPUT}`;
const claudeQuestion = `
❯ Check the status
  ⎿  $ touch proof.txt
${RULE}
 Bash command
 touch proof.txt
 Do you want to proceed?
 ❯ 1. Yes
   2. No
 tab to amend · esc to cancel`;
const codexQuestion = `
› Check the status

  Would you like to run the following command?

  Reason: Scripted command

  $ touch proof.txt

› 1. Yes, proceed (y)
  2. No, and tell Codex what to do differently (esc)`;

/** The text that counts as the output of the agent. */
function output({ terminal }: AgentProfile, screen: string, prompt: string): string | undefined {
  const lines = linesOf(screen);
  const conversation = lines.slice(0, terminal.findInput(lines));
  const end = endOfPrompt(conversation, prompt, terminal.promptSign);
  return end === undefined ? undefined : conversation.slice(end).join("\n").trim();
}

const screens: [AgentProfile, string, string, string][] = [
  [claudeProfile, claude, claudeQuestion, "Ran 1 shell command\n⏺ DONE\n✻ Cogitated for 1s"],
  [codexProfile, codex, codexQuestion, "▸ Worked for <1s • 09:18\n\n• DONE"],
];
for (const [profile, screen, question, expected] of screens) {
  const { terminal, name } = profile;

  test(`${name}: the output is the text between the prompt and the input area`, () => {
    assert.equal(output(profile, screen, "Check the status"), expected);
    assert.ok(terminal.isReady(linesOf(screen)));
    assert.equal(terminal.findPermission(screen), undefined);
  });

  test(`${name}: a prompt in the input area is not yet submitted`, () => {
    const sign = terminal.promptSign;
    const typed = screen
      .replace(`${sign} Check the status`, "")
      .replace(/^(❯|› Ask Codex to do anything)$/m, `${sign} Check the status`);
    assert.equal(output(profile, typed, "Check the status"), undefined);
    const lines = linesOf(typed);
    const input = lines.slice(terminal.findInput(lines)).join("\n");
    assert.ok(showsEndOf("Check the status", input));
    assert.ok(!showsEndOf("Something else", input));
  });

  test(`${name}: a question replaces the input area`, () => {
    assert.equal(terminal.findInput(linesOf(question)), undefined);
    assert.match(terminal.findPermission(question) ?? "", /^ +(Do|Would) you .*1\. Yes/s);
    assert.match(output(profile, question, "Check the status") ?? "", /touch proof\.txt.*2\. No/s);
  });

  test(`${name}: a question can wrap in a narrow terminal`, () => {
    const wrapped = question.replace(/ (command|proceed)\?$/m, "\n $1?");
    assert.match(wrapped, /^ +(Do you want to|Would you like to run the following)$/m);
    assert.match(terminal.findPermission(wrapped) ?? "", /^ +(Do|Would) you .*1\. Yes/s);
    assert.equal(terminal.findInput(linesOf(wrapped)), undefined);
  });

  test(`${name}: a question starts below a prompt with the same words`, () => {
    const words = /^ +((?:Do|Would) you \w+ to) /m.exec(question)![1]!;
    const asked = question.replace("Check the status", `Check:\n  ${words} see\n  the status`);
    assert.equal(terminal.findPermission(asked), terminal.findPermission(question));
  });

  test(`${name}: a question that the reply quotes is not open`, () => {
    const dialog = question.slice(question.search(/^ +(Do|Would) you /m)).replace(/^/gm, "  ");
    const quoted = screen.replace("DONE", `DONE\n${dialog}`);
    assert.match(quoted, /^ {3,}(Do|Would) you .*^ {2,}[❯›] 1\. Yes/ms);
    assert.equal(terminal.findPermission(quoted), undefined);
    assert.ok(terminal.isReady(linesOf(quoted)));
    const input = (text: string) => linesOf(text).slice(terminal.findInput(linesOf(text)));
    assert.deepEqual(input(quoted), input(screen));
  });
}

test("a question of Claude Code can name a file with a question mark", () => {
  const question = claudeQuestion.replace("proceed?", "create what?.md?");
  assert.match(
    claudeProfile.terminal.findPermission(question) ?? "",
    /^ Do you want to create what\?\.md\?\n/,
  );
});

test("a command in a question of Codex can have the words of a question", () => {
  const question = codexQuestion.replace("touch proof.txt", "cat <<END\n  Would you like to go\n  END");
  assert.match(
    codexProfile.terminal.findPermission(question) ?? "",
    /^ {2}Would you like to run .*1\. Yes/s,
  );
});

test("Codex is not ready before it shows its model", () => {
  const { isReady } = codexProfile.terminal;
  const starting = codex.replace(/^ {2}determinalism default.*\n/m, "");
  assert.ok(!isReady(linesOf(starting)));
  assert.ok(!isReady(linesOf(starting.replace("/workspace", "/tmp/determinalism default · x"))));
});

/** What remains of a conversation after the prompt. */
function after(conversation: string, prompt: string, sign = "›"): string | undefined {
  const lines = linesOf(conversation);
  const end = endOfPrompt(lines, prompt, sign);
  return end === undefined ? undefined : lines.slice(end).join("\n");
}

test("a prompt is found although the terminal wraps it", () => {
  const prompt =
    "A prompt (with [special] characters?) and averyveryverylongword\n\nin 2 paragraphs $1.";
  const wrapped =
    "  Header\n› A prompt (with [special]\n  characters?) and averyvery\n  verylongword\n\n  in 2 paragraphs $1.\nOutput";
  assert.equal(after(wrapped, prompt), "Output");
});

test("a prompt is found although the agent draws it as Markdown", () => {
  const prompt = "# Title\n\n- **item** `code`\n```ts\nlet é = 1;\n```\nHi 👩‍🚀 日本語";
  const drawn = "  Header\n› Title\n\n  • item code\n\n  let é = 1;\n\n  Hi 👩 日本語\n\n• DONE";
  assert.equal(after(drawn, prompt), "\n• DONE");
});

test("a row of symbols at the end of a prompt is not output", () => {
  assert.equal(after("› Go\n  !!!\n\n• Done", "Go\n!!!"), "\n• Done");
  assert.equal(after("› Go\n\n  🎉\n\n• 🎉", "Go\n\n🎉"), "\n• 🎉");
});

test("a reply of symbols can repeat the end of the prompt", () => {
  assert.equal(after("› Go\n  !!!\n\n• ✅\n  !!!", "Go\n!!!"), "\n• ✅\n  !!!");
  assert.equal(after("› Go\n  !!!\n\n  !!!", "Go\n!!!"), "\n  !!!");
});

test("the first occurrence of a prompt counts, and only behind the prompt sign", () => {
  assert.equal(after("  Got to Go\n› Go\n\n• Going: Go\n› Go again", "Go"), "\n• Going: Go\n› Go again");
  assert.equal(after("  Header\n• Go", "Go"), undefined);
  assert.equal(after("› 1. Yes\n  2. No", "Go"), undefined);
});

test("the end of a long prompt is found after its start left the screen", () => {
  const lines = Array.from({ length: 40 }, (_, index) => `Line ${index + 1} of the prompt`);
  const prompt = lines.join("\n");
  assert.equal(
    after(`${lines.slice(25).join("\n")}\n\n• Line 3 of the output`, prompt),
    "\n• Line 3 of the output",
  );
  assert.equal(after("• Some output\n• More", prompt), undefined);
});

for (const sign of ["•", "⏺", "●"]) {
  test(`a reply that starts with ${sign} is not the rest of a prompt that left the screen`, () => {
    const prompt = "Please say DONE";
    assert.equal(after(`${sign} DONE`, prompt), undefined);
    assert.equal(after(`\n${sign} DONE\n\nMore`, prompt), undefined);
    // The prompt wraps, and only its last row is still there.
    assert.equal(after(`  say DONE\n\n${sign} DONE`, prompt), `\n${sign} DONE`);
    assert.equal(after(`› Please say\n  DONE\n\n${sign} DONE`, prompt), `\n${sign} DONE`);
    // The agent does not draw the language of a code block, and the reply has the same word.
    assert.equal(after(`› Say\n\n${sign} DONE`, "Say\n```DONE\n```"), `\n${sign} DONE`);
  });
}

test("Claude Code is busy only when its status says so, also when the status wraps", () => {
  const { isBusy } = claudeProfile.terminal;
  const withStatus = (status: string) => linesOf(claude.replace("? for shortcuts", status));
  assert.ok(!isBusy(linesOf(claude)));
  for (const status of [
    "esc to interrupt",
    "esc to\n  interrupt",
    "esc\n  to interrupt · ← for agents",
  ]) {
    assert.ok(isBusy(withStatus(status)), status);
    assert.ok(!isBusy(linesOf(claude.replace("DONE", status))), `reply: ${status}`);
    assert.ok(!isBusy(linesOf(claude.replace("\n❯\n", `\n❯ ${status}\n`))), `input: ${status}`);
  }
  // The end of a typed prompt and the status do not belong together.
  assert.ok(!isBusy(linesOf(claude.replace("\n❯\n", "\n❯ Press esc to\n").replace("⏸", "interrupt"))));
});

test("text matches across wrapped lines, and expressions match the lines as they are", () => {
  assert.ok(includesText("• All tests\n  passed", "All tests passed"));
  assert.ok(!includesText("• MUN\n  DONE", "MUNDONE"));
  assert.ok(!includesText("Done", "DONE"));
  const expression = /^• (All|No)/gm;
  assert.ok(includesText("x\n• All", expression));
  assert.ok(includesText("x\n• All", expression));
  assert.ok(!includesText("x • All", expression));
});
