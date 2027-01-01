# 8. Resume by the agent's own ID, and prove it from the request

## Context

An application that restarts an agent must continue the right conversation. When it picks another one, or when the
agent silently starts a new one, the test can still see the same prompt, the same reply and the same files. Both
agents can also continue the newest conversation of a directory. That is the wrong one as soon as there are two.

## Decision

The agent keeps the history, and the library never copies or writes it. Each request of an agent names its
conversation with an ID that the agent made. `resume()` starts the agent with exactly this ID.

The proof is the next request. It must have the same ID and everything that the model said before. The model server
checks both before it serves the turn. It also checks the ID in the first turn, because a result can come from
another conversation than its call. After the last turn there is no such request, so `resume()` refuses to start.

An external owner decides itself which conversation it continues. It can say what the model must have said there,
with `includes` and `excludes`. The server compares only the earlier replies in the request, and not the new prompt,
the instructions or the tools. A conversation that already had a turn in the session still needs its whole history.

## Alternatives

- To repeat the earlier messages in the prompt of a new process tests nothing of the agent's own restart.
- A comparison of the transcripts needs a parser, which is often the code under test. It also shows only what is on
  the disk, and not what the agent sends to the model.
- The ID alone does not show that the history is complete. The history alone does not tell a conversation from its
  copy.

## Consequences

- A test can use the same prompt and the same reply in every conversation. Only one earlier reply must differ.
- The library must know where each agent puts its ID, and how each agent resumes. Both facts are in its profile.
- A client that sends no ID can have several turns, but no restart in a terminal.
