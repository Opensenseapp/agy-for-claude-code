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
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * How long a verified group may go unobserved and still count as the same group.
 * A pgid can only be reused after every process in the group has exited, so a
 * group that has been seen without a gap since it was verified is still ours.
 */
const CONTINUITY_MS = 1000;

const defaultOps = { now: Date.now, sleep, processState, pidExists, groupExists, signalGroup };

/**
 * Stop a job's process group: SIGTERM to the group, then SIGKILL to whatever is
 * still in it after `graceMs`, whether or not the group leader is still alive.
 * Resolves only once the group is gone, was killed, or can no longer be shown to
 * be the job's, so a caller that awaits it cannot exit with the escalation
 * still pending.
 *
 * The group is re-verified before every signal. It counts as the job's while:
 * - `child` (the leader, spawned by this process) has not been reaped, so its
 *   pid, and the group id it leads, cannot belong to anyone else; or
 * - the group was verified less than CONTINUITY_MS ago and still exists, which
 *   covers survivors that outlive the leader; or
 * - the leader is still the process recorded at `startedAt`.
 * A leader pid that now belongs to another process (REPLACED) is never taken
 * for the job's. Nothing is signalled before a first verification, and process
 * group 0 or 1 never.
 *
 * @param {{pgid: number, pid?: number, startedAt?: string|null, child?: import('node:child_process').ChildProcess|null}} target
 * @returns {Promise<{sent: string[], verified: boolean, gone: boolean}>}
 */
export async function terminateGroup(target, { graceMs = 5000, pollMs = 100, ops = defaultOps } = {}) {
  const { pgid, pid = pgid, startedAt = null, child = null } = target ?? {};
  const sent = [];
  if (!Number.isInteger(pgid) || pgid <= 1) return { sent, verified: false, gone: false };

  const unreaped = () => Boolean(child) && child.exitCode === null && child.signalCode === null;
  let verifiedAt = null;
  const verify = () => {
    const now = ops.now();
    let ours = unreaped();
    if (!ours && verifiedAt !== null && now - verifiedAt <= CONTINUITY_MS && ops.groupExists(pgid)) ours = true;
    if (!ours && startedAt) ours = ops.processState(pid, startedAt) === PROCESS.ALIVE;
    if (ours) verifiedAt = now;
    return ours;
  };
  const present = () => unreaped() || ops.groupExists(pgid);
  const send = (signal) => {
    if (ops.signalGroup(pgid, signal)) sent.push(signal);
  };

  if (!verify()) return { sent, verified: false, gone: !present() };
  send('SIGTERM');

  const deadline = ops.now() + graceMs;
  for (;;) {
    await ops.sleep(pollMs);
    if (!present()) return { sent, verified: true, gone: true };
    if (!verify()) return { sent, verified: false, gone: false };
    if (ops.now() >= deadline) break;
  }

  send('SIGKILL');
  // SIGKILL cannot be caught, but the kernel and the reaper still need a moment.
  for (let tries = 0; tries < 20 && present(); tries += 1) await ops.sleep(pollMs);
  return { sent, verified: true, gone: !present() };
}
