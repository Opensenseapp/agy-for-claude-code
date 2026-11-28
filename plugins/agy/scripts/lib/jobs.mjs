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
 */

import { spawn } from 'node:child_process';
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
import { delay, identityMatches, isAlive, signalGroup, signalPid, startTimeOf } from './process.mjs';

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

  writeJsonAtomic(paths.record, record);
  writeIndexEntry(id, repoKey);
  return record;
}

export function loadJob(jobId) {
  const repoKey = readIndexEntry(jobId);
  if (!repoKey) return null;
  return readJson(jobPaths(repoKey, jobId).record);
}

export function saveJob(record) {
  writeJsonAtomic(jobPaths(record.repoKey, record.id).record, record);
  return record;
}

export function patchJob(jobId, patch) {
  const current = loadJob(jobId);
  if (!current) return null;
  return saveJob({ ...current, ...patch });
}

/**
 * Look for an already-running job with the same fingerprint.
 *
 * The codex plugin's forwarder subagent retries on failure and each retry
 * launches a fresh task; one dispatch produced three concurrent jobs burning
 * tokens in parallel. An atomic claim makes that structurally impossible.
 */
export function findDuplicate(repoKey, fingerprint, windowMs = DEFAULT_DEDUP_WINDOW_MS) {
  const now = Date.now();
  for (const jobId of listJobIds(repoKey)) {
    const record = readJson(jobPaths(repoKey, jobId).record);
    if (!record || record.fingerprint !== fingerprint) continue;
    if (isTerminal(record.status)) continue;
    const age = now - Date.parse(record.createdAt);
    if (Number.isFinite(age) && age <= windowMs && monitorAlive(record)) {
      return record;
    }
  }
  return null;
}

export function claimJob(record) {
  return claimFingerprint(record.repoKey, record.fingerprint, {
    jobId: record.id,
    createdAt: record.createdAt,
    monitorPid: record.monitorPid,
  });
}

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
    const current = loadJob(record.id) ?? record;
    if (!isTerminal(current.status)) {
      finalize(current, { status: STATUS.FAILED, reason: `could not start the job monitor: ${detail}`, hint: null });
    }
    throw new Error(`could not start the job monitor: ${detail}`);
  }

  const monitorStartedAt = startTimeOf(pid);
  // A very short job may already have been finalized by its monitor; never
  // move it back to "running".
  const current = loadJob(record.id) ?? record;
  const started = current.status === 'starting' ? { status: 'running', startedAt: new Date().toISOString() } : {};
  return saveJob({ ...current, monitorPid: pid, monitorStartedAt, ...started });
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

/**
 * The monitor's entry point. It records its own identity before anything else
 * (so a waiter never sees a running job without a monitor), and a failure of
 * its own is finalized on the record rather than leaving the job "running".
 */
export async function runMonitor(repoKey, jobId) {
  patchJob(jobId, { monitorPid: process.pid, monitorStartedAt: startTimeOf(process.pid) });
  try {
    return await executeJob(repoKey, jobId);
  } catch (error) {
    const record = readJson(jobPaths(repoKey, jobId).record);
    if (!record || isTerminal(record.status)) return record;
    if (record.agyPgid && record.agyStartedAt && startTimeOf(record.agyPgid) === record.agyStartedAt) {
      signalGroup(record.agyPgid, 'SIGTERM');
    }
    return finalize(record, {
      status: STATUS.FAILED,
      reason: `the job monitor stopped with an error: ${error?.message ?? error}`,
      hint: 'run the job again; if this keeps happening, report it with the job id',
    });
  }
}

/** Run agy to completion and finalize the record. Executed by the monitor process. */
export async function executeJob(repoKey, jobId) {
  const paths = jobPaths(repoKey, jobId);
  let record = readJson(paths.record);
  if (!record) throw new Error(`no record for job ${jobId}`);

  const binary = resolveAgyBinary();
  if (!binary) {
    return finalize(record, {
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
    attempt = await runAttempt(record, paths, binary, prompt, model, deadlineAt);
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

  return finalize(readJson(paths.record) ?? record, {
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

  // Merge onto the record as it is now, not as the monitor first read it: the
  // launching process may have recorded the monitor in between.
  const current = readJson(paths.record) ?? record;
  record = saveJob({
    ...current,
    status: 'running',
    startedAt: current.startedAt ?? new Date().toISOString(),
    agyPid: child.pid,
    agyPgid: child.pid,
    agyStartedAt: startTimeOf(child.pid),
    argv: args.map((arg) => (arg === prompt ? `<prompt:${record.promptBytes}b>` : arg)),
  });

  let timedOut = false;
  let cancelled = false;

  const deadline = setTimeout(() => {
    timedOut = true;
    void terminateTree(child.pid);
  }, Math.max(0, deadlineAt - Date.now()));
  deadline.unref?.();

  // The cancel path writes a request file; poll for it so a cancel issued while
  // the monitor is mid-run is honored even if the signal is missed.
  const cancelPoll = setInterval(() => {
    if (fs.existsSync(paths.cancel)) {
      cancelled = true;
      clearInterval(cancelPoll);
      void terminateTree(child.pid);
    }
  }, 1000);
  cancelPoll.unref?.();

  const onTerm = () => {
    cancelled = true;
    void terminateTree(child.pid);
  };
  process.on('SIGTERM', onTerm);
  process.on('SIGINT', onTerm);

  const { code, signal } = await new Promise((resolve) => {
    child.on('error', (error) => resolve({ code: null, signal: null, error }));
    child.on('exit', (exitCode, exitSignal) => resolve({ code: exitCode, signal: exitSignal }));
  });

  clearTimeout(deadline);
  clearInterval(cancelPoll);
  process.off('SIGTERM', onTerm);
  process.off('SIGINT', onTerm);
  try {
    fs.closeSync(stdoutFd);
    fs.closeSync(stderrFd);
  } catch {
    /* already closed */
  }

  if (fs.existsSync(paths.cancel)) cancelled = true;

  return {
    record,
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

function finalize(record, patch) {
  const finalRecord = {
    ...record,
    ...patch,
    finishedAt: new Date().toISOString(),
  };
  saveJob(finalRecord);
  // Cleanup is part of finalization rather than a later polling pass, so an
  // abandoned claim cannot block future jobs indefinitely.
  releaseFingerprint(finalRecord.repoKey, finalRecord.fingerprint);
  try {
    fs.rmSync(jobPaths(finalRecord.repoKey, finalRecord.id).cancel, { force: true });
  } catch {
    /* best effort */
  }
  return finalRecord;
}

async function terminateTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (!signalGroup(pid, 'SIGTERM')) signalPid(pid, 'SIGTERM');
  await delay(5000);
  if (isAlive(pid)) {
    if (!signalGroup(pid, 'SIGKILL')) signalPid(pid, 'SIGKILL');
  }
}

/**
 * Request cancellation. Writes the request first so it is durable, then nudges
 * the monitor. Identity is verified before signalling so a stale PID cannot
 * take down an unrelated process.
 */
export function requestCancel(jobId) {
  const record = loadJob(jobId);
  if (!record) return { ok: false, reason: `no job found with id ${jobId}` };
  if (isTerminal(record.status)) {
    return { ok: false, reason: `job is already ${record.status}` };
  }

  const paths = jobPaths(record.repoKey, record.id);
  writeFileSecure(paths.cancel, `${new Date().toISOString()}\n`);

  if (monitorAlive(record)) {
    signalPid(record.monitorPid, 'SIGTERM');
    return { ok: true, reason: 'cancellation signalled to the job monitor' };
  }

  // Monitor is gone. Take the child down directly if it is still identifiable,
  // then finalize the record ourselves so it cannot linger as "running".
  // Only while the recorded pid still names the agy process that was started:
  // after the monitor died the pid may have been reused by something else.
  if (record.agyPgid && record.agyStartedAt && startTimeOf(record.agyPgid) === record.agyStartedAt) {
    signalGroup(record.agyPgid, 'SIGTERM');
  }
  saveJob({
    ...record,
    status: STATUS.CANCELLED,
    reason: 'cancelled after its monitor had exited',
    finishedAt: new Date().toISOString(),
  });
  releaseFingerprint(record.repoKey, record.fingerprint);
  return { ok: true, reason: 'job had no live monitor; record finalized as cancelled' };
}

/**
 * Is the recorded monitor still the process that started this job?
 *
 * A bare pid check is not enough: pids are reused. A monitor that died without
 * finalizing (reboot, SIGKILL) left a job reading "running (quiet 603h)" for
 * weeks because its pid now belonged to an unrelated login shell. Records carry
 * the monitor's start time; records written before that field existed fall
 * back to finding the companion script in the pid's command line.
 */
export function monitorAlive(record) {
  const pid = record?.monitorPid;
  if (!Number.isInteger(pid) || pid <= 1 || !isAlive(pid)) return false;
  if (record.monitorStartedAt) return startTimeOf(pid) === record.monitorStartedAt;
  return identityMatches(pid, MONITOR_MARKER);
}

/**
 * Reconcile a record whose monitor died without finalizing it (machine reboot,
 * SIGKILL to the monitor). Classifies from whatever the logs captured.
 */
export function reconcile(record) {
  if (isTerminal(record.status)) return record;
  if (monitorAlive(record)) return record;
  if (record.status === 'starting' && !record.monitorPid) return record;

  const paths = jobPaths(record.repoKey, record.id);
  // The monitor may have finalized the job and exited after `record` was read.
  // It writes the final record before it exits, so a fresh read sees it.
  const fresh = readJson(paths.record);
  if (fresh && isTerminal(fresh.status)) return fresh;
  const outcome = classifyOutcome({
    cancelled: fs.existsSync(paths.cancel),
    stdout: readFileSafe(paths.stdout),
    stderr: readFileSafe(paths.stderr),
    schemaRequested: record.schemaRequested,
  });

  const status = outcome.status === STATUS.SUCCEEDED ? STATUS.SUCCEEDED : outcome.status;
  const finalRecord = {
    ...record,
    status,
    reason:
      outcome.status === STATUS.SUCCEEDED
        ? outcome.reason
        : `${outcome.reason} (monitor exited without finalizing)`,
    hint: outcome.hint,
    warnings: outcome.warnings,
    conversationId: outcome.result?.conversation_id ?? record.conversationId,
    usage: outcome.result?.usage ?? record.usage,
    finishedAt: new Date().toISOString(),
  };
  saveJob(finalRecord);
  releaseFingerprint(finalRecord.repoKey, finalRecord.fingerprint);
  return finalRecord;
}

/** How long a record may sit in "starting" with no monitor before a waiter gives up on it. */
const STARTING_GRACE_MS = 30_000;

/** True when nothing is running this job: its monitor died, or was never started. */
function monitorGone(record, now = Date.now()) {
  if (record.status === 'starting' && !record.monitorPid) {
    const age = now - Date.parse(record.createdAt);
    return Number.isFinite(age) && age > STARTING_GRACE_MS;
  }
  return !monitorAlive(record);
}

/**
 * Block until a job is terminal, its monitor is gone, `timeoutMs` passes, or
 * `signal` aborts. Only reads the record: waiting never changes the job.
 *
 * @returns {Promise<{state: 'terminal'|'dead'|'timeout'|'interrupted'|'missing', record: object|null, waitedMs: number}>}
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
    // Two observations in a row, so one failed `ps` cannot declare a live job dead.
    if (monitorGone(record)) {
      if (goneOnce) return { state: 'dead', record, waitedMs };
      goneOnce = true;
    } else {
      goneOnce = false;
    }
    if (timeoutMs != null && waitedMs >= timeoutMs) return { state: 'timeout', record, waitedMs };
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
