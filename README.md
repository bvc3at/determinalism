# Determinalism

We tried to put AI into determinism.
Turns out the I was a lowercase L.
Now we have a real terminal and fake AI.

---

Determinalism runs a real coding-agent CLI against a scripted model on your machine. The agent
executes real tools and writes its real history. The model only says what you scripted, and only
after the agent returned the result you expected.

Use it to test whatever depends on an agent CLI, such as a transcript parser, a hook, or a wrapper,
without a live model, an account, or tokens.

Version 0.1 is headless. It supports `codex exec` and `claude --print`.

## Installation

You need Node.js 22.18 or later on macOS or Linux, and the agent CLIs that you want to run. The
package is not published yet. Build it from a checkout:

```sh
npm ci
npm pack
```

Then install the tarball in your project:

```sh
npm install --save-dev /path/to/determinalism-0.1.0.tgz
```

The local model server is AIMock (`@copilotkit/aimock`), which npm installs as a dependency.

## Usage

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

`run()` resolves only when every check passed. No assertion is needed to catch a broken run.

### Scenarios

A scenario is a list of model actions. It is plain data and does not know the prompt, the process,
or the agent. One scenario can drive several agents and parallel runs.

| Step | Codex | Claude Code |
| --- | --- | --- |
| `shell(command)` | `exec_command` | `Bash` |
| `read(path)` | not available | `Read` |
| `write(path, content)` | not available | `Write` |
| `tool(name, input)` | any top-level function tool | any native tool |
| `reply(text)` | final message | final message |

Paths are relative to the workspace. A step without a native tool fails before the agent starts. The
last step must be a `reply`, which ends the turn.

Every tool step accepts these options:

- `expect`: text that the tool result must contain. It must not be empty. The whole result is searched,
  and for Codex commands that includes the status lines above the output.
- `expectError`: set it to `true` when the call is supposed to fail. By default, a failed call fails
  the run. This check needs an agent that reports the status. Codex reports it only for commands that
  it started. To script a command that Codex refuses, use `tool()` and check the message with `expect`.
- `id`: the call ID. The default is generated from the step number, so it is the same in every run. An ID
  is unique in the scenario and has 1 to 64 letters, digits, `_` or `-`.

### Run options

| Option | Meaning |
| --- | --- |
| `model`, `prompt` | The scenario and the user message. Both are required |
| `files` | Files to create in the workspace, by relative path |
| `args`, `env` | Extra arguments and environment variables for the agent |
| `binary` | Path or name of the executable. Default: `codex` or `claude` from `PATH` |
| `timeoutMs` | Time limit for the agent process in milliseconds. Default: 60 seconds. Setup and cleanup take extra time, so give an outer test timeout some margin |
| `artifactsDir` | An empty or new directory for the saved files. Default: a new temp directory |
| `background` | Extra optional requests to accept, as `{ name, textIncludes, reply }` |

A `background` rule accepts a request that offers no tools and contains `textIncludes` anywhere in its
instructions or conversation, including earlier messages. The match is case-sensitive, so choose a
specific text. `reply` is the answer, and `name` labels the request in the journal. A request without
tools can match only a background rule and never a scenario step.

### What is checked

- Each step is served once, and only to a request that carries the prompt or the result of the
  current call. Results from the history do not count.
- Every other request is rejected and fails the run. This covers duplicates, wrong call IDs, wrong
  results, and unknown paths.
- Known background requests, such as title generation, may appear or not. They must offer no tools,
  and they never consume a step.
- All steps were served, the agent exited with code 0 in time, and it reported the scripted reply.
- No request to the model server carried an `x-api-key` or `Authorization` value other than the dummy
  key.

### Failures and artifacts

`run()` throws a `SetupError` when the agent could not be started. The agent did not run, so there is no
result and there are no saved files. It throws a `RunError` when a check failed. The message lists every
issue, and only this error has an `error.result`, with the same data as a successful run:

```text
codex run failed (codex-cli 0.180.0):
  - [unexpected-result] Request 2 was rejected: the result of "call_det_1" does not contain "EXPECTED". …
  - [exit] The agent exited with code 1.
  - [missing-step] Step 2 (reply) was never served.
```

Successful runs and runs that fail with a `RunError` save the same files in `result.artifacts.dir`:

| File | Content |
| --- | --- |
| `report.json` | Machine-readable summary with `ok`, `issues`, versions, and timing |
| `journal.json` | Every request to the model server, with its body |
| `transcripts/` | The transcripts that the agent wrote |
| `workspace/` | The workspace as the agent left it |
| `stdout.log`, `stderr.log` | Output of the agent |

A file that cannot be saved is reported as an `artifacts` issue, and the others are still saved.

These files stay after the run, and you decide when to delete them. They contain prompts and absolute
paths, so review them before you share them.

### Isolation

Each run gets a new home directory, XDG directories, workspace, and model server on `127.0.0.1`. The
agent sees `PATH` and an otherwise fixed environment with a dummy key. After the run, its remaining
processes are stopped and the sandbox is deleted.

`env` adds variables and can replace `PATH`, `SHELL`, `LANG`, `TZ` and `NO_COLOR`. An entry that replaces
any other default, such as `HOME`, a proxy, or the model address, throws a `SetupError`. This is not
complete protection. `args`, and variables that the run does not set itself, can still redirect an agent,
so pass only what you need and not your whole `process.env`.

**Scripted commands are real.** Codex runs them in its own `workspace-write` sandbox. Claude Code runs
them with your permissions, so script only commands that you would run yourself.

## Testing

```sh
npm test              # everything, needs codex and claude on PATH
npm run test:offline  # no agent CLI needed
```

The tests in `test/agents` run the real CLIs. They fail when a CLI is missing, so a skipped agent never
looks like a supported one. No test contacts a live model or reads your credentials.

## Limitations

- Verified on macOS (x86_64) with Codex 0.180.0 and Claude Code 2.1.358. On Linux, only the tests
  without agent CLIs were run. Windows is not supported.
- Network isolation relies on proxy variables that point to a closed port. The operating system does
  not enforce it, so a client that ignores them can still reach the network.
- Machine-wide agent settings that an administrator installed still apply.
- One prompt and one turn per run. There is no resume, terminal UI, or attachment to an agent that
  another program started.
- The prompt must reach the model unchanged, so prompts that the agent expands, such as slash commands,
  fail.
- A Codex `shell` step must finish within 30 seconds, the longest that Codex waits for a command. A
  command that is still running fails the run, also when `tool()` started it.
- For Codex, `tool()` cannot call tools inside a namespace, such as `spawn_agent`, or custom tools with
  free-form input.
- Neither tested CLI sends background requests in headless mode. The rules for title requests are tested
  with synthetic requests only.
- A process that leaves its session, its parent, and the sandbox directory is not found by the cleanup.
- If a signal kills the calling process, the agent is not stopped and the sandbox stays on disk.
