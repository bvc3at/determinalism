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
    `import * as api from "${name}";\nexport const names: string[] = Object.keys(api);\n`,
  );
  run(
    join(bin, "tsc"),
    ["--noEmit", "--strict", "--module", "nodenext", "--target", "es2023", "types.ts"],
    project,
  );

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

  console.log(`${name} ${version} works as a package.`);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
