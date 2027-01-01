# Agents in a terminal

`openTerminal()` starts the real agent in a terminal of its own and gives your test the keyboard and the
screen. Install the optional driver in the project that runs your tests.

```sh
npm install --save-dev @microsoft/tui-test@^0.1.2
```

Headless runs and [external sessions](external.md) work without the driver. If it is missing,
`openTerminal()` throws a `SetupError`.

```ts
import { claude, reply, scenario, write } from "determinalism";
import { openTerminal } from "determinalism/terminal";

const model = scenario([write("moon.md", "Full moon\n"), reply("DONE")]);
const terminal = await openTerminal(claude, { model });
try {
  await terminal.ready();
  await terminal.send("Write the note");
  await terminal.expect("DONE");
  await terminal.finish();
} finally {
  await terminal.close();
}
```

The scenario does not know the prompt. `send()` tells the model which message to wait for, and then
enters it.

## Several turns

With a [conversation](scenarios.md#conversations), the session takes one prompt for each turn. All turns run
in the same process, unless you [restart the agent](#restart-the-agent).

```ts
import { claude, conversation, reply, shell, turn } from "determinalism";
import { openTerminal } from "determinalism/terminal";

const saveNote = turn(shell("echo one > note.txt"), reply("SAVED"));
const readNote = turn(shell("cat note.txt", { expect: "one" }), reply("It says one."));

const terminal = await openTerminal(claude, { model: conversation(saveNote, readNote, readNote) });
try {
  await terminal.send("Save a note");
  await terminal.expect("SAVED");
  await terminal.send("Read it");
  await terminal.expect("It says one.");
  await terminal.send("Read it");
  await terminal.expect("It says one.");
  await terminal.finish();
} finally {
  await terminal.close();
}
```

`send()` first waits until the agent received the last reply and is idle. Then `expect()` sees only the output
of the new turn, also when the prompt and the reply are the same as before. `send()` returns before the turn
ends, so you can still call `approve()` or `deny()`. A second `send()` at the same time is rejected. After
`deny()`, the turn has no reply, so no other prompt can follow.

[`conversation.test.ts`](../examples/conversation.test.ts) tests a parser with such a session.

## Restart the agent

`stop()` ends the agent between two turns, and `resume()` starts it again. The new process continues the same
conversation. With the model from above:

```ts
await terminal.send("Save a note");
await terminal.expect("SAVED");

await terminal.stop();
const paths = await terminal.history.snapshot();
await terminal.resume();

await terminal.send("Read it", { history: { includes: ["SAVED"] } });
await terminal.expect("It says one.");
```

- **What stays.** The workspace, the home of the agent, the model with its position, the journal and the history.
  The time limit of the session goes on while the agent is stopped.
- **The same conversation.** `resume()` uses the ID that the agent gave to its conversation, and never the newest
  one in the directory. The next turn proves it: its requests must have the same ID and everything that the model
  said before. A new or a wrong conversation fails, even when the screen looks right.
- **Only after a turn.** `stop()` waits until the turn is complete and the agent is idle. When the turn does not
  end, for example after `deny()`, `stop()` fails and the agent goes on. Every process needs a turn of its own before
  `stop()`, also after `resume()`, because only a request shows which conversation the process has. `stop()` also works
  after the last turn, for example to look at the history. `resume()` needs a turn that is left, and an ID that the
  agent sent with its requests. Codex and Claude Code always send one.
- **One call at a time.** Wait for `send()`, `stop()` and `resume()` before you call another one of them.
- **When `stop()` fails,** the agent can still run, for example because it ignored the keys that end it. When it
  ends a moment later, `resume()` works. When it ended but left a process that cannot be stopped, the error names this
  process, and `resume()` tries to stop it again before it starts the agent. When the library could not list the
  processes, something can still run that it does not know. Then `resume()` stays refused for the rest of the session,
  and `close()` reports a `cleanup` issue. The same applies when a process has the group of the agent, or lost its
  parent while the library looked and works outside the sandbox, and nothing proves that it belongs to the agent.
- **When another program works in the workspace,** such as a watcher of your test, the library does not stop it. It
  cannot tell whether the agent started it, so `stop()` ends the agent but fails with the ID of the process. Stop your
  program, and then `resume()` works. Better, stop it before `stop()`.
- **When `resume()` fails,** a new process can already belong to the session. If it only needs more time, wait
  with `ready()`. In every case, `close()` ends what is left, or reports a `cleanup` issue when something can still
  run. After a `SetupError`, no agent was started, and you can call `resume()` again.
- **While the agent is stopped,** only `journal()`, `history`, `resume()`, `finish()` and `close()` work. The first
  terminal can also [`fork()`](#fork-the-conversation).
- **After `resume()`,** the agent draws the earlier turns again. `expect()` searches the whole screen until the next
  `send()`. The size of the terminal stays, also after `tui.resize()`, but `tui` is a new object.
- **The earlier replies.** With `history`, the model also checks what it said before, when the first request of the
  turn arrives. `send()` does not wait for this check. A request without the expected history is rejected, so
  `finish()` fails and `close()` has an `unexpected-request` issue. Each text in `includes` must occur in an earlier
  reply, and no text in `excludes` may. The prompt, the instructions and the tool calls do not count. Give at least
  one text, and no empty one, or leave out `history`. Otherwise `send()` throws a `SetupError`. `send()` copies both
  lists at once, so later changes to them have no effect.

[`incremental-parser.test.ts`](../examples/incremental-parser.test.ts) follows a transcript across a restart.

## Fork the conversation

`fork()` lets the agent copy its conversation between two turns. The copy goes on in a process and a terminal of its own,
and the first conversation stays as it is.

```ts
import { claude, conversation, reply, turn } from "determinalism";
import { openTerminal } from "determinalism/terminal";

const say = (text: string) => turn(reply(text));
const parent = await openTerminal(claude, { model: conversation(say("PLAN"), say("PLAN A")) });
try {
  await parent.send("Make a plan");
  await parent.expect("PLAN");

  const fork = await parent.fork({ model: say("PLAN B") });
  await fork.send("Go on");
  await fork.expect("PLAN B");
  await fork.finish();

  await parent.send("Go on");
  await parent.expect("PLAN A");
  await parent.finish();
} finally {
  await parent.close();
}
```

- **The model.** `model` has only the turns after the fork. It is a scenario or a conversation, and its turns count from
  1. `checkpoints` has the [handlers](checkpoints.md) for it, and `timeoutMs` limits the call. Everything else comes
  from the options of the parent, such as `args`, `env`, `background` and `permissions`. The terminal gets the size that
  the last process of the parent had at its start, or after `resize()` or `stop()`.
- **The proof.** The first request of the fork must have an ID that no conversation of the session had, and exactly what
  the model said before the fork. An agent that continues the parent, starts without a history or misses a turn fails,
  even when the prompt and the reply are right. The check compares the replies and the tool calls of the
  model in their order, and not your earlier prompts. When the model said the same in two conversations, it does not prove
  which one the agent copied. So [give each conversation a reply of its own](#tell-conversations-apart).
- **When.** The parent needs at least one complete turn. It can run, be stopped, or have just been resumed. `fork()`
  waits until all turns have ended and until the last reply is in the transcript of the agent.
- **One turn at a time.** Both agents work in the same workspace. `send()` and `fork()` wait until the other conversation
  has finished its turn. After `deny()`, or when the model rejected a request, that turn never ends. Then close that
  terminal. Only one `send()`, `stop()`, `resume()` or `fork()` can go on in the whole session.
- **Saved workspaces.** While a closed terminal still ends its process or copies its files, `send()`, `resume()` and `fork()`
  of the others wait, so that the copy does not change halfway. This also counts for a terminal that closes while such a
  call already waits for something else. At its limit, the call fails, and its prompt is not used up. When a process is
  just starting, the copy waits until the agent is ready or the start failed. When `resume()` reached its limit before the
  agent was ready, the copy waits only for the process. Then call `ready()` before you close the other terminal. The library cannot hold back a turn whose
  prompt `send()` already enters. Wait for the reply in the other terminal before you close this one. Otherwise the copy
  can have a part of that turn. The same applies to programs of your own that write to the workspace.
- **Restarts.** Each terminal has its own `stop()` and `resume()`, in any order. Each one continues its own conversation,
  whichever was active last.
- **The end.** `finish()` or `close()` of the fork ends only the fork. The parent and the sandbox stay. The end of the
  parent ends the session, and also ends each fork that is still open. The issues of such a fork are also in the result of
  the parent, and their messages start with the number of the fork, such as `Fork 1:`. When you ended a fork yourself, you
  have already seen its issues. Then the parent repeats only what still could not be stopped. First, all agents and model
  servers end, also when something fails or a copy takes long. Then the files are saved, and the sandbox goes away last.
- **When `fork()` fails,** the parent stays usable, and the new process ends. When the call reaches its limit, the start
  and the end of this process can go on in the background, and the next call or `close()` waits for it. When a process had
  already started, `result.forks` of the parent has its result and its saved files, but the parent does not repeat its
  issues. After a `SetupError`, no agent was started.
- **The time limit** of the session includes its forks.
- **More than one.** The parent can fork again, also after it closed a fork. A fork cannot fork.
- **Call IDs.** The generated IDs of the first fork start with `call_det_fork1_` or `toolu_det_fork1_`. Your own `id`
  must differ from those before the fork.

### Tell conversations apart

Give each conversation a reply of its own before the turn that you check. Then the last prompt and the last reply can be
the same everywhere:

```ts
const parent = await openTerminal(claude, {
  model: conversation(say("PLAN"), say("PLAN A"), say("DONE")),
});
// After the turn with PLAN:
const fork = await parent.fork({ model: conversation(say("PLAN B"), say("DONE")) });
```

Send "Go on" and "Finish" to both. When the agent answers "Finish" in the wrong conversation, its history has `PLAN B`
instead of `PLAN A`, and the request is rejected. With `PLAN A` in both, only the ID can show the mistake. A new fork has a
new ID in any case, so a copy of the wrong conversation would pass.

`result.forks` of the parent has the results of its forks in order.
[`fork.test.ts`](../examples/fork.test.ts) tests a reader of such conversations. A program that starts the agent itself
can fork [in its own way](external.md#forks).

## Terminal options

`openTerminal()` takes the [run options](runs.md#options) except `prompt`. `model` can also be a
[conversation](#several-turns). The following settings control the terminal.

| Option | Meaning |
| --- | --- |
| `cols`, `rows` | Size of the terminal, from 10 to 1000 each. Default: 120 and 40. In less than about 30 columns, the waits do not recognize the screen of Codex |
| `permissions` | `"scenario"` lets the agent use the scripted tools without asking. `"ask"` makes it ask. Default: `"scenario"` |
| `timeoutMs` | Time limit for the whole session, from the first start of the agent. Default: 60 seconds |

## Driving the terminal

| Member | Meaning |
| --- | --- |
| `ready()` | Waits until the agent received the last reply of its turn, is idle and accepts a prompt. After `deny()`, the screen alone decides |
| `send(prompt)` | Waits until the agent is ready, enters the prompt without the whitespace around it, and submits it. A session takes one prompt per turn. The prompt needs at least one letter or digit. It must not contain tabs or other control characters, except `\n` for a new line. The option `history` [checks the earlier replies](#restart-the-agent) |
| `expect(text)` | Waits until the agent shows a string or a match of a regular expression |
| `approve()`, `deny()` | Waits until the agent asks for a permission, and grants it once or cancels it |
| `stop()`, `resume()` | Ends the agent after a turn, and [starts it again](#restart-the-agent) |
| `fork({ model })` | Continues [a copy of the conversation](#fork-the-conversation) in a terminal of its own |
| `resize(cols, rows)` | Changes the size of the terminal |
| `screen()` | The text on the screen now |
| `tui` | The [`TuiTest`](https://tui-test.dev/docs/api/javascript/) object of the driver, for other keys, the mouse, colors or screenshots |
| `history` | [Snapshots](checkpoints.md#copy-the-history) of the transcripts while the session is open |
| `journal()`, `version`, `workspace`, `artifacts` | As in a session for [an agent that you start yourself](external.md#from-typescript) |
| `finish()` | Ends the agent, checks the exchange, saves the files and cleans up. Throws a `TerminalError` with a `result` when a check failed |
| `close()` | Does the same without throwing for a failed check. Safe in `finally`, also after `finish()` |

- **New output.** After `send()`, `expect()` searches only below the prompt. The banner, the prompt itself,
  the input area and the status line do not count. It sees what is on the screen, so text that scrolled out
  is not found, and Markdown appears as the agent draws it. A string also matches when it is wrapped between
  two words, but not when a word is split. Use a regular expression for that.
- **Waiting.** `ready()`, `send()`, `expect()`, `approve()`, `deny()`, `stop()`, `resume()` and `fork()` take
  `{ timeoutMs }`, the limit for the whole call. The default is 30 seconds. For `send()`, this includes the time
  until the agent is ready. When `stop()`, `resume()` or `fork()` reaches its limit while a process ends or starts, the
  session completes this in the background, and the next wait or `close()` waits for it.
  The limit of the session ends every wait. A wait that fails throws a `ScreenError` with the last screen and
  with the requests that the model rejected. No fixed delays are needed.
- **Turns that never end.** When the model rejected a request, or when you interrupt the agent with keys through
  `tui`, its turn has no last reply. Then `ready()` fails at its limit, also when the agent looks idle.
- **Start of the agent.** The driver has 15 seconds to report a new process, whatever the limit of the call is.
  Without a valid answer, no agent starts, and `openTerminal()`, `resume()` or `fork()` throws a `SetupError`.
- **Permissions.** With `permissions: "ask"`, Codex asks for every `shell()` step, and it runs an approved
  command outside its sandbox. Claude Code asks for the tools that change something. It does not ask for
  commands that it knows as harmless, such as `printf`.
- **Denied or incomplete sessions.** After `deny()`, the agent does not ask the model again. The rest of the
  scenario is missing, so `finish()` fails. Use `close()` and check its `issues`:

  ```ts
  import assert from "node:assert/strict";

  await terminal.deny();
  const { issues } = await terminal.close();
  assert.deepEqual(issues.map(({ code }) => code), ["missing-step"]);
  ```

- **End of the agent.** The library asks the agent to quit, then stops it and its remaining processes. It stops only
  a process that it can still recognize. When it cannot list the processes, or cannot prove that one of them
  belongs to the agent, it reports a `cleanup` issue, and something can still run. An agent that ended earlier with an
  exit code other than 0 fails the session. After the library asked it to quit,
  also in `stop()`, its exit code does not fail the session. To check it, read `exitCode` in `result.processes`.
  The time limit of the session stops the agent, but only `finish()` or `close()` saves the files and deletes the
  sandbox. Keep `close()` in a `finally` block.

## Saved files

Alongside the [common artifacts](runs.md#saved-files), the terminal saves the last screen before
shutdown in `screen.txt` and an asciicast recording in `terminal.cast`. Read their paths from
`result.artifacts.screen` and `result.artifacts.recording`. Both files can contain prompts, local paths
and tool output. Review them before sharing them.

After a restart, these two files come from the last process of the agent. The files of the processes before have a
number, such as `screen-1.txt` and `terminal-1.cast`. `result.processes` and `report.json` list every process of the
agent in order, with its `pid`, `exitCode`, `screen` and `recording`. `exitCode` is `null` when a signal ended the
process, or when the terminal did not report its end. `result.exitCode` is the one of the last process.

A [fork](#fork-the-conversation) saves the same files in `fork-1`, `fork-2` and so on, inside the directory of the parent.
Its `report.json`, `journal.json` and recordings have only its own part. `report.json` of the parent lists the reports in
`forks`. The conversations share the workspace and the home of the agent, so `workspace` and `transcripts` have the files
of all of them, as they were when that terminal closed. To find the transcript of one conversation, look for its
`conversationId` from `journal()` in the name of the file. The transcript of a Codex fork has only the turns after the
fork, and names the conversation before it. The one of Claude Code has the earlier turns too.
