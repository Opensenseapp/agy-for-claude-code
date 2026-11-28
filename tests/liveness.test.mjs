// A job is only declared dead on proof: its monitor's pid is gone, or now
// belongs to a process with a different start time. When process inspection
// itself fails (a sandbox that forbids `ps`), nothing is settled on it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';

import { deniedPsDir, exitedProcess, finalized, rawRecord, setup, startBackground, waitFor } from './helpers.mjs';

process.env.AGY_PLUGIN_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-liveness-'));
const processLib = await import('../plugins/agy/scripts/lib/process.mjs');
const jobs = await import('../plugins/agy/scripts/lib/jobs.mjs');

/** Run `fn` with `ps` failing for this process. */
function withoutPs(fn) {
  const saved = process.env.PATH;
  process.env.PATH = `${deniedPsDir()}${path.delimiter}${saved}`;
  try {
    return fn();
  } finally {
    process.env.PATH = saved;
  }
}

describe('a monitor that cannot be inspected is not settled', () => {
  test('reconcile leaves a running job alone when ps fails', () => {
    const record = jobs.createJob({ repoRoot: '/fake/liveness', cwd: os.tmpdir(), kind: 'task', prompt: 'p', tools: false, stream: true });
    jobs.saveJob({ ...record, status: 'running', monitorPid: process.pid, monitorStartedAt: processLib.startTimeOf(process.pid) });
    const settled = withoutPs(() => jobs.reconcile(jobs.loadJob(record.id)));
    assert.equal(settled.status, 'running');
    assert.equal(jobs.loadJob(record.id).status, 'running');
  });

  test('wait, status and result with ps denied leave a live job running; wait times out with exit code 3', async (t) => {
    const ctx = setup({ hold: true, FAKE_AGY_RESPONSE: 'finished with ps denied' });
    t.after(ctx.release);
    const { jobId } = startBackground(ctx);
    await ctx.ready();
    const noPs = { PATH: `${deniedPsDir()}${path.delimiter}${process.env.PATH}` };

    const waited = await ctx.runAsync(['wait', jobId, '--timeout', '3s'], { env: noPs });
    assert.equal(waited.status, 3, waited.stdout + waited.stderr);
    assert.match(waited.stdout, /still running/);
    assert.doesNotMatch(waited.stdout, /exited without finalizing/);

    const status = ctx.run(['status', '--json'], { env: noPs });
    assert.equal(status.status, 0, status.stderr);
    assert.equal(JSON.parse(status.stdout).find((record) => record.id === jobId)?.status, 'running');

    const result = ctx.run(['result', jobId], { env: noPs });
    assert.match(result.stdout, /still running/);
    assert.equal(rawRecord(ctx.stateDir, jobId).status, 'running', 'nothing settled the live job');

    ctx.release();
    const record = await finalized(ctx, jobId);
    assert.equal(record.status, 'succeeded');
    assert.equal(record.exitCode, 0, 'finalized by its live monitor');
  });

  test('a job whose monitor is positively gone is still settled with ps denied', async () => {
    const ctx = setup();
    const gone = await exitedProcess(processLib.startTimeOf);
    const saved = process.env.AGY_PLUGIN_STATE_DIR;
    process.env.AGY_PLUGIN_STATE_DIR = ctx.stateDir;
    let record;
    try {
      record = jobs.createJob({ repoRoot: ctx.repo, cwd: ctx.repo, kind: 'task', prompt: 'orphaned', tools: false, stream: true });
      jobs.saveJob({ ...record, status: 'running', monitorPid: gone.pid, monitorStartedAt: gone.startedAt });
    } finally {
      process.env.AGY_PLUGIN_STATE_DIR = saved;
    }
    const noPs = { PATH: `${deniedPsDir()}${path.delimiter}${process.env.PATH}` };
    const waited = await ctx.runAsync(['wait', record.id, '--timeout', '60s'], { env: noPs });
    assert.equal(waited.status, 1, waited.stdout + waited.stderr);
    assert.match(waited.stdout, /exited without finalizing/);
    await waitFor(() => rawRecord(ctx.stateDir, record.id)?.status === 'failed', { what: 'the record to be settled' });
  });
});
