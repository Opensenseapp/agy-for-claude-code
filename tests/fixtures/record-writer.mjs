#!/usr/bin/env node
// Performs one job-state write in its own process, for the interleaving tests.
//
//   node record-writer.mjs <op> <job-id> [arg]
//
// ops:
//   progress            what the monitor writes while agy runs
//   finalize [status]   what the monitor writes when agy has finished (default: succeeded)
//   reconcile           what status/result/wait write for a job nobody runs
//
// The test stops it at named points through AGY_TEST_GATE_DIR, AGY_TEST_GATE_NAME,
// AGY_TEST_GATES and AGY_TEST_MARKS (see plugins/agy/scripts/lib/checkpoints.mjs).
// AGY_PLUGIN_STATE_DIR is the state directory. Prints the job as this process's
// call returned it, as JSON.
const [op, jobId, arg] = process.argv.slice(2);
const jobs = await import('../../plugins/agy/scripts/lib/jobs.mjs');

const record = jobs.loadJob(jobId);
let result;
switch (op) {
  case 'progress':
    result = jobs.patchJob(jobId, { status: 'running', agyPid: 4242, agyPgid: 4242, note: 'written while agy ran' });
    break;
  case 'finalize': {
    const status = arg ?? 'succeeded';
    result = jobs.finalizeJob(record.repoKey, record.id, {
      status,
      reason: `${status} (written by writer ${process.env.AGY_TEST_GATE_NAME ?? process.pid})`,
      exitCode: status === 'succeeded' ? 0 : 1,
      signal: null,
      attempts: [{ model: 'agy-default', status, reason: status }],
      modelUsed: 'agy-default',
      usage: { total_tokens: 2 },
    });
    break;
  }
  case 'reconcile':
    result = jobs.reconcile(record);
    break;
  default:
    throw new Error(`unknown op ${op}`);
}
process.stdout.write(`${JSON.stringify(result)}\n`);
