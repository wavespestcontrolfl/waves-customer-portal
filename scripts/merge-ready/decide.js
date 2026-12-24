'use strict';

const config = require('./config');
const { readReview } = require('./review');
const { carriesOver } = require('./carry-over');

const MAX_DESCRIPTION = 140; // GitHub refuses a longer one
const say = (state, code, text) => ({ state, code, description: text.slice(0, MAX_DESCRIPTION) });

const TWIN_MS = 60 * 1000;

const startedAt = (run) => run.run_started_at || run.created_at; // a re-run keeps its number but starts anew

/**
 * The newest run decides. One exception: two requests at the same moment leave a finished run beside a cancelled
 * newer one (#10661), so a cancelled run gives way to its twin.
 */
function readTests(runs) {
  const started = runs.filter((r) => r.conclusion !== 'skipped')
    .sort((a, b) => startedAt(a).localeCompare(startedAt(b)) || a.run_number - b.run_number);
  const newest = started.pop();
  const twin = newest?.conclusion === 'cancelled' && started.filter((r) => r.conclusion !== 'cancelled'
    && Math.abs(new Date(r.created_at) - new Date(newest.created_at)) < TWIN_MS).pop();
  const run = twin || newest;
  if (!run) return say('pending', 'TESTS_MISSING', 'Full tests have not run on this commit. Add or remove the run-ci label.');
  if (run.status !== 'completed') return say('pending', 'TESTS_RUNNING', 'Full tests are still running.');
  if (run.conclusion === 'success') return null;
  if (run.conclusion === 'split') return say('pending', 'TESTS_SPLIT', 'The batch with this PR failed. Next this PR is tested alone.');
  if (run.conclusion === 'cancelled') return say('failure', 'TESTS_CANCELLED', 'Full tests were cancelled. Add or remove the run-ci label to run them again.');
  return say('failure', 'TESTS_RED', 'Full tests failed on this commit. Fix them, then add or remove the run-ci label.');
}

const REVIEW_TEXT = {
  DELIVERING: ['pending', 'Codex is still posting its notes.'],
  PENDING: ['pending', 'Codex is reviewing this PR.'],
  LIMITED: ['pending', 'Codex could not review (usage limit or error). Comment "@codex review" again later.'],
  NEEDS_TAG: ['pending', 'Codex has not reviewed this PR. Comment "@codex review".'],
  FINDINGS: ['failure', 'Codex left open notes. Fix them, push, comment "@codex review".'],
};

function readCodex(pr, git) {
  const review = readReview(pr);
  if (review.status === 'CLEAN') return { status: 'CLEAN' };
  if (review.status !== 'STALE') {
    const [state, text] = REVIEW_TEXT[review.status];
    const settled = review.open.length && review.open.every((t) => !t.onHead);
    const fixed = `Older Codex notes are still open (${review.open.length}). If fixed, resolve them, then comment /ready.`;
    return { problem: say(state, review.status, review.status === 'FINDINGS' && settled ? fixed : text) };
  }
  const carried = carriesOver({
    review,
    reviewsComplete: !pr.reviews.pageInfo.hasPreviousPage,
    head: pr.headRefOid,
    base: git.base,
    git,
    tail: config.tail,
  });
  if (carried.ok) return { status: carried.status };
  return { problem: say('failure', 'STALE', `Codex has not passed the final commit: ${carried.why}. Comment "@codex review".`) };
}

function decide({ pr, runs, git, carried = false }) {
  const tests = readTests(runs);
  const excused = pr.labels.nodes.some((l) => l.name === config.exceptionLabel);
  const codex = excused ? { status: 'OWNER_EXCEPTION' } : readCodex(pr, git);
  const problem = codex.problem || tests;
  if (problem) return problem;
  const where = carried ? 'before an automatic merge of main' : 'on this commit';
  return say('success', codex.status, excused
    ? `Full tests passed ${where}. Review skipped by the owner-exception label.`
    : `Codex passed, and the full tests passed ${where}.`);
}

module.exports = { decide };
