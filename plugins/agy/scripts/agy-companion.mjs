#!/usr/bin/env node
/**
 * agy-companion — the single runtime entry point for the agy Claude Code plugin.
 *
 * Everything the slash commands do goes through here so that argument handling,
 * job bookkeeping, and outcome classification live in one tested place.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseDuration, parseFlags, UsageError, validateFlags } from './lib/args.mjs';
import { agyModels, agyVersion, assertPromptSize, resolveAgyBinary } from './lib/agy.mjs';
import { buildDiffPacket, resolveRepoRoot } from './lib/git.mjs';
import {
  claimJob,
  createJob,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_WAIT_MS,
  discardJob,
  findDuplicate,
  isTerminal,
  jobResult,
  launchMonitor,
  listJobs,
  loadJob,
  pruneJobs,
  reconcile,
  requestCancel,
  runMonitor,
  spawnMonitor,
  survivorOf,
  waitForJob,
} from './lib/jobs.mjs';
import { validateMediaPaths } from './lib/media.mjs';
import { STATUS } from './lib/outcome.mjs';
import { assertJobId, jobPaths, newJobId, repoKeyFor, writeFileSecure } from './lib/paths.mjs';
import { agyDefaultModelId, applyEffort, listModels, resolveReviewModel, resolveTaskModel } from './lib/models.mjs';
import {
  adversarialReviewPrompt,
  delegatePrompt,
  lookPrompt,
  researchPrompt,
  reviewPrompt,
  surveyPrompt,
} from './lib/prompts.mjs';
import { renderDetached, renderDoctor, renderResult, renderStatusTable, renderStillRunning } from './lib/render.mjs';

const SELF = fileURLToPath(import.meta.url);
const PLUGIN_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const REVIEW_SCHEMA = path.join(PLUGIN_ROOT, 'schemas', 'review-findings.schema.json');
const ADVERSARIAL_SCHEMA = path.join(PLUGIN_ROOT, 'schemas', 'adversarial-review.schema.json');

const USAGE = `agy-companion <command> [flags]

Commands:
  doctor                     Check that agy is installed, authenticated and reachable
  task <prompt>              Delegate a task to agy
  review [--base <ref>]      Review a change (no tool access by default)
  adversarial-review [focus] Challenge the change's approach and assumptions
  look <file...>             Analyze images, video, audio or PDFs
  research <question>        Web-grounded research with source labelling
  survey <question>          Long-context architecture pass over the repo
  status [--all] [--json]    List jobs
  result <job-id> [--json]   Show a job's output
  wait <job-id> [--timeout 150s] [--json]
                             Block until a job finishes, then print what result
                             prints. Gives up after --timeout (default 150s, under
                             the ~180 s after which Claude Code backgrounds a Bash
                             call) with exit code 3, leaving the job running
  cancel <job-id|--all>      Cancel a running job (or stop agy still running
                             under a job that was settled after its monitor died)
  prune [--older-than 7d]    Delete finished job records

Common flags:
  --background | --wait      Return at once, or wait for the result (default: wait).
                             Either way the job runs under its own monitor: if a
                             waiting run is stopped (SIGTERM, SIGINT, SIGHUP), the
                             job keeps running and the waiter exits with code 4.
  --model <id>  --effort <low|medium|high|xhigh|max>
  --resume last|<conversation-id>   Continue a previous agy conversation
  --add-dir <path>           Extra directory agy may access (repeatable)
  --timeout <30s|10m|1h>     Hard deadline enforced by the job monitor
  --label <text>             Human label shown in status output
  --prompt-stdin             Read the prompt from stdin instead of argv
  --force-new                Run even if an identical job is already in flight
  --dry-run                  Print the agy argv without running anything

Tool access:
  --read-only    (task)      Keep tool access, ask agy not to modify anything.
                             Advisory only — nothing enforces it.
  --no-tools     (task)      Remove tool access entirely. A real boundary, but
                             the prompt must be self-contained.
  --with-tools   (review)    Let review read beyond the packet. Drops review's
                             default no-tool guarantee.

task flags:
  --schema <file>            A JSON Schema file, passed to agy as --json-schema.
                             The structured output is the result (a JSON block;
                             "structured" with result --json). A prose answer is
                             classified "schema violation" (exit code 1).

review and adversarial-review flags:
  --base <ref>               Review <ref>...HEAD instead of the working tree
  --paths a.js,b.js          Narrow the packet
  --include-untracked        Inline untracked file contents

Exit codes:
  0  the job succeeded (or produced output despite a denied tool)
  1  the job failed, was denied, timed out or was cancelled; or an error
  2  usage error
  3  wait gave up at its --timeout; the job keeps running
  4  the waiting process was stopped by a signal; the job keeps running
`;

/** Exit codes. 0 and 1 follow the job's outcome; the others mean it is still running. */
const EXIT = {
  OK: 0,
  FAILED: 1,
  USAGE: 2,
  /** `wait` reached its own timeout; the job keeps running. */
  STILL_RUNNING: 3,
  /** The waiting process was stopped (SIGTERM, SIGINT, SIGHUP); the job keeps running. */
  DETACHED: 4,
};

async function main() {
  const [subcommand, ...rest] = process.argv.slice(2);

  if (!subcommand || subcommand === 'help' || subcommand === '--help') {
    process.stdout.write(USAGE);
    return 0;
  }

  // Hidden: the per-job monitor re-enters here as a detached process, started
  // through `__launch` so that it has no parent but init.
  if (subcommand === '__launch') {
    const [repoKey, jobId] = rest;
    process.stdout.write(`${launchMonitor(repoKey, jobId)}\n`);
    return 0;
  }
  if (subcommand === '__monitor') {
    const [repoKey, jobId] = rest;
    await runMonitor(repoKey, jobId);
    return 0;
  }

  const { flags, positionals } = parseFlags(rest);
  validateFlags(flags);

  if (flags.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  switch (subcommand) {
    case 'doctor':
      return doctor();
    case 'task':
      return runKind('task', flags, positionals);
    case 'review':
      return runKind('review', flags, positionals);
    case 'adversarial-review':
      return runKind('adversarial-review', flags, positionals);
    case 'look':
      return runKind('look', flags, positionals);
    case 'research':
      return runKind('research', flags, positionals);
    case 'survey':
      return runKind('survey', flags, positionals);
    case 'status':
      return status(flags);
    case 'result':
      return showResult(flags, positionals);
    case 'wait':
      return waitCommand(flags, positionals);
    case 'cancel':
      return cancel(flags, positionals);
    case 'prune':
      return prune(flags);
    default:
      throw new UsageError(`unknown command "${subcommand}"`, 'run with --help for usage');
  }
}

function context() {
  const cwd = process.cwd();
  const repoRoot = resolveRepoRoot(cwd);
  return { cwd, repoRoot, repoKey: repoKeyFor(repoRoot ?? cwd) };
}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function resolvePromptText(flags, positionals) {
  if (flags['prompt-stdin']) {
    const text = (await readStdin()).trim();
    if (text === '') throw new UsageError('--prompt-stdin was given but stdin was empty');
    return text;
  }
  const joined = positionals.join(' ').trim();
  if (joined === '') {
    throw new UsageError('a prompt is required', 'pass it as an argument or use --prompt-stdin');
  }
  return joined;
}

/**
 * Free text for review questions and adversarial focus: from stdin with
 * --prompt-stdin (the shell-safe path the commands document), else positionals.
 */
async function optionalText(flags, positionals) {
  if (flags['prompt-stdin']) return resolvePromptText(flags, []);
  return positionals.join(' ').trim();
}

/** The diff packet shared by review and adversarial-review. */
function reviewPacket(flags, ctx) {
  // Outside a repository every git call below would fail and print its own
  // usage text; say what is wrong instead.
  if (!ctx.repoRoot) {
    throw new UsageError(
      'review needs a git repository',
      `${ctx.cwd} is not inside one; run it from the repository whose change you want reviewed`,
    );
  }
  const paths = flags.paths ? flags.paths.split(',').map((p) => p.trim()).filter(Boolean) : [];
  const packetInfo = buildDiffPacket({
    cwd: ctx.repoRoot,
    base: flags.base,
    paths,
    includeUntracked: Boolean(flags['include-untracked']),
  });
  if (packetInfo.empty) {
    throw new UsageError(
      'no changes found to review',
      flags.base
        ? `nothing differs between ${flags.base} and HEAD`
        : 'the working tree is clean; pass --base <ref> to review committed work',
    );
  }
  // Never review a silently truncated diff: a review of part of a change reads
  // like a review of all of it.
  if (packetInfo.truncated) {
    throw new UsageError(
      'the change is too large to review in one packet (over 300 KB)',
      'narrow it with --paths a.js,b.js or review a smaller range with --base <ref>',
    );
  }
  return packetInfo;
}

/** Build the (prompt, tools, schema) triple for each command kind. */
async function buildRequest(kind, flags, positionals, ctx) {
  switch (kind) {
    case 'review': {
      const packetInfo = reviewPacket(flags, ctx);
      const question = await optionalText(flags, positionals);
      const questions = question ? [question] : [];
      const withTools = Boolean(flags['with-tools']);
      return {
        prompt: reviewPrompt({ packet: packetInfo.packet, questions, noTools: !withTools }),
        tools: withTools,
        schemaPath: REVIEW_SCHEMA,
        packet: packetInfo,
      };
    }

    case 'adversarial-review': {
      const packetInfo = reviewPacket(flags, ctx);
      const withTools = Boolean(flags['with-tools']);
      return {
        prompt: adversarialReviewPrompt({ packet: packetInfo.packet, focus: await optionalText(flags, positionals), noTools: !withTools }),
        tools: withTools,
        schemaPath: ADVERSARIAL_SCHEMA,
        packet: packetInfo,
      };
    }

    case 'look': {
      // Positionals are file paths; the question rides on --question so a
      // multi-word question can never be mistaken for a filename.
      const files = validateMediaPaths(positionals);
      const question = flags['prompt-stdin'] ? await resolvePromptText(flags, []) : flags.question ?? null;
      return {
        prompt: lookPrompt({
          files: files.map((file) => file.path),
          question,
          transcriptPath: path.join(ctx.cwd, 'agy-transcript.txt'),
        }),
        // Reading local media requires tool access; there is no read-only lever.
        tools: true,
        schemaPath: null,
        addDirs: [...new Set(files.map((file) => path.dirname(file.path)))],
      };
    }

    case 'research':
      return {
        prompt: researchPrompt({ question: await resolvePromptText(flags, positionals) }),
        tools: true,
        schemaPath: null,
      };

    case 'survey':
      return {
        prompt: surveyPrompt({
          question: await resolvePromptText(flags, positionals),
          repoRoot: ctx.repoRoot ?? ctx.cwd,
        }),
        tools: true,
        schemaPath: null,
      };

    case 'task':
    default:
      // --read-only and --no-tools are deliberately different things.
      // --read-only keeps tool access (an investigation has to read the repo)
      // and asks the model not to modify anything: advisory, not enforced.
      // --no-tools removes tool access entirely: a real boundary, but only
      // useful when the prompt already contains everything needed.
      return {
        prompt: delegatePrompt({
          task: await resolvePromptText(flags, positionals),
          readOnly: Boolean(flags['read-only']),
        }),
        tools: !flags['no-tools'],
        schemaPath: flags.schema !== undefined ? schemaFile(flags.schema, ctx.cwd) : null,
      };
  }
}

/**
 * `task --schema <file>`: resolved against the working directory and checked
 * before a job starts, so a mistyped path cannot spend a run.
 */
function schemaFile(file, cwd) {
  const absolute = path.resolve(cwd, file);
  let text;
  try {
    text = fs.readFileSync(absolute, 'utf8');
  } catch (error) {
    throw new UsageError(`--schema ${file} cannot be read (${error.code ?? error.message})`, 'pass the path of a JSON Schema file');
  }
  try {
    JSON.parse(text);
  } catch {
    throw new UsageError(`--schema ${file} is not valid JSON`, 'pass the path of a JSON Schema file');
  }
  return absolute;
}

const REVIEW_KINDS = new Set(['review', 'adversarial-review']);

/**
 * Choose the model and effort for a run. Reviews default to Carbon 4 high when
 * this account lists it; other commands keep agy's default unless asked.
 */
function selectModel(kind, flags) {
  if (REVIEW_KINDS.has(kind)) {
    const binary = resolveAgyBinary();
    const { models } = binary ? listModels(binary) : { models: [] };
    const choice = resolveReviewModel({ flag: flags.model, models });
    const applied = applyEffort({ model: choice.model, source: choice.source, effort: flags.effort, models });
    return { ...applied, source: choice.source, note: choice.note, fallbackModel: agyDefaultModelId(models) };
  }
  const choice = resolveTaskModel({ flag: flags.model });
  const applied = applyEffort({ model: choice.model, source: choice.source, effort: flags.effort });
  return { ...applied, source: choice.source, note: null, fallbackModel: null };
}

async function runKind(kind, flags, positionals) {
  const ctx = context();
  const request = await buildRequest(kind, flags, positionals, ctx);

  const background = Boolean(flags.background);
  const timeoutMs = flags.timeout ? parseDuration(flags.timeout) : DEFAULT_TIMEOUT_MS;
  const selection = selectModel(kind, flags);

  const spec = {
    repoRoot: ctx.repoRoot,
    cwd: ctx.cwd,
    kind,
    label: flags.label ?? null,
    prompt: request.prompt,
    tools: request.tools,
    // Every job streams, foreground included, so the log grows while agy works
    // and `status` can tell a working job from a hung one. A foreground job run
    // under a caller's own background shell (a long review, say) used to show
    // nothing at all until it ended.
    stream: true,
    model: selection.model,
    modelSource: selection.source,
    modelNote: selection.note,
    fallbackModel: selection.fallbackModel,
    effort: selection.effort,
    resume: flags.resume ?? null,
    schemaPath: request.schemaPath,
    addDirs: [...(flags['add-dir'] ?? []), ...(request.addDirs ?? [])],
    timeoutMs,
  };

  if (flags['dry-run']) {
    const { buildAgyArgs } = await import('./lib/agy.mjs');
    const args = buildAgyArgs({
      prompt: spec.prompt,
      tools: spec.tools,
      stream: spec.stream,
      model: spec.model,
      effort: spec.effort,
      resume: spec.resume,
      schemaPath: spec.schemaPath,
      addDirs: spec.addDirs,
      timeoutMs: spec.timeoutMs,
    });
    const shown = args.map((arg) =>
      arg === spec.prompt ? `<prompt: ${Buffer.byteLength(spec.prompt, 'utf8')} bytes>` : arg,
    );
    process.stdout.write(`${['agy', ...shown].join(' ')}\n`);
    process.stdout.write(`\nmodel: ${spec.model ?? 'agy default'} (${spec.modelSource})\n`);
    if (spec.modelNote) process.stdout.write(`${spec.modelNote}\n`);
    if (request.packet) {
      process.stdout.write(`\npacket sections: ${request.packet.sections.join(', ') || 'none'}\n`);
    }
    return 0;
  }

  // Checked here, before any record exists: the monitor would otherwise hit it
  // and the job would end as a failure with a less useful message.
  assertPromptSize(spec.prompt);

  // From here on a job exists. In the foreground, a signal (the caller's
  // command timeout, Ctrl-C, a closed terminal) only ends the wait, including
  // one that lands while the monitor is still being launched.
  const guard = background ? null : detachGuard();
  let record = createJob(spec);

  if (!flags['force-new']) {
    const duplicate = findDuplicate(record.repoKey, record.fingerprint, { exclude: record.id });
    if (duplicate) {
      guard?.release();
      // Drop the job we just created, index entry included, so it cannot
      // masquerade as a real job.
      discardJob(record);
      process.stdout.write(
        `An identical ${kind} job is already running: ${duplicate.id}\n` +
          `Wait for it with \`wait ${duplicate.id}\`, check it with \`result ${duplicate.id}\`, or pass --force-new to run another.\n`,
      );
      return 0;
    }
    const claim = claimJob(record);
    if (!claim.claimed) {
      guard?.release();
      discardJob(record);
      process.stdout.write(
        `An identical ${kind} job was claimed moments ago${claim.owner?.jobId ? `: ${claim.owner.jobId}` : ''}.\n` +
          `${claim.owner?.jobId ? `Wait for it with \`wait ${claim.owner.jobId}\`, or pass` : 'Pass'} --force-new to run another anyway.\n`,
      );
      return 0;
    }
  }

  if (request.packet) {
    writeFileSecure(jobPaths(record.repoKey, record.id).packet, request.packet.packet);
  }

  // Foreground and background start the job the same way: under its own
  // detached monitor. A foreground run then only waits on the record, so a
  // caller that stops waiting never stops the job.
  try {
    record = await spawnMonitor(record);
  } catch (error) {
    guard?.release();
    throw error;
  }

  if (background) {
    process.stdout.write(
      `Started ${kind} job \`${record.id}\` in the background.\n` +
        `Wait for it with \`wait ${record.id}\` (each call returns within ${Math.round(DEFAULT_WAIT_MS / 1000)}s; repeat while it is still running), ` +
        `check progress with \`status\`, or fetch output with \`result ${record.id}\`.\n`,
    );
    return 0;
  }

  return waitAndReport(record.id, { timeoutMs: null, json: false, guard });
}

/** Exit code for a finished job: 0 for usable output, 1 otherwise. */
function exitCodeFor(record) {
  return isTerminal(record.status) && record.status !== STATUS.SUCCEEDED && record.status !== STATUS.PARTIAL_DENIED
    ? EXIT.FAILED
    : EXIT.OK;
}

/** Print a finished job exactly as `result` does. */
function printFinished(record, { json = false } = {}) {
  const payload = jobResult(record);
  process.stdout.write(json ? `${JSON.stringify(payload, null, 2)}\n` : `${renderResult(payload)}\n`);
}

/** A runnable command line for this companion, e.g. `node "/…/agy-companion.mjs" wait <id>`. */
function selfCommand(...args) {
  const quoted = /["$`\\]/.test(SELF) ? `'${SELF.replace(/'/g, `'\\''`)}'` : `"${SELF}"`;
  return ['node', quoted, ...args].join(' ');
}

function nextCommands(jobId) {
  return {
    wait: selfCommand('wait', jobId),
    result: selfCommand('result', jobId),
    cancel: selfCommand('cancel', jobId),
  };
}

const DETACH_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'];

/** Turn SIGTERM, SIGINT and SIGHUP into "stop waiting" while it is installed. */
function detachGuard() {
  const controller = new AbortController();
  const handlers = DETACH_SIGNALS.map((name) => [name, () => controller.abort(name)]);
  for (const [name, handler] of handlers) process.on(name, handler);
  return {
    signal: controller.signal,
    release: () => {
      for (const [name, handler] of handlers) process.off(name, handler);
    },
  };
}

/**
 * Wait for a job and print its result. If this process is told to stop while
 * waiting, it stops waiting, says how to pick the job up again, and leaves the
 * job alone.
 */
async function waitAndReport(jobId, { timeoutMs, json, guard = detachGuard() }) {
  let outcome;
  try {
    outcome = await waitForJob(jobId, { timeoutMs, signal: guard.signal });
  } finally {
    guard.release();
  }

  switch (outcome.state) {
    case 'terminal':
      printFinished(outcome.record, { json });
      return exitCodeFor(outcome.record);

    case 'settled': {
      // Nobody was running it any more, so it was settled the way `status` and
      // `result` would settle it. The JSON form is exactly what `result --json` prints.
      const { record } = outcome;
      if (!json) {
        process.stdout.write(
          record.settledBy === 'abandoned'
            ? `Job \`${record.id}\` never started: its launch was interrupted before a monitor took it over. Run the request again.\n\n`
            : `The monitor for job \`${record.id}\` exited without finalizing it; settled from its logs.\n\n`,
        );
      }
      printFinished(record, { json });
      return exitCodeFor(record);
    }

    case 'timeout':
      process.stdout.write(
        json
          ? `${JSON.stringify(stillRunningPayload(outcome), null, 2)}\n`
          : `${renderStillRunning(outcome.record, { waitedMs: outcome.waitedMs, logs: logsOf(outcome.record), commands: nextCommands(jobId) })}\n`,
      );
      return EXIT.STILL_RUNNING;

    case 'interrupted': {
      // The caller may already be gone (a closed terminal): a failed write must
      // not turn into a crash report.
      process.stdout.on('error', () => {});
      process.stdout.write(
        json
          ? `${JSON.stringify({ ...stillRunningPayload(outcome), stoppedBy: guard.signal.reason ?? null }, null, 2)}\n`
          : `${renderDetached(outcome.record, { signal: guard.signal.reason, commands: nextCommands(jobId) })}\n`,
      );
      return EXIT.DETACHED;
    }

    case 'missing':
    default:
      throw new UsageError(
        `no job found with id ${jobId}`,
        'ids are indexed globally, so this means the record was pruned or never created',
      );
  }
}

function logsOf(record) {
  const paths = jobPaths(record.repoKey, record.id);
  return { stdout: paths.stdout, stderr: paths.stderr };
}

/** `wait --json` for a job that has not finished: what it is doing and how to pick it up. */
function stillRunningPayload({ record, waitedMs }) {
  const started = Date.parse(record?.startedAt ?? record?.createdAt);
  return {
    stillRunning: true,
    id: record?.id ?? null,
    kind: record?.kind ?? null,
    status: record?.status ?? null,
    waitedMs,
    elapsedMs: Number.isFinite(started) ? Date.now() - started : null,
    logs: record ? logsOf(record) : null,
    commands: record ? nextCommands(record.id) : null,
  };
}

/**
 * `wait <job-id>`: block until the job is terminal and print what `result`
 * prints, or give up at --timeout without touching the job.
 */
async function waitCommand(flags, positionals) {
  const jobId = positionals[0];
  if (!jobId) throw new UsageError('a job id is required', 'run `status` to list job ids');
  assertJobId(jobId);
  if (!loadJob(jobId)) {
    throw new UsageError(
      `no job found with id ${jobId}`,
      'ids are indexed globally, so this means the record was pruned or never created',
    );
  }
  const timeoutMs = flags.timeout !== undefined ? parseDuration(flags.timeout) : DEFAULT_WAIT_MS;
  return waitAndReport(jobId, { timeoutMs, json: Boolean(flags.json) });
}

function status(flags) {
  const ctx = context();
  const records = listJobs({ repoKey: ctx.repoKey, all: Boolean(flags.all) });

  if (flags.json) {
    process.stdout.write(`${JSON.stringify(records, null, 2)}\n`);
    return 0;
  }

  const header = flags.all
    ? 'agy jobs (all repositories)'
    : `agy jobs for ${ctx.repoRoot ?? ctx.cwd}`;
  process.stdout.write(`${header}\n\n${renderStatusTable(records)}\n`);
  return 0;
}

function showResult(flags, positionals) {
  const jobId = positionals[0];
  if (!jobId) throw new UsageError('a job id is required', 'run `status` to list job ids');

  const record = loadJob(jobId);
  if (!record) {
    throw new UsageError(
      `no job found with id ${jobId}`,
      'ids are indexed globally, so this means the record was pruned or never created',
    );
  }

  const settled = reconcile(record);
  if (!isTerminal(settled.status)) {
    process.stdout.write(`Job \`${settled.id}\` is still ${settled.status}. Check back with \`status\`, or wait for it with \`wait ${settled.id}\`.\n`);
    return 0;
  }

  const payload = jobResult(settled);
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return 0;
  }
  process.stdout.write(`${renderResult(payload)}\n`);
  return 0;
}

async function cancel(flags, positionals) {
  const ctx = context();

  if (flags.all) {
    // Running jobs, and finished ones that were settled while agy was still running.
    const running = listJobs({ repoKey: ctx.repoKey }).filter((record) => !isTerminal(record.status) || (record.survivor && survivorOf(record)));
    if (running.length === 0) {
      process.stdout.write('No running jobs to cancel.\n');
      return 0;
    }
    for (const record of running) {
      const outcome = await requestCancel(record.id);
      process.stdout.write(`${record.id}: ${outcome.reason}\n`);
    }
    return 0;
  }

  const jobId = positionals[0];
  if (!jobId) throw new UsageError('a job id is required', 'or pass --all to cancel every running job');
  const outcome = await requestCancel(jobId);
  process.stdout.write(`${outcome.reason}\n`);
  return outcome.ok ? 0 : 1;
}

function prune(flags) {
  const ctx = context();
  const olderThanMs = parseDuration(flags['older-than'] ?? '7d') ?? 7 * 24 * 3600_000;
  const removed = pruneJobs({ repoKey: ctx.repoKey, olderThanMs, all: Boolean(flags.all) });
  process.stdout.write(`Removed ${removed} finished job record(s).\n`);
  return 0;
}

function doctor() {
  const checks = [];
  const binary = resolveAgyBinary();

  checks.push({
    name: 'agy binary',
    ok: Boolean(binary),
    detail: binary ?? 'not found on PATH (install the Antigravity CLI, or set AGY_BIN)',
  });

  if (binary) {
    const version = agyVersion(binary);
    checks.push({
      name: 'agy version',
      ok: Boolean(version),
      detail: version ?? 'could not run `agy --version`',
    });

    const models = agyModels(binary);
    checks.push({
      name: 'models reachable',
      ok: models.length > 0,
      detail: models.length > 0 ? `${models.length} available (${models[0]}…)` : 'no models returned — check authentication',
    });

    const { models: listed } = listModels(binary);
    const review = resolveReviewModel({ models: listed });
    checks.push({
      name: 'review model',
      ok: true,
      detail:
        review.source === 'carbon'
          ? `${review.model} (Carbon 4, the default for reviews)`
          : review.model
            ? `${review.model} (from ${review.source === 'env' ? 'AGY_REVIEW_MODEL' : review.source})`
            : `agy's default — ${review.note}`,
    });
  }

  const ctx = context();
  checks.push({
    name: 'repository',
    // Informational: commands also work outside a repository (review needs one).
    ok: true,
    detail: ctx.repoRoot ? `${ctx.repoRoot} → ${ctx.repoKey}` : `not a git repository; jobs will key on ${ctx.cwd}`,
  });

  let stateOk = true;
  let stateDetail;
  try {
    const probe = jobPaths(ctx.repoKey, newJobId());
    writeFileSecure(probe.record, '{}');
    fs.rmSync(probe.dir, { recursive: true, force: true });
    stateDetail = 'writable';
  } catch (error) {
    stateOk = false;
    stateDetail = `not writable: ${error.message}`;
  }
  checks.push({ name: 'state directory', ok: stateOk, detail: stateDetail });

  const report = { ok: checks.every((check) => check.ok), checks };
  process.stdout.write(`${renderDoctor(report)}\n`);
  return report.ok ? 0 : 1;
}

main()
  .then((code) => {
    process.exitCode = code ?? 0;
  })
  .catch((error) => {
    if (error instanceof UsageError) {
      process.stderr.write(`error: ${error.message}\n`);
      if (error.hint) process.stderr.write(`hint: ${error.hint}\n`);
      process.exitCode = 2;
      return;
    }
    process.stderr.write(`error: ${error?.stack ?? error}\n`);
    process.exitCode = 1;
  });
