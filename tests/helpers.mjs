// Shared helpers for the end-to-end tests: a private state directory and git
// repository per test, the fake agy, and ways to observe jobs and processes
// without going through the CLI's own reconciliation.
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const COMPANION = fileURLToPath(new URL('../plugins/agy/scripts/agy-companion.mjs', import.meta.url));
export const FAKE_AGY = fileURLToPath(new URL('./fixtures/fake-agy.mjs', import.meta.url));
export const RECORD_WRITER = fileURLToPath(new URL('./fixtures/record-writer.mjs', import.meta.url));
export const TERMINAL = new Set(['succeeded', 'failed', 'denied', 'partial_denied', 'schema_violation', 'empty', 'cancelled', 'timeout']);

export function makeRepo() {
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

/**
 * A private state directory and repository, and ways to run the companion in them.
 *
 * With `hold: true` the fake agy does not answer until `ctx.release()` is called,
 * so a run cannot finish before the test has done what it needs, however loaded
 * the machine is. `ctx.ready()` resolves once agy is under way, with its pid and
 * the pid of its stubborn child (FAKE_AGY_CHILD).
 */
export function setup({ hold = false, ...extraEnv } = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-state-'));
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-run-'));
  const holdFile = path.join(scratch, 'release');
  const readyFile = path.join(scratch, 'ready.json');
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    AGY_BIN: FAKE_AGY,
    AGY_PLUGIN_STATE_DIR: stateDir,
    FAKE_AGY_READY_FILE: readyFile,
    ...(hold ? { FAKE_AGY_HOLD_FILE: holdFile } : {}),
    ...extraEnv,
  };
  const repo = makeRepo();
  const run = (args, { cwd = repo, input, env: more = {} } = {}) =>
    spawnSync(process.execPath, [COMPANION, ...args], { cwd, env: { ...env, ...more }, input, encoding: 'utf8' });
  const start = (args, { cwd = repo, env: more = {}, detached = false } = {}) => {
    const child = spawn(process.execPath, [COMPANION, ...args], { cwd, env: { ...env, ...more }, stdio: ['ignore', 'pipe', 'pipe'], detached });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const done = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr })));
    return { child, done };
  };
  // Like run, without blocking the test runner (so concurrent tests overlap).
  const runAsync = async (args, options) => {
    const { code, stdout, stderr } = await start(args, options).done;
    return { status: code, stdout, stderr };
  };
  const release = () => fs.writeFileSync(holdFile, '');
  const ready = () =>
    waitFor(() => {
      try {
        return JSON.parse(fs.readFileSync(readyFile, 'utf8'));
      } catch {
        return null;
      }
    }, { what: 'agy to be under way' });
  return { stateDir, env, repo, run, runAsync, start, release, ready };
}

/** Job ids in a state directory (read from the index, never through the CLI). */
export function jobIds(stateDir) {
  try {
    return fs.readdirSync(path.join(stateDir, 'index'));
  } catch {
    return [];
  }
}

/** A job's directory in a state directory, found through its index entry. */
export function jobDir(stateDir, jobId) {
  try {
    const repoKey = fs.readFileSync(path.join(stateDir, 'index', jobId), 'utf8').trim();
    return path.join(stateDir, 'repos', repoKey, 'jobs', jobId);
  } catch {
    return null;
  }
}

const readJsonFile = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

/**
 * The job as stored on disk, without the reconcile step the CLI applies: its
 * published outcome once there is one, otherwise its record (with the monitor
 * that took it over, once one has).
 */
export function rawRecord(stateDir, jobId) {
  const dir = jobDir(stateDir, jobId);
  if (!dir) return null;
  const outcome = readJsonFile(path.join(dir, 'outcome.json'));
  if (outcome) return outcome;
  const record = readJsonFile(path.join(dir, 'record.json'));
  const monitor = readJsonFile(path.join(dir, 'monitor.json'));
  return record && monitor?.pid ? { ...record, monitorPid: monitor.pid } : record;
}

export async function waitFor(check, { timeoutMs = 30_000, what = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

export const finalized = (ctx, jobId, options = {}) =>
  waitFor(
    () => {
      const record = rawRecord(ctx.stateDir, jobId);
      return record && TERMINAL.has(record.status) ? record : null;
    },
    { what: `job ${jobId} to be finalized by its monitor`, ...options },
  );

/** Start a background task and return its job id. */
export function startBackground(ctx, text = 'background work', extra = []) {
  const launched = ctx.run(['task', '--background', ...extra, text]);
  if (launched.status !== 0) throw new Error(`launch failed: ${launched.stdout}${launched.stderr}`);
  const match = /job `(job_[^`]+)`/.exec(launched.stdout);
  if (!match) throw new Error(`no job id in: ${launched.stdout}`);
  return { jobId: match[1], launched };
}

function pidExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

/** True once no process has this pid at all: it has exited and been reaped. */
export const reaped = (pid) => !pidExists(pid);

/** True while `pid` is a live process (a zombie awaiting its reaper counts as gone). */
export function isRunning(pid) {
  if (!pidExists(pid)) return false;
  const ps = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  const stat = ps.stdout?.trim() ?? '';
  if (ps.status === 0 && stat !== '') return !stat.startsWith('Z');
  // ps found nothing or failed: the process has just exited, or ps is unavailable.
  return pidExists(pid);
}

export const goneSoon = (pid, what) => waitFor(() => !isRunning(pid), { timeoutMs: 20_000, what: `${what} (pid ${pid}) to be gone` });

/** Kill a leftover test process, ignoring one that is already gone. */
export function killQuietly(pid) {
  try {
    if (Number.isInteger(pid) && pid > 1) process.kill(pid, 'SIGKILL');
  } catch {
    /* gone */
  }
}

/** A real process that has exited, with the start time it had while it ran. */
export async function exitedProcess(startTimeOf) {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  await once(child, 'spawn');
  const startedAt = startTimeOf(child.pid);
  child.kill('SIGKILL');
  await once(child, 'exit');
  return { pid: child.pid, startedAt };
}

/**
 * A directory holding a `ps` that fails the way a sandbox that forbids process
 * inspection does. Put it first on PATH to take `ps` away from a process.
 */
export function deniedPsDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-no-ps-'));
  fs.writeFileSync(path.join(dir, 'ps'), '#!/bin/sh\necho "ps: Operation not permitted" >&2\nexit 1\n', { mode: 0o755 });
  return dir;
}

/**
 * A process the test stops at named checkpoints (plugins/agy/scripts/lib/checkpoints.mjs).
 * It stops once at each point in `gates` it reaches, until `go()`; a point in
 * `marks` only leaves a mark. `settle()` resolves once it is stopped at a
 * checkpoint or has exited, so a test can drive an exact interleaving and also
 * run unchanged against code that has no such point (the process then just
 * runs on).
 */
export function gated({ name, args, env = process.env, cwd, gates = [], marks = [], dir }) {
  const child = spawn(process.execPath, args, {
    cwd,
    env: { ...env, AGY_TEST_GATE_DIR: dir, AGY_TEST_GATE_NAME: name, AGY_TEST_GATES: gates.join(','), AGY_TEST_MARKS: marks.join(',') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let exited = false;
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const done = new Promise((resolve) =>
    child.on('close', (code) => {
      exited = true;
      let output = null;
      try {
        output = JSON.parse(stdout);
      } catch {
        /* not JSON output */
      }
      resolve({ code, stdout, stderr, output });
    }),
  );
  const file = (point, suffix) => path.join(dir, `${name}.${point}.${suffix}`);
  const pausedAt = () => gates.find((point) => fs.existsSync(file(point, 'paused')) && !fs.existsSync(file(point, 'go'))) ?? null;
  return {
    child,
    done,
    pid: child.pid,
    exited: () => exited,
    pausedAt,
    marked: (point) => fs.existsSync(file(point, 'mark')),
    settle: (what = 'to stop at a checkpoint or exit') => waitFor(() => exited || pausedAt(), { what: `${name} ${what}` }),
    go() {
      const point = pausedAt();
      if (point) fs.writeFileSync(file(point, 'go'), '');
      return point;
    },
  };
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
