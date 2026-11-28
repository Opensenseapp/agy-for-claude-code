---
description: Cancel a running agy job
argument-hint: "<job-id> | --all"
allowed-tools: Bash(node:*)
---

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-companion.mjs" cancel $ARGUMENTS
```

Cancellation writes a durable request first, then signals the job's monitor. The monitor stops agy's whole process group: SIGTERM, then SIGKILL after 5 seconds to anything still in the group, including children that outlived agy itself. It records the job as cancelled only after that.

Before each signal the group is checked again to still be the job's: agy has not exited yet (the monitor is its parent, so its pid cannot have been reused), or the group has been seen without a gap since that was last true, or agy's pid still has the start time recorded for it. A group that cannot be shown to be the job's is not signalled, so a stale record cannot take down an unrelated process.

If the monitor is already gone, the companion runs the same teardown itself, but only while agy's own process still has its recorded start time. If agy has exited, or cannot be inspected, nothing is signalled and the output says so. Either way it then finalizes the record as cancelled, so a cancelled job never lingers as `running`.

If the monitor cannot be inspected (some sandboxes forbid listing processes), it is not signalled. It finds the request on its own within a second.

Report the outcome. If the job had already finished, say so plainly instead of implying something was stopped.
