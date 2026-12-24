'use strict';

// Every setting of the merge lock in one place. See docs/merge-lock.md.
module.exports = {
  // The name GitHub's rule on main asks for. Renaming it blocks every merge until the rule changes too.
  statusContext: 'ready to merge',
  testsWorkflowFile: 'tests.yml',
  // Adam's own exception, for example while Codex is down. Skips the review, never the tests.
  exceptionLabel: 'owner-exception',
  // Small-fix rule (owner 2026-12-02): after a review with no P0/P1, a fix this small needs no new review.
  // maxLines 0 turns the rule off.
  tail: { maxLines: 40, smallPrLines: 400 },
  // Batches (scripts/merge-batch). Sizes come from replaying 1,942 PR runs of 2026-12-18 to 24, of which 19.5% failed:
  // up to 4 similar PRs, then each alone after a red run, was the best mix. Bigger ones made the slowest PRs wait longer.
  batch: { size: 4, running: 3, keepDays: 3, aloneLabel: 'tests-alone' },
};
