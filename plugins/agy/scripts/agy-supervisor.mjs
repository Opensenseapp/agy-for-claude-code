#!/usr/bin/env node
/**
 * agy's supervisor: the leader of agy's process group for one attempt.
 *
 * The job monitor starts one per attempt in a session and process group of its
 * own, and the supervisor starts agy inside that group. It stays alive while
 * agy runs and, when agy is being stopped, until nothing else is left in the
 * group (or until it has sent the group SIGKILL). A process group id is only
 * reused once the group is empty and its leader is gone, so for as long as
 * anything of the job can be in the group, the group cannot be anybody else's.
 *
 * Stopping agy is done here, by the one process that needs no inspection to do
 * it safely: a process signalling its own group reaches its own group. On
 * SIGTERM, SIGINT or SIGHUP, when the job's cancel request file appears, or at
 * the job's deadline, it sends its group SIGTERM, and SIGKILL after the grace
 * period to whatever is left. With `ps` available it stops early once only it
 * is left; without, it waits the whole grace period. SIGKILL takes the
 * supervisor too, which is why it records the result before sending it.
 *
 * The cancel request and the deadline are watched here as well as in the
 * monitor, so that a job whose monitor has died can still be stopped, and
 * still ends at its deadline.
 *
 * It never writes to stdout or stderr (both are discarded; agy's output goes to
 * the job's log files, which it opens for agy). What it saw is written to one
 * status file, by this process only:
 *   { pid, agyPid, agyStartedAt, exit: {code, signal, error}, teardown: {reason, sent, result}, error }
 * where teardown.result is "stopping", "emptied" (nothing left after SIGTERM)
 * or "killed" (the group was sent SIGKILL).
 *
 * Its configuration arrives as JSON on stdin:
 *   { binary, args, cwd, stdoutPath, stderrPath, statusPath, cancelPath, graceMs, deadlineAt }
 */

import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';

const STOP_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'];
const POLL_MS = 200;
const CANCEL_POLL_MS = 250;
/** The monitor enforces the deadline; this one is only the backstop for a monitor that is gone. */
const DEADLINE_SLACK_MS = 1000;
const MAX_TIMER_MS = 2 ** 31 - 1;

const status = { pid: process.pid, agyPid: null, agyStartedAt: null, exit: null, teardown: null, error: null };
let config = null;
let agy = null;
/** Set once agy has exited, or could not be started at all. */
let agyEnded = false;
let terminating = false;
let timers = [];

function save() {
  if (!config) return;
  try {
    const tmp = `${config.statusPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(status, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, config.statusPath);
  } catch {
    /* the job directory is gone; nothing to report to */
  }
}

const agyRunning = () => agy !== null && !agyEnded && agy.exitCode === null && agy.signalCode === null;

function signalOwnGroup(signal) {
  try {
    process.kill(-process.pid, signal);
    return true;
  } catch {
    // Not a group leader after all (never the case when the monitor starts it):
    // at least reach agy itself.
    try {
      if (agyRunning()) agy.kill(signal);
    } catch {
      /* gone */
    }
    return false;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Is anything other than this process left in its group? True, false, or null
 * when that cannot be told (`ps` denied or failing). A listing that does not
 * include this process is not trusted either.
 */
function othersInGroup() {
  return new Promise((resolve) => {
    execFile('ps', ['-A', '-o', 'pid=,pgid=,stat='], { timeout: 5000, detached: true, encoding: 'utf8' }, (error, stdout) => {
      if (error) return resolve(null);
      let sawSelf = false;
      let others = false;
      for (const line of stdout.split('\n')) {
        const [pid, pgid, stat = ''] = line.trim().split(/\s+/);
        if (Number(pid) === process.pid) sawSelf = true;
        else if (Number(pgid) === process.pid && !stat.startsWith('Z')) others = true;
      }
      resolve(sawSelf ? others : null);
    });
  });
}

function startTimeOf(pid) {
  return new Promise((resolve) => {
    execFile('ps', ['-o', 'lstart=', '-p', String(pid)], { timeout: 5000, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }, (error, stdout) =>
      resolve(error ? null : stdout.trim() || null),
    );
  });
}

function finish(code = 0) {
  for (const timer of timers) clearTimeout(timer);
  timers = [];
  process.exit(code);
}

async function stop(reason) {
  if (terminating) return;
  terminating = true;
  for (const timer of timers) clearTimeout(timer);
  timers = [];
  status.teardown = { reason, sent: [], result: 'stopping', startedAt: new Date().toISOString(), finishedAt: null };
  if (agy === null) {
    // Told to stop before agy was started: there is nothing to stop.
    status.teardown.result = 'emptied';
    status.teardown.finishedAt = new Date().toISOString();
    save();
    finish();
    return;
  }
  signalOwnGroup('SIGTERM'); // this process ignores it: it is handled below
  status.teardown.sent.push('SIGTERM');
  save();

  const killAt = Date.now() + config.graceMs;
  for (;;) {
    await sleep(POLL_MS);
    if (!agyRunning() && (await othersInGroup()) === false) {
      status.teardown.result = 'emptied';
      status.teardown.finishedAt = new Date().toISOString();
      save();
      finish();
      return;
    }
    if (Date.now() >= killAt) break;
  }
  status.teardown.result = 'killed';
  status.teardown.sent.push('SIGKILL');
  status.teardown.finishedAt = new Date().toISOString();
  save();
  signalOwnGroup('SIGKILL'); // this process included
}

function fail(error) {
  status.error = String(error?.stack ?? error);
  save();
  // Without its supervisor the group could no longer be identified: take it down now.
  if (agyRunning()) signalOwnGroup('SIGKILL');
  finish(1);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  for (const name of STOP_SIGNALS) process.on(name, () => void stop('signal'));
  process.on('uncaughtException', fail);
  process.on('unhandledRejection', fail);

  const text = await readStdin();
  if (!text.trim()) return finish(1); // the monitor went away before configuring this one
  config = JSON.parse(text);
  save();

  const cancelled = () => fs.existsSync(config.cancelPath);
  if (terminating) return; // told to stop before anything started
  if (cancelled()) return stop('cancel');

  const poll = setInterval(() => {
    if (cancelled()) void stop('cancel');
  }, CANCEL_POLL_MS);
  timers.push(poll);
  const untilDeadline = config.deadlineAt + DEADLINE_SLACK_MS - Date.now();
  // A longer timer would overflow and fire at once; a deadline that far off is left to the monitor.
  if (Number.isFinite(untilDeadline) && untilDeadline <= MAX_TIMER_MS) {
    timers.push(setTimeout(() => void stop('deadline'), Math.max(0, untilDeadline)));
  }

  const out = fs.openSync(config.stdoutPath, 'a', 0o600);
  const err = fs.openSync(config.stderrPath, 'a', 0o600);
  try {
    // Not detached: agy and everything it starts stay in this process's group.
    agy = spawn(config.binary, config.args, { cwd: config.cwd, stdio: ['ignore', out, err], env: process.env });
  } finally {
    fs.closeSync(out);
    fs.closeSync(err);
  }

  const onAgyEnd = (exit) => {
    if (agyEnded) return;
    agyEnded = true;
    status.exit = exit;
    save();
    if (!terminating) finish();
  };
  agy.once('error', (error) => onAgyEnd({ code: null, signal: null, error: error.message }));
  agy.once('exit', (code, signal) => onAgyEnd({ code, signal, error: null }));
  agy.once('spawn', () => {
    status.agyPid = agy.pid;
    save();
    void startTimeOf(agy.pid).then((startedAt) => {
      if (status.agyStartedAt === null && agyRunning()) {
        status.agyStartedAt = startedAt;
        save();
      }
    });
  });
}

main().catch(fail);
