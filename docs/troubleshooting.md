# Troubleshooting

## Find the cause

1. Read the first issue in the error message. Later issues are often consequences of it. For example, a
   rejected request makes the agent exit with an error, and then the remaining steps are missing.
2. Open the artifact directory. The last line of the message names it.
3. Compare `journal.json` with the scenario. It has every request, its `outcome`, and the tool results.
4. Read `stderr.log` for errors of the agent itself.

To keep the files of a test in a known place, set `artifactsDir` to a new directory.

## Setup errors

A `SetupError` means the main run did not start. The CLI may have run with `--version`. After `resume()` or `fork()` in a
terminal, it means that the new process of the agent did not start.

| Message | Cause |
| --- | --- |
| `Cannot find the executable` | The agent is not installed, or it is not on the `PATH` of this process. Install it, or pass its path in `binary` |
| `"… --version" failed` | The executable exists but does not work. Run the same command in a terminal |
| `has no native tool for` | The agent has no such tool. Codex supports `shell` and `tool` steps. See [Steps](scenarios.md#steps) |
| `"env" cannot replace` | The variable isolates the run. See [Environment](isolation.md#environment) |
| `Cannot start the terminal` | The terminal driver failed, or reported no process in time. With `which is not the launcher`, it reported a process that the library could not verify within 5 seconds, because it is another one or the system did not list it completely. `resume()` and `fork()` can be called again |
| `The artifact directory … is not empty` | Every run needs its own directory |

## Issue codes

For an unexpected request, start with its number in the error message. Find that entry in
`journal.json` and check its path and any messages or tool results. If the agent was doing something
optional, such as generating a title, choose a [background rule](scenarios.md#background-requests)
that matches a distinctive instruction. A broad rule can hide an unrelated request because it also
searches earlier messages.

In a conversation, messages name the turn and the step, such as `turn 2, step 1`. The message
`it does not continue the conversation` lists what the model said earlier according to the request, and what it
really said. The agent then lost, changed or shortened its history, or it is another conversation. With the message
`its earlier replies do not include`, the request came from a conversation without the
[expected history](external.md#several-conversations). A text `which must not be there` is one from `excludes` that an
earlier reply has. With `it has the same history, but it belongs to the conversation`, all replies are right, but the
request has another ID or none, for example because it comes from a copy. With `it comes from the conversation … which
the agent already had`, the agent used an existing conversation instead of [forking](terminal.md#fork-the-conversation)
it. `conversationId` in the journal tells which conversation it was.

| Code | Meaning | What to check |
| --- | --- | --- |
| `unexpected-request` | A request does not belong to the scenario | The reason in the message and the matching journal entry |
| `duplicate-step` | The agent repeated a request that was already answered | Retries of the agent, for example after a lost connection. After the first turn of a [conversation](scenarios.md#conversations), also whether the agent started a new conversation with the same prompt |
| `missing-result` | The request has no result for the current call | Whether the agent refused the call |
| `wrong-call-id` | The result belongs to another call | Hooks or wrappers that change the conversation |
| `unexpected-result` | The tool ran, but its result is not the expected one | `Output:` in the message. Then `expect` and `expectError` of the step |
| `missing-step` | The agent never asked for this step | The issues above it. If there are none, the agent stopped early |
| `checkpoint` | A [checkpoint](checkpoints.md#when-a-check-fails) failed, so the model gave no answer | The error in the message. If the agent closed the connection, why it ended or how long the handler waited |
| `credentials` | A request carried another key than the dummy key | `args`, `env`, and machine-wide settings of the agent |
| `interrupted` | A signal interrupted `determinalism with` | The signal name and the command's cleanup trap |
| `timeout` | The agent did not exit in time | A command that waits for input, or a low `timeoutMs` |
| `exit` | The agent exited with an error or was stopped by a signal | `stderr.log` |
| `final-message` | The agent reported another text than the last `reply` | Hooks or `args` that change the output |
| `artifacts` | A file could not be saved | Free disk space and permissions of the artifact directory |
| `cleanup` | A process or the sandbox could not be removed, or not checked | The process IDs in the message. A process that works in the sandbox can be [a program of your test](isolation.md#known-limits). In an [external session](external.md#who-checks-and-stops-what), whether your program waits for the agent to exit |

## Codex on Linux

If the output of a command contains `bwrap: No permissions to create a new namespace`, the system does not
let Codex create its sandbox. The command did not run.

- On Ubuntu 24.04, install bubblewrap and load its AppArmor profile, as the
  [Codex documentation](https://learn.chatgpt.com/docs/sandboxing) describes. The
  [CI workflow](../.github/workflows/ci.yml) has the commands.
- In Docker, the default seccomp profile blocks user namespaces. The tests of this project pass in a
  container with `--security-opt seccomp=unconfined --security-opt apparmor=unconfined
  --security-opt systempaths=unconfined`. These options weaken the container, so use them only for scenarios
  that you trust.

Claude Code has no such requirement.

## The test hangs or times out

`timeoutMs` limits only the agent process. Setup and cleanup take extra time, so an outer test timeout
must be longer. On a busy machine, an agent can need several seconds to start.

## Report a problem

Open an [issue](https://github.com/bvc3at/determinalism/issues/new/choose) with the complete error message.
The message and the artifacts contain prompts, tool output, and absolute paths. Remove everything private
before you publish them.
