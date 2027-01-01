/**
 * Tech-portal tracking routes. Mounted at /api/tech/services.
 *
 * POST /:id/en-route — tech taps "En Route" in the field. Flips
 * BOTH state machines for the service:
 *
 *   1. scheduled_services.status → 'en_route' via transitionJobStatus
 *      (the canonical sole-writer; PRs #328 / #329 / #330 migrated
 *      every other status-write call site to it). This is the
 *      admin-side state — what the dispatch board shows. Brings
 *      atomic guard, job_status_history audit, overdue-alert
 *      auto-resolve, and customer:job_update + dispatch:job_update
 *      broadcasts.
 *
 *   2. scheduled_services.track_state → 'en_route' via
 *      trackTransitions.markEnRoute. This is the customer-facing
 *      state — what /track/:token renders. Also fires the
 *      track-link SMS to the customer (idempotent on track_sms_sent_at).
 *
 * Pre-migration this route only flipped track_state, leaving the
 * admin-side status stuck at 'pending' / 'confirmed' until an admin
 * also touched the dispatch board. After this migration the two
 * state machines stay in sync regardless of which surface the
 * actor uses.
 *
 * Race + atomicity:
 *   transitionJobStatus runs inside a trx with a WHERE status =
 *   fromStatus guard. A concurrent admin transition between our
 *   SELECT and our UPDATE rejects with 409 + a refresh-and-retry
 *   message. markEnRoute is internally idempotent so a retry from
 *   any path is safe.
 */
const express = require('express');
const router = express.Router();
const multer = require('multer');
const { S3Client, GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const db = require('../models/db');
const { techMoveRefusal, moveRefusalBody } = require('../services/scheduling/tech-move-permission');
const config = require('../config');
const logger = require('../services/logger');
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');
const trackTransitions = require('../services/track-transitions');
const { technicianVisitRowInScope, isTechnicianRequest } = require('../services/technician-visit-scope');

// The status-flip / rain-out legs below are the technician's own field taps:
// they never admitted an admin who is not the row's assigned technician
// ("admins go through admin-dispatch; don't bypass here"). A technician must
// hold the CURRENT assignment (canonical predicate: own row, not a dead
// status, inside the access window); an admin keeps the historical
// assigned-technician match, unchanged.
function ownsTrackedVisit(req, row) {
  if (req.techRole === 'admin') return String(row.technician_id || '') === String(req.technicianId || '');
  // Judged as a technician for every other role, so a future staff role is
  // never waved through by the admin-unscoped predicate.
  return technicianVisitRowInScope({ techRole: 'technician', technicianId: req.technicianId }, row);
}
const { transitionJobStatus } = require('../services/job-status');
const { isPendingOutboundReviewBooking } = require('../services/call-booking-source-actions');
const { runOutboundReviewConfirmHook } = require('../services/outbound-review-confirm');
const { isStreetLevelHoldVisit } = require('../services/street-level-hold');

// ── Dispatch-implies-confirm phases (owner decision 2026-08-11) ──
//
// A pending outbound-callback booking used to 409 the tech's En Route /
// On Site taps ("pending office review"). With one owner-operator running
// both portals, the assigned tech's field tap IS the review, so these taps
// auto-confirm first. Three phases, shared by both routes:
//
//   1. confirm  — row-locked trx: recheck ownership + review state, stamp
//                 customer_confirmed, pending → confirmed.
//   2. hook     — the SAME post-commit best-effort side effects the admin
//                 confirm paths run (arm deferred reminders, convert the
//                 originating call lead, resolve the outbound_booking_review
//                 card, inspection-credit evidence, card-on-file request).
//                 MUST run while status is still 'confirmed': the card
//                 funnel rejects visits past confirmed, and the previsit
//                 sweep has the same status list. Day-of reminder arming
//                 sends nothing (72h leg fires only >24.25h out; 24h leg
//                 only for tomorrow-ET visits).
//   3. advance  — row-locked trx: recheck ownership + future-date, then the
//                 status CAS to en_route / on_site.
//
// The card-on-file leg is SKIPPED on this path (owner decision 2026-08-11,
// Codex rounds 1/3/4 on PR #3356): the funnel's pending/confirmed
// eligibility window can't survive a confirm that immediately advances, and
// the tech is driving to meet the customer anyway — card collected in
// person. Office-confirmed bookings keep the full funnel. The remaining
// hook legs (reminders, lead, triage, inspection credit) are status-
// insensitive and idempotent, so no cross-request fence is needed.

// Phases 1 + 2. Throws TECH_OWNERSHIP_LOST / FUTURE_SCHEDULED_DATE /
// REVIEW_STATE_CHANGED (the routes translate to 403 / 409).
async function autoConfirmOutboundReviewBooking(req, svc) {
  await db.transaction(async (trx) => {
    // Recheck INSIDE the trx, row-locked: the pre-trx ownership check alone
    // leaves a window where dispatch reassigns the visit (same race admin-
    // schedule's status route locks against), and the office can resolve
    // the review concurrently.
    const fresh = await trx('scheduled_services')
      .where({ id: svc.id })
      .forUpdate()
      .first('technician_id', 'status', 'customer_confirmed', 'source_action', 'scheduled_date');
    if (!fresh || !ownsTrackedVisit(req, fresh)) {
      const e = new Error('Not assigned to this service');
      e.code = 'TECH_OWNERSHIP_LOST';
      throw e;
    }
    // Re-run the stale-tap date guard under the row lock (Codex P1 round 4):
    // the route-entry check used the pre-lock snapshot, and a visit moved to
    // a future day must not be APPROVED by a stale tap — phase 3 rejecting
    // the advance later doesn't help once the confirmation is permanent.
    if (trackTransitions.isFutureScheduledDate(fresh.scheduled_date)) {
      const e = new Error('Rescheduled to a future date');
      e.code = 'FUTURE_SCHEDULED_DATE';
      throw e;
    }
    if (!isPendingOutboundReviewBooking(fresh)) {
      const e = new Error('Review state changed');
      e.code = 'REVIEW_STATE_CHANGED';
      throw e;
    }
    // A street-level address hold is NOT confirmable by a field tap: Google matched only the
    // street, so the office must confirm the address with the customer first. Refused (not
    // allowed-without-confirming): nothing is confirmed, no review card is resolved, and no
    // tracking text goes to an unverified address. Fails closed on a lookup error.
    if (await isStreetLevelHoldVisit(svc.id, trx)) {
      const e = new Error('Street-level address hold');
      e.code = 'STREET_LEVEL_HOLD';
      throw e;
    }
    // ⭐ NO STAMP IN HERE. `customer_confirmed` is the completion RECEIPT for
    // the activation legs, not merely a lifecycle flag: the legacy activation
    // helper skips a stamped row and the hourly sweep selects on unstamped
    // ones. Stamping in this transaction and then running a best-effort hook
    // meant a failed leg left the field-confirmed booking half-armed with NO
    // retry rail — the same hole the two admin confirm routes had, and voice
    // rows reach this path too now that the office-review set includes them.
    // The stamp moved to the hook's success, below.
    // ⭐ THE FIELD-CONFIRM MODE IS PERSISTED, NOT JUST PASSED. skipCardRequest
    // used to live only in this route's call — a failed core leg then left the
    // row for the hourly sweep, whose retry ran WITHOUT it and pushed the
    // field-confirmed booking through the card funnel the owner rule says to
    // skip. Stamped in the same transaction as the confirmation; every
    // activation rail reads it.
    await trx('scheduled_services')
      .where({ id: svc.id })
      .whereNull('field_confirmed_at')
      .update({ field_confirmed_at: new Date() });
    await transitionJobStatus({
      jobId: svc.id,
      fromStatus: 'pending',
      toStatus: 'confirmed',
      transitionedBy: req.technicianId,
      // This route owns the activation (field semantics: the card funnel is
      // skipped because the tech collects in person), so the shared writer
      // must not fire its lazy one too.
      legacyOutboundActivation: 'caller',
      trx,
    });
  });

  // Re-read AFTER the confirm commit so the hook arms reminders with the
  // CURRENT schedule (Codex P1 round 3): a reschedule landing between
  // phase 1 and the hook would otherwise leave the moved visit carrying a
  // reminder clock built from the stale snapshot — registerAppointment
  // persists the supplied time and returns existing rows unchanged.
  const hookRow = await db('scheduled_services')
    .where({ id: svc.id })
    .first(
      'id', 'customer_id', 'scheduled_date', 'window_start', 'service_type',
      'source_call_log_id', 'is_callback', 'estimated_price',
    );

  // Hook FIRST, stamp on success — the stamp deferred out of the transaction
  // above lands inside this helper, and only when the core legs ran. A failure
  // leaves the row confirmed-but-unstamped, which is exactly what the hourly
  // legacy-activation sweep exists to drain. skipCardRequest — see the header
  // comment above (a field confirm collects the card in person).
  const { runOfficeConfirmActivation } = require('../services/outbound-review-confirm');
  await runOfficeConfirmActivation(db, hookRow || svc, 'tech-track', { skipCardRequest: true });

  // Post-hook reminder repair (Codex P1 rounds 4–5): an office action can
  // commit between the hookRow snapshot and registerAppointment's insert —
  // that writer saw no reminder row to move/close, so the just-armed row
  // needs reconciling against the CURRENT visit. One re-read, three cases:
  //
  //   • Cancelled during the hook → close the reminder row (the cancel path
  //     found nothing to close). handleCancellation is internally guarded —
  //     it no-ops unless the visit is still 'cancelled' at write time — and
  //     sendNotification:false sends nothing (the cancel route owns any
  //     customer notice; one skipped for lack of a row can't be conjured
  //     retroactively — the owner sends comms, never this route).
  //   • Moved to a slot WITH a real window → silently sync the reminder
  //     clock (sendNotification:false — the reschedule path owns any
  //     notice; expectSchedule makes the sync atomically miss if yet
  //     another move lands, since that newer move now finds the row and
  //     syncs it itself).
  //   • Window CLEARED (null) → deliberately do nothing. The armed row
  //     keeps its now-past appointment_time and can never fire (both cron
  //     legs require the time to still be ahead), which is exactly the
  //     windowless placeholder's never-send semantics — fabricating a
  //     fallback time here would promise the customer a slot nobody
  //     selected. A later edit that sets a real window finds the row and
  //     re-arms it through the normal reschedule path.
  try {
    const post = await db('scheduled_services')
      .where({ id: svc.id })
      .first('status', 'scheduled_date', 'window_start');
    const dateOnly = (v) => (v instanceof Date ? v.toISOString().split('T')[0] : String(v || '').split('T')[0]);
    const AppointmentReminders = require('../services/appointment-reminders');
    if (post && String(post.status) === 'cancelled') {
      await AppointmentReminders.handleCancellation(svc.id, { sendNotification: false });
      logger.info(`[tech-track] Closed reminder for ${svc.id} — visit cancelled during confirm hook`);
    } else if (post && hookRow && post.window_start
      && (dateOnly(post.scheduled_date) !== dateOnly(hookRow.scheduled_date)
        || String(post.window_start) !== String(hookRow.window_start || ''))) {
      await AppointmentReminders.handleReschedule(
        svc.id,
        `${dateOnly(post.scheduled_date)}T${post.window_start}`,
        {
          sendNotification: false,
          expectSchedule: { date: dateOnly(post.scheduled_date), windowStart: post.window_start },
        },
      );
      logger.info(`[tech-track] Synced reminder clock for ${svc.id} — schedule moved during confirm hook`);
    }
  } catch (e) {
    logger.error(`[tech-track] post-hook reminder repair failed for ${svc.id}: ${e.message}`);
  }
}

// Phase-3 entry guard. The status CAS alone is NOT enough (Codex P1
// round 2): the phase-2 window admits a reassignment (technician_id only —
// status stays 'confirmed') or a future-date reschedule (date/window only),
// and either stale advance would text the customer a tracking notice.
// Throws TECH_OWNERSHIP_LOST / FUTURE_SCHEDULED_DATE.
async function guardAdvance(trx, req, svc) {
  const fresh = await trx('scheduled_services')
    .where({ id: svc.id })
    .forUpdate()
    .first('technician_id', 'status', 'scheduled_date', 'source_action', 'customer_confirmed');
  if (!fresh || !ownsTrackedVisit(req, fresh)) {
    const e = new Error('Not assigned to this service');
    e.code = 'TECH_OWNERSHIP_LOST';
    throw e;
  }
  if (trackTransitions.isFutureScheduledDate(fresh.scheduled_date)) {
    const e = new Error('Rescheduled to a future date');
    e.code = 'FUTURE_SCHEDULED_DATE';
    throw e;
  }
  // A street-level address hold never advances on a field tap, whatever its status: a move
  // (SmartRebooker) leaves it 'confirmed' but still unconfirmed, and the office has not yet
  // confirmed the address. Only an unconfirmed voice_agent row can be one, so nothing else
  // pays for the lookup. Fails closed.
  if (fresh.source_action === 'voice_agent' && fresh.customer_confirmed !== true
    && await isStreetLevelHoldVisit(svc.id, trx)) {
    const e = new Error('Street-level address hold');
    e.code = 'STREET_LEVEL_HOLD';
    throw e;
  }
  // GATE_TECH_STAFF_GUARDS: under the lock, a technician still never advances a booking the office has
  // not reviewed (it may have become one since the request's first read). Same 409 as the tap refusal.
  if (require('../config/feature-gates').techStaffGuardsLive() && req.techRole !== 'admin'
    && require('../services/tech-unreviewed-booking-alert').awaitingOfficeReview(fresh)) {
    const e = new Error('The office has not reviewed this booking yet');
    e.code = 'OUTBOUND_REVIEW_UNCONFIRMED';
    throw e;
  }
}

// GATE_TECH_STAFF_GUARDS (census M6): the dispatch-implies-confirm rule above assumed one
// owner-operator. With a second technician, his field tap must NOT approve a booking the office has
// not reviewed (price and service unreviewed, lead converted, card-on-file skipped). Only an admin
// login still confirms by tapping. For a technician the tap is refused with the 409 the shared
// writer's OUTBOUND_REVIEW_UNCONFIRMED branch below also uses, and the office gets ONE notice per
// visit. Returns true when the response was sent. Gate off, or an admin: false (today's behavior).
async function refuseUnreviewedBookingForTech(req, res, svc, tap) {
  if (!require('../config/feature-gates').techStaffGuardsLive() || req.techRole === 'admin') return false;
  await require('../services/tech-unreviewed-booking-alert').raiseForVisit(svc, tap);
  res.status(409).json({
    error: 'The office has not reviewed this booking yet. Ask the office to confirm it, then tap again.',
    code: 'outbound_review_unconfirmed',
  });
  return true;
}

// Shared 403/409 translations for the phase errors above plus the shared
// writer's typed conflicts. Returns true if the response was sent.
function respondToTransitionConflict(res, err, fromStatus) {
  if (err && err.code === 'TECH_OWNERSHIP_LOST') {
    // Same contract as the routes' pre-trx ownership check.
    res.status(403).json({ error: 'Not assigned to this service' });
    return true;
  }
  if (err && err.code === 'FUTURE_SCHEDULED_DATE') {
    // Same contract as the pre-trx stale-tap guard.
    res.status(409).json({
      error: 'This job has been rescheduled to a future date. Refresh your route.',
      code: 'future_scheduled_date',
    });
    return true;
  }
  if (err && err.code === 'STREET_LEVEL_HOLD') {
    res.status(409).json({
      error: 'Office must confirm the address first. This booking is waiting on an address check before it can be dispatched.',
      code: 'street_level_hold',
    });
    return true;
  }
  if (err && err.code === 'REVIEW_STATE_CHANGED') {
    res.status(409).json({
      error: 'This booking was just updated by the office. Refresh your route and try again.',
      code: 'review_state_changed',
    });
    return true;
  }
  // The shared writer's review-booking guard should no longer fire on these
  // routes (auto-confirm above) — kept as a safety net for a race with a
  // concurrent office reject.
  if (err && err.code === 'OUTBOUND_REVIEW_UNCONFIRMED') {
    res.status(409).json({
      error: 'This outbound-callback booking is pending office review — confirm it before dispatching.',
      code: 'outbound_review_unconfirmed',
    });
    return true;
  }
  if (err && err.message && err.message.includes('not in state')) {
    res.status(409).json({
      error: `Job is no longer in state ${fromStatus} (concurrent transition). Refresh and try again.`,
    });
    return true;
  }
  return false;
}
const {
  buildOnSiteLifecycleUpdates,
} = require('../utils/service-duration-capture');
const {
  promoteStagedPhotosForCompletedVisit,
  sanitizeCustomerFacingPhotoCaption,
  updateStagedServicePhotoCaption,
  deleteStagedServicePhoto,
  parseExpectedServicePhotoVisit,
  servicePhotoVisitSnapshot,
  VALID_PHOTO_TYPES,
} = require('../services/service-photos');
const { uploadVisitPhoto } = require('../services/lawn-front-photo');
const {
  photoMarksGateOn,
  markKindsForLane,
  defaultKindForLane,
  laneSupportsMarks,
  validateMarks,
  saveMarksForPhoto,
  loadMarksByS3Key,
  MAX_MARKS_PER_PHOTO,
} = require('../services/service-report/photo-marks');

router.use(adminAuthenticate, requireTechOrAdmin);

// Photo upload setup. Same shape as admin-projects.js so prod ops
// only has one S3 bucket + credentials path to manage.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });
const s3 = new S3Client({
  region: config.s3?.region,
  credentials: config.s3?.accessKeyId
    ? { accessKeyId: config.s3.accessKeyId, secretAccessKey: config.s3.secretAccessKey }
    : undefined,
});

const MAX_EN_ROUTE_PHONE_ACCURACY_M = 1000;

function finiteCoord(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parsePhoneCoords(raw) {
  const lat = finiteCoord(raw.lat);
  const lng = finiteCoord(raw.lng);
  const inRange = lat != null && lng != null && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
  return inRange && !(lat === 0 && lng === 0) ? { lat, lng } : null;
}

function parsePhoneAccuracy(value) {
  if (value === undefined || value === null || value === '') return { ok: true, accuracyMeters: null };
  const accuracyMeters = finiteCoord(value);
  const ok = accuracyMeters != null && accuracyMeters >= 0 && accuracyMeters <= MAX_EN_ROUTE_PHONE_ACCURACY_M;
  return { ok, accuracyMeters: ok ? accuracyMeters : null };
}

// Parse optional phone GPS sent by the technician's own device on /en-route
// as a read-only ETA fallback when Bouncie truck GPS is stale/offline.
// Accepts either the request body ({ phoneLocation }) or a raw phoneLocation
// object. Malformed or coarse values are silently ignored so the tap never fails.
function parseEnRoutePhoneLocation(input) {
  const raw = input && typeof input === 'object' && !Array.isArray(input) && 'phoneLocation' in input
    ? input.phoneLocation
    : input;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const coords = parsePhoneCoords(raw);
  if (!coords) return null;
  const { ok, accuracyMeters } = parsePhoneAccuracy(raw.accuracyMeters);
  if (!ok) return null;
  const capturedAt = typeof raw.capturedAt === 'string' && raw.capturedAt.trim()
    ? raw.capturedAt.trim()
    : null;
  return {
    ...coords,
    ...(accuracyMeters != null ? { accuracyMeters } : {}),
    ...(capturedAt ? { capturedAt } : {}),
  };
}

function sameDrivewayResponseField(result) {
  return result?.sameDrivewaySiblingsMoved > 0
    ? { sameDrivewaySiblingsMoved: result.sameDrivewaySiblingsMoved }
    : {};
}

// POST /api/tech/services/:id/en-route
router.post('/:id/en-route', async (req, res, next) => {
  try {
    const svc = await db('scheduled_services')
      .where({ id: req.params.id })
      .first(
        'id', 'technician_id', 'status', 'scheduled_date',
        // Visit-group identity — the fan-out below keys off it (§3).
        'visit_id',
        // Stale-attempt evidence for the on_site heal delegation below.
        'track_state', 'en_route_at', 'arrived_at', 'actual_start_time', 'check_in_time',
        // The trailing columns feed the outbound-review auto-confirm below
        // (detection + the confirm hook's reminder/lead/credit legs).
        'source_action', 'customer_confirmed', 'customer_id', 'window_start',
        'service_type', 'source_call_log_id', 'is_callback', 'estimated_price',
      );

    if (!svc) return res.status(404).json({ error: 'Service not found' });

    // Tech can only flip their own assigned services. Admins with
    // requireTechOrAdmin go through admin-dispatch; don't bypass here.
    if (!ownsTrackedVisit(req, svc)) {
      return res.status(403).json({ error: 'Not assigned to this service' });
    }

    // Stale-tap guard: a live job force-rescheduled to a future day
    // (rebooker allowLive) looks confirmed again — a tap from a tech
    // page opened before the reschedule must not advance the future
    // visit. See track-transitions.isFutureScheduledDate.
    if (trackTransitions.isFutureScheduledDate(svc.scheduled_date)) {
      return res.status(409).json({
        error: 'This job has been rescheduled to a future date. Refresh your route.',
        code: 'future_scheduled_date',
      });
    }

    // Source-status gate: transitionJobStatus is permissive (it
    // accepts any from→to pair as long as the atomic guard matches),
    // so without a route-level check a tech could hit /en-route on a
    // completed/cancelled/skipped job and regress status backwards.
    // Codex P1 on PR #335.
    //
    // Allowed sources for going en_route:
    //   - pending / confirmed / rescheduled : a real forward flip
    //   - en_route                          : idempotent re-tap; we
    //                                         skip the trx entirely
    //                                         and let markEnRoute's
    //                                         own idempotency handle
    //                                         it (avoids a noisy
    //                                         same-status row in
    //                                         job_status_history)
    // Not allowed: on_site, completed, cancelled, skipped — all 409,
    // with ONE exception: a STALE 'on_site' left behind by a legacy date
    // move (lifecycle evidence predates the row's own scheduled day) is
    // not today's real on-site — it is exactly the shape markEnRoute's
    // self-heal rewinds, and rejecting it here would leave the visit
    // permanently unable to go en route. Delegate it: skip this route's
    // own status flip (the heal rewinds on_site→confirmed with its
    // history row inside its own trx) and let markEnRoute run the fresh
    // flip with the operational sync.
    const fromStatus = svc.status;
    const PRE_EN_ROUTE = new Set(['pending', 'confirmed', 'rescheduled']);
    const staleOnSiteHeal = fromStatus === 'on_site' && trackTransitions.isStaleLiveAttempt(svc);
    if (!PRE_EN_ROUTE.has(fromStatus) && fromStatus !== 'en_route' && !staleOnSiteHeal) {
      return res.status(409).json({
        error: `Cannot mark en-route from status '${fromStatus}'`,
      });
    }

    // Dispatch-implies-confirm — see the phase helpers at the top of this
    // file. The shared-writer guard still blocks every other caller; the
    // admin surfaces keep their explicit review flow.
    const autoConfirmReview = isPendingOutboundReviewBooking(svc);
    // A technician's refusal also covers a moved booking the office never reviewed (status confirmed,
    // customer_confirmed false), not only a pending one.
    if (require('../services/tech-unreviewed-booking-alert').awaitingOfficeReview(svc)
      && await refuseUnreviewedBookingForTech(req, res, svc, 'En Route')) return undefined;

    // 1. Admin-side status flip via transitionJobStatus. Same
    // migration pattern as PRs #328 / #329 / #330. The trx + atomic
    // guard rejects on a concurrent transition; we surface as 409.
    // Skipped on the en_route → en_route idempotent path so we don't
    // write a same-status job_status_history row + re-fire broadcasts
    // for a no-op tap.
    if (fromStatus !== 'en_route' && !staleOnSiteHeal) {
      try {
        if (autoConfirmReview) {
          await autoConfirmOutboundReviewBooking(req, svc);
        }
        await db.transaction(async (trx) => {
          await guardAdvance(trx, req, svc);
          await transitionJobStatus({
            jobId: svc.id,
            fromStatus: autoConfirmReview ? 'confirmed' : fromStatus,
            toStatus: 'en_route',
            transitionedBy: req.technicianId,
            trx,
          });
        });
      } catch (err) {
        if (respondToTransitionConflict(res, err, fromStatus)) return undefined;
        throw err;
      }
    }

    // 2. Customer-facing track_state flip + SMS. Post-trx,
    // idempotent — markEnRoute checks track_state and returns
    // alreadyEnRoute=true (no SMS re-fire) if already advanced.
    // We don't roll back the admin-side status flip if this fails;
    // the dispatch board reflecting reality is more important than
    // the customer SMS firing.
    const result = await trackTransitions.markEnRoute(svc.id, {
      actorType: 'tech',
      actorId: req.technicianId,
      fallbackPosition: parseEnRoutePhoneLocation(req.body),
      syncSameDriveway: true,
      // Stale-heal delegation: this route skipped its own status flip, so
      // the healed re-entry syncs the operational side (confirmed →
      // en_route, with history) itself.
      ...(staleOnSiteHeal ? { syncOperationalStatus: true } : {}),
    });

    if (!result.ok) {
      if (result.reason === 'visit_fanout_incomplete') {
        // The primary moved; its linked services did not fully sync (codex
        // #3603 r2/r5). Honest, retryable: the re-tap / Sync Stop runs the
        // tracker writer again, whose fan-out is idempotent.
        return res.status(409).json({
          error: 'Your stop moved, but its linked services did not sync — tap again.',
          code: 'visit_fanout_incomplete',
          visitId: result.visitFanOut && result.visitFanOut.visitId,
        });
      }
      const status = result.reason === 'not_found' ? 404 : 409;
      return res.status(status).json({ error: result.reason });
    }

    // Delegated stale heal: markEnRoute's operational sync is best-effort
    // (it logs and continues), so verify the status actually landed before
    // reporting success — a sync failure would leave status='confirmed'
    // beside track_state='en_route'. A re-tap converges: confirmed is a
    // valid en-route source, and the tracker side is idempotent.
    if (staleOnSiteHeal) {
      const after = await db('scheduled_services').where({ id: svc.id }).first('status');
      if (after?.status !== 'en_route') {
        return res.status(409).json({
          error: 'The stale visit was reset but the status update did not complete — tap En Route again.',
          code: 'stale_heal_status_sync_incomplete',
        });
      }
    }

    logger.info(
      `[tech-track] en-route service=${svc.id} tech=${req.technicianId} ` +
      `fromStatus=${fromStatus} smsSent=${result.smsSent} alreadyEnRoute=${!!result.alreadyEnRoute} ` +
      `outboundReviewAutoConfirmed=${autoConfirmReview}`
    );

    res.json({
      state: result.state,
      enRouteAt: result.enRouteAt,
      smsSent: result.smsSent,
      alreadyEnRoute: !!result.alreadyEnRoute,
      ...(result.visitFanOut && result.visitFanOut.ok
        ? { visitId: result.visitFanOut.visitId, visitSiblingsMoved: result.visitFanOut.siblingIds.length }
        : {}),
      ...sameDrivewayResponseField(result),
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/tech/services/:id/on-site
//
// Manual companion to geofence arrival. Tech Home needs a reliable way
// to stamp the customer-facing "Arrived on site" report event when the
// geofence prompt does not appear or the tech is working without a
// precise location signal.
router.post('/:id/on-site', async (req, res, next) => {
  try {
    const svc = await db('scheduled_services')
      .where({ id: req.params.id })
      .first();

    if (!svc) return res.status(404).json({ error: 'Service not found' });

    if (!ownsTrackedVisit(req, svc)) {
      return res.status(403).json({ error: 'Not assigned to this service' });
    }

    // Stale-tap guard — same as /en-route above.
    if (trackTransitions.isFutureScheduledDate(svc.scheduled_date)) {
      return res.status(409).json({
        error: 'This job has been rescheduled to a future date. Refresh your route.',
        code: 'future_scheduled_date',
      });
    }

    const fromStatus = svc.status;
    const PRE_ON_SITE = new Set(['pending', 'confirmed', 'rescheduled', 'en_route']);
    if (!PRE_ON_SITE.has(fromStatus) && fromStatus !== 'on_site') {
      return res.status(409).json({
        error: `Cannot mark on-site from status '${fromStatus}'`,
      });
    }

    // Dispatch-implies-confirm — same phase helpers as the en-route leg.
    // Arrival without a prior En Route tap (geofence or manual) must not
    // dead-end on the review popup either.
    const autoConfirmReview = isPendingOutboundReviewBooking(svc);
    // A technician's refusal also covers a moved booking the office never reviewed (status confirmed,
    // customer_confirmed false), not only a pending one.
    if (require('../services/tech-unreviewed-booking-alert').awaitingOfficeReview(svc)
      && await refuseUnreviewedBookingForTech(req, res, svc, 'On Site')) return undefined;

    if (fromStatus !== 'on_site') {
      const arrivedAt = new Date();
      try {
        if (autoConfirmReview) {
          await autoConfirmOutboundReviewBooking(req, svc);
        }
        await db.transaction(async (trx) => {
          await guardAdvance(trx, req, svc);
          const lifecycleUpdates = buildOnSiteLifecycleUpdates(svc, arrivedAt);
          if (Object.keys(lifecycleUpdates).length > 0) {
            await trx('scheduled_services').where({ id: svc.id }).update(lifecycleUpdates);
          }
          await transitionJobStatus({
            jobId: svc.id,
            fromStatus: autoConfirmReview ? 'confirmed' : fromStatus,
            toStatus: 'on_site',
            transitionedBy: req.technicianId,
            trx,
          });
        });
      } catch (err) {
        if (respondToTransitionConflict(res, err, fromStatus)) return undefined;
        throw err;
      }
    }

    const result = await trackTransitions.markOnProperty(svc.id, { actingTechId: req.technicianId, syncSameDriveway: true });
    if (!result.ok) {
      if (result.reason === 'visit_fanout_incomplete') {
        // The primary moved; its linked services did not fully sync (codex
        // #3603 r2/r5). Honest, retryable: the re-tap / Sync Stop runs the
        // tracker writer again, whose fan-out is idempotent.
        return res.status(409).json({
          error: 'Your stop moved, but its linked services did not sync — tap again.',
          code: 'visit_fanout_incomplete',
          visitId: result.visitFanOut && result.visitFanOut.visitId,
        });
      }
      const status = result.reason === 'not_found' ? 404 : 409;
      return res.status(status).json({ error: result.reason });
    }

    logger.info(
      `[tech-track] on-site service=${svc.id} tech=${req.technicianId} ` +
      `fromStatus=${fromStatus} arrivedAt=${result.arrivedAt || 'n/a'}`
    );

    return res.json({
      state: result.state,
      arrivedAt: result.arrivedAt,
      alreadyOnSite: fromStatus === 'on_site',
      ...sameDrivewayResponseField(result),
    });
  } catch (err) {
    next(err);
  }
});

// ── Rain-out: weather hits mid-route, the tech moves the visit (or the
// rest of today's route) and the customer gets a "we moved you" text
// they can adjust by replying 1/2 (existing reschedule-sms webhook).
// All heavy lifting in services/rain-out.js.

// GET /api/tech/services/:id/rain-out-options
router.get('/:id/rain-out-options', async (req, res, next) => {
  try {
    const svc = await db('scheduled_services')
      .where({ id: req.params.id })
      .first('id', 'technician_id', 'status', 'scheduled_date');
    if (!svc) return res.status(404).json({ error: 'Service not found' });
    if (!ownsTrackedVisit(req, svc)) {
      return res.status(403).json({ error: 'Not assigned to this service' });
    }
    // A technician whose Team tab switch is off sees
    // why, not move choices the commit would refuse (plus the customer-pick
    // offer).
    {
      const refusal = await techMoveRefusal(req);
      if (refusal) return res.status(refusal.status).json(await moveRefusalBody(refusal, req.params.id));
    }

    // Stale-tap guard — same as /en-route and /on-site: a job dispatch
    // already moved to a future day must not be rain-out'd back to
    // today from a stale Tech Home tab.
    if (trackTransitions.isFutureScheduledDate(svc.scheduled_date)) {
      return res.status(409).json({
        error: 'This job has been rescheduled to a future date. Refresh your route.',
        code: 'future_scheduled_date',
      });
    }

    const RainOut = require('../services/rain-out');
    // Assignment already enforced above, so this tech gets names for their
    // own stops; every other technician's row comes back window-only.
    const options = await RainOut.getOptions(req.params.id, {
      caller: { isAdmin: false, technicianId: req.technicianId },
      reasonCode: typeof req.query.reasonCode === 'string' ? req.query.reasonCode : null,
    });
    if (!options.ok) {
      return res.status(options.reason === 'not_found' ? 404 : 409).json({ error: options.reason });
    }
    return res.json(options);
  } catch (err) {
    next(err);
  }
});

// POST /api/tech/services/:id/rain-out
// body: { reasonCode, scope: 'job'|'route', target: { date, window?, deltaMinutes? },
//         notifyCustomer? }
router.post('/:id/rain-out', async (req, res, next) => {
  try {
    const svc = await db('scheduled_services')
      .where({ id: req.params.id })
      .first('id', 'technician_id', 'status', 'scheduled_date');
    if (!svc) return res.status(404).json({ error: 'Service not found' });
    if (!ownsTrackedVisit(req, svc)) {
      return res.status(403).json({ error: 'Not assigned to this service' });
    }
    // The commit is the enforcer.
    {
      const refusal = await techMoveRefusal(req);
      if (refusal) return res.status(refusal.status).json(refusal.payload);
    }

    // Stale-tap guard — same as /en-route and /on-site. The guard is on
    // the job's CURRENT date (acting on a job that's no longer today's),
    // not on the rain-out target, which may legitimately be future.
    if (trackTransitions.isFutureScheduledDate(svc.scheduled_date)) {
      return res.status(409).json({
        error: 'This job has been rescheduled to a future date. Refresh your route.',
        code: 'future_scheduled_date',
      });
    }

    const { reasonCode, scope, target, notifyCustomer } = req.body || {};
    if (target?.date && !/^\d{4}-\d{2}-\d{2}$/.test(String(target.date))) {
      return res.status(400).json({ error: 'target.date must be YYYY-MM-DD' });
    }

    const RainOut = require('../services/rain-out');
    const result = await RainOut.commit({
      serviceId: req.params.id,
      technicianId: req.technicianId,
      reasonCode,
      scope: scope === 'route' ? 'route' : 'job',
      target,
      notifyCustomer: notifyCustomer !== false,
      // The acting technician, as the admin-dispatch twin passes it. Without
      // it the rebooker records the actor as 'tech', the tech-visit
      // notification self-skip compares 'tech' with this technician's id and
      // misses, and the technician gets a "Visit moved … Moved by the office"
      // card for their own move. It also stamps sms_log.admin_user_id on the
      // moved text (the rain-out keys are NON_HUMAN_REPLY_MESSAGE_TYPES).
      actorUserId: req.technicianId,
      // Fences the WRITE itself, not just the ownsTrackedVisit pre-read above:
      // commit() merges this into the rebooker's options.expect (technician_id
      // is part of the atomic UPDATE predicate), so a dispatch reassignment
      // landing between that read and the write makes the write miss and 409
      // with nothing sent. A recurring date move still shifts its series
      // (GATE_COLLECTIVE_SERIES_ANCHOR, owner ruling 2026-10-28); that series
      // write is fenced to the same technician through expectAnchor, so the
      // reassignment race is closed on both paths.
      requireAssignedTechnicianId: req.technicianId,
      allowSeriesForAssignedTechnician: true,
      // Authenticated tech quick-move tap — the moved SMS is exempt from
      // the 8AM-8PM send window (operator-initiated, not machine-initiated).
      operatorInitiated: true,
    });
    // commit() collects every moved row's route-quality dates for its caller
    // to flush once (codex #4295 r4 P2) — without this a Quick Move from the
    // tech portal refreshed nothing. Best-effort, after the move committed.
    // The board broadcasts below add their dates to the SAME Set, so the
    // route quality refresh stays ONE flush.
    if (result.ok) {
      const dispatchAssignment = require('../services/dispatch-assignment');
      const qualityDates = new Set(Array.isArray(result.qualityDates) ? result.qualityDates : []);
      // Re-render any other operator's open Dispatch Board: one job update per
      // successfully moved stop, covered grouped members included (same as the
      // admin-dispatch rain-out twin). A stop whose series effects pass
      // already broadcast it (boardBroadcastBySeriesEffects) is skipped.
      for (const moved of result.results || []) {
        if (!moved.ok || moved.boardBroadcastBySeriesEffects) continue;
        try {
          await dispatchAssignment.emitDispatchJobUpdate({ jobId: moved.id, actorId: req.technicianId, qualityDates });
        } catch (err) {
          logger.error(`[tech-track] quick move board broadcast failed for ${moved.id}: ${err.message}`);
        }
      }
      try {
        await dispatchAssignment.flushDispatchQualityDates(qualityDates);
      } catch (err) {
        logger.error(`[tech-track] quick move route quality refresh failed: ${err.message}`);
      }
    }

    if (!result.ok) {
      const code = result.reason === 'not_found' ? 404
        : ['bad_reason', 'bad_target', 'noshow_route_scope', 'target_not_later',
          'custom_route_scope', 'custom_requires_note', 'note_too_many_segments'].includes(result.reason) ? 400
          : 409;
      return res.status(code).json({ error: result.reason, results: result.results || [] });
    }

    // Re-arm each moved stop's appointment reminder onto the new slot —
    // mirrors the admin-dispatch rain-out route. Without this, a tech
    // moving a stop to a future day left appointment_reminders on the old
    // slot, so the 24h/72h reminders fired for a time nobody was coming.
    // The rain-out sends its own "we moved you" SMS inside commit(), so
    // sendNotification is always false; coverDueWindows + notice-sent only
    // when that SMS actually went out (otherwise leave the reminder
    // pending so the cron still reminds the customer on the new slot).
    const AppointmentReminders = require('../services/appointment-reminders');
    for (const moved of result.results || []) {
      if (!moved.ok) continue;
      try {
        const startHHMM = (moved.newWindow && moved.newWindow.start) || '08:00';
        await AppointmentReminders.handleReschedule(
          moved.id,
          `${String(moved.newDate).split('T')[0]}T${startHHMM}`,
          { sendNotification: false, coverDueWindows: moved.smsSent === true },
        );
        if (moved.smsSent === true) {
          await AppointmentReminders.markRescheduleNoticeSent(moved.id);
        }
      } catch (err) {
        logger.warn(`[tech-track] rain-out committed for ${moved.id}, but reminder sync failed: ${err.message}`);
      }
    }

    logger.info(
      `[tech-track] rain-out service=${req.params.id} tech=${req.technicianId} ` +
      `scope=${scope === 'route' ? 'route' : 'job'} moved=${result.movedCount} failed=${result.failedCount}`
    );
    return res.json(result);
  } catch (err) {
    next(err);
  }
});

// POST /api/tech/services/:id/customer-pick
// body: { reasonCode }
// Quick Move "let the customer pick a day" (owner
// 2026-11-01): the visit leaves today's route and the customer gets one text
// with their reschedule link (services/rain-out.js handOffToCustomer). Same
// ownership and stale-tap checks as POST /:id/rain-out; a technician whose
// "Can move visits" switch is off may use this option only.
router.post('/:id/customer-pick', async (req, res, next) => {
  try {
    const svc = await db('scheduled_services')
      .where({ id: req.params.id })
      .first('id', 'technician_id', 'status', 'scheduled_date');
    if (!svc) return res.status(404).json({ error: 'Service not found' });
    if (!ownsTrackedVisit(req, svc)) {
      return res.status(403).json({ error: 'Not assigned to this service' });
    }
    {
      const refusal = await techMoveRefusal(req, { mode: 'customer_pick' });
      if (refusal) return res.status(refusal.status).json(refusal.payload);
    }
    if (trackTransitions.isFutureScheduledDate(svc.scheduled_date)) {
      return res.status(409).json({
        error: 'This job has been rescheduled to a future date. Refresh your route.',
        code: 'future_scheduled_date',
      });
    }

    const RainOut = require('../services/rain-out');
    const result = await RainOut.handOffToCustomer({
      serviceId: req.params.id,
      reasonCode: req.body?.reasonCode,
      initiatedBy: 'tech',
      actorUserId: req.technicianId,
      // Fences the write itself to this technician (a reassignment after the
      // ownership read above makes the hand-off refuse with nothing written).
      requireAssignedTechnicianId: req.technicianId,
      // An authenticated tap: the text is exempt from the send window.
      operatorInitiated: true,
    });
    if (!result.ok) {
      // Every refusal wrote nothing. 409 = the visit's state, not the request.
      const refused = RainOut.pickRefusalResponse(result.reason);
      return res.status(refused.status).json(refused.body);
    }

    // Re-render other open Dispatch Boards and refresh both days' route
    // quality once, as the rain-out route does. Best-effort: committed.
    const dispatchAssignment = require('../services/dispatch-assignment');
    const qualityDates = new Set(result.qualityDates);
    try {
      await dispatchAssignment.emitDispatchJobUpdate({ jobId: req.params.id, actorId: req.technicianId, qualityDates });
    } catch (err) {
      logger.error(`[tech-track] customer-pick board broadcast failed for ${req.params.id}: ${err.message}`);
    }
    try {
      await dispatchAssignment.flushDispatchQualityDates(qualityDates);
    } catch (err) {
      logger.error(`[tech-track] customer-pick route quality refresh failed: ${err.message}`);
    }

    logger.info(`[tech-track] customer-pick service=${req.params.id} tech=${req.technicianId} due=${result.dueDate} texted=${result.textSent}`);
    return res.json(result);
  } catch (err) {
    next(err);
  }
});

// POST /api/tech/services/:id/photos — tech-portal field photo upload.
//
// Multipart upload. Photos captured before completion are staged against the
// scheduled visit; completed visits write directly to service_photos.
//
// Why service_record_id and not scheduled_service_id directly:
//   service_records is the canonical "completion happened" audit
//   record. service_photos has been keyed off it since the initial
//   schema (20260401000001). Photos belong to a specific completion
//   visit, not to a scheduled future visit.
//
// What unlocks: missed_photo dispatch_alert detector. With photos
// landing here, a future cron can flag completions where no photo
// was attached within N minutes — see action-queue spec.
router.post('/:id/photos', (req, res, next) => {
  upload.single('photo')(req, res, (err) => {
    if (err?.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'Photo too large (15 MB max)', code: 'photo_too_large' });
    return next(err);
  });
}, async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file provided' });
    if (!config.s3?.bucket) return res.status(500).json({ error: 'S3 not configured' });

    const photoType = req.body.photoType || 'progress';
    if (!VALID_PHOTO_TYPES.has(photoType)) {
      return res.status(400).json({
        error: `Invalid photoType — must be one of: ${[...VALID_PHOTO_TYPES].join(', ')}`,
      });
    }
    // Fast refusal for the common unauthorized case. The service repeats this
    // check on the locked row; this read is never the commit authority.
    const svc = await db('scheduled_services')
      .where({ id: req.params.id })
      .first('id', 'customer_id', 'property_id', 'technician_id', 'status', 'scheduled_date');
    if (!svc) return res.status(404).json({ error: 'Service not found' });
    if (!technicianVisitRowInScope(req, svc)) {
      return res.status(403).json({ error: 'Not assigned to this service' });
    }
    const caption = sanitizeCustomerFacingPhotoCaption(req.body.caption);
    const result = await uploadVisitPhoto({
      scheduledServiceId: req.params.id,
      actor: { techRole: req.techRole, technicianId: req.technicianId },
      expectedVisit: req.body.expectedVisit,
      expectedServiceRecordId: req.body.expectedServiceRecordId,
      openVisitOnly: req.body.openVisitOnly === 'true',
      buffer: req.file.buffer,
      originalName: req.file.originalname,
      mimeType: req.file.mimetype,
      photoType,
      sortOrder: req.body.sortOrder,
      caption,
      thumbnailKey: req.body.thumbnailKey,
      stateBadge: req.body.stateBadge,
      zoneId: req.body.zoneId,
      findingId: req.body.findingId,
      gpsLat: req.body.gpsLat,
      gpsLng: req.body.gpsLng,
      capturedAt: req.body.capturedAt,
      device: req.body.device,
      appVersion: req.body.appVersion,
      aiTags: req.body.aiTags,
      annotation: req.body.annotation,
    });

    logger.info(
      `[tech-track] photo ${result.staged ? 'staged' : 'uploaded'} service=${req.params.id} ` +
      `record=${result.serviceRecordId || 'pending'} tech=${req.technicianId} ` +
      `type=${photoType} size=${req.file.size}`
    );

    res.json({
      photo: { ...result.photo, ...(result.staged ? { staged: true } : {}) },
      reconcileRequired: result.reconcileRequired,
      serviceRecordId: result.serviceRecordId,
      visit: result.visit,
    });
  } catch (err) {
    logger.error(`[tech-track] photo upload failed: ${err.message}`);
    next(err);
  }
});

// Identity of the photo set a recovery reconciled: sorted service_photos ids
// hashed. Stable across retries of the same recovery; changes when a later
// recovery attaches more rows. Stored in the partial-photos alert payload so
// a retried reconciliation cannot raise a second alert for a set dispatch
// already reviewed (see the reconcile route, step 4).
function photoRecoveryAlertKey(photoRows) {
  const ids = (photoRows || []).map((row) => String(row.id)).sort();
  return `${ids.length}-${require('crypto').createHash('sha1').update(ids.join(',')).digest('hex').slice(0, 16)}`;
}

// POST /api/tech/services/:id/photos/reconcile — completion-aware
// reconciliation after a post-closeout photo recovery.
//
// The attachment route above only inserts the service_photos row. Artifacts
// built at closeout from the photos that uploaded THEN — the cached report
// PDF and, for Tree & Shrub, the vision-scored assessment — do not see a
// photo recovered later. The completion panel calls this once every owed
// photo has landed and clears its local recovery marker ONLY on 2xx, so a
// failure here keeps the retry available instead of declaring recovery
// complete over a stale report (Codex #4091 P1).
//
// Contract (fail-closed, unlike the best-effort invalidations elsewhere in
// this file): the PDF cache key is cleared directly; a report that already
// had a render queued is re-queued so the customer copy is rebuilt from the
// full photo set; a render still in flight (it may have read the pre-recovery
// photo set) answers 409 so the panel retries once it settles. A Tree & Shrub
// assessment cannot be re-scored in place — scoreAndStoreTreeShrubAssessment
// is first-completion-only by design — so its partial scoring is surfaced to
// dispatch as a one-time alert on the visit rather than silently kept.
function parseJsonColumn(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string' || !value.trim()) return null;
  try { return JSON.parse(value); } catch { return null; }
}

const PHOTO_RECONCILIATION_HANDOFF = 'service_photo_reconciliation_required';
const VISIT_RECEIPT_IDENTITY_FIELDS = [
  'customerId', 'propertyId', 'technicianId', 'catalogServiceId', 'serviceType',
  'scheduledDate', 'revision',
];
const sameReceiptValue = (left, right) => String(left ?? '') === String(right ?? '');
function receiptIdentityMatches(left, right) {
  return !!left && !!right
    && VISIT_RECEIPT_IDENTITY_FIELDS.every((field) => sameReceiptValue(left[field], right[field]));
}
function legacyRecordOwnsReceipt(record, expectedVisit, expectedServiceRecordId, svc) {
  if (!record || !expectedVisit || !expectedServiceRecordId || !svc) return false;
  return sameReceiptValue(record.id, expectedServiceRecordId)
    && sameReceiptValue(record.scheduled_service_id, svc.id)
    && sameReceiptValue(record.customer_id, expectedVisit.customerId);
}
function recoveryReceiptMatchesRecord(record, rawExpectedVisit, { expectedServiceRecordId = null, svc = null } = {}) {
  if (rawExpectedVisit == null || rawExpectedVisit === '') return true;
  let expectedVisit = null;
  try { expectedVisit = parseExpectedServicePhotoVisit(rawExpectedVisit); } catch { return false; }
  const storedVisit = parseJsonColumn(record?.structured_notes)?.servicePhotoVisit;
  if (storedVisit) return receiptIdentityMatches(expectedVisit, storedVisit);
  // Records completed before servicePhotoVisit was persisted can still be
  // reconciled from the upload response, but only when its exact record id
  // and the record/current-visit composite prove the same immutable owner.
  return legacyRecordOwnsReceipt(record, expectedVisit, expectedServiceRecordId, svc)
    && receiptIdentityMatches(expectedVisit, servicePhotoVisitSnapshot(svc));
}
function recoveryReceiptOwnedBy(record, rawExpectedVisit, actorId, options = {}) {
  if (rawExpectedVisit == null || rawExpectedVisit === '') {
    return String(record?.technician_id || '') === String(actorId || '');
  }
  let expectedVisit = null;
  try { expectedVisit = parseExpectedServicePhotoVisit(rawExpectedVisit); } catch { return false; }
  if (!expectedVisit || !sameReceiptValue(expectedVisit.technicianId, actorId)) return false;
  const storedVisit = parseJsonColumn(record?.structured_notes)?.servicePhotoVisit;
  if (storedVisit) return receiptIdentityMatches(expectedVisit, storedVisit);
  return legacyRecordOwnsReceipt(record, expectedVisit, options.expectedServiceRecordId, options.svc)
    && sameReceiptValue(record.technician_id, actorId);
}

async function loadPhotoRecoveryRecord(serviceId, expectedServiceRecordId, columns) {
  const query = db('service_records').where({
    scheduled_service_id: serviceId,
    ...(expectedServiceRecordId ? { id: expectedServiceRecordId } : {}),
  });
  if (!expectedServiceRecordId) query.orderBy('created_at', 'desc');
  return query.first(...columns);
}

async function photoRecoveryRecordFailure({ record, expectedServiceRecordId, expectedVisit, svc }) {
  if (!record && !expectedServiceRecordId) {
    return { status: 409, body: { error: 'Visit has no completion record', code: 'not_completed' } };
  }
  let source = null;
  let message = null;
  if (!record) {
    source = 'photo_recovery_record_missing';
    message = 'The completion record saved for recovered photos is no longer available. The office must reconcile the report.';
  } else if (!recoveryReceiptMatchesRecord(record, expectedVisit, { expectedServiceRecordId, svc })) {
    source = 'photo_recovery_identity_changed';
    message = 'Recovered photos belong to an older completion record. The office must reconcile the correct report.';
  } else {
    return null;
  }
  const { createAlertOnce } = require('../services/dispatch-alerts');
  await createAlertOnce({
    type: PHOTO_RECONCILIATION_HANDOFF,
    severity: 'warn',
    techId: svc.technician_id || null,
    jobId: svc.id,
    payload: {
      source,
      serviceRecordId: record?.id || expectedServiceRecordId,
      message,
    },
    existingPayloadSource: source,
    existingPayloadServiceRecordId: record?.id || expectedServiceRecordId,
  });
  return {
    status: 409,
    body: {
      error: 'The saved completion record changed, so report repair was handed to the office.',
      code: 'photo_reconciliation_handed_off',
    },
  };
}

async function resolvePhotoReconciliationHandoffs(serviceId, serviceRecordId, actorId) {
  const rows = await db('dispatch_alerts').where({
    type: PHOTO_RECONCILIATION_HANDOFF,
    job_id: serviceId,
    resolved_at: null,
  }).select('id', 'payload');
  const { resolveAlert } = require('../services/dispatch-alerts');
  for (const row of rows) {
    const payload = parseJsonColumn(row.payload);
    if (String(payload?.serviceRecordId || '') !== String(serviceRecordId || '')) continue;
    await resolveAlert({ id: row.id, resolvedBy: actorId, auto: true });
  }
}

// Step 1 of the reconcile contract above: restore the parked photo-summary
// narrative once every closeout photo has landed. Returns { photoSummary }
// on success (a no-op shape when nothing was pending) or { error: { status,
// body } } for the fail-closed 409 when photos are still missing.
async function reconcilePhotoSummary(recordId, { abandonMissingPhotos = false } = {}) {
  const {
    hasPendingPhotoSummary, restorePhotoSummaryAfterRecovery, abandonPhotoSummaryRecovery,
    completionPhotosFullyRecovered,
  } = require('../services/service-report/photo-summary-recovery');
  // Read and rewritten under the record's row lock (the one the upload path
  // takes): a report edit that commits in between is kept, not overwritten.
  return db.transaction(async (trx) => {
    const record = await trx('service_records').where({ id: recordId }).forUpdate()
      .first('service_data', 'structured_notes');
    const serviceData = parseJsonColumn(record?.service_data);
    if (!hasPendingPhotoSummary(serviceData)) {
      return { photoSummary: { pending: false, restored: false } };
    }
    if (abandonMissingPhotos) {
      abandonPhotoSummaryRecovery(serviceData);
      await trx('service_records').where({ id: recordId }).update({ service_data: JSON.stringify(serviceData) });
      return { photoSummary: { pending: true, restored: false, abandoned: true } };
    }
    // The uploader dedupes on (service_record_id, image_sha256) across
    // every photo_type, so a recovered image whose bytes already exist on
    // the record as e.g. a 'progress' row never gains an 'after' row —
    // verify hashes over the whole record, not only 'after' rows.
    const recordRows = await trx('service_photos')
      .where({ service_record_id: recordId })
      .select('image_sha256', 'photo_type');
    const recovered = completionPhotosFullyRecovered(parseJsonColumn(record.structured_notes), {
      afterPhotoCount: recordRows.filter((row) => row.photo_type === 'after').length,
      presentImageHashes: recordRows.map((row) => row.image_sha256),
    });
    if (!recovered) {
      return { error: { status: 409, body: { error: 'Closeout photos are still missing', code: 'photos_still_missing' } } };
    }
    restorePhotoSummaryAfterRecovery(serviceData);
    await trx('service_records').where({ id: recordId }).update({ service_data: JSON.stringify(serviceData) });
    return { photoSummary: { pending: true, restored: true } };
  });
}

// Steps 2 & 3 of the reconcile contract above: invalidate the cached PDF and,
// only for a record that had already queued a render, re-queue it. Returns
// { pdf } on success or { error: { status, body } } when a render is still
// in flight (409, retry shortly) or the render queue itself is unavailable
// (503) — the cache-clear write has already landed by then either way, per
// the fail-closed contract (a failed reconciliation still leaves the stale
// PDF invalidated, never silently served).
async function reconcilePdfReport(recordId) {
  // Cached PDF: cleared directly (not via the swallow-and-warn helper) so
  // a failed write is a failed reconciliation, never a silent success.
  await db('service_records').where({ id: recordId }).update({ pdf_storage_key: null });

  // Re-render only a report that was rendering in the first place — a
  // disabled / internal_only report never queued a render at closeout
  // and must not start one now (its public route 404s for the headless
  // renderer).
  const { enqueuePdfRenderJob } = require('../services/service-report/pdf-queue');
  const priorJob = await db('service_report_pdf_jobs')
    .where({ service_record_id: recordId })
    .orderBy('created_at', 'desc')
    .first('id', 'status', 'payload');
  if (!priorJob) return { pdf: { invalidated: true, requeued: false } };

  const priorPayload = typeof priorJob.payload === 'string'
    ? (() => { try { return JSON.parse(priorJob.payload); } catch { return {}; } })()
    : (priorJob.payload || {});
  const queued = await enqueuePdfRenderJob({
    serviceRecordId: recordId,
    payload: { source: 'photo_recovery', token: priorPayload.token || undefined },
  });
  if (!queued.queued && queued.job?.status === 'rendering') {
    return { error: { status: 409, body: { error: 'Report render in flight — retry shortly', code: 'report_render_in_flight' } } };
  }
  if (queued.ok === false) {
    return { error: { status: 503, body: { error: 'Report render queue unavailable', code: 'report_queue_unavailable' } } };
  }
  return { pdf: { invalidated: true, requeued: true } };
}

// Step 4 of the reconcile contract above: the closeout assessment scored
// only the photos that uploaded then. Flag it for review; never re-score
// behind the tech. The auto-scorer closes over that closeout-time subset
// and can still be running when the tech recovers (completion waits at
// most 12 s, then a 60 s background retry) — so a missing row is NOT proof
// the visit is fine. Raise the warning either way; the payload says
// whether the row existed yet (Codex r-375c002 P1). Returns the treeShrub
// response field directly (null when the line has no Tree & Shrub angle);
// this step never fails the reconciliation.
async function reconcileTreeShrubAssessment(svc, record) {
  const { TREE_SHRUB_SERVICE_LINES } = require('../services/tree-shrub-closeout');
  const serviceLine = String(record.service_line || '').toLowerCase();
  if (!TREE_SHRUB_SERVICE_LINES.has(serviceLine)) return null;

  const assessment = await db('tree_shrub_assessments')
    .where({ service_record_id: record.id })
    .first('id');
  const assessmentId = assessment ? assessment.id : null;
  // Only the tree_shrub line auto-scores at closeout
  // (complete-scheduled-service.js: reportServiceLine === 'tree_shrub');
  // a palm visit has no scorer, so with no row there is nothing pending
  // and no alert to raise (Codex r-05933b2 P2).
  const scoringPending = !assessmentId && serviceLine === 'tree_shrub';
  if (!assessmentId && !scoringPending) {
    return { assessmentId: null, rescored: false, flaggedForReview: false };
  }

  const { createAlertOnce } = require('../services/dispatch-alerts');
  // Durable identity for this once-per-visit alert: the set of photo
  // rows the recovery reconciled. The panel keeps its recovery marker
  // after an uncertain (lost 2xx) response and legitimately retries, and
  // dispatch may have resolved the first alert by then — the partial
  // unique index (migration 20260909000114) only dedupes UNRESOLVED
  // rows, so the retry would insert and broadcast a second alert for
  // the same unchanged recovery (Codex r-63b2098 P2). A resolved alert
  // whose photo set matches means this recovery was already reviewed;
  // a later recovery that attached MORE photos is a new set and does
  // warrant a fresh alert.
  const photoRows = await db('service_photos')
    .where({ service_record_id: record.id })
    .select('id');
  const photoSetKey = photoRecoveryAlertKey(photoRows);
  const priorAlerts = await db('dispatch_alerts')
    .where({ type: 'tree_shrub_assessment_partial_photos', job_id: svc.id })
    .select('id', 'payload', 'resolved_at');
  const alreadyRaised = priorAlerts.find((row) => parseJsonColumn(row.payload)?.photoSetKey === photoSetKey);
  if (alreadyRaised) {
    return {
      assessmentId, rescored: false, flaggedForReview: true, alertId: alreadyRaised.id, alertDeduped: true,
    };
  }

  const alert = await createAlertOnce({
    type: 'tree_shrub_assessment_partial_photos',
    severity: 'warn',
    techId: svc.technician_id || null,
    jobId: svc.id,
    payload: {
      source: 'photo_recovery',
      serviceRecordId: record.id,
      assessmentId,
      scoringPending,
      photoSetKey,
      customerId: svc.customer_id,
      message: assessmentId
        ? 'Tree & Shrub assessment was scored before recovered photos were attached; review the diagnosis.'
        : 'Tree & Shrub photos were recovered after closeout; any auto-scored assessment covers only the photos uploaded then. Review the diagnosis once scoring lands.',
    },
  });
  return {
    assessmentId, rescored: false, flaggedForReview: true, alertId: alert?.row?.id || null, alertDeduped: false,
  };
}

router.post('/:id/photos/reconcile', async (req, res, next) => {
  try {
    const svc = await db('scheduled_services')
      .where({ id: req.params.id })
      .first('id', 'customer_id', 'property_id', 'technician_id', 'service_id',
        'service_type', 'status', 'scheduled_date');
    if (!svc) return res.status(404).json({ error: 'Service not found' });
    const expectedServiceRecordId = String(req.body?.expectedServiceRecordId || '').trim() || null;
    let record = null;
    if (!technicianVisitRowInScope(req, svc)) {
      record = await loadPhotoRecoveryRecord(
        svc.id, expectedServiceRecordId,
        ['id', 'scheduled_service_id', 'customer_id', 'technician_id', 'structured_notes'],
      );
      if (record && recoveryReceiptOwnedBy(record, req.body?.expectedVisit, req.technicianId,
        { expectedServiceRecordId, svc })) {
        const { createAlertOnce } = require('../services/dispatch-alerts');
        await createAlertOnce({
          type: PHOTO_RECONCILIATION_HANDOFF,
          severity: 'warn',
          techId: svc.technician_id || null,
          jobId: svc.id,
          payload: {
            source: 'photo_recovery_access_lost',
            serviceRecordId: record.id,
            message: 'Recovered photos need an office report reconciliation after technician access changed.',
          },
          existingPayloadSource: 'photo_recovery_access_lost',
          existingPayloadServiceRecordId: record.id,
        });
        return res.status(409).json({
          error: 'Report repair was handed to the office after visit access changed.',
          code: 'photo_reconciliation_handed_off',
        });
      }
      return res.status(403).json({ error: 'Not assigned to this service' });
    }
    record = await loadPhotoRecoveryRecord(
      svc.id, expectedServiceRecordId,
      ['id', 'scheduled_service_id', 'customer_id', 'technician_id',
        'service_line', 'structured_notes'],
    );
    const recordFailure = await photoRecoveryRecordFailure({
      record, expectedServiceRecordId, expectedVisit: req.body?.expectedVisit, svc,
    });
    if (recordFailure) return res.status(recordFailure.status).json(recordFailure.body);

    const summary = await reconcilePhotoSummary(record.id, {
      abandonMissingPhotos: req.body?.abandonMissingPhotos === true,
    });
    if (summary.error) return res.status(summary.error.status).json(summary.error.body);

    const pdfResult = await reconcilePdfReport(record.id);
    if (pdfResult.error) return res.status(pdfResult.error.status).json(pdfResult.error.body);

    const treeShrub = await reconcileTreeShrubAssessment(svc, record);
    await resolvePhotoReconciliationHandoffs(svc.id, record.id, req.technicianId);

    logger.info(
      `[tech-track] photo recovery reconciled service=${svc.id} record=${record.id} ` +
      `tech=${req.technicianId} abandonedMissing=${summary.photoSummary.abandoned === true} ` +
      `pdfRequeued=${pdfResult.pdf.requeued} treeShrubFlagged=${!!treeShrub?.flaggedForReview}`
    );
    return res.json({
      ok: true, serviceRecordId: record.id, photoSummary: summary.photoSummary, pdf: pdfResult.pdf, treeShrub,
    });
  } catch (err) {
    logger.error(`[tech-track] photo recovery reconcile failed: ${err.message}`);
    return next(err);
  }
});

// GET /api/tech/services/:id/photos — list photos already attached
// to this service's service_record. Returns presigned S3 URLs (1h
// expiry) so the tech UI can render thumbnails of what they've
// already uploaded for this visit.
router.get('/:id/photos', async (req, res, next) => {
  try {
    const svc = await db('scheduled_services')
      .where({ id: req.params.id })
      .first(
        'id', 'customer_id', 'property_id', 'technician_id', 'service_id', 'service_type',
        'status', 'scheduled_date',
      );
    if (!svc) return res.status(404).json({ error: 'Service not found' });
    if (!technicianVisitRowInScope(req, svc)) {
      return res.status(403).json({ error: 'Not assigned to this service' });
    }

    // Direct FK lookup, same shape as POST. Migration 20260427000007.
    const serviceRecord = await db('service_records')
      .where({ scheduled_service_id: svc.id })
      .orderBy('created_at', 'desc')
      .first('id');
    if (!serviceRecord) {
      const staged = await db('scheduled_service_photo_staging')
        .where({ scheduled_service_id: svc.id })
        .orderBy('captured_at', 'asc')
        .orderBy('sort_order', 'asc');
      if (!config.s3?.bucket) return res.status(500).json({ error: 'S3 not configured' });
      const photos = await Promise.all(staged.map(async (p) => ({
        ...p,
        staged: true,
        url: await getSignedUrl(s3, new GetObjectCommand({
          Bucket: config.s3.bucket, Key: p.s3_key,
        }), { expiresIn: 3600 }),
      })));
      return res.json({ photos, staged: true, visit: servicePhotoVisitSnapshot(svc) });
    }

    // Recovery for the narrow race where completion inserted its record after
    // POST /photos staged the file but had already passed its promotion step.
    await promoteStagedPhotosForCompletedVisit({ scheduledServiceId: svc.id });

    const photos = await db('service_photos')
      .where({ service_record_id: serviceRecord.id })
      .orderBy('sort_order', 'asc')
      .orderBy('created_at', 'asc')
      .select('id', 'photo_type', 's3_key', 'caption', 'sort_order', 'created_at');

    // Presigned URLs are signed per-photo. Bucket misconfiguration
    // surfaces as 500 here — same shape as the upload endpoint, kept
    // explicit instead of swallowed.
    if (!config.s3?.bucket) return res.status(500).json({ error: 'S3 not configured' });
    const enriched = await Promise.all(photos.map(async (p) => {
      const url = await getSignedUrl(s3, new GetObjectCommand({
        Bucket: config.s3.bucket, Key: p.s3_key,
      }), { expiresIn: 3600 });
      return { ...p, url };
    }));

    res.json({ photos: enriched, visit: servicePhotoVisitSnapshot(svc) });
  } catch (err) {
    logger.error(`[tech-track] photos list failed: ${err.message}`);
    next(err);
  }
});

// PATCH / DELETE /api/tech/services/:id/photos/:photoId — the tech sheet's
// notes box changes a staged photo's description or removes the photo before
// the visit is completed. The description needs GATE_NOTE_BOX_PHOTOS (off
// answers 404); the photo lists of every finish form delete, so that has no gate. Same
// ownership rule as the photo routes above; a completed visit's photos are
// on its record and are never changed here (409 visit_completed).
const STAGED_PHOTO_REFUSALS = {
  photo_not_found: 'Photo not found',
  service_not_found: 'Service not found',
  not_assigned: 'Not assigned to this service',
  visit_completed: 'This visit is completed; its photos are on the report.',
};
function refuseStagedPhotoChange(res, { status, code }) {
  return res.status(status).json({ error: STAGED_PHOTO_REFUSALS[code], code });
}

router.patch('/:id/photos/:photoId', async (req, res, next) => {
  try {
    if (!require('../config/feature-gates').noteBoxPhotosLive()) return res.status(404).json({ enabled: false });
    const result = await updateStagedServicePhotoCaption({
      scheduledServiceId: req.params.id,
      photoId: req.params.photoId,
      caption: req.body?.caption,
      ifEmpty: req.body?.ifEmpty === true,
      actor: { techRole: req.techRole, technicianId: req.technicianId },
    });
    if (result.error) return refuseStagedPhotoChange(res, result.error);
    return res.json({ photo: { ...result.photo, staged: true }, ...(result.skipped ? { skipped: true } : {}) });
  } catch (err) {
    logger.error(`[tech-track] staged photo description failed: ${err.message}`);
    return next(err);
  }
});

router.delete('/:id/photos/:photoId', async (req, res, next) => {
  try {
    const result = await deleteStagedServicePhoto({
      scheduledServiceId: req.params.id,
      photoId: req.params.photoId,
      actor: { techRole: req.techRole, technicianId: req.technicianId },
    });
    if (result.error) return refuseStagedPhotoChange(res, result.error);
    logger.info(`[tech-track] staged photo removed service=${req.params.id} tech=${req.technicianId}`);
    return res.json({ ok: true, id: result.photo.id });
  } catch (err) {
    logger.error(`[tech-track] staged photo removal failed: ${err.message}`);
    return next(err);
  }
});

// ── Treated-point marks on a service photo (GATE_PHOTO_MARKS, dark) ────────────
// The technician photographs the area they actually treated and taps the
// treated points on it. Marks are metadata keyed on the photo's S3 KEY — never
// composited into the image (that would break the service_photos hash chain)
// and never keyed on service_photos.id (promotion of a staged photo deletes
// and re-inserts that row under a new id mid-visit).
//
// Marks are OPTIONAL by owner ruling: a visit with none is complete, so these
// endpoints exist to be skipped without consequence.
// 'before' is definitionally pre-treatment, so it can never carry treated
// points. The rest ('after', 'progress', 'issue') depict the visit's own work
// or findings and can legitimately show where treatment was applied.
const MARKABLE_PHOTO_TYPES = new Set(['after', 'progress', 'issue']);

// The lane whose mark vocabulary applies to this visit. The PRIMARY wins when
// it supports marks; otherwise any ADD-ON line that resolves to a photo lane
// does (codex P1 r3) — a termite-bait primary with a foam add-on is a foam
// visit for marking purposes, and checking only the primary left those techs
// with no way to record the points they drilled.
async function markLaneForService(svc) {
  const { addonVerdictsFromLines, resolveAddonVerdicts } = require('../services/service-report/trace-eligibility');

  // A COMPLETED visit resolves from the identity frozen into its record, not
  // from the mutable schedule row (codex P2 r4). The report renders from
  // completedServiceKey / completedAddonLines, so resolving live here lets an
  // admin repoint via update-details desynchronize the two: the route would
  // accept marks for a lane that never renders, or reject a clear for a
  // removed lane while its old pins stay customer-visible.
  let frozen = null;
  try {
    const record = await db('service_records')
      .where({ scheduled_service_id: svc.id })
      .orderBy('created_at', 'desc')
      .first('service_data');
    const data = record?.service_data
      ? (typeof record.service_data === 'string' ? JSON.parse(record.service_data) : record.service_data)
      : null;
    // The primary and the add-on snapshot freeze INDEPENDENTLY (codex P2 r7).
    // Completion's add-on freezer is fail-soft, so a record can carry
    // completedServiceKey with no completedAddonLines. Requiring both
    // discarded a perfectly good frozen primary and fell back to the mutable
    // schedule row — so after an admin repoint the report still resolved the
    // frozen foam key and showed its pins while this route reported marks
    // unsupported. Mirrors report-data: frozen primary wins, absent add-on
    // snapshot falls back to live rows.
    if (data && Object.prototype.hasOwnProperty.call(data, 'completedServiceKey')) frozen = data;
  } catch { /* fall through to the live resolution below */ }

  let primaryKey = null;
  let addonVerdicts = null;   // null = not yet resolved
  if (frozen) {
    primaryKey = frozen.completedServiceKey || null;
    // Only when the add-on snapshot actually froze; otherwise leave null so
    // the live fallback below still runs (codex P2 r7).
    if (Array.isArray(frozen.completedAddonLines)) {
      addonVerdicts = await addonVerdictsFromLines(frozen.completedAddonLines, db).catch(() => []);
    }
  } else {
    const { resolveCompletionProfileForScheduledService } = require('../services/service-completion-profiles');
    const profile = await resolveCompletionProfileForScheduledService(svc, db);
    primaryKey = profile?.serviceKey || null;
  }
  if (laneSupportsMarks(primaryKey)) return primaryKey;

  try {
    // Scan every line for a photo lane — not combineLineVerdicts, which stops
    // at the primary or the first eligible add-on (codex P1 r4). Must match
    // the report's scan or the two disagree about whether marks may exist.
    if (addonVerdicts === null) addonVerdicts = await resolveAddonVerdicts(svc.id, db);
    const photoLine = (addonVerdicts || []).find(
      (v) => v?.eligible && v.variant === 'photo' && laneSupportsMarks(v.serviceKey),
    );
    if (photoLine) return photoLine.serviceKey;
  } catch { /* fail-soft: the primary key stands, marks simply aren't offered */ }
  return primaryKey;
}

router.get('/:id/photo-marks', async (req, res, next) => {
  try {
    if (!photoMarksGateOn()) return res.status(404).json({ error: 'Not found' });
    const svc = await db('scheduled_services')
      .where({ id: req.params.id })
      .first('id', 'customer_id', 'technician_id', 'status', 'scheduled_date', 'service_type', 'service_id');
    if (!svc) return res.status(404).json({ error: 'Service not found' });
    if (!technicianVisitRowInScope(req, svc)) {
      return res.status(403).json({ error: 'Not assigned to this service' });
    }
    // Lane resolution failure is not a 500: the tech simply gets no marking
    // affordance, same fail-soft posture as the rest of the tech portal.
    const serviceKey = await markLaneForService(svc).catch(() => null);
    const byKey = await loadMarksByS3Key({ scheduledServiceId: svc.id });
    res.json({
      supported: laneSupportsMarks(serviceKey),
      kinds: markKindsForLane(serviceKey),
      defaultKind: defaultKindForLane(serviceKey),
      maxMarks: MAX_MARKS_PER_PHOTO,
      marksByS3Key: Object.fromEntries(byKey),
    });
  } catch (err) {
    logger.error(`[tech-track] photo-marks list failed: ${err.message}`);
    next(err);
  }
});

// Whole-set replace for ONE photo: the stored set always equals what the tech
// last saw. An empty array clears the marks, which is how Skip is honoured
// after a previous save.
router.put('/:id/photo-marks', async (req, res, next) => {
  try {
    if (!photoMarksGateOn()) return res.status(404).json({ error: 'Not found' });
    const svc = await db('scheduled_services')
      .where({ id: req.params.id })
      .first('id', 'customer_id', 'technician_id', 'status', 'scheduled_date', 'service_type', 'service_id');
    if (!svc) return res.status(404).json({ error: 'Service not found' });
    if (!technicianVisitRowInScope(req, svc)) {
      return res.status(403).json({ error: 'Not assigned to this service' });
    }
    const s3Key = typeof req.body?.s3Key === 'string' ? req.body.s3Key.trim() : '';
    if (!s3Key) return res.status(400).json({ error: 's3Key is required' });

    // The posted key must belong to THIS visit — either a staged photo or a
    // promoted one. Without this check a caller could attach marks to another
    // customer's photo by guessing its key.
    const visitPhoto = await findVisitPhotoByKey(svc.id, s3Key);
    if (!visitPhoto) return res.status(404).json({ error: 'Photo not found on this service' });
    // A 'before' photo documents the state BEFORE any treatment, so marks on
    // it would publish a pre-treatment image under copy calling it the treated
    // area (codex P1). Rejected server-side, not merely hidden in the UI —
    // the render is the customer-facing guarantee.
    if (!MARKABLE_PHOTO_TYPES.has(String(visitPhoto.photo_type || ''))) {
      return res.status(400).json({
        error: 'Treated-point marks can only go on a photo taken during or after treatment.',
        code: 'photo_not_markable',
      });
    }

    const serviceKey = await markLaneForService(svc).catch(() => null);
    const validation = validateMarks(req.body?.marks, { serviceKey });
    if (!validation.ok) return res.status(400).json({ error: validation.error });

    let saved;
    try {
      saved = await saveMarksForPhoto({
        scheduledServiceId: svc.id,
        s3Key,
        marks: validation.marks,
        technicianId: req.technicianId || null,
      });
    } catch (err) {
      // The photo was removed between the check above and the save's lock.
      if (err?.code === 'photo_not_found') return res.status(404).json({ error: 'Photo not found on this service' });
      throw err;
    }
    logger.info(
      `[tech-track] photo marks saved service=${svc.id} tech=${req.technicianId} count=${saved.length}`
    );

    // Marks render on the report, so a completed visit's cached PDF is stale
    // the moment they are saved, edited, or cleared — and the cache key is
    // content-insensitive, so without this the customer keeps downloading a
    // PDF with the old pins (or no card at all) indefinitely (codex P1).
    // Same best-effort contract as the treatment-zone write below.
    try {
      const completedRecord = await db('service_records')
        .where({ scheduled_service_id: svc.id })
        .orderBy('created_at', 'desc')
        .first('id');
      if (completedRecord) await invalidateServiceReportPdfCache(completedRecord.id);
    } catch (err) {
      // Never fail the save on a cache-invalidation hiccup; the marks are
      // written and the live report is already correct.
      logger.warn(`[tech-track] pdf cache invalidation after marks failed: ${err.message}`);
    }

    res.json({ marks: validation.marks });
  } catch (err) {
    logger.error(`[tech-track] photo-marks save failed: ${err.message}`);
    next(err);
  }
});

// A photo belongs to the visit if it is still staged against the scheduled
// service, or was promoted onto that visit's service_record. Returns the
// photo_type too — the card publishes the image as the TREATED area, so the
// type is a correctness input, not metadata.
async function findVisitPhotoByKey(scheduledServiceId, s3Key) {
  const staged = await db('scheduled_service_photo_staging')
    .where({ scheduled_service_id: scheduledServiceId, s3_key: s3Key })
    .first('id', 'photo_type')
    .catch(() => null);
  if (staged) return staged;
  const record = await db('service_records')
    .where({ scheduled_service_id: scheduledServiceId })
    .orderBy('created_at', 'desc')
    .first('id')
    .catch(() => null);
  if (!record) return null;
  return db('service_photos')
    .where({ service_record_id: record.id, s3_key: s3Key })
    .first('id', 'photo_type')
    .catch(() => null);
}

// ── Recap clip capture DURING the visit (pest-recap lane, P4b) ──────────────────
// Mirrors the admin-dispatch recap-media endpoints but tech-portal-scoped to the
// tech's OWN assigned job. Keyed on the scheduled-service id (:id), same as the rest
// of the recap lane. Direct browser→S3 via presigned PUT (reuses recap-media service).
const recapMedia = require('../services/service-report/recap-media');
const recapPipeline = require('../services/service-report/recap-pipeline');

async function loadOwnedServiceOr403(req, res) {
  const svc = await db('scheduled_services').where({ id: req.params.id }).first('id', 'technician_id', 'status', 'scheduled_date');
  if (!svc) { res.status(404).json({ error: 'Service not found' }); return null; }
  if (!technicianVisitRowInScope(req, svc)) {
    res.status(403).json({ error: 'Not assigned to this service' });
    return null;
  }
  return svc;
}

router.post('/:id/recap-media/presign', async (req, res, next) => {
  try {
    if (process.env.PEST_RECAP !== 'true') return res.status(409).json({ error: 'recap capture is disabled' });
    if (!(await loadOwnedServiceOr403(req, res))) return undefined;
    const { role, mediaType, contentType } = req.body || {};
    const result = await recapMedia.presignUpload({
      scheduledServiceId: req.params.id, role, mediaType, contentType,
      capturedBy: req.technician?.name || req.technicianId || null,
    });
    return res.json(result);
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    return next(err);
  }
});

router.post('/:id/recap-media/:mediaId/confirm', async (req, res, next) => {
  try {
    if (!(await loadOwnedServiceOr403(req, res))) return undefined;
    const result = await recapMedia.confirmUpload(req.params.mediaId, {
      scheduledServiceId: req.params.id,
      durationMs: req.body?.durationMs,
    });
    if (!result.ok) {
      const failure = recapMedia.confirmFailure(result.reason);
      return res.status(failure.status).json({ error: failure.error });
    }
    return res.json({ ok: true, id: result.row.id, status: result.row.status });
  } catch (err) { return next(err); }
});

router.get('/:id/recap-media', async (req, res, next) => {
  try {
    if (!(await loadOwnedServiceOr403(req, res))) return undefined;
    const items = await recapMedia.listMedia(req.params.id);
    return res.json({ items });
  } catch (err) { return next(err); }
});

router.delete('/:id/recap-media/:mediaId', async (req, res, next) => {
  try {
    if (!(await loadOwnedServiceOr403(req, res))) return undefined;
    await recapMedia.deleteMedia(req.params.mediaId, {
      scheduledServiceId: req.params.id,
    });
    return res.json({ ok: true });
  } catch (err) { return next(err); }
});

// ── Treatment Zone Mapper (traced perimeter over the satellite photo) ────────
// The tech traces the treated perimeter over a satellite view of the property;
// we store the path (image px + lat/lng), linear feet, and the composited
// snapshot PNG. Keyed on the scheduled-service id like the recap lane so it
// works before or after completion — the report joins back through
// service_records.scheduled_service_id. Gated: GATE_TREATMENT_ZONE_MAP.
const featureGates = require('../config/feature-gates');
const {
  saveTreatmentZoneMap,
  deleteTreatmentZoneMap,
  getTreatmentZoneMapForScheduledService,
} = require('../services/treatment-zone-maps');
const { invalidateServiceReportPdfCache } = require('../services/service-report/pdf-storage');
const { traceCaptureBlockPayload } = require('../services/service-report/trace-eligibility');
const { geocodeAddress } = require('../services/geocoder');

router.post('/:id/treatment-zone', upload.fields([
  { name: 'snapshot', maxCount: 1 },
  // Transparent grass-highlight layer (lawn_highlight saves) — the report
  // animates it over the snapshot (owner 2026-07-30).
  { name: 'mask', maxCount: 1 },
]), async (req, res, next) => {
  try {
    if (!featureGates.isEnabled('treatmentZoneMap')) {
      return res.status(404).json({ error: 'Not enabled' });
    }
    const svc = await db('scheduled_services')
      .where({ id: req.params.id })
      .first('id', 'customer_id', 'technician_id', 'status', 'scheduled_date', 'service_id', 'service_type', 'property_id');
    if (!svc) return res.status(404).json({ error: 'Service not found' });
    if (!technicianVisitRowInScope(req, svc)) {
      return res.status(403).json({ error: 'Not assigned to this service' });
    }
    // Centralized trace eligibility (GATE_TRACE_ELIGIBILITY, dark): a trace
    // on a bait/trapping/inspection visit asserts a spray the report will
    // suppress anyway — reject the save with the reason so the tech knows,
    // instead of silently publishing nothing. Fail-open inside the helper:
    // a profile hiccup must never block a legitimate field capture.
    let payload;
    try {
      payload = JSON.parse(req.body?.payload || '');
    } catch {
      return res.status(400).json({ error: 'payload must be valid JSON' });
    }
    // A caller that loaded the visit at a property (the Fast Complete report
    // flow) binds the trace to it: a visit the office has moved to another
    // property since is refused, so a map of the old home never lands on the
    // new one. Callers that send nothing are unchanged.
    if (payload && typeof payload === 'object' && Object.prototype.hasOwnProperty.call(payload, 'expectedPropertyId')
      && String(payload.expectedPropertyId ?? '') !== String(svc.property_id ?? '')) {
      return res.status(409).json({
        error: 'This visit moved to another property. Close it and reopen it from the schedule.',
        code: 'visit_property_changed',
      });
    }
    {
      // Eligibility AND capture-mode agreement (codex P2 r19) — the
      // render path trusts the saved mode for its presentation.
      const traceBlock = await traceCaptureBlockPayload(svc, db, { captureMode: payload.captureMode });
      if (traceBlock) return res.status(traceBlock.status).json(traceBlock.payload);
    }
    const snapshotFile = req.files?.snapshot?.[0] || null;
    const maskFile = req.files?.mask?.[0] || null;
    if (snapshotFile && snapshotFile.mimetype !== 'image/png') {
      return res.status(400).json({ error: 'snapshot must be a PNG' });
    }
    if (maskFile && maskFile.mimetype !== 'image/png') {
      return res.status(400).json({ error: 'mask must be a PNG' });
    }

    const row = await saveTreatmentZoneMap({
      scheduledServiceId: svc.id,
      customerId: svc.customer_id,
      technicianId: req.technicianId,
      pathPoints: payload.pathPoints,
      closedLoop: payload.closedLoop,
      linearFt: payload.linearFt,
      centerLat: payload.lat,
      centerLng: payload.lng,
      zoom: payload.zoom,
      address: payload.address,
      snapshotPngBuffer: snapshotFile?.buffer || null,
      maskPngBuffer: maskFile?.buffer || null,
      captureMode: payload.captureMode,
      // Rechecked under the visit row's lock at the write (the read above is
      // unlocked): a move that commits in between is refused too.
      ...(Object.prototype.hasOwnProperty.call(payload, 'expectedPropertyId') ? { expectedPropertyId: payload.expectedPropertyId ?? null } : {}),
      // The report flow's trace is judged with the report: refused once the
      // visit is completed.
      openVisitOnly: payload.openVisitOnly === true,
      mayTrace: (visit) => technicianVisitRowInScope(req, visit),
    }).catch((err) => {
      if (['visit_property_changed', 'visit_completed', 'visit_reassigned'].includes(err?.code)) return { refused: err };
      throw err;
    });
    if (row?.refused) {
      return res.status(409).json({ error: row.refused.message, code: row.refused.code });
    }

    logger.info(
      `[tech-track] treatment zone saved service=${svc.id} tech=${req.technicianId} ` +
      `points=${Array.isArray(payload.pathPoints) ? payload.pathPoints.length : 0} ` +
      `linearFt=${row.linear_ft ?? 'n/a'}`
    );

    // The traced map renders on the report, so a completed visit's cached
    // PDF is stale the moment a trace is saved or replaced (the cache key is
    // content-insensitive — see pdf-storage.js). Best-effort by contract.
    const completedRecord = await db('service_records')
      .where({ scheduled_service_id: svc.id })
      .orderBy('created_at', 'desc')
      .first('id');
    if (completedRecord) await invalidateServiceReportPdfCache(completedRecord.id);

    return res.json({ treatmentZone: ownPictures(req, row) });
  } catch (err) {
    logger.error(`[tech-track] treatment zone save failed: ${err.message}`);
    return next(err);
  }
});

// DELETE /api/tech/services/:id/treatment-zone — "Remove the trace" on the
// Fast Complete report flow: a trace that no longer matches the note (it now
// says spots only, or not inside) comes off before the visit is completed.
// Same gate as the save; the actor's current assignment is judged on the
// locked visit row (a technician reassigned meanwhile is refused).
// `expectedPropertyId` binds it to the property the sheet loaded, as the
// save does; a completed visit keeps its trace (409).
const TRACE_REMOVE_REFUSALS = { visit_property_changed: 409, visit_completed: 409, service_not_assigned: 403, not_found: 404 };
router.delete('/:id/treatment-zone', async (req, res, next) => {
  try {
    if (!featureGates.isEnabled('treatmentZoneMap')) {
      return res.status(404).json({ error: 'Not enabled' });
    }
    const removed = await deleteTreatmentZoneMap({
      scheduledServiceId: req.params.id,
      actor: req,
      ...(Object.prototype.hasOwnProperty.call(req.query, 'expectedPropertyId') ? { expectedPropertyId: req.query.expectedPropertyId || null } : {}),
    }).catch((err) => {
      if (TRACE_REMOVE_REFUSALS[err?.code]) return { refused: err };
      throw err;
    });
    if (removed?.refused) {
      const { code, message } = removed.refused;
      return res.status(TRACE_REMOVE_REFUSALS[code]).json({ error: message, code });
    }
    logger.info(`[tech-track] treatment zone removed service=${req.params.id} tech=${req.technicianId} removed=${!!removed}`);
    return res.json({ removed: !!removed });
  } catch (err) {
    logger.error(`[tech-track] treatment zone remove failed: ${err.message}`);
    return next(err);
  }
});

// POST /api/tech/services/:id/treatment-zone/suggest — vision auto-trace
// (owner 2026-07-21): the client uploads the visit's satellite PNG and gets
// back a suggested building-perimeter loop (normalized 0-1 coords) that
// INCLUDES any attached lanai / pool cage. Pure suggestion — the tech
// adjusts and confirms; nothing persists until the normal save route runs.
router.post('/:id/treatment-zone/suggest', upload.single('map'), async (req, res, next) => {
  try {
    if (!featureGates.isEnabled('treatmentZoneMap')) {
      return res.status(404).json({ error: 'Not enabled' });
    }
    const svc = await db('scheduled_services')
      .where({ id: req.params.id })
      .first('id', 'technician_id', 'status', 'scheduled_date', 'service_id', 'service_type');
    if (!svc) return res.status(404).json({ error: 'Service not found' });
    if (!technicianVisitRowInScope(req, svc)) {
      return res.status(403).json({ error: 'Not assigned to this service' });
    }
    // Same eligibility gate as the save route — the auto-trace suggestion
    // is the same capture flow one step earlier.
    {
      const traceBlock = await traceCaptureBlockPayload(svc, db);
      if (traceBlock) return res.status(traceBlock.status).json(traceBlock.payload);
    }
    if (!req.file?.buffer?.length) {
      return res.status(400).json({ error: 'map image is required' });
    }
    if (req.file.mimetype !== 'image/png') {
      return res.status(400).json({ error: 'map must be a PNG' });
    }
    const { suggestTreatmentZone } = require('../services/treatment-zone-suggest');
    // mode=lawn traces the property's turf boundary instead of the building
    // footprint — a building suggestion saved in lawn mode would publish a
    // house outline labeled "treated lawn area" (pre-push audit P1 2026-07-28).
    // mode=yard is the mosquito boundary: turf plus the landscape beds
    // (owner 2026-08-11).
    const mode = ['lawn', 'yard'].includes(req.body?.mode) ? req.body.mode : 'perimeter';
    const suggestion = await suggestTreatmentZone(req.file.buffer, { mode });
    if (!suggestion) {
      return res.status(422).json({
        error: mode === 'lawn'
          ? 'Could not detect the lawn outline — trace it manually.'
          : mode === 'yard'
            ? 'Could not detect the yard outline — trace it manually.'
            : 'Could not detect the building outline — trace it manually.',
      });
    }
    logger.info(
      `[tech-track] treatment zone suggested service=${svc.id} tech=${req.technicianId} `
      + `points=${suggestion.perimeter.length} pool=${suggestion.includesPoolEnclosure}`
    );
    return res.json({ suggestion });
  } catch (err) {
    logger.error(`[tech-track] treatment zone suggest failed: ${err.message}`);
    return next(err);
  }
});

// GET /api/tech/services/:id/geocode — server-side geocode of the visit's
// stamped/customer address for the treatment-zone mapper. The Geocoding web
// service rejects referer-restricted keys, so once the client key is locked
// to prod origins a browser-side fallback would break; the fallback runs here
// with the server key instead. Only called when the schedule row has no
// coordinates (divergent stamp with no lat/lng).
router.get('/:id/geocode', async (req, res, next) => {
  try {
    if (!featureGates.isEnabled('treatmentZoneMap')) {
      return res.status(404).json({ error: 'Not enabled' });
    }
    const svc = await db('scheduled_services')
      .leftJoin('customers', 'scheduled_services.customer_id', 'customers.id')
      .where('scheduled_services.id', req.params.id)
      .first(
        'scheduled_services.id',
        'scheduled_services.technician_id',
        'scheduled_services.status',
        'scheduled_services.scheduled_date',
        db.raw('COALESCE(scheduled_services.service_address_line1, customers.address_line1) as line1'),
        db.raw('COALESCE(scheduled_services.service_address_city, customers.city) as city'),
        db.raw('COALESCE(scheduled_services.service_address_state, customers.state) as state'),
        db.raw('COALESCE(scheduled_services.service_address_zip, customers.zip) as zip')
      );
    if (!svc) return res.status(404).json({ error: 'Service not found' });
    if (!technicianVisitRowInScope(req, svc)) {
      return res.status(403).json({ error: 'Not assigned to this service' });
    }
    const address = [svc.line1, svc.city, svc.state, svc.zip].filter(Boolean).join(', ');
    if (!address) return res.status(422).json({ error: 'No address on file for this visit' });
    // Shared server geocoder: GOOGLE_API_KEY || GOOGLE_MAPS_API_KEY chain,
    // in-process memo, ZERO_RESULTS caching. (The static-maps key can be
    // API-restricted to Static Maps, so it must not be used for geocoding.)
    const loc = await geocodeAddress(address);
    if (!loc) return res.status(422).json({ error: 'Could not locate this address on the map' });
    return res.json({ lat: loc.lat, lng: loc.lng });
  } catch (err) {
    logger.error(`[tech-track] treatment zone geocode failed: ${err.message}`);
    return next(err);
  }
});

// A picture's address names the visit it was drawn on: one copied from another visit stays out of a technician's answer.
const ownPictures = (req, row) => (isTechnicianRequest(req) ? {
  ...row, ...Object.fromEntries(['snapshot_s3_key', 'mask_s3_key'].map((key) => [key, row[key]?.includes(`/${row.scheduled_service_id}/`) ? row[key] : null])),
} : row);

router.get('/:id/treatment-zone', async (req, res, next) => {
  try {
    // Read stays 200 with enabled:false when the gate is off so the modal
    // can tell the tech BEFORE they trace (the write route 404s regardless).
    if (!featureGates.isEnabled('treatmentZoneMap')) {
      return res.json({ treatmentZone: null, enabled: false });
    }
    if (!(await loadOwnedServiceOr403(req, res))) return undefined;
    const row = await getTreatmentZoneMapForScheduledService(req.params.id);
    if (!row) {
      let reusableOutline = null;
      if (featureGates.outlineReuseLive()) {
        const fullSvc = await db('scheduled_services')
          .where({ id: req.params.id })
          .first('id', 'customer_id', 'property_id', 'service_type', 'service_key_snapshot', 'scheduled_date', 'is_callback', 'service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_state', 'service_address_zip');
        reusableOutline = fullSvc
          ? await require('../services/outline-reuse').findReusablePropertyOutlineSummary({ knex: db, scheduledService: fullSvc })
          : null;
      }
      return res.json({ treatmentZone: null, enabled: true, ...(reusableOutline ? { reusableOutline } : {}) });
    }
    const mine = ownPictures(req, row);
    let snapshotUrl = null;
    if (mine.snapshot_s3_key && config.s3?.bucket) {
      snapshotUrl = await getSignedUrl(s3, new GetObjectCommand({
        Bucket: config.s3.bucket, Key: mine.snapshot_s3_key,
      }), { expiresIn: 3600 });
    }
    return res.json({ treatmentZone: { ...mine, snapshotUrl }, enabled: true });
  } catch (err) {
    logger.error(`[tech-track] treatment zone fetch failed: ${err.message}`);
    return next(err);
  }
});

// ── Field dictation upload (GATE_TECH_DICTATION_UPLOAD) ─────────────────────
// The completion-notes mic uses the browser's SpeechRecognition where it
// exists. Where it does not (iOS home-screen PWA, Firefox) the client records
// with MediaRecorder and POSTs the clip here; the same OpenAI transcriber and
// PAN scrub the call-recording path uses return plain text for the notes box.
// Nothing is persisted — no row, no S3 object, no comms. Raw technician notes
// never reach a customer-facing model (AGENTS.md egress rule): this is
// transcription only, no extraction.
// The accepted containers, the size cap and the multer handling are shared with
// Fast Complete voice fill (services/dictation-upload.js).
// The paid-transcription limiter is one budget shared with server dictation
// (tech-dictation.js): services/dictation-upload.js.
const { dictationAudioUpload, dictationClipType, dictationLimiter } = require('../services/dictation-upload');
const DICTATION_TRANSCRIPTION_PROMPT = `Transcribe a pest control technician's dictated field notes for Waves Pest Control (Southwest Florida): areas treated, pests found, products and application rates, follow-up recommendations. Keep product names, numbers, and units exactly as spoken. Do not summarize or add commentary.`;

function dictationUploadGateOn() {
  return typeof featureGates.gateEnvValue === 'function' && featureGates.gateEnvValue('GATE_TECH_DICTATION_UPLOAD') === true;
}

router.get('/:id/dictation/availability', async (req, res, next) => {
  try {
    if (!dictationUploadGateOn()) return res.json({ available: false });
    if (!(await loadOwnedServiceOr403(req, res))) return undefined;
    return res.json({ available: Boolean(process.env.OPENAI_API_KEY) });
  } catch (err) { return next(err); }
});

// Gate + ownership run BEFORE multer buffers the clip (pre-push P1): an
// unauthorized or gate-off request never costs 15 MB of memory.
router.post('/:id/dictation', async (req, res, next) => {
  try {
    if (!dictationUploadGateOn()) return res.status(404).json({ error: 'Dictation upload is not available' });
    if (!(await loadOwnedServiceOr403(req, res))) return undefined;
    return next();
  } catch (err) { return next(err); }
}, dictationLimiter, dictationAudioUpload(), async (req, res, next) => {
  try {
    if (!req.file || !req.file.buffer?.length) return res.status(400).json({ error: 'No audio provided' });
    const { baseType, filename } = dictationClipType(req.file);
    if (!filename) {
      return res.status(415).json({ error: `Unsupported audio type: ${baseType || 'unknown'}` });
    }

    const { transcribeWithOpenAI, isImplausibleTranscript } = require('../services/call-recording-processor');
    const result = await transcribeWithOpenAI(req.file.buffer, {
      model: process.env.OPENAI_DICTATION_MODEL || 'gpt-transcribe',
      prompt: DICTATION_TRANSCRIPTION_PROMPT,
      laneId: 'tech_dictation',
      mimeType: baseType,
      filename,
    });
    const text = String(result?.text || '').trim();
    // Audit line carries who/what/size only — never the transcript.
    logger.info(`[tech-dictation] service=${req.params.id} tech=${req.technicianId} bytes=${req.file.buffer.length} type=${baseType} ok=${Boolean(result)} chars=${text.length}`);
    if (!result) return res.status(502).json({ error: 'Transcription unavailable — type your notes instead' });
    // Same hallucination guard as call recordings: far more characters than
    // the clip's seconds can hold is a fabricated transcript, not notes. The
    // client reports the recorded duration; unknown → the guard fails open.
    const durationSeconds = Number(req.body?.duration_seconds) || 0;
    if (isImplausibleTranscript(text, durationSeconds)) {
      logger.warn(`[tech-dictation] implausible transcript rejected service=${req.params.id} chars=${text.length} seconds=${durationSeconds}`);
      return res.status(502).json({ error: 'Transcription looked unreliable — try again or type your notes' });
    }
    return res.json({ text });
  } catch (err) { return next(err); }
});

const NOT_DONE_TERMINAL_STATUSES = new Set(['completed', 'cancelled', 'skipped', 'no_show', 'rescheduled']);
const NOT_DONE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function buildNotDoneWhy({ techFirst, svcLabel, customerLabel }) {
  const { breaksAlertRules, cutAtWord } = require('../services/admin-alert-compose');
  const candidate = cutAtWord(
    `${techFirst || 'Tech'} reported ${svcLabel || 'a service'} not done for ${customerLabel || 'a customer'}; visit stays open.`,
    110,
  );
  return breaksAlertRules(candidate)
    ? 'Tech reported an unfinished same-day service; visit stays open for office follow-up.'
    : candidate;
}

function formatNotDoneAlertParts(req, svc) {
  const { dateOnlyStr } = require('../services/same-driveway-siblings');
  const rawReason = typeof req.body?.reason === 'string' ? req.body.reason.replace(/\s+/g, ' ').trim().slice(0, 240) : '';
  const techFirst = String(req.technician?.name || svc.tech_name || '').trim().split(/\s+/)[0] || 'Tech';
  const firstName = String(svc.customer_first_name || '').trim();
  const lastInitial = String(svc.customer_last_name || '').trim();
  const customerLabel = [firstName, lastInitial ? `${lastInitial[0]}.` : ''].filter(Boolean).join(' ') || 'customer';
  const svcLabel = String(svc.service_type || 'service').replace(/\s+Service$/i, '').trim() || 'service';
  const schedDay = dateOnlyStr(svc.scheduled_date) || '';
  const windowTag = String(svc.window_start || '').trim().slice(0, 5);
  const attemptKey = `${schedDay || 'undated'}${windowTag ? `:${windowTag}` : ''}`;
  const link = schedDay
    ? `/admin/dispatch?tab=schedule&date=${schedDay}&appointment=${svc.id}`
    : `/admin/dispatch?tab=schedule&appointment=${svc.id}`;
  const noteSuffix = rawReason ? ` Tech note: ${rawReason}.` : '';
  const detail = `${techFirst} flagged ${svc.service_type || 'service'} as not done today for ${customerLabel}.${noteSuffix} Visit remains open (not cancelled; no customer message sent).`;
  return { rawReason, link, detail, attemptKey, why: buildNotDoneWhy({ techFirst, svcLabel, customerLabel }) };
}

// POST /api/tech/services/:id/not-done-alert — tell office an open visit was not done
// today without cancelling/skipping it (no make-up visit, zero customer comms).
router.post('/:id/not-done-alert', async (req, res, next) => {
  try {
    if (!NOT_DONE_UUID_RE.test(String(req.params.id || ''))) return res.status(404).json({ error: 'Service not found' });
    const svc = await db('scheduled_services')
      .leftJoin('customers', 'customers.id', 'scheduled_services.customer_id')
      .leftJoin('technicians', 'technicians.id', 'scheduled_services.technician_id')
      .where('scheduled_services.id', req.params.id)
      .first(
        'scheduled_services.id', 'scheduled_services.customer_id', 'scheduled_services.technician_id',
        'scheduled_services.status', 'scheduled_services.scheduled_date', 'scheduled_services.window_start', 'scheduled_services.service_type',
        'customers.first_name as customer_first_name', 'customers.last_name as customer_last_name', 'technicians.name as tech_name',
      );
    if (!svc) return res.status(404).json({ error: 'Service not found' });
    if (!ownsTrackedVisit(req, svc)) return res.status(403).json({ error: 'Not assigned to this service' });
    if (NOT_DONE_TERMINAL_STATUSES.has(String(svc.status || ''))) {
      return res.status(409).json({ error: `Cannot flag a ${svc.status} visit as not done` });
    }
    const { rawReason, link, detail, attemptKey, why } = formatNotDoneAlertParts(req, svc);
    const { raiseAdminAlert } = require('../services/admin-alert-compose');
    await raiseAdminAlert('schedule', {
      area: 'Schedule', action: 'follow up on unfinished same-day visit', why,
      severity: 'needs-you', link, subject: { type: 'visit', id: String(svc.id) },
      doneWhen: 'visit_rescheduled_or_resolved', who: 'person',
    }, {
      bell: true, dedupeKey: `tech_not_done_visit:${svc.id}:${attemptKey}`, detail,
      metadata: { scheduledServiceId: svc.id, customerId: svc.customer_id || null, technicianId: req.technicianId || svc.technician_id || null, reason: rawReason || null },
    });
    logger.info(`[tech-track] not-done-alert service=${svc.id} tech=${req.technicianId}`);
    return res.json({ ok: true, notifiedOffice: true, visitStatus: svc.status });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
module.exports.__private = { autoConfirmOutboundReviewBooking, respondToTransitionConflict, guardAdvance, parseEnRoutePhoneLocation };
