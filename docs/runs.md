# Runs

`codex.run()` and `claude.run()` start the agent once, without a terminal. They resolve only when every
check passed.

## Options

| Option | Meaning |
| --- | --- |
| `model`, `prompt` | The [scenario](scenarios.md) and the user message. Both are required |
| `files` | Files to create in the workspace, by relative path |
| `args`, `env` | Extra arguments and environment variables for the agent. See [Environment](isolation.md#environment) |
| `binary` | Path or name of the executable. Default: `codex` or `claude` from `PATH` |
| `timeoutMs` | Time limit for the agent process in milliseconds. Default: 60 seconds. Setup and cleanup take extra time, so give an outer test timeout some margin |
| `artifactsDir` | An empty or new directory for the saved files. Default: a new temp directory |
| `background` | Extra optional requests to accept. See [Background requests](scenarios.md#background-requests) |

## What is checked

- Each step is served once, and only to a request that carries the prompt or the result of the
  current call. Results from the history do not count.
- Every other request is rejected and fails the run. This covers duplicates, wrong call IDs, wrong
  results, and unknown paths.
- Known background requests, such as title generation, may appear or not. They must offer no tools,
  and they never consume a step.
- All steps were served, the agent exited with code 0 in time, and it reported the scripted reply.
- No request to the model server carried an `x-api-key` or `Authorization` value other than the dummy
  key.

## Errors

`run()` throws a `SetupError` when the agent could not be started. The agent did not run, so there is no
result and there are no saved files.

It throws a `RunError` when a check failed. The message lists every issue, and only this error has an
`error.result`, with the same data as a successful run. [Troubleshooting](troubleshooting.md) explains the
issue codes.

## Saved files

Successful runs and runs that fail with a `RunError` save the same files in `result.artifacts.dir`:

| File | Content |
| --- | --- |
| `report.json` | Machine-readable summary with `ok`, `issues`, versions, and timing |
| `journal.json` | Every request to the model server, with its body |
| `transcripts/` | The transcripts that the agent wrote |
| `workspace/` | The workspace as the agent left it |
| `stdout.log`, `stderr.log` | Output of the agent |

A file that cannot be saved is reported as an `artifacts` issue, and the others are still saved.

These files stay after the run, and you decide when to delete them. They contain prompts and absolute
paths, so review them before you share them.
