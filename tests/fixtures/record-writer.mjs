#!/usr/bin/env node
// Performs one job-record write in its own process, for the interleaving tests.
//
//   node record-writer.mjs <op> <job-id> [arg]
//
// ops:
//   record-monitor <pid>  what the launching process writes once the monitor is up
//   finalize              what the monitor writes when agy has finished
//   reconcile             what status/result/wait write for a job nobody runs
//
// Environment:
//   AGY_PLUGIN_STATE_DIR  the state directory
//   HOOK_DIR, HOOK_NAME   with HOOK_PAUSE=1: after reading the record and before
//                         writing it, create <HOOK_DIR>/<HOOK_NAME>.paused and block
//                         until <HOOK_DIR>/<HOOK_NAME>.resume exists. Without
//                         HOOK_PAUSE: create <HOOK_DIR>/<HOOK_NAME>.blocked when
//                         the record turns out to be locked by another process.
// Prints the record this process ended up with, as JSON.
import fs from 'node:fs';
import path from 'node:path';

const [op, jobId, arg] = process.argv.slice(2);
const jobs = await import('../../plugins/agy/scripts/lib/jobs.mjs');
const { HOOK_DIR: dir, HOOK_NAME: name } = process.env;

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
if (dir && name) {
  if (process.env.HOOK_PAUSE === '1') {
    jobs.testHooks.beforeWrite = () => {
      jobs.testHooks.beforeWrite = null;
      fs.writeFileSync(path.join(dir, `${name}.paused`), '');
      const giveUpAt = Date.now() + 30_000;
      while (!fs.existsSync(path.join(dir, `${name}.resume`)) && Date.now() < giveUpAt) sleepSync(10);
    };
  }
  jobs.testHooks.lockBusy = () => fs.writeFileSync(path.join(dir, `${name}.blocked`), '');
}

const record = jobs.loadJob(jobId);
let result;
switch (op) {
  case 'record-monitor':
    result = jobs.recordMonitor(record, Number(arg), 'Thu Jan  1 00:00:00 1970');
    break;
  case 'finalize':
    result = jobs.finalizeJob(record.repoKey, record.id, {
      status: 'succeeded',
      reason: 'completed',
      exitCode: 0,
      signal: null,
      attempts: [{ model: 'agy-default', status: 'succeeded', reason: 'completed' }],
      modelUsed: 'agy-default',
      usage: { total_tokens: 2 },
    });
    break;
  case 'reconcile':
    result = jobs.reconcile(record);
    break;
  default:
    throw new Error(`unknown op ${op}`);
}
process.stdout.write(`${JSON.stringify(result)}\n`);
