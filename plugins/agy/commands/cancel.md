---
description: Cancel a running agy job
argument-hint: "<job-id> | --all"
allowed-tools: Bash(node:*)
---

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-companion.mjs" cancel $ARGUMENTS
```

Cancellation writes a durable request first, then signals the job's monitor. agy runs under a supervisor that leads its process group, and the supervisor stops the whole group: SIGTERM, then SIGKILL after the grace period (5 seconds unless `AGY_KILL_GRACE_MS` sets another) to anything still in the group, including children that outlived agy itself. The monitor records the job as cancelled only after that.

Nothing is signalled that could be another process. The monitor's one signal goes to the supervisor, its own child, whose pid cannot be reused before the monitor has reaped it. The supervisor signals the group it leads, and while it stops agy it stays alive until nothing else is left in that group (or goes down with it under the final SIGKILL), so the group cannot be anybody else's.

If the monitor is already gone, cancel signals nothing itself: the supervisor watches for the request, stops agy, and reports back, and cancel then records the job as cancelled. A job recorded by an earlier version, which has no supervisor, is stopped only while agy's own process still has its recorded start time; whatever agy left behind once it has exited cannot be identified, is not signalled, and the output says so.

A job that was settled while agy was still running (its monitor died; `status` shows `(agy still running)`) is stopped the same way and keeps the outcome it was settled with. `--all` includes such jobs.

If the monitor cannot be inspected (some sandboxes forbid listing processes), it is not signalled. It and the supervisor find the request on their own within a second.

If stopping cannot be confirmed complete, cancel exits with code 1 and says what may be left, and `status` shows the job as `(processes may remain)`.

Report the outcome. If the job had already finished, say so plainly instead of implying something was stopped.
