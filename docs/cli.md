# Command line

`determinalism with` runs your command next to a scripted model and checks the exchange when the command
ends. Your command starts the agent. [External sessions](external.md#from-the-command-line) has a complete
example with tmux.

```sh
npx determinalism with --agent claude --scenario moon.json --prompt "Write the note" -- bash test.sh
```

Everything after `--` is the command. It runs in the current directory with the
[isolated environment](isolation.md#environment) of the session.

## Options

| Option | Meaning |
| --- | --- |
| `--agent <name>` | `codex` or `claude`. Required |
| `--scenario <file>` | The [scenario](scenarios.md) as JSON, with one turn. Required |
| `--prompt <text>` | The message that your command sends to the agent. Required |
| `--binary <path>` | The agent executable. Default: the agent name, looked up on `PATH` |
| `--model-only` | Do not look for an agent executable |
| `--env <name[=value]>` | Pass a variable to the command. Without a value, pass the current one. Can be repeated |
| `--artifacts-dir <dir>` | An empty or new directory for the saved files. Default: a new temp directory |
| `--timeout-ms <number>` | Time limit for the command in milliseconds. Default: 120000 |
| `--help` | Show the options, variables and exit codes |

## Variables

The command gets these variables:

| Variable | Content |
| --- | --- |
| `DETERMINALISM_WORKSPACE` | Directory where the agent must work |
| `DETERMINALISM_COMMAND` | Path of the agent executable. Not set with `--model-only` |
| `DETERMINALISM_PROMPT` | The text of `--prompt` |
| `DETERMINALISM_EVENTS` | File with one JSON line per model request, updated during the run |
| `DETERMINALISM_ARTIFACTS` | Directory for the saved files |
| `DETERMINALISM_MODEL_URL` | Origin of the model server |
| `DETERMINALISM_API_KEY` | Dummy key for the model server |

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | The command and every check passed |
| 1 | The command or a check failed. `report.json` in the artifact directory has the details |
| 2 | The command was not started |
| 128 + signal number | A signal interrupted the run |
