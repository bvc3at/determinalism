# Decisions

One page per choice that is expensive to change or that people will question again. A page has the context,
the decision, and the consequences. To change a decision, add a new page and mark the old one as replaced.

1. [Run the real CLI and script only the model](0001-real-cli-scripted-model.md)
2. [Put our own server in front of AIMock](0002-loopback-server-in-front-of-aimock.md)
3. [Serve each step once, in order, and reject everything else](0003-strict-serving.md)
4. [Give each run its own environment](0004-environment-isolation.md)
5. [Separate model behavior from agent interaction](0005-model-and-interaction.md)
6. [Start a turn only for a request with the whole conversation](0006-history-proves-a-new-turn.md)
7. [Hold the response at a checkpoint](0007-checkpoints-hold-the-response.md)
8. [Resume by the agent's own ID, and prove it from the request](0008-resume-by-the-id-of-the-agent.md)
9. [Fork inside one run, with a model server for each conversation](0009-fork-in-one-run.md)
