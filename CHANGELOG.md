# Changelog

## Unreleased

- **Fix: stopping a foreground run no longer stops the job.** A foreground (`--wait`, the default) run used to be the job's monitor, so a caller that sent it SIGTERM or SIGINT, such as a terminal tool hitting its time limit, cancelled the job, and a SIGKILL left agy running with nothing to record its result. Two long jobs ended `cancelled by request` at about 295 seconds this way, despite a 30- and a 45-minute `--timeout`. Every job now runs under its own detached monitor, outside the caller's process group and process tree, and a foreground run only waits for it. If the waiting process gets SIGTERM, SIGINT or SIGHUP, it prints the job id and the commands to wait for, fetch or cancel the job, and exits with code `4`; the job carries on. `cancel` and the `--timeout` deadline still stop a job. Finished runs print the same output with the same exit codes as before.
- **New `wait <job-id>` command.** `wait` blocks until a job finishes, then prints exactly what `result` prints and exits as a foreground run would. It gives up after `--timeout`, 150 seconds by default, so one call stays under the roughly 180 seconds after which Claude Code moves a Bash call to the background. It then reports that the job is still running, how long it has run and where its log is, and exits with code `3`, leaving the job alone. It works from any directory, and a job whose monitor has died is reported as such instead of being waited on. The `--background` launch message and the duplicate-job message now point at `wait`.
- **`/agy:delegate` launches in the background and waits in short steps.** The `agy:agy-delegate` subagent used to make one long foreground `task` call. Claude Code moves a Bash call to the background after about 180 seconds, so on long jobs the subagent returned an interim "still running" message and reported again later. It now launches once with `task --background` and calls `wait <job-id>` until the job is done, then returns that output unchanged. The never-launch-twice rule stays. `/agy:survey --background` now says to wait the same way.
- **`task --schema <file>` is documented**, in `--help`, the README and the delegate skill. It passes a JSON Schema file to agy; the structured output becomes the result, and a prose answer is classified `schema violation`. The path is now resolved from the current directory and checked for readable JSON before a job starts.
- **README: using agy as a Codex review fallback.** A one-line swap that sends a bounded review prompt file to `task --read-only --background`, then `wait`. It notes that `--read-only` is advisory and `--no-tools` is the hard boundary.
- **Fix: concurrent writers can no longer undo a job's outcome.** The launching process, the monitor, and `wait`, `status`, `result` and `cancel` all write the job record. Each read it and wrote it back, so a stale copy could move a finished job back to `running` and drop its exit code and usage. Every write now holds a per-job lock across its read and its write, and a finished record is never changed again. A lock left by a process that died is taken over once that process is positively gone.
- **Fix: a job is only declared dead on proof.** When `ps` was denied or timed out (some sandboxes forbid it), a live monitor read as dead and `wait`, `status` and `result` settled a running job as failed. A monitor now counts as gone only when its pid no longer exists or belongs to a process with a different start time; if it cannot be inspected, the job stays `running` and `wait` times out with exit code `3`.
- **Fix: stopping a job stops its whole process group.** Cancel and the `--timeout` deadline sent SIGTERM and escalated to SIGKILL only while agy itself was still alive, and the monitor could exit before the escalation ran, so a child of agy that ignored SIGTERM survived. Every way of stopping a job (cancel, the deadline, a cancel after the monitor died, an error in the monitor) now uses one teardown: SIGTERM to the group, SIGKILL after 5 seconds to anything left in it, waiting until it is done. The group is checked again before every signal to still be the job's.
- **Fix: an interrupted launch no longer stays `starting` forever.** If the caller and the launcher both died before a monitor took the job over, the record stayed `starting` and its dedup claim blocked the identical request. `wait`, `status` and `result` now settle such a job as failed once it is 30 seconds old, and release its claim. `wait --json` prints JSON in that case too. A monitor that starts after its job was settled, or after a cancel, no longer runs agy.
- **Fix: the delegate subagent kept a stopped `wait` as the result.** A `wait` that exits with code `4` (it was stopped by a signal) now means "wait again", like `3`; only `0` or `1` is the job's output.
- **Fix: a suppressed duplicate job left a dangling index entry.**
- **Fix: an oversized prompt no longer leaves a stuck job behind.** The 400 KB prompt limit is now checked before a job record is created.
- **Fix: no git noise outside a repository.** `status`, `cancel`, `prune`, `/agy:setup` and the other commands no longer print git's `fatal: not a git repository` when run from a folder that isn't in one. `/agy:review` and `/agy:adversarial-review` there now say they need a git repository, instead of printing git's usage text and reporting "no changes found".

## 0.2.1 (2026-11-15)

- **Fix: dead jobs no longer read "running" forever.** A job whose monitor died without finalizing (reboot, SIGKILL) was kept as `running` whenever its pid had been reused by another process. `status` showed one such job as `running (quiet 603h)`. Records now carry the monitor's start time, and `status`, `result` and duplicate detection check it. Older records fall back to matching the companion script in the process's command line.
- **Foreground jobs stream too.** A `--wait` job (the default) asked agy for a single JSON payload, so its log stayed empty until the end, and `status` could not tell a job that was reading files from a hung one. Every job now uses `stream-json`, and results are parsed the same way as before.

## 0.2.0 (2026-11-15)

- **Carbon 4 reviews.**
  - `/agy:review` and `/agy:adversarial-review` default to `gemini-4-carbon-high` when the account lists it, then agy's own default. `--model` and `AGY_REVIEW_MODEL` override this.
  - If agy refuses an automatically chosen Carbon 4 model (quota reached, or not on the plan), the review retries once on agy's default model and says so.
  - Every result starts with a `Model:` line.
- **New `/agy:adversarial-review`.** A challenge review that questions the approach and assumptions. It ends with a verdict that never reads as approval when the run did not complete.
- **All effort levels.** `--effort low|medium|high|xhigh|max`. With Carbon 4, effort picks the Carbon variant (low, medium or high).
- **`/agy:setup`** reports which model reviews will use, and why.
- **Fix: oversized reviews.** A review packet over 300 KB is now rejected with a hint, as documented, instead of being silently truncated.
- **Fix: mistyped `--base`.** A `--base` that is not a commit is now an error. It used to silently review only the working tree.
- **`/agy:setup` outside a git repository** no longer reports a failure.
- **Fix: binary-looking source.** `paths.mjs` no longer contains a raw NUL byte, which made git and scanners treat it as binary.
- **Security fixes** (from a security review of the plugin):
  - Prompts, questions and focus text go to agy through a quoted heredoc with a fresh random delimiter, read from stdin. A line in the text can no longer end the heredoc early and run as a shell command, and `/agy:review`, `/agy:adversarial-review` and `/agy:look` no longer put free text on the command line.
  - An untracked symlink is never followed into a review packet.
  - `--base` can no longer be read by git as an option.
  - Job ids, repo keys and fingerprints are validated before a path is built from them. The state directory must be a private directory owned by you.
  - `/agy:cancel` signals agy only while its recorded start time still matches, and never pid 0 or 1.
- **Project moved.** The repository is now [Opensenseapp/agy-for-claude-code](https://github.com/Opensenseapp/agy-for-claude-code), and the old URL redirects. There are new Privacy, Tool access and Troubleshooting sections in the README. CI runs on macOS and Linux.

## 0.1.0 (2026-08-02)

- First release: `delegate`, `review`, `look`, `research`, `survey`, `status`, `result`, `cancel` and `setup`.
