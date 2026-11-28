/**
 * Job lifecycle.
 *
 * Every job, foreground or background, gets its own short-lived monitor
 * process. The monitor — not a daemon, not the Claude session — spawns agy,
 * owns the timeout deadline, captures the exit code and terminating signal,
 * classifies the outcome, and finalizes the record atomically.
 *
 * A foreground run only waits on the record. It used to be the monitor itself,
 * so a caller with a short command timeout that sent it SIGTERM cancelled the
 * job, and a SIGKILL left agy running with nobody to finalize it.
 *
 * Without a monitor there is nobody to reap the child: once the launching
 * process exits, the exit code is lost forever and the runtime can only guess
 * from an absent PID, which PID reuse makes unreliable. That guessing game is
 * how a finished job ends up reported as permanently "running".
 *
 * Several processes write a job's record: the launching process, the monitor,
 * and `wait`, `status`, `result` and `cancel` when they settle a job nobody is
 * running any more. Every write goes through `updateJob`, which holds a per-job
 * lock across its read and its write, and a terminal record is never changed
 * again: the first outcome recorded is the one that stands.
 *
 * A job is only settled on proof that nobody runs it: its monitor's pid is gone,
 * or now belongs to another process. When processes cannot be inspected (a
 * sandbox that forbids `ps`), a job is left running and waits simply time out.
 */

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildAgyArgs, resolveAgyBinary } from './agy.mjs';
import { STATUS, TERMINAL_STATUSES, classifyOutcome, detectModelRefusal } from './outcome.mjs';
import {
  claimFingerprint,
  ensureDir,
  fingerprintOf,
  jobPaths,
  listJobIds,
  listRepoKeys,
  newJobId,
  readIndexEntry,
  readJson,
  releaseFingerprint,
  removeIndexEntry,
  repoKeyFor,
  writeFileSecure,
  writeIndexEntry,
  writeJsonAtomic,
} from './paths.mjs';
import { PROCESS, ownStartTime, processState, signalPid, startTimeOf, terminateGroup } from './process.mjs';

const COMPANION = path.resolve(fileURLToPath(new URL('../agy-companion.mjs', import.meta.url)));
const MONITOR_MARKER = 'agy-companion.mjs';

export const DEFAULT_TIMEOUT_MS = 30 * 60_000;
/**
 * How long `wait` blocks by default. Claude Code moves a Bash call to the
 * background after about 180 s, so a single `wait` call stays well under that.
 */
export const DEFAULT_WAIT_MS = 150_000;
export const DEFAULT_STALL_MS = Number(process.env.AGY_STALL_MS ?? 600_000);
export const DEFAULT_DEDUP_WINDOW_MS = Number(process.env.AGY_DEDUP_WINDOW_MS ?? 300_000);
/** Between SIGTERM and SIGKILL when a job is stopped. */
export const KILL_GRACE_MS = positive(process.env.AGY_KILL_GRACE_MS, 5000);
/**
 * How long a job may sit in "starting" without a monitor before its launch
 * counts as abandoned. A monitor records itself within a second of being
 * launched, so a job still without one after this long never got one.
 */
export const STARTING_GRACE_MS = 30_000;

function positive(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

/**
 * Test seams, unset in normal use. `beforeWrite` runs inside a record update,
 * after the read and before the write; `lockBusy` runs when a record update
 * finds the record locked by another process.
 */
export const testHooks = { beforeWrite: null, lockBusy: null };

export function isTerminal(status) {
  return TERMINAL_STATUSES.has(status);
}

/**
 * Create the on-disk record for a job. Uses a non-recursive mkdir so that a
 * colliding job id fails loudly instead of silently sharing a directory.
 */
export function createJob(spec) {
  const {
    repoRoot,
    cwd,
    kind = 'task',
    label = null,
    prompt,
    tools,
    stream,
    model = null,
    modelSource = null,
    fallbackModel = null,
    modelNote = null,
    effort = null,
    resume = null,
    schemaPath = null,
    addDirs = [],
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = spec;

  const repoKey = repoKeyFor(repoRoot ?? cwd);
  const id = newJobId();
  const paths = jobPaths(repoKey, id);

  ensureDir(path.dirname(paths.dir));
  fs.mkdirSync(paths.dir, { mode: 0o700 });

  // The prompt lives in its own 0600 file and is deliberately not duplicated
  // into the record — records are read and rendered far more often.
  writeFileSecure(paths.prompt, prompt);

  const record = {
    id,
    kind,
    label,
    repoRoot: repoRoot ?? null,
    repoKey,
    cwd,
    status: 'starting',
    createdAt: new Date().toISOString(),
    startedAt: null,
    finishedAt: null,
    monitorPid: null,
    agyPid: null,
    agyPgid: null,
    model,
    modelSource,
    modelNote,
    fallbackModel,
    modelUsed: null,
    fallbackNote: null,
    attempts: [],
    effort,
    resume,
    tools: Boolean(tools),
    stream: Boolean(stream),
    schemaRequested: Boolean(schemaPath),
    schemaPath,
    addDirs,
    timeoutMs,
    promptBytes: Buffer.byteLength(prompt, 'utf8'),
    fingerprint: fingerprintOf([kind, repoRoot ?? cwd, prompt, model, effort, resume]),
    conversationId: null,
    exitCode: null,
    signal: null,
    reason: null,
    hint: null,
    warnings: [],
    usage: null,
  };

  // Nobody else knows this id yet, so the first write needs no lock.
  writeJsonAtomic(paths.record, record);
  writeIndexEntry(id, repoKey);
  return record;
}

/** Remove a job that never ran (a suppressed duplicate), its index entry included. */
export function discardJob(record) {
  fs.rmSync(jobPaths(record.repoKey, record.id).dir, { recursive: true, force: true });
  removeIndexEntry(record.id);
}

export function loadJob(jobId) {
  const repoKey = readIndexEntry(jobId);
  if (!repoKey) return null;
  return readJson(jobPaths(repoKey, jobId).record);
}

// ---------------------------------------------------------------------------
// Record updates

/** A normal critical section takes a few milliseconds; only look at the holder after this. */
const LOCK_CHECK_AFTER_MS = 200;
const LOCK_CHECK_EVERY_MS = 250;
/** A holder that cannot be inspected is presumed dead once its lock is this old. */
const LOCK_STALE_MS = 10_000;
/** A live holder this slow is stuck: fail rather than wait forever. */
const LOCK_GIVE_UP_MS = 15_000;

let holdingLock = false;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** The lock file's identity and holder, read through one descriptor so they match. */
function readLock(lockPath) {
  let fd;
  try {
    fd = fs.openSync(lockPath, 'r');
    const stats = fs.fstatSync(fd);
    let info = null;
    try {
      info = JSON.parse(fs.readFileSync(fd, 'utf8'));
    } catch {
      /* unreadable: judged by age alone */
    }
    return { ino: stats.ino, ageMs: Date.now() - stats.mtimeMs, info };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Is the process that holds this lock positively gone, or (if it cannot be inspected) long gone? */
function holderGone({ info, ageMs }) {
  if (!info || !Number.isInteger(info.pid)) return ageMs > LOCK_STALE_MS;
  // This process holds no lock while waiting for one, so a lock naming its pid
  // was left by an earlier process that had the same pid.
  if (info.pid === process.pid) return true;
  const state = processState(info.pid, info.startedAt ?? null);
  if (state === PROCESS.GONE || state === PROCESS.REPLACED) return true;
  if (state === PROCESS.UNKNOWN) return ageMs > LOCK_STALE_MS;
  return false;
}

/**
 * Remove a stale lock without removing a fresh one that replaced it in the
 * meantime: move it aside, check it is the file judged stale, put it back if not.
 */
function breakLock(lockPath, holder) {
  const aside = `${lockPath}.stale-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    fs.renameSync(lockPath, aside);
  } catch {
    return; // released, or broken by someone else, meanwhile
  }
  try {
    if (fs.lstatSync(aside).ino !== holder.ino) {
      try {
        fs.linkSync(aside, lockPath);
      } catch {
        /* the slot was taken again; that lock stands */
      }
    }
  } finally {
    fs.rmSync(aside, { force: true });
  }
}

/**
 * Take the lock: a hard link to a fully written file naming this process, so
 * the lock appears atomically and is never seen half written.
 */
function acquireLock(lockPath) {
  const token = randomBytes(8).toString('hex');
  const tmp = `${lockPath}.${process.pid}.${token}.tmp`;
  const holder = { pid: process.pid, startedAt: ownStartTime(), token, at: new Date().toISOString() };
  fs.writeFileSync(tmp, JSON.stringify(holder), { mode: 0o600 });
  try {
    const began = Date.now();
    let nextCheck = began + LOCK_CHECK_AFTER_MS;
    let pause = 1;
    let reported = false;
    for (;;) {
      try {
        fs.linkSync(tmp, lockPath);
        return token;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      if (!reported) {
        reported = true;
        testHooks.lockBusy?.();
      }
      const now = Date.now();
      if (now >= nextCheck) {
        nextCheck = now + LOCK_CHECK_EVERY_MS;
        const current = readLock(lockPath);
        if (current && holderGone(current)) {
          breakLock(lockPath, current);
          continue;
        }
        if (now - began > LOCK_GIVE_UP_MS) {
          throw new Error(`the job record is locked by process ${current?.info?.pid ?? 'unknown'}, which has held it for over ${LOCK_GIVE_UP_MS / 1000}s`);
        }
      }
      sleepSync(pause);
      pause = Math.min(pause * 2, 20);
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function releaseLock(lockPath, token) {
  if (readLock(lockPath)?.info?.token === token) fs.rmSync(lockPath, { force: true });
}

function withJobLock(paths, fn) {
  // Never nested: a process holding two job locks could deadlock with another.
  if (holdingLock) throw new Error('job record updates cannot be nested');
  let token;
  try {
    token = acquireLock(paths.lock);
  } catch (error) {
    if (error.code === 'ENOENT') return null; // the job directory is gone
    throw error;
  }
  holdingLock = true;
  try {
    return fn();
  } finally {
    holdingLock = false;
    releaseLock(paths.lock, token);
  }
}

/**
 * Change a job record under its lock: read it, derive the next version, write it.
 * The one rule every writer shares: a terminal record is final, so a finished
 * job's status is never replaced and its result fields are never dropped.
 * Keep `change` quick and free of process inspection; it runs under the lock.
 *
 * @param {(current: object) => object|null} change  the next record, or null to leave it as it is
 * @returns {object|null} the record as stored afterwards, or null if there is none
 */
export function updateJob(repoKey, jobId, change) {
  const paths = jobPaths(repoKey, jobId);
  if (!fs.existsSync(paths.record)) return null;
  return withJobLock(paths, () => {
    const current = readJson(paths.record);
    if (!current) return null;
    if (isTerminal(current.status)) return current;
    const next = change(current);
    if (!next || next === current) return current;
    testHooks.beforeWrite?.({ current, next });
    writeJsonAtomic(paths.record, next);
    return next;
  });
}

/** Replace a record (under the lock, and never over a terminal one). */
export function saveJob(record) {
  return updateJob(record.repoKey, record.id, () => record);
}

export function patchJob(jobId, patch) {
  const repoKey = readIndexEntry(jobId);
  if (!repoKey) return null;
  return updateJob(repoKey, jobId, (current) => ({ ...current, ...patch }));
}

/**
 * Record a job's outcome. The first outcome recorded is the one that stands: a
 * job that is already terminal is returned as it is.
 */
export function finalizeJob(repoKey, jobId, patch) {
  const stored = updateJob(repoKey, jobId, (current) => ({ ...current, ...patch, finishedAt: new Date().toISOString() }));
  if (stored && isTerminal(stored.status)) cleanUp(stored);
  return stored;
}

/**
 * Part of finalization rather than a later polling pass, so an abandoned claim
 * cannot block future jobs indefinitely.
 */
function cleanUp(record) {
  releaseFingerprint(record.repoKey, record.fingerprint, record.id);
  try {
    fs.rmSync(jobPaths(record.repoKey, record.id).cancel, { force: true });
  } catch {
    /* best effort */
  }
}

// ---------------------------------------------------------------------------
// Who is running a job

/** What `jobState` can say about a job. */
export const JOB_STATE = {
  /** It has finished. */
  TERMINAL: 'terminal',
  /** No monitor recorded yet, and the launch is still within its grace period. */
  LAUNCHING: 'launching',
  /** No monitor ever recorded, and the grace period is over: its launch was interrupted. */
  ABANDONED: 'abandoned',
  /** Its monitor is the recorded process. */
  ALIVE: 'alive',
  /** Its monitor's pid exists but cannot be inspected. Treated as running; never settled on. */
  UNKNOWN: 'unknown',
  /** Its monitor is positively gone: no such pid, or the pid now belongs to another process. */
  DEAD: 'dead',
};

const IN_FLIGHT = new Set([JOB_STATE.LAUNCHING, JOB_STATE.ALIVE, JOB_STATE.UNKNOWN]);

const hasMonitor = (record) => Number.isInteger(record.monitorPid) && record.monitorPid > 1;

/**
 * Who is running this job, as far as can be proven.
 *
 * A bare pid check is not enough: pids are reused. A monitor that died without
 * finalizing (reboot, SIGKILL) left a job reading "running (quiet 603h)" for
 * weeks because its pid now belonged to an unrelated login shell. Records carry
 * the monitor's start time; records written before that field existed fall
 * back to finding the companion script in the pid's command line.
 */
export function jobState(record, now = Date.now()) {
  if (isTerminal(record.status)) return JOB_STATE.TERMINAL;
  if (!hasMonitor(record)) {
    // A running record always names its monitor; without one nothing will finalize it.
    if (record.status !== 'starting') return JOB_STATE.DEAD;
    const age = now - Date.parse(record.createdAt);
    return Number.isFinite(age) && age > STARTING_GRACE_MS ? JOB_STATE.ABANDONED : JOB_STATE.LAUNCHING;
  }
  const startedAt = record.monitorStartedAt ?? null;
  const state = processState(record.monitorPid, startedAt, { marker: startedAt ? null : MONITOR_MARKER });
  if (state === PROCESS.ALIVE) return JOB_STATE.ALIVE;
  if (state === PROCESS.UNKNOWN) return JOB_STATE.UNKNOWN;
  return JOB_STATE.DEAD;
}

/**
 * Look for a job with the same fingerprint that may still be doing the work.
 *
 * The codex plugin's forwarder subagent retries on failure and each retry
 * launches a fresh task; one dispatch produced three concurrent jobs burning
 * tokens in parallel. An atomic claim makes that structurally impossible.
 */
export function findDuplicate(repoKey, fingerprint, { windowMs = DEFAULT_DEDUP_WINDOW_MS, exclude = null } = {}) {
  const now = Date.now();
  for (const jobId of listJobIds(repoKey)) {
    if (jobId === exclude) continue;
    const record = readJson(jobPaths(repoKey, jobId).record);
    if (!record || record.fingerprint !== fingerprint) continue;
    const age = now - Date.parse(record.createdAt);
    if (!Number.isFinite(age) || age > windowMs) continue;
    if (IN_FLIGHT.has(jobState(record, now))) return record;
  }
  return null;
}

/**
 * Claim this job's fingerprint. A claim left by a job that can no longer be
 * doing the work (its record is gone, or it is finished once settled) is taken
 * over, so a crashed launch cannot block the same request for good.
 */
export function claimJob(record) {
  const owner = { jobId: record.id, createdAt: record.createdAt, monitorPid: record.monitorPid };
  const claim = claimFingerprint(record.repoKey, record.fingerprint, owner);
  if (claim.claimed || !claimIsStale(claim)) return claim;
  releaseFingerprint(record.repoKey, record.fingerprint, claim.owner?.jobId ?? null);
  return claimFingerprint(record.repoKey, record.fingerprint, owner);
}

function claimIsStale(claim) {
  const ownerId = claim.owner?.jobId;
  if (!ownerId) {
    // The owner file is written right after the claim directory; a claim still
    // without one after a few seconds belongs to a claimer that died.
    try {
      return Date.now() - fs.statSync(claim.dir).mtimeMs > 10_000;
    } catch {
      return true;
    }
  }
  const owner = loadJob(ownerId);
  return !owner || isTerminal(reconcile(owner).status);
}

// ---------------------------------------------------------------------------
// Launching

/**
 * Start the monitor that will own this job for its lifetime, and record it.
 *
 * The monitor is started through a short-lived launcher process (`__launch`)
 * that exits at once, so the monitor ends up in its own session and process
 * group with no parent but init. Nothing the caller does to itself, its process
 * group or its process tree (a terminal tool that times out, Ctrl-C, a closed
 * terminal) reaches the monitor or agy. Cancelling is `cancel` or the deadline.
 */
export async function spawnMonitor(record) {
  const launched = await runLauncher(record);
  const pid = Number.parseInt(launched.stdout.trim(), 10);
  if (!Number.isInteger(pid) || pid <= 1) {
    const detail = launched.error?.message || launched.stderr.trim() || 'the launcher printed no pid';
    finalizeJob(record.repoKey, record.id, { status: STATUS.FAILED, reason: `could not start the job monitor: ${detail}`, hint: null });
    throw new Error(`could not start the job monitor: ${detail}`);
  }
  return recordMonitor(record, pid, startTimeOf(pid));
}

/**
 * What the launching process records once its monitor is up. The monitor
 * records itself too, possibly first; a job its monitor has already finished
 * stays finished.
 */
export function recordMonitor(record, pid, monitorStartedAt) {
  const stored = updateJob(record.repoKey, record.id, (current) => ({
    ...current,
    monitorPid: pid,
    monitorStartedAt: current.monitorPid === pid && current.monitorStartedAt ? current.monitorStartedAt : monitorStartedAt,
    ...(current.status === 'starting' ? { status: 'running', startedAt: current.startedAt ?? new Date().toISOString() } : {}),
  }));
  return stored ?? record;
}

/**
 * Run the `__launch` helper and collect what it prints. The helper is itself
 * detached, so a signal sent to the caller's process group while it runs
 * cannot stop it halfway.
 */
function runLauncher(record) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [COMPANION, '__launch', record.repoKey, record.id], {
      cwd: record.cwd,
      env: process.env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    let settled = false;
    const finish = (error = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, error });
    };
    child.on('error', finish);
    child.on('close', () => finish());
  });
}

/** Run by the `__launch` helper: start the detached monitor and return its pid. */
export function launchMonitor(repoKey, jobId) {
  const child = spawn(process.execPath, [COMPANION, '__monitor', repoKey, jobId], {
    // setsid: its own session and process group, away from the caller's.
    detached: true,
    stdio: 'ignore',
    env: process.env,
  });
  child.unref();
  return child.pid;
}

// ---------------------------------------------------------------------------
// The monitor

/** The agy attempt this monitor is running, with the way to stop it. */
let activeAttempt = null;
/** Set when this monitor has been told to stop (SIGTERM, SIGINT, SIGHUP). */
let monitorCancel = false;

const cancelRequested = (paths) => monitorCancel || fs.existsSync(paths.cancel);

/**
 * The monitor's entry point. It records its own identity before anything else
 * (so a waiter never sees a running job without a monitor), never runs a job
 * that was settled before it got to it, and finalizes a failure of its own on
 * the record rather than leaving the job "running".
 */
export async function runMonitor(repoKey, jobId) {
  // For the monitor's whole life, not just while agy runs: a cancel that lands
  // between attempts, or before the first, must not kill the monitor outright.
  const onSignal = () => {
    monitorCancel = true;
    void activeAttempt?.stop('cancel');
  };
  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  for (const name of signals) process.on(name, onSignal);
  try {
    const startedAt = ownStartTime();
    const record = updateJob(repoKey, jobId, (current) => ({
      ...current,
      monitorPid: process.pid,
      monitorStartedAt: startedAt ?? (current.monitorPid === process.pid ? current.monitorStartedAt ?? null : null),
    }));
    if (!record || isTerminal(record.status)) return record;
    return await executeJob(repoKey, jobId);
  } catch (error) {
    await stopAfterError(repoKey, jobId);
    try {
      return finalizeJob(repoKey, jobId, {
        status: STATUS.FAILED,
        reason: `the job monitor stopped with an error: ${error?.message ?? error}`,
        hint: 'run the job again; if this keeps happening, report it with the job id',
      });
    } catch {
      return null; // the record cannot be written either; status settles it once this monitor is gone
    }
  } finally {
    for (const name of signals) process.off(name, onSignal);
    monitorCancel = false;
    activeAttempt = null;
  }
}

/** After an error in the monitor: stop agy the same way a cancel would, if it is running. */
async function stopAfterError(repoKey, jobId) {
  try {
    if (activeAttempt) {
      await activeAttempt.stop('cancel');
      return;
    }
    const record = readJson(jobPaths(repoKey, jobId).record);
    if (record?.agyPgid) {
      await terminateGroup({ pgid: record.agyPgid, pid: record.agyPid, startedAt: record.agyStartedAt ?? null }, { graceMs: KILL_GRACE_MS });
    }
  } catch {
    /* finalizing the record matters more */
  }
}

/** Run agy to completion and finalize the record. Executed by the monitor process. */
export async function executeJob(repoKey, jobId) {
  const paths = jobPaths(repoKey, jobId);
  let record = readJson(paths.record);
  if (!record) throw new Error(`no record for job ${jobId}`);
  if (isTerminal(record.status)) return record;

  const binary = resolveAgyBinary();
  if (!binary) {
    return finalizeJob(repoKey, jobId, {
      status: STATUS.FAILED,
      reason: 'agy binary not found on PATH',
      hint: 'install the Antigravity CLI, or set AGY_BIN',
    });
  }

  const prompt = fs.readFileSync(paths.prompt, 'utf8');
  // One deadline for the whole job, shared by a fallback attempt.
  const deadlineAt = Date.now() + record.timeoutMs;
  const attempts = [];
  let fallbackNote = null;
  let model = record.model;
  let attempt;
  let outcome;

  for (let index = 0; index < 2; index += 1) {
    attempt = cancelRequested(paths)
      ? // Told to stop before this attempt started: there is nothing to tear down.
        { record, code: null, signal: null, timedOut: false, cancelled: true, stdout: '', stderr: '' }
      : await runAttempt(record, paths, binary, prompt, model, deadlineAt);
    record = attempt.record;
    outcome = classifyOutcome({
      cancelled: attempt.cancelled,
      timedOut: attempt.timedOut,
      exitCode: attempt.code,
      signal: attempt.signal,
      stdout: attempt.stdout,
      stderr: attempt.stderr,
      schemaRequested: record.schemaRequested,
    });
    attempts.push({ model: model ?? 'agy-default', status: outcome.status, reason: outcome.reason });

    // Fall back once, and only from a model the plugin chose itself (Carbon 4)
    // that agy refused: never from a model the user asked for, and not when
    // agy's own default is that same model.
    const refusal = outcome.status === STATUS.FAILED ? detectModelRefusal(attempt.stderr) : null;
    const canFallBack =
      index === 0 &&
      refusal &&
      record.modelSource === 'carbon' &&
      model &&
      record.fallbackModel !== model &&
      !attempt.cancelled &&
      !attempt.timedOut &&
      Date.now() < deadlineAt;
    if (!canFallBack) break;
    fallbackNote = `${model} was refused (${refusal.message}); retried on agy's default model.`;
    model = null;
  }

  return finalizeJob(repoKey, jobId, {
    status: outcome.status,
    reason: outcome.reason,
    hint: outcome.hint,
    warnings: outcome.warnings,
    exitCode: attempt.code,
    signal: attempt.signal ?? null,
    conversationId: outcome.result?.conversation_id ?? null,
    usage: outcome.result?.usage ?? null,
    durationSeconds: outcome.result?.duration_seconds ?? null,
    attempts,
    modelUsed: model ?? 'agy-default',
    fallbackNote,
  });
}

/**
 * Run agy once with the given model. Output is appended to the job's logs; the
 * returned stdout/stderr hold only this attempt's part, so a fallback attempt is
 * classified on its own output.
 */
async function runAttempt(record, paths, binary, prompt, model, deadlineAt) {
  const args = buildAgyArgs({
    prompt,
    tools: record.tools,
    stream: record.stream,
    model,
    effort: record.effort,
    resume: record.resume,
    schemaPath: record.schemaPath,
    addDirs: record.addDirs,
    timeoutMs: Math.max(1000, deadlineAt - Date.now()),
  });

  const stdoutStart = sizeOf(paths.stdout);
  const stderrStart = sizeOf(paths.stderr);
  const stdoutFd = fs.openSync(paths.stdout, 'a', 0o600);
  const stderrFd = fs.openSync(paths.stderr, 'a', 0o600);

  const child = spawn(binary, args, {
    cwd: record.cwd,
    // Own process group so the whole tree can be signalled together. The
    // monitor deliberately stays OUTSIDE this group so it survives to record
    // the outcome after killing the child.
    detached: true,
    stdio: ['ignore', stdoutFd, stderrFd],
    env: process.env,
  });
  const exited = new Promise((resolve) => {
    child.once('error', (error) => resolve({ code: null, signal: null, error }));
    child.once('exit', (exitCode, exitSignal) => resolve({ code: exitCode, signal: exitSignal }));
  });
  const agyStartedAt = child.pid ? startTimeOf(child.pid) : null;

  let timedOut = false;
  let cancelled = false;
  let teardown = null;
  // Every way of stopping agy (deadline, cancel request, a signal to the
  // monitor, an error in it) goes through the same teardown of its group.
  const stop = (why) => {
    if (why === 'timeout') timedOut = true;
    else cancelled = true;
    teardown ??= child.pid
      ? terminateGroup({ pgid: child.pid, pid: child.pid, startedAt: agyStartedAt, child }, { graceMs: KILL_GRACE_MS })
      : Promise.resolve(null);
    return teardown;
  };
  activeAttempt = { stop };

  const stored = updateJob(record.repoKey, record.id, (current) => ({
    ...current,
    status: 'running',
    startedAt: current.startedAt ?? new Date().toISOString(),
    agyPid: child.pid ?? null,
    agyPgid: child.pid ?? null,
    agyStartedAt,
    argv: args.map((arg) => (arg === prompt ? `<prompt:${record.promptBytes}b>` : arg)),
  }));
  // Settled or cancelled while agy was being started: stop it straight away.
  if (!stored || isTerminal(stored.status) || cancelRequested(paths)) void stop('cancel');

  const deadline = setTimeout(() => void stop('timeout'), Math.max(0, deadlineAt - Date.now()));
  deadline.unref?.();

  // The cancel path writes a request file; poll for it so a cancel issued while
  // the monitor is mid-run is honored even if the signal is missed.
  const cancelPoll = setInterval(() => {
    if (cancelRequested(paths)) void stop('cancel');
  }, 1000);
  cancelPoll.unref?.();

  const { code, signal } = await exited;
  clearTimeout(deadline);
  clearInterval(cancelPoll);
  // Whatever is left in agy's process group is dealt with before the outcome is
  // recorded and before this monitor can exit.
  if (teardown) await teardown;
  activeAttempt = null;
  try {
    fs.closeSync(stdoutFd);
    fs.closeSync(stderrFd);
  } catch {
    /* already closed */
  }

  if (cancelRequested(paths)) cancelled = true;

  return {
    record: stored ?? record,
    code,
    signal,
    timedOut,
    cancelled,
    stdout: readFrom(paths.stdout, stdoutStart),
    stderr: readFrom(paths.stderr, stderrStart),
  };
}

function sizeOf(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

function readFrom(filePath, offset) {
  const text = readFileSafe(filePath);
  return Buffer.from(text, 'utf8').subarray(offset).toString('utf8');
}

// ---------------------------------------------------------------------------
// Cancelling and settling

/**
 * Request cancellation. Writes the request first so it is durable, then nudges
 * the monitor if it can be shown to be the job's. With the monitor gone, stops
 * agy's process group itself (the same teardown the monitor uses, so only while
 * agy is identifiably the process that was started) and finalizes the record.
 */
export async function requestCancel(jobId, { graceMs = KILL_GRACE_MS } = {}) {
  const record = loadJob(jobId);
  if (!record) return { ok: false, reason: `no job found with id ${jobId}` };
  if (isTerminal(record.status)) {
    return { ok: false, reason: `job is already ${record.status}` };
  }

  const paths = jobPaths(record.repoKey, record.id);
  writeFileSecure(paths.cancel, `${new Date().toISOString()}\n`);

  switch (jobState(record)) {
    case JOB_STATE.ALIVE:
      signalPid(record.monitorPid, 'SIGTERM');
      return { ok: true, reason: 'cancellation signalled to the job monitor' };

    case JOB_STATE.UNKNOWN:
      return {
        ok: true,
        reason:
          'cancellation requested. The job monitor could not be inspected (process listing is unavailable here), so it was not signalled; it checks for the request every second',
      };

    case JOB_STATE.LAUNCHING:
      return { ok: true, reason: 'cancellation requested; the job is still being launched, and its monitor stops before running agy' };

    case JOB_STATE.ABANDONED: {
      const settled = reconcile(record);
      return { ok: true, reason: `the job never started; record finalized as ${settled.status}` };
    }

    case JOB_STATE.DEAD:
    default: {
      const teardown = await terminateGroup(
        { pgid: record.agyPgid, pid: record.agyPid, startedAt: record.agyStartedAt ?? null },
        { graceMs },
      );
      const signalled = teardown.sent.length > 0;
      const stored = finalizeJob(record.repoKey, record.id, {
        status: STATUS.CANCELLED,
        reason: signalled
          ? 'cancelled after its monitor had exited'
          : 'cancelled after its monitor had exited; agy was already gone or could not be identified, so nothing was signalled',
      });
      if (stored?.status !== STATUS.CANCELLED) return { ok: false, reason: `job is already ${stored?.status}` };
      return {
        ok: true,
        reason: signalled
          ? `job had no live monitor; its agy process group was stopped (${teardown.sent.join(', then ')}) and the record finalized as cancelled`
          : 'job had no live monitor; record finalized as cancelled (no agy process left that could be identified)',
      };
    }
  }
}

/**
 * Settle a job that nobody is running any more, so it cannot read "running"
 * forever:
 * - its monitor died without finalizing (machine reboot, SIGKILL): classified
 *   from whatever the logs captured;
 * - its launch was interrupted before any monitor took it over: failed (or
 *   cancelled, if a cancel had been requested).
 * Anything else is returned unchanged. A job whose monitor cannot be inspected
 * is never settled on a guess.
 */
export function reconcile(record) {
  const state = jobState(record);
  if (state === JOB_STATE.DEAD) return settle(record, settledFromLogs(record));
  if (state === JOB_STATE.ABANDONED) return settle(record, settledAbandoned(record));
  return record;
}

/** Finalize `record` with `fields`, provided it is still the job that was judged unrun. */
function settle(record, fields) {
  const stored = updateJob(record.repoKey, record.id, (current) => {
    // A monitor that has recorded itself since (or a different one) is not the one judged gone.
    if (current.monitorPid !== record.monitorPid || (current.monitorStartedAt ?? null) !== (record.monitorStartedAt ?? null)) {
      return null;
    }
    return { ...current, ...fields(current), finishedAt: new Date().toISOString() };
  });
  if (stored && isTerminal(stored.status)) cleanUp(stored);
  return stored ?? record;
}

function settledFromLogs(record) {
  const paths = jobPaths(record.repoKey, record.id);
  // Read outside the lock: nobody is writing these logs' record any more.
  const outcome = classifyOutcome({
    cancelled: fs.existsSync(paths.cancel),
    stdout: readFileSafe(paths.stdout),
    stderr: readFileSafe(paths.stderr),
    schemaRequested: record.schemaRequested,
  });
  return (current) => ({
    status: outcome.status,
    reason:
      outcome.status === STATUS.SUCCEEDED ? outcome.reason : `${outcome.reason} (monitor exited without finalizing)`,
    hint: outcome.hint,
    warnings: outcome.warnings,
    conversationId: outcome.result?.conversation_id ?? current.conversationId,
    usage: outcome.result?.usage ?? current.usage,
    settledBy: 'logs',
  });
}

function settledAbandoned(record) {
  const cancelled = fs.existsSync(jobPaths(record.repoKey, record.id).cancel);
  return () =>
    cancelled
      ? { status: STATUS.CANCELLED, reason: 'cancelled before it started', hint: null, settledBy: 'abandoned' }
      : {
          status: STATUS.FAILED,
          reason: 'the job never started: its launch was interrupted before a monitor took it over',
          hint: 'run the request again',
          settledBy: 'abandoned',
        };
}

// ---------------------------------------------------------------------------
// Waiting

/**
 * Block until a job is terminal, `timeoutMs` passes, or `signal` aborts.
 * Waiting never stops or cancels a job. The one write it can make is to settle
 * a job that nobody is running any more (see `reconcile`), reported as
 * `settled`; a monitor that cannot be inspected is waited on like a live one.
 *
 * @returns {Promise<{state: 'terminal'|'settled'|'timeout'|'interrupted'|'missing', record: object|null, waitedMs: number}>}
 */
export async function waitForJob(jobId, { timeoutMs = null, signal = null } = {}) {
  const startedAt = Date.now();
  let pollMs = 100;
  let goneOnce = false;
  for (;;) {
    const record = loadJob(jobId);
    const waitedMs = Date.now() - startedAt;
    if (!record) return { state: 'missing', record: null, waitedMs };
    // A job that finished as the signal arrived is reported, not "still running".
    if (isTerminal(record.status)) return { state: 'terminal', record, waitedMs };
    if (signal?.aborted) return { state: 'interrupted', record, waitedMs };
    if (timeoutMs != null && waitedMs >= timeoutMs) return { state: 'timeout', record, waitedMs };
    const state = jobState(record);
    if (state === JOB_STATE.DEAD || state === JOB_STATE.ABANDONED) {
      // Seen twice in a row before settling, as a second line of defence.
      if (goneOnce) {
        const settled = reconcile(record);
        if (isTerminal(settled.status)) {
          return { state: settled.settledBy ? 'settled' : 'terminal', record: settled, waitedMs: Date.now() - startedAt };
        }
      }
      goneOnce = !goneOnce;
    } else {
      goneOnce = false;
    }
    const remaining = timeoutMs == null ? pollMs : Math.max(0, Math.min(pollMs, timeoutMs - waitedMs));
    await pause(goneOnce ? Math.min(remaining, 200) : remaining, signal);
    pollMs = Math.min(1000, Math.round(pollMs * 1.5));
  }
}

/** Sleep that keeps the process alive (unlike `delay`) and ends early on abort. */
function pause(ms, signal) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** Milliseconds since the job last wrote output, or null if it never has. */
export function quietMs(record, now = Date.now()) {
  const paths = jobPaths(record.repoKey, record.id);
  let newest = 0;
  for (const file of [paths.stdout, paths.stderr]) {
    try {
      newest = Math.max(newest, fs.statSync(file).mtimeMs);
    } catch {
      /* not written yet */
    }
  }
  if (newest === 0) return null;
  return Math.max(0, now - newest);
}

/**
 * A job is only *reported* as quiet — never auto-finalized. Long silent
 * stretches are normal: a document review can legitimately think for minutes
 * without writing a byte, so a short threshold produces false stalls.
 */
export function isQuiet(record, stallMs = DEFAULT_STALL_MS, now = Date.now()) {
  if (isTerminal(record.status)) return false;
  const quiet = quietMs(record, now);
  return quiet !== null && quiet >= stallMs;
}

export function listJobs({ repoKey, all = false } = {}) {
  const keys = all ? listRepoKeys() : [repoKey].filter(Boolean);
  const records = [];
  for (const key of keys) {
    for (const jobId of listJobIds(key)) {
      const record = readJson(jobPaths(key, jobId).record);
      if (record) records.push(reconcile(record));
    }
  }
  return records.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

export function jobResult(record) {
  const paths = jobPaths(record.repoKey, record.id);
  const stdout = readFileSafe(paths.stdout);
  const { result } = classifyOutcome({ stdout, stderr: readFileSafe(paths.stderr) });
  return {
    record,
    result,
    response: result?.response ?? null,
    structured: result?.structured_output ?? null,
    stderr: readFileSafe(paths.stderr),
  };
}

export function pruneJobs({ repoKey, olderThanMs, all = false }) {
  const cutoff = Date.now() - olderThanMs;
  let removed = 0;
  for (const record of listJobs({ repoKey, all })) {
    if (!isTerminal(record.status)) continue;
    const finished = Date.parse(record.finishedAt ?? record.createdAt);
    if (Number.isFinite(finished) && finished < cutoff) {
      fs.rmSync(jobPaths(record.repoKey, record.id).dir, { recursive: true, force: true });
      removeIndexEntry(record.id);
      removed++;
    }
  }
  return removed;
}

function readFileSafe(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}
