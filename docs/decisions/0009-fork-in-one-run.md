# 9. Fork inside one run, with a model server for each conversation

## Context

An application can let an agent fork a conversation, and then it has two of them with the same start. Its bugs are easy
to miss: it continues the wrong one, or a new one, and the prompt, the reply and the files still look right. A test
needs both conversations at the same time and in the same place, because the agent keeps its history in its home.

## Decision

The agent makes the fork itself, with `codex fork <id>` or `claude --resume <id> --fork-session`. The library never
copies, writes or changes a transcript.

A run owns the sandbox, and its conversations share it. `fork()` starts the new conversation in a terminal of its own
and gives it a model server of its own, with its own turns, journal, checkpoints and saved files. The address of this
server is an argument or a variable of the new process, because the configuration in the home belongs to all of them.

The first request of the fork is the proof. It must have exactly what the model said before the fork, and an ID that no
conversation of the run had.

The fork reads the history from the disk, and an agent can write its last reply later than it shows it. Each reply has a
random ID, which the agents save with it. `fork()` waits until a complete line of a transcript has this ID.

The conversations take turns one after the other. The first one owns the run, and its end also ends the forks. A fork
cannot fork again. At this end, all processes and servers stop before any file of an open fork is copied. So a copy that
takes long keeps no agent alive, and no agent changes the workspace during it. For the same reason, no turn and no process
starts while a closed conversation still saves its files. Each call checks this directly before the prompt or the process,
because another conversation can start to close during every earlier wait. The copy in turn waits for a process that is
already starting.

Two agents then work in one directory, and each cleanup finds the processes of the other. So the launches of a run ask
each other. What one of them proves to be its own gets no signal from another, and is no leftover.

## Alternatives

- One server for all conversations must tell them apart by the ID in a request. A title request has another ID, and an
  agent that continues the wrong conversation would get the answer of that one.
- A second sandbox with a copy of the home would test the copy, and not the fork of the agent.
- To wait for some time before the fork is slow, and still wrong on a busy machine.
- Turns at the same time would make the order of the changes in the workspace random.

## Consequences

- The generated call IDs of a fork have its number in them, because the calls before the fork are in its history too.
- The library must know how each agent forks and how one process gets another model address. Both facts are in its
  profile.
- The proof is a new ID and the same replies and tool calls in the same order, as for [every
  turn](0006-history-proves-a-new-turn.md). It does not compare the earlier prompts. So when the model said the same in two
  conversations, it does not prove which one the agent copied. A test gives each conversation a reply of its own.
- A copy that never ends also holds back the other conversations, until their time limit. Only `close()` still stops them.
- A turn that already runs can change the files that a closing conversation copies. The caller must wait for its end.
- An agent that does not save the ID of a response cannot fork in a terminal.
- An external owner can fork as it likes. It checks the history with `includes` and `excludes`, and the ID in the
  journal.
