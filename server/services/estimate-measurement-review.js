// "Does the lawn size look off?" — the customer challenge flow for the
// treatable-area line on the estimate (owner GO 2026-08-12).
//
// Design constraints, all owner rulings:
// - The customer NEVER self-adjusts the priced area (a customer-set basis
//   reintroduces shown ≠ billed). A challenge parks a review request for the
//   office; the estimate stays exactly as sent until the office re-measures
//   and sends a revision.
// - No customer comms from this flow — the sheet's success state is the
//   confirmation, and the office sends any follow-up (owner sends all comms).
// - No tech-visit promise anywhere in the copy (owner 2026-08-12: verify-on-
//   first-visit wording writes a work order for the field tech).
//
// Mechanism reuse (find-the-existing-mechanism rule): rides the same
// `service_requests` table + open-request unique index the add-service flow
// uses (migration 20260606000001) — `requested_service` is a DEDICATED key
// ('lawn_area_review') so a re-measure request can coexist with a real
// "add lawn care" request on the same estimate, while duplicate OPEN
// re-measures dedupe on the partial unique index exactly like add-service.

const db = require('../models/db');
const logger = require('./logger');
const NotificationService = require('./notification-service');
const {
  INACTIVE_ESTIMATE_STATUSES,
  SOURCE_PUBLIC_ESTIMATE,
  OPEN_REQUEST_TERMINAL_STATUSES,
  resolveEstimateCustomer,
} = require('./estimate-add-service-request');

const MEASUREMENT_REVIEW_SERVICE_KEY = 'lawn_area_review';
const TREE_SHRUB_REVIEW_SERVICE_KEY = 'tree_shrub_area_review';
const MEASUREMENT_REVIEW_SCOPES = new Set(['lawn', 'tree_shrub']);
const MAX_REPORTED_PALM_COUNT = 200;

// Chip set shown on the sheet — keys are the API contract, labels are what
// the office reads on the request. Free-text arrives separately via `note`.
const MEASUREMENT_REVIEW_REASONS = {
  less_lawn: 'We have less lawn than that',
  rock_or_beds: 'Part of the yard is rock or beds',
  new_pool_or_landscaping: 'New pool or landscaping',
  fenced_area: "A fenced area shouldn't be treated",
  bigger: "It's bigger than that",
};

// Tree & Shrub chip set (owner 2026-12-15, Fable-trimmed to 4 actionable chips).
const TREE_SHRUB_REVIEW_REASONS = {
  different_palm_count: 'Palm count looks off',
  leave_palms_out: 'Leave palms out',
  smaller_beds: 'Plant beds look smaller',
  larger_beds: 'Plant beds look larger',
};

function cleanText(value, max = 500) {
  return String(value || '').replace(/[<>]/g, '').trim().slice(0, max);
}

function normalizeScope(raw) {
  if (raw === undefined) return 'lawn';
  if (typeof raw !== 'string') return null;
  return MEASUREMENT_REVIEW_SCOPES.has(raw) ? raw : null;
}

// Strict integer parser (0..200) that avoids the JS falsy-zero trap:
// "" / null / undefined / invalid strings return null (absent), while 0 / "0" return 0.
function normalizeReportedPalmCount(raw, scope = 'tree_shrub') {
  if (scope !== 'tree_shrub') return null;
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw >= 0 && raw <= MAX_REPORTED_PALM_COUNT ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d{1,3}$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isInteger(parsed) && parsed >= 0 && parsed <= MAX_REPORTED_PALM_COUNT ? parsed : null;
  }
  return null;
}

function normalizeReasons(reasons, scope = 'lawn') {
  if (!Array.isArray(reasons)) return [];
  const allowed = scope === 'tree_shrub' ? TREE_SHRUB_REVIEW_REASONS : MEASUREMENT_REVIEW_REASONS;
  const seen = new Set();
  const keys = [];
  for (const raw of reasons) {
    const key = String(raw || '').trim();
    if (Object.prototype.hasOwnProperty.call(allowed, key) && !seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }
  return keys;
}

function isMeasurementReviewEligible(estimate) {
  if (!estimate) return false;
  const status = String(estimate.status || '').toLowerCase();
  return !INACTIVE_ESTIMATE_STATUSES.includes(status);
}

// The FULL customer-viewability contract (publication, expiry, archive,
// linkage-invalidation) — codex #3376 r2: a leaked draft/archived/past-
// expiry token must not be able to park a request, resolve a customer, or
// ring the office for an estimate every customer-facing read already
// refuses. Lazy require: estimate-public itself requires this service only
// inside its route handler, so the cycle never bites at load time.
function defaultViewabilityCheck(estimate) {
  const { isEstimateCustomerViewable } = require('../routes/estimate-public');
  return isEstimateCustomerViewable(estimate);
}

function isReviewableForBasis(estimate, basis, viewabilityCheck) {
  return !!estimate && !!basis && viewabilityCheck(estimate) && isMeasurementReviewEligible(estimate);
}

async function createEstimateMeasurementReview({
  estimateToken,
  scope,
  reasons,
  note,
  reportedPalmCount,
  database = db,
  viewabilityCheck = defaultViewabilityCheck,
  // callSideBlockedFor(dbx, estimateRow) -> Promise<bool> — the DURABLE
  // call-side linkage verdict (AGENTS.md call-pipeline fail-closed rules),
  // re-checked INSIDE the transaction on the locked row (local audit P0:
  // call processing can invalidate the linkage after the route's pre-check,
  // and the service must not create/link a customer from wrong-lead data).
  // Reads through the transaction connection so the verdict is consistent
  // with the locked row. Default fail-OPEN only for direct unit callers;
  // the route always passes the real check.
  callSideBlockedFor = async () => false,
  // basisFor(estimateRow, scope) -> Promise<object | null> — the basis
  // built by the route from the SAME helpers that render the basis line.
  // Called TWICE: pre-lock for the fast 404 (estimates without that scope's
  // basis are indistinguishable from an unknown token) and AGAIN on the
  // LOCKED row (local audit P1: a concurrent revision can change or remove
  // the basis while this request waits — stored metadata must come from the
  // locked row, never the pre-lock read).
  basisFor = () => null,
} = {}) {
  const token = String(estimateToken || '').trim();
  const normalizedScope = normalizeScope(scope);
  if (!token || !normalizedScope) {
    const err = new Error('Estimate not found');
    err.status = 404;
    throw err;
  }

  const reasonKeys = normalizeReasons(reasons, normalizedScope);
  const cleanNote = cleanText(note, 500);
  const parsedPalmCount = normalizeReportedPalmCount(reportedPalmCount, normalizedScope);

  const estimate = await database('estimates').where({ token }).first();
  // All three gates, all 404 (indistinguishable): the full customer-
  // viewability contract; this flow's own accepted/declined exclusion (a
  // customer who accepted the price challenges through the office, not the
  // sheet — viewability alone still renders accepted estimates); and the
  // scope's basis requirement (no basis for this scope, no challenge).
  const preLockBasis = estimate ? await basisFor(estimate, normalizedScope) : null;
  if (!isReviewableForBasis(estimate, preLockBasis, viewabilityCheck)) {
    const err = new Error('Estimate not found');
    err.status = 404;
    throw err;
  }

  // Content validation only AFTER the token has fully cleared the public
  // eligibility gates (codex #3376 final head P0): a 400 for an unknown-but-
  // well-formed token would only fire while the gate is LIVE, letting
  // anonymous probes distinguish gate state and breaking the required
  // gate-off/unknown/malformed 404 indistinguishability. A real customer
  // with an empty sheet still gets the helpful 400.
  if (!reasonKeys.length && !cleanNote && parsedPalmCount === null) {
    const err = new Error('Tell us what looks off so we can re-check it.');
    err.status = 400;
    throw err;
  }

  // Serialize per-estimate (codex #3376 P1): two concurrent first-time POSTs
  // for an estimate with no linked customer would BOTH reach the attach-or-
  // create resolver and mint duplicate customer profiles before either
  // insert hits the dedupe index. A row lock on the estimate makes the
  // second request wait, see the first's customer_id backfill, and dedupe
  // normally. Falls back to unserialized on databases without transaction
  // support (unit-test mocks) — the route always passes knex.
  const serialized = typeof database.transaction === 'function';
  const runSerialized = serialized
    ? (fn) => database.transaction(async (trx) => {
      await trx('estimates').where({ id: estimate.id }).forUpdate().first();
      const locked = await trx('estimates').where({ id: estimate.id }).first();
      return fn(trx, locked || estimate);
    })
    : (fn) => fn(database, estimate);
  const outcome = await runSerialized(async (dbx, lockedEstimate) => {
    // Re-validate EVERYTHING on the LOCKED row (local audit P1s): a
    // concurrent accept/decline/archive/expiry/linkage-invalidation — or a
    // revision that changes/removes the basis — can commit while this
    // request waited on the lock. Status checks and the basis both re-derive
    // from the locked row; the stored metadata is the locked basis, never
    // the pre-lock read.
    const lockedBasis = await basisFor(lockedEstimate, normalizedScope);
    if (!isReviewableForBasis(lockedEstimate, lockedBasis, viewabilityCheck)) {
      const err = new Error('Estimate not found');
      err.status = 404;
      throw err;
    }
    // Call-side verdict on the LOCKED row, through the trx connection
    // (local audit P0) — fail closed before any customer/request write.
    if (await callSideBlockedFor(dbx, lockedEstimate)) {
      const err = new Error('Estimate not found');
      err.status = 404;
      throw err;
    }
    return createReviewRow({
      database: dbx,
      estimate: lockedEstimate,
      scope: normalizedScope,
      reasonKeys,
      cleanNote,
      reportedPalmCount: parsedPalmCount,
      basis: lockedBasis,
      serialized,
    });
  });

  // Office notification AFTER the transaction commits (local audit P1):
  // inside the trx a later commit failure would leave a notification
  // pointing at a rolled-back request, and notifyAdmin's own DB/network
  // round-trips would hold the estimate row lock for their duration.
  if (outcome.notify) {
    await sendOfficeNotification(database, outcome.notify);
    delete outcome.notify;
  }
  return outcome;
}

// notifyAdmin swallows persistence errors and resolves null/suppressed
// rather than rejecting, and this is the flow's ONLY handoff — retry once,
// then log LOUDLY; the request row stands either way (extension-route
// pattern).
// `kind` names the office-request flavor riding this delivery core: the bell
// category (must appear in notification-bell-policy's lists) and the log/lock
// tag. The measurement review is the original; the soft-exit change request
// (estimate-change-request.js) rides the same core so the one-request/one-bell
// contract is implemented once.
const MEASUREMENT_REVIEW_KIND = { category: 'estimate_measurement_review', tag: 'estimate-measurement-review', lock: 'measurement-review-notify' };

async function sendOfficeNotification(database, { subject, description, customerId, estimateId, requestId, buttons }, kind = MEASUREMENT_REVIEW_KIND) {
  const attempt = () => NotificationService.notifyAdmin(
    kind.category,
    subject,
    description,
    {
      // Deep-link to the Customer 360 PANEL (codex #3376: the standalone
      // requests page is gone; note the ?customerId=<id> panel form).
      link: `/admin/customers?customerId=${customerId}`,
      metadata: { estimateId, requestId, customerId, ...(buttons ? { buttons } : {}) },
      // A kind that is direct customer communication rings by DEFAULT — a
      // saved owner override for the category still wins (bellDefault sits
      // below the override in the policy; bell:true would not).
      ...(kind.bell ? { bellDefault: true } : {}),
    }
  ).catch((err) => {
    logger.error(`[${kind.tag}] admin notification threw for request ${requestId}: ${err.message}`);
    return null;
  });
  // ATOMIC delivery claim (codex #3376 P1: the commit lands before the send,
  // so a concurrent retry could re-arm between commit and a post-send stamp
  // and double-ring the office). Claim-before-send: the conditional
  // jsonb_set only fires where notifiedAt is absent — exactly one caller
  // wins; losers return silently. If BOTH send attempts then fail, the
  // claim is cleared (best effort) so a later customer retry re-arms; the
  // crash window between claim and clear degrades to the loud FAILED-TWICE
  // log + the office sweep, never to a double bell (one-request/one-bell
  // contract).
  // Ownership fence (codex #3376 P1): a sender that outlives its own lease
  // must not complete or clear a SUCCESSOR's lease — every claim carries a
  // unique token, and both completion updates are conditioned on it.
  const leaseToken = require('crypto').randomUUID();
  let claimed = 0;
  try {
    claimed = await database('service_requests')
      .where({ id: requestId })
      .whereRaw("COALESCE(pricing_revision->>'notifiedAt', '') = ''")
      .whereRaw(
        "(COALESCE(pricing_revision->>'notifyLeaseAt', '') = '' OR (pricing_revision->>'notifyLeaseAt')::timestamptz < NOW() - interval '10 minutes')"
      )
      .update({
        pricing_revision: database.raw(
          "jsonb_set(jsonb_set(COALESCE(pricing_revision, '{}'::jsonb), '{notifyLeaseAt}', to_jsonb(NOW()::text)), '{notifyLeaseToken}', to_jsonb(?::text))",
          [leaseToken]
        ),
      });
  } catch (err) {
    logger.warn(`[${kind.tag}] notify lease claim failed for request ${requestId}: ${err.message} — skipping send (a retry will re-arm)`);
    return;
  }
  if (!claimed) return; // another sender holds a fresh lease or delivery is done

  const markDelivered = async () => {
    try {
      await database('service_requests')
        .where({ id: requestId })
        .whereRaw("pricing_revision->>'notifyLeaseToken' = ?", [leaseToken])
        .update({
          pricing_revision: database.raw(
            "jsonb_set(COALESCE(pricing_revision, '{}'::jsonb) - 'notifyLeaseAt' - 'notifyLeaseToken', '{notifiedAt}', to_jsonb(NOW()::text))"
          ),
        });
    } catch (err) {
      // The fresh lease still guards double-rings for its window; a later
      // retry after expiry re-sends — an extra bell beats a lost one.
      logger.warn(`[${kind.tag}] notifiedAt stamp failed for request ${requestId}: ${err.message}`);
    }
  };
  const releaseLease = async () => {
    try {
      await database('service_requests')
        .where({ id: requestId })
        .whereRaw("pricing_revision->>'notifyLeaseToken' = ?", [leaseToken])
        .update({
          pricing_revision: database.raw("COALESCE(pricing_revision, '{}'::jsonb) - 'notifyLeaseAt' - 'notifyLeaseToken'"),
        });
    } catch (err) {
      logger.warn(`[${kind.tag}] notify lease release failed for request ${requestId}: ${err.message}`);
    }
  };

  // Crash-idempotent send (codex #3376 P2): the bell INSERT itself must not
  // duplicate. Two windows exist around the lease alone — a crash between
  // insert and the notifiedAt stamp (lease expires, retry re-inserts), and a
  // send outliving its lease (successor + zombie both insert). Both senders
  // therefore serialize on a per-request advisory xact lock held ACROSS the
  // existence check AND the send: a successor waits out a live zombie, then
  // sees its bell and stamps without inserting; a crashed sender's lock
  // releases automatically and its bell (if inserted) is found by the check.
  // suppressed:true stays POLICY (terminal success, no retry, no loud error).
  // `rang`: this send wrote a fresh bell row (not the crash-recovery find of an earlier sender's row, not a
  // policy-withheld bell). Only then does the push page the phones, below, after the stamp.
  let rang = false;
  const deliver = async () => {
    const first = await attempt();
    if (first?.suppressed) {
      logger.info(`[${kind.tag}] admin notification suppressed by policy for request ${requestId}`);
      return true;
    }
    if (first?.id) { rang = true; return true; }
    const second = await attempt();
    if (second?.id && !second.suppressed) rang = true;
    return !!(second?.suppressed || second?.id);
  };

  let delivered = false;
  if (typeof database.transaction === 'function') {
    delivered = await database.transaction(async (trx) => {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`${kind.lock}:${requestId}`]);
      const existingBell = await trx('notifications')
        .where({ recipient_type: 'admin', category: kind.category })
        .whereRaw("metadata->>'requestId' = ?", [String(requestId)])
        .first()
        .catch(() => null);
      if (existingBell) return true; // crash-after-insert recovery: bell exists
      return deliver();
    }).catch((err) => {
      logger.error(`[${kind.tag}] notify lock/send failed for request ${requestId}: ${err.message}`);
      return false;
    });
  } else {
    // Unit-test mocks without transaction support — best-effort path.
    delivered = await deliver();
  }

  if (delivered) {
    await markDelivered();
    // Not awaited: the customer's request must not wait on a push provider. pushOfficeAsk never throws.
    if (rang && kind.pushAsk) void pushOfficeAsk(database, { subject, customerId, requestId });
    return;
  }
  await releaseLease();
  logger.error(`[${kind.tag}] admin notification FAILED TWICE for request ${requestId} — request row stands, office unnotified; customer retries will re-arm the send`);
}


// The phone page for a customer's change or call request on an estimate. Runs after the bell
// row exists and the delivery stamp is written, outside the lock transaction, without holding the caller. Never
// throws.
async function pushOfficeAsk(database, { subject, customerId, requestId }) {
  try {
    const { pushPortalAsk, customerShortName } = require('./portal-ask-push');
    const calling = /^call requested/i.test(String(subject || ''));
    await pushPortalAsk({
      itemKey: `estimate-request:${requestId}`,
      title: calling ? 'Call a customer about an estimate' : 'Change an estimate for a customer',
      body: `${await customerShortName(customerId, database)} ${calling ? 'asked for a call about an estimate' : 'asked for a change to an estimate'}`,
      link: `/admin/customers?customerId=${encodeURIComponent(customerId)}`,
      customerId,
    });
  } catch (err) {
    logger.warn(`[portal-ask-push] estimate request push failed for request ${requestId}: ${err.message}`);
  }
}

// Outcome for a deduped submission: success, plus a re-armed notification
// payload when the existing open request has NO delivery stamp — both
// original attempts failed and the deep-link notification is the office's
// only route to the request (codex #3376 P2).
const NOTIFY_LEASE_MS = 10 * 60 * 1000;

function dedupedOutcome(existingRow, estimateId, nowMs = Date.now()) {
  let revision = null;
  try {
    const rawRev = existingRow.pricing_revision;
    revision = typeof rawRev === 'string' ? JSON.parse(rawRev) : rawRev;
  } catch { revision = null; }
  if (!revision) revision = {};
  if (revision.notifiedAt) return { success: true, deduped: true };
  // A FRESH lease means another sender is mid-flight — don't double-arm. A
  // stale lease means that sender died between claim and send (codex #3376
  // P1: a permanent claim would lose the workflow's only handoff forever);
  // the lease expiring re-arms delivery on the next customer retry.
  const leaseAt = Date.parse(revision.notifyLeaseAt) || 0;
  if (leaseAt && nowMs - leaseAt < NOTIFY_LEASE_MS) return { success: true, deduped: true };
  const isCallback = existingRow.requested_service === 'estimate_callback_request'
    || revision.type === 'estimate_callback_request';
  const buttonField = isCallback
    ? require('./alert-call-button').callButtonField({ customerId: existingRow.customer_id, estimateId })
    : {};
  return {
    success: true,
    deduped: true,
    notify: {
      subject: existingRow.subject,
      description: existingRow.description,
      customerId: existingRow.customer_id,
      estimateId,
      requestId: existingRow.id,
      ...buttonField,
    },
  };
}

function positiveIntOrNull(raw) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function palmCountPhrase(n) {
  return `${n} ${n === 1 ? 'palm' : 'palms'}`;
}

function formatTreeShrubShownLine(shownBedAreaSqFt, shownPalmCount) {
  if (shownBedAreaSqFt && shownPalmCount) {
    return `Estimate priced ${palmCountPhrase(shownPalmCount)} and about ${shownBedAreaSqFt.toLocaleString()} sq ft of plant beds.`;
  }
  if (shownBedAreaSqFt) {
    return `Estimate priced about ${shownBedAreaSqFt.toLocaleString()} sq ft of plant beds (no palms priced).`;
  }
  return shownPalmCount ? `Estimate priced ${palmCountPhrase(shownPalmCount)}.` : null;
}

function buildTreeShrubReviewRecord({ estimate, estimateNumber, reasonKeys, cleanNote, reportedPalmCount, basis }) {
  const safeBasis = basis || {};
  const reasonLabels = reasonKeys.map((k) => TREE_SHRUB_REVIEW_REASONS[k]);
  const shownBedAreaSqFt = positiveIntOrNull(safeBasis.bedAreaSqFt);
  const shownPalmCount = Number.isInteger(safeBasis.palmCount) && safeBasis.palmCount > 0 ? safeBasis.palmCount : null;
  const shownSource = cleanText(safeBasis.source, 80) || null;
  const address = cleanText(estimate.address, 140) || null;
  const shownLine = formatTreeShrubShownLine(shownBedAreaSqFt, shownPalmCount);
  const reportedLine = reportedPalmCount !== null ? `Customer reported: ${palmCountPhrase(reportedPalmCount)}.` : null;

  return {
    serviceKey: TREE_SHRUB_REVIEW_SERVICE_KEY,
    subject: `Re-check palms/beds for estimate #${estimateNumber}`,
    description: [
      `Customer says the palms or plant beds look off on estimate ${estimateNumber}${address ? ` (${address})` : ''}.`,
      shownLine,
      reportedLine,
      reasonLabels.length ? `Reasons: ${reasonLabels.join('; ')}.` : null,
      cleanNote ? `Customer note: ${cleanNote}` : null,
      'Re-check and send a revised estimate; the sent estimate stays as-is until then but still expires on its normal date.',
    ].filter(Boolean).join(' '),
    pricingRevision: {
      type: TREE_SHRUB_REVIEW_SERVICE_KEY,
      reasons: reasonKeys,
      note: cleanNote || null,
      shownBedAreaSqFt,
      shownPalmCount,
      reportedPalmCount,
      shownSource,
    },
  };
}

function buildLawnReviewRecord({ estimateNumber, reasonKeys, cleanNote, basis }) {
  const reasonLabels = reasonKeys.map((k) => MEASUREMENT_REVIEW_REASONS[k]);
  const shownSqFt = positiveIntOrNull(basis && basis.sqft);
  const shownSource = cleanText(basis && basis.source, 80) || null;
  const shownLine = shownSqFt ? `Estimate showed ${shownSqFt.toLocaleString()} sq ft${shownSource ? ` (${shownSource})` : ''}.` : null;
  return {
    serviceKey: MEASUREMENT_REVIEW_SERVICE_KEY,
    subject: `Re-measure lawn for estimate #${estimateNumber}`,
    description: [
      `Customer says the treatable lawn area looks off on estimate ${estimateNumber}.`,
      reasonLabels.length ? `Reasons: ${reasonLabels.join('; ')}.` : null,
      shownLine,
      cleanNote ? `Customer note: ${cleanNote}` : null,
      'Re-measure and send a revised estimate; the sent estimate stays as-is until then but still expires on its normal date.',
    ].filter(Boolean).join(' '),
    pricingRevision: { type: 'lawn_area_review', reasons: reasonKeys, note: cleanNote || null, shownSqFt, shownSource },
  };
}

async function createReviewRow({ database, estimate, scope = 'lawn', reasonKeys, cleanNote, reportedPalmCount = null, basis, serialized = false }) {
  const estimateNumber = estimate.estimate_number || estimate.estimate_slug || estimate.id;
  const record = scope === 'tree_shrub'
    ? buildTreeShrubReviewRecord({ estimate, estimateNumber, reasonKeys, cleanNote, reportedPalmCount, basis })
    : buildLawnReviewRecord({ estimateNumber, reasonKeys, cleanNote, basis });
  // Pre-insert dedupe. Under the serialized path this runs while HOLDING the
  // estimate row lock, so it is authoritative — and it must be, because on
  // Postgres a 23505 unique violation ABORTS the surrounding transaction and
  // any follow-up query in the catch would 500 (local audit P1). The catch
  // below only services the unserialized (mock/test) path.
  const existingOpen = await database('service_requests')
    .where({ estimate_id: estimate.id, requested_service: record.serviceKey })
    .whereNotIn(database.raw("COALESCE(status, 'new')"), OPEN_REQUEST_TERMINAL_STATUSES)
    .first();
  if (existingOpen) return dedupedOutcome(existingOpen, estimate.id);

  const customer = await resolveEstimateCustomer(database, estimate, {
    // Attribution reflects the actual entry point, not the add-service flow
    // this resolver was born in (codex #3376).
    sourceDetail: 'estimate_measurement_review',
    // Route contract: the estimate row is NEVER mutated — the shared
    // resolver's customer_id backfill is an estimate write, so this flow
    // skips it (codex #3376 P1). The request row still links the customer.
    skipEstimateBackfill: true,
  });

  let request;
  try {
    [request] = await database('service_requests').insert({
      customer_id: customer.id,
      estimate_id: estimate.id,
      requested_service: record.serviceKey,
      source: SOURCE_PUBLIC_ESTIMATE,
      category: 'measurement_review',
      subject: record.subject,
      description: record.description,
      urgency: 'routine',
      status: 'new',
      pricing_revision: JSON.stringify(record.pricingRevision),
    }).returning('*');
  } catch (err) {
    // Partial unique index on open (estimate_id, requested_service): a second
    // open challenge on the same estimate+scope is the same ask — return the
    // existing one instead of erroring the sheet.
    if (err.code === '23505') {
      // Serialized path: the row lock made the pre-check authoritative, and
      // the aborted transaction cannot run another query — rethrow and let
      // the transaction roll back (this indicates a bug, not a normal race).
      if (serialized) throw err;
      const dupe = await database('service_requests')
        .where({ estimate_id: estimate.id, requested_service: record.serviceKey })
        .whereNotIn(database.raw("COALESCE(status, 'new')"), OPEN_REQUEST_TERMINAL_STATUSES)
        .first();
      if (dupe) return dedupedOutcome(dupe, estimate.id);
    }
    throw err;
  }

  logger.info(`[estimate-measurement-review] request ${request.id} for estimate ${estimate.id} (${scope}: ${reasonKeys.join(',') || (reportedPalmCount !== null ? `palms=${reportedPalmCount}` : 'note-only')})`);

  // Notification payload only — the SEND happens after the transaction
  // commits (local audit P1: an in-trx send can point at a rolled-back
  // request and holds the estimate row lock through network round-trips).
  return {
    success: true,
    deduped: false,
    notify: {
      subject: record.subject,
      description: record.description,
      customerId: customer.id,
      estimateId: estimate.id,
      requestId: request.id,
    },
  };
}

module.exports = {
  MEASUREMENT_REVIEW_SERVICE_KEY,
  TREE_SHRUB_REVIEW_SERVICE_KEY,
  MEASUREMENT_REVIEW_SCOPES,
  MEASUREMENT_REVIEW_REASONS,
  TREE_SHRUB_REVIEW_REASONS,
  normalizeScope,
  normalizeReportedPalmCount,
  normalizeReasons,
  isMeasurementReviewEligible,
  createEstimateMeasurementReview,
  // Shared office-request delivery core (see estimate-change-request.js).
  sendOfficeNotification,
  dedupedOutcome,
  defaultViewabilityCheck,
};
