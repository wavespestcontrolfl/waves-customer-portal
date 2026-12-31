/**
 * Estimate expiration worker (Estimates v2 spec §5).
 *
 * Runs daily at 6am ET via scheduler.js. Flips any `sent` or `viewed`
 * estimate older than `ESTIMATE_EXPIRATION_DAYS` (default 7) to `expired`,
 * and also flips anything whose `expires_at` has passed regardless of
 * inactivity. Writes `declined_at = now()` only when the row also moves
 * to expired via the age rule (so Virginia can see when it flipped).
 *
 * Threshold lives in env so Virginia can tune without a deploy:
 *   ESTIMATE_EXPIRATION_DAYS=7
 */
const db = require('../models/db');
const logger = require('./logger');
const { excludePendingFirstBookings } = require('./estimate-conversion-guard');
const { ESTIMATE_SEND_EXPIRY_DAYS } = require('./admin-estimate-persistence');
const { EXPIRED_DISPOSITION_SQL } = require('./estimate-disposition');
const { FIXED_BID_VALIDITY_ABSENT_SQL } = require('./proposal-bid');
const { addETDays, startOfETDay } = require('../utils/datetime-et');
const { evaluateReplyExpiryPause, replyExtensionDeadline, shouldPauseEstimateExpiry } = require('./estimate-expiry-reply-guard');
const { firstDeliveryEvidenceMs, isUndeliveredSelfServe } = require('./self-serve-estimates');

const REPLY_CHECK_COLUMNS = [
  'id', 'status', 'source', 'customer_id', 'customer_email', 'customer_phone',
  'estimate_slug', 'estimate_group_id', 'sent_at', 'viewed_at', 'last_viewed_at', 'view_count', 'accepted_at', 'expires_at',
  'archived_at', 'created_at', 'estimate_data', 'disposition', 'disposition_source', 'disposition_at',
];

function parseEstimateDataObj(raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function deliveryStateShowsHandoff(deliveryState) {
  if (Number.isFinite(Date.parse(deliveryState.firstDeliveredAt))) return true;
  if (Number.isFinite(Date.parse(deliveryState.lastDeliveredAt))) return true;
  return Array.isArray(deliveryState.deliveredAt)
    && deliveryState.deliveredAt.some((ts) => Number.isFinite(Date.parse(ts)));
}

function rowShowsCustomerView(row) {
  return Boolean(row && (row.viewed_at || row.last_viewed_at || Number(row.view_count) > 0));
}

function rowShowsDeliveryOrView(row) {
  if (!row) return false;
  const data = parseEstimateDataObj(row.estimate_data);
  if (isUndeliveredSelfServe(row.source, data)) return false;
  if (rowShowsCustomerView(row)) return true;
  if (firstDeliveryEvidenceMs(row) != null) return true;
  if (data && data.websiteLinkText && Number.isFinite(Date.parse(data.websiteLinkText.at))) return true;
  if (data && data.deliveryState && typeof data.deliveryState === 'object') {
    return deliveryStateShowsHandoff(data.deliveryState);
  }
  return false;
}

// True ONLY when the estimate had real customer delivery or view evidence before expiry
// (Fable 5.2 + Astra 6.3, 2026-12-18): never-sent, never-viewed internal drafts still age
// out cleanly for DB hygiene, but must not fire misleading "Customer walked away" office bells.
// Evaluate self-serve exclusion and deliveryState from the pre-update locked row (which carries
// source & estimate_data); the post-update RETURNING row omits estimate_data and can only add
// real customer-view proof for non-self-serve rows.
function hadCustomerDeliveryOrView(preRow, postRow = null) {
  const primary = preRow || postRow;
  if (!primary) return false;
  if (isUndeliveredSelfServe(primary.source, parseEstimateDataObj(primary.estimate_data))) return false;
  if (!preRow) return rowShowsDeliveryOrView(postRow);
  return rowShowsDeliveryOrView(preRow) || rowShowsCustomerView(postRow);
}

// Every expiry flip also stamps WHY (estimator audit 2026-08-29 P0): the
// 130-of-161 losses that expire silently were the whole learning gap. The
// CASE reads the PRE-update row (Postgres SET semantics) so an opened-then-
// abandoned estimate classifies as expired_viewed, never-opened as
// expired_unviewed; a disposition staff already stamped is kept (COALESCE).
function expiredUpdate(now) {
  return {
    status: 'expired',
    updated_at: now,
    disposition: db.raw(EXPIRED_DISPOSITION_SQL),
    disposition_source: db.raw("COALESCE(disposition_source, 'system')"),
    disposition_at: db.raw('COALESCE(disposition_at, ?)', [now]),
  };
}

// A never-sent quote made from a call, or for the caller or the call's lead, that still has an open quote promise. Over `estimates`.
// An expired one counts only when it was made after that call: a customer's old quotes are not this promise's.
function promisedUnsentQuoteSql(status = 'draft') {
  const { staleAiRowSql } = require('./call-commitments');
  return `(estimates.status = '${status}' AND estimates.sent_at IS NULL AND EXISTS (SELECT 1 FROM call_commitments cc JOIN call_log cl ON cl.id = cc.call_log_id
    WHERE cc.party = 'waves' AND cc.kind = 'send_estimate' AND cc.status = 'open' AND NOT ${staleAiRowSql('cc')}
      AND (cl.id::text = estimates.estimate_data -> 'estimatorEngine' ->> 'callLogId' OR cl.customer_id = estimates.customer_id
        OR ((cl.customer_id IS NULL OR estimates.customer_id IS NULL) AND EXISTS (SELECT 1 FROM leads l WHERE l.deleted_at IS NULL
          AND (l.twilio_call_sid = cl.twilio_call_sid OR l.id::text IN (cl.metadata ->> 'lead_id', cl.metadata ->> 'relay_lead_id'))
          AND (l.customer_id IS NULL OR cl.customer_id IS NULL OR l.customer_id = cl.customer_id)
          AND (l.id::text = estimates.estimate_data ->> 'lead_id' OR l.estimate_id = estimates.id))))
      ${status === 'expired' ? 'AND estimates.created_at >= cl.created_at' : ''}))`;
}

// The other half: a promised quote that expired before it was sent is a draft again, so staff can finish it. Its date
// stays in the past, so the automatic send still refuses it. A result staff picked is theirs and stays.
async function reopenPromisedDrafts(now) {
  const lapsed = (conn) => conn('estimates')
    .whereNull('archived_at').whereNull('viewed_at').whereNull('price_locked_at')
    .where({ disposition: 'expired_unsent', disposition_source: 'system' })
    .whereRaw(promisedUnsentQuoteSql('expired'));
  const ids = (await lapsed(db).select('id')).map((row) => row.id);
  if (!ids.length) return;
  await lapsed(db).whereIn('id', ids)
    .update({ status: 'draft', disposition: null, disposition_source: null, disposition_at: null, updated_at: now });
  logger.info(`[estimate-expiration] reopened ${ids.length} promised draft(s)`);
}

function getThresholdDays() {
  const raw = parseInt(process.env.ESTIMATE_EXPIRATION_DAYS, 10);
  if (!Number.isFinite(raw) || raw <= 0) return 7;
  return raw;
}

// Silently extends expires_at once (+REPLY_GRACE_DAYS measured from the
// original expires_at) when a customer reply pauses explicit expiry, keeping
// the customer's public link aligned with the staff Sent/Viewed view.
async function applyReplyExpiryHold(trx, locked, now) {
  const extendedUntil = replyExtensionDeadline(locked, now);
  if (!extendedUntil || extendedUntil.getTime() <= now.getTime()) return false;
  const stamp = JSON.stringify({ replyExpiryHoldAt: now.toISOString() });
  const updated = await trx('estimates')
    .where({ id: locked.id })
    .whereIn('status', ['sent', 'viewed'])
    .update({
      expires_at: extendedUntil,
      updated_at: now,
      estimate_data: trx.raw("COALESCE(estimate_data, '{}'::jsonb) || ?::jsonb", [stamp]),
    }, ['id']);
  return Array.isArray(updated) && updated.length > 0;
}

// Post-commit reconciliation: if an inbound reply committed during the narrow
// transition window after our read and before the UPDATE, revive the estimate
// preserving its prior disposition and report held only if the restore landed.
async function reconcileMidTransitionReply(locked, flipped, now, explicitExpiry) {
  if (!flipped) return flipped;
  const priorStatus = String(locked.status || '').toLowerCase();
  if (!['sent', 'viewed'].includes(priorStatus)) return flipped;
  const { replied } = await evaluateReplyExpiryPause(db, locked, { explicitExpiry, now });
  if (!replied) return flipped;
  const restored = await db.transaction(async (trx) => {
    const extendedUntil = replyExtensionDeadline(locked, now);
    if (!extendedUntil || extendedUntil.getTime() <= now.getTime()) return false;
    const patch = {
      status: priorStatus,
      expires_at: extendedUntil,
      updated_at: now,
      disposition: locked.disposition ?? null,
      disposition_source: locked.disposition_source ?? null,
      disposition_at: locked.disposition_at ?? null,
      estimate_data: trx.raw("COALESCE(estimate_data, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ replyExpiryHoldAt: now.toISOString() })]),
    };
    const rows = await trx('estimates')
      .where({ id: locked.id, status: 'expired', updated_at: now })
      .whereNull('archived_at')
      .update(patch, ['id']);
    return Array.isArray(rows) && rows.length > 0;
  });
  return restored ? null : flipped;
}

// Proactively extends replied sent/viewed estimates expiring within the next
// 24 hours so their public link stays live without waiting for the next 6 AM run.
async function extendUpcomingRepliedEstimates(now) {
  const horizon = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const candidates = await db('estimates')
    .whereIn('status', ['sent', 'viewed'])
    .whereNull('archived_at')
    .whereNotNull('expires_at')
    .where('expires_at', '>=', now)
    .where('expires_at', '<', horizon)
    .whereNot({ source: 'one_tap_purchase' })
    .modify(excludePendingFirstBookings)
    .select('id');
  if (!Array.isArray(candidates) || !candidates.length) return 0;
  let extended = 0;
  for (const cand of candidates) {
    if (!cand?.id) continue;
    try {
      const ok = await db.transaction(async (trx) => {
        const locked = await trx('estimates')
          .where({ id: cand.id })
          .whereIn('status', ['sent', 'viewed'])
          .whereNull('archived_at')
          .forUpdate()
          .first(REPLY_CHECK_COLUMNS);
        if (!locked) return false;
        if (!(await shouldPauseEstimateExpiry(trx, locked, { explicitExpiry: true, now }))) return false;
        return applyReplyExpiryHold(trx, locked, now);
      });
      if (ok) extended += 1;
    } catch (err) {
      logger.warn(`[estimate-expiration] pre-expiry reply check failed for ${cand.id} (${err?.code || err?.name || 'error'})`);
    }
  }
  return extended;
}

// Locks one candidate row, rechecks reply & deposit state inside an isolated
// savepoint so a reply-check error cannot abort the transaction or block the
// deposit refund sweep, and commits expiry only if still unreplied.
async function flipOneCandidate(buildQuery, candidateId, columns, now, explicitExpiry) {
  const committed = await db.transaction(async (trx) => {
    const locked = await buildQuery(trx)
      .where('id', candidateId)
      .forUpdate()
      .first(REPLY_CHECK_COLUMNS);
    if (!locked) return { locked: null, row: null, repliedSkipped: 0 };
    const pauseCheck = await evaluateReplyExpiryPause(trx, locked, { explicitExpiry, now });
    if (pauseCheck.pause) {
      if (pauseCheck.replied) await applyReplyExpiryHold(trx, locked, now);
      return { locked, row: null, repliedSkipped: 1 };
    }
    const updated = await buildQuery(trx)
      .where('id', locked.id)
      .update(expiredUpdate(now), columns);
    const row = Array.isArray(updated) ? (updated[0] || null) : null;
    return { locked, row, repliedSkipped: 0 };
  });
  if (!committed.row) return { row: null, repliedSkipped: committed.repliedSkipped };
  const surviving = await reconcileMidTransitionReply(committed.locked, committed.row, now, explicitExpiry);
  if (!surviving) return { row: null, repliedSkipped: 1 };
  const customerReached = hadCustomerDeliveryOrView(committed.locked, surviving);
  return { row: { ...surviving, _customerReached: customerReached }, repliedSkipped: 0 };
}

// Flips one batch of estimates to expired and returns the flipped rows,
// skipping any sent/viewed estimate where the customer already replied by SMS
// or authenticated email (owner ruling 2026-12-07). Isolates per-candidate
// errors so one failure never skips later rows or sweepTerminalEstimateDeposits.
async function flipExpiredBatch(buildQuery, columns, now, { explicitExpiry = false } = {}) {
  const candidates = await buildQuery(db).select('id');
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return { rows: [], repliedSkipped: 0 };
  }
  const rows = [];
  let repliedSkipped = 0;
  for (const cand of candidates) {
    if (!cand?.id) continue;
    try {
      const outcome = await flipOneCandidate(buildQuery, cand.id, columns, now, explicitExpiry);
      if (outcome.row) rows.push(outcome.row);
      repliedSkipped += outcome.repliedSkipped;
    } catch (err) {
      logger.warn(`[estimate-expiration] candidate ${cand.id} failed (${err?.code || err?.name || 'error'}); continuing`);
    }
  }
  return { rows, repliedSkipped };
}

async function notifyExpiredEstimates(expiredRows) {
  const notifiableRows = expiredRows.filter((r) => (typeof r._customerReached === 'boolean' ? r._customerReached : hadCustomerDeliveryOrView(r)));
  const unsentSuppressed = expiredRows.length - notifiableRows.length;
  if (unsentSuppressed > 0) {
    logger.info(`[estimate-expiration] suppressed walk-away notification for ${unsentSuppressed} unsent/unviewed draft(s)`);
  }
  const total = notifiableRows.length;
  if (total === 0) return;
  try {
    const { triggerNotification } = require('./notification-triggers');
    const single = total === 1 ? notifiableRows[0] : null;
    await triggerNotification('estimate_expired', {
      count: total,
      customerName: single?.customer_name || null,
      monthlyTotal: single?.monthly_total || null,
      annualTotal: single?.annual_total || null,
      onetimeTotal: single?.onetime_total || null,
      estimateId: single?.id || null,
      names: notifiableRows.map((r) => r.customer_name).filter(Boolean).slice(0, 5),
    });
  } catch (e) {
    logger.warn(`[estimate-expiration] notification trigger failed: ${e.message}`);
  }
}

async function runEstimateExpiration() {
  const thresholdDays = getThresholdDays();
  const now = new Date();
  // ET calendar-day cutoff: a quote sent on Day 0 stays live through 23:59:59 ET
  // of Day N (the date the customer page prints), so the 6am ET run on Day N
  // never prematurely expires an early-morning send.
  const ageCutoff = startOfETDay(addETDays(now, -thresholdDays));
  const flippedColumns = ['id', 'customer_name', 'monthly_total', 'annual_total', 'onetime_total', 'disposition', 'sent_at', 'viewed_at', 'last_viewed_at', 'view_count'];

  // Rule 1: aged-out — sent/viewed with sent_at older than the cutoff and
  // no accept/decline yet. Only flips live rows. Archived rows are parked
  // status-neutral (manual archive + converted-customer sweep) — expiring
  // them would rewrite their status and ping Virginia about dead courtships.
  const agedBatch = await flipExpiredBatch((conn) => conn('estimates')
    .whereIn('status', ['sent', 'viewed'])
    .whereNull('archived_at')
    .whereNotNull('sent_at')
    .where('sent_at', '<', ageCutoff)
    .whereNull('accepted_at')
    .whereNull('declined_at')
    // A bid's authored date governs even when it is close to a resend date.
    .whereRaw(FIXED_BID_VALIDITY_ABSENT_SQL)
    // An operator EXTENSION overrides the inactivity rule: POST /:id/extend
    // pushes expires_at (and texts the customer the new deadline) but
    // leaves sent_at, so without this carve-out every extension of an
    // estimate older than the threshold was re-expired at the next 6am
    // run. Extensions are distinguished from the STANDARD send stamp —
    // every successful send writes expires_at = send time + 7d
    // (estimateExpiresAt, admin-estimate-persistence.js) — by exceeding
    // sent_at + that send window (+1h clock slack): only a deadline pushed
    // beyond the send default suppresses the age rule, so tuning
    // ESTIMATE_EXPIRATION_DAYS below 7 still controls normal sends.
    // Passed expires_at rows age out here regardless (Rule 2 flips them
    // anyway).
    .where(function () {
      this.whereNull('expires_at')
        .orWhere('expires_at', '<=', now)
        .orWhereRaw(
          "expires_at <= ((date_trunc('day', sent_at AT TIME ZONE 'America/New_York') + (? * interval '1 day') + interval '23 hours 59 minutes 59 seconds') AT TIME ZONE 'America/New_York') + interval '1 hour'",
          [ESTIMATE_SEND_EXPIRY_DAYS],
        );
    })
    // Hold: a first-booking customer's estimate stays live until the visit
    // resolves — the archive sweep (which runs before this in the 6am chain)
    // claims it on completion; expiring it here would strand a booked
    // conversion at `expired`, where the sweep's sent/viewed filter can
    // never reclaim it. The hold self-lifts if the booking dies.
    .modify(excludePendingFirstBookings)
    // RETURNING the flipped rows so the admin bell can name who walked away
    // (owner ruling 2026-07-30: a bell that says "Customer expired without a
    // decision" is not actionable).
  , flippedColumns, now);

  // Rule 2: explicit expires_at — any non-terminal row whose expires_at has
  // passed. Accepted/declined estimates are left alone.
  const dateBatch = await flipExpiredBatch((conn) => conn('estimates')
    .whereNotNull('expires_at')
    .whereNull('archived_at')
    .where('expires_at', '<', now)
    .whereNotIn('status', ['expired', 'accepted', 'declined'])
    // One-tap purchase drafts are synthesized, never sent — their lifecycle
    // (void ledger + archive) belongs to sweepStaleOneTapDrafts. Flipping
    // one here stranded its open ledger row (that sweep matched drafts
    // only) and put a phantom "walked away" line in the 6am bell for an
    // estimate no customer ever received (Codex #3395 r9 P1).
    .whereNot({ source: 'one_tap_purchase' })
    // A quote we promised on a call and never sent stays a draft while that promise is open (owner 2026-12-30): expiring it
    // hid the unfinished work. Nothing sends it: the automatic send refuses a draft past its date.
    .whereRaw(`NOT ${promisedUnsentQuoteSql()}`)
    // Same first-booking hold as Rule 1 — an explicit expires_at date set
    // before the customer booked doesn't make expiring their live courtship
    // any less wrong.
    .modify(excludePendingFirstBookings)
  , flippedColumns, now, { explicitExpiry: true });
  // Proactively extend replied quotes expiring within the next 24h after Rule 2
  // so their public link never lapses between daily 6am runs.
  const proactivelyExtended = await extendUpcomingRepliedEstimates(now);
  const agedRows = agedBatch.rows;
  const dateRows = dateBatch.rows;
  const repliedSkipped = agedBatch.repliedSkipped + dateBatch.repliedSkipped + proactivelyExtended;
  const unviewed = [...agedRows, ...dateRows].filter((r) => r.disposition === 'expired_unviewed').length;
  logger.info(`[estimate-expiration] thresholdDays=${thresholdDays} aged=${agedRows.length} dateExpired=${dateRows.length} repliedSkipped=${repliedSkipped} unviewed=${unviewed}`);

  // Refund acceptance deposits stranded on terminal estimates — money
  // received while the estimate was live (paid then abandoned, or paid then
  // declined) has no other refund path once the row goes declined/expired.
  // Self-healing daily sweep: covers today's flips AND any prior strand
  // (failed inline decline sweep, admin-side terminal status change).
  try {
    const { sweepTerminalEstimateDeposits } = require('./estimate-deposits');
    await sweepTerminalEstimateDeposits();
  } catch (e) {
    logger.error(`[estimate-expiration] terminal-estimate deposit sweep failed: ${e.message}`);
  }

  try {
    await reopenPromisedDrafts(now);
  } catch (e) {
    logger.error(`[estimate-expiration] promised-draft reopen failed: ${e.message}`);
  }

  // Fire a single batched notification ONLY for estimates that actually reached
  // or were viewed by a customer — unsent/unviewed internal drafts are covered
  // proactively by the morning unsent-draft digest before expiry.
  await notifyExpiredEstimates([...agedRows, ...dateRows]);

  return { aged: agedRows.length, dateExpired: dateRows.length };
}

module.exports = { runEstimateExpiration, _private: { hadCustomerDeliveryOrView } };
