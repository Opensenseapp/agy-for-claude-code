// A caller that is killed must not take its job down, and `wait` must block
// safely: end to end, against the fake agy, with a private state directory.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';
import { fileURLToPath } from 'node:url';

const COMPANION = fileURLToPath(new URL('../plugins/agy/scripts/agy-companion.mjs', import.meta.url));
const FAKE_AGY = fileURLToPath(new URL('./fixtures/fake-agy.mjs', import.meta.url));
const TERMINAL = new Set(['succeeded', 'failed', 'denied', 'partial_denied', 'schema_violation', 'empty', 'cancelled', 'timeout']);

function makeRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-wait-'));
  const git = (...args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  fs.writeFileSync(path.join(repo, 'a.js'), 'export const a = 1;\n');
  git('add', 'a.js');
  git('commit', '-q', '-m', 'init');
  return repo;
}

function setup(extraEnv = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-state-'));
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    AGY_BIN: FAKE_AGY,
    AGY_PLUGIN_STATE_DIR: stateDir,
    ...extraEnv,
  };
  const run = (args, { cwd = repo, input } = {}) => spawnSync(process.execPath, [COMPANION, ...args], { cwd, env, input, encoding: 'utf8' });
  const start = (args, { cwd = repo } = {}) => {
    const child = spawn(process.execPath, [COMPANION, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const done = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr })));
    return { child, done };
  };
  const repo = makeRepo();
  return { stateDir, env, repo, run, start };
}

/** Job ids in a state directory (read from the index, never through the CLI). */
function jobIds(stateDir) {
  try {
    return fs.readdirSync(path.join(stateDir, 'index'));
  } catch {
    return [];
  }
}

/** The record as stored on disk, without the reconcile step the CLI applies. */
function rawRecord(stateDir, jobId) {
  try {
    const repoKey = fs.readFileSync(path.join(stateDir, 'index', jobId), 'utf8').trim();
    return JSON.parse(fs.readFileSync(path.join(stateDir, 'repos', repoKey, 'jobs', jobId, 'record.json'), 'utf8'));
  } catch {
    return null;
  }
}

async function waitFor(check, { timeoutMs = 15_000, what = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Start a slow foreground task and return once agy itself is running. */
async function startForeground(ctx, response) {
  const run = ctx.start(['task', '--label', 'caller-test', `answer with ${response}`]);
  const jobId = await waitFor(() => jobIds(ctx.stateDir)[0], { what: 'the job record' });
  await waitFor(() => rawRecord(ctx.stateDir, jobId)?.agyPid, { what: 'agy to start' });
  return { ...run, jobId };
}

const finalized = (ctx, jobId) =>
  waitFor(
    () => {
      const record = rawRecord(ctx.stateDir, jobId);
      return record && TERMINAL.has(record.status) ? record : null;
    },
    { what: `job ${jobId} to be finalized by its monitor` },
  );

describe('foreground runs survive their caller', { concurrency: true }, () => {
  test('SIGTERM to a foreground run leaves the job running; it finishes and result returns its output', async () => {
    const ctx = setup({ FAKE_AGY_DELAY_MS: '1500', FAKE_AGY_RESPONSE: 'survived SIGTERM' });
    const { child, done, jobId } = await startForeground(ctx, 'sigterm');
    child.kill('SIGTERM');
    const out = await done;

    assert.doesNotMatch(out.stdout, /— cancelled|cancelled by request/, 'the caller being stopped must not cancel the job');
    assert.equal(out.code, 4, out.stdout + out.stderr);
    assert.match(out.stdout, /keeps running in the background/);
    for (const sub of ['wait', 'result', 'cancel']) {
      assert.match(out.stdout, new RegExp(`agy-companion\\.mjs"? ${sub} ${jobId}`), `${sub} command`);
    }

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
        const ctx = setup({ FAKE_AGY_DELAY_MS: '1500', FAKE_AGY_RESPONSE: `survived ${signal}` });
        const { child, done, jobId } = await startForeground(ctx, signal);
        child.kill(signal);
        const out = await done;
        assert.equal(out.code, 4, `${signal}: ${out.stdout}${out.stderr}`);
        assert.match(out.stdout, new RegExp(jobId));
        const record = await finalized(ctx, jobId);
        assert.equal(record.status, 'succeeded', signal);
      }),
    );
  });

  test('a signal that lands while the job is still being launched also only ends the wait', async () => {
    const ctx = setup({ FAKE_AGY_DELAY_MS: '1000', FAKE_AGY_RESPONSE: 'survived an early SIGTERM' });
    const { child, done } = ctx.start(['task', 'signal me early']);
    const jobId = await waitFor(() => jobIds(ctx.stateDir)[0], { timeoutMs: 15_000, what: 'the job record' });
    child.kill('SIGTERM');
    const out = await done;
    assert.equal(out.code, 4, `${out.signal ?? ''} ${out.stdout}${out.stderr}`);
    const record = await finalized(ctx, jobId);
    assert.equal(record.status, 'succeeded');
    assert.match(ctx.run(['result', jobId]).stdout, /survived an early SIGTERM/);
  });

  test('SIGKILL of the waiting process leaves the job running under its own monitor', async () => {
    const ctx = setup({ FAKE_AGY_DELAY_MS: '1500', FAKE_AGY_RESPONSE: 'survived SIGKILL' });
    const { child, done, jobId } = await startForeground(ctx, 'sigkill');
    child.kill('SIGKILL');
    await done;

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
    assert.match(out.stdout, /all done/);
    // The job ran under its own detached monitor, not inside the caller.
    assert.notEqual(rawRecord(ctx.stateDir, jobId).monitorPid, child.pid);

    const failing = setup({ FAKE_AGY_REFUSE_MODELS: 'default' });
    const failed = failing.run(['task', 'this one fails']);
    assert.equal(failed.status, 1, failed.stderr);
    assert.match(failed.stdout, /failed/);
  });

  test("the monitor is not in the caller's process tree, so killing that tree cannot reach it", async () => {
    const ctx = setup({ FAKE_AGY_DELAY_MS: '1500' });
    const { child, done, jobId } = await startForeground(ctx, 'tree');
    const { monitorPid } = rawRecord(ctx.stateDir, jobId);
    const parentOf = (pid) => Number(spawnSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim());
    const groupOf = (pid) => Number(spawnSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim());
    assert.notEqual(monitorPid, child.pid);
    assert.notEqual(parentOf(monitorPid), child.pid, 'the monitor must not be a child of the waiting process');
    assert.notEqual(groupOf(monitorPid), groupOf(child.pid), 'the monitor must not share the caller process group');
    child.kill('SIGKILL');
    await done;
    assert.equal((await finalized(ctx, jobId)).status, 'succeeded');
  });

  test('cancel still stops a foreground run, and the waiting process reports it', async () => {
    const ctx = setup({ FAKE_AGY_DELAY_MS: '5000' });
    const { done, jobId } = await startForeground(ctx, 'cancel');
    const cancel = ctx.run(['cancel', jobId]);
    assert.equal(cancel.status, 0, cancel.stdout + cancel.stderr);
    const out = await done;
    assert.equal(out.code, 1, out.stdout);
    assert.match(out.stdout, /cancelled/);
    assert.equal(rawRecord(ctx.stateDir, jobId).status, 'cancelled');
  });

  test('an oversized prompt is still a usage error, before any job starts', () => {
    const ctx = setup();
    const result = ctx.run(['task', '--prompt-stdin'], { input: 'x'.repeat(450_000) });
    assert.equal(result.status, 2, result.stdout);
    assert.match(result.stderr, /byte limit/);
    assert.deepEqual(jobIds(ctx.stateDir), []);
  });
});
