import agents from "../../../dev/agents/package.json";
import external from "../../../docs/external.md?raw";
import hookTest from "../../../examples/claude-hook.test.ts?raw";
import parserTest from "../../../examples/transcript-parser.test.ts?raw";
import type scenes from "../demo/scenes.json";

// The landing page shows code that the tests of the repository run, or that the documentation shows.

/** The code of an example without the comment above it. */
const example = (source: string) => source.replace(/^\/\/.*\n/, "").trim();

function block(text: string): string {
  const found = [...external.matchAll(/^```\w+\n([\s\S]*?)^```$/gm)].map(([, code]) => code!.trim());
  const code = found.find((candidate) => candidate.includes(text));
  if (code === undefined) throw new Error(`docs/external.md has no code with "${text}".`);
  return code;
}

export const parser = example(parserTest);
export const hook = example(hookTest);
export const command = block("npx determinalism with").replace(
  / (?=--scenario|--prompt|-- bash)/g,
  " \\\n  ",
);
export const script = block("# test.sh");

export const versions = {
  codex: agents.dependencies["@openai/codex"],
  claude: agents.dependencies["@anthropic-ai/claude-code"],
};

type Scene = (typeof scenes)[keyof typeof scenes];
export type AgentId = keyof Scene["recordings"];

/** The scenario of a recorded scene as code. */
export function modelLines({ steps }: Scene): string {
  const lines = steps.map((step) => {
    if (step.type === "reply") return `  reply(${JSON.stringify(step.text)}),`;
    const options = "expect" in step ? `, { expect: ${JSON.stringify(step.expect)} }` : "";
    return `  shell(${JSON.stringify(step.command)}${options}),`;
  });
  return ["const model = scenario([", ...lines, "]);"].join("\n");
}

/** What the test did in a recorded scene, as code. */
export function testLines({ test }: Scene): string {
  return test
    .map(
      ([method, argument]) => `await terminal.${method}(${argument ? JSON.stringify(argument) : ""});`,
    )
    .join("\n");
}
