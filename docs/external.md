# External sessions

Use this mode when a test script or an application under test owns the agent and its terminal. The
scenario stays the same. The library prepares the model and the isolated environment, and checks the
model exchange. Your program starts the agent, sends the prompt, and stops the agent.

## From TypeScript

```ts
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { claude, reply, scenario, write } from "determinalism";

const model = scenario([write("moon.md", "Full moon\n"), reply("DONE")]);
const session = await claude.open({ model, prompt: "Write the note" });
try {
  const { command, args, cwd, env } = session.launch;
  // Any way to start the agent works. Here it runs once in print mode.
  const agent = spawn(command, [...args, "--print", "Write the note"], { cwd, env, stdio: "ignore" });
  const [exitCode] = await once(agent, "exit");
  await session.finish();
  assert.equal(exitCode, 0);
} finally {
  await session.close();
}
```

`open()` starts no agent, except for reading its version. It takes the options of `run()` without
`timeoutMs`. `model` can also be a [conversation](#several-turns). `prompt` is the message that the library
waits for. Nothing sends it for you.

| Member | Meaning |
| --- | --- |
| `launch` | `command`, `args`, `cwd` and `env` for the agent. `args` has only your own `args`. The agent needs no others, because its configuration is in the isolated home |
| `workspace`, `version` | The directory of the agent, and the output of its `--version` |
| `modelUrl`, `apiKey` | Address of the model server on `127.0.0.1`, and the dummy key for it |
| `journal()` | The requests so far. `outcome` tells which step answered each one |
| `history` | [Snapshots](checkpoints.md#copy-the-history) of the transcripts while the session is open |
| `expectPrompt(prompt, options)` | Announces the message of the next turn. See [Several turns](#several-turns) and [Several conversations](#several-conversations) |
| `artifacts` | Paths of the saved files. `artifacts.events` is written during the session |
| `finish()` | Checks the exchange, saves the files and cleans up. Throws a `SessionError` with a `result` when a check failed |
| `close()` | Does the same without throwing for a failed check. Safe in `finally`, also after `finish()` |

Use `env` as the whole environment. Merging it with `process.env` undoes the isolation. Add `TERM` when
the agent runs in a terminal that does not set it. The model server runs in your process, so a call that
blocks it, such as `spawnSync()`, also blocks the agent.

### Several turns

`model` can be a [conversation](scenarios.md#conversations). The `prompt` option is the message of the first
turn. Before your program sends another message to the agent, announce it with `expectPrompt()`:

```ts
import { claude, conversation, reply, turn } from "determinalism";

const model = conversation(turn(reply("FIRST")), turn(reply("SECOND")));
const session = await claude.open({ model, prompt: "Say something" });
// Start the agent, send "Say something", and wait for FIRST and until the agent is idle.
session.expectPrompt("Say more");
// Now send "Say more" to the same agent, and wait for SECOND.
```

The model rejects a message that was not announced. `expectPrompt()` throws when the model has not answered the
turn before, or when it has no turn left. The agent must continue the same conversation, because the model
[checks the history](scenarios.md#conversations). `openModel()` works in the same way.

Your program decides when the agent is idle. `expectPrompt()` only announces the message. An agent that still
works can add the message to the current turn.

### Several conversations

An application can restart an agent, or switch between conversations in the same directory. A test must then show
that the message went to the right one. Tell the model what it said there earlier:

```ts
import { claude, conversation, reply, turn } from "determinalism";

const say = (text: string) => turn(reply(text));
const model = conversation(say("FIRST"), say("SECOND"), say("OK"));
const session = await claude.open({ model, prompt: "Start" });
// Your application starts the agent, sends "Start", and stops the agent after FIRST.

session.expectPrompt("Start", { history: { excludes: ["FIRST"] } });
// Your application starts a new conversation, sends "Start", and stops the agent after SECOND.

session.expectPrompt("Continue", { history: { includes: ["FIRST"], excludes: ["SECOND"] } });
// Your application continues the first conversation and sends "Continue".
```

- **With `history`,** the message can go to any conversation of the agent. Each text in `includes` must occur in an
  earlier reply of the model, and no text in `excludes` may. The model checks this with the first request of the
  turn, so `expectPrompt()` does not throw for a wrong history. The request is rejected, and `finish()` fails. Give at
  least one text, and no empty one. Otherwise `expectPrompt()` throws a `SetupError`. It copies both lists at once, so
  later changes to them have no effect. Only replies count, so the same text in the message, the instructions or a
  file changes nothing. Two conversations with the same replies look the same here. When that is possible, let one
  reply differ, or compare `conversationId` in the records of `journal()` whose `outcome.kind` is `"step"`.
- **Without `history`,** the agent must continue the conversation of the turn before.
- **In both cases,** a conversation that already had a turn in this session must still have its whole history. A
  repeated or an old request does not pass.
- **The ID of a conversation** is `conversationId` in the records of `journal()` and in the lines of
  `artifacts.events`. It is missing when the client sends no ID, and when the model is a single scenario without
  turns. The agent made it and accepts it to continue the conversation, with `codex resume <id>` or
  `claude --resume <id>`. Your application can also find the conversation in its own way. The check does not depend on
  it.
- **Stop the agent only when it is idle.** The library does not test how an agent continues a turn that was cut off.
  After a rejected request, Claude Code can also ask the model for a summary, and the model rejects that request
  too.

### Forks

Both agents can copy a conversation into a new one, with `codex fork <id>` or `claude --resume <id> --fork-session`.
Announce the first message of the fork like one for another conversation:

```ts
session.expectPrompt("Go on", { history: { includes: ["FIRST"], excludes: ["SECOND"] } });
// Your application forks the conversation with FIRST, and sends "Go on" to the fork.
```

The model checks the replies that you name, but it does not know that you wanted a fork. A program that continues the old
conversation instead passes this check. So also check that the first request of the turn has a `conversationId`, and that
it differs from all those before. A conversation that is new for the session can have more or fewer turns than you named.
When this matters, name a text of every turn. `includes` and `excludes` do not notice an additional or a repeated reply.
When the history must be exact, read all of it in `body` of this record in `journal()`. After its first turn, the fork
needs its whole history like every other conversation.

A [terminal session](terminal.md#fork-the-conversation) does all this for you.

## Model only

`openModel()` returns the same session without `launch`, `version` and `history`. It needs no agent CLI, so a test
of an HTTP client can use the protocol alone. It takes `model`, `prompt`, `files`, `background`,
`checkpoints` and `artifactsDir`. A checkpoint handler still gets `history`, but without an agent there are no
transcripts, so a snapshot is empty. The client sends POST requests in the protocol of the agent to
`/v1/responses` (Codex) or `/v1/messages` (Claude Code) below `modelUrl`, with `apiKey` as `Authorization: Bearer` or `x-api-key`. The
first request contains the prompt. A request for a step must offer tools, including the one that the step
calls. A request without tools can match only a title rule or a `background` rule. In a shell script, the
address and the key are `$DETERMINALISM_MODEL_URL` and `$DETERMINALISM_API_KEY`.

A client with several conversations sends the ID of the conversation in each request, as the agents do:

| Protocol | Field |
| --- | --- |
| Codex | `client_metadata.thread_id` |
| Claude Code | `metadata.user_id`, a string with a JSON object that has `session_id` |

The ID is optional. All requests without one belong to the same conversation, which can have several turns. In a model
with turns, a turn that started with an ID continues only with this ID, and one that started without continues only
without.

## From the command line

Save the JSON form of the same scenario as `moon.json`. This is the output of `JSON.stringify(model)`. The
command plays one turn, so it does not accept a conversation.

```json
{
  "steps": [
    { "type": "write", "path": "moon.md", "content": "Full moon\n" },
    { "type": "reply", "text": "DONE" }
  ]
}
```

With the script below in `test.sh`, run the command from the directory containing both files.

```sh
npx determinalism with --agent claude --scenario moon.json --prompt "Write the note" -- bash test.sh
```

```bash
# test.sh
set -eu
: "${DETERMINALISM_WORKSPACE:?Start this script with determinalism}"
: "${TMUX_TMPDIR:?A private tmux directory is required}"
if [ -n "${TMUX:-}" ]; then echo "TMUX must not be set" >&2; exit 1; fi

# A private directory exists, is not a link, belongs to this user and is closed to all others.
is_private() {
  [ -d "$1" ] && [ ! -L "$1" ] && [ -O "$1" ] || return 1
  case "$(ls -ld -- "$1")" in d???------*) return 0 ;; *) return 1 ;; esac
}
case "$TMUX_TMPDIR" in
  /*[!/]) ;;
  *) echo "TMUX_TMPDIR must be an absolute path without a slash at the end" >&2; exit 1 ;;
esac
if ! is_private "$TMUX_TMPDIR"; then echo "TMUX_TMPDIR is missing or not private" >&2; exit 1; fi
socket=$(mktemp -d "$TMUX_TMPDIR/t-XXXXXX")/s || exit 1

# Always name the socket. Otherwise tmux can choose your own server when the directory is missing.
terminal() {
  is_private "$TMUX_TMPDIR" && is_private "${socket%/*}" || return 1
  tmux -f /dev/null -S "$socket" "$@"
}
finish() {
  # kill-session can return while the agent is still running. Signal the pane's process group first.
  agent=$(terminal display-message -p -t =agent: '#{pane_pid}' 2>/dev/null) || agent=
  # Only a normal process ID is safe here, because 0 and 1 would reach other processes.
  case "$agent" in
    '' | 0* | 1 | *[!0-9]* | ??????????*) ;;
    *) kill -HUP -- "-$agent" 2>/dev/null || true ;;
  esac
  deadline=$((SECONDS + 8))
  while terminal has-session -t =agent 2>/dev/null; do
    if [ "$SECONDS" -ge "$deadline" ]; then
      terminal kill-session -t =agent 2>/dev/null || true
      break
    fi
    sleep 0.1
  done
}
wait_for() {
  for _ in $(seq 1 300); do
    if terminal capture-pane -p -t =agent: | grep -qF -- "$1"; then return; fi
    sleep 0.1
  done
  echo "Never found on the screen: $1" >&2
  return 1
}

trap finish EXIT
terminal new-session -d -s agent -x 150 -y 45 \
  -c "$DETERMINALISM_WORKSPACE" 'exec "$DETERMINALISM_COMMAND"' ||
  { trap - EXIT; echo "tmux did not start" >&2; exit 1; }
wait_for "for shortcuts"
terminal send-keys -t =agent: -l "$DETERMINALISM_PROMPT"
wait_for "$DETERMINALISM_PROMPT"
sleep 0.5
terminal send-keys -t =agent: Enter
wait_for "DONE"
```

- **Directories.** The command runs in your current directory, and relative paths in the options start
  there. The agent must run in `$DETERMINALISM_WORKSPACE`.
- **Environment.** The command gets the isolated environment, not yours. Only `PATH` and `TERM` are
  passed on. Add a variable with `--env NAME=value`, or pass the current one with `--env NAME`.
  Use `tmux -S` with an absolute socket path inside `TMUX_TMPDIR` for every command, including cleanup.
  After the session removes that directory, a plain `tmux` can reach your default server.
- **Streams.** Standard input, output and error belong to the command. The tool writes only its result,
  to standard error.
- **Live events.** `$DETERMINALISM_EVENTS` gets one JSON line per model request, before the agent
  receives the response. It has `request`, `method`, `path`, `status`, `outcome` and `toolResults`, and
  `issue` for a rejected request. The file appears with the first request.
- **Result.** `report.json` in the artifact directory has `ok` and `issues`, and the exit of your command in
  `command`. Choose the directory with `--artifacts-dir`.
- **Exit code.** 0 when the command and every check passed, 1 when one of them failed, and 2 when the
  command was not started. After a signal, it is 128 plus the number of the signal.
- **Time limit.** After `--timeout-ms` (120 seconds by default), or when the tool gets SIGINT, SIGTERM or SIGHUP, it passes a signal
  to the command and its process group, and waits up to 10 seconds. Use a trap to stop your terminal.

`determinalism --help` lists all options and variables. With `--model-only`, no agent CLI is needed.

## Who checks and stops what

The library checks the model requests, their tool results and the credentials. It does not see how your
agent ended, what was on its screen, or whether a hook ran. Check that in your program.

Stop the agent and its terminal before the session ends, and wait until they have exited. An agent needs
time to exit after the signal, and more on a busy machine. The library gives the processes in the sandbox
up to 2 seconds to exit, and then looks for a tmux server in the private directory. A process or a server
that still runs fails the session with a `cleanup` issue. The library names it and does not stop it.
`determinalism with` stops only the process group and the child processes of its command. When the command has ended
and nothing proves that a process of the group belongs to it, the result has a `cleanup` issue instead. To recognize
its processes, the tool sets `DETERMINALISM_LAUNCH_ID`, which works only on Linux. The command runs in its own session
and cannot open `/dev/tty`.

The session saves the [common artifacts](runs.md#saved-files) and live events in `events.jsonl`.
The external owner handles the agent's stdout and stderr. Keep the saved files for diagnosis or remove
the artifact directory when your test finishes.
