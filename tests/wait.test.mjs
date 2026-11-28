// A caller that is killed must not take its job down, and `wait` must block
// safely: end to end, against the fake agy, with a private state directory.
//
// Runs that must still be going when a test acts on them are held (the fake agy
// does not answer until the test releases it), and tests act once agy reports
// itself under way, so a loaded machine cannot finish a job early.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';

import {
  COMPANION,
  exitedProcess,
  finalized,
  gated,
  goneSoon,
  jobIds,
  killQuietly,
  rawRecord,
  setup,
  startBackground,
  waitFor,
} from './helpers.mjs';

const { startTimeOf } = await import('../plugins/agy/scripts/lib/process.mjs');
const { resolveRepoRoot } = await import('../plugins/agy/scripts/lib/git.mjs');
const jobs = await import('../plugins/agy/scripts/lib/jobs.mjs');

/** Start a held foreground task and return once agy itself is running. */
async function startForeground(ctx, text, options) {
  const run = ctx.start(['task', '--label', 'caller-test', text], options);
  const jobId = await waitFor(() => jobIds(ctx.stateDir)[0], { what: 'the job record' });
  await ctx.ready();
  return { ...run, jobId };
}

/**
 * A directory with a `ps` that runs the real one after noting which process
 * called it. A waiter calls ps from its polling loop, which starts only after
 * its signal handlers are installed: the note is the waiter saying it is ready.
 */
function tracingPs() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-trace-ps-'));
  const log = path.join(dir, 'callers');
  const real = spawnSync('/bin/sh', ['-c', 'command -v ps'], { encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(path.join(dir, 'ps'), `#!/bin/sh\necho "$PPID" >> '${log}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
  const calledBy = (pid) => {
    try {
      return fs.readFileSync(log, 'utf8').split('\n').includes(String(pid));
    } catch {
      return false;
    }
  };
  return { env: { PATH: `${dir}${path.delimiter}${process.env.PATH}` }, calledBy };
}

const parentOf = (pid) => Number(spawnSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim());
const groupOf = (pid) => Number(spawnSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim());
function ancestorsOf(pid) {
  const chain = [];
  for (let current = parentOf(pid); Number.isInteger(current) && current > 1 && chain.length < 64; current = parentOf(current)) {
    chain.push(current);
  }
  return chain;
}

describe('foreground runs survive their caller', { concurrency: true }, () => {
  test('SIGTERM to a foreground run leaves the job running; it finishes and result returns its output', async (t) => {
    const ctx = setup({ hold: true, FAKE_AGY_RESPONSE: 'survived SIGTERM' });
    t.after(ctx.release);
    const { child, done, jobId } = await startForeground(ctx, 'answer with sigterm');
    child.kill('SIGTERM');
    const out = await done;

    assert.doesNotMatch(out.stdout, /— cancelled|cancelled by request/, 'the caller being stopped must not cancel the job');
    assert.equal(out.code, 4, out.stdout + out.stderr);
    assert.match(out.stdout, /keeps running in the background/);
    for (const sub of ['wait', 'result', 'cancel']) {
      assert.match(out.stdout, new RegExp(`agy-companion\\.mjs"? ${sub} ${jobId}`), `${sub} command`);
    }
    assert.equal(rawRecord(ctx.stateDir, jobId).status, 'running', 'still running after its caller left');

    ctx.release();
    const record = await finalized(ctx, jobId);
    assert.equal(record.status, 'succeeded');
    assert.equal(record.exitCode, 0);
    const result = ctx.run(['result', jobId]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /survived SIGTERM/);
  });

  test('SIGINT and SIGHUP detach the same way', async () => {
    await Promise.all(
      ['SIGINT', 'SIGHUP'].map(async (signal) => {
        const ctx = setup({ hold: true, FAKE_AGY_RESPONSE: `survived ${signal}` });
        try {
          const { child, done, jobId } = await startForeground(ctx, `answer with ${signal}`);
          child.kill(signal);
          const out = await done;
          assert.equal(out.code, 4, `${signal}: ${out.stdout}${out.stderr}`);
          assert.match(out.stdout, new RegExp(jobId));
          ctx.release();
          const record = await finalized(ctx, jobId);
          assert.equal(record.status, 'succeeded', signal);
        } finally {
          ctx.release();
        }
      }),
    );
  });

  test('a signal that lands while the monitor is still being launched also only ends the wait', async (t) => {
    // The caller is stopped at the `launch` checkpoint: its job exists and is
    // claimed, and its monitor has not been started. The signal lands there.
    const ctx = setup({ hold: true, FAKE_AGY_RESPONSE: 'survived an early SIGTERM' });
    t.after(ctx.release);
    const gates = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gates-'));
    const caller = gated({ name: 'caller', dir: gates, cwd: ctx.repo, env: ctx.env, args: [COMPANION, 'task', 'signal me early'], gates: ['launch'] });
    t.after(() => killQuietly(caller.pid));
    await caller.settle('to stop before starting its monitor');
    assert.equal(caller.pausedAt(), 'launch');
    const [jobId] = jobIds(ctx.stateDir);
    assert.equal(rawRecord(ctx.stateDir, jobId).monitorPid ?? null, null, 'no monitor yet');
    caller.child.kill('SIGTERM');
    caller.go();
    const out = await caller.done;
    assert.equal(out.code, 4, out.stdout + out.stderr);
    assert.match(out.stdout, /keeps running in the background/);
    ctx.release();
    const record = await finalized(ctx, jobId);
    assert.equal(record.status, 'succeeded');
    assert.match(ctx.run(['result', jobId]).stdout, /survived an early SIGTERM/);
  });

  test('SIGKILL of the waiting process leaves the job running under its own monitor', async (t) => {
    const ctx = setup({ hold: true, FAKE_AGY_RESPONSE: 'survived SIGKILL' });
    t.after(ctx.release);
    const { child, done, jobId } = await startForeground(ctx, 'answer with sigkill');
    child.kill('SIGKILL');
    await done;
    ctx.release();

    // Finalized by a live monitor (exit code and attempts recorded), not
    // reconstructed from the logs after the fact.
    const record = await finalized(ctx, jobId);
    assert.equal(record.status, 'succeeded');
    assert.equal(record.exitCode, 0);
    assert.equal(record.attempts.length, 1);
    assert.match(ctx.run(['result', jobId]).stdout, /survived SIGKILL/);
  });

  test('a finished foreground run prints exactly what result prints, with the same exit codes', async () => {
    const ctx = setup({ FAKE_AGY_RESPONSE: 'all done' });
    const { child, done } = ctx.start(['task', 'finish normally']);
    const out = await done;
    assert.equal(out.code, 0, out.stderr);
    const [jobId] = jobIds(ctx.stateDir);
    assert.equal(out.stdout, ctx.run(['result', jobId]).stdout);
    // The 0.2.1 shape, not just whatever result prints.
    assert.equal(
      out.stdout,
      `**agy task** — succeeded  \`${jobId}\`\nModel: agy's default model\n_0.1s · in 1, out 1_\n\nall done\n\n_Continue this thread: \`--resume conv-fake\`_\n`,
    );
    // The job ran under its own detached monitor, not inside the caller.
    assert.notEqual(rawRecord(ctx.stateDir, jobId).monitorPid, child.pid);

    const failing = setup({ FAKE_AGY_REFUSE_MODELS: 'default' });
    const failed = failing.run(['task', 'this one fails']);
    assert.equal(failed.status, 1, failed.stderr);
    assert.match(failed.stdout, /— failed/);
    assert.match(failed.stdout, /agy exited with code 3/);
    assert.doesNotMatch(failed.stdout, /exited without finalizing/, 'finalized by the monitor, not settled after the fact');
  });

  test("the monitor is outside the caller's process tree and group, so killing them cannot reach it", async (t) => {
    const ctx = setup({ hold: true });
    t.after(ctx.release);
    // The caller gets a process group of its own, which this test then kills whole.
    const { child, done, jobId } = await startForeground(ctx, 'tree', { detached: true });
    const { pid: agyPid } = await ctx.ready();
    const { monitorPid, supervisorPid } = await waitFor(() => rawRecord(ctx.stateDir, jobId)?.supervisorPid && rawRecord(ctx.stateDir, jobId), { what: 'the supervisor' });
    assert.notEqual(monitorPid, child.pid);
    for (const [name, pid] of [['monitor', monitorPid], ['supervisor', supervisorPid], ['agy', agyPid]]) {
      assert.ok(Number.isInteger(pid) && pid > 1, `the ${name} has a pid`);
      assert.ok(!ancestorsOf(pid).includes(child.pid), `the waiting process must not be an ancestor of the ${name}`);
      assert.notEqual(groupOf(pid), groupOf(child.pid), `the ${name} must not share the caller's process group`);
    }
    process.kill(-child.pid, 'SIGKILL');
    await done;
    ctx.release();
    assert.equal((await finalized(ctx, jobId)).status, 'succeeded');
  });

  test('cancel still stops a foreground run, kills agy and its children, and the waiting process reports it', async (t) => {
    const ctx = setup({ hold: true, FAKE_AGY_CHILD: 'ignore-term', AGY_KILL_GRACE_MS: '1000' });
    const { done, jobId } = await startForeground(ctx, 'cancel me');
    const { pid, childPid } = await ctx.ready();
    t.after(() => [pid, childPid].forEach(killQuietly));
    const cancel = await ctx.runAsync(['cancel', jobId]);
    assert.equal(cancel.status, 0, cancel.stdout + cancel.stderr);
    const out = await done;
    assert.equal(out.code, 1, out.stdout);
    assert.match(out.stdout, /— cancelled/);
    assert.equal(rawRecord(ctx.stateDir, jobId).status, 'cancelled');
    await goneSoon(pid, 'agy');
    await goneSoon(childPid, "agy's SIGTERM-ignoring child");
  });

  test('an oversized prompt is still a usage error, before any job starts', () => {
    const ctx = setup();
    const result = ctx.run(['task', '--prompt-stdin'], { input: 'x'.repeat(450_000) });
    assert.equal(result.status, 2, result.stdout);
    assert.match(result.stderr, /byte limit/);
    assert.deepEqual(jobIds(ctx.stateDir), []);
  });
});

const elsewhere = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agy-elsewhere-'));

/**
 * A record written straight into a state directory, as a crashed run would leave
 * it. Synchronous, so concurrent tests cannot switch the state directory under it.
 */
function forgeJob(ctx, fields, spec = {}) {
  const saved = process.env.AGY_PLUGIN_STATE_DIR;
  process.env.AGY_PLUGIN_STATE_DIR = ctx.stateDir;
  try {
    const record = jobs.createJob({ repoRoot: resolveRepoRoot(ctx.repo), cwd: ctx.repo, kind: 'task', prompt: 'forged', tools: true, stream: true, ...spec });
    if (spec.claim) jobs.claimJob(record);
    return jobs.saveJob({ ...record, ...fields });
  } finally {
    process.env.AGY_PLUGIN_STATE_DIR = saved;
  }
}

describe('wait', { concurrency: true }, () => {
  test('blocks until the job finishes, then prints exactly what result prints, from any directory', async (t) => {
    const ctx = setup({ hold: true, FAKE_AGY_RESPONSE: 'waited for it' });
    t.after(ctx.release);
    const { jobId } = startBackground(ctx);
    await ctx.ready();
    // Released only once the waiter is polling the running job, so it has blocked.
    const trace = tracingPs();
    const waiter = ctx.start(['wait', jobId], { cwd: elsewhere(), env: trace.env });
    await waitFor(() => trace.calledBy(waiter.child.pid), { what: 'the waiter to be polling the running job' });
    assert.equal(rawRecord(ctx.stateDir, jobId).status, 'running', 'still running while the waiter blocks');
    ctx.release();
    const { code, stdout, stderr } = await waiter.done;
    const waited = { status: code, stdout, stderr };
    assert.equal(waited.status, 0, waited.stdout + waited.stderr);
    assert.match(waited.stdout, /waited for it/);
    assert.equal(waited.stdout, ctx.run(['result', jobId], { cwd: elsewhere() }).stdout);
    assert.equal(
      ctx.run(['wait', jobId, '--json'], { cwd: elsewhere() }).stdout,
      ctx.run(['result', jobId, '--json'], { cwd: elsewhere() }).stdout,
    );
  });

  test('on its own timeout it says the job is still running, exits 3 and leaves the job alone', async (t) => {
    const ctx = setup({ hold: true, FAKE_AGY_RESPONSE: 'finished after the wait gave up' });
    t.after(ctx.release);
    const { jobId } = startBackground(ctx);
    await ctx.ready();
    const started = Date.now();
    const waited = await ctx.runAsync(['wait', jobId, '--timeout', '1s']);
    const took = Date.now() - started;
    assert.equal(waited.status, 3, waited.stdout + waited.stderr);
    assert.ok(took >= 900 && took < 20_000, `waited ${took}ms for a 1s timeout`);
    assert.match(waited.stdout, /still running/);
    assert.match(waited.stdout, /running for \d+s/);
    assert.match(waited.stdout, /stdout\.ndjson/);
    for (const sub of ['wait', 'result', 'cancel']) assert.match(waited.stdout, new RegExp(`${sub} ${jobId}`), sub);

    const json = await ctx.runAsync(['wait', jobId, '--timeout', '200ms', '--json']);
    assert.equal(json.status, 3);
    assert.equal(JSON.parse(json.stdout).stillRunning, true);
    assert.equal(rawRecord(ctx.stateDir, jobId).status, 'running', 'a wait that gave up must not touch the job');

    ctx.release();
    const record = await finalized(ctx, jobId);
    assert.equal(record.status, 'succeeded');
    assert.match(ctx.run(['result', jobId]).stdout, /finished after the wait gave up/);
  });

  test('returns the same exit code a foreground run would for a failed job', async () => {
    const ctx = setup({ FAKE_AGY_REFUSE_MODELS: 'default' });
    const { jobId } = startBackground(ctx, 'this one fails');
    const waited = await ctx.runAsync(['wait', jobId]);
    assert.equal(waited.status, 1, waited.stdout);
    assert.match(waited.stdout, /— failed/);
    assert.match(waited.stdout, /agy exited with code 3/);
    assert.doesNotMatch(waited.stdout, /exited without finalizing/);
  });

  test('a job whose monitor has exited is settled at once, not waited on until the timeout', async () => {
    const ctx = setup();
    const gone = await exitedProcess(startTimeOf);
    const record = forgeJob(ctx, { status: 'running', monitorPid: gone.pid, monitorStartedAt: gone.startedAt }, { prompt: 'orphaned' });
    const started = Date.now();
    const waited = await ctx.runAsync(['wait', record.id, '--timeout', '60s']);
    assert.ok(Date.now() - started < 20_000, 'must not wait for the timeout');
    assert.equal(waited.status, 1, waited.stdout + waited.stderr);
    assert.match(waited.stdout, /monitor .*exited without finalizing/);
    assert.equal(rawRecord(ctx.stateDir, record.id).status, 'failed');
  });

  test('a job whose monitor pid now belongs to another process is settled the same way', async () => {
    const ctx = setup();
    // This test process is alive, but it is not the process that started at that time.
    const record = forgeJob(ctx, { status: 'running', monitorPid: process.pid, monitorStartedAt: 'Thu Jan  1 00:00:00 1970' }, { prompt: 'reused pid' });
    const waited = await ctx.runAsync(['wait', record.id, '--timeout', '60s']);
    assert.equal(waited.status, 1, waited.stdout + waited.stderr);
    assert.match(waited.stdout, /monitor .*exited without finalizing/);
  });

  test('a job it settles prints exactly what result prints, however it was settled', async () => {
    const ctx = setup();
    const gone = await exitedProcess(startTimeOf);
    const orphan = forgeJob(ctx, { status: 'running', monitorPid: gone.pid, monitorStartedAt: gone.startedAt }, { prompt: 'settled by wait' });
    const waited = await ctx.runAsync(['wait', orphan.id, '--timeout', '60s']);
    assert.equal(waited.status, 1, waited.stdout + waited.stderr);
    assert.match(waited.stdout, /monitor exited without finalizing/);
    assert.equal(waited.stdout, ctx.run(['result', orphan.id]).stdout);

    const abandoned = forgeJob(ctx, { createdAt: new Date(Date.now() - 120_000).toISOString() }, { prompt: 'never launched' });
    const waitedAbandoned = await ctx.runAsync(['wait', abandoned.id]);
    assert.match(waitedAbandoned.stdout, /never started/);
    assert.equal(waitedAbandoned.stdout, ctx.run(['result', abandoned.id]).stdout);
  });

  test('a malformed or unknown job id is a usage error', () => {
    const ctx = setup();
    for (const [args, message] of [
      [['wait', '../../etc'], /not a valid job id/],
      [['wait', 'job_20260101T000000Z_000000000000'], /no job found/],
      [['wait'], /a job id is required/],
    ]) {
      const result = ctx.run(args);
      assert.equal(result.status, 2, args.join(' '));
      assert.match(result.stderr, message, args.join(' '));
    }
  });

  test('a stopped wait exits 4 and the job carries on', async (t) => {
    const ctx = setup({ hold: true });
    t.after(ctx.release);
    const { jobId } = startBackground(ctx);
    await ctx.ready();
    const trace = tracingPs();
    const { child, done } = ctx.start(['wait', jobId], { env: trace.env });
    await waitFor(() => trace.calledBy(child.pid), { what: 'the waiter to start polling' });
    child.kill('SIGTERM');
    const out = await done;
    assert.equal(out.code, 4, out.stdout + out.stderr);
    assert.match(out.stdout, /keeps running/);
    assert.equal(rawRecord(ctx.stateDir, jobId).status, 'running');
    ctx.release();
    assert.equal((await finalized(ctx, jobId)).status, 'succeeded');
  });

  test('the background launch and the help text point at wait, whose default stays under 180 s', async () => {
    const ctx = setup();
    const { jobId, launched } = startBackground(ctx);
    assert.match(launched.stdout, new RegExp(`wait ${jobId}`));
    const help = ctx.run(['--help']).stdout;
    assert.match(help, /wait <job-id>/);
    assert.match(help, /150s/);
    const jobs = await import('../plugins/agy/scripts/lib/jobs.mjs');
    assert.ok(jobs.DEFAULT_WAIT_MS < 180_000);
    await ctx.runAsync(['wait', jobId]);
  });

  test('a suppressed duplicate leaves no job behind, not even an index entry', async (t) => {
    const ctx = setup({ hold: true });
    t.after(ctx.release);
    const { jobId } = startBackground(ctx, 'the same work');
    await ctx.ready();
    const again = ctx.run(['task', '--background', 'the same work']);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, new RegExp(`already running: ${jobId}`));
    assert.deepEqual(jobIds(ctx.stateDir), [jobId], 'the discarded job keeps no index entry');
    ctx.release();
    await finalized(ctx, jobId);
  });
});

describe('a launch that never got a monitor', { concurrency: true }, () => {
  // Its caller and launcher died before either recorded a monitor: nobody will
  // ever run it. Two minutes is well past the startup grace period.
  const abandoned = (ctx, spec) =>
    forgeJob(ctx, { createdAt: new Date(Date.now() - 120_000).toISOString() }, { prompt: 'abandoned work', claim: true, ...spec });

  test('status settles it as failed and says why', async () => {
    const ctx = setup();
    const record = await abandoned(ctx);
    const status = ctx.run(['status', '--json']);
    assert.equal(status.status, 0, status.stderr);
    const listed = JSON.parse(status.stdout).find((entry) => entry.id === record.id);
    assert.equal(listed.status, 'failed');
    assert.match(listed.reason, /never started/);
    assert.equal(rawRecord(ctx.stateDir, record.id).status, 'failed');
  });

  test('result settles it and prints the failure', async () => {
    const ctx = setup();
    const record = await abandoned(ctx);
    const result = ctx.run(['result', record.id]);
    assert.match(result.stdout, /— failed/);
    assert.match(result.stdout, /never started/);
  });

  test('wait --json settles it and still prints JSON', async () => {
    const ctx = setup();
    const record = await abandoned(ctx);
    const waited = await ctx.runAsync(['wait', record.id, '--json']);
    assert.equal(waited.status, 1, waited.stdout + waited.stderr);
    const payload = JSON.parse(waited.stdout);
    assert.equal(payload.record.id, record.id);
    assert.equal(payload.record.status, 'failed');
    assert.match(payload.record.reason, /never started/);
  });

  test('its dedup claim does not block the same request from running again', async () => {
    const ctx = setup({ FAKE_AGY_RESPONSE: 'ran after the abandoned launch' });
    const record = await abandoned(ctx);
    const launched = ctx.run(['task', '--background', 'abandoned work']);
    assert.equal(launched.status, 0, launched.stderr);
    const jobId = /Started task job `(job_[^`]+)`/.exec(launched.stdout)?.[1];
    assert.ok(jobId, `a new job was started: ${launched.stdout}`);
    assert.notEqual(jobId, record.id);
    assert.equal((await finalized(ctx, jobId)).status, 'succeeded');
  });

  test('a launch still within the grace period is left alone', async () => {
    const ctx = setup();
    const record = forgeJob(ctx, {}, { prompt: 'launching right now' });
    assert.equal(JSON.parse(ctx.run(['status', '--json']).stdout).find((entry) => entry.id === record.id).status, 'starting');
    const waited = await ctx.runAsync(['wait', record.id, '--timeout', '500ms']);
    assert.equal(waited.status, 3, waited.stdout + waited.stderr);
    assert.equal(rawRecord(ctx.stateDir, record.id).status, 'starting');
  });
});
