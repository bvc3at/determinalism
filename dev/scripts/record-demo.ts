// Records the terminal scenes of the website with the real agents. Needs codex and claude on PATH.
// The website shows only what this script saved, so its commands and messages are never written by hand.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, hostname, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { type Agent, claude, codex, reply, scenario, shell } from "determinalism";
import { openTerminal, ScreenError } from "determinalism/terminal";

// The default temp directory of macOS has a long name that identifies the user.
process.env.TMPDIR = "/tmp";

const output = fileURLToPath(new URL("../../site/src/demo", import.meta.url));
const PROMPT = "Note the phase of the moon";
const REPLY = "The moon is on file.";
/** The size of the player on the website. The longest path must fit in one line, see `withoutHome()`. */
const SIZE = { cols: 96, rows: 20 };
/** Time to look at the first screen, at a question and at the last screen. */
const HOLD_MS = 1_200;

const agents: Record<string, { name: string; agent: Agent }> = {
  claude: { name: "Claude Code", agent: claude },
  codex: { name: "Codex", agent: codex },
};

interface Scene {
  expected: string;
  /** What the test does after `send()`. */
  reaction: ["expect", string] | ["deny"];
  permissions: "scenario" | "ask";
  issues: string[];
}

const scenes: Record<string, Scene> = {
  pass: { expected: "Full moon", reaction: ["expect", REPLY], permissions: "scenario", issues: [] },
  wrong: {
    expected: "New moon",
    reaction: ["expect", REPLY],
    permissions: "scenario",
    issues: ["unexpected-result", "missing-step"],
  },
  deny: {
    expected: "Full moon",
    reaction: ["deny"],
    permissions: "ask",
    issues: ["missing-step"],
  },
};

/**
 * Starts the agent in ~/dev/determinalism, as a user would, and not in the temporary workspace. The home
 * directory is the one of the sandbox. The agent must trust the new path as it trusts the old one.
 */
const launcher = (name: string) => `#!/bin/sh
if [ "$1" = --version ]; then exec ${name} "$@"; fi
workspace=$(pwd -P)
project=$HOME/dev/determinalism
mkdir -p "$HOME/dev"
mv "$workspace" "$project"
ln -s "$project" "$workspace"
for file in "$HOME/.claude/.claude.json" "$HOME/.codex/config.toml"; do
  if [ -f "$file" ]; then
    sed "s|$workspace|$project|" "$file" > "$file.new"
    mv "$file.new" "$file"
  fi
done
cd "$project"
exec ${name} "$@"
`;

async function record(id: string, agentId: string, binaries: string) {
  const scene = scenes[id]!;
  const { name, agent } = agents[agentId]!;
  const model = scenario([
    shell("echo 'Full moon' > moon.md"),
    shell("cat moon.md", { expect: scene.expected }),
    reply(REPLY),
  ]);
  const terminal = await openTerminal(agent, {
    model,
    permissions: scene.permissions,
    binary: join(binaries, agentId),
    ...SIZE,
  });
  // The clock of the recording started about 10 ms earlier than this one.
  const clock = performance.now();
  const now = () => (performance.now() - clock) / 1000;
  let start = 0;
  let end = 0;
  /** When it was clear how the test ends. The website shows the result at this moment. */
  let verdict = 0;
  try {
    await terminal.ready();
    // Claude Code moves its logo for a moment after the start.
    await delay(HOLD_MS);
    start = now();
    await delay(HOLD_MS / 2);
    await terminal.send(PROMPT);
    if (scene.reaction[0] === "deny") {
      await terminal.expect(/Do you want to|Would you like to/);
      await delay(HOLD_MS);
      await terminal.deny();
      verdict = now();
    } else if (scene.issues.length === 0) {
      await terminal.expect(scene.reaction[1]);
      verdict = now();
    } else {
      const answer = terminal.expect(scene.reaction[1], { timeoutMs: 6_000 });
      // The test waits until its time is over, but the model rejects the request long before.
      while (verdict === 0 && now() < 60) {
        if (terminal.journal().some(({ outcome }) => outcome.kind === "rejected")) verdict = now();
        await delay(5);
      }
      await assert.rejects(answer, ScreenError);
    }
    await delay(HOLD_MS);
    end = now();
  } finally {
    await terminal.close();
  }
  const result = await terminal.close();
  // An agent can repeat a rejected request, and that is one more issue.
  const codes = new Set<string>(
    result.issues.map(({ code }) => code).filter((code) => code !== "duplicate-step"),
  );
  assert.deepEqual([...codes], scene.issues, `${id}, ${name}`);

  const recording = await readFile(result.artifacts.recording, "utf8");
  const cast = withoutHome(cut(recording, start, verdict, end));
  const screen = withoutHome((await readFile(result.artifacts.screen, "utf8")).trimEnd());
  await rm(result.artifacts.dir, { recursive: true, force: true });
  const summary = { name, version: result.version, issues: result.issues, screen };
  for (const secret of [userInfo().username, homedir(), hostname(), "determinalism-"]) {
    const text = cast + JSON.stringify(summary);
    const index = text.indexOf(secret);
    assert.equal(index, -1, `${id}, ${name}: ${text.slice(Math.max(0, index - 100), index + 60)}`);
  }
  await writeFile(join(output, `${id}-${agentId}.cast`), cast);
  return { steps: model.steps, summary };
}

/**
 * Keeps the part between two times in seconds, and marks the time of the verdict. The start of the agent
 * becomes the first frame, and its end, which clears the screen, is left out.
 */
function cut(cast: string, start: number, verdict: number, end: number): string {
  const [header, ...lines] = cast.trim().split("\n");
  const events = lines
    .map((line) => JSON.parse(line) as [number, string, string])
    .concat([[verdict, "m", "verdict"]])
    .toSorted(([a], [b]) => a - b)
    .filter(([time]) => time < end)
    .map(([time, ...event]) => [Math.max(0, Number((time - start).toFixed(3))), ...event]);
  return `${[header, ...events.map((event) => JSON.stringify(event))].join("\n")}\n`;
}

/** Claude Code shows the absolute path in one question. A user would see a home directory there too. */
function withoutHome(text: string): string {
  return text.replace(/(\/private)?\/tmp\/determinalism-\w+\/home\//g, "~/");
}

const binaries = await mkdtemp(join(tmpdir(), "record-demo-"));
try {
  for (const name of Object.keys(agents)) {
    await writeFile(join(binaries, name), launcher(name));
    await chmod(join(binaries, name), 0o755);
  }
  await rm(output, { recursive: true, force: true });
  await mkdir(output, { recursive: true });
  const saved = await Promise.all(
    Object.entries(scenes).map(async ([id, { permissions, reaction }]) => {
      const takes = await Promise.all(
        Object.keys(agents).map(
          async (agentId) => [agentId, await record(id, agentId, binaries)] as const,
        ),
      );
      const { steps } = takes[0]![1];
      const recordings = Object.fromEntries(takes.map(([agentId, { summary }]) => [agentId, summary]));
      return [id, { permissions, steps, test: [["send", PROMPT], reaction], recordings }];
    }),
  );
  await writeFile(
    join(output, "scenes.json"),
    `${JSON.stringify(Object.fromEntries(saved), null, 2)}\n`,
  );
} finally {
  await rm(binaries, { recursive: true, force: true });
}
