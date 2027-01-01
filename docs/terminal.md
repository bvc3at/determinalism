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
in the same process.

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

## Terminal options

`openTerminal()` takes the [run options](runs.md#options) except `prompt`. `model` can also be a
[conversation](#several-turns). The following settings control the terminal.

| Option | Meaning |
| --- | --- |
| `cols`, `rows` | Size of the terminal, from 10 to 1000 each. Default: 120 and 40. In less than about 30 columns, the waits do not recognize the screen of Codex |
| `permissions` | `"scenario"` lets the agent use the scripted tools without asking. `"ask"` makes it ask. Default: `"scenario"` |
| `timeoutMs` | Time limit for the whole session, from the start of the agent. Default: 60 seconds |

## Driving the terminal

| Member | Meaning |
| --- | --- |
| `ready()` | Waits until the agent received the last reply of its turn, is idle and accepts a prompt. After `deny()`, the screen alone decides |
| `send(prompt)` | Waits until the agent is ready, enters the prompt without the whitespace around it, and submits it. A session takes one prompt per turn. The prompt needs at least one letter or digit. It must not contain tabs or other control characters, except `\n` for a new line |
| `expect(text)` | Waits until the agent shows a string or a match of a regular expression |
| `approve()`, `deny()` | Waits until the agent asks for a permission, and grants it once or cancels it |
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
- **Waiting.** `ready()`, `send()`, `expect()`, `approve()` and `deny()` take `{ timeoutMs }`, the limit for
  the whole call. The default is 30 seconds. For `send()`, this includes the time until the agent is ready.
  The limit of the session ends every wait. A wait that fails throws a `ScreenError` with the last screen and
  with the requests that the model rejected. No fixed delays are needed.
- **Turns that never end.** When the model rejected a request, or when you interrupt the agent with keys through
  `tui`, its turn has no last reply. Then `ready()` fails at its limit, also when the agent looks idle.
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

- **End of the agent.** The library asks the agent to quit, then stops it and its remaining processes. An
  agent that ended earlier with an exit code other than 0 fails the session. The time limit of the session
  stops the agent, but only `finish()` or `close()` saves the files and deletes the sandbox. Keep `close()`
  in a `finally` block.

## Saved files

Alongside the [common artifacts](runs.md#saved-files), the terminal saves the last screen before
shutdown in `screen.txt` and an asciicast recording in `terminal.cast`. Read their paths from
`result.artifacts.screen` and `result.artifacts.recording`. Both files can contain prompts, local paths
and tool output. Review them before sharing them.
