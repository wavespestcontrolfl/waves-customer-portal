'use strict';

/**
 * The review matcher's pass (owner 2026-10-31, review matching plan PR 3).
 * It scores every live Google review with the evidence rules (review-link-evidence.js) against every
 * live customer (review-link-candidates.js) and records the decision on google_reviews
 * (name_match_*): link / link_confirm / pause / household / queue / reject for an unlinked review,
 * and 'disputed' for a linked review whose customer's first known contact came after it.
 *
 * The same or a slightly different name with one clear customer is then linked (owner 2026-12-30:
 * "those need to be linked"), as the same unconfirmed link a review-link tap makes: no technician
 * bonus and no thank-you until a person confirms it in the Reviews match queue, where a wrong one is
 * re-matched. Every other decision that names a customer waits in that queue for one tap, and the
 * send-time guard (review-click-guard.js) reads it. Nothing here sends anything. A customer a person
 * ruled out for a review (name_match_dismissed_customer_ids) is never suggested for it again.
 *
 * Writes the decisions that changed. Runs after the hourly review sync.
 */

const db = require('../models/db');
const logger = require('./logger');
const { runExclusive } = require('../utils/cron-lock');
const {
  recordName, firstKnownContactAt, dateVerdict, scoreCandidate, decideReviewLink,
} = require('./review-link-evidence');
const { loadEvidenceCandidates } = require('./review-link-candidates');

// Results that name the customer the review most likely belongs to.
const NAMES_A_CUSTOMER = new Set(['link', 'link_confirm', 'pause', 'household']);
// What links without a person: these results, on a full name that is equal, a nickname or a near miss.
// An initial, a first name alone or a shared surname never does.
const AUTO_LINK_RESULTS = new Set(['link', 'link_confirm', 'pause']);
const AUTO_LINK_REASONS = new Set(['exact', 'variant', 'near']);
const NO_DECISION = Object.freeze({ result: null, customerId: null, reason: null });

const idOf = (value) => (value === null || value === undefined ? null : String(value));
const ruledOut = (review) => new Set((review.name_match_dismissed_customer_ids || []).map(String));

// The decision for one unlinked review.
function decideUnlinked(review, candidates, { linkedBy, surnameHolderCount }) {
  const subject = { reviewerName: review.reviewer_name, reviewedAt: review.review_created_at, locationId: review.location_id };
  const excluded = ruledOut(review);
  const scored = candidates
    .filter((c) => !excluded.has(idOf(c.customerId)))
    .map((c) => scoreCandidate(subject, { ...c, linkedProfiles: (linkedBy.get(idOf(c.customerId)) || []).map((r) => r.location_id) }));
  const decision = decideReviewLink(scored, { surnameHolderCount });
  if (decision.result === 'none') return NO_DECISION;
  return {
    result: decision.result,
    customerId: NAMES_A_CUSTOMER.has(decision.result) ? decision.top.customerId : null,
    reason: decision.reason,
  };
}

// A linked review is disputed when its customer's first known contact came after it (older clashes
// too: this only lists the link for a person, it never unlinks). A person who kept the link is not
// asked again, and a click auto-link is left to its own confirm row in the queue.
function decideLinked(review, byId) {
  const linked = byId.get(idOf(review.customer_id));
  if (!linked || review.link_source === 'click_auto' || ruledOut(review).has(idOf(review.customer_id))) return NO_DECISION;
  const dates = dateVerdict(review.review_created_at, firstKnownContactAt(linked.timeline));
  if (dates !== 'clash' && dates !== 'clash_early') return NO_DECISION;
  return { result: 'disputed', customerId: review.customer_id, reason: dates };
}

const sameDecision = (review, next) => (review.name_match_result || null) === next.result
  && idOf(review.name_match_customer_id) === idOf(next.customerId)
  && (review.name_match_reason || null) === next.reason;

// Every live review's decision, from one read of the reviews and one of the customers.
async function computeDecisions(conn) {
  const reviews = await conn('google_reviews')
    .whereRaw("(reviewer_name IS NULL OR reviewer_name <> '_stats')")
    .whereNull('missing_since')
    .select('id', 'location_id', 'reviewer_name', 'review_created_at', 'customer_id', 'link_source',
      'name_match_result', 'name_match_customer_id', 'name_match_reason', 'name_match_dismissed_customer_ids', 'name_match_dismissed_at');
  const candidates = await loadEvidenceCandidates(conn);
  const byId = new Map(candidates.map((c) => [idOf(c.customerId), c]));
  const holders = new Map();
  for (const c of candidates) {
    const { last } = recordName(c.holder.first, c.holder.last);
    if (last) holders.set(last, (holders.get(last) || 0) + 1);
  }
  const linkedBy = new Map();
  for (const r of reviews.filter((x) => x.customer_id)) {
    const list = linkedBy.get(idOf(r.customer_id)) || [];
    list.push(r);
    linkedBy.set(idOf(r.customer_id), list);
  }
  const context = { linkedBy, surnameHolderCount: (surname) => holders.get(surname) || 0 };
  // Only a customer a person can confirm in the queue is ever suggested (the candidate search and
  // the pin both require active); a linked review is judged on its customer whatever their status.
  const suggestible = candidates.filter((c) => c.active !== false);
  const decisions = [];
  for (const review of reviews) {
    decisions.push({
      review,
      next: review.customer_id ? decideLinked(review, byId) : decideUnlinked(review, suggestible, context),
    });
    // The pass runs inside the web server: requests and timers get a turn between reviews.
    await new Promise((resolve) => { setImmediate(resolve); });
  }
  return decisions;
}

// Links one review to the customer its decision names, if both still stand. link_source 'click_auto'
// is the unconfirmed automatic link: payouts, reply grounding, the match queue, re-matching and a
// review removed from Google already treat it as unproven.
async function linkDecision(trx, { review, next }, now) {
  // A sync can rewrite the reviewer's name or date after the pass scored them: only the evidence
  // that was scored links.
  const live = await trx('google_reviews')
    .where({ id: review.id, name_match_result: next.result, name_match_customer_id: next.customerId })
    .whereNull('customer_id').whereNull('missing_since').forUpdate().first('reviewer_name', 'review_created_at');
  const sameEvidence = live && live.reviewer_name === review.reviewer_name
    && Number(new Date(live.review_created_at)) === Number(new Date(review.review_created_at));
  if (!sameEvidence) return false;
  const customer = await trx('customers').where({ id: next.customerId, active: true }).whereNull('deleted_at')
    .forUpdate().first('id', 'has_left_google_review', 'review_marked_at');
  if (!customer) return false;
  const links = await trx('google_reviews').where({ customer_id: customer.id })
    .select('location_id', 'missing_since', 'link_source', 'auto_linked_at');
  if (links.some((l) => l.location_id === review.location_id && !l.missing_since)) return false;
  const alreadyMarked = customer.has_left_google_review === true;
  // The undo clears the customer's mark only when the link's stamp says an automatic link made it.
  // A mark another automatic link made stays theirs to clear, whichever is undone last; a mark a
  // person made gets no stamp here.
  const markIsAutomatic = !alreadyMarked || links.some((l) => l.link_source === 'click_auto' && l.auto_linked_at
    && customer.review_marked_at && customer.review_marked_at <= l.auto_linked_at);
  await trx('google_reviews').where({ id: review.id }).update({
    customer_id: customer.id, link_source: 'click_auto', auto_linked_at: markIsAutomatic ? now : null, updated_at: now,
  });
  if (!alreadyMarked) {
    await trx('customers').where({ id: customer.id }).update({ has_left_google_review: true, review_marked_at: now });
  }
  await trx('activity_log').insert({
    customer_id: customer.id,
    action: 'review_auto_marked',
    description: `Google review from "${review.reviewer_name}" linked by name. Review asks stop; confirm or re-match it in Reviews.`,
  });
  return true;
}

// Each link takes the location lock the sync and the manual match hold. A busy lock or an error
// leaves the review in the queue, and the next hourly pass tries it again.
async function autoLinkDecisions(conn, decisions, now) {
  const ready = decisions.filter(({ review, next }) => !review.customer_id
    && AUTO_LINK_RESULTS.has(next.result) && AUTO_LINK_REASONS.has(next.reason));
  let linked = 0;
  for (const decision of ready) {
    try {
      const outcome = await runExclusive(`gbp-review-sync:${decision.review.location_id}`,
        () => conn.transaction((trx) => linkDecision(trx, decision, now)), { recordHealth: false });
      if (outcome === true) linked += 1;
    } catch (err) {
      logger.warn(`[review-name-match] auto-link failed for review ${decision.review.id}: ${err.message}`);
    }
  }
  return linked;
}

async function runReviewNameMatch({ conn = db, now = new Date() } = {}) {
  const decisions = await computeDecisions(conn);
  const counts = {};
  for (const { next } of decisions) counts[next.result || 'none'] = (counts[next.result || 'none'] || 0) + 1;
  const changes = decisions.filter(({ review, next }) => !sameDecision(review, next));
  logger.info(`[review-name-match] on: ${decisions.length} reviews ${JSON.stringify(counts)}, ${changes.length} changed`);

  let written = 0;
  for (const { review, next } of changes) {
    // Only onto the row as it was read: a manual match, a removal or a dismissal that committed
    // since the read keeps the row as it is until the next pass.
    const query = conn('google_reviews').where({ id: review.id }).whereNull('missing_since')
      .whereRaw('name_match_dismissed_at IS NOT DISTINCT FROM ?::timestamptz', [review.name_match_dismissed_at || null]);
    if (review.customer_id) query.where({ customer_id: review.customer_id });
    else query.whereNull('customer_id');
    written += await query.update({
      name_match_result: next.result,
      name_match_customer_id: next.customerId,
      name_match_reason: next.reason,
      name_match_at: now,
    });
  }
  const linked = await autoLinkDecisions(conn, decisions, now);
  if (linked) logger.info(`[review-name-match] linked ${linked} reviews by name`);
  return { reviews: decisions.length, counts, changed: changes.length, written, linked };
}

const DISMISSABLE = new Set([...NAMES_A_CUSTOMER, 'disputed']);

// Reviews > Dismiss: a person rules the suggested customer out for this review (or keeps a disputed
// link). The decision clears at once and the matcher never names that customer for this review
// again. Conditional on the decision AND the link state the person saw: a suggestion matched by
// someone else meanwhile, or a decision a pass moved, gets a 409.
async function dismissNameMatch({ reviewId, customerId, result, conn = db } = {}) {
  if (!reviewId || !customerId || !DISMISSABLE.has(result)) {
    const err = new Error('reviewId, customerId and the shown result required');
    err.statusCode = 400;
    throw err;
  }
  const query = conn('google_reviews').where({ id: reviewId, name_match_customer_id: customerId, name_match_result: result });
  if (result === 'disputed') query.where({ customer_id: customerId });
  else query.whereNull('customer_id');
  const updated = await query
    .update({
      name_match_dismissed_customer_ids: conn.raw('array_append(name_match_dismissed_customer_ids, ?::uuid)', [customerId]),
      name_match_dismissed_at: new Date(),
      name_match_result: null,
      name_match_customer_id: null,
      name_match_reason: null,
    });
  if (!updated) {
    const err = new Error('This suggestion changed since the page loaded. Refresh and try again.');
    err.statusCode = 409;
    throw err;
  }
  return { dismissed: true };
}

module.exports = { runReviewNameMatch, computeDecisions, dismissNameMatch };
