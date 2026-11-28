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
  // cases that real processes cannot be made to produce on demand (a group id
  // reused between two polls) are tested exactly. `sleep` advances a fake clock.
  function fakeOps({ leader, group, sleepMs }) {
    let clock = 0;
    const sent = [];
    const ops = {
      now: () => clock,
      sleep: async (ms) => {
        clock += sleepMs ?? ms;
      },
      processState: () => leader(clock),
      groupExists: () => group(clock, sent),
      signalGroup: (pgid, signal) => {
        assert.ok(pgid > 1);
        sent.push(signal);
        return true;
      },
    };
    return { sent, ops, at: () => clock };
  }

  test('does not escalate once the leader pid belongs to another process, though a group with that id is seen at every poll', async () => {
    // The group's processes exit and the id is reused between two polls. A group
    // id seen again is not the same group: only the identified leader is.
    const { ops, sent } = fakeOps({ leader: (now) => (now === 0 ? 'alive' : 'replaced'), group: () => true });
    const outcome = await processLib.terminateGroup({ pgid: 4242, pid: 4242, startedAt: 'then' }, { graceMs: 1000, pollMs: 100, ops });
    assert.deepEqual(sent, ['SIGTERM'], 'SIGKILL must not go to a group that can no longer be shown to be the job\'s');
    assert.equal(outcome.complete, false);
    assert.match(outcome.warning, /could no longer be shown|exited/);
  });

  test('does not escalate when the leader pid was reused while the group went unobserved', async () => {
    const { ops, sent } = fakeOps({ leader: (now) => (now === 0 ? 'alive' : 'replaced'), group: () => true });
    const outcome = await processLib.terminateGroup({ pgid: 4242, pid: 4242, startedAt: 'then' }, { graceMs: 5000, pollMs: 3000, ops });
    assert.deepEqual(sent, ['SIGTERM'], 'a group that cannot be shown to be ours is not killed');
    assert.equal(outcome.verified, false);
    assert.equal(outcome.complete, false);
  });

  test('when the leader exits on SIGTERM and a stubborn process stays, a descheduled teardown says it is incomplete', async () => {
    // The leader dies on SIGTERM, a child in its group ignores it, and the
    // caller is descheduled for 1.2 s at a time. Nothing identifies the group any
    // more, so it cannot be sent SIGKILL from here, and the result must say so
    // rather than look finished. (Jobs started now have a supervisor that stays
    // the group's leader for exactly this reason; see supervisor.test.mjs.)
    const { ops, sent } = fakeOps({ leader: (now) => (now === 0 ? 'alive' : 'gone'), group: () => true, sleepMs: 1200 });
    const outcome = await processLib.terminateGroup({ pgid: 4242, pid: 4242, startedAt: 'then' }, { graceMs: 5000, pollMs: 100, ops });
    assert.deepEqual(sent, ['SIGTERM']);
    assert.equal(outcome.complete, false, 'an incomplete teardown is reported as incomplete');
    assert.match(outcome.warning, /still in process group 4242/);
  });

  test('after SIGKILL it waits for the group in time, not in a fixed number of polls', async () => {
    // A loaded machine can take a few seconds to tear a large group down.
    let killedAt = null;
    const { ops, sent } = fakeOps({
      leader: () => 'alive',
      group: (now, signals) => {
        if (signals.includes('SIGKILL')) killedAt ??= now;
        return killedAt === null || now - killedAt < 3000;
      },
    });
    const outcome = await processLib.terminateGroup({ pgid: 4242, pid: 4242, startedAt: 'then' }, { graceMs: 500, pollMs: 100, killWaitMs: 10_000, ops });
    assert.deepEqual(sent, ['SIGTERM', 'SIGKILL']);
    assert.equal(outcome.gone, true, 'the group was gone 3 s after SIGKILL, well inside the wait');
    assert.equal(outcome.complete, true);
  });

  test('a group still there when the wait after SIGKILL runs out is reported, with a warning', async () => {
    const { ops, sent, at } = fakeOps({ leader: () => 'alive', group: () => true });
    const outcome = await processLib.terminateGroup({ pgid: 4242, pid: 4242, startedAt: 'then' }, { graceMs: 500, pollMs: 100, killWaitMs: 2000, ops });
    assert.deepEqual(sent, ['SIGTERM', 'SIGKILL']);
    assert.equal(outcome.complete, false);
    assert.match(outcome.warning, /still there 2s after SIGKILL/);
    assert.ok(at() >= 2500, 'it waited the whole bound before giving up');
  });

  test('a group that empties during the grace period is not sent SIGKILL', async () => {
    const { ops, sent } = fakeOps({ leader: () => 'alive', group: (now) => now < 300 });
    const outcome = await processLib.terminateGroup({ pgid: 4242, pid: 4242, startedAt: 'then' }, { graceMs: 5000, pollMs: 100, ops });
    assert.deepEqual(sent, ['SIGTERM']);
    assert.equal(outcome.complete, true);
  });

  test('never signals process group 0 or 1', async () => {
    const { ops, sent } = fakeOps({ leader: () => 'alive', group: () => true });
    for (const pgid of [0, 1, -1, null]) {
      const outcome = await processLib.terminateGroup({ pgid, pid: pgid, startedAt: 'then' }, { graceMs: 100, ops });
      assert.deepEqual(outcome.sent, []);
    }
    assert.deepEqual(sent, []);
  });

  test('does not signal a group it never identified (leader already gone)', async () => {
    const { ops, sent } = fakeOps({ leader: () => 'gone', group: () => true });
    const outcome = await processLib.terminateGroup({ pgid: 4242, pid: 4242, startedAt: 'then' }, { graceMs: 100, ops });
    assert.deepEqual(sent, []);
    assert.equal(outcome.verified, false);
    assert.equal(outcome.complete, false);
  });
});
