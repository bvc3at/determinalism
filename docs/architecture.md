# Architecture

A run connects three parts: a scenario, a model server, and an agent profile. The scenario says what the
model does. The server plays it to the agent and checks every request. The profile knows one agent CLI.

## One run

`codex.run(options)` calls `runHeadless()` in `src/run.ts`:

1. Validate the options and the scenario, and find the executable.
2. Create the sandbox: a private directory with a home, a workspace, and a fixed environment.
3. Start the model server on `127.0.0.1`. The scenario becomes a plan of native tool calls.
4. Let the profile write the agent configuration and return the launch parameters.
5. Read the version of the agent and start it in its own process group.
6. For each request, the server parses the body and asks the conversation for the step that answers it. It
   serves this step or rejects the request.
7. After the exit or the timeout, stop every process that belongs to the run.
8. Compare the journal with the plan, check the exit and the final message, and save the artifacts.
9. Delete the sandbox, write `report.json`, and return the result or throw a `RunError`.

Before step 5 starts the agent, every failure is a `SetupError`. After it, failures are collected as issues,
so one problem does not hide the others.

## External ownership

The headless and [external](external.md) paths share session preparation, verification and cleanup.
`open()` returns launch parameters to the caller. `openModel()` skips binary lookup and the version
probe. The caller owns the agent and calls `finish()` to verify the exchange. The CLI observes its
wrapper command's exit status. Only the wrapper knows how the agent exited.

## Checkpoints

A [checkpoint](checkpoints.md) belongs to the response after it. The conversation takes the step, the server
waits for the handler of the session, and only then AIMock gets the response. `src/session.ts` connects the names
with the handlers, and `src/history.ts` copies the transcripts. Neither of them reads a transcript.

## Terminal ownership

The [terminal driver](terminal.md) owns the process and connects its input and screen to the test.
`send()` registers the expected prompt with the model before typing it. The profile handles readiness,
prompt echo and permission dialogs. The model still verifies tool calls by ID.

## Run, conversation and launch

Three parts have their own state, because they do not have the same lifetime:

- **The run** has the sandbox, the server with its journal, and the artifacts. `src/session.ts` prepares and
  removes them.
- **The conversation** has the planned turns, the position in them, the announced prompts, and what the model
  said so far. `src/conversation.ts` decides which request [starts the next
  turn](decisions/0006-history-proves-a-new-turn.md).
- **The launch** is one agent process with its terminal, screen and recording. `src/launch.ts` starts and ends
  it. With an external owner, the library does not know it.

## Modules

| Module | Responsibility |
| --- | --- |
| `src/index.ts`, `src/agent.ts` | Main entry point and the agent objects shared with the terminal driver |
| `src/terminal.ts` | Optional `determinalism/terminal` entry point: prompts, waits, permissions and the time limit |
| `src/launch.ts` | One agent process in a terminal: its start, screen, recording and end |
| `src/launcher.ts` | Replaces the terminal child with the agent using the isolated environment |
| `src/screen.ts` | Finds the submitted prompt and matches visible output across line wraps |
| `src/scenario.ts` | Step types, turns, constructors, and validation. Plain data only |
| `src/conversation.ts` | The state of one conversation: matches requests to steps and explains mismatches |
| `src/history.ts` | Snapshots of the transcripts during a session |
| `src/session.ts` | Shared setup, model verification, evidence and cleanup |
| `src/run.ts` | Headless process, exit status and final reply |
| `src/external.ts` | Launch parameters, live events and cleanup checks for externally owned agents |
| `src/cli.ts` | The `determinalism with` command and the lifetime of its child process |
| `src/model.ts` | The model server: answers requests, keeps the journal, and reports issues |
| `src/wire.ts` | Parses the bodies of the OpenAI Responses and Anthropic Messages protocols into one shape |
| `src/agents/profile.ts` | The interface of an agent profile |
| `src/agents/*.ts` | One profile per CLI: configuration, arguments, native tools, transcripts |
| `src/sandbox.ts` | Directories and environment of a run |
| `src/process.ts` | Starts processes, applies the timeout, and finds and stops leftovers |
| `src/artifacts.ts` | The files that stay after a run |
| `src/signal.ts` | Turns an abort signal into a promise, which the public types can name |
| `src/errors.ts` | `SetupError`, which most modules throw |

## Rules

- `src/scenario.ts` describes model behavior. It stays [independent of how the test drives the
  agent](decisions/0005-model-and-interaction.md). A scenario works with any profile that supports
  its [required steps](scenarios.md#steps).
- Only `src/agents/` contains facts about one CLI, such as flags, file locations, and tool names.
- Only `src/wire.ts` reads request bodies. Other modules use `ModelRequest`.
- Only `src/model.ts` uses AIMock. See [decision 2](decisions/0002-loopback-server-in-front-of-aimock.md).
- Each session has its own scenario state. `src/agent.ts` associates agent objects with profiles.
  `src/process.ts` tracks active process groups for cleanup when the caller exits.
- Modules do not import each other in cycles. The linter enforces this.

## Add an agent

1. If the CLI speaks a new protocol, add a parser to `src/wire.ts`.
2. Write a profile in `src/agents/`. Find a status for `rejectStatus` that the CLI does not retry.
3. Export the agent from `src/index.ts`.
4. Add the agent to `test/agents/shared.test.ts`, and add a test for its transcript.
5. Pin its version in `dev/agents/package.json`.
6. Update [Scenarios](scenarios.md#steps) and [Compatibility](compatibility.md).

## Tests

| Location | Agent | Purpose |
| --- | --- | --- |
| `test/*.test.ts` | Scripted CLI and TUI in `test/support/` | Failures that a real CLI does not produce on demand |
| `test/agents/` | real CLIs | What the library assumes about each CLI |
| `examples/` | real CLIs | The documented use |
| `dev/scripts/test-package.ts` | scripted agent | The packed package, its types, and the example of the README |

Tests use the public API where they can. A missing CLI fails the tests in `test/agents`, so a skipped agent
never looks like a supported one.
