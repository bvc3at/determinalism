// A session with a scripted agent that can fork. The prompt and the reply are the same everywhere, so only the history and
// the ID of a conversation can tell two of them apart.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { codex, conversation, reply, shell, turn } from "determinalism";
import {
  openTerminal,
  type Terminal,
  type TerminalOptions,
  type TerminalResult,
} from "determinalism/terminal";

export const binary = fileURLToPath(new URL("scripted-tui.mjs", import.meta.url));
export const go = turn(shell("printf PROOF", { expect: "PROOF" }), reply("ALL-DONE"));

/** Opens a session with three turns and plays the first one. */
export async function open(
  t: TestContext,
  mode = "correct",
  options: Partial<TerminalOptions> = {},
): Promise<Terminal> {
  const terminal = await openTerminal(codex, {
    model: conversation(go, go, go),
    binary,
    env: { SCRIPTED_TUI: mode },
    ...options,
  });
  t.after(async () => {
    await terminal.close();
    await rm(terminal.artifacts.dir, { recursive: true, force: true });
  });
  await play(terminal);
  return terminal;
}

export async function play(terminal: Terminal): Promise<void> {
  await terminal.send("Go");
  await terminal.expect("ALL-DONE");
}

export async function failure(call: Promise<unknown>): Promise<Error> {
  const error = await call.then(
    () => assert.fail("The call must fail."),
    (reason: unknown) => reason,
  );
  assert.ok(error instanceof Error, String(error));
  return error;
}

export const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
};

export async function assertGone(pid: number, waitMs = 2_000): Promise<void> {
  assert.ok(Number.isInteger(pid) && pid > 1, String(pid));
  for (const end = performance.now() + waitMs; isAlive(pid); await delay(25)) {
    assert.ok(performance.now() < end, `Process ${pid} is still there.`);
  }
}

interface Start {
  pid: number;
  args: string[];
  sourceIsSaved: boolean;
}

export const linesIn = <T>(directory: string, name: string): T[] =>
  readFileSync(join(directory, name), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
/** Every process of the scripted agent in a workspace, in order. */
export const startsIn = (directory: string) => linesIn<Start>(directory, "processes.jsonl");
export const codes = ({ issues }: Pick<TerminalResult, "issues">) => issues.map(({ code }) => code);
/** The conversations that sent the requests for steps. */
export const idsOf = (terminal: Terminal) => [
  ...new Set(
    terminal
      .journal()
      .filter(({ outcome }) => outcome.kind === "step")
      .map(({ conversationId }) => conversationId),
  ),
];
