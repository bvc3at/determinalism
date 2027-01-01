<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/determinalism-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/determinalism-light.svg">
    <img alt="Determinalism" src="./docs/assets/determinalism-light.svg" width="600">
  </picture>
</p>

[![CI](https://github.com/bvc3at/determinalism/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/bvc3at/determinalism/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

We tried to put AI into determinism.
Turns out the I was a lowercase L.
Now we have a real terminal and fake AI.

---

Determinalism runs a real coding-agent CLI against a scripted model on your machine. The agent
executes real tools and writes its own history. After a tool call, the model waits for the expected
result before it continues.

Use it to test whatever depends on an agent CLI, such as a transcript parser, a hook, or a wrapper,
without a live model, an account, or tokens.

```ts
import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { codex, reply, scenario, shell } from "determinalism";

const model = scenario([
  shell("printf PROOF", { expect: "PROOF" }),
  reply("DONE"),
]);

const result = await codex.run({ model, prompt: "Check status" });

try {
  const [path] = result.artifacts.transcripts;
  assert.ok(path, "Codex did not save a transcript");
  const rollout = await readFile(path, "utf8");
  assert.ok(rollout.trim(), "The transcript is empty");
} finally {
  await rm(result.artifacts.dir, { recursive: true, force: true });
}
```

`run()` checks the model exchange, the agent's exit status and the final reply. Your test checks the
[effects it depends on](docs/runs.md#what-your-test-checks). Here we check that Codex saved a nonempty
transcript and remove the saved files when we finish.

If a built-in check fails, the error explains what went wrong.

```text
codex run failed (codex-cli 0.180.0):
  - [unexpected-result] Request 2 was rejected: the result of "call_det_1" does not contain "EXPECTED". …
  - [exit] The agent exited with code 1.
  - [missing-step] Step 2 (reply) was never served.
```

## Installation

You need Node.js 22.18 or later on macOS or Linux, and the agent CLIs that you want to run: `codex`,
`claude`, or both.

```sh
npm install --save-dev determinalism
```

## Documentation

Read it on the [website](https://bvc3at.github.io/determinalism/) or here.

| Page | Content |
| --- | --- |
| [Getting started](docs/getting-started.md) | Write a test, break it, and look at the saved files |
| [Scenarios](docs/scenarios.md) | The steps of the model and what they expect from the agent |
| [Checkpoints and history](docs/checkpoints.md) | Look at the transcripts while the model waits |
| [Runs](docs/runs.md) | Headless runs, checks, errors, and saved files |
| [External sessions](docs/external.md) | Start the agent from your own program or shell script |
| [Terminal sessions](docs/terminal.md) | Send input, check the screen, answer permission prompts, restart the agent and fork its conversation |
| [Command line](docs/cli.md) | Options, variables and exit codes of `determinalism with` |
| [Continuous integration](docs/ci.md) | Pinned agents and a workflow for GitHub Actions |
| [Isolation and security](docs/isolation.md) | What a run protects, what it stores, and what it does not protect |
| [Compatibility](docs/compatibility.md) | Tested agent versions and platforms, known limits, versioning |
| [Troubleshooting](docs/troubleshooting.md) | What each issue code means and how to find the cause |
| [Architecture](docs/architecture.md) | How the code is organized and why |

[`examples/`](examples) has complete tests of a transcript parser, of a parser that follows a session with
several turns, of a reader of forked conversations, and of a Claude Code hook.

**Scripted commands are real.** Claude Code runs them with your permissions, so script only commands
that you would run yourself. [More about isolation](docs/isolation.md)

## Status

Use `run()` for a headless Codex or Claude Code process. To drive a real terminal, install the optional
[`@microsoft/tui-test` driver](docs/terminal.md) and use `openTerminal()` from `determinalism/terminal`.
If your application starts the agent, use
[`open()` or `determinalism with`](docs/external.md). To serve just the model, use `openModel()`.

A headless run and `determinalism with` handle one prompt and one turn. A terminal session and your own agent
process can have [several turns](docs/scenarios.md#conversations). Between them, a terminal session can
[restart the agent](docs/terminal.md#restart-the-agent) with `stop()` and `resume()`, and your application can restart
its agent or [change the conversation](docs/external.md#several-conversations). `send()` and `expectPrompt()` can check
the earlier replies with `history`. The API can change before 1.0.
[Compatibility](docs/compatibility.md) lists the tested versions.

Report bugs in [Issues](https://github.com/bvc3at/determinalism/issues), and vulnerabilities in
[private](.github/SECURITY.md).

## Development

```sh
npm ci
npm run test:offline  # needs Bash and curl, no agent CLI
npm test              # also needs codex, claude and tmux on PATH
```

[AGENTS.md](AGENTS.md) has all commands and rules for changes. They apply to people too.

## License

[MIT](LICENSE)
