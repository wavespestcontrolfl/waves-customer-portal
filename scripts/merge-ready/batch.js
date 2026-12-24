'use strict';

/**
 * Several PRs can share one full `tests` run (scripts/merge-batch, docs/merge-lock.md). A batch is `main` with each
 * PR's final commit merged on top, one after the other. Its run counts for a PR only when git proves that.
 * `MERGE_BATCH` is the repository variable that switches this on; any value but `on` is off.
 */

const { isCleanMerge } = require('./carry-over');

const PREFIX = 'merge-batch/';
const CONTEXT = 'batch tests'; // the status on a PR's commit that names its newest batch
const LIST_LAG_MS = 10 * 60 * 1000; // a run just asked for is not listed at once

const enabled = () => process.env.MERGE_BATCH === 'on';
const isBatchRun = (run) => run?.event === 'workflow_dispatch' && Boolean(run.head_branch?.startsWith(PREFIX));

/** The PR commits inside a batch, or null when it holds anything git would not have produced from them. */
function members(git, tip, base) {
  const heads = [];
  let at = tip;
  while (git.try('merge-base', '--is-ancestor', at, base) === null) {
    const parents = git('rev-list', '--parents', '-n', '1', at).trim().split(' ').slice(1);
    if (parents.length !== 2 || !isCleanMerge(git, at, parents)) return null;
    heads.unshift(parents[1]);
    at = parents[0];
  }
  return heads;
}

/** A red batch of several does not say whose fault it is: each PR is then tested alone. */
function asRunOf(run, size) {
  return run.conclusion === 'failure' && size > 1 ? { ...run, conclusion: 'split' } : run;
}

/** The run of this commit's newest batch, in the shape of the PR's own runs. */
function batchRuns({ sha, git, api, repo, fetchRuns, eventRun }) {
  if (!enabled()) return [];
  const status = api(`repos/${repo}/commits/${sha}/statuses?per_page=100`).find((s) => s.context === CONTEXT);
  const tip = status?.description.match(/\b[0-9a-f]{40}\b/)?.[0];
  if (!tip || git.try('fetch', '-q', '--no-write-fetch-head', 'origin', tip) === null) return [];
  const heads = members(git, tip, git.base);
  if (!heads?.includes(sha)) return [];
  const runs = fetchRuns(tip, eventRun, 'workflow_dispatch');
  if (runs.length) return runs.filter((r) => r.conclusion !== 'cancelled').map((r) => asRunOf(r, heads.length));
  const justAsked = Date.now() - new Date(status.created_at) < LIST_LAG_MS;
  return justAsked ? [{ status: 'queued', conclusion: null, run_number: 0, created_at: status.created_at, updated_at: status.created_at }] : [];
}

module.exports = { PREFIX, CONTEXT, enabled, isBatchRun, members, batchRuns };
