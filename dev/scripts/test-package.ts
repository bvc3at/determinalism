// Installs the packed package in an empty project and uses it as a reader of the README would.
// Needs the npm registry for the dependencies, but no agent CLI.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const bin = join(root, "node_modules/.bin");
const temporary = await mkdtemp(join(await realpath(tmpdir()), "determinalism-package-"));

function run(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return execFileSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
}

function step(message: string): void {
  console.log(`- ${message}`);
}

try {
  // `npm pack` also builds the package, because it runs the "prepare" script.
  run("npm", ["pack", "--silent", "--pack-destination", temporary], root);
  const { name, version } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const tarball = join(temporary, `${name}-${version}.tgz`);

  step("the tarball has the expected files");
  const files = run("tar", ["-tzf", tarball], temporary).trim().split("\n");
  for (const file of ["LICENSE", "README.md", "package.json", "dist/index.js", "dist/index.d.ts"]) {
    assert.ok(files.includes(`package/${file}`), `${file} is missing`);
  }
  const unexpected = files.filter(
    (file) => !/^package\/(dist\/|LICENSE$|README\.md$|package\.json$)/.test(file),
  );
  assert.deepEqual(unexpected, []);

  step("the manifest matches the files");
  run(join(bin, "publint"), ["run", tarball, "--strict"], root);

  step("the package installs in an empty project");
  const project = join(temporary, "project");
  await mkdir(project);
  await writeFile(join(project, "package.json"), JSON.stringify({ private: true, type: "module" }));
  run("npm", ["install", "--no-audit", "--no-fund", "--silent", tarball], project);

  step("the types need no other package");
  // Checks the declarations too, because skipLibCheck is off. A user may not have @types/node.
  await writeFile(
    join(project, "types.ts"),
    `import * as api from "${name}";
import {
  type Checkpoint, checkpoint, codex, conversation, type History, type HistoryExpectation, type Model, reply,
  type Session, shell, turn,
} from "${name}";
export const names: string[] = Object.keys(api);
const again = turn(shell("ls"), reply("DONE"));
export const model: Model = conversation(again, again);
export const announce = (session: Session): void => session.expectPrompt("Again");
const history: HistoryExpectation = { includes: ["DONE"], excludes: ["OTHER"] };
export const change = (session: Session): void => session.expectPrompt("Again", { history });
export const ids = (session: Session) => session.journal().map(({ conversationId }) => conversationId);
export const run = () => codex.run({ model: again, prompt: "Go" });
const held = turn(shell("ls"), checkpoint("listed"), reply("DONE"));
const listed = async ({ history }: Checkpoint) => void (await history.snapshot({ until: (paths) => paths.length > 0 }));
export const check = () => codex.run({ model: held, prompt: "Go", checkpoints: { listed } });
export const copy = (history: History): Promise<string[]> => history.snapshot();
// @ts-expect-error A headless run has one turn.
export const wrong = () => codex.run({ model: conversation(again, again), prompt: "Go" });
`,
  );
  const checkTypes = (file: string, ...options: string[]) =>
    run(
      join(bin, "tsc"),
      ["--noEmit", "--strict", "--module", "nodenext", "--target", "es2023", ...options, file],
      project,
    );
  checkTypes("types.ts");

  step("the first example of the README works");
  const readme = await readFile(join(root, "README.md"), "utf8");
  const example = /^```ts\n(.+?)^```$/ms.exec(readme)?.[1];
  assert.ok(example, "README.md has no TypeScript example");
  await writeFile(join(project, "example.ts"), example);
  // The scripted agent stands in for Codex. It answers the scenario of the example.
  const agents = join(temporary, "bin");
  await mkdir(agents);
  await symlink(join(root, "test/support/scripted-agent.mjs"), join(agents, "codex"));
  // The run saves its artifacts in TMPDIR, so they disappear with the project.
  run("node", ["example.ts"], project, {
    ...process.env,
    PATH: `${agents}${delimiter}${process.env.PATH}`,
    TMPDIR: temporary,
  });

  // No agent runs here. The scripted TUI answers the model like one.
  const terminal = `import assert from "node:assert/strict";
import { codex, conversation, reply, shell, turn } from "${name}";
import { openTerminal } from "${name}/terminal";
const again = turn(shell("printf PROOF", { expect: "PROOF" }), reply("ALL-DONE"));
const binary = ${JSON.stringify(join(root, "test/support/scripted-tui.mjs"))};
const terminal = await openTerminal(codex, { model: conversation(again, again), binary });
try {
  await terminal.send("Go");
  await terminal.expect("ALL-DONE");
  await terminal.stop();
  await terminal.resume();
  await terminal.send("Go", { history: { includes: ["ALL-DONE"] } });
  await terminal.expect("ALL-DONE");
  const fork = await terminal.fork({ model: again });
  await fork.send("Go");
  await fork.expect("ALL-DONE");
  await fork.finish();
  const { forks, journal, processes } = await terminal.finish();
  assert.deepEqual([processes.length, forks.length], [2, 1]);
  assert.equal(journal.filter(({ outcome }) => outcome.kind === "step").length, 4);
} finally {
  await terminal.close();
}
`;
  await writeFile(join(project, "terminal.ts"), terminal);

  step("the terminal types need no Node.js types");
  const { devDependencies } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const install = (dependency: string) => {
    const wanted = `${dependency}@${devDependencies[dependency]}`;
    run("npm", ["install", "--no-audit", "--no-fund", "--silent", wanted], project);
  };
  install("@microsoft/tui-test");
  await writeFile(
    join(project, "terminal-types.ts"),
    `import { codex, conversation, reply, turn } from "${name}";
import {
  type ForkOptions, openTerminal, type Terminal, type TerminalOptions, type TerminalProcess, type TerminalResult,
} from "${name}/terminal";
export const options: TerminalOptions = { model: conversation(turn(reply("DONE"))) };
export const open = (): Promise<Terminal> => openTerminal(codex, options);
export const restart = (terminal: Terminal): Promise<void> => terminal.stop().then(() => terminal.resume());
export const list = async (terminal: Terminal): Promise<TerminalProcess[]> => (await terminal.finish()).processes;
const alternative: ForkOptions = { model: turn(reply("OTHER")), checkpoints: {}, timeoutMs: 1_000 };
export const fork = (terminal: Terminal): Promise<Terminal> => terminal.fork(alternative);
export const results = ({ forks }: TerminalResult): TerminalResult[] => forks;
// @ts-expect-error A fork needs a model.
export const wrong = (terminal: Terminal) => terminal.fork({});
`,
  );
  // The declarations of the driver use Symbol.asyncDispose, which es2023 does not have.
  checkTypes("terminal-types.ts", "--lib", "es2023,esnext.disposable");

  step("a terminal session works with the optional driver");
  install("@types/node");
  // The step before checked the declarations. This file uses Node.js itself.
  checkTypes("terminal.ts", "--skipLibCheck", "--types", "node");
  run("node", ["terminal.ts"], project, { ...process.env, TMPDIR: temporary });

  console.log(`${name} ${version} works as a package.`);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
