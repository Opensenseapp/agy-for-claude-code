# agy-for-claude-code

A [Claude Code](https://claude.com/claude-code) plugin that brings **Google's Antigravity CLI (`agy`)** into your Claude Code session. Use it for second-opinion code reviews on Gemini's **Carbon 4** model, adversarial "should this ship?" reviews, multimodal analysis, web-grounded research and whole-repo surveys.

Maintained by [Opensense](https://github.com/Opensenseapp). It is a community project, not affiliated with Google or Anthropic.

## Why

Claude Code is good at most of what you need. `agy` adds:

- **An independent reviewer.** A different model family reviews the change you just wrote. By default reviews run on **Carbon 4 high** when your account has it.
- **Multimodal input.** Gemini natively reads video and audio, not just images.
- **Google Search grounding.** A second retrieval path, with different coverage from `WebSearch`.
- **A very large context window**, useful for questions that span a whole repo in one pass.

## Quick start

You need [Claude Code](https://claude.com/claude-code), Node.js 20 or later, and macOS or Linux (WSL works).

**1. Install the Antigravity CLI** in a terminal. This is Google's official installer; see Google's [getting-started page](https://antigravity.google/docs/getting-started).

```bash
curl -fsSL https://antigravity.google/cli/install.sh | bash
agy --version
```

**2. Sign in once.** Run `agy`. The first run opens your browser to sign in with your Google account, then asks a couple of display questions. Quit it afterwards (`/exit` or Ctrl+C). No paid plan is needed: free accounts get a weekly quota, and Google AI Pro and Ultra plans get more. Check that `agy models` lists models.

**3. Add the plugin** inside Claude Code:

```text
/plugin marketplace add Opensenseapp/agy-for-claude-code
/plugin install agy@agy-for-claude-code
```

If the `/agy:` commands don't show up straight away, restart Claude Code.

**4. Check it:**

```text
/agy:setup
```

`/agy:setup` checks the binary, version, sign-in and state directory, and reports which model reviews will use. If something is missing, it names the one next step.

**5. Try a review.** In a git repository with some uncommitted changes:

```text
/agy:review
/agy:adversarial-review
```

The first review takes a minute or two.

## Requirements

- The Antigravity CLI (`agy`), installed and signed in, as in the quick start. Usage counts against your Antigravity plan's quota.
- Node.js 20 or later.
- macOS or Linux (WSL works). Native Windows is untested: the job monitor relies on POSIX process groups.

To stay on a reviewed release, pin the marketplace to a tag: `/plugin marketplace add Opensenseapp/agy-for-claude-code#v0.2.1`.

## Commands

| Command | What it does |
|---|---|
| `/agy:review` | Review the current change. **No tool access by default** |
| `/agy:adversarial-review` | Challenge the change: the strongest reasons it should not ship yet. Ends with a verdict |
| `/agy:delegate` | Hand a task to agy: implementation, diagnosis or a second opinion |
| `/agy:look` | Analyze images, video, audio or PDFs |
| `/agy:research` | Web-grounded research with per-claim source labelling |
| `/agy:survey` | An architecture-level question across the whole repo |
| `/agy:status` | List jobs and their state |
| `/agy:result` | Fetch a finished job's output |
| `/agy:cancel` | Stop a running job |
| `/agy:setup` | Health check |

Examples:

```text
/agy:review                                  # review the working tree
/agy:review --base main                      # review everything since main
/agy:adversarial-review --base main the retry and timeout paths
/agy:review --paths src/api.ts --effort low  # a quick pass on one file
/agy:look screenshot.png --question "why is the layout broken on mobile?"
/agy:research "current guidance on SameSite cookie defaults"
```

## Long-running jobs

Commands wait for their result by default. Every job runs under its own monitor process, so if the waiting command is stopped (a terminal tool's time limit, Ctrl-C, a closed terminal), the job keeps running: the command prints the job id with the commands to pick it up again and exits with code `4`. Only `/agy:cancel` or the job's `--timeout` (default 30 minutes) stops a job, and either one stops agy's whole process group: SIGTERM, then SIGKILL to anything still in it after a grace period of 5 seconds (`AGY_KILL_GRACE_MS` changes it). If that cannot be confirmed complete, the job says so: `/agy:status` shows it as `(processes may remain)`, and its result has a warning naming the process group.

To wait in short steps instead, start with `--background` and then wait for the id it prints. Inside Claude Code that is the call below; from a terminal, use the full command that the still-running and stopped-waiting messages print.

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-companion.mjs" wait <job-id> [--timeout 150s] [--json]
```

`wait` returns as soon as the job finishes, printing exactly what `result` prints, with the same exit code a foreground run would give. Otherwise it gives up after `--timeout`, by default 150 seconds, which keeps one call under the roughly 180 seconds after which Claude Code moves a Bash call to the background. Then it says the job is still running, how long it has run and where its log is, and exits with code `3`; run it again. A `wait` that gives up or is stopped never stops or cancels the job.

`wait`, like `status` and `result`, does write one thing: the outcome of a job that nobody is running any more. A job whose monitor exited without finalizing it is settled from its logs, and a job whose launch was interrupted before a monitor took it over is recorded as failed once it is 30 seconds old. Its output then says so (the reason ends `(monitor exited without finalizing)`, or says the job never started), and is still exactly what `result` prints. A monitor counts as gone only on proof: its process no longer exists, or its pid now belongs to a process with a different start time. Where processes cannot be inspected (a sandbox that forbids `ps`), the job is treated as running, and `wait` times out with exit code `3` as usual.

A monitor can die while agy carries on (it was killed, say). Settling the job then records the outcome from the log as it stood, and that outcome stays, but the job does not pretend agy has stopped: `/agy:status` shows `(agy still running)`, or `(agy may still be running)` where processes cannot be inspected, and `/agy:cancel` (and `cancel --all`) still stops agy without changing the outcome. The job's deadline also still applies.

| Exit code | Meaning |
|---|---|
| `0` | The job succeeded, or produced output despite a denied tool |
| `1` | The job failed, was denied, timed out or was cancelled; or an error |
| `2` | Usage error |
| `3` | `wait` gave up at its `--timeout`; the job keeps running |
| `4` | The waiting command was stopped by SIGTERM, SIGINT or SIGHUP; the job keeps running |

## Structured output

`task --schema <file>` passes a JSON Schema file to agy (as `--json-schema`) and asks for an answer in that shape. Don't paste the schema into the prompt. The structured output is the result: a JSON block in the output, and `structured` in `result <id> --json`. If agy answers in prose instead, the job is classified `schema violation` and exits with code `1`. The path is resolved from the current directory and must be a readable JSON file; that is checked before the job starts. Only `task` takes `--schema`: the reviews use the plugin's own schemas.

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-companion.mjs" task --schema answer.schema.json --prompt-stdin < question.md
```

## Using agy as a Codex review fallback

If a Codex review cannot run (its usage limit is reached, say), the same bounded review prompt file can go to agy with a one-line swap. Launch it in the background, then wait in short calls:

```bash
AGY="$(ls -d ~/.claude/plugins/cache/agy-for-claude-code/agy/* | tail -1)/scripts/agy-companion.mjs"
node "$AGY" task --prompt-stdin --read-only --background --label codex-fallback < prompt.md
node "$AGY" wait <job-id>   # repeat while it exits with code 3 (still running)
```

The path is spelled out because another plugin's agent has its own `CLAUDE_PLUGIN_ROOT`. Keep the prompt file bounded, as you would for Codex: name the files or the diff to review and say "review only, change nothing".

`--read-only` is advisory: agy keeps its tools, so it can read the repository, and is only asked not to modify anything. `--no-tools` is the hard boundary: agy can then read nothing but the prompt, so the prompt has to include the diff or code itself. For a review of your working change, `/agy:review` builds that packet for you and runs with no tools by default. Add `--schema <file>` if the caller needs the findings in a fixed JSON shape.

## How the review model is chosen

`/agy:review` and `/agy:adversarial-review` pick their model in this order:

1. `--model <id>`.
2. The `AGY_REVIEW_MODEL` environment variable.
3. **Carbon 4 high** (`gemini-4-carbon-high`), if `agy models` lists it for your account.
4. Otherwise agy's own default model, and the result says Carbon 4 isn't available.

The model list is cached for six hours.

**If agy refuses Carbon 4 at run time,** for example because your quota is used up, a review that chose Carbon 4 automatically retries **once** on agy's default model. The result header says so. A model you named yourself is never swapped. Each result starts with a `Model:` line, so you always know which model reviewed your code.

`--effort low|medium|high` picks the Carbon 4 variant; Carbon 4 has no `xhigh` or `max`. Other models accept `--effort low|medium|high|xhigh|max`. Commands other than the two reviews use agy's default model unless you pass `--model` or set `AGY_MODEL`.

## Privacy

Everything you send through these commands goes to Google through your Antigravity account: the review packet (your diff, staged and unstaged changes and, with `--include-untracked`, untracked file contents), your prompts and questions, and any files you pass to `/agy:look`. Don't use it on code or data you aren't allowed to share with Google.

Job records, including prompts, diffs and responses, are kept locally under `~/.claude/plugins/data/agy-for-claude-code/state` with `0700` directories and `0600` files. To remove finished ones, run `node "$(ls -d ~/.claude/plugins/cache/agy-for-claude-code/agy/* | tail -1)/scripts/agy-companion.mjs" prune --older-than 7d`.

## Tool access

- **`/agy:review` and `/agy:adversarial-review` run with no tools at all.** agy sees only the packet and cannot read or write anything else. `--with-tools` removes that guarantee for one run.
- **`/agy:research`, `/agy:survey`, `/agy:look` and `/agy:delegate` let agy run commands and write files without asking.** agy has no read-only tool mode to offer instead. `/agy:delegate --no-tools` is the exception.
  - Text agy reads during these commands, whether a web page, a file or a document, could try to steer it into running commands on your machine.
  - Use them on sources you trust, in a repository you're prepared to have changed, and review what agy did afterwards.
  - `/agy:look` also adds the folder of each file you pass to agy's workspace. `/agy:research` runs with your repository as its working directory.

## Troubleshooting

| Symptom | What to do |
|---|---|
| `agy binary not found` | Install the Antigravity CLI (Quick start, step 1). If it's installed but not on your `PATH`, run `agy install`, or set `AGY_BIN` to its full path. |
| `no models returned` | agy isn't signed in. Run `agy` once interactively and sign in. |
| Result says "Carbon 4 is not available on this account" | Your plan doesn't include Carbon 4; reviews use agy's default model. Set `AGY_REVIEW_MODEL` to pick another. |
| "quota reached" / `RESOURCE_EXHAUSTED` | Your Antigravity quota is used up. Reviews that chose Carbon 4 automatically retry on agy's default model; otherwise wait for the reset shown in the message. |
| "the change is too large to review" | The packet is over 300 KB. Narrow it with `--paths a.js,b.js` or `--base <ref>`. |
| A job stays `running` | Check it with `/agy:status`. Stop it with `/agy:cancel <id>`. |
| `(agy still running)` after a finished status | The job's monitor exited while agy carried on, and the job was settled from its log. `/agy:cancel <id>` stops agy; the recorded outcome stays. |
| `(processes may remain)` | Stopping the job could not be confirmed complete. `/agy:result <id>` names the process group; look for what is left in it and stop it yourself. |
| "Stopped waiting for … job", exit code 4 | The waiting command was stopped, not the job. Run the `wait` command it printed, or fetch the output later with `/agy:result <id>`. |

## Updating

```text
/plugin marketplace update agy-for-claude-code
/plugin update agy@agy-for-claude-code
```

Then restart Claude Code. If you pinned a tag, add the marketplace again with the new tag. Release notes are in [CHANGELOG.md](CHANGELOG.md).

## Uninstalling

```text
/plugin uninstall agy@agy-for-claude-code
/plugin marketplace remove agy-for-claude-code
```

Job records stay in `~/.claude/plugins/data/agy-for-claude-code/`. Delete that folder to remove them too.

## Feedback

Found a bug, or have an idea? [Open an issue](https://github.com/Opensenseapp/agy-for-claude-code/issues). Include the output of `/agy:setup` and the job id from `/agy:status` if there is one.

## Limitations

- **`--read-only` on `/agy:delegate` is advisory.** It keeps tool access (an investigation has to read the repo) and asks agy not to modify anything. Nothing enforces that. `--no-tools` is the enforced version, but it only works when the prompt is self-contained.
- **Review packets are capped** at 300 KB, and prompts at 400 KB. Oversized input is rejected with a suggestion to narrow it, never silently truncated.
- **It costs money.** Every command spends tokens on your Antigravity account.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `AGY_BIN` | resolved from `PATH` | Path to the agy binary |
| `AGY_REVIEW_MODEL` | Carbon 4 high if listed | Model for `/agy:review` and `/agy:adversarial-review` |
| `AGY_MODEL` | agy's default | Model for the other commands |
| `AGY_PLUGIN_STATE_DIR` | `~/.claude/plugins/data/agy-for-claude-code/state` | Where job records live |
| `AGY_STALL_MS` | `600000` | Silence before a job is *reported* as quiet (never auto-cancelled) |
| `AGY_DEDUP_WINDOW_MS` | `300000` | Window in which an identical job is treated as a duplicate |
| `AGY_KILL_GRACE_MS` | `5000` | When a job is stopped, how long its processes get between SIGTERM and SIGKILL |
| `AGY_MAX_MEDIA_BYTES` | `536870912` | Largest file `/agy:look` will accept |

Job state is stored with `0700` directories and `0600` files — prompts, diffs, and model responses all live there. `prune --older-than 7d` clears finished records (see Privacy for the full command).

## Design notes

Most of this exists because of things that go wrong in practice.

### A "successful" run that did nothing

In headless mode `agy` auto-denies every tool permission — including `read_file` — and then reports:

```json
{"status":"SUCCESS","response":"","duration_seconds":0.8}
```

Exit code `0`. The only signal that anything went wrong is a line on **stderr**. Any wrapper that trusts `status` reports a job that did absolutely nothing as a success.

So the runtime classifies every run itself, checking terminal causes before content: cancellation, timeout, signal, non-zero exit, result validity, agy's own status, permission denial, schema compliance, then content. An empty response with the denial diagnostic on stderr comes back as **denied**, naming the exact permission that was refused.

### Review runs with no tools at all

There is no CLI flag that means "reads allowed, writes denied" — `--mode plan` does **not** prevent writes (verified: it happily created a file). Permissions are all-or-nothing.

So `/agy:review` inlines the entire diff into the prompt and runs with **no tool access whatsoever**. agy cannot read or write anything outside the packet, because it has no tools to do it with. That is an enforced boundary, not an instruction it might ignore — and it still reviews perfectly well, since everything it needs is in the packet.

`--with-tools` opts out when you want a deeper pass. It says so plainly rather than pretending otherwise.

### Every job has a monitor

Each job, foreground or background, gets its own short-lived monitor process — not a daemon. The monitor runs agy (under a supervisor, below), owns the timeout deadline, captures the exit code and terminating signal, classifies the outcome, and records it.

Without one, nothing reaps the child: the exit code is lost the moment the launching process exits, and the runtime can only infer completion from an absent PID, which PID reuse makes unreliable. That is how jobs end up stuck at `running` forever. If a monitor dies anyway, the record reconciles from its logs the next time you list it.

Several processes write a job's state: the monitor, and the commands that settle a job nobody runs any more. So no file has two writers. The record is written only by the monitor once the job exists. The outcome is published once, from a complete file, with a hard link that fails if one is already there: the first outcome published is the one that stands, readers prefer it to the record, and nothing written afterwards changes a finished job. Which monitor runs a job is decided the same way, so a launch given up as interrupted can never be run by a monitor that turns up late. There is no lock, so no process ever has to decide that another one is dead, or merely slow, before it may write.

### Stopping a job stops all of it

agy runs under a small supervisor process, one per attempt, that leads agy's process group. Whatever agy starts stays in that group unless it moves itself to a group of its own. When the job is stopped (cancel, or the deadline), the supervisor stops the group: SIGTERM, then SIGKILL after the grace period to whatever is left, including children that outlived agy itself. The monitor records the outcome only after that.

Nothing is signalled that could be another process. A process group's id is only reused once the group is empty and its leader is gone. While a job is being stopped, the supervisor stays alive until nothing else is left in its group, or goes down with it under the final SIGKILL, so the group it signals is always its own. The monitor's one signal, SIGTERM to the supervisor, goes to its own child, whose pid cannot be reused before the monitor has reaped it. When the monitor is gone, `cancel` signals nothing itself: the supervisor watches for the cancel request and the job's deadline. Only for a job recorded by an earlier version, which has no supervisor, does `cancel` signal agy's group directly, and only while agy's own process still has its recorded start time; anything left behind once agy has exited cannot be identified, is not signalled, and the job says so.

### Stopping the caller never stops the job

A foreground run only waits on the job's record; the monitor is started through a launcher that exits at once, so it has its own session and process group and no parent but init. A caller whose command timeout sends SIGTERM, a Ctrl-C, or a closed terminal ends the wait, not the job: the waiting process prints the job id with the `wait`, `result` and `cancel` commands to pick it up again, and exits with code `4`. Even a SIGKILL of the caller, or of its whole process tree, leaves the job running and finalized by its monitor. Only `cancel` or the `--timeout` deadline stops a job.

This exists because the foreground process used to be the monitor. Callers with a five-minute terminal limit sent it SIGTERM, which it treated as a cancel, and two long jobs ended `cancelled by request` at about 295 seconds despite a 30- and a 45-minute `--timeout`, after spending over 100K tokens each.

### Duplicate jobs are structurally impossible

Jobs are fingerprinted over kind, repo, prompt, model, effort, and resume target, and claimed by renaming a directory into place, which succeeds for only one claimer. An identical job already in flight returns the existing job id instead of starting a second one. `--force-new` overrides. A claim left by a job that has finished, or that nobody is running any more, is taken over by the next identical request. The claim holds one file named after the job that holds it, and a claim is only ever removed by naming that job, so a takeover that runs late, however late, cannot remove a claim another request has taken since.

### Resume is never implicit

`/agy:delegate` always starts a fresh conversation. Continuing requires `--resume last` or `--resume <conversation-id>`. An implicitly resumed thread returns the *previous* question's findings, which read as new results and are often about entirely different code.

### State is keyed on the repo root

Not the working directory's name. A job launched inside a git worktree is visible from the main checkout, and `result <id>` resolves from anywhere via a global index.

### Evidence has to be labelled

Review findings carry `evidence: "verified" | "illustrative"` — did agy actually run the example, or just reason about it? Models routinely generate example inputs that fit a conclusion and were never executed. The finding can be right while every example illustrating it is invented. Treat `illustrative` as a hypothesis and reproduce it verbatim before acting.

## Development

```bash
npm test                                                        # unit and end-to-end tests with a fake agy; no network or sign-in needed
node plugins/agy/scripts/agy-companion.mjs doctor
node plugins/agy/scripts/agy-companion.mjs review --dry-run     # prints the agy argv and chosen model; runs no review
```

`--dry-run` prints the exact `agy` argv without running a review (review kinds may run `agy models` once to choose the model), which is what makes the command layer testable without spending tokens. End-to-end tests drive `tests/fixtures/fake-agy.mjs` through `AGY_BIN`.

## License

MIT. See [LICENSE](LICENSE).
