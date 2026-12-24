#!/usr/bin/env node
'use strict';

/**
 * Stamps "ready to merge" on a PR's final commit. Run by .github/workflows/merge-ready.yml, always from main.
 *   node scripts/merge-ready <pr>            print the answer
 *   node scripts/merge-ready --post          read the GitHub event, post the answer as a commit status
 */

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const config = require('./config');
const { testedCommit } = require('./carry-over');
const { decide } = require('./decide');
const { byCodex, latest } = require('./review');
const { enabled, isBatchRun, members, batchRuns } = require('./batch');

const REPO = process.env.GITHUB_REPOSITORY || 'wavespestcontrolfl/waves-customer-portal';
const AUTHOR = 'author{__typename login}';
const QUERY = `query($owner:String!,$name:String!,$pr:Int!,$endCursor:String){repository(owner:$owner,name:$name){pullRequest(number:$pr){
  number state baseRefName headRefOid mergedAt labels(first:50){nodes{name}}
  early:comments(first:100){nodes{id createdAt lastEditedAt body ${AUTHOR}}}
  comments(last:100){nodes{id createdAt lastEditedAt body ${AUTHOR}}}
  reviews(last:100){pageInfo{hasPreviousPage} nodes{submittedAt commit{oid} comments{totalCount} ${AUTHOR}}}
  reviewThreads(first:100,after:$endCursor){pageInfo{hasNextPage endCursor} nodes{isResolved isOutdated path
    comments(first:1){nodes{createdAt body ${AUTHOR} originalCommit{oid}}}}}}}}`;
const OPEN_QUERY = `query($owner:String!,$name:String!,$main:String!,$stamp:String!){repository(owner:$owner,name:$name){
  pullRequests(states:OPEN,baseRefName:$main,first:100,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{
    headRefOid commits(last:1){nodes{commit{parents(first:2){nodes{oid}} status{context(name:$stamp){state}}}}}}}}}`;

const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
const api = (...args) => JSON.parse(run('gh', ['api', ...args]));

function fetchPr(number) {
  const [owner, name] = REPO.split('/');
  const pages = api('graphql', '--paginate', '--slurp', '-f', `query=${QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `pr=${number}`);
  const pulls = pages.map((p) => p.data.repository.pullRequest);
  // Codex edits its first comment in place, so on a long PR the newest 100 alone would miss it.
  const comments = [...new Map([...pulls[0].early.nodes, ...pulls[0].comments.nodes].map((c) => [c.id, c])).values()];
  return { ...pulls[0], comments: { nodes: comments }, reviewThreads: { nodes: pulls.flatMap((p) => p.reviewThreads.nodes) } };
}

/** The list can lag a few seconds behind the event that says a run started or finished, so add the event's own run. */
function fetchRuns(sha, eventRun, startedBy = 'pull_request') {
  const runs = api(`repos/${REPO}/actions/workflows/${config.testsWorkflowFile}/runs?event=${startedBy}&per_page=100&head_sha=${sha}`).workflow_runs;
  if (eventRun?.head_sha !== sha) return runs;
  const listed = runs.find((r) => r.id === eventRun.id);
  const attempt = listed?.run_attempt ?? 0;
  const eventIsNewer = eventRun.run_attempt > attempt || (eventRun.run_attempt === attempt && eventRun.status === 'completed');
  return eventIsNewer ? [...runs.filter((r) => r !== listed), eventRun] : runs;
}

function plainGit() {
  const git = (...args) => run('git', args);
  git.try = (...args) => { try { return git(...args); } catch { return null; } };
  return git;
}

function openGit(pr) {
  const git = plainGit();
  const ref = `refs/merge-ready/${pr.number}`;
  git('fetch', '-q', '--no-write-fetch-head', 'origin', `+refs/pull/${pr.number}/head:${ref}/head`, `+refs/heads/${pr.baseRefName}:${ref}/base`);
  git.base = git('rev-parse', `${ref}/base`).trim();
  return git;
}

/** When something last happened that starts this PR's own check (the triggers in merge-ready.yml). */
function lastEvent(pr, runs) {
  const comments = pr.comments.nodes.filter((c) => byCodex(c) || c.body.startsWith('/ready'));
  return latest([...runs.map((r) => r.updated_at), ...comments.map((c) => c.lastEditedAt || c.createdAt)]);
}

function check(number, finished) {
  const pr = fetchPr(number);
  const git = openGit(pr);
  const runsOf = (sha) => [...fetchRuns(sha, finished), ...batchRuns({ sha, git, api, repo: REPO, fetchRuns, eventRun: finished })];
  const { sha: tested, runs, carried } = testedCommit({ git, head: pr.headRefOid, base: git.base, runsOf });
  return { pr, answer: { ...decide({ pr, runs, git, carried }), tested, lastEvent: lastEvent(pr, runs) } };
}

function post(sha, { state, description }) {
  const { GITHUB_SERVER_URL: server, GITHUB_RUN_ID: id } = process.env;
  api('-X', 'POST', `repos/${REPO}/statuses/${sha}`, '-f', `state=${state}`, '-f', `description=${description}`,
    '-f', `context=${config.statusContext}`, '-f', `target_url=${server}/${REPO}/actions/runs/${id}`);
}

/** The commit this event is about, the open PRs into main that end on it, and the final commits of those that moved on from it. */
function subject(event) {
  const sha = event.workflow_run?.head_sha || api(`repos/${REPO}/pulls/${event.issue.number}`).head.sha;
  const pulls = api(`repos/${REPO}/commits/${sha}/pulls?per_page=100`);
  const open = pulls.filter((p) => p.state === 'open' && p.base.ref === event.repository.default_branch);
  const later = new Set(open.map((p) => p.head.sha).filter((head) => head !== sha));
  return { sha, numbers: open.filter((p) => p.head.sha === sha).map((p) => p.number), later };
}

/** A finished batch is about every PR in it. */
function subjects(event) {
  if (!isBatchRun(event.workflow_run)) return [subject(event)];
  if (!enabled()) return []; // a trial
  const git = plainGit();
  git('fetch', '-q', '--no-write-fetch-head', 'origin', event.workflow_run.head_sha);
  const heads = members(git, event.workflow_run.head_sha, `origin/${event.repository.default_branch}`) || [];
  return heads.map((sha) => subject({ ...event, workflow_run: { head_sha: sha } }));
}

function answerFor(number, sha, eventRun) {
  try {
    const { pr, answer } = check(number, eventRun);
    console.log(`#${number} ${sha.slice(0, 9)} ${answer.state} ${answer.code}: ${answer.description}`);
    return pr.headRefOid === sha ? answer : null; // a newer commit gets its own check
  } catch (err) {
    console.error(err.stderr || err);
    process.exitCode = 1;
    // An old "ready" must not outlive a check that broke.
    return { state: 'error', description: 'The merge check itself broke. Comment /ready to try again.' };
  }
}

function answerOn({ sha, numbers }, eventRun) {
  const answers = numbers.map((n) => answerFor(n, sha, eventRun)).filter(Boolean);
  // The status belongs to the commit, so when two PRs share one, a refusal of either holds both.
  return answers.find((a) => a.state !== 'success') || answers[0];
}

/** Final commits of open PRs into main that have green tests, or merge main into a commit that has, and no green stamp yet. */
function unstamped(main) {
  const [owner, name] = REPO.split('/');
  const runs = api(`repos/${REPO}/actions/workflows/${config.testsWorkflowFile}/runs?event=pull_request&status=success&per_page=100`).workflow_runs;
  const green = new Set(runs.map((r) => r.head_sha));
  const pulls = api('graphql', '-f', `query=${OPEN_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `main=${main}`, '-f', `stamp=${config.statusContext}`)
    .data.repository.pullRequests.nodes;
  const mergedFrom = (p) => { const { nodes } = p.commits.nodes[0].commit.parents; return nodes.length === 2 && nodes[0].oid; };
  const waiting = pulls.filter((p) => (green.has(p.headRefOid) || green.has(mergedFrom(p))) && p.commits.nodes[0].commit.status?.context?.state !== 'SUCCESS');
  return new Set(waiting.map((p) => p.headRefOid));
}

const BY_ANOTHER = " Stamped by another PR's check.";

/** The newest stamp this PR's own check gave its commit. */
const ownStamp = (sha) => api(`repos/${REPO}/commits/${sha}/statuses?per_page=100`)
  .find((s) => s.context === config.statusContext && !s.description.endsWith(BY_ANOTHER));

/**
 * On a full night a PR's own check waits 45 minutes for a machine, while some PR's check runs every minute. So each
 * check also stamps the other PRs that are ready, in place of a check that still waits. When that PR's own check has
 * answered since the last event, its answer stands: it can know of a test run the list does not show yet. A "no" that
 * comes in the same moment as this pass is put back.
 */
function stampOthers(event, done) {
  for (const sha of unstamped(event.repository.default_branch)) {
    if (done.includes(sha)) continue;
    const answer = answerOn(subject({ ...event, workflow_run: { head_sha: sha } }));
    if (answer?.state !== 'success') continue;
    const before = ownStamp(sha);
    if (before?.created_at >= answer.lastEvent) continue;
    post(sha, { ...answer, description: answer.description + BY_ANOTHER });
    const after = ownStamp(sha);
    if (after && after.id !== before?.id && after.state !== 'success') post(sha, after);
  }
}

/** A run on an earlier commit also answers for a final commit that carries its result, so a re-run takes back that stamp too. */
function stampCarried(event, { sha, later }) {
  if (!event.workflow_run) return;
  for (const head of later) {
    const answer = answerOn(subject({ ...event, workflow_run: { head_sha: head } }), event.workflow_run);
    if (answer && (answer.tested === sha || answer.state === 'error')) post(head, answer);
  }
}

function postAll() {
  const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const own = subjects(event);
  for (const one of own) {
    const answer = answerOn(one, event.workflow_run);
    if (answer) post(one.sha, answer);
    stampCarried(event, one);
  }
  stampOthers(event, own.map((one) => one.sha));
}

if (require.main === module) {
  if (process.argv[2] === '--post') postAll();
  else console.log(check(Number(process.argv[2])).answer);
}

module.exports = { REPO, run, api, check, openGit };
