// Process identity and group teardown. A failed inspection is never read as
// death, and nothing is signalled that cannot be shown to be the job's own
// process group.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import test, { describe } from 'node:test';

import { deniedPsDir, exitedProcess, goneSoon, isRunning, killQuietly } from './helpers.mjs';

const processLib = await import('../plugins/agy/scripts/lib/process.mjs');

/** Run `fn` with `ps` failing for this process. */
function withoutPs(fn) {
  const saved = process.env.PATH;
  process.env.PATH = `${deniedPsDir()}${path.delimiter}${saved}`;
  try {
    return fn();
  } finally {
    process.env.PATH = saved;
  }
}

describe('processState', () => {
  test('a live process with its recorded start time is alive', () => {
    assert.equal(processLib.processState(process.pid, processLib.startTimeOf(process.pid)), 'alive');
  });

  test('a pid that no longer exists is gone', async () => {
    const gone = await exitedProcess(processLib.startTimeOf);
    assert.equal(processLib.processState(gone.pid, gone.startedAt), 'gone');
  });

  test('a live pid with a different start time was replaced by another process', () => {
    assert.equal(processLib.processState(process.pid, 'Thu Jan  1 00:00:00 1970'), 'replaced');
  });

  test('a live pid whose start time cannot be read is unknown, never dead', () => {
    const started = processLib.startTimeOf(process.pid);
    assert.equal(withoutPs(() => processLib.processState(process.pid, started)), 'unknown');
    assert.equal(withoutPs(() => processLib.processState(process.pid, null, { marker: 'agy-companion.mjs' })), 'unknown');
  });

  test('a gone pid is gone even without ps', async () => {
    const gone = await exitedProcess(processLib.startTimeOf);
    assert.equal(withoutPs(() => processLib.processState(gone.pid, gone.startedAt)), 'gone');
  });
});


/** A process in its own group that ignores SIGTERM, as a stubborn agy would. */
async function stubbornGroup() {
  const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); process.stdout.write('ready\\n'); setTimeout(() => {}, 60000);"], {
    detached: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  await once(child.stdout, 'data');
  child.unref();
  return { pid: child.pid, startedAt: processLib.startTimeOf(child.pid) };
}

describe('terminateGroup', () => {
  test('signals nothing when the recorded start time does not match', async (t) => {
    const group = await stubbornGroup();
    t.after(() => killQuietly(group.pid));
    const outcome = await processLib.terminateGroup({ pgid: group.pid, pid: group.pid, startedAt: 'Thu Jan  1 00:00:00 1970' }, { graceMs: 300 });
    assert.deepEqual(outcome.sent, []);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(isRunning(group.pid), true, 'a process that is not the recorded one must not be signalled');
  });

  test('with a matching identity it escalates to SIGKILL and waits until the group is gone', async (t) => {
    const group = await stubbornGroup();
    t.after(() => killQuietly(group.pid));
    const outcome = await processLib.terminateGroup({ pgid: group.pid, pid: group.pid, startedAt: group.startedAt }, { graceMs: 300 });
    assert.deepEqual(outcome.sent, ['SIGTERM', 'SIGKILL']);
    await goneSoon(group.pid, 'the stubborn group');
  });

  // The decisions below are driven through injected process operations, so the
  // cases that real processes cannot be made to produce on demand (a pid reused
  // between SIGTERM and SIGKILL) are tested exactly.
  function fakeOps({ leader, group }) {
    let clock = 0;
    const sent = [];
    return {
      sent,
      ops: {
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        processState: () => leader(clock),
        pidExists: () => leader(clock) !== 'gone',
        groupExists: () => group(clock),
        signalGroup: (pgid, signal) => {
          assert.ok(pgid > 1);
          sent.push(signal);
          return true;
        },
      },
    };
  }

  test('does not escalate once the leader pid belongs to another process and the group was lost', async () => {
    // Verified at first; then nobody is seen in the group for longer than the
    // continuity window, and the leader pid now has another start time.
    const { ops, sent } = fakeOps({ leader: (now) => (now === 0 ? 'alive' : 'replaced'), group: (now) => now === 0 });
    const outcome = await processLib.terminateGroup({ pgid: 4242, pid: 4242, startedAt: 'then' }, { graceMs: 5000, pollMs: 100, ops });
    assert.deepEqual(sent, ['SIGTERM']);
    assert.equal(outcome.gone, true);
  });

  test('does not escalate when the leader pid was reused while the group is unobserved', async () => {
    // A slow poll (3 s) breaks continuity; the leader pid now names another process.
    const { ops, sent } = fakeOps({ leader: (now) => (now === 0 ? 'alive' : 'replaced'), group: () => true });
    const outcome = await processLib.terminateGroup({ pgid: 4242, pid: 4242, startedAt: 'then' }, { graceMs: 5000, pollMs: 3000, ops });
    assert.deepEqual(sent, ['SIGTERM'], 'a group that cannot be shown to be ours is not killed');
    assert.equal(outcome.verified, false);
  });

  test('kills survivors in the group after the leader has exited', async () => {
    // The leader dies on SIGTERM; a child in its group stays. The group has been
    // observed without a gap, so it is still the job's and gets SIGKILL.
    let killed = false;
    const { ops, sent } = fakeOps({ leader: (now) => (now === 0 ? 'alive' : 'gone'), group: () => !killed });
    const signalGroup = ops.signalGroup;
    ops.signalGroup = (pgid, signal) => {
      if (signal === 'SIGKILL') killed = true;
      return signalGroup(pgid, signal);
    };
    const outcome = await processLib.terminateGroup({ pgid: 4242, pid: 4242, startedAt: 'then' }, { graceMs: 1000, pollMs: 100, ops });
    assert.deepEqual(sent, ['SIGTERM', 'SIGKILL']);
    assert.equal(outcome.gone, true);
  });

  test('never signals process group 0 or 1', async () => {
    const { ops, sent } = fakeOps({ leader: () => 'alive', group: () => true });
    for (const pgid of [0, 1, -1, null]) {
      const outcome = await processLib.terminateGroup({ pgid, pid: pgid, startedAt: 'then' }, { graceMs: 100, ops });
      assert.deepEqual(outcome.sent, []);
    }
    assert.deepEqual(sent, []);
  });

  test('does not signal a group it never verified (leader already gone)', async () => {
    const { ops, sent } = fakeOps({ leader: () => 'gone', group: () => true });
    const outcome = await processLib.terminateGroup({ pgid: 4242, pid: 4242, startedAt: 'then' }, { graceMs: 100, ops });
    assert.deepEqual(sent, []);
    assert.equal(outcome.verified, false);
  });
});
