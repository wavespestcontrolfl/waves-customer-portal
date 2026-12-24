'use strict';

/**
 * What did Codex say about the PR's final commit? Pure: takes the GraphQL pull request, touches nothing.
 * Same answers as ~/.claude/bin/codex-status on Adam's Mac (CLEAN, STALE, FINDINGS ...); keep the two in step.
 * One difference: a later clean verdict settles an older note nobody pressed Resolve on. 17 of 260 merges
 * looked like that on 2026-12-23: fixed, answered, passed by Codex, never resolved.
 */

const CODEX_LOGIN = /^chatgpt-codex-connector(\[bot\])?$/;
const CLEAN_COMMENT = /^(<!--[^>]*-->\s*)?Codex Review: Didn't find any major issues/;
const SUMMARY_COMMENT = /codex-pull-request-review-summary/;
const NO_REVIEW_REPLY = /usage limits|Something went wrong/;

const byCodex = (node) => node?.author?.__typename === 'Bot' && CODEX_LOGIN.test(node.author.login || '');
const latest = (times) => times.filter(Boolean).sort().pop() || '';
const seconds = (iso) => iso.replace(/\.\d+Z$/, 'Z');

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

// A clean comment that names no commit counts for the head only if it answers the last request
// and nothing was pushed after that request.
function cleanComments(comments, { head, headAt, tagAt }) {
  return comments.filter((c) => CLEAN_COMMENT.test(c.body)).map((c) => {
    const named = c.body.match(/Reviewed commit:\*\* `([0-9a-f]+)`/)?.[1];
    const answersHead = tagAt && headAt && c.createdAt > tagAt && headAt <= tagAt;
    return { at: c.createdAt, sha: named || (answersHead ? head : '') };
  }).filter((c) => c.sha);
}

// The summary comment is edited in place. A finished row is clean only once Codex has also added its thumbs up.
function cleanSummaryRows(comments, reviews, thumbAt) {
  const rows = comments.filter((c) => SUMMARY_COMMENT.test(c.body)).flatMap((c) => c.body.split('\n'));
  return rows.flatMap((row) => {
    const m = row.match(/Completed\*\*[^|]*datetime="([0-9T:.-]+Z?)"[^|]*\| `([0-9a-f]{7,40})` \|/);
    if (!m) return [];
    const at = seconds(m[1]);
    const hasReview = reviews.some((r) => (r.commit?.oid || '').startsWith(m[2]));
    return !hasReview && thumbAt >= `${at.slice(0, 17)}00Z` ? [{ at, sha: m[2] }] : [];
  });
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
  const thumbAt = latest(pr.reactions.nodes.filter((r) => CODEX_LOGIN.test(r.user?.login || '')).map((r) => r.createdAt));
  const headAt = pr.commits.nodes[0]?.commit.committedDate || '';
  const clean = [...cleanComments(comments, { head, headAt, tagAt }), ...cleanSummaryRows(comments, reviews, thumbAt)]
    .sort((a, b) => a.at.localeCompare(b.at)).pop();
  const lastReview = reviews.at(-1);
  const facts = {
    open: threads.filter((t) => !t.resolved && !t.outdated && t.createdAt > (clean?.at || '')),
    cleanOnHead: Boolean(clean && head.startsWith(clean.sha)),
    reviewOnHead: lastReview?.commit?.oid === head,
    landed: threads.filter((t) => lastReview && t.createdAt >= lastReview.submittedAt).length,
    expected: lastReview?.comments.totalCount || 0,
    tagAt,
    limitAt: latest(comments.filter((c) => NO_REVIEW_REPLY.test(c.body)).map((c) => c.createdAt)),
    verdictAt: latest([lastReview?.submittedAt, clean?.at]),
  };
  return { status: pickStatus(facts), open: facts.open, threads, reviews, clean };
}

module.exports = { readReview };
