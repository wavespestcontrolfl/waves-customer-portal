#!/usr/bin/env node
'use strict';
/**
 * Finds the tests that failed by chance in CI. Read-only.
 *
 *   node scripts/ci-flakes.js [days, default 8]
 *
 * A failure counts as chance when the same commit passed the same job on another try, or when a test failed on main and
 * not in the main runs before and after it. A batch (docs/merge-lock.md) is a new commit each time, so there it is the
 * PR commits inside that must have passed the job in another batch. The rules for fixing what it finds are in docs/ci-flakes.md.
 */
const { execFile } = require('node:child_process');

const REPO = 'repos/wavespestcontrolfl/waves-customer-portal';
const HOUR = 60 * 60 * 1000;
const WINDOW_HOURS = 6; // GitHub lists at most 1,000 runs for one search
const AT_ONCE = 16;
const EXAMPLES = 3;
const FAILED = new Set(['failure', 'timed_out']);
const TORN_DOWN = /after the Jest environment has been torn down\. From (\S+\.test\.\w+)/;

const gh = (path) => new Promise((resolve, reject) => {
  execFile('gh', ['api', path], { maxBuffer: 1 << 28 }, (error, stdout, stderr) => (error ? reject(new Error(stderr.trim() || error.message)) : resolve(stdout)));
});

async function inParallel(items, work) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    while (next < items.length) { const i = next; next += 1; out[i] = await work(items[i]); }
  }));
  return out.flat();
}

async function pages(path, key) {
  const rows = [];
  for (let page = 1; ; page += 1) {
    const batch = JSON.parse(await gh(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`))[key];
    rows.push(...batch);
    if (batch.length < 100) return rows;
  }
}

function windows(days, now = Date.now()) {
  const stamp = (ms) => `${new Date(ms).toISOString().slice(0, 19)}Z`;
  return Array.from({ length: Math.ceil((days * 24) / WINDOW_HOURS) }, (_, i) => {
    const end = now - i * WINDOW_HOURS * HOUR;
    return `${stamp(end - WINDOW_HOURS * HOUR)}..${stamp(end - 1000)}`;
  });
}

const cleanLines = (log) => log.split('\n').map((line) => line.replace(/^\ufeff?\d{4}-\d\d-\d\dT[\d:.]+Z /, '').replace(/\x1b\[[0-9;]*m/g, ''));
const testFile = (name) => name.replace(/^\.?\/?(?:server|client)\//, '');

// The failed tests a log names: Jest's "FAIL file" then "● test", Vitest's "FAIL file > test".
function failuresIn(log) {
  const lines = cleanLines(log);
  const found = new Map();
  const add = (file, test, at) => {
    const key = `${file}\n${test}`;
    if (!found.has(key)) found.set(key, { file, test, error: lines.slice(at + 1, at + 14).map((line) => line.trim()).filter(Boolean).slice(0, 4).join(' / ').slice(0, 300) });
  };
  let file = null;
  lines.forEach((line, i) => {
    const fail = line.match(/^\s*(?:##\[error\]\s*)?FAIL\s+(?:\|[^|]*\|\s*)?(\S+\.(?:test|spec)\.\w+)(?:\s+>\s+(.*))?/);
    if (fail) { file = testFile(fail[1]); if (fail[2]) add(file, fail[2].trim(), i); return; }
    const jest = line.match(/^\s*(?:##\[error\]\s*)?● (.*)/);
    if (jest && file && !/^(?:Console|Cannot log|Validation)/.test(jest[1])) add(file, jest[1].trim(), i);
  });
  return [...found.values(), ...(found.size ? [] : unnamedFailure(lines))];
}

// Every test green and the job still red: work a suite left running loaded a file after the suite had ended.
function unnamedFailure(lines) {
  const torn = lines.map((line) => line.match(TORN_DOWN)).find(Boolean);
  if (torn) return [{ file: testFile(torn[1]), test: '(no test failed: work still running after the suite ended)', error: torn[0] }];
  const error = lines.find((line) => line.startsWith('##[error]')) || 'no error line';
  return [{ file: '(no test named)', test: error.slice(0, 120), error }];
}

const label = (job) => job.name.replace(/ \(\d+\)$/, '');

const prsIn = (run) => (run.head_branch?.startsWith('merge-batch/') ? run.head_branch.split('-').slice(3) : []);

// The commits a run tested: its own, or for a batch those of its PRs. Each PR is one merge commit on top of main.
async function testedCommits(run) {
  const tested = [];
  let sha = run.head_sha;
  for (const _pr of prsIn(run)) {
    const { parents } = JSON.parse(await gh(`${REPO}/commits/${sha}`));
    tested.push(parents[1].sha);
    sha = parents[0].sha;
  }
  return tested;
}

// Only the batches that share a PR with one that failed.
async function batchCommits(runs) {
  const batches = runs.filter((run) => prsIn(run).length);
  const failed = new Set(batches.filter((run) => run.conclusion === 'failure' || run.run_attempt > 1).flatMap(prsIn));
  return new Map(await inParallel(batches.filter((run) => prsIn(run).some((pr) => failed.has(pr))), async (run) => [[run.id, await testedCommits(run)]]));
}

function chanceJobs(runs, jobsOf, inBatch = new Map()) {
  const commits = (run) => (inBatch.get(run.id) || [run.head_sha]).map((sha) => `${sha} ${run.event}`);
  const passed = new Set();
  for (const run of runs) for (const job of jobsOf.get(run.id) || []) if (job.conclusion === 'success') commits(run).forEach((commit) => passed.add(`${commit} ${job.name}`));
  const wholeRunPassed = new Set(runs.filter((run) => run.conclusion === 'success').flatMap(commits));
  const main = runs.filter((run) => run.event === 'push' && run.head_branch === 'main' && ['success', 'failure'].includes(run.conclusion))
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
  const chance = [];
  const onMain = [];
  for (const run of runs) for (const job of (jobsOf.get(run.id) || []).filter((row) => FAILED.has(row.conclusion))) {
    const entry = { run, job };
    if (commits(run).every((commit) => passed.has(`${commit} ${job.name}`) || wholeRunPassed.has(commit))) chance.push(entry);
    else if (main.includes(run)) onMain.push({ ...entry, before: main[main.indexOf(run) - 1], next: main[main.indexOf(run) + 1] });
  }
  return { chance, onMain };
}

async function readFailures({ run, job, before, next }) {
  let log;
  try { log = await gh(`${REPO}/actions/jobs/${job.id}/logs`); } catch { return []; } // GitHub deletes old logs
  return failuresIn(log).map((failure) => ({ ...failure, run, before, next, job: label(job), jobId: job.id, when: run.created_at.slice(0, 16) }));
}

// On main a failure is chance only when the runs before and after it do not have it: a real break stays until it is fixed.
function onceOnMain(rows) {
  const failedIn = new Set(rows.map((row) => `${row.run.id} ${row.file} ${row.test}`));
  const alsoIn = (row, run) => run && failedIn.has(`${run.id} ${row.file} ${row.test}`);
  return rows.filter((row) => row.next && !alsoIn(row, row.next) && !alsoIn(row, row.before));
}

function report(rows) {
  const files = new Map();
  for (const row of rows) files.set(row.file, [...(files.get(row.file) || []), row]);
  const lines = [];
  for (const [file, hits] of [...files].sort((a, b) => b[1].length - a[1].length)) {
    lines.push('', `${file}: ${new Set(hits.map((hit) => hit.jobId)).size} failed job(s), last ${hits.map((hit) => hit.when).sort().at(-1)}Z, in ${[...new Set(hits.map((hit) => hit.job))].join(', ')}`);
    const tests = new Map();
    for (const hit of hits) tests.set(hit.test, [...(tests.get(hit.test) || []), hit]);
    for (const [test, same] of [...tests].sort((a, b) => b[1].length - a[1].length).slice(0, EXAMPLES)) {
      lines.push(`  ${same.length}x ${test}`, `     job ${same.at(-1).jobId}: ${same.at(-1).error}`);
    }
    if (tests.size > EXAMPLES) lines.push(`  and ${tests.size - EXAMPLES} more`);
  }
  return lines.join('\n');
}

async function main() {
  const days = Number(process.argv[2] || 8);
  if (!(days > 0 && days <= 90)) throw new Error('Give a number of days from 1 to 90.');
  const runs = await inParallel(windows(days), (window) => pages(`${REPO}/actions/workflows/tests.yml/runs?created=${window}`, 'workflow_runs'));
  const suspects = runs.filter((run) => run.run_attempt > 1 || run.conclusion === 'failure');
  const jobsOf = new Map(await inParallel(suspects, async (run) => [[run.id, await pages(`${REPO}/actions/runs/${run.id}/jobs?filter=all`, 'jobs')]]));
  const { chance, onMain } = chanceJobs(runs, jobsOf, await batchCommits(runs));
  const [again, main_] = [await inParallel(chance, readFailures), await inParallel(onMain, readFailures)];
  const rows = [...again, ...onceOnMain(main_)];
  console.log(`${runs.length} test runs in ${days} days. ${chance.length} failed job(s) passed on another try of the same code; ${onceOnMain(main_).length} test failure(s) on main were in one run only.`);
  console.log(rows.length ? report(rows) : 'No test failed by chance.');
}

module.exports = { failuresIn, onceOnMain, chanceJobs, windows };
if (require.main === module) main().catch((error) => { console.error(error.message); process.exitCode = 1; });
