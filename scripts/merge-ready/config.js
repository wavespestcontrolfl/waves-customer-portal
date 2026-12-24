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
};
