/**
 * State layout for agy jobs.
 *
 * Keyed on the git repository root rather than the current directory's
 * basename. The codex plugin keys on the launching directory, which is why
 * `result <id>` run from a repo root cannot see a job launched inside a
 * worktree. A per-job index file makes lookup work from anywhere.
 *
 * Permissions are tight by default: prompts, diffs, and model responses all
 * land here, so directories are 0700 and files 0600.
 */

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UsageError } from './args.mjs';
import { checkpoint, testHooks } from './checkpoints.mjs';

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

let checkedRoot = null;

/**
 * The state root, checked once per process: a real directory owned by this user
 * and closed to others. A symlinked or foreign root is refused, because what is
 * stored there decides which paths the plugin deletes and which processes it signals.
 */
export function stateRoot() {
  const root = rawStateRoot();
  if (checkedRoot !== root) {
    ensurePrivateRoot(root);
    checkedRoot = root;
  }
  return root;
}

function ensurePrivateRoot(root) {
  fs.mkdirSync(root, { recursive: true, mode: DIR_MODE });
  const stats = fs.lstatSync(root);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`refusing to use the agy plugin state directory ${root}: it is not a real directory`);
  }
  if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) {
    throw new Error(`refusing to use the agy plugin state directory ${root}: it belongs to another user`);
  }
  if ((stats.mode & 0o077) !== 0) fs.chmodSync(root, DIR_MODE);
}

function rawStateRoot() {
  if (process.env.AGY_PLUGIN_STATE_DIR) {
    return path.resolve(process.env.AGY_PLUGIN_STATE_DIR);
  }
  // Deliberately not under CLAUDE_PLUGIN_ROOT: that is a versioned cache
  // directory and is discarded when the plugin updates.
  return path.join(os.homedir(), '.claude', 'plugins', 'data', 'agy-for-claude-code', 'state');
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  return dir;
}

/**
 * Stable per-repository key. 16 hex digits of SHA-256 over the real path:
 * long enough that collisions are not a practical concern.
 */
export function repoKeyFor(repoRoot) {
  const resolved = safeRealpath(repoRoot);
  const digest = createHash('sha256').update(resolved).digest('hex').slice(0, 16);
  const base = path.basename(resolved).replace(/[^A-Za-z0-9._-]/g, '_') || 'repo';
  return `${base}-${digest}`;
}

function safeRealpath(target) {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

const REPO_KEY = /^[A-Za-z0-9._-]+-[0-9a-f]{16}$/;
const JOB_ID = /^job_\d{8}T\d{6}Z_[0-9a-f]{12}$/;
const FINGERPRINT = /^[0-9a-f]{32}$/;

/** Job ids, repo keys and fingerprints become path segments, so only plugin-made shapes pass. */
export function assertJobId(jobId) {
  if (typeof jobId !== 'string' || !JOB_ID.test(jobId)) throw new UsageError(`not a valid job id: "${jobId}"`, 'job ids look like job_20261115T120000Z_0123456789ab');
  return jobId;
}

function assertRepoKey(repoKey) {
  // The required -<16 hex> suffix already rules out '.' and '..'; dot-named repos (~/.dotfiles) are fine.
  if (typeof repoKey !== 'string' || !REPO_KEY.test(repoKey)) {
    throw new UsageError(`not a valid repo key: "${repoKey}"`);
  }
  return repoKey;
}

function assertFingerprint(fingerprint) {
  if (typeof fingerprint !== 'string' || !FINGERPRINT.test(fingerprint)) throw new Error(`not a valid fingerprint: "${fingerprint}"`);
  return fingerprint;
}

export function repoDir(repoKey) {
  return path.join(stateRoot(), 'repos', assertRepoKey(repoKey));
}

export function indexDir() {
  return path.join(stateRoot(), 'index');
}

export function claimsDir(repoKey) {
  return path.join(repoDir(repoKey), 'claims');
}

export function newJobId(now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `job_${stamp}_${randomBytes(6).toString('hex')}`;
}

export function jobPaths(repoKey, jobId) {
  const dir = path.join(repoDir(repoKey), 'jobs', assertJobId(jobId));
  return {
    dir,
    record: path.join(dir, 'record.json'),
    stdout: path.join(dir, 'stdout.ndjson'),
    // Kept separate from stdout: two pipes writing one file can interleave
    // mid-line and tear the terminal JSON result.
    stderr: path.join(dir, 'stderr.log'),
    prompt: path.join(dir, 'prompt.txt'),
    packet: path.join(dir, 'packet.md'),
    cancel: path.join(dir, 'cancel.request'),
    // Created once, by the monitor that runs the job or by whoever gives its launch up.
    monitor: path.join(dir, 'monitor.json'),
    // Published once: the job's final record. Readers prefer it to record.json.
    outcome: path.join(dir, 'outcome.json'),
    // Written only by attempt n's supervisor.
    supervisor: (attempt) => path.join(dir, `supervisor-${attempt}.json`),
  };
}

export function writeFileSecure(filePath, contents) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, contents, { mode: FILE_MODE });
}

/** Atomic replace: write to a sibling temp file, then rename. */
export function writeJsonAtomic(filePath, value) {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: FILE_MODE });
  testHooks.beforeWrite?.();
  fs.renameSync(tmp, filePath);
  return filePath;
}

/**
 * Write `value` to `filePath` unless the file already exists, atomically: the
 * file appears complete or not at all, and of two processes publishing at once
 * exactly one wins. A hard link to a fully written temp file fails with EEXIST
 * when the name is taken, where a rename would silently replace it.
 *
 * @returns {{published: boolean, value: object|null}} what is stored now: `value`
 *   if this call published it, otherwise what the first publisher wrote
 */
export function publishOnce(filePath, value) {
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'wx', FILE_MODE);
  try {
    fs.writeSync(fd, `${JSON.stringify(value, null, 2)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    testHooks.beforeWrite?.();
    fs.linkSync(tmp, filePath);
    return { published: true, value };
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return { published: false, value: readJson(filePath) };
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Per-job index entries instead of one shared index.json: concurrent
 * read-modify-write on a single JSON file loses updates.
 */
export function writeIndexEntry(jobId, repoKey) {
  const dir = ensureDir(indexDir());
  fs.writeFileSync(path.join(dir, assertJobId(jobId)), assertRepoKey(repoKey), { mode: FILE_MODE });
}

export function readIndexEntry(jobId) {
  // A lookup by a malformed id is simply "not found"; no path is built from it.
  if (typeof jobId !== 'string' || !JOB_ID.test(jobId)) return null;
  const file = path.join(indexDir(), jobId);
  try {
    return fs.readFileSync(file, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

export function removeIndexEntry(jobId) {
  if (typeof jobId !== 'string' || !JOB_ID.test(jobId)) return;
  const file = path.join(indexDir(), jobId);
  try {
    fs.unlinkSync(file);
  } catch {
    /* already gone */
  }
}

export function listRepoKeys() {
  try {
    return fs.readdirSync(path.join(stateRoot(), 'repos'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

export function listJobIds(repoKey) {
  try {
    return fs.readdirSync(path.join(repoDir(repoKey), 'jobs'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * Dedup claims. A claim is the directory `claims/<fingerprint>/` holding one
 * file named after the job that owns it, `<job-id>.json`. That naming is what
 * makes claims safe to take over and release from any number of processes,
 * each of which may be paused at any point:
 *
 * - Claiming moves a complete directory into place with rename(2), which
 *   succeeds only while the name is free (absent, or an empty directory) and
 *   fails on a directory that has an owner in it. Two claimers cannot both win.
 * - Releasing a claim removes one named owner's file, and then the directory if
 *   that left it empty. It can never remove a claim another job holds, however
 *   late it runs: that claim's file has another name, and a directory with a
 *   file in it cannot be removed.
 *
 * There is no "check the owner, then delete" step anywhere, so there is no
 * moment at which a stale decision can delete a fresh claim. Claims written by
 * 0.2.1 hold a single `owner.json` instead; they are read and released the same way.
 */
const LEGACY_OWNER = 'owner.json';

function claimDir(repoKey, fingerprint) {
  return path.join(claimsDir(repoKey), assertFingerprint(fingerprint));
}

/** The job that holds a claim, or null when the claim is free. */
export function claimOwner(repoKey, fingerprint) {
  const dir = claimDir(repoKey, fingerprint);
  let entries;
  try {
    entries = fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
  } catch {
    return null;
  }
  for (const name of entries) {
    const meta = readJson(path.join(dir, name)) ?? {};
    const jobId = name === LEGACY_OWNER ? meta.jobId ?? null : name.slice(0, -'.json'.length);
    return { ...meta, jobId, file: name };
  }
  return null;
}

/**
 * Claim a dedup slot for `ownerMeta.jobId`.
 *
 * @returns {{claimed: boolean, owner: object|null, dir: string}}
 */
export function claimFingerprint(repoKey, fingerprint, ownerMeta) {
  const dir = claimDir(repoKey, fingerprint);
  const jobId = assertJobId(ownerMeta.jobId);
  ensureDir(claimsDir(repoKey));
  // Put together beside the claims, under a name no fingerprint can have.
  const tmp = path.join(claimsDir(repoKey), `.${jobId}.${randomBytes(4).toString('hex')}.tmp`);
  fs.mkdirSync(tmp, { mode: DIR_MODE });
  try {
    fs.writeFileSync(path.join(tmp, `${jobId}.json`), JSON.stringify(ownerMeta), { mode: FILE_MODE });
    fs.renameSync(tmp, dir);
    return { claimed: true, owner: { ...ownerMeta, file: `${jobId}.json` }, dir };
  } catch (error) {
    if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error;
    return { claimed: false, owner: claimOwner(repoKey, fingerprint), dir };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Release `jobId`'s claim on a fingerprint, if it still holds it. Nobody else's claim is touched. */
export function releaseFingerprint(repoKey, fingerprint, jobId) {
  if (typeof fingerprint !== 'string' || !FINGERPRINT.test(fingerprint)) return;
  if (typeof jobId !== 'string' || !JOB_ID.test(jobId)) return;
  const dir = claimDir(repoKey, fingerprint);
  checkpoint('claim-release');
  removeQuietly(path.join(dir, `${jobId}.json`));
  // A 0.2.1 claim names its owner inside one shared file name. Only 0.2.1 ever
  // writes that name, so once removed it does not come back for another job.
  if (readJson(path.join(dir, LEGACY_OWNER))?.jobId === jobId) removeQuietly(path.join(dir, LEGACY_OWNER));
  try {
    fs.rmdirSync(dir); // only if that left it empty
  } catch {
    /* another job holds it now, or it is already gone */
  }
}

function removeQuietly(file) {
  try {
    fs.unlinkSync(file);
  } catch {
    /* already gone */
  }
}

export function fingerprintOf(parts) {
  return createHash('sha256').update(parts.filter(Boolean).join('\0')).digest('hex').slice(0, 32);
}
