/**
 * Job lifecycle.
 *
 * Every job, foreground or background, gets its own short-lived monitor
 * process. The monitor — not a daemon, not the Claude session — runs agy under
 * a supervisor, owns the timeout deadline, captures the exit code and
 * terminating signal, classifies the outcome, and records it.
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
 * Who writes what. Every file in a job's directory has a single writer, or is
 * created once and never changed, so no write needs a lock and no process ever
 * has to decide that another one is dead before it may write:
 *
 * - record.json: the job as it was asked for, then its progress. Written by
 *   createJob, then only by the job's monitor.
 * - monitor.json: who runs the job. Created once, exclusively: by the monitor
 *   that takes the job over, or, for a launch nobody will ever take over, by
 *   whoever gives it up (then a monitor that starts late finds the slot taken
 *   and does not run agy).
 * - outcome.json: the job's final record. Published once, exclusively, from a
 *   complete file: the first outcome published is the one that stands, and
 *   readers prefer it to record.json, so nothing written afterwards changes a
 *   finished job. The monitor publishes it; so do the launching process, and
 *   `wait`, `status`, `result` and `cancel`, for a job nobody runs any more.
 * - supervisor-<n>.json: what attempt n's supervisor saw: agy's pid, its exit,
 *   and how its process group was stopped. Written only by that supervisor.
 * - cancel.request: written by `cancel`, read by the monitor and the supervisor.
 *
 * A job is only settled on proof that nobody runs it: its monitor's pid is gone,
 * or now belongs to another process. When processes cannot be inspected (a
 * sandbox that forbids `ps`), a job is left running and waits simply time out.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildAgyArgs, resolveAgyBinary } from './agy.mjs';
import { checkpoint, testHooks } from './checkpoints.mjs';
import { STATUS, TERMINAL_STATUSES, classifyOutcome, detectModelRefusal } from './outcome.mjs';
import {
  claimFingerprint,
  ensureDir,
  fingerprintOf,
  jobPaths,
  listJobIds,
  listRepoKeys,
  newJobId,
  publishOnce,
  readIndexEntry,
  readJson,
  releaseFingerprint,
  removeIndexEntry,
  repoKeyFor,
  writeFileSecure,
  writeIndexEntry,
  writeJsonAtomic,
} from './paths.mjs';
import {
  KILL_WAIT_MS,
  PROCESS,
  groupExists,
  ownStartTime,
  pidExists,
  processState,
  signalGroup,
  signalPid,
  sleep,
  startTimeOf,
  terminateGroup,
  waitGroupGone,
} from './process.mjs';

export { testHooks };

const COMPANION = path.resolve(fileURLToPath(new URL('../agy-companion.mjs', import.meta.url)));
const SUPERVISOR = path.resolve(fileURLToPath(new URL('../agy-supervisor.mjs', import.meta.url)));
const MONITOR_MARKER = 'agy-companion.mjs';
const SUPERVISOR_MARKER = 'agy-supervisor.mjs';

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
 * counts as abandoned. A monitor takes its job over within a second of being
 * launched, so a job still without one after this long never got one.
 */
export const STARTING_GRACE_MS = 30_000;
/** How long the launching process waits for its monitor to take the job over. */
const TAKEOVER_WAIT_MS = 10_000;
/** Allowance, beyond the grace period and the SIGKILL wait, for a supervisor to report back. */
const SUPERVISOR_SLACK_MS = 10_000;
/** setTimeout fires at once for anything longer. */
const MAX_TIMER_MS = 2 ** 31 - 1;

function positive(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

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
    supervisorPid: null,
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

/** Remove a job that never ran (a suppressed duplicate), its index entry included. */
export function discardJob(record) {
  fs.rmSync(jobPaths(record.repoKey, record.id).dir, { recursive: true, force: true });
  removeIndexEntry(record.id);
}

// ---------------------------------------------------------------------------
// Reading and writing a job

/**
 * The job as it stands: its published outcome once there is one, which never
 * changes again; until then its record, with the monitor that took it over.
 */
export function readJob(repoKey, jobId) {
  const paths = jobPaths(repoKey, jobId);
  const outcome = readJson(paths.outcome);
  if (outcome) return outcome;
  const record = readJson(paths.record);
  // A record finished before outcome files existed (0.2.1) is final as it is.
  if (!record || isTerminal(record.status)) return record;
  const monitor = readJson(paths.monitor);
  if (!monitor) return record;
  if (monitor.abandoned) return { ...record, launchAbandoned: true };
  return { ...record, monitorPid: monitor.pid, monitorStartedAt: monitor.startedAt ?? null };
}

export function loadJob(jobId) {
  const repoKey = readIndexEntry(jobId);
  if (!repoKey) return null;
  return readJob(repoKey, jobId);
}

/**
 * Change the record. Only the job's monitor (and createJob before it) writes
 * the record, so a read, change and write cannot interleave with another
 * writer's. A finished job is returned as it is: its outcome is what readers see.
 *
 * @param {(current: object) => object|null} change  the next record, or null to leave it as it is
 * @returns {object|null} the job as it stands afterwards, or null if there is none
 */
function writeRecord(repoKey, jobId, change) {
  const paths = jobPaths(repoKey, jobId);
  const current = readJson(paths.record);
  if (!current) return null;
  if (isTerminal(current.status) || fs.existsSync(paths.outcome)) return readJob(repoKey, jobId);
  const next = change(current);
  if (next && next !== current) {
    checkpoint('before-write');
    writeJsonAtomic(paths.record, next);
  }
  return readJob(repoKey, jobId);
}

/** Replace a record, unless the job has finished. For tests and tools that build records by hand. */
export function saveJob(record) {
  return writeRecord(record.repoKey, record.id, () => record);
}

export function patchJob(jobId, patch) {
  const repoKey = readIndexEntry(jobId);
  if (!repoKey) return null;
  return writeRecord(repoKey, jobId, (current) => ({ ...current, ...patch }));
}

/**
 * Publish a job's outcome: the record as it stands with `fields` over it. The
 * first outcome published is the one that stands, so a job that is already
 * finished is returned as it is, and so is the job when `fields` (a function of
 * the current record) returns null.
 */
export function finalizeJob(repoKey, jobId, fields) {
  const paths = jobPaths(repoKey, jobId);
  const current = readJob(repoKey, jobId);
  if (!current || isTerminal(current.status)) return current;
  const patch = typeof fields === 'function' ? fields(current) : fields;
  if (!patch) return current;
  const { launchAbandoned: _, ...rest } = current;
  const final = { ...rest, ...patch, finishedAt: new Date().toISOString() };
  if (!isTerminal(final.status)) throw new Error(`not an outcome: ${final.status}`);
  checkpoint('before-write');
  let stored;
  try {
    stored = publishOnce(paths.outcome, final).value;
  } catch (error) {
    if (error.code === 'ENOENT') return null; // the job directory is gone
    throw error;
  }
  if (stored) cleanUp(stored);
  return stored;
}

/**
 * Give up a launch that no monitor took over: take the monitor slot so none
 * ever can, then publish `fields` as its outcome. Returns null, publishing
 * nothing, if a monitor took the job over first: then that monitor runs it.
 */
function abandonJob(record, fields) {
  const paths = jobPaths(record.repoKey, record.id);
  let owner;
  try {
    owner = publishOnce(paths.monitor, { abandoned: true, at: new Date().toISOString(), by: process.pid }).value;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!owner?.abandoned) return null;
  return finalizeJob(record.repoKey, record.id, fields);
}

/**
 * Part of finalization rather than a later polling pass, so an abandoned claim
 * cannot block future jobs indefinitely. The cancel request stays: a supervisor
 * that outlived its monitor may still be watching for it.
 */
function cleanUp(record) {
  releaseFingerprint(record.repoKey, record.fingerprint, record.id);
}

// ---------------------------------------------------------------------------
// Who is running a job

/** What `jobState` can say about a job. */
export const JOB_STATE = {
  /** It has finished. */
  TERMINAL: 'terminal',
  /** No monitor recorded yet, and the launch is still within its grace period. */
  LAUNCHING: 'launching',
  /** No monitor took it over, and none will: its launch was interrupted, or given up. */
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
 * weeks because its pid now belonged to an unrelated login shell. Monitors
 * record their start time; records written before that existed fall back to
 * finding the companion script in the pid's command line.
 */
export function jobState(record, now = Date.now()) {
  if (isTerminal(record.status)) return JOB_STATE.TERMINAL;
  if (record.launchAbandoned) return JOB_STATE.ABANDONED;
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
    const record = readJob(repoKey, jobId);
    if (!record || record.fingerprint !== fingerprint) continue;
    const age = now - Date.parse(record.createdAt);
    if (!Number.isFinite(age) || age > windowMs) continue;
    if (IN_FLIGHT.has(jobState(record, now))) return record;
  }
  return null;
}

/**
 * Claim this job's fingerprint. A claim held by a job that can no longer be
 * doing the work (its record is gone, or it is finished once settled) is
 * released and claimed again, so a crashed launch cannot block the same
 * request for good. Releasing removes only that job's claim (see paths.mjs), so
 * however this process is paused, two jobs can never both hold the claim.
 */
export function claimJob(record) {
  const owner = { jobId: record.id, createdAt: record.createdAt };
  let claim;
  for (let tries = 0; tries < 3; tries += 1) {
    claim = claimFingerprint(record.repoKey, record.fingerprint, owner);
    if (claim.claimed) return claim;
    const holder = claim.owner?.jobId ?? null;
    if (holder !== null && !claimHolderIsDone(holder)) return claim;
    if (holder !== null) releaseFingerprint(record.repoKey, record.fingerprint, holder);
  }
  return claim;
}

function claimHolderIsDone(jobId) {
  const holder = loadJob(jobId);
  return !holder || isTerminal(reconcile(holder).status);
}

// ---------------------------------------------------------------------------
// Launching

/**
 * Start the monitor that will own this job for its lifetime, and wait until it
 * has taken the job over.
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
    const failed = abandonJob(record, { status: STATUS.FAILED, reason: `could not start the job monitor: ${detail}`, hint: null });
    // A monitor took the job over after all: it is running.
    if (!failed) return readJob(record.repoKey, record.id) ?? record;
    throw new Error(`could not start the job monitor: ${detail}`);
  }
  return awaitTakeover(record, pid);
}

/**
 * Wait for the monitor to take the job over. A monitor that exits without
 * having done so never will: its launch is given up at once rather than after
 * the startup grace period.
 */
async function awaitTakeover(record, pid) {
  const paths = jobPaths(record.repoKey, record.id);
  const settledOrTaken = () => fs.existsSync(paths.monitor) || fs.existsSync(paths.outcome);
  const giveUpAt = Date.now() + TAKEOVER_WAIT_MS;
  while (!settledOrTaken() && Date.now() < giveUpAt) {
    if (!pidExists(pid)) {
      if (!settledOrTaken()) {
        abandonJob(record, {
          status: STATUS.FAILED,
          reason: 'the job monitor exited before it took the job over',
          hint: 'run the job again; if this keeps happening, report it with the job id',
        });
      }
      break;
    }
    await sleep(20);
  }
  return readJob(record.repoKey, record.id) ?? record;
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
 * The monitor's entry point. It takes the job over before anything else, and
 * never runs a job that somebody else took over or gave up, or that has
 * finished. A failure of its own is recorded as the job's outcome rather than
 * leaving the job "running".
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
    const paths = jobPaths(repoKey, jobId);
    const me = { pid: process.pid, startedAt: ownStartTime(), at: new Date().toISOString() };
    if (!publishOnce(paths.monitor, me).published) return readJob(repoKey, jobId);
    const record = writeRecord(repoKey, jobId, (current) => ({
      ...current,
      status: 'running',
      startedAt: current.startedAt ?? new Date().toISOString(),
      monitorPid: me.pid,
      monitorStartedAt: me.startedAt,
    }));
    if (!record || isTerminal(record.status)) return record;
    return await executeJob(repoKey, jobId);
  } catch (error) {
    try {
      await activeAttempt?.stop('cancel');
    } catch {
      /* recording the outcome matters more */
    }
    try {
      return finalizeJob(repoKey, jobId, {
        status: STATUS.FAILED,
        reason: `the job monitor stopped with an error: ${error?.message ?? error}`,
        hint: 'run the job again; if this keeps happening, report it with the job id',
      });
    } catch {
      return null; // the outcome cannot be written either; status settles it once this monitor is gone
    }
  } finally {
    for (const name of signals) process.off(name, onSignal);
    monitorCancel = false;
    activeAttempt = null;
  }
}

/** Run agy to completion and record the outcome. Executed by the monitor process. */
export async function executeJob(repoKey, jobId) {
  const paths = jobPaths(repoKey, jobId);
  let record = readJob(repoKey, jobId);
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
  const teardownWarnings = [];
  let teardownIncomplete = false;
  let fallbackNote = null;
  let model = record.model;
  let attempt;
  let outcome;

  for (let index = 0; index < 2; index += 1) {
    attempt = cancelRequested(paths)
      ? // Told to stop before this attempt started: there is nothing to tear down.
        { record, code: null, signal: null, timedOut: false, cancelled: true, stdout: '', stderr: '', warnings: [], incomplete: false }
      : await runAttempt(record, paths, binary, prompt, model, deadlineAt, index + 1);
    record = attempt.record;
    teardownWarnings.push(...attempt.warnings);
    teardownIncomplete ||= attempt.incomplete;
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
    warnings: [...outcome.warnings, ...teardownWarnings],
    // Stopping agy may have left processes behind; the warnings say what.
    teardownIncomplete,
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
 * Run agy once with the given model, under a supervisor (agy-supervisor.mjs)
 * that leads agy's process group. Output is appended to the job's logs; the
 * returned stdout/stderr hold only this attempt's part, so a fallback attempt is
 * classified on its own output.
 *
 * Stopping agy (deadline, cancel request, a signal to the monitor, an error in
 * it) is a SIGTERM to the supervisor, which stops its own group. This process
 * is the supervisor's parent, so until it has reaped the supervisor that pid
 * cannot be anybody else's: the one signal sent from here needs no inspection.
 */
async function runAttempt(record, paths, binary, prompt, model, deadlineAt, number) {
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
  const statusPath = paths.supervisor(number);
  const warnings = [];
  let timedOut = false;
  let cancelled = false;

  const supervisor = spawn(process.execPath, [SUPERVISOR], {
    cwd: record.cwd,
    // Its own session and process group, which agy joins. The monitor stays
    // outside it, so it survives to record the outcome.
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
    env: process.env,
  });
  const exited = new Promise((resolve) => {
    supervisor.once('error', (error) => resolve({ code: null, signal: null, error }));
    supervisor.once('exit', (code, signal) => resolve({ code, signal, error: null }));
  });
  supervisor.stdin.on('error', () => {});
  supervisor.stdin.end(
    JSON.stringify({
      binary,
      args,
      cwd: record.cwd,
      stdoutPath: paths.stdout,
      stderrPath: paths.stderr,
      statusPath,
      cancelPath: paths.cancel,
      graceMs: KILL_GRACE_MS,
      deadlineAt,
    }),
  );

  const unreaped = () => Boolean(supervisor.pid) && supervisor.exitCode === null && supervisor.signalCode === null;
  let stopRequested = false;
  let stopBound = null;
  let killedHere = false;
  let incomplete = false;
  let finishAttempt;
  const finished = new Promise((resolve) => (finishAttempt = resolve));
  const stop = (why) => {
    if (why === 'timeout') timedOut = true;
    else cancelled = true;
    if (stopRequested) return finished;
    stopRequested = true;
    if (unreaped()) signalPid(supervisor.pid, 'SIGTERM');
    // The supervisor finishes within the grace period plus the SIGKILL wait. If it
    // has not, its group is killed from here, which is still safe while it is unreaped.
    const boundMs = KILL_GRACE_MS + KILL_WAIT_MS + SUPERVISOR_SLACK_MS;
    stopBound = setTimeout(() => {
      if (!unreaped()) return;
      warnings.push(`agy's supervisor had not stopped it ${Math.round(boundMs / 1000)}s after it was asked to; its process group was sent SIGKILL from the monitor`);
      killedHere = true;
      signalGroup(supervisor.pid, 'SIGKILL');
    }, boundMs);
    return finished;
  };
  activeAttempt = { stop };

  let deadline = null;
  let cancelPoll = null;
  try {
    const supervisorStartedAt = supervisor.pid ? startTimeOf(supervisor.pid) : null;
    const stored = writeRecord(record.repoKey, record.id, (current) => ({
      ...current,
      status: 'running',
      startedAt: current.startedAt ?? new Date().toISOString(),
      attempt: number,
      supervisorPid: supervisor.pid ?? null,
      supervisorStartedAt,
      supervisorStatus: path.basename(statusPath),
      agyPgid: supervisor.pid ?? null,
      agyPid: null,
      agyStartedAt: null,
      argv: args.map((arg) => (arg === prompt ? `<prompt:${record.promptBytes}b>` : arg)),
    }));
    // Settled or cancelled while agy was being started: stop it straight away.
    if (!stored || isTerminal(stored.status) || cancelRequested(paths)) void stop('cancel');

    const armDeadline = () => {
      const left = deadlineAt - Date.now();
      deadline = setTimeout(left > MAX_TIMER_MS ? armDeadline : () => void stop('timeout'), Math.min(MAX_TIMER_MS, Math.max(0, left)));
      deadline.unref?.();
    };
    armDeadline();
    // The cancel path writes a request file; poll for it so a cancel issued while
    // the monitor is mid-run is honored even if the signal is missed.
    cancelPoll = setInterval(() => {
      if (cancelRequested(paths)) void stop('cancel');
    }, 1000);
    cancelPoll.unref?.();

    // Whatever is left in agy's process group is dealt with before the outcome
    // is recorded and before this monitor can exit: the supervisor only exits
    // once that is done.
    const ended = await exited;
    const status = readJson(statusPath) ?? {};
    if (status.teardown?.reason === 'deadline') timedOut = true;
    if (status.teardown?.reason === 'cancel') cancelled = true;
    const code = status.exit?.code ?? null;
    let signal = status.exit?.signal ?? null;
    let spawnError = status.exit?.error ?? ended.error?.message ?? null;

    // The group was sent SIGKILL: by the supervisor as the last step of stopping
    // it, by this monitor because the supervisor did not finish, or by a
    // supervisor that failed. Then it must be seen gone, or the job says not.
    const groupKilled = status.teardown?.result === 'killed' || killedHere || Boolean(status.error);
    if (status.error) warnings.push(`agy's supervisor failed: ${String(status.error).split('\n')[0]}`);
    if (!status.exit && groupKilled) {
      signal = 'SIGKILL'; // agy went with its group
    } else if (!status.exit && status.agyPid && !ended.error) {
      // The supervisor was killed from outside while agy ran: agy is left
      // without it. It can still be stopped while its own identity holds.
      warnings.push(`agy's supervisor exited unexpectedly (${ended.signal ?? `code ${ended.code}`}) while agy was running`);
      const orphan = await terminateGroup({ pgid: supervisor.pid, pid: status.agyPid, startedAt: status.agyStartedAt ?? null }, { graceMs: KILL_GRACE_MS });
      if (orphan.warning) warnings.push(orphan.warning);
      if (!orphan.complete) incomplete = true;
      signal = orphan.sent.at(-1) ?? ended.signal ?? null;
    } else if (!status.exit && !status.teardown && !spawnError) {
      spawnError = `agy's supervisor exited (${ended.signal ?? `code ${ended.code}`}) before starting agy`;
    }
    if (groupKilled && !(await waitGroupGone(supervisor.pid, KILL_WAIT_MS))) {
      incomplete = true;
      warnings.push(
        `process group ${supervisor.pid} was still there ${Math.round(KILL_WAIT_MS / 1000)}s after SIGKILL; something agy started may still be running`,
      );
    }
    if (cancelRequested(paths)) cancelled = true;

    const stderr = readFrom(paths.stderr, stderrStart);
    return {
      record: stored ?? record,
      code,
      signal,
      timedOut,
      cancelled,
      warnings,
      incomplete,
      stdout: readFrom(paths.stdout, stdoutStart),
      stderr: spawnError ? `${stderr}${stderr && !stderr.endsWith('\n') ? '\n' : ''}${spawnError}\n` : stderr,
    };
  } catch (error) {
    void stop('cancel');
    await exited;
    throw error;
  } finally {
    clearTimeout(deadline);
    clearInterval(cancelPoll);
    clearTimeout(stopBound);
    activeAttempt = null;
    finishAttempt();
  }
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
// What is left of a job

/** Has this supervisor finished: agy exited by itself, or its group was stopped? */
function supervisorFinished(status) {
  if (!status) return false;
  if (status.teardown) return status.teardown.result === 'emptied' || status.teardown.result === 'killed';
  return Boolean(status.exit);
}

function supervisorStatusOf(record, file = record.supervisorStatus) {
  return file ? readJson(path.join(jobPaths(record.repoKey, record.id).dir, file)) : null;
}

const liveness = (state) => (state === PROCESS.ALIVE ? 'running' : state === PROCESS.UNKNOWN ? 'unknown' : null);

/**
 * Whatever of a job's agy may still be running, as far as it can be identified:
 * its supervisor, alive (or not inspectable) and not finished; or agy itself,
 * by its recorded pid and start time, when its supervisor was killed from
 * outside, and for jobs recorded before supervisors existed.
 *
 * @returns {{kind: 'supervisor'|'agy', pid: number, startedAt: string|null, pgid: number, state: 'running'|'unknown'}|null}
 */
export function survivorOf(record) {
  if (Number.isInteger(record.supervisorPid) && record.supervisorPid > 1) {
    const status = supervisorStatusOf(record);
    if (supervisorFinished(status)) return null;
    const startedAt = record.supervisorStartedAt ?? null;
    const state = liveness(processState(record.supervisorPid, startedAt, { marker: startedAt ? null : SUPERVISOR_MARKER }));
    if (state) return { kind: 'supervisor', pid: record.supervisorPid, startedAt, pgid: record.supervisorPid, state, statusFile: record.supervisorStatus };
    if (status?.agyPid && !status.exit && !status.teardown) {
      const orphan = liveness(status.agyStartedAt ? processState(status.agyPid, status.agyStartedAt) : PROCESS.GONE);
      if (orphan) return { kind: 'agy', pid: status.agyPid, startedAt: status.agyStartedAt, pgid: record.supervisorPid, state: orphan };
    }
    return null;
  }
  if (Number.isInteger(record.agyPgid) && Number.isInteger(record.agyPid) && record.agyPid > 1) {
    // Without a recorded start time an existing pid may be agy or a stranger: unknown.
    const state = liveness(processState(record.agyPid, record.agyStartedAt ?? null));
    if (state) return { kind: 'agy', pid: record.agyPid, startedAt: record.agyStartedAt ?? null, pgid: record.agyPgid, state };
  }
  return null;
}

/** A finished job, with whether agy is still running under it (`workload`). */
export function withWorkload(record) {
  if (!record?.survivor || !isTerminal(record.status)) return record;
  return { ...record, workload: survivorOf(record)?.state ?? null };
}

/**
 * Stop what is left of a job (see survivorOf). A supervisor stops its own group
 * once the cancel request exists, which the caller has written; this waits for
 * it to report back. agy without its supervisor is stopped here, only while its
 * own identity holds.
 */
async function stopSurvivor(record, survivor, { graceMs }) {
  if (survivor.kind !== 'supervisor') {
    return terminateGroup({ pgid: survivor.pgid, pid: survivor.pid, startedAt: survivor.startedAt }, { graceMs });
  }
  const waitMs = graceMs + KILL_WAIT_MS + SUPERVISOR_SLACK_MS;
  const giveUpAt = Date.now() + waitMs;
  const alive = () => liveness(processState(survivor.pid, survivor.startedAt ?? null, { marker: survivor.startedAt ? null : SUPERVISOR_MARKER })) !== null;
  for (;;) {
    // One reading per round, taken after the liveness check: a supervisor that
    // has exited wrote its last status before it did, so the two agree.
    const gone = !alive();
    checkpoint('survivor-poll');
    const status = supervisorStatusOf(record, survivor.statusFile);
    const sent = status?.teardown?.sent ?? [];
    if (supervisorFinished(status)) {
      if (status.teardown?.result === 'killed' && !(await waitGroupGone(survivor.pgid, KILL_WAIT_MS))) {
        return { sent, complete: false, warning: `process group ${survivor.pgid} was still there ${Math.round(KILL_WAIT_MS / 1000)}s after SIGKILL` };
      }
      return { sent, complete: true, warning: null };
    }
    if (gone) {
      // It exited without finishing (killed from outside): what is left of its group can no longer be identified.
      if (!groupExists(survivor.pgid)) return { sent, complete: true, warning: null };
      return { sent, complete: false, warning: `agy's supervisor (pid ${survivor.pid}) exited before it had stopped agy; process group ${survivor.pgid} may still have processes in it` };
    }
    if (Date.now() >= giveUpAt) {
      return { sent, complete: false, warning: `agy's supervisor (pid ${survivor.pid}) had not reported stopping it after ${Math.round(waitMs / 1000)}s` };
    }
    await sleep(100);
  }
}

const agyWas = (survivor) => (survivor.state === 'running' ? 'agy was still running' : 'agy may still have been running');

function describeStop(stopped) {
  if (stopped.warning) return `stopping it may not have finished: ${stopped.warning}`;
  if (stopped.sent.length === 0) return 'it had finished by itself in the meantime, so nothing was signalled';
  return `its process group was stopped (${stopped.sent.join(', then ')})`;
}

// ---------------------------------------------------------------------------
// Cancelling and settling

/**
 * Request cancellation. Writes the request first so it is durable: the monitor
 * and agy's supervisor both watch for it. Then nudges the monitor if it can be
 * shown to be the job's. With the monitor gone, waits for the supervisor to stop
 * agy, then records the job as cancelled. A job that has already finished but
 * was settled while agy was still running has that agy stopped too; its
 * recorded outcome stays as it is.
 */
export async function requestCancel(jobId, { graceMs = KILL_GRACE_MS } = {}) {
  const record = loadJob(jobId);
  if (!record) return { ok: false, reason: `no job found with id ${jobId}` };
  const paths = jobPaths(record.repoKey, record.id);
  const request = () => writeFileSecure(paths.cancel, `${new Date().toISOString()}\n`);

  if (isTerminal(record.status)) {
    // Only a job settled while agy was still running can have anything left to stop.
    const survivor = record.survivor ? survivorOf(record) : null;
    if (!survivor) return { ok: false, reason: `job is already ${record.status}` };
    request();
    const stopped = await stopSurvivor(record, survivor, { graceMs });
    return {
      ok: stopped.complete && stopped.sent.length > 0,
      reason: `job was already settled as ${record.status}; ${agyWas(survivor)}, and ${describeStop(stopped)}. Its recorded outcome is unchanged`,
    };
  }

  request();
  switch (jobState(record)) {
    case JOB_STATE.ALIVE:
      signalPid(record.monitorPid, 'SIGTERM');
      return { ok: true, reason: 'cancellation signalled to the job monitor' };

    case JOB_STATE.UNKNOWN:
      return {
        ok: true,
        reason:
          'cancellation requested. The job monitor could not be inspected (process listing is unavailable here), so it was not signalled; it and agy\'s supervisor check for the request every second',
      };

    case JOB_STATE.LAUNCHING:
      return { ok: true, reason: 'cancellation requested; the job is still being launched, and its monitor stops before running agy' };

    case JOB_STATE.ABANDONED: {
      const settled = reconcile(record);
      return { ok: true, reason: `the job never started; record finalized as ${settled.status}` };
    }

    case JOB_STATE.DEAD:
    default: {
      const survivor = survivorOf(record);
      const stopped = survivor ? await stopSurvivor(record, survivor, { graceMs }) : null;
      const stored = finalizeJob(record.repoKey, record.id, {
        status: STATUS.CANCELLED,
        reason: survivor ? 'cancelled after its monitor had exited' : 'cancelled after its monitor had exited; nothing of it could be identified as still running',
        hint: null,
        ...(stopped?.warning ? { warnings: [...(record.warnings ?? []), stopped.warning], teardownIncomplete: !stopped.complete } : {}),
      });
      const recorded = stored?.status === STATUS.CANCELLED ? 'record finalized as cancelled' : `record already settled as ${stored?.status}`;
      if (!stopped) return { ok: stored?.status === STATUS.CANCELLED, reason: `job had no live monitor, and nothing of it could be identified as still running; ${recorded}` };
      return { ok: stopped.complete, reason: `job had no live monitor; ${agyWas(survivor)}, and ${describeStop(stopped)}; ${recorded}` };
    }
  }
}

/**
 * Settle a job that nobody is running any more, so it cannot read "running"
 * forever:
 * - its monitor died without finalizing (machine reboot, SIGKILL): classified
 *   from whatever the logs captured. If agy is still running then, that is
 *   recorded with the outcome, and `cancel` stops it;
 * - its launch was interrupted before any monitor took it over: failed (or
 *   cancelled, if a cancel had been requested).
 * Anything else is returned unchanged. A job whose monitor cannot be inspected
 * is never settled on a guess.
 */
export function reconcile(record) {
  const state = jobState(record);
  if (state === JOB_STATE.DEAD) return settleDead(record) ?? record;
  if (state === JOB_STATE.ABANDONED) return abandonJob(record, settledAbandoned(record)) ?? readJob(record.repoKey, record.id) ?? record;
  return record;
}

function settleDead(record) {
  const fromLogs = settledFromLogs(record);
  const survivor = survivorOf(record);
  return finalizeJob(record.repoKey, record.id, (current) => {
    // Judged on this monitor; the monitor slot is written once, so this only guards records from before it.
    if (current.monitorPid !== record.monitorPid || (current.monitorStartedAt ?? null) !== (record.monitorStartedAt ?? null)) return null;
    const fields = fromLogs(current);
    if (!survivor) return fields;
    return {
      ...fields,
      survivor: { kind: survivor.kind, pid: survivor.pid, pgid: survivor.pgid, state: survivor.state },
      warnings: [
        ...(fields.warnings ?? []),
        `agy was still running when this job was settled: its monitor had exited, so this outcome is what the log held then. \`cancel ${record.id}\` stops agy`,
      ],
    };
  });
}

function settledFromLogs(record) {
  const paths = jobPaths(record.repoKey, record.id);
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
      const record = readJob(key, jobId);
      if (record) records.push(withWorkload(reconcile(record)));
    }
  }
  return records.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

export function jobResult(record) {
  const paths = jobPaths(record.repoKey, record.id);
  const stdout = readFileSafe(paths.stdout);
  const { result } = classifyOutcome({ stdout, stderr: readFileSafe(paths.stderr) });
  return {
    record: withWorkload(record),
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
    if (!isTerminal(record.status) || record.workload) continue;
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
