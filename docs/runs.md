# Runs

`codex.run()` and `claude.run()` start the agent once, without a terminal. They resolve only when every
check passed.

## Options

| Option | Meaning |
| --- | --- |
| `model`, `prompt` | The [scenario](scenarios.md) and the user message. Both are required. A run has one turn, so it does not accept a [conversation](scenarios.md#conversations) |
| `files` | Files to create in the workspace, by relative path |
| `args`, `env` | Extra arguments and environment variables for the agent. See [Environment](isolation.md#environment) |
| `binary` | Path or name of the executable. Default: `codex` or `claude` from `PATH` |
| `timeoutMs` | Time limit for the agent process in milliseconds. Default: 60 seconds. Setup and cleanup take extra time, so give an outer test timeout some margin |
| `artifactsDir` | An empty or new directory for the saved files. Default: a new temp directory |
| `background` | Extra optional requests to accept. See [Background requests](scenarios.md#background-requests) |
| `checkpoints` | Functions to call before a response of the model, by name. See [Checkpoints and history](checkpoints.md) |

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
- No process of the run is left. When one could not be stopped, or when nothing proves whether it belongs to
  the agent, the run fails with a `cleanup` issue. See [Known limits](isolation.md#known-limits).

## What your test checks

Check the effects your code depends on. For a file edit, read the saved file in `artifacts.workspace`
and compare its contents with what you expected. For a [hook](../examples/claude-hook.test.ts), check the
event the hook received.

The library copies the transcripts the agent wrote. A successful run can have no transcripts, for
example when Codex runs with `--ephemeral`. A [parser test](../examples/transcript-parser.test.ts)
should check that the transcript exists and compare the parsed events with the expected actions.

## RunResult

On success, `run()` returns a `RunResult`. If a built-in check fails, `RunError.result` has the same fields.

| Field | Meaning |
| --- | --- |
| `agent`, `version` | Profile name and the CLI's `--version` output |
| `exitCode`, `signal` | Exit code or signal name. The unused field is `null` |
| `timedOut`, `durationMs` | Whether the process timed out and how long it ran in milliseconds |
| `finalMessage` | Final assistant text, or `undefined` if the agent reported none |
| `stdout`, `stderr` | Captured output of the agent process |
| `journal` | Requests in order, with the matched step, background rule or rejection and any tool results |
| `issues` | Failed checks and their messages. Empty on success |
| `artifacts` | Paths to the [saved files](#saved-files), including an array of transcript paths |
| `sandboxRoot` | Original temporary directory. After cleanup, read the copies in `artifacts` |

## Errors

`SetupError` means the main run did not start. The CLI may already have run with `--version`.
The library has no run result or artifacts to return.

`RunError` lists the issues that caused the run to fail. [Troubleshooting](troubleshooting.md) explains
each issue code. When a [checkpoint](checkpoints.md#when-a-check-fails) failed, `cause` is its error.

## Saved files

On success or `RunError`, the library saves the available evidence in `result.artifacts.dir`.

| File | Content |
| --- | --- |
| `report.json` | Machine-readable summary with `ok`, `issues`, agent version and timing |
| `journal.json` | Requests to the local server and their outcomes. Only model requests include bodies |
| `transcripts/` | Copies of the agent's history files, if present |
| `snapshots/` | Copies that [`history.snapshot()`](checkpoints.md#copy-the-history) took during the session, one directory for each call |
| `workspace/` | The workspace as the agent left it |
| `stdout.log`, `stderr.log` | Output of the agent |

The journal includes request bodies for POSTs to the profile's model endpoint. For other paths or
HTTP methods it records the method, path, status and rejection.
If saving a file fails, the library reports an `artifacts` issue and still tries to save the others.

These files stay after the run, and you decide when to delete them. They contain prompts and absolute
paths, so review them before you share them.
