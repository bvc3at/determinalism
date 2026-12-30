# 5. Separate model behavior from agent interaction

## Context

A transcript parser test can start a headless agent. A wrapper may already own the process and send
input through a terminal. Both tests might need the model to request the same command, wait for its
output and reply. Putting launch options or keystrokes in that sequence would tie it to one test.

## Decision

A [scenario](../scenarios.md) describes only the model's part of the exchange. Its steps specify tool
calls, expected results and replies. The caller supplies the prompt separately and chooses how to
interact with the agent. In 0.1, the library provides a headless `run()` for this interaction.

The agent profile translates steps into native calls. Each run keeps its own position in the scenario
and its own journal.

## Consequences

- Tests can reuse one scenario with different prompts or run it concurrently. Two agents can share it
  when both support the required tools.
- Scenarios are plain data. With JSON-compatible tool inputs, another language can produce the same
  steps by writing JSON.
- Terminal layout, input timing and permission dialogs belong to the code that drives the agent.
  The model can wait for a tool result without knowing how the user approved the call.
