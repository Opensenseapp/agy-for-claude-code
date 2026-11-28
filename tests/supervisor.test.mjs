// agy runs under a supervisor that leads its process group for the whole
// attempt and stops that group itself. These tests cover what used to leave
// processes running: a teardown that lost track of the group when agy exited
// first, and a job settled after its monitor died while agy carried on, which
// `cancel` then refused to stop.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test, { describe } from 'node:test';

import {
  deniedPsDir,
  finalized,
  goneSoon,
  isRunning,
  killQuietly,
  rawRecord,
  reaped,
  setup,
  startBackground,
  TERMINAL,
  waitFor,
} from './helpers.mjs';

// A short grace keeps escalation quick; agy's child ignores SIGTERM.
const STUBBORN = { FAKE_AGY_CHILD: 'ignore-term', AGY_KILL_GRACE_MS: '1500' };

const groupOf = (pid) => Number(spawnSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim());
const listed = (ctx, jobId, options) => JSON.parse(ctx.run(['status', '--json'], options).stdout).find((entry) => entry.id === jobId);

/** A held job with a stubborn child, under way; its monitor's pid. */
async function runningJob(t, ctx) {
  const { jobId } = startBackground(ctx);
  const { pid, childPid } = await ctx.ready();
  t.after(() => {
    ctx.release();
    [pid, childPid].forEach(killQuietly);
  });
  // (agyPid: how the same moment looked before supervisors, so this also runs against older code.)
  const started = (record) => record?.supervisorPid ?? record?.agyPid;
  const { monitorPid } = await waitFor(() => started(rawRecord(ctx.stateDir, jobId)) && rawRecord(ctx.stateDir, jobId), {
    what: "agy's supervisor to be recorded",
  });
  return { jobId, pid, childPid, monitorPid };
}

/** Kill the job's monitor outright, as an OOM kill or a stray `kill -9` would. */
async function killMonitor(monitorPid) {
  process.kill(monitorPid, 'SIGKILL');
  await goneSoon(monitorPid, 'the monitor');
}

describe("agy's supervisor holds its process group", { concurrency: true }, () => {
  test("the supervisor leads agy's group, and outlives agy while anything else is left in it", async (t) => {
    const ctx = setup({ hold: true, ...STUBBORN, AGY_KILL_GRACE_MS: '3000' });
    const { jobId, pid, childPid } = await runningJob(t, ctx);
    const { supervisorPid } = rawRecord(ctx.stateDir, jobId);
    assert.ok(Number.isInteger(supervisorPid), 'agy runs under a supervisor');
    assert.equal(groupOf(supervisorPid), supervisorPid, 'the supervisor leads its own process group');
    assert.equal(groupOf(pid), supervisorPid, "agy is in the supervisor's group");
    assert.equal(groupOf(childPid), supervisorPid, "and so is agy's child");

    const cancel = ctx.runAsync(['cancel', jobId]);
    await waitFor(() => reaped(pid), { what: 'agy to exit on SIGTERM' });
    assert.equal(isRunning(childPid), true, 'the stubborn child is still there during the grace period');
    assert.equal(isRunning(supervisorPid), true, 'so the supervisor, which identifies the group, is too');
    assert.equal((await cancel).status, 0);
    assert.equal((await finalized(ctx, jobId)).status, 'cancelled');
    assert.equal(isRunning(childPid), false);
    await goneSoon(supervisorPid, 'the supervisor');
  });

  test('the group is stopped completely even while the monitor is descheduled through the whole grace period', async (t) => {
    // Finding 3 of the second review: agy exits on SIGTERM, a child that ignores
    // it stays, and the monitor does not run again until after the grace period.
    // The group then had no leader, could not be identified, and was never sent
    // SIGKILL.
    const ctx = setup({ hold: true, ...STUBBORN });
    const { jobId, pid, childPid, monitorPid } = await runningJob(t, ctx);
    const cancel = ctx.runAsync(['cancel', jobId]);
    await waitFor(() => reaped(pid), { what: 'agy to exit on SIGTERM and be reaped' });
    process.kill(monitorPid, 'SIGSTOP');
    try {
      await waitFor(() => !isRunning(childPid), { timeoutMs: 8000, what: "agy's SIGTERM-ignoring child to be killed while the monitor is stopped" });
    } finally {
      process.kill(monitorPid, 'SIGCONT');
    }
    assert.equal((await cancel).status, 0);
    const record = await finalized(ctx, jobId);
    assert.equal(record.status, 'cancelled');
    assert.deepEqual(record.warnings.filter((warning) => /process group|supervisor/.test(warning)), [], 'a complete teardown carries no warning');
  });

  test("a job whose monitor died still ends at its deadline: the supervisor stops agy's group", async (t) => {
    const ctx = setup({ hold: true, ...STUBBORN });
    const { jobId } = startBackground(ctx, 'deadline without a monitor', ['--timeout', '6s']);
    const { pid, childPid } = await ctx.ready();
    t.after(() => {
      ctx.release();
      [pid, childPid].forEach(killQuietly);
    });
    const { monitorPid } = await waitFor(() => (rawRecord(ctx.stateDir, jobId)?.supervisorPid ?? rawRecord(ctx.stateDir, jobId)?.agyPid) && rawRecord(ctx.stateDir, jobId), { what: 'the supervisor' });
    await killMonitor(monitorPid);
    await goneSoon(pid, 'agy');
    await goneSoon(childPid, "agy's SIGTERM-ignoring child");
  });
});

describe('a job settled while agy is still running', { concurrency: true }, () => {
  test('status and result say agy is still running, and how to stop it', async (t) => {
    // Finding 4: settling froze the outcome as if agy were gone.
    const ctx = setup({ hold: true, ...STUBBORN });
    const { jobId, pid, childPid, monitorPid } = await runningJob(t, ctx);
    await killMonitor(monitorPid);
    const entry = listed(ctx, jobId);
    assert.ok(TERMINAL.has(entry.status), `settled once its monitor was gone (${entry.status})`);
    assert.equal(isRunning(pid) && isRunning(childPid), true, 'agy is still running');
    assert.equal(entry.workload, 'running', 'the job says that agy is still running');
    assert.match(ctx.run(['status']).stdout, /agy still running/);
    const result = ctx.run(['result', jobId]).stdout;
    assert.match(result, /agy still running under this job/);
    assert.match(result, new RegExp(`cancel ${jobId}`));
  });

  test('cancel stops agy and its group, and the outcome it was settled with stays', async (t) => {
    const ctx = setup({ hold: true, ...STUBBORN });
    const { jobId, pid, childPid, monitorPid } = await runningJob(t, ctx);
    await killMonitor(monitorPid);
    assert.ok(TERMINAL.has(listed(ctx, jobId).status), 'settled');
    const settled = rawRecord(ctx.stateDir, jobId);
    assert.equal(isRunning(pid) && isRunning(childPid), true, 'agy is still running');

    const cancel = await ctx.runAsync(['cancel', jobId]);
    assert.equal(cancel.status, 0, cancel.stdout + cancel.stderr);
    assert.match(cancel.stdout, /SIGTERM, then SIGKILL/);
    assert.match(cancel.stdout, /outcome is unchanged/);
    assert.equal(isRunning(pid), false, 'agy is gone when cancel returns');
    assert.equal(isRunning(childPid), false, "and so is agy's SIGTERM-ignoring child");
    assert.deepEqual(rawRecord(ctx.stateDir, jobId), settled, 'the first outcome stands');
    assert.equal(listed(ctx, jobId).workload, null);
    assert.equal(ctx.run(['cancel', jobId]).status, 1, 'a second cancel has nothing left to stop');
  });

  test('cancel --all includes it', async (t) => {
    const ctx = setup({ hold: true, ...STUBBORN });
    const { jobId, pid, childPid, monitorPid } = await runningJob(t, ctx);
    await killMonitor(monitorPid);
    assert.ok(TERMINAL.has(listed(ctx, jobId).status), 'settled');
    const cancel = await ctx.runAsync(['cancel', '--all']);
    assert.equal(cancel.status, 0, cancel.stdout + cancel.stderr);
    assert.match(cancel.stdout, new RegExp(`${jobId}: .*SIGKILL`));
    assert.equal(isRunning(pid) || isRunning(childPid), false, 'agy and its child are gone');
  });

  test('with ps denied throughout, it is settled and cancelled without a guess, through the cancel request', async (t) => {
    // The job, status and cancel all run where ps is denied. The monitor's
    // death is still provable (its pid is gone); the supervisor's state is not,
    // so cancel signals nothing itself and the supervisor, which watches for the
    // request, stops its own group, waiting out the whole grace period because
    // it cannot see when the group empties.
    const noPs = { PATH: `${deniedPsDir()}${path.delimiter}${process.env.PATH}` };
    const ctx = setup({ hold: true, ...STUBBORN, ...noPs });
    const { jobId, pid, childPid, monitorPid } = await runningJob(t, ctx);
    await killMonitor(monitorPid);
    const entry = listed(ctx, jobId);
    assert.ok(TERMINAL.has(entry.status), 'settled on the proof that its monitor is gone');
    assert.equal(entry.workload, 'unknown', 'whether agy still runs cannot be told without ps, and it says so');
    const cancel = await ctx.runAsync(['cancel', jobId]);
    assert.equal(cancel.status, 0, cancel.stdout + cancel.stderr);
    assert.equal(isRunning(pid) || isRunning(childPid), false, 'agy and its child are gone');
  });
});

describe('cancel waits for the supervisor it hands a settled job to', () => {
  test('a supervisor that finishes in the middle of a polling round is reported as it finished, with SIGKILL', async (t) => {
    // Cancel read the supervisor's status, then looked again to see whether it
    // was still there. When the supervisor sent SIGKILL and exited between the
    // two, cancel reported the first reading (SIGTERM only, still stopping) as
    // complete, without waiting for the group to go.
    const { spawn } = await import('node:child_process');
    const { once } = await import('node:events');
    const fs = await import('node:fs');
    const os = await import('node:os');
    process.env.AGY_PLUGIN_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-survivor-'));
    const jobs = await import('../plugins/agy/scripts/lib/jobs.mjs');
    const paths = await import('../plugins/agy/scripts/lib/paths.mjs');
    const { startTimeOf } = await import('../plugins/agy/scripts/lib/process.mjs');

    // Stands in for a supervisor in the middle of stopping its group.
    const supervisor = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore' });
    await once(supervisor, 'spawn');
    supervisor.unref();
    t.after(() => killQuietly(supervisor.pid));
    const job = jobs.createJob({ repoRoot: '/fake/survivor-poll', cwd: '/tmp', kind: 'task', prompt: 'p', tools: false, stream: true });
    const dir = paths.jobPaths(job.repoKey, job.id);
    paths.writeJsonAtomic(dir.supervisor(1), { pid: supervisor.pid, teardown: { reason: 'cancel', sent: ['SIGTERM'], result: 'stopping' } });
    jobs.saveJob({
      ...job,
      status: 'running',
      supervisorPid: supervisor.pid,
      supervisorStartedAt: startTimeOf(supervisor.pid),
      supervisorStatus: 'supervisor-1.json',
      agyPgid: supervisor.pid,
    });
    jobs.finalizeJob(job.repoKey, job.id, { status: 'failed', reason: 'settled from its log', survivor: { kind: 'supervisor' } });

    let finished = false;
    jobs.testHooks.at = (point) => {
      if (point !== 'survivor-poll' || finished) return;
      finished = true;
      paths.writeJsonAtomic(dir.supervisor(1), { pid: supervisor.pid, teardown: { reason: 'cancel', sent: ['SIGTERM', 'SIGKILL'], result: 'killed' } });
      process.kill(-supervisor.pid, 'SIGKILL');
    };
    let outcome;
    try {
      outcome = await jobs.requestCancel(job.id, { graceMs: 500 });
    } finally {
      jobs.testHooks.at = null;
    }
    assert.ok(finished, 'the supervisor finished during a polling round');
    assert.match(outcome.reason, /SIGTERM, then SIGKILL/, outcome.reason);
    assert.equal(outcome.ok, true);
    assert.equal(isRunning(supervisor.pid), false);
  });
});
