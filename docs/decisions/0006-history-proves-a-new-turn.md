# 6. Start a turn only for a request with the whole conversation

## Context

A test of an incremental parser repeats a turn on purpose: the same message, the same command and the same
reply. Then the text of a request cannot tell the second turn from a repetition of the first one. An agent
can repeat a request after a lost connection, and it can lose its history without saying so.

## Decision

The test announces the message of each turn before the agent gets it. Every request of a later turn must
contain all tool calls and replies that the model sent before, in the same order. The server compares them with
what it really sent. The first request of the turn must also contain the message.

The protocols do not promise that an agent keeps the input of a call exactly as it came. So the server takes the
input from the first request that repeats the call, and compares every later request with it.

The server decides once, when a request arrives, and keeps the reason of a rejection. Later messages and steps
do not change it.

## Alternatives

- To count requests or to wait for some time accepts a repeated request as a new turn.
- The IDs of tool calls are unique, but a turn can consist of a reply only.
- The native transcript shows the turns too, but each agent has its own format, and a parser of this format is
  often the code under test.

## Consequences

- A new conversation cannot pass as a continued one, even when the final reply is correct.
- An agent that shortens or summarizes its history fails the run.
- Before the first turn, the server accepts any history, because the agent can continue an older conversation.
