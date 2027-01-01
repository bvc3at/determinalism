# Checkpoints and history

A parser that follows a session must work while the agent still writes its transcript. A checkpoint stops the
model at a known moment, and a snapshot copies what is on the disk at that moment.

## Stop before a response

`checkpoint(name)` stands before the response that it holds. It is part of the scenario, so it is plain data.
The handler belongs to the session.

```ts
import assert from "node:assert/strict";
import { checkpoint, claude, reply, shell, turn } from "determinalism";

const model = turn(shell("echo one > note.txt", { id: "save" }), checkpoint("saved"), reply("SAVED"));

await claude.run({
  model,
  prompt: "Save a note",
  checkpoints: {
    async saved({ history }) {
      const paths = await history.snapshot({ until: (paths) => hasResult(paths, "save") });
      assert.deepEqual(parser.newCommands(paths), ["echo one > note.txt"]);
    },
  },
});
```

`hasResult()` and `parser` are yours. [`incremental-parser.test.ts`](../examples/incremental-parser.test.ts) is a
complete example.

The model first checks the request that asks for the response. In the example, this request has the result of
`save`. Then it calls the handler and waits. The agent gets nothing of `SAVED` until the handler is done.

| Field | Meaning |
| --- | --- |
| `name` | Name of the checkpoint |
| `turn` | Number of the turn. The handler is called once for each turn that has the checkpoint. A scenario on its own has turn 1 |
| `history` | The transcripts at this moment. See [Copy the history](#copy-the-history) |

- **Where.** A checkpoint can stand before each tool call and before the reply. Its name must be unique in its
  turn. It has no number, so it does not change the step numbers or the call IDs.
- **Without a handler,** a checkpoint does nothing. The same scenario works with and without handlers, and also
  with `determinalism with`. A handler for a name that the model does not have is a `SetupError`.
- **With every session.** `run()`, `open()`, `openModel()`, `openTerminal()` and `fork()` take `checkpoints`.
- **At the same time,** the agent can go on with other work. The model still answers
  [background requests](scenarios.md#background-requests), such as one for a title.
- **In the journal,** the request that waits has the status 0. Its `outcome` already names the step, but the step
  counts as served only when the response starts, and the checkpoint can still fail. The line in `events.jsonl`
  follows when the response starts, so it can come after the line of a later request. Use the field `request` for
  the order.

## When a check fails

When the handler throws, the agent gets an error and never the held response. The session fails with the
issue `checkpoint`, and the `cause` of the `RunError`, `SessionError` or `TerminalError` is the error that the
handler threw. In a terminal, every wait of this terminal ends at once with a `ScreenError` that has the same `cause`.
With a [fork](terminal.md#fork-the-conversation), the other conversation can go on. When the parent ends the fork, the
result of the parent also has the issue.

The checkpoint also fails when the agent closes the connection or the session ends before the handler is done.
The library cannot stop your function then. A snapshot that it waits for ends with a `SnapshotError`, and you end
any other work yourself. The time limit of `run()` and `openTerminal()` includes the handler. `open()` and
`openModel()` have no time limit, so there a handler can wait until `finish()` or `close()`.

A served step tells what the model sent. It does not prove that the agent received the whole response. Check
the output or the history of the agent for that.

## Copy the history

`history.snapshot()` copies the transcripts as they are on the disk and returns the paths of the copies.

| Option | Meaning |
| --- | --- |
| `until(paths)` | Takes new copies until this function returns `true`. The result is exactly the copies that it accepted. An error that it throws ends the wait |
| `timeoutMs` | Time limit for the whole call. Default: 30 seconds |

Besides the handlers, `openTerminal()` and `open()` offer `history` at any time before the session ends,
also while the agent is [stopped](terminal.md#restart-the-agent).

```ts
await terminal.send("Read it");
await terminal.expect("It says one.");
const paths = await terminal.history.snapshot({ until: (paths) => hasReply(paths, "It says one.") });
```

- **The model can be ahead of the disk.** A request with a result, or a reply on the screen, does not mean that the
  record is in the transcript. Claude Code writes its records a moment later. Use `until` for the record that
  you need.
- **The last line can be incomplete,** even in the middle of a character. Read only complete lines in `until`. To
  test your parser with incomplete lines, write a part of a saved copy to a file.
- **Files are copied one after the other,** so two files can come from different moments.
- **After a [fork](terminal.md#fork-the-conversation),** a snapshot of each terminal has the transcripts of all
  conversations of the session. First select the file by the `conversationId` from `journal()`, which is in its name, and
  then look for the record.
- **Copies stay** in `snapshots/1`, `snapshots/2` and so on in the [saved files](runs.md#saved-files). Below that
  directory, a copy has the same path as the final one below `transcripts`. A parser can use the file name to
  recognize a transcript. Each new copy replaces the one that `until` rejected, at the same path. So read what you
  need in `until`, and do not keep a path for later. The paths that `snapshot()` returns, and those of a
  `SnapshotError`, stay as they are.
- **When the time is over,** or when the session ends first, `snapshot()` throws a `SnapshotError`. Its `paths` are
  the last copies that `until` saw.

Take the expected commands from your scenario, and the call IDs from it or from `journal()`. Then `until` does
not depend on the parser that you test.
