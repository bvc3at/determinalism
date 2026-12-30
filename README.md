# Determinalism

[![CI](https://github.com/bvc3at/determinalism/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/bvc3at/determinalism/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

We tried to put AI into determinism.
Turns out the I was a lowercase L.
Now we have a real terminal and fake AI.

---

Determinalism runs a real coding-agent CLI against a scripted model on your machine. The agent
executes real tools and writes its real history. The model only says what you scripted, and only
after the agent returned the result you expected.

Use it to test whatever depends on an agent CLI, such as a transcript parser, a hook, or a wrapper,
without a live model, an account, or tokens.

```ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { codex, reply, scenario, shell } from "determinalism";

const model = scenario([
  shell("printf PROOF", { expect: "PROOF" }),
  reply("DONE"),
]);

const result = await codex.run({ model, prompt: "Check status" });

assert.equal(result.finalMessage, "DONE");
const rollout = readFileSync(result.artifacts.transcripts[0], "utf8");
```

`run()` resolves only when every check passed. No assertion is needed to catch a broken run. When a
check fails, the error says which one and why:

```text
codex run failed (codex-cli 0.180.0):
  - [unexpected-result] Request 2 was rejected: the result of "call_det_1" does not contain "EXPECTED". …
  - [exit] The agent exited with code 1.
  - [missing-step] Step 2 (reply) was never served.
```

## Installation

You need Node.js 22.18 or later on macOS or Linux, and the agent CLIs that you want to run: `codex`,
`claude`, or both. The package is not on npm yet. Build it from a checkout:

```sh
npm ci
npm pack
```

Then install the tarball in your project:

```sh
npm install --save-dev /path/to/determinalism-0.1.0.tgz
```

## Documentation

| Page | Content |
| --- | --- |
| [Scenarios](docs/scenarios.md) | The steps of the model and what they expect from the agent |
| [Runs](docs/runs.md) | Run options, checks, errors, and saved files |
| [Isolation and security](docs/isolation.md) | What a run protects, what it stores, and what it does not protect |
| [Compatibility](docs/compatibility.md) | Tested agent versions and platforms, known limits, versioning |
| [Troubleshooting](docs/troubleshooting.md) | What each issue code means and how to find the cause |
| [Architecture](docs/architecture.md) | How the code is organized and why |

[`examples/`](examples) has complete tests of a transcript parser and of a Claude Code hook.

**Scripted commands are real.** Claude Code runs them with your permissions, so script only commands
that you would run yourself. [More about isolation](docs/isolation.md)

## Status

Version 0.1 is headless. It supports `codex exec` and `claude --print`, with one prompt and one turn per
run. The API can change before 1.0. [Compatibility](docs/compatibility.md) lists the tested versions.

Report bugs in [Issues](https://github.com/bvc3at/determinalism/issues), and vulnerabilities in
[private](.github/SECURITY.md).

## Development

```sh
npm ci
npm run test:offline  # no agent CLI needed
npm test              # everything, needs codex and claude on PATH
```

[AGENTS.md](AGENTS.md) has all commands and rules for changes. They apply to people too.

## License

[MIT](LICENSE)
