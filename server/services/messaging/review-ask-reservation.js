'use strict';

// A review-ask reservation is a synthetic outbound sms_log row inserted
// just before the SMS provider call so the 72h ask-spacing window has
// evidence even when the provider's delivery outcome comes back uncertain.
// It stays a placeholder — status 'sending' — only until it resolves: a
// confirmed send either deletes it (releaseUnsent/releaseById — the normal
// case, since the send itself already logged its own row) or, when no
// separately-logged provider row was found, flips this same row's status
// to 'sent' in place (promote — admin-communications.js's
// settleReviewReservation does the equivalent for its own reservation).
// Scheduled review sends can also hold an uncertain attempt as 'scheduled'
// while retaining the marker. That row remains unconfirmed until a later
// accepted send removes the marker or durable finalization confirms it.
// review-ask-history.js separately treats unconfirmed reservations as spacing
// evidence, including requeued and failed rows.
//
// This module is the SINGLE owner of the review-ask reservation's
// lifecycle (codex #4331 structural pass): every review-request.js /
// admin-communications.js / scheduled-sms-delivery.js call site that
// creates, releases, or promotes one of these rows goes through
// reserveForRequest / releaseUnsent / releaseById / promote here, rather
// than each keeping its own inline INSERT/UPDATE/DELETE. Six P1/P2
// findings on this stack were all instances of ONE class — a reservation
// some release/retry/cleanup/reader path didn't account for — and every
// one of them was a consequence of the lifecycle being reimplemented ad
// hoc at each call site instead of owned in one place.
//
// A Communications reply reservation (sms-suggest-mode's
// createReplyHoldingReservation, marker manual_send_reservation) and the
// automatic reply reservation (sms-auto-send, marker auto_send_reservation)
// are the same kind of placeholder: inserted 'sending' before the provider
// call and only settled — stamped sent, deleted, or held — afterward. Their
// own creation/settlement lifecycle stays where it is (sms-suggest-mode.js /
// sms-auto-send.js) — only the shared "is this hidden from a general
// reader" predicate lives here.
//
// General readers of sms_log — conversation history, outbound counts,
// message context fed to composers, unanswered-thread checks — must not
// treat either still-unresolved placeholder as a message Waves definitely
// sent: the provider may never have received it (Codex #4331 P2; pre-push
// P1 on the reply marker). Review attempts need confirmed delivery or a
// finalize-only handoff; an uncertain requeue or terminal failure is not it.
//
// REBUTTED FINDING (structural pass "finding 6", then a pre-push audit P1
// on the seam itself): a review-ask reservation was briefly given the same
// 72h age bound as a reply reservation in the general-reader hide below, on
// the theory that a never-resolved placeholder should not hide from every
// reader forever. REBUTTED and reverted: a review-ask placeholder is
// excluded from general readers UNCONDITIONALLY, at any age, ACROSS EVERY
// UNRESOLVED STATUS (not only 'sending' — a scheduled retry included). The
// two reservation families are not the same risk:
//   - A reply reservation guards an AMBIGUOUS AUTOMATIC reply that may have
//     actually reached the customer. Hiding it forever would bury a real
//     sent message, so it surfaces after REPLY_RESERVATION_HOLD_HOURS for an
//     operator to see and settle.
//   - A review-ask reservation is SYNTHETIC. It is never itself a delivered
//     message — it is placeholder spacing evidence for an attempt that
//     either lands (and gets its own separately-logged row, or is promoted
//     to 'sent'/left in place across scheduled/terminal recovery statuses)
//     or doesn't. Letting an aged one surface to a general reader is pure
//     harm, not a safety net: these readers are not display-only
//     (csr-coach.verifyFollowUps marks a follow-up task VERIFIED off exactly
//     this kind of read; ContextAggregator feeds composers a body with the
//     reservation's status stripped) — an aged 'sending'/'scheduled'
//     placeholder from a crash before delivery would read as genuine
//     evidence the ask went out, when it never did.
// A stale, never-resolved review-ask reservation is instead resolved by the
// stranded-send reconciliation (review-request.js#_reconcileStrandedBatch:
// promote on provider evidence, release via releaseUnsent on proven-unsent)
// and, when that reconciliation's own review_requests claim never covers
// the row (an uncertain outcome that left the request 'pending' rather than
// 'sending'), exposed to an operator via the stale-reservation count folded
// into reconcileStrandedSends' own log line — never by quietly admitting it
// to a delivered-message reader once it ages out.

function parseMetadata(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

// Review reservations remain unresolved across scheduled/terminal recovery
// statuses. Reply reservations are hidden only during their sending hold.
const REVIEW_ASK_MARKER = 'review_ask_reservation';
const REPLY_RESERVATION_MARKERS = [
  'manual_send_reservation',
  'auto_send_reservation',
  'provider_handoff_reservation',
];
const SEND_RESERVATION_MARKERS = [REVIEW_ASK_MARKER, ...REPLY_RESERVATION_MARKERS];
// billing-text-leg-dedupe.js's claim row: an empty 'sending' placeholder
// that can outlive its send (an uncertain outcome, or an accepted send
// whose durable row was not yet visible). Like a review-ask reservation it
// is SYNTHETIC — the real text, if any, is its own sms_log row — so it is
// hidden from general readers while 'sending', at any age. Deliberately NOT
// in REPLY_RESERVATION_MARKERS or SEND_RESERVATION_MARKERS: the reply
// cleanup sweeps must never see or settle it.
const BILLING_TEXT_LEG_CLAIM_MARKER = 'billing_text_leg_claim';
// A reply placeholder is hidden only while its reconciliation hold runs
// (sms-auto-send's uncertain-claim hold). Past that it SURFACES as the
// unresolved attempt it is, so an operator can see and settle it — an
// unbounded hide would bury an ambiguous automatic reply for good.
const REPLY_RESERVATION_HOLD_HOURS = 24;
const REPLY_RESERVATION_HOLD_MS = REPLY_RESERVATION_HOLD_HOURS * 60 * 60 * 1000;
// NOT a general-reader hide bound (see the REBUTTED FINDING note above — a
// review-ask reservation is excluded from those readers unconditionally,
// any age, any unresolved status). This is the ask-SPACING window only,
// mirroring ASK_SPACING_MS in review-ask-history.js, used in exactly two
// places: reserveForRequest's reuse-vs-renew decision (an existing
// unresolved reservation older than this is renewed in place rather than
// reused with a stale timestamp — a fresh delivery attempt must not compute
// its own retry math off a timestamp from a previous, long-over attempt)
// and the stale-reservation count reconcileStrandedSends logs for operator
// visibility (countStaleUnresolved below).
const REVIEW_ASK_RESERVATION_HOLD_HOURS = 72;
const REVIEW_ASK_RESERVATION_HOLD_MS = REVIEW_ASK_RESERVATION_HOLD_HOURS * 60 * 60 * 1000;

function reservationMetadata(row) {
  if (!row) return null;
  return typeof row.metadata === 'string' ? parseMetadata(row.metadata) : row.metadata;
}

// True only while a REVIEW-ASK reservation is still in flight/unconfirmed. A
// row that has since resolved to any other status (sent, delivered, failed,
// undelivered, blocked, canceled…) is a real message and returns false. This
// is the spacing-evidence predicate: a reply reservation is NOT a review ask.
// Deliberately UNBOUNDED by age — every caller of this narrow predicate
// (review-ask-history.js's lastManualAskAt, _unresolvedAskHold) already scopes
// its own lookback window (typically ASK_SPACING_MS itself), so bounding it
// here too would just duplicate that window in a second place.
function isUnresolvedReviewAskReservation(row) {
  const metadata = reservationMetadata(row);
  return metadata?.[REVIEW_ASK_MARKER] === true
    && !['sent', 'delivered'].includes(row.status)
    && metadata.finalize_only !== true;
}

// True while ANY send reservation is still in flight — what general readers
// (history, counts, context, unanswered-thread checks) must hide. A
// review-ask placeholder is excluded UNCONDITIONALLY (any age) across every
// unresolved status (a scheduled retry included, not only 'sending') — see
// the REBUTTED FINDING note at the top of this file: it is synthetic and
// never itself a delivered message, so letting an aged one surface once it
// ages past some window would read as genuine delivery evidence for an ask
// that may never have gone out. A reply placeholder is different — it
// guards an ambiguous AUTOMATIC reply that may have actually reached the
// customer — so it stays scoped to its 'sending' hold and surfaces past
// REPLY_RESERVATION_HOLD_HOURS for an operator to see and settle.
function isUnresolvedSendReservation(row, now = Date.now()) {
  const metadata = reservationMetadata(row);
  if (!metadata) return false;
  if (metadata[REVIEW_ASK_MARKER] === true) {
    return !['sent', 'delivered'].includes(row.status) && metadata.finalize_only !== true;
  }
  if (row.status !== 'sending') return false;
  if (metadata[BILLING_TEXT_LEG_CLAIM_MARKER] === true) return true;
  if (!REPLY_RESERVATION_MARKERS.some(marker => metadata[marker] === true)) return false;
  const createdAt = row.created_at ? new Date(row.created_at).getTime() : NaN;
  return !Number.isFinite(createdAt) || createdAt >= now - REPLY_RESERVATION_HOLD_MS;
}

// A text a person or a workflow cancelled before it went out (the Intelligence
// Bar's cancel_queued_message keeps its sms_log row with status 'canceled', and
// Twilio reports 'canceled' for a message it dropped). It never reached the
// customer, so no general reader may present it as delivered contact: the
// excludeUnresolvedSendReservations guard below hides these rows exactly like an
// unresolved reservation. Only a reader whose job is to SHOW cancelled texts and
// label them (the bar's thread and search reads) selects them on purpose, and so
// does not call the guard.
const NEVER_SENT_STATUSES = ['canceled', 'cancelled'];
function isNeverSentSms(row) {
  return NEVER_SENT_STATUSES.includes(String(row?.status || '').toLowerCase());
}

// Excludes every unresolved send reservation at the SQL level (metadata is
// jsonb) — apply this to a query BEFORE any LIMIT/ORDER-then-slice so an
// unresolved placeholder can never displace a real row out of a bounded
// history window. `table` lets a caller that aliases or joins sms_log
// qualify the column; default matches a bare `db('sms_log')` query. Mirrors
// isUnresolvedSendReservation exactly: the review-ask arm is unconditional
// (any age) across every unresolved status, the reply arm stays scoped to
// 'sending' within its 24h hold. Rows in NEVER_SENT_STATUSES are hidden too,
// unless the caller passes { keepNeverSent: true } because it exists to SHOW
// cancelled texts and labels them (the bar's thread and search reads).
function excludeUnresolvedSendReservations(query, table = 'sms_log', { keepNeverSent = false } = {}) {
  const replyMarkers = REPLY_RESERVATION_MARKERS.map(marker => `COALESCE(${table}.metadata->>'${marker}', 'false') = 'true'`).join(' OR ');
  const neverSent = keepNeverSent ? '' : `COALESCE(${table}.status, '') IN (${NEVER_SENT_STATUSES.map(status => `'${status}'`).join(', ')}) OR `;
  return query.whereRaw(
    `NOT (${neverSent}`
      + `(COALESCE(${table}.metadata->>'${REVIEW_ASK_MARKER}', 'false') = 'true'`
      + ` AND ${table}.status NOT IN ('sent', 'delivered')`
      + ` AND COALESCE(${table}.metadata->>'finalize_only', 'false') <> 'true')`
      + ` OR (${table}.status = 'sending'`
      + ` AND COALESCE(${table}.metadata->>'${BILLING_TEXT_LEG_CLAIM_MARKER}', 'false') = 'true')`
      + ` OR (${table}.status = 'sending' AND (${replyMarkers})`
      + ` AND ${table}.created_at >= NOW() - INTERVAL '${REPLY_RESERVATION_HOLD_HOURS} hours'))`,
  );
}

// An accepted reply reservation is itself the durable provider receipt when
// Twilio's ordinary sms_log insert failed. A cleanup may remove it only after
// a different, non-reservation row proves the same provider handoff. Prefer
// exact SID identity. Older callers that promoted without passing a SID retain
// a narrow fallback: the same endpoints/body, created between reservation
// creation and promotion. A later delivery callback can move both rows to a
// terminal failed/undelivered/canceled status without changing that identity.
// Push receipts have no Twilio SID. A real push notification id is exact
// identity even when a deduped receipt predates the new reservation; without
// one, channel/type/body remain bounded to the reservation promotion window.
function preserveSoleAcceptedReplyReceipts(query) {
  const nonReservation = SEND_RESERVATION_MARKERS
    .map(marker => `COALESCE(receipt.metadata->>'${marker}', 'false') <> 'true'`)
    .join(' AND ');
  return query.whereRaw(`NOT (
    sms_log.status IN ('sent', 'delivered', 'failed', 'undelivered', 'canceled')
    AND COALESCE(sms_log.metadata->>'provider_outcome', '') = 'accepted'
    AND NOT EXISTS (
      SELECT 1
      FROM sms_log receipt
      WHERE receipt.id <> sms_log.id
        AND receipt.direction = 'outbound'
        AND receipt.status IN ('queued', 'sent', 'delivered', 'failed', 'undelivered', 'canceled')
        AND (
          receipt.twilio_sid ~* '^(SM|MM)[a-f0-9]{32}$'
          OR ((receipt.from_phone = 'push'
              OR receipt.metadata->>'push_settled_without_proof' = 'true')
            AND receipt.metadata->>'channel' = 'push'
            AND receipt.metadata->>'providerAccepted' = 'true')
        )
        AND ${nonReservation}
        AND (
          (sms_log.twilio_sid IS NOT NULL AND receipt.twilio_sid = sms_log.twilio_sid)
          OR (
            sms_log.twilio_sid IS NULL
            AND sms_log.metadata->>'provider_channel' = 'push'
            AND (receipt.from_phone = 'push'
              OR receipt.metadata->>'push_settled_without_proof' = 'true')
            AND receipt.to_phone = sms_log.to_phone
            AND receipt.message_body IS NOT DISTINCT FROM sms_log.message_body
            AND receipt.message_type IS NOT DISTINCT FROM sms_log.message_type
            AND receipt.metadata->>'channel' = 'push'
            AND receipt.metadata->>'providerAccepted' = 'true'
            AND (
              (NULLIF(receipt.metadata->>'push_notification_id', '') IS NOT NULL
                AND sms_log.metadata->>'provider_message_id'
                  = 'push:' || (receipt.metadata->>'push_notification_id'))
              OR ((NULLIF(receipt.metadata->>'push_notification_id', '') IS NULL
                  OR NULLIF(sms_log.metadata->>'provider_message_id', '') IS NULL)
                AND receipt.created_at >= sms_log.created_at
                AND receipt.created_at <= sms_log.updated_at)
            )
          )
          OR (
            sms_log.twilio_sid IS NULL
            AND COALESCE(sms_log.metadata->>'provider_channel', 'sms') <> 'push'
            AND receipt.from_phone = sms_log.from_phone
            AND receipt.to_phone = sms_log.to_phone
            AND receipt.message_body IS NOT DISTINCT FROM sms_log.message_body
            AND receipt.created_at >= sms_log.created_at
            AND receipt.created_at <= sms_log.updated_at
          )
        )
    )
  )`);
}

// ─────────────────────────────────────────────────────────────────────────
// Lifecycle: create / release / promote a review-ask reservation.
//
// Every function below accepts a `trx` (or falls back to the module-level
// db) so a caller already holding the request-row lock in a transaction
// keeps the reservation write inside it.
// ─────────────────────────────────────────────────────────────────────────

let dbSingleton = null;
function defaultDb() {
  if (!dbSingleton) dbSingleton = require('../../models/db');
  return dbSingleton;
}

// Idempotent: reuses an existing UNRESOLVED reservation for this exact
// review_request_id instead of ever inserting a second one. Codex #4331 P2
// (structural pass, finding 2): a retry after a lost COMMIT acknowledgement
// (the write actually landed, but the caller never saw the response) used
// to insert a SECOND 'sending' row, and a later definitive not_sent deleted
// only the one it knew about — the other stood as ask-spacing evidence for
// the full 72h with nothing behind it. The caller is expected to already
// hold the request row's lock (the conditional status UPDATE the ask-branch
// callers run first) so this lookup-then-insert can't itself race a second
// reservation for the same request.
// Reuse is bounded by REVIEW_ASK_RESERVATION_HOLD_HOURS (the ask-spacing
// window, NOT the general-reader hide — that stays unconditional, see the
// REBUTTED FINDING note above): an existing reservation older than its own
// spacing window is RENEWED in place (same row, created_at/updated_at reset
// to now) rather than reused as-is or replaced — see the comment at the
// renewal site for why (codex #4331 P1, pre-push audit on the seam itself).
async function reserveForRequest({ trx, request, to, body, fromPhone, extraMetadata = {}, messageType = 'review', adminUserId = null }) {
  const conn = trx || defaultDb();
  const existing = await conn('sms_log')
    .where({ status: 'sending', customer_id: request.customer_id, direction: 'outbound' })
    .whereRaw("metadata->>'review_request_id' = ?", [String(request.id)])
    .whereRaw(`metadata->>'${REVIEW_ASK_MARKER}' = 'true'`)
    .first('id', 'created_at');
  if (existing) {
    const ageMs = Date.now() - new Date(existing.created_at).getTime();
    if (ageMs < REVIEW_ASK_RESERVATION_HOLD_MS) {
      return { id: existing.id, reservedAt: new Date(existing.created_at), requestId: request.id, reused: true, customerId: request.customer_id };
    }
    // codex #4331 P1 (pre-push audit on the seam itself): an unresolved
    // reservation older than its own ask-spacing window is from a PRIOR
    // attempt whose spacing math is already over — reusing its stale
    // created_at as-is would compute a NEW retryAt in the past
    // (uncertain-outcome handling adds ASK_SPACING_MS to reservedAt), and
    // lastManualAskAt / _unresolvedAskHold would anchor the next hold on a
    // timestamp from an attempt that ended a long time ago, WHILE this new
    // attempt is relying on the same row as its own in-flight marker. (This
    // is purely a spacing-correctness fix — the row is excluded from
    // general readers unconditionally either way, at any age.)
    //
    // RENEWED IN PLACE (chosen over delete+insert): the SAME row keeps its
    // id — nothing downstream ever sees a second row, so releaseUnsent /
    // promote / the general-reader predicates all keep working against
    // whichever id a caller already holds. Resetting created_at (and
    // updated_at) to now is the write that keeps spacing correct for the
    // new attempt (retryAt / lastManualAskAt compute off the fresh
    // timestamp instead of a stale one already in the past) and keeps it
    // inside the window reconcileStrandedSends' stale-reservation count
    // uses, since it is actively being retried, not abandoned. A
    // delete+insert would reach the same spacing correctness but hands out
    // a new id for no benefit and reintroduces a (small) window where the
    // row briefly doesn't exist at all inside the same transaction.
    const renewedAt = new Date();
    await conn('sms_log').where({ id: existing.id, status: 'sending' }).update({
      from_phone: fromPhone,
      to_phone: to,
      message_body: body,
      created_at: renewedAt,
      updated_at: renewedAt,
    });
    return { id: existing.id, reservedAt: renewedAt, requestId: request.id, reused: true, renewed: true, customerId: request.customer_id };
  }
  const reservedAt = new Date();
  const [reservation] = await conn('sms_log').insert({
    customer_id: request.customer_id,
    direction: 'outbound',
    from_phone: fromPhone,
    to_phone: to,
    message_body: body,
    status: 'sending',
    message_type: messageType,
    admin_user_id: adminUserId,
    metadata: JSON.stringify({ [REVIEW_ASK_MARKER]: true, review_request_id: request.id, ...extraMetadata }),
    created_at: reservedAt,
    updated_at: reservedAt,
  }).returning('id');
  if (!reservation?.id) throw new Error(`Could not reserve review ask before sending (requestId=${request.id})`);
  return { id: reservation.id, reservedAt, requestId: request.id, reused: false, customerId: request.customer_id };
}

// Deletes every unresolved review-ask reservation for a request. This is
// the ONE routine every "proven this ask was not/no-longer usably delivered"
// exit calls — a real send stamped sent, a definitive not_sent, a blocked
// policy refusal, a claim lost to another sender, or a stranded-send sweep
// that proved no delivery. Deletes rather than merely marking, matching the
// pre-existing convention (releaseReviewSmsReservation): the request row
// itself, not this placeholder, is the durable record.
// codex #4333 P2 (GitHub round, "scope reservation lookup to the request
// customer"): sms_log has single-column indexes on customer_id, direction,
// message_type and created_at — none on status or the jsonb metadata this
// lookup filters on. Passing customerId (every caller has it — the
// request/reservation it's already holding) lets Postgres combine the
// customer_id and direction indexes via a bitmap scan instead of a full
// table scan on every send attempt; no new index required. Semantics are
// unchanged — customerId is an optional narrowing predicate, never the
// identity (review_request_id + the marker still are).
async function releaseUnsent({ trx, requestId, customerId }) {
  if (!requestId) return 0;
  const conn = trx || defaultDb();
  const query = conn('sms_log').where({ status: 'sending', direction: 'outbound' });
  if (customerId) query.where({ customer_id: customerId });
  return query
    .whereRaw("metadata->>'review_request_id' = ?", [String(requestId)])
    .whereRaw(`metadata->>'${REVIEW_ASK_MARKER}' = 'true'`)
    .del();
}

// Deletes one reservation row by its own id — for a caller (the
// admin-communications.js composer seam) that tracks the reservation by id
// rather than by review_request_id (its reservation metadata carries no
// review_request_id; the row is correlated to the send purely through the
// caller's own in-memory state).
async function releaseById({ trx, id }) {
  if (!id) return 0;
  const conn = trx || defaultDb();
  return conn('sms_log').where({ id }).del();
}

// Turn an ask reservation into durable delivery evidence: the provider
// accepted, so this is no longer an unresolved in-flight marker and the
// expiry sweep must never reclaim it.
//
// codex #4333 P1 (child-branch pre-push audit, "deduplicate promoted
// reservations against the actual provider log"): promote() is reached
// only when the accepted send's OWN separately-logged provider row exists
// or should exist independently of this placeholder (sendCustomerMessage
// logs the real send under the same metadata.review_request_id on its own
// — this reservation is redundant evidence, kept only in case that log
// write itself is what failed). Promoting unconditionally would leave TWO
// 'sent' outbound rows for one ask whenever the FAILURE was actually in the
// review_requests stamp or the reservation release, not the provider log:
// lastManualAskAt (review-ask-history.js) pairs at most one log row per
// review_requests.sms_sent_at, so the second row reads as an unmatched
// manual ask and can permanently stop a cadence (manual_ask_recent) that
// never saw a real manual send — and every OTHER general reader that
// counts raw outbound rows (customer-health's engagement score,
// signal-detector's NO_RESPONSE_MULTIPLE) double-counts the same delivered
// ask too. Consolidating HERE, before promoting, is what keeps every one
// of those readers correct at once without teaching each of them to
// correlate two rows by review_request_id — the invariant (at most one
// 'sent' row per delivered ask) holds at write time instead.
async function promote({ trx, reservation }) {
  if (!reservation?.id) return false;
  const conn = trx || defaultDb();
  const logger = require('../logger');
  try {
    if (reservation.requestId) {
      let evidenceQuery = conn('sms_log').where({ direction: 'outbound' });
      if (reservation.customerId) evidenceQuery = evidenceQuery.where({ customer_id: reservation.customerId });
      const realEvidence = await evidenceQuery
        .whereIn('status', ['sent', 'delivered'])
        .whereNot('id', reservation.id)
        .whereRaw("metadata->>'review_request_id' = ?", [String(reservation.requestId)])
        .first('id');
      if (realEvidence) {
        // The real send already has its own row — this placeholder IS the
        // duplicate. Release it instead of promoting a second 'sent' row.
        await conn('sms_log').where({ id: reservation.id }).del();
        logger.warn(`[review] SMS accepted but its request row is unstamped — a separately-logged provider row already exists, so the reservation was released instead of promoted (requestId=${reservation.requestId})`);
        return true;
      }
    }
    const promoted = await conn('sms_log').where({ id: reservation.id, status: 'sending' })
      .update({ status: 'sent', updated_at: new Date() });
    if (!promoted) return false;
    logger.warn(`[review] SMS accepted but its request row is unstamped — reservation kept as delivery evidence (requestId=${reservation.requestId || 'n/a'})`);
    return true;
  } catch (err) {
    logger.warn(`[review] review SMS reservation promotion failed (requestId=${reservation.requestId || 'n/a'}): ${err.message}`);
    return false;
  }
}

// Count of unresolved review-ask reservations older than the ask-spacing
// window — an operator-facing signal, not a cleanup action: reconciled and
// released via reconcileStrandedSends when its review_requests claim
// covers them; folded into that sweep's own log line (staleReservations=N)
// when it doesn't, so a stuck placeholder from a crash before delivery is
// visible without a dedicated view (the smallest honest exposure, per the
// pre-push audit — not a new reconciliation view).
async function countStaleUnresolved({ trx } = {}) {
  const conn = trx || defaultDb();
  const row = await conn('sms_log')
    .where({ status: 'sending', direction: 'outbound' })
    .whereRaw(`metadata->>'${REVIEW_ASK_MARKER}' = 'true'`)
    .where('created_at', '<', new Date(Date.now() - REVIEW_ASK_RESERVATION_HOLD_MS))
    .count('* as c')
    .first();
  return parseInt(row?.c || 0, 10);
}

// Durable ownership for a release that could not be written (codex #4331
// P2): a caller's release attempt gets ONE retry of its own (via
// stampWithRetry at the call site) before it gives up — if the retried
// delete ALSO throws, the caller marks the reservation `release_pending`
// here rather than abandoning it after that single failure. This sweep is
// the backstop: it retries the SAME delete on every marked row, so a
// transient outage does not leave a reservation hidden from every general
// reader (and permanently counted stale) with nothing left holding it
// accountable. Called from reconcileStrandedSends alongside
// countStaleUnresolved, so it runs on the existing cron cadence rather
// than a new one. Also sweeps billing-text-leg-dedupe.js's claims, which
// use the same release_pending mark when their own delete keeps failing
// after a definite outcome.
async function releasePending({ trx } = {}) {
  const conn = trx || defaultDb();
  const logger = require('../logger');
  const marked = await conn('sms_log')
    .where({ status: 'sending' })
    .where(function reviewAskOrBillingClaim() {
      this.whereRaw(`metadata->>'${REVIEW_ASK_MARKER}' = 'true'`)
        .orWhereRaw(`metadata->>'${BILLING_TEXT_LEG_CLAIM_MARKER}' = 'true'`);
    })
    .whereRaw("metadata->>'release_pending' = 'true'")
    .select('id');
  let released = 0;
  for (const row of marked) {
    try {
      const deleted = await conn('sms_log').where({ id: row.id }).del();
      if (deleted) released += 1;
    } catch (err) {
      logger.warn(`[review] pending reservation release retry failed (id=${row.id}): ${err.message}`);
    }
  }
  return released;
}

module.exports = {
  isUnresolvedReviewAskReservation,
  isUnresolvedSendReservation,
  isNeverSentSms,
  NEVER_SENT_STATUSES,
  excludeUnresolvedSendReservations,
  preserveSoleAcceptedReplyReceipts,
  SEND_RESERVATION_MARKERS,
  BILLING_TEXT_LEG_CLAIM_MARKER,
  REPLY_RESERVATION_HOLD_HOURS,
  REVIEW_ASK_RESERVATION_HOLD_HOURS,
  REVIEW_ASK_MARKER,
  reserveForRequest,
  releaseUnsent,
  releaseById,
  promote,
  countStaleUnresolved,
  releasePending,
};
