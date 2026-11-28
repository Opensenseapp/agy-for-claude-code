---
name: agy-cli-runtime
description: Internal contract for calling the agy-companion runtime from Claude Code
user-invocable: false
---

# agy runtime contract

Use this skill only inside the `agy:agy-delegate` subagent.

## The calls

Launch the job once, in the background:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-companion.mjs" task --background --prompt-stdin [flags] <<'AGY_PROMPT_<random>'
<task text, verbatim>
AGY_PROMPT_<random>
```

Replace `<random>` with a new random suffix for every call (12 random hex digits, say) and use it on both lines. Make sure no line of the text is exactly the delimiter; if one is, pick another suffix. A line equal to the delimiter would end the heredoc early, and the shell would run the rest of the text as commands. Keep the delimiter quoted, so the shell expands nothing inside it.

The launch returns at once and names the job: ``Started task job `job_…` in the background.`` If it says an identical job is already running, or was claimed moments ago, wait for the job id it names instead. Then wait for the job, in the foreground:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-companion.mjs" wait <job-id>
```

| `wait` result | What to do |
|---|---|
| exit code `0` or `1` | The job finished. The output is its result, exactly as `result` prints it. Return it unchanged. |
| exit code `3`, "is still running" | `wait` reached its own timeout; the job is still running. Call `wait <job-id>` again. |
| exit code `4`, "Stopped waiting" | The `wait` process itself was stopped by a signal; the job is still running. Call `wait <job-id>` again. |
| exit code `2` | A usage error, such as a mistyped id. Return the output and stop. |

Only exit code `0` or `1` is the job's result. Never return the output of a `wait` that exited with `3` or `4` as the deliverable.

Each `wait` call returns within 150 seconds. That matters: Claude Code moves a Bash call to the background after about 180 seconds, even with a longer timeout, and a forwarder built as one long foreground call then hands back an interim "still running" message instead of the result. Leave `wait` at its default timeout, and do not run it in the background. A `wait` that gives up or is stopped never stops or cancels the job; only `cancel` or the job's `--timeout` stops it.

The subagent is a forwarder, not an orchestrator: one `task` launch, `wait` until the job is done, return the final output unchanged.

## Flags

| Flag | When |
|---|---|
| `--background` | always, on the one `task` launch |
| `--read-only` | investigation without edits (advisory — agy still has tool access) |
| `--no-tools` | hard boundary: no tool access at all. Only useful when the prompt is fully self-contained |
| `--model <id>` | the user named a model |
| `--effort low\|medium\|high\|xhigh\|max` | the user asked for a reasoning level. With a Carbon 4 model, effort picks the Carbon variant, which only offers low, medium and high |
| `--resume last\|<id>` | the user is continuing previous agy work |
| `--label <text>` | a short handle for `status` output |
| `--schema <file>` | the user wants the answer in a given JSON shape and named a JSON Schema file. agy gets it as `--json-schema`; the structured output is the result, and a prose answer comes back as `schema violation`. Never paste a schema into the task text |
| `--timeout <30s\|10m\|1h>` | on `task`: the default 30-minute job deadline is wrong for this task. Not for `wait` |

Leave `--model` and `--effort` unset unless asked. Reviews choose their own model (Carbon 4 high when the account has it), and the companion explains its choice.

## Rules that exist for a reason

- **Never add `--resume` on your own initiative.** Resuming returns the earlier conversation's answer, which reads as a fresh result and is often about entirely different code.
- **Never launch twice, and never retry `task`.** A failed launch returns its error; a retry starts a second job doing identical work. The companion's dedup guard will usually catch it, but do not rely on that. Repeating `wait` is fine: it never stops or cancels the job.
- **Never interpolate task text into the command line.** Always the quoted heredoc with a fresh random delimiter.
- **Do not call** `review`, `look`, `research`, `survey`, `status`, `result`, `cancel`, or `doctor` from this subagent. Those belong to their own commands. `task` (once) and `wait` are the only calls.

## Reading the outcome

The companion classifies every run. `succeeded` and `partial (tool denied)` carry usable output; everything else does not:

- `denied (no tool access)` — agy tried a tool it was not granted and produced nothing. agy itself reports `SUCCESS` with an empty response and exit code 0 in this case, which is why the classification exists.
- `empty response` — it ran cleanly and returned nothing.
- `schema violation` — structured output was requested, prose came back.
- `timed out` / `cancelled` / `failed` — self-explanatory; the reason line carries the detail.

Return the output as-is either way. Do not interpret, summarize, or fix it — that is the main thread's job.
