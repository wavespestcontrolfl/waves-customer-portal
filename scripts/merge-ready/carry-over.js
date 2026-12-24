'use strict';

/**
 * A review of an older commit still counts when what came after it is harmless:
 *   CLEAN_EQUIV  only conflict-free automatic merges of the base branch
 *   TAIL_OK      those plus a small fix after a round with no P0/P1 (owner 2026-12-02, 40 lines)
 * Same rules as ~/.claude/bin/codex-status and codex-tail-check.py on Adam's Mac; keep them in step.
 * Anything uncertain is refused.
 */

const TEST_PATH = /(^|\/)(tests?|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$/;
const NOT_CODE = /^package-lock\.json$|^docs\/gate-index\.md$/;
const SKIPPED_TEST = /\.\s*(?:skip|only)\s*\(|\b(?:xit|xdescribe|xtest|fit|fdescribe)\s*\(|\btest\.todo\s*\(/;
const GATE_NAME = /\bGATE_[A-Z0-9_]+\b/;
const NEVER_IN_TAIL = new RegExp([
  '^server/models/migrations/', '^server/config/feature-gates\\.js$', '^docs/gate-index\\.md$', '^\\.github/',
  '^scripts/hooks/', '^scripts/merge-ready/', '^deploy/', '(^|/)railway\\.', '(^|/)package(-lock)?\\.json$',
].join('|'));
const HIGH_RISK = new RegExp([
  '^server/middleware/', 'technician-scope', 'auth', 'token', 'security', 'session', 'stripe', 'billing', 'invoice',
  'payment', 'charge', 'refund', 'pricing', 'discount', 'fee', 'surcharge', 'autopay', 'dunning', 'payout',
  'collection', 'tax', 'sms', 'email', 'twilio', 'sendgrid', 'outbound', 'voice', 'call-', 'notification', 'webhook',
  'feature-gates', 'complete-scheduled-service', 'scheduler', 'auto-dispatch', 'public-', '-public',
].join('|'));

const no = (why) => ({ ok: false, why });
const isDoc = (p) => p.startsWith('docs/') && p.endsWith('.md');
const isCode = (p) => !TEST_PATH.test(p) && !NOT_CODE.test(p);
const riskyPath = (p) => NEVER_IN_TAIL.test(p) || (!TEST_PATH.test(p) && !isDoc(p) && HIGH_RISK.test(p));
const sameCommit = (a, b) => a.startsWith(b) || b.startsWith(a);

/** The last commit Codex passed with no P0/P1, and how many such rounds in a row led to it. */
function passStreak({ reviews, threads, passes }) {
  const events = reviews.filter((r) => r.commit?.oid)
    .map((r) => ({ at: r.submittedAt, sha: r.commit.oid, expected: r.comments.totalCount, passedAt: '' }));
  events.push(...passes.map((pass) => ({ ...pass, expected: 0, passedAt: pass.at })));
  events.sort((a, b) => a.at.localeCompare(b.at));
  const rounds = [];
  for (const event of events) {
    const seen = rounds.find((r) => sameCommit(r.sha, event.sha));
    if (!seen) rounds.push({ ...event });
    else if (event.passedAt) Object.assign(seen, { expected: 0, passedAt: event.passedAt }); // settles earlier notes
    else seen.expected = Math.max(seen.expected, event.expected);
  }
  let streak = 0;
  for (const round of rounds) {
    const found = threads.filter((t) => t.commit && sameCommit(t.commit, round.sha) && t.createdAt > round.passedAt);
    const passed = found.length >= round.expected && !found.some((t) => t.severity <= '1');
    streak = passed ? streak + 1 : 0;
  }
  return { streak, sha: streak ? rounds.at(-1).sha : '' };
}

function lineCount(git, from, to) {
  let total = 0;
  for (const row of git('diff', '--no-renames', '--numstat', from, to).split('\n').filter(Boolean)) {
    const [added, deleted, file] = row.split('\t');
    if (isCode(file)) total += added === '-' ? Infinity : Number(added) + Number(deleted);
  }
  return total;
}

function badTailLine(git, from, to) {
  let file = '';
  for (const line of git('diff', '--no-renames', '-U0', from, to).split('\n')) {
    if (/^(\+\+\+|---) /.test(line)) {
      file = line.replace(/^(\+\+\+|---) ([ab]\/)?/, '').replace(/^\/dev\/null$/, file);
    } else if (/^[+-]/.test(line)) {
      const isTest = TEST_PATH.test(file);
      if (isTest && line[0] === '+' && SKIPPED_TEST.test(line)) return `a test is skipped in ${file}`;
      if (!isTest && GATE_NAME.test(line)) return `a gate line changed in ${file}`;
    }
  }
  return '';
}

function checkFix(git, from, to) {
  for (const row of git('diff', '--no-renames', '--name-status', from, to).split('\n').filter(Boolean)) {
    const [change, file] = row.split('\t');
    if (riskyPath(file)) return no(`the fix touches ${file}`);
    if (change === 'D' && TEST_PATH.test(file)) return no(`the fix deletes ${file}`);
  }
  const why = badTailLine(git, from, to);
  return why ? no(why) : { ok: true, lines: lineCount(git, from, to) };
}

// Exactly the files git itself would have produced from the two parents.
function isCleanMerge(git, commit, [first, second]) {
  const tree = git.try('merge-tree', '--write-tree', '--no-messages', first, second);
  return tree !== null && tree.trim() === git('rev-parse', `${commit}^{tree}`).trim();
}

// Two parents, the second one from the base branch, and nothing edited by hand.
function isAutomaticMerge(git, commit, parents, base) {
  return git.try('merge-base', '--is-ancestor', parents[1], base) !== null && isCleanMerge(git, commit, parents);
}

/**
 * The commit whose full `tests` count for this head: the newest one with a run, when every commit after it is an
 * automatic merge of the base (owner 2026-12-24). A run on the head itself always decides, whatever it says.
 */
function testedCommit({ git, head, base, runsOf }) {
  for (let sha = head; ;) {
    const runs = runsOf(sha);
    if (runs.some((r) => r.conclusion !== 'skipped')) return { sha, runs, carried: sha !== head };
    const parents = git('rev-list', '--parents', '-n', '1', sha).trim().split(' ').slice(1);
    if (parents.length !== 2 || !isAutomaticMerge(git, sha, parents, base)) return { sha: head, runs: [], carried: false };
    [sha] = parents;
  }
}

/** Walk every commit after the reviewed one. ok only when each is an automatic merge or an allowed fix. */
function walk(git, reviewed, head, base) {
  let previous = reviewed;
  let lines = 0;
  let fixes = 0;
  for (const commit of git('rev-list', '--first-parent', '--reverse', `${reviewed}..${head}`).split('\n').filter(Boolean)) {
    const parents = git('rev-list', '--parents', '-n', '1', commit).trim().split(' ').slice(1);
    if (parents[0] !== previous || parents.length > 2) return no('the history was rewritten after the review');
    if (parents.length === 2) {
      if (!isAutomaticMerge(git, commit, parents, base)) return no('a merge was edited by hand after the review');
    } else {
      const fix = checkFix(git, previous, commit);
      if (!fix.ok) return { ...fix, fixes: fixes + 1 };
      lines += fix.lines;
      fixes += 1;
    }
    previous = commit;
  }
  return previous === head ? { ok: true, lines, fixes } : no('the reviewed commit is not in this branch');
}

function carriesOver({ review, reviewsComplete, head, base, git, tail }) {
  const commitOf = (sha) => git.try('rev-parse', '--verify', '-q', `${sha}^{commit}`)?.trim();
  const cleanSha = review.clean && commitOf(review.clean.sha);
  if (cleanSha) {
    const walked = walk(git, cleanSha, head, base);
    if (walked.ok && !walked.fixes) return { ok: true, status: 'CLEAN_EQUIV' };
  }
  if (!tail.maxLines || !reviewsComplete) return no('there is a new commit since the review');
  if (review.threads.some((t) => !t.resolved && t.severity !== '3')) return no('a Codex note is still open');
  const { streak, sha } = passStreak(review);
  const reviewed = sha && commitOf(sha);
  if (!reviewed) return no('the last review found a P0 or P1');
  const prLines = lineCount(git, git('merge-base', base, reviewed).trim(), reviewed);
  if (streak < (prLines <= tail.smallPrLines ? 1 : 2)) return no('a large change needs two passes in a row');
  const walked = walk(git, reviewed, head, base);
  if (!walked.ok) return no(walked.why);
  if (walked.lines > tail.maxLines) return no(`${walked.lines} lines changed since the review`);
  return { ok: true, status: 'TAIL_OK' };
}

module.exports = { carriesOver, isCleanMerge, testedCommit };
