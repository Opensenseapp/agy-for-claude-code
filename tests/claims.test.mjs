// A dedup claim is taken over (when its job is finished) and released by
// processes that may be paused at any point. Two jobs must never both hold it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';

import { COMPANION, gated, jobIds, killQuietly, rawRecord, setup, sleep, TERMINAL, waitFor } from './helpers.mjs';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-claims-'));
process.env.AGY_PLUGIN_STATE_DIR = stateDir;

const jobs = await import('../plugins/agy/scripts/lib/jobs.mjs');
const paths = await import('../plugins/agy/scripts/lib/paths.mjs');
const { STATUS } = await import('../plugins/agy/scripts/lib/outcome.mjs');

let counter = 0;
const sameRequest = (repoRoot) => jobs.createJob({ repoRoot, cwd: os.tmpdir(), kind: 'task', prompt: 'the same request', tools: false, stream: true });

/** A finished job that still holds its claim, as one that crashed between recording its outcome and releasing the claim. */
function finishedClaimHolder(repoRoot) {
  const old = sameRequest(repoRoot);
  assert.equal(jobs.claimJob(old).claimed, true);
  jobs.saveJob({ ...old, status: STATUS.SUCCEEDED, reason: 'completed' });
  return old;
}

describe('claim takeover', () => {
  test("a reclaimer paused while releasing a finished job's claim cannot also claim it once another job has", () => {
    // Finding 5: A checked that the finished job owned the claim and stopped
    // before deleting it; B released and claimed it; A then deleted B's claim and
    // claimed too, so both claimJob calls returned claimed: true.
    const repoRoot = `/fake/claims-${counter++}`;
    finishedClaimHolder(repoRoot);
    const a = sameRequest(repoRoot);
    const b = sameRequest(repoRoot);
    let bClaim = null;
    jobs.testHooks.at = (point) => {
      if (point !== 'claim-release' || bClaim !== null) return;
      bClaim = 'claiming';
      bClaim = jobs.claimJob(b);
    };
    let aClaim;
    try {
      aClaim = jobs.claimJob(a);
    } finally {
      jobs.testHooks.at = null;
    }
    assert.equal(bClaim.claimed, true, 'B took the claim over while A was paused');
    assert.equal(aClaim.claimed, false, 'A must not claim it as well');
    assert.equal(aClaim.owner?.jobId, b.id);
    assert.equal(paths.claimOwner(a.repoKey, a.fingerprint).jobId, b.id, 'and B still holds it');
  });

  test('a release that arrives after the claim changed hands removes nothing', () => {
    const repoRoot = `/fake/claims-${counter++}`;
    const old = finishedClaimHolder(repoRoot);
    const next = sameRequest(repoRoot);
    assert.equal(jobs.claimJob(next).claimed, true, 'the finished job\'s claim is taken over');
    paths.releaseFingerprint(old.repoKey, old.fingerprint, old.id);
    assert.equal(paths.claimOwner(old.repoKey, old.fingerprint).jobId, next.id);
    assert.equal(jobs.claimJob(sameRequest(repoRoot)).claimed, false);
  });
});

describe('claim takeover from the command line', () => {
  test('a launch paused in its claim takeover for longer than the startup grace does not run agy alongside the job that claimed it meanwhile', async (t) => {
    // The command-line form of finding 5: A stops while taking over a finished
    // job's claim, for longer than the 30 s startup grace, so B ignores A's
    // unstarted job, takes the claim and starts. A resumes.
    const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-claims-log-')), 'calls.jsonl');
    const ctx = setup({ hold: true, FAKE_AGY_LOG: log });
    t.after(ctx.release);
    const runs = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter((line) => line.includes('"-p"')).length : 0);

    // A first, unheld run of the request finishes; then its claim is put back,
    // as a crash between recording the outcome and releasing the claim leaves it.
    const first = ctx.run(['task', '--background', 'claimed work'], { env: { FAKE_AGY_HOLD_FILE: '' } });
    const firstId = /job `(job_[^`]+)`/.exec(first.stdout)?.[1];
    assert.ok(firstId, first.stdout + first.stderr);
    const done = await waitFor(() => {
      const record = rawRecord(ctx.stateDir, firstId);
      return TERMINAL.has(record?.status) ? record : null;
    }, { what: 'the first run to finish' });
    const saved = process.env.AGY_PLUGIN_STATE_DIR;
    process.env.AGY_PLUGIN_STATE_DIR = ctx.stateDir;
    try {
      // A job releases its claim just after recording its outcome: wait for that.
      await waitFor(() => !fs.existsSync(path.join(paths.claimsDir(done.repoKey), done.fingerprint)), { what: "the first run's claim to be released" });
      assert.equal(paths.claimFingerprint(done.repoKey, done.fingerprint, { jobId: firstId, createdAt: done.createdAt }).claimed, true);
    } finally {
      process.env.AGY_PLUGIN_STATE_DIR = saved;
    }

    const gates = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gates-'));
    const a = gated({ name: 'a', dir: gates, cwd: ctx.repo, env: ctx.env, args: [COMPANION, 'task', '--background', 'claimed work'], gates: ['claim-release'] });
    t.after(() => killQuietly(a.pid));
    await a.settle("to stop while releasing the finished job's claim");
    assert.equal(a.pausedAt(), 'claim-release');
    const aId = jobIds(ctx.stateDir).find((id) => id !== firstId);
    // A has been paused past the startup grace: its job now looks like an interrupted launch.
    const recordFile = path.join(ctx.stateDir, 'repos', done.repoKey, 'jobs', aId, 'record.json');
    const aRecord = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    fs.writeFileSync(recordFile, JSON.stringify({ ...aRecord, createdAt: new Date(Date.now() - 120_000).toISOString() }));

    const b = ctx.run(['task', '--background', 'claimed work']);
    const bId = /Started task job `(job_[^`]+)`/.exec(b.stdout)?.[1];
    assert.ok(bId, `B started: ${b.stdout}${b.stderr}`);
    await waitFor(() => runs() === 2, { what: "B's agy to be running" });

    a.go();
    const aOut = await a.done;
    assert.equal(aOut.code, 0, aOut.stderr);
    // Give a second launch, had there been one, time to reach agy.
    await sleep(2000);
    assert.equal(runs(), 2, `agy ran for the first job and for B, never for A as well; A said: ${aOut.stdout}`);
    assert.match(aOut.stdout, new RegExp(`claimed moments ago: ${bId}`), 'A is told B holds the request');
    ctx.release();
  });
});
