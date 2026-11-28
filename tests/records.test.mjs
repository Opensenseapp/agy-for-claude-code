// Job records are written by several processes at once (the launching process,
// the monitor, waiters, status, cancel). These tests force the interleavings that
// used to lose updates, deterministically, with a hook that pauses one writer
// between its read and its write.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';

import { exitedProcess, RECORD_WRITER, waitFor } from './helpers.mjs';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-records-'));
process.env.AGY_PLUGIN_STATE_DIR = stateDir;

const jobs = await import('../plugins/agy/scripts/lib/jobs.mjs');
const paths = await import('../plugins/agy/scripts/lib/paths.mjs');
const { STATUS } = await import('../plugins/agy/scripts/lib/outcome.mjs');
const { startTimeOf } = await import('../plugins/agy/scripts/lib/process.mjs');

let counter = 0;
const makeJob = (overrides = {}) =>
  jobs.createJob({ repoRoot: `/fake/records-${counter++}`, cwd: os.tmpdir(), kind: 'task', prompt: 'p', tools: false, stream: true, ...overrides });

const stored = (record) => JSON.parse(fs.readFileSync(paths.jobPaths(record.repoKey, record.id).record, 'utf8'));

/** Run one record write in its own process (tests/fixtures/record-writer.mjs). */
function writer(name, op, jobId, { arg, pause = false, hookDir }) {
  const child = spawn(process.execPath, [RECORD_WRITER, op, jobId, ...(arg === undefined ? [] : [String(arg)])], {
    env: { ...process.env, AGY_PLUGIN_STATE_DIR: stateDir, HOOK_DIR: hookDir, HOOK_NAME: name, HOOK_PAUSE: pause ? '1' : '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  let exited = false;
  const done = new Promise((resolve) =>
    child.on('close', (code) => {
      exited = true;
      resolve({ code, stdout, stderr, record: code === 0 ? JSON.parse(stdout) : null });
    }),
  );
  return { done, hasExited: () => exited };
}

/**
 * A pauses after reading the record; B writes while A is paused (or, once the
 * record is locked, finds it busy and waits); then A is resumed.
 */
async function interleave({ record, first, second }) {
  const hookDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hook-'));
  const a = writer('a', first.op, record.id, { arg: first.arg, pause: true, hookDir });
  await waitFor(() => fs.existsSync(path.join(hookDir, 'a.paused')), { what: 'writer A to pause between its read and its write' });
  const b = writer('b', second.op, record.id, { arg: second.arg, hookDir });
  await waitFor(() => b.hasExited() || fs.existsSync(path.join(hookDir, 'b.blocked')), { what: 'writer B to write or to find the record locked' });
  const bWroteWhileAWasPaused = b.hasExited();
  fs.writeFileSync(path.join(hookDir, 'a.resume'), '');
  const [outA, outB] = await Promise.all([a.done, b.done]);
  assert.equal(outA.code, 0, outA.stderr);
  assert.equal(outB.code, 0, outB.stderr);
  return { a: outA.record, b: outB.record, bWroteWhileAWasPaused };
}

describe('concurrent record writes', { concurrency: true }, () => {
  test('the launching process recording the monitor cannot undo the monitor finalizing the job', async () => {
    const record = jobs.saveJob({ ...makeJob(), status: 'running', monitorPid: process.pid, monitorStartedAt: startTimeOf(process.pid) });
    const { b } = await interleave({
      record,
      first: { op: 'record-monitor', arg: 4242 },
      second: { op: 'finalize' },
    });
    const final = stored(record);
    assert.equal(final.status, STATUS.SUCCEEDED, 'a finalized job must never move back to running');
    assert.equal(final.exitCode, 0);
    assert.equal(final.attempts.length, 1);
    assert.deepEqual(final, b, 'the record the monitor finalized is the one that stays');
  });

  test('a finalized record stays as the first finalizer left it, whoever writes after', async () => {
    // B settles a job whose monitor is positively gone while A, the monitor
    // stand-in, is between reading and writing its own final record.
    const gone = await exitedProcess(startTimeOf);
    const record = jobs.saveJob({ ...makeJob(), status: 'running', monitorPid: gone.pid, monitorStartedAt: gone.startedAt });
    const { a, b } = await interleave({
      record,
      first: { op: 'finalize' },
      second: { op: 'reconcile' },
    });
    assert.ok(jobs.isTerminal(a.status) && jobs.isTerminal(b.status), 'both writers saw a terminal record');
    // Each writer saw the record terminal; neither may have its view replaced afterwards.
    assert.deepEqual(stored(record), a, 'the first terminal record written is the one that stays');
    assert.deepEqual(stored(record), b, 'once a writer has seen the record terminal, it never changes again');
  });
});

describe('terminal records are final', () => {
  test('saving a non-terminal record over a terminal one leaves the terminal record as it was', () => {
    const record = makeJob();
    const done = jobs.saveJob({ ...record, status: STATUS.SUCCEEDED, exitCode: 0, reason: 'completed', usage: { total_tokens: 2 } });
    jobs.saveJob({ ...record, status: 'running', monitorPid: 4242 });
    assert.deepEqual(stored(record), done);
  });

  test('a patch to a terminal record changes nothing', () => {
    const record = makeJob();
    const done = jobs.saveJob({ ...record, status: STATUS.CANCELLED, reason: 'cancelled by request' });
    jobs.patchJob(record.id, { monitorPid: 4242, status: 'running' });
    assert.deepEqual(stored(record), done);
  });
});

describe('the record lock', () => {
  test('a lock left by a process that died is taken over, not waited on forever', async () => {
    const record = makeJob();
    const gone = await exitedProcess(startTimeOf);
    const lock = path.join(paths.jobPaths(record.repoKey, record.id).dir, 'record.lock');
    fs.writeFileSync(lock, JSON.stringify({ pid: gone.pid, startedAt: gone.startedAt, token: 'dead', at: Date.now() }));
    const started = Date.now();
    const saved = jobs.patchJob(record.id, { label: 'after a dead holder' });
    assert.equal(saved.label, 'after a dead holder');
    assert.ok(Date.now() - started < 5000, 'a dead holder is recognized at once');
    assert.equal(fs.existsSync(lock), false, 'the lock is released afterwards');
  });

  test('a lock held by a live process is waited on and not broken', async () => {
    const record = makeJob();
    const lock = path.join(paths.jobPaths(record.repoKey, record.id).dir, 'record.lock');
    // This process stands in for a live holder; a writer in another process must wait for it.
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAt: startTimeOf(process.pid), token: 'live', at: Date.now() }));
    const hookDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hook-'));
    const b = writer('b', 'finalize', record.id, { hookDir });
    await waitFor(() => fs.existsSync(path.join(hookDir, 'b.blocked')), { what: 'the writer to find the record locked' });
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(b.hasExited(), false, 'a live holder is not broken');
    assert.equal(stored(record).status, 'starting');
    fs.rmSync(lock);
    const out = await b.done;
    assert.equal(out.code, 0, out.stderr);
    assert.equal(stored(record).status, STATUS.SUCCEEDED);
  });
});
