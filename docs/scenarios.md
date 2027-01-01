# Scenarios

A scenario is a list of model actions. It is plain data and does not know the prompt, the process,
or the agent. One scenario can drive several agents and parallel runs.

```ts
import { reply, scenario, shell } from "determinalism";

const model = scenario([
  shell("npm test", { expect: "0 failing" }),
  reply("All tests pass."),
]);
```

`scenario()` validates the steps and returns an immutable copy. `turn(...steps)` is a short form of
`scenario(steps)`.

## Steps

| Step | Codex | Claude Code |
| --- | --- | --- |
| `shell(command)` | `exec_command` | `Bash` |
| `read(path)` | not available | `Read` |
| `write(path, content)` | not available | `Write` |
| `tool(name, input)` | any top-level function tool | any native tool |
| `reply(text)` | final message | final message |
| `checkpoint(name)` | waits for a handler | waits for a handler |

Paths are relative to the workspace. A step without a native tool fails before the agent starts. The
last step must be a `reply`, which ends the turn. A [checkpoint](checkpoints.md) lets a test look at the
history before the next step. It sends nothing to the agent and has no step number.

## Expectations

Every tool step accepts these options:

- `expect`: text that the tool result must contain. It must not be empty. The whole result is searched,
  and for Codex commands that includes the status lines above the output.
- `expectError`: set it to `true` when the call is supposed to fail. By default, a failed call fails
  the run. This check needs an agent that reports the status. Codex reports it only for commands that
  it started. To script a command that Codex refuses, use `tool()` and check the message with `expect`.
- `id`: the call ID. The default is generated from the step number, so it is the same in every run. An ID
  is unique in the scenario and has 1 to 64 letters, digits, `_` or `-`.

## Conversations

A scenario is one turn: it answers one user message and ends with one reply. Put turns in order with
`conversation()` to answer several messages.

```ts
import { conversation, reply, shell, turn } from "determinalism";

const saveNote = turn(shell("echo one > note.txt"), reply("SAVED"));
const readNote = turn(shell("cat note.txt", { expect: "one" }), reply("It says one."));

const model = conversation(saveNote, readNote, readNote);
```

A turn can occur several times, and each time the agent must run its commands again. Every turn also works
as a scenario on its own. A conversation contains only turns, not other conversations. `conversation()` needs
at least one turn and returns an immutable copy, so several sessions can use it. Its JSON form is
`{ "turns": [{ "steps": [...] }, { "steps": [...] }] }`.

Use a conversation in [a terminal](terminal.md#several-turns) or with
[an agent that you start yourself](external.md#several-turns). `run()` and `determinalism with` play one
turn and reject a conversation.

- **A new turn needs its history.** The first request of a turn must have the prompt of this turn. Every request
  after the first one must also come from the same conversation of the agent, and have all earlier tool calls and
  replies of the model there, in the same order. A call must keep its tool and its input.
  A repeated request, a late result or a new conversation does not start or continue a turn, even when all
  texts are the same. The agent can continue its conversation [after a restart](terminal.md#restart-the-agent).
  A [fork](terminal.md#fork-the-conversation) begins a new conversation with the history of the one before.
  Your own program can also start a turn [in another conversation](external.md#several-conversations), or in a new
  one, when it says which replies must be there.
- **Call IDs.** A call ID is unique in the whole conversation. Leave out `id` in a turn that you use more than
  once. The generated IDs of the first turn are the same as those of the scenario on its own. Later turns also
  have the number of the turn in them, and those of a fork have the number of the fork.
- **Results.** In the journal and in issues, `turn` and `step` name the position, both from 1. The journal record
  of a rejected request has the reason in `issue`. `conversationId` is the ID that the agent gave to its
  conversation. A scenario on its own has only `step`, and its reasons are only in the issues of the result.

## Background requests

An agent can send requests next to the conversation, for example to generate a title. The library knows
the title requests of the supported agents. It checks the structure of the last user message and
excludes requests with tool results. To accept other background requests, pass rules in the
[`background` option](runs.md#options) of a run.

A rule is `{ name, textIncludes, reply }`. It accepts a request that offers no tools and contains
`textIncludes` anywhere in its instructions or conversation, including earlier messages. The match is
case-sensitive, so choose a specific text. `reply` is the answer, and `name` labels the request in the
journal. A request without tools can match only a background rule and never a scenario step.
