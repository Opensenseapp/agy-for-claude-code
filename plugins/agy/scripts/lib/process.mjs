/**
 * Process inspection and teardown helpers.
 *
 * Signalling a PID read from a state file is only safe if you first confirm the
 * PID is still the process you think it is — PIDs get reused, and a stale record
 * could otherwise send SIGKILL to an unrelated process group.
 *
 * Inspection can also fail outright: some sandboxes forbid `ps`, and `ps` can
 * time out on a loaded machine. A failed inspection is never read as "dead".
 */

import { execFileSync } from 'node:child_process';

/** What `processState` can say about a recorded process. */
export const PROCESS = {
  /** The pid exists and is the recorded process (its start time matches). */
  ALIVE: 'alive',
  /** No process has that pid any more. */
  GONE: 'gone',
  /** The pid exists but belongs to another process (its start time differs). */
  REPLACED: 'replaced',
  /** The pid exists but could not be inspected (ps denied or timed out). */
  UNKNOWN: 'unknown',
};

/** Does a process with this pid exist? EPERM means it does, under another user. */
export function pidExists(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** Kept for callers that only need existence. */
export const isAlive = pidExists;

/** Is any process left in this process group? */
export function groupExists(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** Full command line for a pid, or null if it is gone or cannot be read. */
export function commandOf(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || null;
  } catch {
    return null;
  }
}

/**
 * Process start time, in the C locale so it compares the same everywhere. Null
 * when it cannot be read: the process is gone, or `ps` failed.
 */
export function startTimeOf(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  try {
    return (
      execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, LC_ALL: 'C' },
      }).trim() || null
    );
  } catch {
    return null;
  }
}

let ownStart;
/** This process's own start time, read once. */
export function ownStartTime() {
  if (ownStart === undefined) ownStart = startTimeOf(process.pid);
  return ownStart;
}

/**
 * Is `pid` still the process that started at `startedAt`?
 *
 * Without a recorded start time (records written before it existed, or when
 * `ps` failed at the time), `marker` is looked for in the command line instead;
 * with neither, an existing pid is UNKNOWN. Only GONE and REPLACED are proof
 * that the process is no longer there.
 */
export function processState(pid, startedAt, { marker = null } = {}) {
  if (!Number.isInteger(pid) || pid <= 1 || !pidExists(pid)) return PROCESS.GONE;
  if (startedAt) {
    const current = startTimeOf(pid);
    if (current === null) return pidExists(pid) ? PROCESS.UNKNOWN : PROCESS.GONE;
    return current === startedAt ? PROCESS.ALIVE : PROCESS.REPLACED;
  }
  if (marker) {
    const command = commandOf(pid);
    if (command === null) return pidExists(pid) ? PROCESS.UNKNOWN : PROCESS.GONE;
    return command.includes(marker) ? PROCESS.ALIVE : PROCESS.REPLACED;
  }
  return PROCESS.UNKNOWN;
}

/**
 * Confirm a pid is alive AND its command line still contains `marker`.
 * Guards against PID reuse before we signal anything.
 */
export function identityMatches(pid, marker) {
  return processState(pid, null, { marker }) === PROCESS.ALIVE;
}

export function signalGroup(pgid, signal) {
  // pgid 1 would be kill(-1): every process this user owns.
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, signal);
    return true;
  } catch {
    return false;
  }
}

export function signalPid(pid, signal) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

/** Non-blocking sleep that does not keep the process alive. */
export function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/** Sleep that keeps the process alive until it is done. */
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** After SIGKILL, how long to wait for a process group to disappear before saying it has not. */
export const KILL_WAIT_MS = 10_000;

const defaultOps = { now: Date.now, sleep, processState, groupExists, signalGroup };

/**
 * Wait until no process is left in a group, for at most `waitMs`.
 * @returns {Promise<boolean>} whether the group is gone
 */
export async function waitGroupGone(pgid, waitMs = KILL_WAIT_MS, { pollMs = 100, ops = defaultOps } = {}) {
  const until = ops.now() + waitMs;
  for (;;) {
    if (!ops.groupExists(pgid)) return true;
    if (ops.now() >= until) return false;
    await ops.sleep(pollMs);
  }
}

/**
 * Stop a process group that no supervisor holds: SIGTERM, then SIGKILL after
 * `graceMs` to whatever is left. Jobs started by this version are stopped by
 * their supervisor instead (see agy-supervisor.mjs); this is for a group whose
 * supervisor is gone, and for jobs recorded before supervisors existed.
 *
 * Without a live leader there is nothing that keeps a group id from being
 * reused, so the group counts as the job's only while `pid`, a process of the
 * group, is still the process recorded at `startedAt`. That is checked again
 * immediately before each signal; seeing "some group with this id" is never
 * taken for identity, however recently it was seen. Process group 0 or 1 is
 * never signalled.
 *
 * It resolves once the group is gone, or once nothing more can be done, and
 * says which: `complete` is true only when the group is known to be gone, and
 * otherwise `warning` says what may be left.
 *
 * @param {{pgid: number, pid?: number, startedAt?: string|null}} target
 * @returns {Promise<{sent: string[], verified: boolean, gone: boolean, complete: boolean, warning: string|null}>}
 */
export async function terminateGroup(target, { graceMs = 5000, pollMs = 100, killWaitMs = KILL_WAIT_MS, ops = defaultOps } = {}) {
  const { pgid, pid = pgid, startedAt = null } = target ?? {};
  const sent = [];
  const done = (fields) => ({ sent, warning: null, ...fields });
  if (!Number.isInteger(pgid) || pgid <= 1) {
    return done({ verified: false, gone: false, complete: false, warning: 'no usable process group was recorded, so nothing was signalled' });
  }
  const ours = () => Boolean(startedAt) && ops.processState(pid, startedAt) === PROCESS.ALIVE;
  const send = (signal) => {
    if (ops.signalGroup(pgid, signal)) sent.push(signal);
  };

  if (!ours()) {
    const gone = !ops.groupExists(pgid);
    return done({
      verified: false,
      gone,
      complete: gone,
      warning: gone ? null : `process group ${pgid} could not be shown to still be the job's, so it was not signalled`,
    });
  }
  send('SIGTERM');

  const killAt = ops.now() + graceMs;
  for (;;) {
    await ops.sleep(pollMs);
    if (!ops.groupExists(pgid)) return done({ verified: true, gone: true, complete: true });
    if (ops.now() >= killAt) break;
  }

  if (!ours()) {
    return done({
      verified: false,
      gone: false,
      complete: false,
      warning: `processes were still in process group ${pgid} after SIGTERM, but the process that identified it as the job's had exited, so it was not sent SIGKILL`,
    });
  }
  send('SIGKILL');
  // SIGKILL cannot be caught, but the kernel and the reaper still need a
  // moment; on a loaded machine that can be a while, so the wait is bounded in
  // time, not in polls.
  const gone = await waitGroupGone(pgid, killWaitMs, { pollMs, ops });
  return done({
    verified: true,
    gone,
    complete: gone,
    warning: gone ? null : `process group ${pgid} was still there ${Math.round(killWaitMs / 1000)}s after SIGKILL`,
  });
}
