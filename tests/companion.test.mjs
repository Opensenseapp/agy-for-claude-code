// The companion CLI end to end, with a fake agy and a private state directory per test.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';
import { fileURLToPath } from 'node:url';

const COMPANION = fileURLToPath(new URL('../plugins/agy/scripts/agy-companion.mjs', import.meta.url));
const FAKE_AGY = fileURLToPath(new URL('./fixtures/fake-agy.mjs', import.meta.url));
const NO_CARBON = 'Fetching available models...\ngemini-3.8-flash-high\tGemini 3.8 Flash (High)\n';

function repoWithChange() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-repo-'));
  const git = (...args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  fs.writeFileSync(path.join(repo, 'a.js'), 'export const a = 1;\n');
  git('add', 'a.js');
  git('commit', '-q', '-m', 'init');
  fs.writeFileSync(path.join(repo, 'a.js'), 'export const a = 2;\n');
  return repo;
}

function companion(args, { cwd = repoWithChange(), env = {} } = {}) {
  const result = spawnSync(process.execPath, [COMPANION, ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      AGY_BIN: FAKE_AGY,
      AGY_PLUGIN_STATE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'agy-state-')),
      ...env,
    },
  });
  return { ...result, cwd };
}

const modelArg = (stdout) => {
  const match = /--model (\S+)/.exec(stdout);
  return match ? match[1] : null;
};

describe('review model selection', () => {
  test('review without --model passes --model gemini-4-carbon-high when listed', () => {
    const result = companion(['review', '--dry-run']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(modelArg(result.stdout), 'gemini-4-carbon-high');
    assert.match(result.stdout, /model: gemini-4-carbon-high \(carbon\)/);
  });

  test('review passes no --model when carbon is not listed', () => {
    const result = companion(['review', '--dry-run'], { env: { FAKE_AGY_MODELS: NO_CARBON } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(modelArg(result.stdout), null);
    assert.match(result.stdout, /model: agy default \(agy-default\)/);
  });

  test('review --effort low switches to the Carbon low variant', () => {
    const result = companion(['review', '--dry-run', '--effort', 'low']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(modelArg(result.stdout), 'gemini-4-carbon-low');
    assert.doesNotMatch(result.stdout, /--effort/);
  });

  test('AGY_REVIEW_MODEL overrides the Carbon default', () => {
    const result = companion(['review', '--dry-run'], { env: { AGY_REVIEW_MODEL: 'gemini-3.8-flash-high' } });
    assert.equal(modelArg(result.stdout), 'gemini-3.8-flash-high');
  });

  test('delegate keeps agy default unless asked', () => {
    const result = companion(['task', '--dry-run', 'do a thing']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(modelArg(result.stdout), null);
  });

  test('foreground jobs stream, so status can tell a working job from a hung one', () => {
    const result = companion(['task', '--dry-run', 'do a thing']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /--output-format stream-json/);
  });
});

describe('setup', () => {
  test('doctor reports the review model and its source', () => {
    const result = companion(['doctor']);
    assert.match(result.stdout, /review model.*gemini-4-carbon-high/i);
    const without = companion(['doctor'], { env: { FAKE_AGY_MODELS: NO_CARBON } });
    assert.match(without.stdout, /review model.*agy's default.*Carbon 4 is not available/i);
  });
});

describe('output hygiene', () => {
  test("agy's model-listing banner does not leak into command output", () => {
    const result = companion(['review', '--dry-run']);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(`${result.stdout}${result.stderr}`, /Fetching available models/);
    const doctor = companion(['doctor']);
    assert.doesNotMatch(`${doctor.stdout}${doctor.stderr}`, /Fetching available models/);
  });

  test("outside a git repository, git's own errors do not reach the user", () => {
    for (const args of [['status'], ['status', '--all'], ['doctor'], ['cancel', '--all'], ['prune'], ['task', '--dry-run', 'x']]) {
      const result = companion(args, { cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'agy-norepo-')) });
      assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
      assert.doesNotMatch(`${result.stdout}${result.stderr}`, /fatal:|not a git repository \(/, args.join(' '));
    }
  });

  test('review outside a git repository says it needs one, without git noise', () => {
    for (const kind of ['review', 'adversarial-review']) {
      const result = companion([kind], { cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'agy-norepo-')) });
      assert.equal(result.status, 2, result.stdout);
      assert.match(result.stderr, /needs a git repository/);
      assert.doesNotMatch(result.stderr, /fatal:/);
    }
  });
});

describe('task --schema', () => {
  const ROOT = fileURLToPath(new URL('..', import.meta.url));
  const schemaFile = () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-schema-')), 'answer.schema.json');
    fs.writeFileSync(file, JSON.stringify({ type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] }));
    return file;
  };

  test('passes the schema to agy and puts the structured output in the result', () => {
    const schema = schemaFile();
    const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-log-')), 'calls.jsonl');
    const result = companion(['task', '--schema', schema, 'answer in JSON'], {
      env: { FAKE_AGY_LOG: log, FAKE_AGY_STRUCTURED: JSON.stringify({ answer: '42' }) },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /succeeded/);
    assert.match(result.stdout, /```json\n\{\n {2}"answer": "42"\n\}\n```/);
    const call = fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).find((argv) => argv.includes('-p'));
    assert.equal(call[call.indexOf('--json-schema') + 1], schema);
  });

  test('a prose answer to a schema is classified as a schema violation', () => {
    const result = companion(['task', '--schema', schemaFile(), 'answer in JSON']);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stdout, /schema violation/);
  });

  test('a schema path that is missing or not JSON is a usage error before any job starts', () => {
    const notJson = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-schema-')), 'bad.json');
    fs.writeFileSync(notJson, 'not json');
    for (const file of ['no-such.schema.json', notJson]) {
      const result = companion(['task', '--schema', file, 'x']);
      assert.equal(result.status, 2, `${file}: ${result.stdout}`);
      assert.match(result.stderr, /--schema/);
    }
  });

  test('--help, the README and the runtime skill document --schema', () => {
    assert.match(companion(['--help']).stdout, /--schema <file>/);
    assert.match(fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8'), /--schema <file>/);
    assert.match(fs.readFileSync(path.join(ROOT, 'plugins/agy/skills/agy-cli-runtime/SKILL.md'), 'utf8'), /--schema <file>/);
  });
});
