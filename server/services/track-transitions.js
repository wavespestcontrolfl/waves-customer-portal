/**
 * Track-state lifecycle for scheduled_services. SOLE owner of writes to
 * `track_state`, lifecycle timestamps, and the en-route SMS fire.
 *
 * Both tech-portal and admin-dispatch paths call into here. Any other
 * code that flips track_state directly is a bug — route it here instead.
 *
 * Pattern: conditional UPDATE on the current state acts as the atomic
 * guard (two racing retaps can't both succeed). If zero rows update,
 * someone else already transitioned — treat it as idempotent success,
 * don't re-fire SMS. track_sms_sent_at is the secondary guard so a
 * retap that did win the UPDATE race still doesn't re-send.
 *
 * SMS sends live OUTSIDE the state-write so a Twilio failure can't roll
 * back a legitimate state transition. Downside: state = en_route and SMS
 * didn't send. track_sms_sent_at stays NULL so a retap will retry the
 * send, which is the behavior we want.
 */
const db = require('../models/db');
const logger = require('./logger');
const TwilioService = require('./twilio');
const { getIo } = require('../sockets');
const { setTechJobStatus, clearTechCurrentJob } = require('./tech-status');
const { calculateBoundedTrackingEta, finiteNumber, isFreshTimestamp, techMappingCutoff } = require('./customer-tracking-eta');
const { resolveFreshTechPosition } = require('./tracking-vehicle-location');
const { ensureCustomerGeocoded } = require('./geocoder');
const { stampedAddressDiverges } = require('./stamped-address');
const {
  finiteDate,
  buildOnSiteLifecycleUpdates,
  buildCompletionLifecycleUpdates,
} = require('../utils/service-duration-capture');
const { publicPortalUrl } = require('../utils/portal-url');
const { etDateString } = require('../utils/datetime-et');
const { isEnabled } = require('../config/feature-gates');
const { sendTrackTextOnce } = require('./one-text-per-day');
const { syncSameDrivewaySiblings } = require('./same-driveway-siblings');
const visitLiveActivity = require('./visit-live-activity');

const EN_ROUTE_GEOCODE_TIMEOUT_MS = 1200;
const MAX_PHONE_FALLBACK_ACCURACY_METERS = 1000;
const MAX_PHONE_FALLBACK_ETA_MINUTES = 180;
const CUSTOMER_EVENT = 'customer:job_update';

function portalOrigin() {
  return publicPortalUrl();
}

// Stale-attempt guard. A live job force-rescheduled out of en_route /
// on_site (rebooker allowLive) is rewound to a fresh confirmed
// appointment on a later day — but a tech page, geofence dwell, or
// recap form opened before the rewind still holds the same job id and
// would otherwise advance or complete the FUTURE visit. Lifecycle
// transitions only ever act day-of (or late, for overdue completions),
// so "scheduled for a future ET day" is the stale-attempt
// discriminator. A same-day push is indistinguishable and deliberately
// allowed — the tech genuinely is still at the property that day.
// Deliberate early completions (project closeout) pass
// opts.allowFutureDate to bypass.
function isFutureScheduledDate(scheduledDate) {
  if (!scheduledDate) return false;
  const dateOnly = String(
    scheduledDate instanceof Date ? scheduledDate.toISOString() : scheduledDate
  ).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(dateOnly) && dateOnly > etDateString();
}

async function loadService(serviceId) {
  return db('scheduled_services')
    .where({ id: serviceId })
    .first();
}

// ---- Stale-attempt detection (shared with routes) --------------------------
// A visit started on an EARLIER day, aborted, and moved to a later date can
// carry the old attempt's tracker state and stamps. The proof of a
// reschedule is a stamp predating the row's OWN scheduled_date — an attempt
// started on the current scheduled day is that day's genuine attempt, even
// when read after midnight (overdue completions are deliberately allowed).
// Staleness is judged PER FIELD: one fresh timestamp must not validate a
// week-old sibling (a stale actual_start_time would feed
// buildCompletionLifecycleUpdates a multi-day duration), and fresh columns
// are kept — so a same-day SMS guard survives and the customer is not
// double-texted. Terminal rows never qualify: completion persists status
// BEFORE its best-effort tracker flip, and a finished visit's stamps ARE
// the service record.
const STALE_CLEARABLE_COLUMNS = [
  'en_route_at', 'arrived_at', 'actual_start_time', 'check_in_time',
  'track_sms_sent_at', 'arrival_sms_sent_at',
];
const LIFECYCLE_EVIDENCE_COLUMNS = ['en_route_at', 'arrived_at', 'actual_start_time', 'check_in_time'];

function scheduledDayOf(svc = {}) {
  const day = String(
    svc.scheduled_date instanceof Date ? svc.scheduled_date.toISOString() : svc.scheduled_date || ''
  ).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null;
}

function staleLifecycleFieldClears(svc = {}) {
  const day = scheduledDayOf(svc);
  if (!day) return {};
  if (['completed', 'cancelled', 'skipped', 'no_show'].includes(String(svc.status))) return {};
  const clears = {};
  for (const col of STALE_CLEARABLE_COLUMNS) {
    const value = svc[col];
    if (!value) continue;
    const ms = new Date(value).getTime();
    if (Number.isFinite(ms) && etDateString(new Date(ms)) < day) clears[col] = null;
  }
  return clears;
}

// Split the row's lifecycle stamps into stale clears and a current-attempt
// signal. hasCurrentLifecycle — any lifecycle stamp on/after the scheduled
// day — proves a GENUINE current attempt: a partially reset legacy row can
// hold a current-day en_route_at next to an old actual_start_time, and one
// stale sibling must not be read as proof the whole attempt is old.
function classifyLifecycleEvidence(svc = {}) {
  const day = scheduledDayOf(svc);
  const clears = staleLifecycleFieldClears(svc);
  const hasStaleLifecycle = LIFECYCLE_EVIDENCE_COLUMNS.some((col) => col in clears);
  const hasCurrentLifecycle = Boolean(day) && LIFECYCLE_EVIDENCE_COLUMNS.some((col) => {
    const value = svc[col];
    if (!value) return false;
    const ms = new Date(value).getTime();
    return Number.isFinite(ms) && etDateString(new Date(ms)) >= day;
  });
  return { clears, hasStaleLifecycle, hasCurrentLifecycle };
}

// Executes the full rewind of an ENTIRELY-old attempt (shared by
// markEnRoute and markOnProperty). Returns the healed row count (0 = CAS
// loss); throws on a transaction/history failure. The CAS carries the FULL
// observed snapshot (status, schedule day, and every lifecycle/SMS field —
// ms-truncated) so a concurrent write of any kind makes it miss. Only a
// stale 'on_site' operational status is rewound (to 'confirmed', with the
// movers' history entry, atomically); 'en_route' is NEVER rewound — the
// tech/admin routes legitimately transition status right before calling.
async function rewindStaleAttempt(serviceId, svc, clears, { actorId = null } = {}) {
  const liveOpStatus = String(svc.status) === 'on_site';
  const { applyTrackLifecycleCas, applyLiveMoveHistory } = require('./rebooker');
  const healWrite = (conn) => applyTrackLifecycleCas(
    conn('scheduled_services')
      .where({
        id: serviceId,
        status: svc.status,
        scheduled_date: svc.scheduled_date ?? null,
      }),
    svc,
  )
    .update({
      track_state: 'scheduled',
      ...clears,
      ...(liveOpStatus ? { status: 'confirmed' } : {}),
      updated_at: new Date(),
    });
  if (!liveOpStatus) return healWrite(db);
  // The status rewind is a REAL operational transition, so its
  // job_status_history row must be atomic with it (AGENTS.md audit-trail
  // rule) — a history-insert failure rolls the rewind back.
  return db.transaction(async (trx) => {
    const updated = await healWrite(trx);
    if (updated > 0) {
      await applyLiveMoveHistory(trx, svc, { actor: actorId });
    }
    return updated;
  });
}

// Route-facing: does this row carry an ENTIRELY-old live attempt that
// markEnRoute's self-heal will fully rewind? tech-track uses it to delegate
// the legacy status='on_site' shape instead of 409ing before the heal can
// run. Mixed evidence (any current-day stamp) is a genuine live attempt —
// never delegated, never rewound.
function isStaleLiveAttempt(svc = {}) {
  if (!['en_route', 'on_property'].includes(String(svc.track_state))) return false;
  const { hasStaleLifecycle, hasCurrentLifecycle } = classifyLifecycleEvidence(svc);
  return hasStaleLifecycle && !hasCurrentLifecycle;
}

function customerRoom(customerId) {
  return `customer:${customerId}`;
}

function operationalStatusForTrackState(trackState) {
  return {
    scheduled: 'scheduled',
    en_route: 'en_route',
    on_property: 'on_site',
    complete: 'completed',
    cancelled: 'cancelled',
  }[trackState] || trackState || null;
}

// The customer-facing tracker state — the ONE derivation the public
// tracking page (track-public.js) keys its live-vehicle field off of, and
// the canonical answer to "is this visit customer-facing en_route right
// now" for anything else that renders live-tracking facts (e.g.
// context-aggregator's LIVE ETA block, sms-eta-freshness's send-time
// recheck). Never read scheduled_services.status alone for that question:
// the admin-side status flip and this tracker flip are two separate writes
// (server/routes/tech-track.js commits status='en_route' via
// transitionJobStatus BEFORE calling markEnRoute below, and does not roll
// the status back if that second write fails), so a visit can sit with
// status='en_route' while track_state is still 'scheduled' — the tracking
// page would show no live vehicle for it. Terminal OPERATIONAL statuses win
// over track_state (several cancellation paths change status without
// cancelling tracking, and completion tracking is best-effort after
// commit): a stale track_state='en_route' must never keep reading as a live
// vehicle once the visit has gone terminal. Everything else maps 1:1 from
// the canonical track_state machine.
function customerTrackState(row) {
  if (!row) return null;
  if (row.status === 'no_show') return 'no_show';
  if (row.status === 'cancelled' || row.status === 'skipped') return 'cancelled';
  if (row.status === 'completed') return 'complete';
  return row.track_state || null;
}

function emitCustomerTrackRefresh(svc, trackState, updatedAt = new Date()) {
  if (!svc?.customer_id) return;
  // The Lock Screen visit card follows the same flips as the in-app tracker (GATE_VISIT_LIVE_ACTIVITY; off = nothing).
  visitLiveActivity.poke(svc.id);
  const io = getIo();
  if (!io) {
    logger.warn('[track-transitions] io not initialized; skipping customer tracker refresh');
    return;
  }
  io.to(customerRoom(svc.customer_id)).emit(CUSTOMER_EVENT, {
    job_id: svc.id,
    status: operationalStatusForTrackState(trackState),
    eta: null,
    tech_id: svc.technician_id || null,
    tech_first_name: null,
    updated_at: updatedAt,
  });
}

async function withTimeout(promise, timeoutMs, fallbackValue = null) {
  let timeoutId;
  const timeout = new Promise((resolve) => {
    timeoutId = setTimeout(() => resolve(fallbackValue), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timeoutId));
}

function validFallbackCoords(raw) {
  const lat = finiteNumber(raw.lat);
  const lng = finiteNumber(raw.lng);
  const inRange = lat != null && lng != null && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
  return inRange && !(lat === 0 && lng === 0) ? { lat, lng } : null;
}

function validFallbackAccuracy(value) {
  if (value === undefined || value === null || value === '') return true;
  const accuracy = finiteNumber(value);
  return accuracy != null && accuracy >= 0 && accuracy <= MAX_PHONE_FALLBACK_ACCURACY_METERS;
}

function normalizeFallbackPosition(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const coords = validFallbackCoords(raw);
  if (!coords || !validFallbackAccuracy(raw.accuracyMeters)) return null;
  const capturedAt = raw.capturedAt == null || raw.capturedAt === ''
    ? new Date().toISOString()
    : raw.capturedAt;
  return isFreshTimestamp(capturedAt) ? { ...coords, capturedAt } : null;
}

async function resolveTechOriginForEta({ technicianId, tech, fallbackPosition }) {
  const ts = await resolveFreshTechPosition({
    techId: technicianId,
    cachedNotBefore: techMappingCutoff(tech?.bouncie_imei_changed_at),
    logPrefix: 'track-transitions',
  });
  const techLat = finiteNumber(ts?.lat);
  const techLng = finiteNumber(ts?.lng);
  if (techLat != null && techLng != null) {
    return { lat: techLat, lng: techLng, reportedAt: ts.lastReportedAt, fromPhoneFallback: false };
  }
  const fallback = normalizeFallbackPosition(fallbackPosition);
  if (!fallback) return null;
  logger.info(`[track-transitions] en-route ETA using phone GPS fallback for tech ${technicianId} (vehicle GPS unavailable or stale)`);
  return { lat: fallback.lat, lng: fallback.lng, reportedAt: fallback.capturedAt, fromPhoneFallback: true };
}

// Best-effort ETA for the en-route SMS. Mirrors track-public.js
// buildVehicle: prefers a fresh tech_status / Bouncie GPS ping AND a geocoded
// destination; when truck GPS is offline/stale, optionally falls back to a
// fresh phone GPS fix captured on the technician's own En Route tap using the
// free haversine estimator (never writing phone coords to tech_status or
// vehicle_locations). Returns null on any missing-data or upstream failure
// path so the SMS still fires (without the ETA line).
// Destination resolution mirrors the public tracker: the visit's own
// coords win; the customer's primary coords/geocode only stand in when
// the visit's stamped address doesn't diverge from the primary —
// otherwise the SMS would quote an ETA to the wrong house while the
// tracker shows the rental (codex round-4 P1).
async function resolveEnRouteEtaMinutes({ technicianId, customerId, serviceId, fallbackPosition = null }) {
  if (!technicianId || !customerId) {
    logger.info(`[track-transitions] en-route ETA skipped: missing ids (tech=${!!technicianId} cust=${!!customerId})`);
    return null;
  }
  try {
    // The tech's position comes from the SHARED remap-aware lookup (Codex round-40 P2)
    // — the same one the public tracker and the AI ETA use — so a technician just
    // pointed at a different vehicle never gets an ETA from the OLD vehicle's cached
    // point: a tech_status fix older than the mapping change is bypassed for the
    // configured device's own position, and an unverifiable one yields no ETA.
    const [tech, dest] = await Promise.all([
      db('technicians').where({ id: technicianId }).first('bouncie_imei_changed_at'),
      serviceId
        ? db('scheduled_services as s')
          .leftJoin('customers as c', 's.customer_id', 'c.id')
          .where('s.id', serviceId)
          .first(
            's.lat as service_lat',
            's.lng as service_lng',
            's.service_address_line1',
            's.service_address_zip',
            's.service_address_city',
            'c.latitude',
            'c.longitude',
            'c.address_line1 as customer_address_line1',
            'c.zip as customer_zip',
            'c.city as customer_city'
          )
        : db('customers')
          .where({ id: customerId })
          .first('latitude', 'longitude'),
    ]);
    const origin = await resolveTechOriginForEta({ technicianId, tech, fallbackPosition });
    // A divergent stamp makes the primary coords the WRONG destination —
    // only the visit's own coords count for it.
    const diverges = stampedAddressDiverges(dest || {});
    let custLat = finiteNumber(dest?.service_lat) ?? (diverges ? null : finiteNumber(dest?.latitude));
    let custLng = finiteNumber(dest?.service_lng) ?? (diverges ? null : finiteNumber(dest?.longitude));
    if (!origin) {
      logger.info(`[track-transitions] en-route ETA skipped: tech ${technicianId} has no fresh GPS position`);
      return null;
    }
    if (custLat == null || custLng == null) {
      if (diverges) {
        logger.info(`[track-transitions] en-route ETA skipped: visit ${serviceId} stamped a non-primary address with no coords`);
        return null;
      }
      const geocoded = await withTimeout(
        ensureCustomerGeocoded(customerId),
        EN_ROUTE_GEOCODE_TIMEOUT_MS,
        null
      );
      custLat = finiteNumber(geocoded?.lat);
      custLng = finiteNumber(geocoded?.lng);
      if (custLat == null || custLng == null) {
        logger.info(`[track-transitions] en-route ETA skipped: customer ${customerId} not geocoded`);
        return null;
      }
    }

    const eta = await calculateBoundedTrackingEta({
      techLat: origin.lat,
      techLng: origin.lng,
      customerLat: custLat,
      customerLng: custLng,
      techUpdatedAt: origin.reportedAt,
      logPrefix: 'track-transitions',
      ...(origin.fromPhoneFallback ? { allowProvider: false } : {}),
    });
    if (!eta?.minutes) {
      logger.info(`[track-transitions] en-route ETA skipped: bouncie returned no minutes for tech ${technicianId}`);
      return null;
    }
    if (origin.fromPhoneFallback && eta.minutes > MAX_PHONE_FALLBACK_ETA_MINUTES) {
      logger.info(`[track-transitions] en-route ETA skipped: phone fallback ETA ${eta.minutes}m exceeds ${MAX_PHONE_FALLBACK_ETA_MINUTES}m cap for tech ${technicianId}`);
      return null;
    }
    return eta.minutes;
  } catch (err) {
    logger.warn(`[track-transitions] en-route ETA resolve failed: ${err.message}`);
    return null;
  }
}

async function syncOperationalStatus(svc, toStatus, actorId) {
  if (!svc || svc.status === toStatus) return { skipped: true, reason: 'already_in_status' };
  const allowed = {
    en_route: new Set(['pending', 'confirmed', 'rescheduled']),
    on_site: new Set(['pending', 'confirmed', 'rescheduled', 'en_route']),
    completed: new Set(['pending', 'confirmed', 'rescheduled', 'en_route', 'on_site']),
    cancelled: new Set(['pending', 'confirmed', 'rescheduled', 'en_route', 'on_site']),
  }[toStatus];
  if (!allowed || !allowed.has(svc.status)) {
    return { skipped: true, reason: `bad_status: ${svc.status}` };
  }

  const { transitionJobStatus } = require('./job-status');
  await transitionJobStatus({
    jobId: svc.id,
    fromStatus: svc.status,
    toStatus,
    transitionedBy: actorId || null,
  });
  return { skipped: false };
}

/**
 * Flip a service from 'scheduled' to 'en_route' and fire the track-link SMS.
 *
 * opts: { actorType?: 'tech'|'admin', actorId?: string }
 * Returns: { ok, state, enRouteAt, smsSent, alreadyEnRoute, reason? }
 */
const EN_ROUTE_HANDLED_OUTCOMES = new Set(['sent', 'suppressed', 'gate_off', 'already_handled', 'covered']);
const initEnRouteCoveredPhones = () => (require('./call-visit-recipient').onsiteAutoTextsGateLive() ? new Set() : null);
const enRouteOnSiteOpt = (coveredPhones) => (coveredPhones ? { onSiteCoveredPhones: coveredPhones } : {});

// 'covered': the text from an earlier home of the same run already told the customer (first-stop-run.js), so, as for a
// covered member of a grouped stop, no bell or push follows either.
function enRouteOutcome(result) {
  if (result?.coveredByRun) return 'covered';
  if (result == null || result.suppressed) return 'suppressed';
  return result.success ? 'sent' : 'retry';
}

async function finalizeEnRouteOnSite(svc, { senderRan, coveredByRun, coveredPhones, techName, etaMinutes }) {
  if (coveredByRun) {
    await TwilioService.dispatchVisitPeopleEnRoute?.({ scheduledServiceId: svc.id, customerId: svc.customer_id, techName, etaMinutes, coveredPhones });
  }
  if (!coveredPhones) return null;
  if (!senderRan) {
    await TwilioService.dispatchAdminOnSiteEnRoute?.({ scheduledServiceId: svc.id, customerId: svc.customer_id, techName, etaMinutes, coveredPhones });
  }
  return { techName, etaMinutes, coveredPhones };
}

async function maybeDispatchGroupedSiblingEnRoute(result, opts, smsOutcome) {
  if (opts.suppressCustomerSms || !result._row?.visit_id) return;
  if (!result._enRouteCtx && !EN_ROUTE_HANDLED_OUTCOMES.has(String(smsOutcome))) return;
  await TwilioService.dispatchGroupedSiblingEnRoute?.(result._row, result._enRouteCtx || null);
}

async function markEnRoute(serviceId, opts = {}) {
  const result = await markEnRouteCore(serviceId, opts);
  // Visit group: canonical en-route path for every signal, so the whole
  // stop follows from here — on the idempotent re-tap too, which is what
  // repairs a sibling left behind by a transient failure (codex #3603 r1).
  if (result && result.ok && !opts._visitSibling && result._row) {
    const smsOutcome = result.smsOutcome || (result.smsSent ? 'sent' : 'already_handled');
    await applyStopFanOutOrDrivewaySync(result, {
      row: result._row, kind: 'en_route', actorType: opts.actorType || 'tech', actorId: opts.actorId || null,
      smsOutcome, notificationOwner: result.visitNotificationOwner === true, claimToken: result.visitClaimToken || null,
      timestamp: result.enRouteAt, syncSameDriveway: opts.syncSameDriveway, onlySiblingIds: opts.onlySiblingIds,
    });
    await maybeDispatchGroupedSiblingEnRoute(result, opts, smsOutcome);
  }
  if (result) { delete result._row; delete result._enRouteCtx; }
  return result;
}

async function applyStopFanOutOrDrivewaySync(result, { row, kind, actorType, actorId, smsOutcome, notificationOwner, claimToken, syncSameDriveway, onlySiblingIds }) {
  const fan = await applyVisitFanOut({ row, kind, actorType, actorId, smsOutcome, notificationOwner, claimToken });
  if (fan) {
    result.visitFanOut = fan;
    if (fan.ok === false) { result.ok = false; result.reason = 'visit_fanout_incomplete'; }
    return;
  }
  if (!row || row.visit_id) return;
  // Unless the customer's settings stopped the text, a linked job is marked En route only once a delivered one covers it.
  const needsProof = smsOutcome !== 'suppressed';
  const { siblingIds } = await syncSameDrivewaySiblings(row, kind, {
    actorType, actorId, transition: { markEnRoute, markOnProperty }, linkedOnly: syncSameDriveway !== true, needsProof, onlyIds: onlySiblingIds,
  });
  if (siblingIds.length) result.sameDrivewaySiblingsMoved = siblingIds.length;
}

/**
 * Fan the transition out to the visit and reconcile the notification claim
 * (shared by both tracker writers). Returns the fan-out result, or a
 * synthetic { ok:false } when the claim itself failed or an owned claim
 * could not be finalized because the fan-out did not run.
 */
async function applyVisitFanOut({ row, kind, actorType, actorId, smsOutcome, notificationOwner, claimToken = null }) {
  const visitGroups = require('./visit-groups');
  let fan = await visitGroups.fanOutLiveTransition({ primary: row, kind, actorType, actorId, smsOutcome, notificationOwner, claimToken });
  if (!row.visit_id) return fan;
  if (smsOutcome === 'claim_error' || smsOutcome === 'claim_in_flight' || smsOutcome === 'lease_expired') {
    const reason = smsOutcome === 'claim_error' ? 'notification claim failed'
      : smsOutcome === 'lease_expired' ? 'notification lease expired' : 'notification claim in flight';
    return { ...(fan || { siblingIds: [], trackerIds: [], skipped: [] }), ok: false, visitId: row.visit_id, reason };
  }
  // Owned claim whose ledger row the fan-out did not finalize — because it
  // did not run (primary detached / visit no longer open) OR because it
  // aborted before its finalize step (codex r7): finalize here, so the row
  // never stays `claimed` and a retryable miss is reclaimable next signal.
  const finalizeAttempted = fan && (fan.effect || (fan.trackerFailures || []).some((f) => f.id === 'effect_finalize'));
  if (notificationOwner && !finalizeAttempted) {
    const fin = await visitGroups.finalizeVisitNotification(row.visit_id, kind, smsOutcome, new Date(), claimToken);
    if (!fin.ok) {
      fan = { ...(fan || { siblingIds: [], trackerIds: [], skipped: [] }), ok: false, visitId: row.visit_id, reason: fin.reason };
    } else if (fan && fin.status) {
      fan.effect = { effectType: fin.effectType, status: fin.status };
    }
  }
  return fan;
}

/**
 * The en-route customer text for ONE row, with the visit-scoped claim in
 * front of it (codex #3603 r4–r6). Shared by the fresh flip and the
 * idempotent re-entry of a grouped row whose guard is still NULL (a prior
 * claim error / provider failure), so "the next signal retries" is true.
 * `attemptAt` is THIS attempt's en_route_at — every guard write is fenced
 * to it plus the schedule tuple and tracker state.
 */
function enRouteNotificationKey(svc, attemptAt) {
  if (!attemptAt) return null;
  return `${svc.visit_id ? `visit:${svc.visit_id}` : `scheduled-service:${svc.id}`}:en-route:${new Date(attemptAt).toISOString()}`;
}

async function claimAndSendEnRoute({ svc, serviceId, opts, staleFieldClears = {}, attemptAt }) {
  let smsSent = false;
  // Classification for the visit effect ledger (codex #3603 r2): a
  // deterministic suppression (opt-out / covered sibling / already handled)
  // must read differently from a provider failure ('retry').
  let smsOutcome = opts.suppressCustomerSms ? 'suppressed' : 'already_handled';
  let visitClaim = null, claimToken = null, enRouteCtx = null;
  const guardOpen = !svc.track_sms_sent_at || 'track_sms_sent_at' in staleFieldClears;
  const attemptFence = {
    id: serviceId,
    track_state: 'en_route',
    en_route_at: attemptAt,
    scheduled_date: svc.scheduled_date ?? null,
  };
  if (svc.visit_id && !opts.suppressCustomerSms && !opts._visitSibling && guardOpen) {
    // Claimed under the stop lock with membership verified (r5): 'detached'
    // means this row is no longer in the visit — it texts as a plain row.
    const claim = await require('./visit-groups').claimVisitNotification(svc, 'en_route');
    visitClaim = claim && claim.state;
    claimToken = claim && claim.token;
    if (visitClaim === 'taken') {
      smsOutcome = 'covered';
      try {
        // Fenced to THIS attempt (r6): a live reschedule that reset the
        // row's guards for a new attempt must not be stamped covered.
        await db('scheduled_services').where({ ...attemptFence, visit_id: svc.visit_id })
          .whereNull('track_sms_sent_at').update({ track_sms_sent_at: new Date() });
      } catch (err) {
        logger.error(`[track-transitions] covered stamp failed for ${serviceId}: ${err.message}`);
      }
    } else if (visitClaim === 'error' || visitClaim === 'in_flight') {
      // Unknown claim state, or another member's claim still in flight (a
      // lease, r8): never send, leave the guard NULL so the next signal
      // retries; the wrapper reports the stop incomplete.
      smsOutcome = visitClaim === 'error' ? 'claim_error' : 'claim_in_flight';
    }
  }
  const mayText = visitClaim === null || visitClaim === 'owner' || visitClaim === 'detached';
  if (visitClaim === 'owner' && !(await require('./visit-groups').notificationLeaseLive(svc.visit_id, 'en_route', claimToken))) {
    // Our own lease expired before we could send (a stalled process): a
    // reclaim may own the notice now — never send twice (codex r9).
    smsOutcome = 'lease_expired';
  }
  // suppressCustomerSms: a visit-group SIBLING — the customer's one "on the
  // way" text came from the visit's primary row; the visit stamps this row
  // as covered afterwards (visit-groups.fanOutLiveTransition).
  if (!opts.suppressCustomerSms && mayText && guardOpen && smsOutcome !== 'lease_expired') {
    try {
      const tech = svc.technician_id
        ? await db('technicians').where({ id: svc.technician_id }).first('name')
        : null;
      const techName = tech?.name || 'Your Waves technician';
      const trackToken = svc.track_view_token;

      const etaMinutes = await resolveEnRouteEtaMinutes({
        technicianId: svc.technician_id,
        customerId: svc.customer_id,
        serviceId: svc.id,
        fallbackPosition: opts.fallbackPosition,
      });

      // Lease RENEWED atomically under our token IMMEDIATELY before the
      // provider call (codex r11/r12): ownership stays valid through the
      // send even if the ETA lookup ate the lease; a reclaim (new token)
      // makes the renew fail — never send twice.
      if (visitClaim === 'owner'
          && !(await require('./visit-groups').renewNotificationLease(svc.visit_id, 'en_route', claimToken))) {
        smsOutcome = 'lease_expired';
        throw Object.assign(new Error('lease expired before send'), { leaseExpired: true });
      }
      const coveredPhones = initEnRouteCoveredPhones();
      let senderRan = false;
      const result = await sendTrackTextOnce(svc, 'en_route', (extra) => {
        senderRan = true;
        return TwilioService.sendTechEnRoute(svc.customer_id, techName, etaMinutes, trackToken, {
          operatorInitiated: ['tech', 'admin'].includes(String(opts.actorType || '')),
          notificationEventKey: enRouteNotificationKey(svc, attemptAt),
          scheduledServiceId: svc.id, ...enRouteOnSiteOpt(coveredPhones), ...extra,
        });
      }, { fence: attemptFence, technicianId: svc.technician_id });
      enRouteCtx = await finalizeEnRouteOnSite(svc, { senderRan, coveredByRun: result?.coveredByRun, coveredPhones, techName, etaMinutes });

      // undefined = deterministic opt-out (tech_en_route off / SMS disabled,
      // twilio.js sendTechEnRoute) — handled, not a retry (codex r9).
      smsOutcome = enRouteOutcome(result);
      if (smsOutcome === 'suppressed' && svc.visit_id) {
        // Grouped row: stamp the attempt handled so later signals do not
        // reclaim and send a stale notice once the preference flips.
        try {
          await db('scheduled_services').where(attemptFence).whereNull('track_sms_sent_at').update({ track_sms_sent_at: new Date() });
        } catch (guardErr) {
          logger.error(`[track-transitions] en-route opt-out guard stamp failed for ${serviceId}: ${guardErr.message}`);
        }
      }
      if (result && result.success) {
        smsSent = true;
        try {
          // Attempt-scoped guard stamp: matching THIS flip's en_route_at (and
          // the schedule tuple), not just track_state — a same-day reschedule
          // can rewind the row and a FRESH attempt can reach en_route while
          // this Twilio call was in flight. The SMS did go out; if the guard
          // write misses, the fresh attempt re-sending is intended.
          await db('scheduled_services').where(attemptFence).update({ track_sms_sent_at: new Date() });
        } catch (guardErr) {
          // The text DID go out — keep 'sent'; the guard stamp failure is its
          // own log line (codex r5).
          logger.error(`[track-transitions] en-route SMS guard stamp failed for ${serviceId}: ${guardErr.message}`);
        }
      }
    } catch (err) {
      if (err && err.leaseExpired) {
        logger.warn(`[track-transitions] en-route SMS for ${serviceId} skipped: ${err.message}`);
      } else {
        logger.error(`[track-transitions] en-route SMS failed: ${err.message}`);
        if (smsOutcome !== 'sent') smsOutcome = 'retry';
      }
    }
  }
  return { smsSent, smsOutcome, visitClaim, claimToken, enRouteCtx };
}

// The tracker flip runs under the visit's row lock with the street-level hold re-read on the
// same connection: promoteReusedRowToStreetLevelHold locks this row before filing its card, so
// a hold that commits after the unlocked fast-path check is seen here and the flip is skipped
// (returns null; otherwise the write's row count). The lock is raw so the CAS stays the only
// builder call. No caller holds this row's lock when it calls the flips.
const VISIT_ON_HOLD = 'visit_on_hold';
async function flipUnlessStreetLevelHeld(serviceId, write) {
  return db.transaction(async (trx) => {
    await trx.raw('SELECT 1 FROM scheduled_services WHERE id = ? FOR UPDATE', [serviceId]);
    if (await require('./street-level-hold').isStreetLevelHoldVisit(serviceId, trx)) return null;
    // GATE_VISIT_HOLD: a visit the customer asked us to hold never goes en route or on property; read under this same row lock.
    if (await require('./visit-hold').isVisitHeld(serviceId, trx)) return VISIT_ON_HOLD;
    return write(trx);
  });
}

function matchesExpectedTechnician(row, opts) {
  return !opts.expectTechnicianId || String(row?.technician_id || '') === String(opts.expectTechnicianId);
}

// A sibling row that is no longer the one the fan-out read: rescheduled, detached, or moved to another home (`propertyId`,
// sent for jobs at one home only).
function siblingStateChanged(svc, opts) {
  const e = opts._visitSibling && opts.expect;
  if (!e) return false;
  return String(svc.visit_id || '') !== String(e.visitId || '')
    || (scheduledDayOf(svc) || '') !== String(e.scheduledDate || '')
    || String(svc.status) !== String(e.status)
    || Boolean(e.propertyId && String(svc.property_id || '') !== String(e.propertyId));
}

// The same home and technician again, in the write itself.
function fenceFlip(flip, opts) {
  if (opts.expectTechnicianId) flip.where('technician_id', opts.expectTechnicianId);
  if (opts.expect?.propertyId) flip.where('property_id', opts.expect.propertyId);
  return flip;
}

function enRouteExpectFailure(svc, opts) {
  if (!matchesExpectedTechnician(svc, opts)) return 'technician_changed';
  if (siblingStateChanged(svc, opts)) return 'sibling_state_changed';
  return null;
}

function enRouteFlipQuery(trx, { serviceId, svc, opts, staleFlipClears, now }) {
  const flip = trx('scheduled_services')
    .where({ id: serviceId, track_state: 'scheduled' })
    .where('status', svc.status)
    .where('scheduled_date', svc.scheduled_date);
  return fenceFlip(flip, opts).update({ ...staleFlipClears, track_state: 'en_route', en_route_at: now, updated_at: now });
}

// The technician's current job, which the tracker page shows the truck for. A job marked quietly behind the one tapped
// (`keepCurrentJob`) never takes that place: the customer's one text links to the job tapped.
async function makeCurrentJob(row, opts, label) {
  if (!row.technician_id || opts.keepCurrentJob) return;
  try {
    await setTechJobStatus({ tech_id: row.technician_id, status: 'en_route', current_job_id: row.id });
  } catch (err) {
    logger.error(`[track-transitions] tech_status en_route ${label} failed: ${err.message}`);
  }
}

async function markEnRouteCore(serviceId, opts = {}) {
  const svc = await loadService(serviceId);
  if (!svc) return { ok: false, reason: 'not_found' };
  // Visit-sibling expected-state + technician-assignment fence: a fan-out write
  // for a row that was rescheduled, detached, or reassigned in between is
  // refused rather than applied to the new attempt or technician.
  const expectFailure = enRouteExpectFailure(svc, opts);
  if (expectFailure) return { ok: false, reason: expectFailure };

  if (svc.cancelled_at) return { ok: false, reason: 'already_cancelled' };
  // Terminal operational status rejects here, not just at the routes: the
  // stale-heal below reloads and re-enters, and a completion can commit
  // its status between the heal and that reload — the row then reads
  // status='completed' with track_state='scheduled', and without this
  // guard the re-entry would flip a finished visit to en_route and text
  // the customer a track link. (track_state='complete' alone is already
  // absorbed by the idempotent branch; this covers the status-first
  // window completion creates.)
  if (['completed', 'skipped', 'no_show'].includes(String(svc.status))) {
    return { ok: false, reason: `terminal_status: ${svc.status}` };
  }
  if (String(svc.status) === 'cancelled') return { ok: false, reason: 'already_cancelled' };
  // A live street-level address hold is not advanced by ANY field path (geofence, Bouncie, timer start):
  // the office confirms the address first. The shared seam skips the advance (ids only in the log).
  if (await require('./street-level-hold').isStreetLevelHoldVisit(serviceId)) {
    logger.info(`[track-transitions] markEnRoute skipped for ${serviceId}: street_level_hold`);
    return { ok: false, reason: 'street_level_hold' };
  }
  if (!opts.allowFutureDate && isFutureScheduledDate(svc.scheduled_date)) {
    return { ok: false, reason: 'future_scheduled_date' };
  }

  // Stale-attempt self-heal. A visit that was started on an EARLIER day,
  // aborted, and moved to a later date can reach this tap still carrying
  // the old attempt's track_state — every mover now rewinds this (rebooker
  // needsLifecycleRewind), but rows moved before that fix, or by anything
  // outside the movers, are already broken: the atomic guard below would
  // treat the stale state as "already advanced" and silently skip the flip,
  // the timestamp, AND the customer's track-link SMS, and the report would
  // render the old attempt's times (live incident 2026-08-11). The proof of
  // a reschedule is evidence predating the row's OWN scheduled_date — an
  // attempt started on the visit's current scheduled day is that day's
  // genuine attempt even when this tap lands after midnight (overdue
  // visits are deliberately allowed above), so it stays on the idempotent
  // path, as does same-day evidence. No-evidence advanced states are left
  // alone — nothing proves them stale. Never heals complete/cancelled.
  const scheduledDayStr = scheduledDayOf(svc) || '';
  const {
    clears: staleFieldClears,
    hasStaleLifecycle,
    hasCurrentLifecycle,
  } = classifyLifecycleEvidence(svc);
  // The FULL heal keys off an ENTIRELY-old attempt: stale lifecycle
  // evidence with NO current-day stamp (a stale SMS guard alone is cleaned
  // by the flip below but does not prove an aborted attempt, and any
  // current-day stamp proves a genuine live attempt that must not be
  // regressed). Mixed shapes get an in-place cleanup of just the stale
  // fields further down, with the live state preserved.
  const staleEvidence = hasStaleLifecycle && !hasCurrentLifecycle;
  if (!opts._afterStaleHeal
    && staleEvidence
    && ['en_route', 'on_property'].includes(svc.track_state)) {
    // Shared rewind (see rewindStaleAttempt): CAS on the full observed
    // snapshot; a stale on_site status rewinds to confirmed atomically
    // with its history row.
    // A transaction/history error is a FAILURE, not a CAS loss: recursing
    // with the heal disabled would let the idempotent branch report ok on
    // the still-stale row — the tap would claim success while healing
    // nothing. Surface it so the caller 409s and the tech can retry.
    let healed;
    try {
      healed = await rewindStaleAttempt(serviceId, svc, staleFieldClears, { actorId: opts.actorId || null });
    } catch (err) {
      logger.error(`[track-transitions] stale-heal failed for ${serviceId}: ${err.message}`);
      return { ok: false, reason: 'stale_heal_failed' };
    }
    if (healed > 0) {
      logger.warn(`[track-transitions] healed stale ${svc.track_state} attempt on ${serviceId} (lifecycle evidence predates its scheduled date ${scheduledDayStr}); proceeding with fresh en-route flip`);
      // Heal confirmed: re-enter on a fresh read with healing bypassed.
      return markEnRoute(serviceId, { ...opts, _afterStaleHeal: true });
    }
    // CAS loss: the row changed under us, but it may STILL be stale (a
    // concurrent write can touch one stamp and leave the stale attempt
    // standing) — so healing must stay armed on the retry, bounded so two
    // writers can't ping-pong forever. Exhausted retries surface a
    // conflict rather than falling through to a phantom idempotent
    // success on the stale snapshot.
    const attempts = (opts._staleHealAttempts || 0) + 1;
    if (attempts >= 3) {
      logger.warn(`[track-transitions] stale-heal on ${serviceId} lost ${attempts} concurrent races; surfacing conflict`);
      return { ok: false, reason: 'concurrent_update' };
    }
    logger.info(`[track-transitions] stale-heal on ${serviceId} lost a concurrent transition; retrying on fresh state (attempt ${attempts})`);
    return markEnRoute(serviceId, { ...opts, _staleHealAttempts: attempts });
  }

  // Mixed shape: a genuine current-day attempt carrying stale residue from
  // an earlier aborted one (e.g. a current en_route_at next to a week-old
  // actual_start_time a partial reset left behind). Clear ONLY the stale
  // fields in place — no state or status change, no SMS side effects — so
  // completion duration doesn't measure from the old attempt. A zero-row
  // CAS result is NOT success: a concurrent lifecycle writer (e.g. the
  // arrival-SMS claim stamping its guard) changes a CAS field without
  // clearing the stale start, so re-read and retry (bounded), same as
  // markOnProperty — falling through would report success while the old
  // start survives into a multi-day completion duration.
  if (!opts._afterStaleHeal
    && hasStaleLifecycle && hasCurrentLifecycle
    && Object.keys(staleFieldClears).length > 0
    && ['en_route', 'on_property'].includes(svc.track_state)) {
    const attempts = (opts._staleHealAttempts || 0) + 1;
    if (attempts >= 3) {
      logger.warn(`[track-transitions] mixed-evidence cleanup on ${serviceId} lost ${attempts} concurrent races; surfacing conflict`);
      return { ok: false, reason: 'concurrent_update' };
    }
    let cleaned = 0;
    try {
      const { applyTrackLifecycleCas } = require('./rebooker');
      cleaned = await applyTrackLifecycleCas(
        db('scheduled_services')
          .where({ id: serviceId, status: svc.status, scheduled_date: svc.scheduled_date ?? null }),
        svc,
      ).update({ ...staleFieldClears, updated_at: new Date() });
    } catch (err) {
      logger.error(`[track-transitions] mixed-evidence stale-field cleanup failed for ${serviceId}: ${err.message}`);
      return { ok: false, reason: 'stale_heal_failed' };
    }
    // Success re-enters too: the fresh read classifies clean and the
    // idempotent branch answers from current state, not this stale snapshot.
    return markEnRoute(serviceId, cleaned > 0
      ? { ...opts, _afterStaleHeal: true }
      : { ...opts, _staleHealAttempts: attempts });
  }

  // Idempotent: if already en_route (or beyond), treat as success but don't
  // re-fire anything.
  if (svc.track_state !== 'scheduled') {
    if (opts.syncOperationalStatus && svc.track_state === 'en_route') {
      try {
        await syncOperationalStatus(svc, 'en_route', opts.actorId);
      } catch (err) {
        logger.error(`[track-transitions] sync en_route status failed: ${err.message}`);
      }
    }
    if (svc.track_state === 'en_route') await makeCurrentJob(svc, opts, 'idempotent sync');
    if (svc.track_state === 'en_route') {
      emitCustomerTrackRefresh(svc, 'en_route', svc.en_route_at || new Date());
    }
    // Grouped row already en route with its guard still NULL (a prior claim
    // error or provider failure): the re-entry IS the retry (codex r6) —
    // reclaim and send, fenced to the existing attempt's en_route_at.
    let retry = { smsSent: false, smsOutcome: undefined, visitClaim: null, claimToken: null };
    if (svc.visit_id && svc.track_state === 'en_route' && !svc.track_sms_sent_at
        && !opts._visitSibling && !opts.suppressCustomerSms) {
      retry = await claimAndSendEnRoute({ svc, serviceId, opts, attemptAt: svc.en_route_at });
    }
    return {
      ok: true,
      state: svc.track_state,
      enRouteAt: svc.en_route_at,
      smsSent: retry.smsSent,
      ...(retry.smsOutcome ? { smsOutcome: retry.smsOutcome } : {}),
      visitNotificationOwner: retry.visitClaim === 'owner',
      visitClaimToken: retry.claimToken || null,
      alreadyEnRoute: svc.track_state === 'en_route',
      _row: svc, _enRouteCtx: retry.enRouteCtx,
    };
  }

  // Atomic guard: only flip if still 'scheduled'. A partial reset can have
  // put track_state back to 'scheduled' while leaving the old attempt's
  // stamps and SMS guards behind — flipping over them would let completion
  // book a days-long duration from the stale start and would suppress
  // today's track SMS on the stale guard. When the evidence predates the
  // row's own scheduled day, clear those columns in the SAME atomic write.
  const now = new Date();
  // Per-field: only the columns whose values predate the scheduled day are
  // cleared (en_route_at is being overwritten by this flip regardless).
  const { en_route_at: _overwritten, ...staleFlipClears } = staleFieldClears;
  // The CAS matches the status + schedule tuple this read observed, not
  // just track_state: completion persists operational status BEFORE its
  // best-effort tracker flip, so a completion (or a concurrent move)
  // committing between this function's read and this write would otherwise
  // still match `track_state='scheduled'` and flip a finished visit back to
  // en_route — and the stale-clear variant would additionally erase its
  // lifecycle columns. A tuple change makes the write miss; the race path
  // below re-reads and reports whatever state won, with no side effects.
  const updated = await flipUnlessStreetLevelHeld(serviceId, (trx) => enRouteFlipQuery(trx, {
    serviceId, svc, opts, staleFlipClears, now,
  }));
  if (updated === null) {
    logger.info(`[track-transitions] markEnRoute skipped for ${serviceId}: street_level_hold`);
    return { ok: false, reason: 'street_level_hold' };
  }
  if (updated === VISIT_ON_HOLD) return { ok: false, reason: VISIT_ON_HOLD };

  if (updated === 0) {
    // Someone else won the race. Re-read and report THEIR state — not a
    // blanket success: the status/date/technician CAS can also miss when a
    // concurrent reschedule, reassignment, or completion moved the tuple while
    // track_state stayed 'scheduled'. In that shape nobody went en route and
    // no SMS fired, so claiming ok would make the caller report a flip that
    // never happened — surface a conflict instead and let the caller retry.
    const fresh = await loadService(serviceId);
    if (!matchesExpectedTechnician(fresh, opts)) {
      return { ok: false, reason: 'technician_changed' };
    }
    if (fresh?.track_state === 'scheduled') {
      return { ok: false, reason: 'concurrent_update' };
    }
    if (fresh?.track_state === 'en_route') await makeCurrentJob(fresh, opts, 'race sync');
    return {
      ok: true,
      state: fresh?.track_state || 'en_route',
      enRouteAt: fresh?.en_route_at || null,
      smsSent: false,
      alreadyEnRoute: fresh?.track_state === 'en_route' || !fresh,
      _row: svc,
    };
  }

  if (opts.syncOperationalStatus) {
    try {
      await syncOperationalStatus(svc, 'en_route', opts.actorId);
    } catch (err) {
      logger.error(`[track-transitions] sync en_route status failed: ${err.message}`);
    }
  }

  await makeCurrentJob(svc, opts, 'sync');
  emitCustomerTrackRefresh(svc, 'en_route', now);

  // SMS — guarded by track_sms_sent_at. A retap that won the UPDATE race
  // above still can't re-send because this check runs after the write.
  // A stale guard from the aborted earlier attempt was cleared in the flip
  // write above, so it must not suppress today's send. A same-day guard
  // (SMS already sent for THIS attempt) still suppresses.
  const sendResult = await claimAndSendEnRoute({ svc, serviceId, opts, staleFieldClears, attemptAt: now });
  const { smsSent, smsOutcome, visitClaim, claimToken } = sendResult;

  // One-time "introducing the app" email for a new recurring customer's first
  // visit — fired here so it lands exactly when "watch your tech arrive live"
  // is true. FIRE-AND-FORGET: the en-route endpoints await markEnRoute(), and
  // this send includes a SendGrid call with no timeout, so we must NOT await it
  // — the state change + track-link SMS have already landed and a slow provider
  // can't be allowed to stall the technician's request. Self-gating (flag +
  // recurring + first-visit + per-customer idempotency); never affects the
  // transition result.
  try {
    const RecurringAppIntro = require('./recurring-app-intro-email');
    RecurringAppIntro.maybeSendOnEnRoute(svc).catch((err) => {
      logger.error(`[track-transitions] app-intro email hook failed: ${err.message}`);
    });
  } catch (err) {
    logger.error(`[track-transitions] app-intro email hook failed to start: ${err.message}`);
  }

  return {
    ok: true,
    state: 'en_route',
    enRouteAt: now,
    smsSent,
    smsOutcome,
    visitNotificationOwner: visitClaim === 'owner',
    visitClaimToken: claimToken || null,
    alreadyEnRoute: false,
    _row: svc, _enRouteCtx: sendResult.enRouteCtx,
    actor: opts.actorType ? { type: opts.actorType, id: opts.actorId || null } : null,
    ...(opts.suppressCustomerSms ? { smsSuppressed: 'visit' } : {}),
  };
}

/**
 * Classify the outcome of one TwilioService.sendTechArrived attempt. Pure so the
 * suppressed-vs-retryable rule (the crux of the arrival guard's lifecycle) is
 * stated once and unit-testable without a DB or Twilio.
 *
 *   'sent'       a message went out — the claim stands as the idempotency guard.
 *   'suppressed' deterministic local suppression (opt-out / SMS disabled / no
 *                SMS-capable contact). The arrival is HANDLED; keep the claim so
 *                a later same-job signal can't re-fire if the pref flips.
 *   'retry'      a retryable miss (provider error / missing
 *                template, or sendTechArrived threw) — release the claim so a
 *                later arrival signal can try again.
 */
function classifyArrivalSend(result) {
  if (result && result.success) return 'sent';
  if (result && result.suppressed) return 'suppressed';
  return 'retry';
}

/**
 * THE single entry point for the customer arrival SMS. Every arrival signal —
 * the GPS-distance webhook (/api/webhooks/bouncie), the geofence userGeozone
 * webhook (/api/bouncie), a manual on-site tap, and the confirm-start flow —
 * converges on markOnProperty, which funnels all of them through exactly ONE
 * call to this function. Reason about arrival here, once, not per caller.
 *
 * Contract (the invariants six review rounds converged on):
 *  - CLAIM-then-act. A conditional `arrival_sms_sent_at IS NULL -> now()` UPDATE
 *    is the serializer: concurrent signals all reach an unstamped on_property
 *    row, exactly one wins the CAS and proceeds, the rest see 0 rows and bail.
 *    No lock is held across the Twilio call — the column IS the durable guard.
 *  - The guard means "arrival HANDLED", not "SMS delivered". Hence:
 *      • gate OFF -> claim and stop (handled; nothing sends). Stops a stale
 *        "has arrived" on the first retap after GATE_TECH_ARRIVED_SMS flips on
 *        (mirrors migration 20260626000010's backfill of pre-flip rows).
 *      • opt-out / SMS-disabled / no contact -> handled, KEEP the claim
 *        (classifyArrivalSend === 'suppressed'). Releasing would let a later
 *        same-job signal re-fire if the pref flips mid-visit.
 *      • retryable miss -> RELEASE the claim back to NULL so a later signal
 *        retries.
 *      • sent -> the claim stands forever as the idempotency guard.
 *  - ACTING tech, not the stale assignment. Callers pass actingTechId (the IMEI
 *    tech for geofence/GPS, the logged-in tech for manual/confirm-start); we
 *    prefer it over svc.technician_id, which can name someone who isn't on the
 *    property after a crew swap.
 *
 * suppressArrivalSms is owned by the caller (markOnProperty), which simply does
 * not funnel a suppressed signal here — the flip leaves the guard NULL so a
 * later real arrival still sends. sendTechArrived also self-guards on twilioSms.
 */
async function maybeSendArrivalSms(svc, serviceId, actingTechId, claimArrivedAt = null, expectTechnicianId = null) {
  if (svc.arrival_sms_sent_at) return 'already_handled';
  // Atomically CLAIM the first on-site flip before doing anything else (see the
  // CLAIM-then-act invariant above). We claim regardless of the gate: the guard
  // means "handled", so an arrival under a disabled gate is recorded, not sent.
  // The claim is ATTEMPT-scoped, not just state-scoped: it matches the
  // effective arrival timestamp the caller observed/wrote plus the schedule
  // tuple, so a delayed invocation from an old attempt cannot claim a
  // rescheduled-and-re-arrived row (which would suppress the new attempt's
  // real arrival text). The claim value is THIS invocation's stamp, so the
  // retry release below can release exactly this claim and never a later
  // attempt's.
  const claimStamp = new Date();
  const claimQuery = db('scheduled_services')
    .where({
      id: serviceId,
      track_state: 'on_property',
      scheduled_date: svc.scheduled_date ?? null,
    })
    .whereNull('arrival_sms_sent_at');
  // A technician's own start claims only while the visit is still theirs: a
  // miss leaves the guard NULL for the newly assigned technician's arrival
  // (codex #5568 r9 pre-push P1).
  if (expectTechnicianId) claimQuery.where('technician_id', expectTechnicianId);
  // ms-truncated on both sides: claimArrivedAt can be a row-read value
  // (pg returns Dates at ms precision) compared against a column that
  // may carry microseconds from a SQL now() write.
  if (claimArrivedAt == null) {
    claimQuery.whereNull('arrived_at');
  } else {
    claimQuery.whereRaw(
      `date_trunc('milliseconds', arrived_at) = date_trunc('milliseconds', ?::timestamptz)`,
      [new Date(claimArrivedAt)],
    );
  }
  const claimed = await claimQuery.update({ arrival_sms_sent_at: claimStamp });
  if (!claimed) return 'not_claimed';

  // Gate off: the claim stands as "handled" so no later signal re-sends.
  if (!isEnabled('techArrivedSms')) return 'gate_off';

  // The COMPLETE attempt fence: everything the claim above matched, plus this invocation's own claim
  // stamp. A re-armed visit that arrived again (a new arrival time, a new claim) no longer matches.
  const arrivalAttemptFence = function arrivalAttempt() {
    this.where({ id: serviceId, track_state: 'on_property', scheduled_date: svc.scheduled_date ?? null, arrival_sms_sent_at: claimStamp });
    if (expectTechnicianId) this.where('technician_id', expectTechnicianId);
    if (claimArrivedAt == null) this.whereNull('arrived_at');
    else this.whereRaw(`date_trunc('milliseconds', arrived_at) = date_trunc('milliseconds', ?::timestamptz)`, [new Date(claimArrivedAt)]);
  };

  let outcome = 'retry';
  try {
    const techId = actingTechId || svc.technician_id;
    const tech = techId
      ? await db('technicians').where({ id: techId }).first('name')
      : null;
    const techName = tech?.name || 'Your Waves technician';
    // GATE_ONE_TEXT_PER_CUSTOMER_DAY: once per customer, address, technician and day, from a recorded
    // delivery, not from the claim above (which is stamped before any send). Gate off: just the send.
    const result = await sendTrackTextOnce(svc, 'arrived', (extra) => TwilioService.sendTechArrived(svc.customer_id, techName, { scheduledServiceId: serviceId, scheduledDate: svc.scheduled_date ?? null, scheduledWindowStart: svc.window_start ?? null, arrivedAt: claimArrivedAt ?? null, ...extra }), { fence: arrivalAttemptFence, technicianId: techId });
    outcome = classifyArrivalSend(result);
  } catch (err) {
    logger.error(`[track-transitions] arrival SMS failed: ${err.message}`);
    outcome = 'retry';
  }
  if (outcome === 'retry') {
    try {
      // Release ONLY the exact claim this invocation created — an id-only
      // release could erase a later attempt's claim and double-send.
      await db('scheduled_services')
        .where({ id: serviceId, arrival_sms_sent_at: claimStamp })
        .update({ arrival_sms_sent_at: null });
    } catch (err) {
      logger.error(`[track-transitions] arrival SMS guard release failed: ${err.message}`);
    }
  }
  return outcome;
}

/**
 * Phase 1 stub. Phase 2 wires this into geofence dwell detection.
 * Safe to call manually; just flips state when called from en_route.
 */
async function markOnProperty(serviceId, opts = {}) {
  const svc = await loadService(serviceId);
  if (!svc) return { ok: false, reason: 'not_found' };
  // Visit-sibling expected-state fence (codex #3603 r9): a fan-out write
  // for a row that no longer is the row the fan-out locked (rescheduled /
  // detached in between) is refused rather than applied to the new attempt.
  if (siblingStateChanged(svc, opts)) return { ok: false, reason: 'sibling_state_changed' };

  if (svc.cancelled_at) return { ok: false, reason: 'already_cancelled' };
  // A technician's own start passes expectTechnicianId: a reassignment that
  // committed after their timer insert must not let the former technician
  // advance the visit or text the customer an arrival naming them (codex
  // #5568 r9 P1). The flip below carries the same predicate, so a
  // reassignment landing after this read misses the CAS instead.
  if (opts.expectTechnicianId && String(svc.technician_id || '') !== String(opts.expectTechnicianId)) {
    return { ok: false, reason: 'technician_changed' };
  }
  // Terminal operational status rejects on EVERY load (same guard as
  // markEnRoute): the stale-attempt repair below reloads and re-enters,
  // and a completion can commit its status between the heal and that
  // reload — the row then reads status='completed' with
  // track_state='scheduled', and without this guard the re-entry would
  // flip a finished visit to on_property and could text an arrival.
  if (['completed', 'skipped', 'no_show'].includes(String(svc.status))) {
    return { ok: false, reason: `terminal_status: ${svc.status}` };
  }
  if (String(svc.status) === 'cancelled') return { ok: false, reason: 'already_cancelled' };
  // A live street-level address hold is not advanced by ANY field path (geofence, Bouncie, timer start):
  // the office confirms the address first. The shared seam skips the advance (ids only in the log).
  if (await require('./street-level-hold').isStreetLevelHoldVisit(serviceId)) {
    logger.info(`[track-transitions] markOnProperty skipped for ${serviceId}: street_level_hold`);
    return { ok: false, reason: 'street_level_hold' };
  }
  if (!opts.allowFutureDate && isFutureScheduledDate(svc.scheduled_date)) {
    return { ok: false, reason: 'future_scheduled_date' };
  }
  if (
    svc.track_state !== 'on_property' &&
    !['scheduled', 'en_route'].includes(svc.track_state)
  ) {
    // Geofence arrival can be the first signal we get when a tech forgot to tap
    // En Route, so scheduled/en_route -> on_property is a valid forward jump;
    // anything else is a bad transition.
    return { ok: false, reason: `bad_state: ${svc.track_state}` };
  }

  // Stale-attempt repair — arrival can be the FIRST signal on a rescheduled
  // row still stuck at the old attempt's advanced track_state, and the
  // idempotent branch below would otherwise preserve prior-day timestamps,
  // sync on_site, and later book a multi-day duration. Same doctrine as
  // markEnRoute: an ENTIRELY-old attempt rewinds fully (shared
  // rewindStaleAttempt); mixed evidence (any current-day stamp = genuine
  // live attempt) gets only its stale fields cleared in place. Either way
  // re-enter on a fresh read, bounded against concurrent-writer ping-pong.
  {
    const {
      clears: opStaleClears,
      hasStaleLifecycle: opHasStale,
      hasCurrentLifecycle: opHasCurrent,
    } = classifyLifecycleEvidence(svc);
    if (!opts._afterStaleHeal
      && opHasStale
      && ['en_route', 'on_property'].includes(svc.track_state)
      && !['completed', 'cancelled', 'skipped', 'no_show'].includes(String(svc.status))) {
      const attempts = (opts._staleHealAttempts || 0) + 1;
      if (attempts >= 3) {
        logger.warn(`[track-transitions] on-property stale repair on ${serviceId} lost ${attempts} concurrent races; surfacing conflict`);
        return { ok: false, reason: 'concurrent_update' };
      }
      if (!opHasCurrent) {
        let healed;
        try {
          healed = await rewindStaleAttempt(serviceId, svc, opStaleClears, { actorId: opts.actingTechId || null });
        } catch (err) {
          logger.error(`[track-transitions] on-property stale-heal failed for ${serviceId}: ${err.message}`);
          return { ok: false, reason: 'stale_heal_failed' };
        }
        if (healed > 0) {
          logger.warn(`[track-transitions] healed stale ${svc.track_state} attempt on ${serviceId} before arrival; proceeding with fresh on-property flip`);
          return markOnProperty(serviceId, { ...opts, _afterStaleHeal: true });
        }
        return markOnProperty(serviceId, { ...opts, _staleHealAttempts: attempts });
      }
      if (Object.keys(opStaleClears).length > 0) {
        try {
          const { applyTrackLifecycleCas } = require('./rebooker');
          await applyTrackLifecycleCas(
            db('scheduled_services')
              .where({ id: serviceId, status: svc.status, scheduled_date: svc.scheduled_date ?? null }),
            svc,
          ).update({ ...opStaleClears, updated_at: new Date() });
        } catch (err) {
          logger.error(`[track-transitions] mixed-evidence stale-field cleanup failed for ${serviceId}: ${err.message}`);
        }
        return markOnProperty(serviceId, { ...opts, _staleHealAttempts: attempts });
      }
    }
  }

  // The single row this invocation will fire the arrival SMS for. Set ONLY when
  // we observe the job on_property — whether we flip it here, find it already
  // there, or lose the flip to a concurrent winner. Every path then funnels
  // through the one maybeSendArrivalSms call at the tail, which self-serializes
  // via the arrival_sms_sent_at CAS so concurrent signals never double-send.
  let arrivalRow = null;
  // The effective arrival timestamp of THIS attempt (the value the row
  // carries after this invocation's writes) — scopes the SMS claim so a
  // delayed old-attempt signal can never claim a re-arrived row.
  let claimArrivedAt = null;
  let result;

  if (svc.track_state === 'on_property') {
    // Idempotent re-entry: a prior signal already flipped the state. Re-sync the
    // operational side effects and let the tail call retry a still-unsent arrival
    // (guard NULL) — a no-op once stamped.
    const lifecycleUpdates = buildOnSiteLifecycleUpdates(svc, svc.arrived_at || new Date());
    if (Object.keys(lifecycleUpdates).length > 0) {
      await db('scheduled_services')
        .where({ id: serviceId })
        .update({ ...lifecycleUpdates, updated_at: new Date() });
    }
    try {
      await syncOperationalStatus(svc, 'on_site');
    } catch (err) {
      logger.error(`[track-transitions] sync on_site status failed: ${err.message}`);
    }
    if (svc.technician_id) {
      try {
        await setTechJobStatus({
          tech_id: svc.technician_id,
          status: 'on_site',
          current_job_id: svc.id,
        });
      } catch (err) {
        logger.error(`[track-transitions] tech_status on_site idempotent sync failed: ${err.message}`);
      }
    }
    emitCustomerTrackRefresh(svc, 'on_property', svc.arrived_at || lifecycleUpdates.arrived_at || new Date());
    arrivalRow = svc;
    claimArrivedAt = svc.arrived_at || lifecycleUpdates.arrived_at || null;
    result = { ok: true, state: 'on_property', arrivedAt: svc.arrived_at || lifecycleUpdates.arrived_at || null };
  } else {
    const now = new Date();
    const onSiteUpdates = buildOnSiteLifecycleUpdates(svc, now);
    // The flip is bound to the observed status/date and full lifecycle
    // snapshot: a reschedule committing after the read can reset the row
    // onto a NEW date with track_state='scheduled', and an id+state match
    // alone would advance the moved visit to on_property, restore old
    // lifecycle values, and sync it on-site. Any change makes this miss;
    // the re-read below distinguishes a genuine arrival race from a
    // conflicting rewrite.
    const { applyTrackLifecycleCas } = require('./rebooker');
    const updated = await flipUnlessStreetLevelHeld(serviceId, (trx) => {
      const flip = trx('scheduled_services')
        .where({ id: serviceId, status: svc.status, scheduled_date: svc.scheduled_date ?? null });
      return applyTrackLifecycleCas(fenceFlip(flip, opts).whereIn('track_state', ['scheduled', 'en_route']), svc)
        .update({
          track_state: 'on_property',
          ...onSiteUpdates,
          updated_at: now,
        });
    });
    if (updated === null) {
      logger.info(`[track-transitions] markOnProperty skipped for ${serviceId}: street_level_hold`);
      return { ok: false, reason: 'street_level_hold' };
    }
    if (updated === VISIT_ON_HOLD) return { ok: false, reason: VISIT_ON_HOLD };
    if (updated === 0) {
      // Lost the flip to a concurrent signal. We can't assume the winner owned
      // the send — a geofence drive-past wins with suppressArrivalSms and leaves
      // the guard NULL with no guaranteed later trigger (the manual start-job
      // path that lost here won't re-fire). So a non-suppressed loser for an
      // already-on_property job must still funnel through the tail call; the CAS
      // prevents a double-send if the winner already sent. A miss where the
      // fresh row is NOT on_property is a conflicting rewrite (reschedule /
      // completion), not an arrival race — surface it instead of success.
      const fresh = await loadService(serviceId);
      if (fresh?.track_state !== 'on_property') {
        return { ok: false, reason: 'concurrent_update' };
      }
      // The miss may be the technician predicate: another signal already put
      // a reassigned visit on property. Never funnel the former technician
      // into the arrival send (codex #5568 r9 pre-push P1).
      if (opts.expectTechnicianId && String(fresh.technician_id || '') !== String(opts.expectTechnicianId)) {
        return { ok: false, reason: 'technician_changed' };
      }
      if (fresh?.technician_id && fresh.track_state === 'on_property') {
        try {
          await setTechJobStatus({
            tech_id: fresh.technician_id,
            status: 'on_site',
            current_job_id: fresh.id,
          });
        } catch (err) {
          logger.error(`[track-transitions] tech_status on_site race sync failed: ${err.message}`);
        }
      }
      if (fresh?.track_state === 'on_property') {
        arrivalRow = fresh;
        claimArrivedAt = fresh.arrived_at || null;
      }
      result = { ok: true, state: fresh?.track_state || 'on_property', arrivedAt: fresh?.arrived_at || null };
    } else {
      try {
        await syncOperationalStatus(svc, 'on_site');
      } catch (err) {
        logger.error(`[track-transitions] sync on_site status failed: ${err.message}`);
      }
      if (svc.technician_id) {
        try {
          await setTechJobStatus({
            tech_id: svc.technician_id,
            status: 'on_site',
            current_job_id: svc.id,
          });
        } catch (err) {
          logger.error(`[track-transitions] tech_status on_site sync failed: ${err.message}`);
        }
      }
      emitCustomerTrackRefresh(svc, 'on_property', now);
      arrivalRow = svc;
      claimArrivedAt = svc.arrived_at || onSiteUpdates.arrived_at || null;
      result = { ok: true, state: 'on_property', arrivedAt: now };
    }
  }

  // The SINGLE arrival fire point for all three branches. suppressArrivalSms
  // (geofence drive-past for a job the tech hasn't actually started) skips it —
  // the flip leaves the guard NULL so a later real arrival still sends.
  // maybeSendArrivalSms owns claim -> gate -> acting-tech -> send -> release.
  let arrivalSms = 'not_attempted';
  let visitClaim = null;
  let claimToken = null;
  if (arrivalRow && !opts.suppressArrivalSms) {
    // Visit-scoped claim before the per-row arrival sender, taken under the
    // stop lock with membership verified (codex r4/r5).
    if (svc.visit_id && !opts._visitSibling && !arrivalRow.arrival_sms_sent_at) {
      const claim = await require('./visit-groups').claimVisitNotification(svc, 'on_site');
      visitClaim = claim && claim.state;
      claimToken = claim && claim.token;
    }
    if (visitClaim === 'owner' && !(await require('./visit-groups').renewNotificationLease(svc.visit_id, 'on_site', claimToken))) {
      arrivalSms = 'lease_expired'; // our lease lapsed before sending — never send twice (r9)
    } else if (visitClaim === null || visitClaim === 'owner' || visitClaim === 'detached') {
      arrivalSms = await maybeSendArrivalSms(arrivalRow, serviceId, opts.actingTechId, claimArrivedAt, opts.expectTechnicianId || null);
    } else if (visitClaim === 'taken') {
      arrivalSms = 'covered';
      try {
        // Fenced to THIS arrival attempt (r6): same predicate shape as the
        // arrival guard claim — tracker state, schedule tuple, arrived_at.
        const fence = db('scheduled_services')
          .where({ id: serviceId, visit_id: svc.visit_id, track_state: 'on_property', scheduled_date: svc.scheduled_date ?? null })
          .whereNull('arrival_sms_sent_at');
        if (claimArrivedAt == null) fence.whereNull('arrived_at');
        else fence.whereRaw(`date_trunc('milliseconds', arrived_at) = date_trunc('milliseconds', ?::timestamptz)`, [new Date(claimArrivedAt)]);
        await fence.update({ arrival_sms_sent_at: new Date() });
      } catch (err) {
        logger.error(`[track-transitions] arrival covered stamp failed for ${serviceId}: ${err.message}`);
      }
    } else {
      // unknown claim state, or a live claim in flight: never send, guard stays NULL
      arrivalSms = visitClaim === 'in_flight' ? 'claim_in_flight' : 'claim_error';
    }
  }
  if (result && result.ok) {
    result.arrivalSms = arrivalSms;
    // Visit group: this is the canonical arrival path for every signal
    // (manual, admin, geofence, GPS, time clock), so the whole stop follows
    // from here (visit-group-scope.md §3; codex #3603 r1). Siblings re-enter
    // with _visitSibling and never fan out again. Audit actor: opts.actorId
    // (admin flips pass the authenticated admin here, NOT as actingTechId —
    // that one names the tech in the customer text).
    // A suppressed arrival is a geofence DRIVE-PAST (the tech is still on
    // another job) — it is not a live grouped-stop transition and must not
    // start the siblings (codex r7); the real arrival (manual / time clock /
    // a later ENTER) fans out.
    if (!opts._visitSibling && !opts.suppressArrivalSms) {
      await applyStopFanOutOrDrivewaySync(result, {
        row: svc, kind: 'on_site', actorType: opts.actorType || 'tech',
        actorId: opts.actorId || opts.actingTechId || null, smsOutcome: arrivalSms,
        notificationOwner: visitClaim === 'owner', claimToken,
        timestamp: result.arrivedAt, syncSameDriveway: opts.syncSameDriveway,
      });
    }
  }
  return result;
}

/**
 * Flip to 'complete'. Admin-dispatch's PUT /:id/status (status='completed')
 * and POST /:id/complete both route through here so the customer-visible
 * state machine stays canonical.
 *
 * opts.untrustedLifecycleSpan (backdated quiet closeouts — admin-dispatch
 * `backfill: true`): skip the buildCompletionLifecycleUpdates rebuild. On a
 * stale row that helper would stamp NOW into actual_end_time/check_out_time
 * and book the stale-start→now gap as service_time_minutes/
 * actual_duration_minutes — re-polluting, AFTER the completion transaction,
 * exactly the columns applyBackfillDurationPolicy stripped (or set from the
 * operator's typed duration). Job-costing's durable untrusted-span guard
 * prefers persisted service_time_minutes as explicit labor, so the rebuilt
 * span would also book weeks of labor. Under the flag the tracker writes
 * only its own bookkeeping — the track_state flip, updated_at — and every
 * lifecycle timing/duration column keeps whatever the policy persisted.
 *
 * completed_at under the flag comes from opts.completedAt — the caller's
 * backdated service-day end instant (admin-dispatch's
 * backfillCompletionEndInstant) — because day-scale readers treat the column
 * as "when the visit completed", not tracker bookkeeping: a NOW stamp fed
 * the closeout date into pricing-reality-check's lookback COALESCE and its
 * minutesBetween(arrived_at, completed_at) fallback (Codex P2, PR #2897 fix
 * round 4), the termite-bond sync's third preference, and billing
 * recovery's aging. Since fix round 9 the backfill caller supplies an
 * instant for EVERY shape (ET noon of the service day when the end is not
 * operator-stated) — a NULL completed_at hid priced-but-uninvoiced
 * backfills from Billing Recovery's completed_at window, and the sub-day
 * pair readers now guard on the record's durable structured_notes.backfill
 * marker instead. The no-instant contract is kept defensively: a null/
 * invalid opts.completedAt still writes NOTHING rather than falling back
 * to the wall clock (legacy pre-tracking rows already carry NULL
 * completed_at and every reader falls back via COALESCE/scheduled_date).
 * Default (every non-backfill caller) is unchanged: completed_at = now.
 */
async function markComplete(serviceId, opts = {}) {
  const svc = await loadService(serviceId);
  if (!svc) return { ok: false, reason: 'not_found' };
  if (!opts.allowFutureDate && isFutureScheduledDate(svc.scheduled_date)) {
    return { ok: false, reason: 'future_scheduled_date' };
  }
  if (svc.track_state === 'complete') {
    // A supplied finite instant is honored on the already-complete path too
    // (codex P2 #3152 round 12): a visit completed earlier through the
    // status route and finalized later with a live time correction takes
    // this early return — completed_at must still move to the corrected end
    // or date-window readers keep the late-closeout day. Idempotent on
    // retries: the supplied instant is deterministic (start + typed
    // minutes, or the backdated service-day instant), so a re-run writes
    // the same value or nothing. Callers that pass none are unchanged.
    const suppliedCompletedAt = finiteDate(opts.completedAt);
    // Fenced against newer corrections (codex P2 #3152 round 13): the
    // finalization's SECOND tracker refresh can run after an admin saved a
    // newer duration through the time-on-site PATCH — restoring the older
    // instant here would split completed_at from the newer end fields. When
    // the caller states which correction revision its instant belongs to
    // (expectedCorrectionSeq; undefined = legacy caller, no fence; null =
    // never corrected), the rewrite only lands while the row's monotonic
    // seq still matches — the seq, not the minutes value, because a
    // same-minutes re-save that repairs clamped end fields is a NEW
    // correction the value comparison cannot see (codex P2 round 17). The
    // UPDATE is additionally conditional on the completed_at this call
    // observed, so a move between read and write skips instead of clobbers.
    const normSeq = (v) => (v == null ? null : Number(v));
    const stampMatchesCaller = opts.expectedCorrectionSeq === undefined
      || normSeq(svc.time_on_site_correction_seq) === normSeq(opts.expectedCorrectionSeq);
    if (suppliedCompletedAt
      && stampMatchesCaller
      && (!svc.completed_at || new Date(svc.completed_at).getTime() !== suppliedCompletedAt.getTime())) {
      const moved = await db('scheduled_services')
        .where({ id: serviceId })
        .modify((q) => {
          if (svc.completed_at == null) q.whereNull('completed_at');
          else q.where('completed_at', svc.completed_at);
          // completed_at alone is not a version token for every correction
          // (codex P2 #3152 round 14): a newer clamped correction moves the
          // durable stamp and duration but deliberately leaves completed_at
          // untouched, so this write must ALSO be conditional on the
          // correction revision the caller's instant belongs to — the
          // monotonic seq since round 17 (minutes equality misses a
          // same-value re-save). Guarded on the column existing in the
          // loaded row so pre-migration environments skip the predicate
          // (no corrections can exist there).
          if (opts.expectedCorrectionSeq !== undefined
            && Object.prototype.hasOwnProperty.call(svc, 'time_on_site_correction_seq')) {
            q.whereRaw('time_on_site_correction_seq IS NOT DISTINCT FROM ?', [
              opts.expectedCorrectionSeq == null ? null : Number(opts.expectedCorrectionSeq),
            ]);
          }
        })
        .update({
          completed_at: suppliedCompletedAt,
          updated_at: new Date(),
        });
      if (moved > 0) svc.completed_at = suppliedCompletedAt;
    }
    emitCustomerTrackRefresh(svc, 'complete', svc.completed_at || new Date());
    return { ok: true, state: 'complete', completedAt: svc.completed_at };
  }
  if (!['scheduled', 'en_route', 'on_property'].includes(svc.track_state)) {
    return { ok: false, reason: `bad_state: ${svc.track_state}` };
  }

  const now = new Date();
  // Untrusted span: caller-supplied backdated instant or nothing (see the
  // function comment). Trusted path: a caller-supplied finite instant is
  // honored (the live admin time-on-site override passes its corrected end
  // so date-window readers that prefer completed_at attribute the visit to
  // the corrected day — codex P2 #3152 round 11), else the wall clock, as
  // always for every caller that passes none.
  //
  // The correction-stamp fence applies on THIS branch too (codex P2 #3152
  // round 15): a correction can land between the completion transaction's
  // commit and this first tracker transition — its completed_at is already
  // on the row, and stamping `now` (or this caller's stale instant) over it
  // would split completed_at from the corrected end fields. When the caller
  // states which correction revision its instant belongs to and the row's
  // monotonic seq disagrees, completed_at is left exactly as the row
  // carries it — and so are the lifecycle end/duration columns the
  // correction owns: the write degrades to a transition-only flip of
  // track_state. The seq, not the minutes value, is the fence (codex P2
  // round 17): a same-minutes re-save is a new correction too.
  //
  // The fence is atomic, not just in-memory (codex P2 #3152 round 16): a
  // correction that commits between loadService and the UPDATE would pass
  // the in-memory check on the stale row, so the full write also carries
  // the seq predicate. Zero rows with the predicate on is ambiguous —
  // state moved or seq moved — and the transition-only retry resolves it:
  // it matches only while the state is still transitionable, meaning the
  // correction (not the state) moved mid-flight.
  const normStamp = (v) => (v == null ? null : Number(v));
  const transitionStampMatches = opts.expectedCorrectionSeq === undefined
    || normStamp(svc.time_on_site_correction_seq) === normStamp(opts.expectedCorrectionSeq);
  // The atomic predicate is on by DEFAULT (codex P2 #3152 round 18): the
  // ordinary status-route completions pass no expectation, but their
  // loadService→UPDATE window races the correction PATCH all the same — a
  // caller with no stated revision fences against the revision THIS call
  // observed at load, so a correction committing inside the window turns
  // the full lifecycle write into the transition-only retry instead of a
  // stale overwrite. A caller-stated revision keeps precedence.
  const fenceSeq = opts.expectedCorrectionSeq !== undefined
    ? opts.expectedCorrectionSeq
    : (svc.time_on_site_correction_seq ?? null);
  // A correction that committed BEFORE this load owns the row exactly as
  // much as one that commits after it — and the seq predicate only detects
  // post-load movement (codex P2 #3152 round 20). When the caller states no
  // revision (an ordinary status-route completion) and the loaded row
  // already carries ANY correction revision, the flip degrades to
  // transition-only. Unconditional on completed_at (codex P2 round 26): a
  // clamped or no-start correction bumps the seq while deliberately
  // stamping NO end — the unknown-end posture — and a full update here
  // would write wall-clock end stamps beside the corrected duration,
  // exactly the pairing the correction chose not to make.
  const priorCorrectionOwnsRow = opts.expectedCorrectionSeq === undefined
    && normStamp(svc.time_on_site_correction_seq) != null;
  let completedAtStamp = (!transitionStampMatches || priorCorrectionOwnsRow)
    ? null // the correction owns completed_at — the row's value stands
    : (opts.untrustedLifecycleSpan
      ? finiteDate(opts.completedAt)
      : (finiteDate(opts.completedAt) || now));
  const transitionableStates = ['scheduled', 'en_route', 'on_property'];
  // Guarded on the column existing in the loaded row so pre-migration
  // environments skip the predicate (no stamps can exist there) — same
  // contract as the already-complete branch above.
  const stampFenceActive = Object.prototype.hasOwnProperty.call(svc, 'time_on_site_correction_seq');
  const transitionOnlyFlip = () => db('scheduled_services')
    .where({ id: serviceId })
    .whereIn('track_state', transitionableStates)
    .update({ track_state: 'complete', updated_at: now });
  let updated;
  if (!transitionStampMatches || priorCorrectionOwnsRow) {
    updated = await transitionOnlyFlip();
  } else {
    updated = await db('scheduled_services')
      .where({ id: serviceId })
      .whereIn('track_state', transitionableStates)
      .modify((q) => {
        if (stampFenceActive) {
          q.whereRaw('time_on_site_correction_seq IS NOT DISTINCT FROM ?', [
            fenceSeq == null ? null : Number(fenceSeq),
          ]);
        }
      })
      .update({
        track_state: 'complete',
        ...(completedAtStamp ? { completed_at: completedAtStamp } : {}),
        ...(opts.untrustedLifecycleSpan ? {} : buildCompletionLifecycleUpdates(svc, now)),
        updated_at: now,
      });
    if (updated === 0 && stampFenceActive) {
      updated = await transitionOnlyFlip();
      if (updated > 0) completedAtStamp = null;
    }
  }
  if (updated === 0) {
    const fresh = await loadService(serviceId);
    return { ok: true, state: fresh?.track_state || 'complete', completedAt: fresh?.completed_at || null };
  }
  if (svc.technician_id) {
    try {
      await clearTechCurrentJob({ tech_id: svc.technician_id, current_job_id: svc.id, status: 'idle' });
    } catch (err) {
      logger.error(`[track-transitions] tech_status complete clear failed: ${err.message}`);
    }
  }
  // Every completion route ends here, once: record which SOP revision applied (never throws).
  await require('./visit-sop').saveVisitSop(serviceId);
  emitCustomerTrackRefresh(svc, 'complete', completedAtStamp || now);
  return {
    ok: true,
    state: 'complete',
    completedAt: completedAtStamp || null,
    actor: opts.actorType ? { type: opts.actorType, id: opts.actorId || null } : null,
  };
}

// Cancelling the primary pulls its pending, never-confirmed call-created
// follow-up (visit 2) off the schedule too — shared helper, also invoked
// by the admin bulk-cancel and status-route cancel paths. Best-effort:
// a cascade failure must not fail the primary cancel. Idempotent, so it
// also runs on the already-cancelled/0-row retry paths — a prior attempt
// may have cancelled the tracker but died before reaching the cascade,
// which would otherwise strand the follow-up active forever.
async function cascadeCallFollowUpCancel(serviceId, actorId = null, approval = null, cancelFence = null) {
  try {
    const { cancelCallFollowUpsForParentCancel } = require('./call-booking-catalog');
    await cancelCallFollowUpsForParentCancel({
      conn: db, parentServiceId: serviceId, actorId,
      // Recovery sweep only: each child's cancel re-proves the parent is still the cancelled one the card approved.
      ...(cancelFence ? { parentFence: cancelFence } : {}),
      // Opt-in (the Intelligence Bar cancel card): only the approved linked visits, each re-checked under its lock.
      ...(approval ? { approvedChildren: approval.linkedChildren, report: approval.linkedChildReport } : {}),
    });
  } catch (err) {
    logger.error(`[track-transitions] call follow-up cancel cascade failed for ${serviceId}: ${err.message}`);
    // Recovery sweep only: a failed cascade is not a finished step; the sweep retries the bundle.
    if (cancelFence) cancelFence.hits.push('cascade_error');
    if (approval && approval.linkedChildReport && Array.isArray(approval.linkedChildReport.skipped)) {
      for (const child of approval.linkedChildren) approval.linkedChildReport.skipped.push({ id: child.id, reason: 'cascade_failed' });
    }
  }
}

/**
 * Admin-only cancel. Extends token expiry to NOW()+24h so the customer
 * can still see the cancelled state for a day.
 */
// Recovery sweep only (cancelFence, services/cancel-generation-fence.js). The tracker flip's own transaction proves the
// generation, but its share lock ends at the commit. These two helpers keep the two writes that follow under the same proof:
//  - the technician-state cleanup runs in a transaction that share-locks the visit and proves the generation first, and takes
//    the tech_status row NOWAIT (a busy row refuses at once instead of waiting while the visit lock is held);
//  - the stale "cancelled" refresh broadcast is sent only after a fresh check that the visit is still the approved cancel.
async function clearTechStateUnderFence(svc, cancelFence) {
  const { assertCancelGeneration, CancelFenceError } = require('./cancel-generation-fence');
  try {
    await db.transaction(async (trx) => {
      await assertCancelGeneration(trx, cancelFence);
      await clearTechCurrentJob({ tech_id: svc.technician_id, current_job_id: svc.id, status: 'idle', conn: trx, noWait: true });
    });
  } catch (err) {
    if (err && err.code === '55P03') {
      cancelFence.hits.push('tech_state_busy');
      throw new CancelFenceError('tech_state_busy');
    }
    throw err;
  }
}

// The technician's current-job cleanup of a cancelled visit. Without a fence it is the ordinary best-effort clear (errors are
// logged). With a fence it runs under the generation proof; returns false when the fence refused it (the visit changed or a row
// was busy), so the caller stops and the sweep abandons or retries. It also runs on the already-cancelled path, so a retry after
// a busy first attempt (the tracker flip had already committed) still finishes it.
async function clearTechStateOnCancel(svc, cancelFence) {
  if (!svc.technician_id) return true;
  try {
    if (cancelFence) {
      await clearTechStateUnderFence(svc, cancelFence);
    } else {
      await clearTechCurrentJob({ tech_id: svc.technician_id, current_job_id: svc.id, status: 'idle' });
    }
  } catch (err) {
    if (err && err.code === 'CANCEL_FENCE') return false;
    logger.error(`[track-transitions] tech_status cancel clear failed: ${err.message}`);
    // Recovery sweep only: a failed cleanup is NOT done. It is recorded as a fence hit so the sweep retries the bundle instead
    // of saving the follow-through as finished (the unfenced callers keep the best-effort behavior).
    if (cancelFence) {
      cancelFence.hits.push('tech_state_error');
      return false;
    }
  }
  return true;
}

async function approvedCancelStillStands(cancelFence) {
  if (!cancelFence) return true;
  const { assertCancelGeneration, isCancelFence } = require('./cancel-generation-fence');
  try {
    await assertCancelGeneration(db, cancelFence);
    return true;
  } catch (err) {
    if (isCancelFence(err)) return false;
    throw err;
  }
}

// The refusal for a visit that can no longer be cancelled by status or tracker state, or null.
function cancelRefusalFor(svc) {
  if (svc.status === 'completed') return 'cannot_cancel_complete';
  if (svc.status === 'skipped') return 'cannot_cancel_skipped';
  if (svc.status === 'no_show') return 'cannot_cancel_no_show';
  // A tracker already cancelled with an older status is repaired by the canonical transition, so it is not refused here.
  if (svc.track_state === 'complete') return 'cannot_cancel_complete';
  return null;
}

// The one transaction that cancels the visit: fence proof first (recovery sweep only), the canonical status transition when
// the status is not yet cancelled, then the tracker flip. A lost tracker race throws TRACK_CANCEL_RACE for the reconcile.
async function persistTrackCancellation({ serviceId, current, now, expiry, reason, actorId, cancelFence }) {
  const { transitionJobStatus } = require('./job-status');
  return db.transaction(async (trx) => {
    if (cancelFence) await require('./cancel-generation-fence').assertCancelGeneration(trx, cancelFence);
    if (current.status !== 'cancelled') {
      if (!['pending', 'confirmed', 'rescheduled', 'en_route', 'on_site'].includes(current.status)) {
        const invalid = new Error(`cannot cancel service from operational status ${current.status}`);
        invalid.code = 'INVALID_CANCEL_STATUS';
        throw invalid;
      }
      await transitionJobStatus({
        jobId: serviceId,
        fromStatus: current.status,
        toStatus: 'cancelled',
        transitionedBy: actorId || null,
        trx,
      });
    }
    const update = trx('scheduled_services').where({ id: serviceId });
    if (current.track_state !== 'cancelled') {
      update.whereIn('track_state', ['scheduled', 'en_route', 'on_property']);
    }
    const updated = await update.update({
      track_state: 'cancelled',
      cancelled_at: current.cancelled_at || now,
      cancellation_reason: reason || current.cancellation_reason || null,
      track_token_expires_at: expiry,
      updated_at: now,
    });
    if (updated === 0) {
      const race = new Error('track cancellation lost a concurrent state transition');
      race.code = 'TRACK_CANCEL_RACE';
      throw race;
    }
  });
}

// Reconcile a racing canonical status/track writer once. A concurrent completion wins; a concurrent cancellation is
// idempotent; and a status writer that reached cancelled before its tracker sync can be safely finished from the freshly-read
// state. Returns { result } to answer the caller at once, or { svc } (the row to continue from). Anything else rethrows.
async function reconcileTrackCancelRace(err, serviceId, persist) {
  const fresh = await loadService(serviceId);
  if (fresh?.track_state === 'complete' || fresh?.status === 'completed') {
    return { result: { ok: true, state: 'complete', completedAt: fresh.completed_at || null } };
  }
  if (fresh?.status === 'skipped') {
    return { result: { ok: true, state: fresh.track_state || 'scheduled', status: 'skipped' } };
  }
  if (fresh?.track_state !== 'cancelled' && fresh?.status === 'cancelled') {
    await persist(fresh);
    return { svc: fresh };
  }
  if (fresh?.track_state === 'cancelled' && fresh?.status === 'cancelled') return { svc: fresh };
  throw err;
}

// What follows a cancelled tracker: the follow-up cascade, the fence re-check, then the customer refresh. With `cleanTech` the
// technician's current-job state is cleared first (under the fence when there is one); a refused cleanup stops everything.
async function finishTrackCancellation(svc, { serviceId, actorId, approval, cancelFence, cleanTech, emitAt }) {
  if (cleanTech && !(await clearTechStateOnCancel(svc, cancelFence))) return { ok: false, reason: 'cancel_fence' };
  await cascadeCallFollowUpCancel(serviceId, actorId, approval, cancelFence);
  if (!(await approvedCancelStillStands(cancelFence))) return { ok: false, reason: 'cancel_fence' };
  emitCustomerTrackRefresh(svc, 'cancelled', emitAt);
  return null;
}

// cancelFence (the Intelligence Bar cancel recovery sweep only, services/cancel-generation-fence.js): this function
// would cancel a LIVE visit, so with a fence it only ever finishes the cancellation the card approved. A visit
// restored since is left alone ({ ok: false, reason: 'cancel_fence' }), re-proved inside the cancelling transaction.
async function cancel(serviceId, { reason, actorId, linkedChildren = null, linkedChildReport = null, cancelFence = null } = {}) {
  const approval = Array.isArray(linkedChildren) ? { linkedChildren, linkedChildReport } : null;
  let svc = await loadService(serviceId);
  if (!svc) return { ok: false, reason: 'not_found' };
  if (!(await approvedCancelStillStands(cancelFence))) return { ok: false, reason: 'cancel_fence' };
  const refusal = cancelRefusalFor(svc);
  if (refusal) return { ok: false, reason: refusal };
  const finishCtx = { serviceId, actorId, approval, cancelFence };
  if (svc.track_state === 'cancelled' && svc.status === 'cancelled') {
    // Already cancelled: a retry still owes the fenced technician cleanup, the cascade and the re-check.
    const refused = await finishTrackCancellation(svc, { ...finishCtx, cleanTech: !!cancelFence, emitAt: svc.cancelled_at || new Date() });
    return refused || { ok: true, state: 'cancelled', cancelledAt: svc.cancelled_at };
  }

  const now = new Date();
  const expiry = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const persist = (current) => persistTrackCancellation({ serviceId, current, now, expiry, reason, actorId, cancelFence });
  try {
    await persist(svc);
  } catch (err) {
    const reconciled = await reconcileTrackCancelRace(err, serviceId, persist);
    if (reconciled.result) return reconciled.result;
    svc = reconciled.svc;
  }

  if (svc.track_state === 'cancelled') {
    // The tracker was already cancelled by the racing writer. Without a fence the technician cleanup is that writer's (unchanged
    // behavior). The recovery sweep cleans it under the fence like the direct already-cancelled retry: the writer may have
    // died after its tracker commit and before clearing tech_status.
    const refused = await finishTrackCancellation(svc, { ...finishCtx, cleanTech: !!cancelFence, emitAt: svc.cancelled_at || new Date() });
    return refused || { ok: true, state: 'cancelled', cancelledAt: svc.cancelled_at };
  }
  const refused = await finishTrackCancellation(svc, { ...finishCtx, cleanTech: true, emitAt: now });
  if (refused) return refused;
  return {
    ok: true,
    state: 'cancelled',
    cancelledAt: now,
    expiresAt: expiry,
    actor: actorId ? { type: 'admin', id: actorId } : null,
  };
}

module.exports = {
  enRouteNotificationKey,
  markEnRoute,
  markOnProperty,
  markComplete,
  cancel,
  portalOrigin,
  isFutureScheduledDate,
  isStaleLiveAttempt,
  customerTrackState,
  // Exported for real use (Codex round-4 P2, PR #5334): context-aggregator's
  // upcomingServices[].trackState normalizes customerTrackState's raw
  // track_state value ('on_property', ...) to buildFactsBlock's
  // operational-style labels ('on_site', ...) with this SAME function — not
  // a second copy of the mapping.
  operationalStatusForTrackState,
  _test: {
    operationalStatusForTrackState,
    classifyArrivalSend,
    resolveEnRouteEtaMinutes,
  },
};
