/**
 * Test seams, unset in normal use: a checkpoint then costs one property read and
 * one environment lookup.
 *
 * - `testHooks.at(point)` runs in-process at each named point; `testHooks.beforeWrite()`
 *   runs before every write of job state.
 * - Across processes: with AGY_TEST_GATE_DIR set, a process stops once at each
 *   point listed in AGY_TEST_GATES (comma separated). It creates
 *   `<dir>/<name>.<point>.paused` and waits until `<dir>/<name>.<point>.go`
 *   exists (for at most a minute). A point listed in AGY_TEST_MARKS only leaves
 *   `<dir>/<name>.<point>.mark`. The name is AGY_TEST_GATE_NAME, or the pid.
 *
 * Points: `before-write` (a job state write, after the read it is based on),
 * `claim-release` (about to remove a dedup claim's owner), `launch` (the job is
 * created and claimed, its monitor not yet started), `survivor-poll` (cancel,
 * waiting for agy's supervisor to report back, during one round of polling).
 */

import fs from 'node:fs';
import path from 'node:path';

export const testHooks = { at: null, beforeWrite: null };

const passed = new Set();

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const listed = (variable, point) => (process.env[variable] ?? '').split(',').includes(point);

export function checkpoint(point) {
  testHooks.at?.(point);
  const dir = process.env.AGY_TEST_GATE_DIR;
  if (!dir) return;
  const name = process.env.AGY_TEST_GATE_NAME || String(process.pid);
  const file = (suffix) => path.join(dir, `${name}.${point}.${suffix}`);
  if (listed('AGY_TEST_MARKS', point)) fs.writeFileSync(file('mark'), '');
  if (!listed('AGY_TEST_GATES', point) || passed.has(point)) return;
  passed.add(point);
  fs.writeFileSync(file('paused'), '');
  const giveUpAt = Date.now() + 60_000;
  while (!fs.existsSync(file('go')) && Date.now() < giveUpAt) sleepSync(10);
}
