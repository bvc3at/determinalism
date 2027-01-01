# 7. Hold the response at a checkpoint

## Context

An incremental parser, a hook or a status display works while the agent writes its history. A test of it needs
the files at a known moment. With a fixed delay, the test is slow or depends on the speed of the machine.

## Decision

A scenario can name the moment before a response with `checkpoint()`. The server validates the request, takes the
step, and then waits for the handler of the session. No part of the response is sent before, not even its
status. A failed handler ends the exchange with an error, and its original error stays available.

The name is in the scenario and the function is not. The scenario stays plain data, as in
[decision 5](0005-model-and-interaction.md).

A snapshot is separate from the checkpoint. It copies the files and repeats this until a condition of the test is
met. The library does not know the format of the records.

## Alternatives

- AIMock can hold a stream itself, but only a streamed response and only after its headers.
- A callback as a step would make a scenario impossible to save as JSON or to share between tests.
- To stop the agent process would also stop it from writing the file that the test waits for.

## Consequences

- The test can see the result of a call in the history before the agent knows the reply.
- A record that an agent keeps in memory until the next response cannot be checked at a checkpoint. We test for each
  agent which records are on the disk. See [Compatibility](../compatibility.md#checkpoints).
- An agent that gives up waiting ends the exchange. The run then fails with the checkpoint as the reason.
