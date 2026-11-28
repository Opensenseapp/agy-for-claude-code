// Stopping a job stops all of it: agy and anything it started in its process
// group, including a child that ignores SIGTERM, on every path that stops a job.
import assert from 'node:assert/strict';
import test, { describe } from 'node:test';

import { finalized, goneSoon, isRunning, killQuietly, rawRecord, setup, startBackground, waitFor } from './helpers.mjs';

// Short grace so the SIGKILL escalation is quick; the companion reads it at start.
const STUBBORN = { FAKE_AGY_CHILD: 'ignore-term', AGY_KILL_GRACE_MS: '1000' };

describe('every way of stopping a job takes down its whole process group', { concurrency: true }, () => {
  test('cancel kills agy and a child of it that ignores SIGTERM', async (t) => {
    const ctx = setup({ hold: true, ...STUBBORN });
    const { jobId } = startBackground(ctx);
    const { pid, childPid } = await ctx.ready();
    t.after(() => [pid, childPid].forEach(killQuietly));

    const cancel = await ctx.runAsync(['cancel', jobId]);
    assert.equal(cancel.status, 0, cancel.stdout + cancel.stderr);
    const record = await finalized(ctx, jobId);
    assert.equal(record.status, 'cancelled');
    // The monitor records the cancel only once the escalation has run.
    assert.equal(isRunning(childPid), false, 'the stubborn child was already killed when the job was recorded as cancelled');
    await goneSoon(pid, 'agy');
    await goneSoon(childPid, "agy's SIGTERM-ignoring child");
  });

  test('a job that reaches its deadline is torn down the same way', async (t) => {
    const ctx = setup({ hold: true, ...STUBBORN });
    const { jobId } = startBackground(ctx, 'deadline work', ['--timeout', '2s']);
    const { pid, childPid } = await ctx.ready();
    t.after(() => [pid, childPid].forEach(killQuietly));

    const record = await finalized(ctx, jobId);
    assert.equal(record.status, 'timeout');
    await goneSoon(pid, 'agy');
    await goneSoon(childPid, "agy's SIGTERM-ignoring child");
  });

  test('when agy itself ignores SIGTERM, the escalation to SIGKILL still happens', async (t) => {
    const ctx = setup({ hold: true, ...STUBBORN, FAKE_AGY_IGNORE_TERM: '1' });
    const { jobId } = startBackground(ctx);
    const { pid, childPid } = await ctx.ready();
    t.after(() => [pid, childPid].forEach(killQuietly));

    assert.equal((await ctx.runAsync(['cancel', jobId])).status, 0);
    assert.equal((await finalized(ctx, jobId)).status, 'cancelled');
    await goneSoon(pid, 'agy');
    await goneSoon(childPid, "agy's SIGTERM-ignoring child");
  });

  test('cancel after the monitor was killed tears the group down itself', async (t) => {
    const ctx = setup({ hold: true, ...STUBBORN });
    const { jobId } = startBackground(ctx);
    const { pid, childPid } = await ctx.ready();
    t.after(() => [pid, childPid].forEach(killQuietly));
    const { monitorPid } = await waitFor(() => rawRecord(ctx.stateDir, jobId)?.agyPid && rawRecord(ctx.stateDir, jobId), { what: 'agy to be recorded' });
    process.kill(monitorPid, 'SIGKILL');
    await goneSoon(monitorPid, 'the monitor');

    const cancel = await ctx.runAsync(['cancel', jobId]);
    assert.equal(cancel.status, 0, cancel.stdout + cancel.stderr);
    assert.match(cancel.stdout, /monitor/);
    assert.equal(rawRecord(ctx.stateDir, jobId).status, 'cancelled');
    await goneSoon(pid, 'agy');
    await goneSoon(childPid, "agy's SIGTERM-ignoring child");
  });
});
