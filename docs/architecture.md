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
with the handlers, and `src/history.ts` copies the transcripts. Neither of them parses a transcript.

## Terminal ownership

The [terminal driver](terminal.md) owns the process and connects its input and screen to the test. It can fail to
answer, for example while the agent does not read its input. So `src/launch.ts` limits each wait for the driver at the
start and at the end of a process.

The library may stop only what belongs to it, and a process ID is only a number. An agent can write to every file of
its sandbox, so a file never tells which process to stop. The ID comes only from the driver. The library first checks
that this ID is a process that works in the sandbox. The launcher waits until the library has it, and only then
becomes the agent. When a start fails before, the launcher ends itself, and there is nothing to stop.

Later, `src/process.ts` stops a process of a terminal session or a headless run only with a proof that it belongs to
this launch:

- The library found it before, with the same ID, group and start time.
- It is in the group of the agent, and the group still has a process that the library already knew. The library reads
  which process its own command is directly after the start. Later, it is not enough that Node.js has not reported the
  end of the command, because the system can already have given its ID to another process. A command that could not be
  read at its start gets no signal.
- It descends from such a process.
- On Linux, its environment has the random ID of the launch. Every launch gets a new `DETERMINALISM_LAUNCH_ID`, which
  the caller cannot choose. So a process of an earlier launch in the same sandbox is foreign. The library reads the
  environment only of a process that works in the sandbox, has the number of the group, or lost its parent during the
  list. Then it checks that the process is still the same. The ID says nothing about other processes of the same group.

A list can take seconds and mix old and new processes. So a known process proves something about its group and its
children only when it is still there after the list, and the library checks its targets again directly before each
signal. A moment between this check and the signal remains, because Node.js cannot hold on to a process.

A process that ended or cannot be read proves nothing. On macOS, each check runs `ps` and blocks the program. So all
checks of one operation, such as a cleanup, the time limit of a command or the end of the caller, share a limit of
2 seconds. What was not checked by then gets no signal and is reported. When the caller ends, nothing can report it.

When a parent ends during a list, nothing leads to the processes below it any more. The library then checks each of them
for the ID of the launch, and reports those without it.

A process that only works in the sandbox, or only has the number of the group, can belong to another program. It gets
no signal, and the result has a `cleanup` issue. `resume()` does not start another agent next to it.

Without a list of the processes, the library sends no signal, except to an agent that the driver has just reported as
running, or to its own command that has not ended. Both must still be the same process. When the
driver does not answer either, the result has a `cleanup` issue, and the agent can still run. When the caller exits,
there is no time for a list. The library then stops the group only when a process that it knows is still in the group.

The result of a command does not wait for a process that nothing could stop. It has a `cleanup` issue then.

A [fork](terminal.md#fork-the-conversation) works in the same sandbox at the same time. So each launch asks the others that
are not cleaned up yet whether an unproven process is theirs. They answer with their own proofs. Such a process gets no
signal and is no leftover. A process that nobody can prove is still reported.

The driver can report the wrong process for a new launch, such as a helper of another one. So the
launcher starts in a new private directory, and changes to the workspace only when the library has accepted it. The
reported process must work in this directory. Each live launch in the sandbox also makes a new list, and must not know
the process. A directory or a list that could not be read clears nothing: the library asks again until its time is up, and
then the start fails.

`send()` registers the expected prompt with the model before typing it. The profile handles readiness,
prompt echo and permission dialogs. The model still verifies tool calls by ID.

## Run, conversation and launch

Three parts have their own state, because they do not have the same lifetime:

- **The run** has the sandbox, the server with its journal, and the artifacts. `src/session.ts` prepares and
  removes them.
- **The conversation** has the planned turns, the position in them, the announced prompts, and what the model
  said so far. `src/conversation.ts` decides which request [starts the next
  turn](decisions/0006-history-proves-a-new-turn.md). It tells the conversations of the agent apart by [the ID that
  the agent sends](decisions/0008-resume-by-the-id-of-the-agent.md).
- **The launch** is one agent process with its terminal, screen and recording. `src/launch.ts` starts and ends
  it. In a terminal session, `stop()` ends one launch and `resume()` starts the next. With an external owner, the
  library does not know the launches.

`fork()` adds a conversation to the run, with [a model server, a journal and saved files of its
own](decisions/0009-fork-in-one-run.md). Its first request must have the history of the first conversation and a new ID.
The first terminal owns the run. Its end stops the processes and model servers of the forks, then its own. Only then the
forks copy their files, and the sandbox goes away last. A failure or a slow copy of a fork does not keep an agent alive. All terminals share the time limit, and only one of them has a turn.

## Modules

| Module | Responsibility |
| --- | --- |
| `src/index.ts`, `src/agent.ts` | Main entry point and the agent objects shared with the terminal driver |
| `src/terminal.ts` | Optional `determinalism/terminal` entry point: prompts, waits, permissions, the time limit, and the order of stop, resume and fork |
| `src/launch.ts` | One agent process in a terminal: its start, screen, recording and end |
| `src/launcher.ts` | Waits until the library knows its process, then replaces itself with the agent in the isolated environment |
| `src/screen.ts` | Finds the submitted prompt and matches visible output across line wraps |
| `src/scenario.ts` | Step types, turns, constructors, and validation. Plain data only |
| `src/conversation.ts` | The position in the scripted turns, and the history of each conversation of the agent: matches requests to steps and explains mismatches |
| `src/history.ts` | Snapshots of the transcripts during a session, and the search for the ID of a reply in them |
| `src/session.ts` | Shared setup, model verification, evidence and cleanup, for a run and for each fork in it |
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
- `src/wire.ts` parses what a protocol defines in a request body. A profile adds what only its CLI sends, such as the
  ID of the conversation. All other modules use `ModelRequest`.
- Only `src/model.ts` uses AIMock. See [decision 2](decisions/0002-loopback-server-in-front-of-aimock.md).
- Each session has its own scenario state. `src/agent.ts` associates agent objects with profiles.
  `src/process.ts` tracks active launches for cleanup when the caller exits.
- Modules do not import each other in cycles. The linter enforces this.

## Add an agent

1. If the CLI speaks a new protocol, add a parser to `src/wire.ts`.
2. Write a profile in `src/agents/`. Find a status for `rejectStatus` that the CLI does not retry. Read the ID that
   the CLI gives to its conversation from a request, and resume exactly this ID in `resumeArgs`. Fork it in `forkArgs`,
   and give the new process its own model server in `connect`. Check that a transcript has the ID of each response.
3. Export the agent from `src/index.ts`.
4. Add the agent to `test/agents/shared.test.ts`, `test/agents/resume.test.ts` and `test/agents/fork.test.ts`, and add a test for its transcript.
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
