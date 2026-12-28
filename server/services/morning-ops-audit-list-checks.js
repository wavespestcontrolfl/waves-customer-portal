'use strict';

/**
 * The checks that replaced three weekly AI reports (owner 2026-12-21, "one list"), plus the declined-card, AI-spend
 * and Friday ad checks he approved on 2026-12-19. Read-only, $0: no AI and no outside call. A source that cannot be
 * read throws didNotReport(), so the email says CHECK BROKE instead of looking clean.
 */
const crypto = require('crypto');
const { isEnabled } = require('../config/feature-gates');
const { etDateString, addETDays, parseETDateTime, formatETDayDate } = require('../utils/datetime-et');
const { laneCosts } = require('./llm-cost');
const { paidCallbacks } = require('./ads/paid-callbacks');
const { adResults } = require('./ads/ad-results');
const { lsaSpend, costPerWon } = require('./ads/lsa-summary');
const { retriesOverSql } = require('./retry-collectibility');
const { whereNeedsRealReply } = require('./review-reply/draft-prefix');
const { buildReplyGrounding, loadAccountFacts, loadActiveTechFirstNames, groundingCustomerId } = require('./review-reply/grounding');
const { verifyReplyDetailed, FEEDBACK_FOR } = require('./review-reply/drafter');

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const REVIEW_WAIT_DAYS = 7;
const REPLY_WORDING_DAYS = 7;
const PAID_LEAD_WAIT_HOURS = 24;
const AI_SPEND_MIN_USD = 15;
const AI_SPEND_MULTIPLE = 2;
const AI_SPEND_BASELINE_DAYS = 7;
// 100 to 230 calls a day have no price (31 days to 2026-12-21), so only a jump past that can hide a costly day.
const AI_UNPRICED_MIN_CALLS = 100;
// The Local Services budget, $300.02 a week (owner 2026-12-17).
const LSA_WEEKLY_BUDGET_USD = 300;
const AD_IMPORT_JOBS = ['google-ads-sync', 'google-lsa-sync'];

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const usd = (n) => `$${Math.round(num(n)).toLocaleString('en-US')}`;
const usdCents = (n) => `$${num(n).toFixed(2)}`;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const hashIds = (ids) => crypto.createHash('sha1').update(ids.map(String).sort().join(',')).digest('hex').slice(0, 10);
// One line for several records: its ids say which of them the email has shown before.
const groupOf = (name, ids) => ({ key: `${name}:${hashIds(ids)}`, ids: ids.map(String) });
const didNotReport = () => Object.assign(new Error('did not report'), { code: 'did not report' });
const etMidnight = (day) => parseETDateTime(`${day}T00:00`);
const shortDay = (day) => formatETDayDate(parseETDateTime(`${day}T12:00`)).replace(/^[A-Za-z]+,\s*/, '');

// The newest saved-card charge for the invoice failed: nothing newer succeeded, is in flight or is unclear.
// The late-bill line leaves these invoices out, so one bill is listed once.
const declinedCardSql = (alias) => `EXISTS (
  SELECT 1 FROM stripe_invoice_charge_attempts failed
  WHERE failed.invoice_id = ${alias}.id AND failed.status = 'failed'
    AND NOT EXISTS (
      SELECT 1 FROM stripe_invoice_charge_attempts newer
      WHERE newer.invoice_id = failed.invoice_id AND newer.created_at > failed.created_at AND newer.status <> 'failed'
    )
)`;

async function checkDeclinedCards(conn) {
  const res = await conn.raw(`
    SELECT 'invoice:' || i.id AS id,
           GREATEST(i.total - COALESCE(i.credit_applied, 0) - COALESCE(i.amount_paid, 0), 0)::numeric AS open_total
    FROM invoices i
    WHERE i.archived_at IS NULL
      AND i.status IN ('sent', 'viewed', 'overdue')
      AND GREATEST(i.total - COALESCE(i.credit_applied, 0) - COALESCE(i.amount_paid, 0), 0) > 0
      AND ${declinedCardSql('i')}
    UNION ALL
    SELECT 'payment:' || p.id AS id, COALESCE(p.amount, 0)::numeric AS open_total
    FROM payments p
    WHERE p.status = 'failed' AND ${retriesOverSql('p')} AND p.superseded_by_payment_id IS NULL
  `);
  const rows = res?.rows || [];
  if (!rows.length) return { items: [] };
  const total = rows.reduce((sum, r) => sum + num(r.open_total), 0);
  return {
    items: [{
      ...groupOf('declined-cards', rows.map((r) => r.id)),
      ids: rows.map((r) => r.id),
      bucket: 'office',
      title: `${plural(rows.length, 'bill')} still open after the saved card or bank account failed (${usd(total)})`,
      detail: 'Payment refused. Get a new card or another way to pay',
      dollarImpact: total,
      urgent48h: false,
      link: '/admin/invoices',
    }],
  };
}

const laneSum = (costs, field) => [...costs.byLane.values()].reduce((sum, lane) => sum + num(lane[field]), 0);

async function checkAiSpend(conn, nowDate, loadCosts = laneCosts) {
  const day = etDateString(addETDays(nowDate, -1));
  const dayStart = etMidnight(day);
  const [yesterday, baseline] = await Promise.all([
    loadCosts(dayStart, etMidnight(etDateString(nowDate)), { conn }),
    loadCosts(etMidnight(etDateString(addETDays(nowDate, -1 - AI_SPEND_BASELINE_DAYS))), dayStart, { conn }),
  ]);
  if (!yesterday.priced || yesterday.byLane.size === 0) throw didNotReport();
  const total = laneSum(yesterday, 'usd');
  const average = laneSum(baseline, 'usd') / AI_SPEND_BASELINE_DAYS;
  const unpriced = laneSum(yesterday, 'unpricedCalls');
  const unpricedAverage = laneSum(baseline, 'unpricedCalls') / AI_SPEND_BASELINE_DAYS;
  if (total < AI_SPEND_MIN_USD || total < AI_SPEND_MULTIPLE * average) {
    if (unpriced >= AI_UNPRICED_MIN_CALLS && unpriced > AI_SPEND_MULTIPLE * unpricedAverage) throw didNotReport();
    return { items: [] };
  }
  const notCounted = unpriced || unpricedAverage
    ? `. Calls with no price are not counted: ${unpriced} that day, about ${Math.round(unpricedAverage)} a day before` : '';
  return {
    items: [{
      key: `ai-spend:${day}`,
      bucket: 'adam',
      title: `AI spend was ${usdCents(total)} on ${shortDay(day)}`,
      detail: `Normal is ${usdCents(average)} a day (average of the ${AI_SPEND_BASELINE_DAYS} days before)${notCounted}`,
      dollarImpact: 0,
      urgent48h: true,
      link: '/admin/agents',
    }],
  };
}

async function checkReviewWaits(conn, nowDate) {
  const rows = await conn('google_reviews')
    .where('reviewer_name', '<>', '_stats')
    .modify(whereNeedsRealReply)
    .whereNull('missing_since')
    .whereRaw('COALESCE(dismissed, false) = false')
    // The day Google posted it: a review we imported late has already waited.
    .whereRaw('COALESCE(review_created_at, created_at) < ?', [new Date(nowDate.getTime() - REVIEW_WAIT_DAYS * DAY_MS)])
    .select('id', 'star_rating');
  if (!rows.length) return { items: [] };
  const lowest = Math.min(...rows.map((r) => num(r.star_rating)));
  return {
    items: [{
      ...groupOf('review-waits', rows.map((r) => r.id)),
      bucket: 'adam',
      title: `${plural(rows.length, 'Google review')} with no reply for over ${REVIEW_WAIT_DAYS} days`,
      detail: `Lowest: ${plural(lowest, 'star')}`,
      dollarImpact: 0,
      urgent48h: false,
      alwaysOpen: true,
      link: '/admin/reviews',
    }],
  };
}

// The account facts the reply was written from: a second visit since then does not make "first visit" wrong.
async function accountWhenPosted(conn, row) {
  const snapshot = row.auto_reply_grounding;
  const saved = snapshot?.account || null;
  // Before 2026-12-26 a saved long_term also covered two years and more: ask for the tenure again.
  if (snapshot && saved?.tenure !== 'long_term') return saved;
  const customerId = groundingCustomerId(row);
  if (!customerId) return saved;
  const now = await loadAccountFacts(customerId, conn).catch(() => null);
  if (!now) throw didNotReport();
  return saved ? { ...saved, tenure: now.tenure } : now;
}

// Automatic replies still live as we wrote them, judged by TODAY's wording rules (owner 2026-12-26: "how can we make
// sure" a wrong reply does not come back). A reply a person reworded is theirs and is left out.
async function checkReviewReplyWording(conn, nowDate) {
  const rows = await conn('google_reviews')
    .where({ auto_reply_status: 'posted' })
    .where('auto_reply_published_at', '>=', new Date(nowDate.getTime() - REPLY_WORDING_DAYS * DAY_MS))
    .whereNull('missing_since')
    .whereRaw('TRIM(review_reply) = TRIM(auto_reply_draft)')
    .orderBy('auto_reply_published_at', 'desc')
    .select('*');
  if (!rows.length) return { items: [] };
  const techFirstNames = await loadActiveTechFirstNames(conn);
  const failed = [];
  for (const row of rows) {
    const grounding = await buildReplyGrounding(row, { conn, techFirstNames, account: await accountWhenPosted(conn, row) });
    // A reviewer who renamed their profile has its own alert: judge the words after the name.
    const text = row.review_reply.replace(/^\s*Hi [^,\n]{1,60},/, 'Hello there,');
    const verdict = verifyReplyDetailed(text, grounding, { mode: row.auto_reply_mode || undefined });
    if (verdict) failed.push({ id: row.id, code: verdict.code });
  }
  if (!failed.length) return { items: [] };
  return {
    items: [{
      ...groupOf('review-reply-wording', failed.map((r) => r.id)),
      bucket: 'adam',
      title: `${plural(failed.length, 'automatic Google reply breaks', 'automatic Google replies break')} our wording rules (last ${REPLY_WORDING_DAYS} days)`,
      detail: `Newest: ${FEEDBACK_FOR[failed[0].code] || failed[0].code}`,
      dollarImpact: 0,
      urgent48h: false,
      link: '/admin/reviews',
    }],
  };
}

async function checkPaidLeadWaits(conn, nowDate, loadCallbacks = paidCallbacks) {
  // With the gate off paidCallbacks() returns [], which would read as "nobody waits".
  if (!isEnabled('callCommitments')) throw didNotReport();
  const rows = await loadCallbacks(conn, new Date(nowDate.getTime() - PAID_LEAD_WAIT_HOURS * HOUR_MS));
  if (!rows.length) return { items: [] };
  return {
    items: [{
      ...groupOf('paid-lead-waits', rows.map((r) => r.callId)),
      bucket: 'office',
      title: `${plural(rows.length, 'paid ad lead waits', 'paid ad leads wait')} over ${PAID_LEAD_WAIT_HOURS} hours for a call back`,
      detail: `Oldest: ${rows[0].campaign}, due ${shortDay(etDateString(new Date(rows[0].dueAt)))}`,
      dollarImpact: 0,
      urgent48h: true,
      priorityPin: true,
      link: '/admin/communications',
    }],
  };
}

// At 5:30 AM yesterday's spend is not imported yet (6:00 to 6:15), so the newest full day is two days back.
async function fridayAdLine(conn, nowDate, loadResults = adResults) {
  const since = etDateString(addETDays(nowDate, -8));
  const until = etDateString(addETDays(nowDate, -2));
  const period = `${shortDay(since)} to ${shortDay(until)}`;
  const jobs = await conn('job_health').whereIn('job_name', AD_IMPORT_JOBS).select('job_name', 'last_success_at');
  const dayAfter = etMidnight(etDateString(addETDays(nowDate, -1)));
  const imported = jobs.filter((j) => j.last_success_at && new Date(j.last_success_at) >= dayAfter);
  if (imported.length < AD_IMPORT_JOBS.length) return `Ads, ${period}: did not report.`;
  const { rows, totals } = await loadResults({ since, until, conn });
  const perWon = costPerWon(totals.spend, totals.booked);
  const lsa = lsaSpend(rows.map((r) => ({ campaign_type: r.platform, last30d: { spend: r.spend } })));
  const pace = Math.round((lsa / LSA_WEEKLY_BUDGET_USD) * 100);
  return `Ads, ${period}: ${usdCents(totals.spend)} spent, ${totals.booked} won`
    + `${perWon == null ? '' : `, ${usdCents(perWon)} per won customer`}.`
    + ` Local Service Ads: ${usdCents(lsa)} of ${usd(LSA_WEEKLY_BUDGET_USD)} a week (${pace}%).`;
}

module.exports = {
  num,
  usd,
  plural,
  groupOf,
  didNotReport,
  declinedCardSql,
  checkDeclinedCards,
  checkAiSpend,
  checkReviewWaits,
  checkReviewReplyWording,
  checkPaidLeadWaits,
  fridayAdLine,
};
