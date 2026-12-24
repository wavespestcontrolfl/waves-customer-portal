'use strict';

/**
 * What did Codex say about the PR's final commit? Pure: takes the GraphQL pull request, touches nothing.
 * Same answers as ~/.claude/bin/codex-status on Adam's Mac (CLEAN, STALE, FINDINGS ...); keep the two in step.
 * One difference: a later clean verdict settles an older note nobody pressed Resolve on. 17 of 260 merges
 * looked like that on 2026-12-23: fixed, answered, passed by Codex, never resolved.
 */

const CODEX_LOGIN = /^chatgpt-codex-connector(\[bot\])?$/;
const CLEAN_COMMENT = /^(<!--[^>]*-->\s*)?Codex Review: Didn't find any major issues/;
const NO_REVIEW_REPLY = /usage limits|Something went wrong/;

const byCodex = (node) => node?.author?.__typename === 'Bot' && CODEX_LOGIN.test(node.author.login || '');
const latest = (times) => times.filter(Boolean).sort().pop() || '';

function threadInfo(thread, head) {
  const first = thread.comments.nodes[0];
  return {
    path: thread.path || '?',
    commit: first.originalCommit?.oid || '',
    severity: (first.body || '').match(/P([0-3]) Badge/)?.[1] ?? '1', // unreadable counts as P1
    resolved: thread.isResolved,
    outdated: thread.isOutdated,
    onHead: first.originalCommit?.oid === head,
    createdAt: first.createdAt,
  };
}

/** Codex says "passed" in two places: a comment naming the commit, and a record inside its summary comment. */
function cleanVerdict(comment) {
  const named = CLEAN_COMMENT.test(comment.body) && comment.body.match(/Reviewed commit:\*\* `([0-9a-f]{7,40})`/)?.[1];
  if (named) return [{ at: comment.createdAt, sha: named }];
  const record = comment.body.match(/<!-- codex-review-state:v1 (\{.*\}) -->/)?.[1];
  const review = record && JSON.parse(record).code_review;
  const passed = review?.status === 'completed' && review.has_any_findings === false && /^[0-9a-f]{40}$/.test(review.commit_sha);
  if (!passed) return [];
  return [{ at: comment.lastEditedAt || comment.createdAt, sha: review.commit_sha }];
}

function pickStatus(s) {
  if (s.cleanOnHead && !s.open.length) return 'CLEAN';
  if (s.reviewOnHead && s.landed < s.expected) return 'DELIVERING';
  if (s.tagAt > s.verdictAt) return s.limitAt >= s.tagAt ? 'LIMITED' : 'PENDING';
  if (s.open.length) return 'FINDINGS';
  if (s.reviewOnHead) return 'FINDINGS';
  return s.verdictAt ? 'STALE' : 'NEEDS_TAG';
}

function readReview(pr) {
  const head = pr.headRefOid;
  const comments = pr.comments.nodes.filter(byCodex);
  const reviews = pr.reviews.nodes.filter(byCodex);
  const threads = pr.reviewThreads.nodes.filter((t) => byCodex(t.comments.nodes[0])).map((t) => threadInfo(t, head));
  const tagAt = latest(pr.comments.nodes.filter((c) => !byCodex(c) && /@codex/.test(c.body)).map((c) => c.createdAt));
  const passes = comments.flatMap(cleanVerdict).sort((a, b) => a.at.localeCompare(b.at));
  const lastReview = reviews.at(-1);
  // A review with notes after the pass takes the pass back, resolved or not, until Codex passes it again.
  const clean = passes.at(-1)?.at >= (lastReview?.submittedAt || '') ? passes.at(-1) : null;
  const facts = {
    open: threads.filter((t) => !t.resolved && !t.outdated && t.createdAt > (clean?.at || '')),
    cleanOnHead: Boolean(clean && head.startsWith(clean.sha)),
    reviewOnHead: lastReview?.commit?.oid === head,
    landed: threads.filter((t) => lastReview && t.createdAt >= lastReview.submittedAt).length,
    expected: lastReview?.comments.totalCount || 0,
    tagAt,
    limitAt: latest(comments.filter((c) => NO_REVIEW_REPLY.test(c.body)).map((c) => c.createdAt)),
    verdictAt: latest([lastReview?.submittedAt, passes.at(-1)?.at]),
  };
  return { status: pickStatus(facts), open: facts.open, threads, reviews, passes, clean };
}

module.exports = { readReview, byCodex, latest };
