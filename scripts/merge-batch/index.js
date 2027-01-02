#!/usr/bin/env node
'use strict';

/**
 * Puts PRs that only miss the full tests into batches and starts one `tests` run per batch. Run by
 * .github/workflows/merge-batch.yml, always from main. It never merges: scripts/merge-ready stamps each PR.
 *   node scripts/merge-batch --tick            start what can start now (only while MERGE_BATCH is on)
 *   node scripts/merge-batch --trial 12,34     test these PRs together; nothing on the PRs changes
 *   node scripts/merge-batch --ended 567       wait until this run is over, then write the event scripts/merge-ready reads
 */

const fs = require('node:fs');
const path = require('node:path');
const { batch: settings, testsWorkflowFile } = require('../merge-ready/config');
const { REPO, run, api, check, openGit } = require('../merge-ready');
const { PREFIX, CONTEXT, enabled, isBatchRun } = require('../merge-ready/batch');
const { collectRuntimeClientServerDeps, collectServerClientRefs, classifyScope } = require('../ci-scope-check');

const ROOT = path.resolve(__dirname, '../..');
const DAY_MS = 24 * 60 * 60 * 1000;

/** PRs tested alone first (their batch was red), then groups of PRs that need the same jobs. */
function plan(waiting, slots, size = settings.size) {
  const alone = waiting.filter((p) => p.alone).map((p) => [p]);
  const groups = [];
  for (const pr of waiting.filter((p) => !p.alone)) {
    const open = groups.find((g) => g.length < size && g[0].area === pr.area);
    if (open) open.push(pr);
    else groups.push([pr]);
  }
  return [...alone, ...groups].slice(0, Math.max(0, slots));
}

/** A PR that clashes with main cannot be tested, so it waits outside the line: inside it, it holds first place for its group for good. */
function clashes(git, base, sha) {
  return git.try('merge-tree', '--write-tree', '--no-messages', base, sha) === null;
}

/** `base` with each PR merged on top. A PR that conflicts with the ones before it is left for a later batch. */
function build(git, base, prs) {
  const included = [];
  let tip = base;
  for (const pr of prs) {
    const tree = git.try('merge-tree', '--write-tree', '--no-messages', tip, pr.sha);
    if (tree === null) continue;
    tip = git('commit-tree', tree.trim(), '-p', tip, '-p', pr.sha, '-m', `Batch: #${pr.number}`).trim();
    included.push(pr);
  }
  return { tip, included };
}

function describePr(pull) {
  const sha = pull.head.sha;
  return { number: pull.number, sha, git: openGit({ number: pull.number, baseRefName: pull.base.ref }) };
}

function setStatus(sha, state, description) {
  api('-X', 'POST', `repos/${REPO}/statuses/${sha}`, '-f', `state=${state}`, '-f', `context=${CONTEXT}`, '-f', `description=${description}`);
}

function launch(prs, { trial }) {
  const { git } = prs[0];
  const { tip, included } = build(git, git('rev-parse', 'origin/main').trim(), prs);
  if (!included.length) return console.log(`Nothing to test: ${prs.map((p) => `#${p.number}`).join(' ')} conflicts with main.`);
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
  const branch = `${PREFIX}${stamp.slice(0, 8)}-${stamp.slice(8)}-${included.map((p) => p.number).join('-')}`;
  git('push', '-q', 'origin', `${tip}:refs/heads/${branch}`);
  run('gh', ['api', '-X', 'POST', `repos/${REPO}/actions/workflows/${testsWorkflowFile}/dispatches`, '-f', `ref=${branch}`]);
  if (!trial) for (const pr of included) setStatus(pr.sha, 'pending', `In batch ${tip}. "ready to merge" has the result.`);
  return console.log(`Started ${branch}`);
}

const workflowFiles = (files) => files.some((f) => f.startsWith('.github/workflows/'));

/** GitHub does not let this job push a changed workflow file, so such a PR needs its own run. */
function refuse(sha) {
  const why = `Changes a workflow file, so it cannot join a batch. Add the ${settings.aloneLabel} label.`;
  const last = api(`repos/${REPO}/commits/${sha}/statuses?per_page=100`).find((s) => s.context === CONTEXT);
  if (last?.description !== why) setStatus(sha, 'pending', why);
}

function areaFinder() {
  const refs = { runtimeDeps: collectRuntimeClientServerDeps(ROOT), ...collectServerClientRefs(ROOT) };
  return (files) => (classifyScope({ files, ...refs }).client === 'full' ? 'client' : 'server');
}

function waitingPr(pull, areaOf, ended) {
  const { answer } = check(pull.number, ended);
  if (!['TESTS_MISSING', 'TESTS_SPLIT'].includes(answer.code)) return null;
  const pr = describePr(pull);
  if (clashes(pr.git, 'origin/main', pr.sha)) {
    console.log(`#${pr.number} clashes with main, so it waits.`);
    return null;
  }
  const files = pr.git('diff', '--name-only', '--no-renames', `origin/main...${pr.sha}`).split('\n').filter(Boolean);
  if (workflowFiles(files)) return refuse(pr.sha);
  return { ...pr, alone: answer.code === 'TESTS_SPLIT', area: areaOf(files) };
}

function findWaiting(ended) {
  const areaOf = areaFinder();
  const pulls = api(`repos/${REPO}/pulls?state=open&base=main&sort=created&direction=asc&per_page=100`);
  // A PR from a fork is outside code: it never joins a batch.
  const ours = pulls.filter((p) => !p.draft && p.head.repo?.full_name === REPO && !p.labels.some((l) => l.name === settings.aloneLabel));
  return ours.flatMap((pull) => {
    try { return waitingPr(pull, areaOf, ended) || []; } catch (err) { console.error(`#${pull.number}`, err.stderr || err); return []; }
  });
}

function runningBatches(ended) {
  const runs = api(`repos/${REPO}/actions/workflows/${testsWorkflowFile}/runs?event=workflow_dispatch&per_page=100`).workflow_runs;
  return runs.filter((r) => isBatchRun(r) && r.status !== 'completed' && r.id !== ended?.id).length;
}

/** Old batch branches, by the date this script put in their name. Nothing else is ever deleted. */
function expired(refs, now = Date.now()) {
  return refs.filter((ref) => {
    const [, y, m, d] = ref.match(/^refs\/heads\/merge-batch\/(\d{4})(\d{2})(\d{2})-\d{6}-[\d-]+$/) || [];
    return y && now - Date.UTC(y, m - 1, d) > settings.keepDays * DAY_MS;
  });
}

/** `ended`: the run whose end started this. GitHub's list can still show it as running. */
function tick(ended) {
  if (!enabled()) return console.log('Batches are off (repository variable MERGE_BATCH).');
  for (const ref of expired(api(`repos/${REPO}/git/matching-refs/heads/${PREFIX}`).map((r) => r.ref))) run('gh', ['api', '-X', 'DELETE', `repos/${REPO}/git/${ref}`]);
  const slots = settings.running - runningBatches(ended);
  if (slots <= 0) return console.log('Enough batches are running. The next one starts when one ends.');
  return plan(findWaiting(ended), slots).forEach((prs) => launch(prs, { trial: false }));
}

function trial(list) {
  const prs = list.split(',').map((n) => api(`repos/${REPO}/pulls/${Number(n)}`)).map((pull) => {
    if (pull.state !== 'open' || pull.base.ref !== 'main' || pull.head.repo?.full_name !== REPO) throw new Error(`#${pull.number} is not an open PR of this repository into main`);
    return describePr(pull);
  });
  launch(prs, { trial: true });
}

/** The last job of a batch reports before its run is over, so wait for that: until then the run has no result. */
function ended(id) {
  let batch = api(`repos/${REPO}/actions/runs/${Number(id)}`);
  for (let tries = 0; batch.status !== 'completed' && tries < 40; tries += 1) {
    run('sleep', ['5']);
    batch = api(`repos/${REPO}/actions/runs/${Number(id)}`);
  }
  if (batch.status !== 'completed' || !isBatchRun(batch)) throw new Error(`Run ${id} is not a finished batch`);
  fs.writeFileSync(path.join(process.env.RUNNER_TEMP, 'ended.json'), JSON.stringify({ repository: { default_branch: 'main' }, workflow_run: batch }));
}

if (require.main === module) {
  if (process.argv[2] === '--trial') trial(process.argv[3]);
  else if (process.argv[2] === '--ended') ended(process.argv[3]);
  else tick(JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')).workflow_run);
}

module.exports = { plan, build, clashes, expired };
