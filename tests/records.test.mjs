// Job state is written by several processes at once (the monitor, waiters,
// status, cancel). These tests drive the interleavings that used to lose or undo
// an outcome, deterministically, by stopping writer processes at named
// checkpoints (tests/fixtures/record-writer.mjs, lib/checkpoints.mjs).
//
// The invariant every test checks: once any writer has seen the job finished,
// the job never changes again, and every writer ends up with the same outcome.
//
// Several of them stop a writer at points inside the record lock that 0.2.1's
// successor used (`lock-inspected`, `lock-moved-aside`, `lock-busy`). The lock is
// gone; those points no longer exist, a writer simply runs past them, and the
// same interleavings must still leave the first outcome standing.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';

import { deniedPsDir, exitedProcess, gated, RECORD_WRITER, sleep, waitFor } from './helpers.mjs';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-records-'));
process.env.AGY_PLUGIN_STATE_DIR = stateDir;

const jobs = await import('../plugins/agy/scripts/lib/jobs.mjs');
const paths = await import('../plugins/agy/scripts/lib/paths.mjs');
const { STATUS } = await import('../plugins/agy/scripts/lib/outcome.mjs');
const { startTimeOf } = await import('../plugins/agy/scripts/lib/process.mjs');

let counter = 0;
const makeJob = (overrides = {}) =>
  jobs.createJob({ repoRoot: `/fake/records-${counter++}`, cwd: os.tmpdir(), kind: 'task', prompt: 'p', tools: false, stream: true, ...overrides });

const jobDirOf = (record) => paths.jobPaths(record.repoKey, record.id).dir;
const stored = (record) => jobs.loadJob(record.id);
const noPs = () => ({ PATH: `${deniedPsDir()}${path.delimiter}${process.env.PATH}` });

/** A running job whose monitor is positively gone, as a crashed monitor leaves it. */
async function orphanedJob() {
  const gone = await exitedProcess(startTimeOf);
  return jobs.saveJob({ ...makeJob(), status: 'running', monitorPid: gone.pid, monitorStartedAt: gone.startedAt });
}

/** A lock file naming a process that has exited, as a crashed writer of the earlier lock left it. */
async function staleLock(record) {
  const gone = await exitedProcess(startTimeOf);
  fs.writeFileSync(path.join(jobDirOf(record), 'record.lock'), JSON.stringify({ pid: gone.pid, startedAt: gone.startedAt, token: 'dead', at: new Date().toISOString() }));
}

function writers() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gates-'));
  return (name, op, jobId, { arg, gates, marks, env } = {}) =>
    gated({
      name,
      dir,
      args: [RECORD_WRITER, op, jobId, ...(arg === undefined ? [] : [String(arg)])],
      env: { ...process.env, AGY_PLUGIN_STATE_DIR: stateDir, ...env },
      gates,
      marks,
    });
}

async function finished(...procs) {
  const outs = await Promise.all(procs.map((proc) => proc.done));
  for (const out of outs) assert.equal(out.code, 0, out.stderr);
  return outs.map((out) => out.output);
}

/** Every writer that saw the job finished saw the job as it is stored now, and it is finished. */
function assertFirstOutcomeStands(record, outputs) {
  const final = stored(record);
  assert.ok(jobs.isTerminal(final.status), `the job ended ${final.status}`);
  for (const output of outputs.filter((out) => out && jobs.isTerminal(out.status))) {
    assert.deepEqual(final, output, `a writer saw the job ${output.status}; it must never change after that, but it is now ${final.status}`);
  }
}

describe('concurrent writers', { concurrency: true }, () => {
  test('two writers breaking a stale lock, and a third writer, cannot overwrite the first outcome', async () => {
    // Finding 1 of the second review: breakers A and B both judge a dead
    // holder's lock stale; A breaks it, takes the lock and stops before writing;
    // B moves A's lock aside; C takes the empty slot and stops before writing; B
    // cannot put A's lock back and deletes it. A and C then both "held" the lock,
    // and A's write replaced C's finished record.
    const record = await orphanedJob();
    await staleLock(record);
    const writer = writers();
    const a = writer('a', 'finalize', record.id, { arg: STATUS.SUCCEEDED, gates: ['lock-inspected', 'before-write'] });
    await a.settle('to judge the dead holder stale');
    const b = writer('b', 'finalize', record.id, { arg: STATUS.CANCELLED, gates: ['lock-inspected', 'lock-moved-aside'] });
    await b.settle('to judge the dead holder stale');
    a.go(); // break the stale lock, take the lock, stop before writing
    await a.settle('to stop before writing');
    b.go(); // move A's lock aside
    await b.settle('to move the lock aside');
    const c = writer('c', 'finalize', record.id, { arg: STATUS.FAILED, gates: ['before-write'] });
    await c.settle('to stop before writing');
    b.go(); // fail to restore A's lock, delete it
    await waitFor(() => !fs.readdirSync(jobDirOf(record)).some((name) => name.startsWith('record.lock.stale-')), { what: 'B to give up restoring the lock' });
    c.go();
    await c.done;
    a.go();
    assertFirstOutcomeStands(record, await finished(a, b, c));
  });

  test('a writer that cannot be inspected and has been busy for over ten seconds cannot have its write overtaken and then land on a finished job', async () => {
    // Finding 2: with ps denied, a holder over ten seconds old was presumed dead
    // and its lock taken while it was still about to write.
    const record = await orphanedJob();
    const writer = writers();
    const a = writer('a', 'progress', record.id, { gates: ['before-write'] });
    await a.settle('to stop before writing');
    const lock = path.join(jobDirOf(record), 'record.lock');
    if (fs.existsSync(lock)) fs.utimesSync(lock, new Date(Date.now() - 11_000), new Date(Date.now() - 11_000));
    const b = writer('b', 'finalize', record.id, { arg: STATUS.FAILED, env: noPs() });
    const [bOut] = await finished(b);
    a.go();
    const [aOut] = await finished(a);
    assertFirstOutcomeStands(record, [bOut, aOut]);
    assert.equal(stored(record).status, STATUS.FAILED);
  });

  test('a writer that waited ten seconds for its turn cannot have its write overtaken and then land on a finished job', { timeout: 60_000 }, async () => {
    // Finding 2, second half: a lock's age was taken from its temp file, written
    // before the wait, so a writer that had waited ten seconds held a lock that
    // already looked stale to a writer that could not inspect it.
    const record = await orphanedJob();
    const writer = writers();
    const holder = writer('h', 'progress', record.id, { gates: ['before-write'] });
    await holder.settle('to stop before writing');
    const waiter = writer('c', 'progress', record.id, { gates: ['before-write'], marks: ['lock-busy'] });
    await waitFor(() => waiter.marked('lock-busy') || waiter.pausedAt() || waiter.exited(), { what: 'C to find the job busy, or to reach its write' });
    await sleep(10_500);
    holder.go();
    await holder.done;
    await waiter.settle('to stop before writing');
    const d = writer('d', 'finalize', record.id, { arg: STATUS.FAILED, env: noPs() });
    const [dOut] = await finished(d);
    waiter.go();
    const outputs = await finished(holder, waiter);
    assertFirstOutcomeStands(record, [dOut, ...outputs]);
    assert.equal(stored(record).status, STATUS.FAILED);
  });

  test('a progress write that lands after the job finished does not change it', async () => {
    // The first review's case: the monitor's own stale write undoing its outcome.
    const record = jobs.saveJob({ ...makeJob(), status: 'running', monitorPid: process.pid, monitorStartedAt: startTimeOf(process.pid) });
    const writer = writers();
    const a = writer('a', 'progress', record.id, { gates: ['before-write'] });
    await a.settle('to stop before writing');
    // B writes while A is stopped (or, where writes take turns, waits for A's).
    const b = writer('b', 'finalize', record.id, { marks: ['lock-busy'] });
    await waitFor(() => b.exited() || b.marked('lock-busy'), { what: 'B to write, or to wait its turn' });
    a.go();
    const [aOut, bOut] = await finished(a, b);
    assertFirstOutcomeStands(record, [bOut, aOut]);
    assert.equal(stored(record).status, STATUS.SUCCEEDED);
    assert.equal(stored(record).exitCode, 0);
  });

  test('a monitor finalizing and a waiter settling the same job agree on one outcome', async () => {
    const record = await orphanedJob();
    const writer = writers();
    const a = writer('a', 'finalize', record.id, { gates: ['before-write'] });
    await a.settle('to stop before writing');
    const b = writer('b', 'reconcile', record.id, { marks: ['lock-busy'] });
    await waitFor(() => b.exited() || b.marked('lock-busy'), { what: 'B to write, or to wait its turn' });
    a.go();
    const [aOut, bOut] = await finished(a, b);
    assert.ok(jobs.isTerminal(aOut.status) && jobs.isTerminal(bOut.status), 'both writers saw the job finished');
    assertFirstOutcomeStands(record, [aOut, bOut]);
  });
});

describe('finished jobs are final', () => {
  test('saving a running record over a finished one leaves it as it was', () => {
    const record = makeJob();
    const done = jobs.saveJob({ ...record, status: STATUS.SUCCEEDED, exitCode: 0, reason: 'completed', usage: { total_tokens: 2 } });
    jobs.saveJob({ ...record, status: 'running', monitorPid: 4242 });
    assert.deepEqual(stored(record), done);
  });

  test('a patch to a finished job changes nothing', () => {
    const record = makeJob();
    const done = jobs.saveJob({ ...record, status: STATUS.CANCELLED, reason: 'cancelled by request' });
    jobs.patchJob(record.id, { monitorPid: 4242, status: 'running' });
    assert.deepEqual(stored(record), done);
  });

  test('a published outcome is what every reader sees, whatever the record says afterwards', () => {
    const record = makeJob();
    const final = jobs.finalizeJob(record.repoKey, record.id, { status: STATUS.FAILED, reason: 'first' });
    const again = jobs.finalizeJob(record.repoKey, record.id, { status: STATUS.SUCCEEDED, reason: 'second' });
    assert.deepEqual(again, final, 'the second outcome is not published');
    fs.writeFileSync(paths.jobPaths(record.repoKey, record.id).record, JSON.stringify({ ...record, status: 'running' }));
    assert.deepEqual(stored(record), final);
    assert.equal(stored(record).reason, 'first');
  });

  test('no lock is involved: a lock file left by an earlier version blocks nothing', async () => {
    const record = makeJob();
    fs.writeFileSync(path.join(jobDirOf(record), 'record.lock'), JSON.stringify({ pid: process.pid, startedAt: startTimeOf(process.pid), token: 'live', at: new Date().toISOString() }));
    const started = Date.now();
    assert.equal(jobs.patchJob(record.id, { label: 'with a lock file present' }).label, 'with a lock file present');
    assert.equal(jobs.finalizeJob(record.repoKey, record.id, { status: STATUS.SUCCEEDED, reason: 'completed' }).status, STATUS.SUCCEEDED);
    assert.ok(Date.now() - started < 1000);
  });
});
