// End-to-end: executeJob against a fake agy (tests/fixtures/fake-agy.mjs).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';
import { fileURLToPath } from 'node:url';

const FAKE_AGY = fileURLToPath(new URL('./fixtures/fake-agy.mjs', import.meta.url));
process.env.AGY_BIN = FAKE_AGY;
// Never write into the real plugin state, even under plain `npm test`.
process.env.AGY_PLUGIN_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-exec-state-'));

const jobs = await import('../plugins/agy/scripts/lib/jobs.mjs');
const { STATUS } = await import('../plugins/agy/scripts/lib/outcome.mjs');

let counter = 0;
function runFake(env, spec) {
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-exec-')), 'calls.jsonl');
  Object.assign(process.env, { FAKE_AGY_LOG: log, FAKE_AGY_REFUSE_MODELS: '', ...env });
  const record = jobs.createJob({
    repoRoot: `/fake/exec-${counter++}`,
    cwd: os.tmpdir(),
    kind: 'review',
    prompt: 'review this',
    tools: false,
    stream: false,
    timeoutMs: 30_000,
    ...spec,
  });
  return jobs.executeJob(record.repoKey, record.id).then((finished) => ({
    finished,
    calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [],
  }));
}

const modelOf = (argv) => (argv.includes('--model') ? argv[argv.indexOf('--model') + 1] : null);

describe('refusal fallback', () => {
  test('auto-chosen model refused is retried once on agy default', async () => {
    const { finished, calls } = await runFake(
      { FAKE_AGY_REFUSE_MODELS: 'gemini-4-carbon-high' },
      { model: 'gemini-4-carbon-high', modelSource: 'carbon', fallbackModel: null },
    );
    assert.deepEqual(calls.map(modelOf), ['gemini-4-carbon-high', null]);
    assert.equal(finished.status, STATUS.SUCCEEDED);
    assert.equal(finished.attempts.length, 2);
    assert.equal(finished.modelUsed, 'agy-default');
    assert.match(finished.fallbackNote, /quota/i);
  });

  test('explicit model is never retried', async () => {
    const { finished, calls } = await runFake(
      { FAKE_AGY_REFUSE_MODELS: 'gemini-4-carbon-high' },
      { model: 'gemini-4-carbon-high', modelSource: 'flag', fallbackModel: null },
    );
    assert.equal(calls.length, 1);
    assert.equal(finished.status, STATUS.FAILED);
    assert.match(`${finished.reason} ${finished.hint}`, /Individual quota reached/);
  });

  test('no retry when agy default is the same model', async () => {
    const { finished, calls } = await runFake(
      { FAKE_AGY_REFUSE_MODELS: 'gemini-4-carbon-high' },
      { model: 'gemini-4-carbon-high', modelSource: 'carbon', fallbackModel: 'gemini-4-carbon-high' },
    );
    assert.equal(calls.length, 1);
    assert.equal(finished.status, STATUS.FAILED);
  });

  test("a second refusal fails with agy's message", async () => {
    const { finished, calls } = await runFake(
      { FAKE_AGY_REFUSE_MODELS: 'gemini-4-carbon-high,default' },
      { model: 'gemini-4-carbon-high', modelSource: 'carbon', fallbackModel: null },
    );
    assert.equal(calls.length, 2);
    assert.equal(finished.status, STATUS.FAILED);
    assert.match(`${finished.reason} ${finished.hint}`, /Individual quota reached/);
    assert.equal(finished.attempts.length, 2);
  });

  test('a succeeding first attempt runs once and records the model used', async () => {
    const { finished, calls } = await runFake({}, { model: 'gemini-4-carbon-high', modelSource: 'carbon', fallbackModel: null });
    assert.equal(calls.length, 1);
    assert.equal(finished.status, STATUS.SUCCEEDED);
    assert.equal(finished.modelUsed, 'gemini-4-carbon-high');
    assert.equal(finished.fallbackNote, null);
  });
});

describe('the job monitor', () => {
  test('a monitor that hits an error finalizes the job as failed instead of leaving it running', async () => {
    const paths = await import('../plugins/agy/scripts/lib/paths.mjs');
    const record = jobs.createJob({ repoRoot: `/fake/exec-${counter++}`, cwd: os.tmpdir(), kind: 'task', prompt: 'p', tools: false, stream: true });
    // An unreadable prompt makes executeJob throw before agy starts.
    fs.rmSync(paths.jobPaths(record.repoKey, record.id).prompt);
    await jobs.runMonitor(record.repoKey, record.id);
    const settled = jobs.loadJob(record.id);
    assert.equal(settled.status, STATUS.FAILED);
    assert.match(settled.reason, /monitor stopped with an error/);
    assert.equal(settled.monitorPid, process.pid, 'the monitor records its own identity');
  });

  test('a failure while the monitor records itself still finalizes the job as failed', async () => {
    const record = jobs.createJob({ repoRoot: `/fake/exec-${counter++}`, cwd: os.tmpdir(), kind: 'task', prompt: 'p', tools: false, stream: true });
    let thrown = false;
    jobs.testHooks.beforeWrite = () => {
      if (thrown) return;
      thrown = true;
      throw new Error('disk full while recording the monitor');
    };
    try {
      await jobs.runMonitor(record.repoKey, record.id);
    } finally {
      jobs.testHooks.beforeWrite = null;
    }
    const settled = jobs.loadJob(record.id);
    assert.equal(settled.status, STATUS.FAILED);
    assert.match(settled.reason, /disk full while recording the monitor/);
  });

  const runCalls = (log) =>
    fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((argv) => argv.includes('-p')) : [];

  test('a monitor that finds its job already settled leaves it alone and never runs agy', async () => {
    const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-exec-')), 'calls.jsonl');
    process.env.FAKE_AGY_LOG = log;
    const record = jobs.createJob({ repoRoot: `/fake/exec-${counter++}`, cwd: os.tmpdir(), kind: 'task', prompt: 'p', tools: false, stream: true });
    // Its launch was given up on before this monitor got to it.
    const settled = jobs.saveJob({ ...record, status: STATUS.FAILED, reason: 'the job never started', finishedAt: new Date().toISOString() });
    await jobs.runMonitor(record.repoKey, record.id);
    assert.deepEqual(runCalls(log), []);
    assert.deepEqual(jobs.loadJob(record.id), settled);
  });

  test('a cancel requested before agy starts is honored without running agy', async () => {
    const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-exec-')), 'calls.jsonl');
    process.env.FAKE_AGY_LOG = log;
    const paths = await import('../plugins/agy/scripts/lib/paths.mjs');
    const record = jobs.createJob({ repoRoot: `/fake/exec-${counter++}`, cwd: os.tmpdir(), kind: 'task', prompt: 'p', tools: false, stream: true });
    paths.writeFileSecure(paths.jobPaths(record.repoKey, record.id).cancel, 'now\n');
    await jobs.runMonitor(record.repoKey, record.id);
    assert.deepEqual(runCalls(log), []);
    assert.equal(jobs.loadJob(record.id).status, STATUS.CANCELLED);
  });
});
