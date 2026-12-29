/**
 * Public tracking route — GET /api/public/track/:token.
 *
 * No auth. Token is the only gate; rate-limit mitigates brute force.
 *
 * Response shape mirrors the Phase 1 spec, with the Phase 2 vehicle
 * field populated when track_state === 'en_route' (live tech coords +
 * ETA from tech_status, sourced from Bouncie). meta.pollIntervalSeconds
 * is 30 while en_route so the customer page can refresh ETA/last-seen
 * without socket churn; 0 in every other state.
 *
 * Design notes worth keeping:
 *   - 404 is reserved for token-not-found and expired tokens. Every
 *     other edge case (tech_id null, customer missing lat/lng, window
 *     missing, photos missing) returns a well-shaped response with
 *     nullable fields. TrackPage handles them.
 *   - Address: full property address (line1 + line2 + city/state/zip)
 *     is returned. The customer is viewing their own appointment, so
 *     this is information they already own. Earlier versions returned
 *     only address_line1; full address was re-added so the customer
 *     can confirm we're heading to the right place at a glance.
 *   - Completion summary joins use the scheduled_service_id FK on
 *     service_records (migration 20260427000007). Same canonical path
 *     the tech-track upload route uses — guarantees we surface the
 *     photos that belong to *this* visit, not a different same-day
 *     visit for the same customer.
 *   - Service photos are read-time presigned via PhotoService inside
 *     this trusted token-scoped boundary. We never store presigned
 *     URLs in service_photos.s3_url (they'd expire); s3_key is the
 *     canonical column tech-track.js writes to.
 */
const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const db = require('../models/db');
const { isTrackTokenLive, recipientLinkEligible: recipientLinkEligibleRule } = require('../services/track-token-expiry');
const logger = require('../services/logger');
const { recordPageView, logViewFailure } = require('../services/customer-page-views');
const { resolveTechPhotoUrl } = require('../services/tech-photo');
const { lastVisitTechRelation } = require('../services/last-visit-tech');
const PhotoService = require('../services/photos');
const {
  calculateBoundedTrackingEta,
  finiteNumber,
  techMappingCutoff,
} = require('../services/customer-tracking-eta');
const { resolveFreshTechPosition } = require('../services/tracking-vehicle-location');
const { ensureCustomerGeocoded } = require('../services/geocoder');
const { stampedDivergesSql, stampedLine2Sql } = require('../services/stamped-address');
const { SERVICE_CONTACT_COLUMNS, publicServiceContactNamesOf } = require('../services/customer-contact');
const {
  computeStopsAhead,
  isServiceDateToday,
  isPlacedOrLegacyDateOnly,
} = require('../services/stops-ahead');
const { gateEnvValue, isEnabled, firstStopRunTextLive } = require('../config/feature-gates');
const { customerTrackState } = require('../services/track-transitions');
const { dayOnlyVisit, dayOnlyIds } = require('../services/time-display');
const { atToldStart, toldStarts } = require('../services/scheduling/told-window');
const { propertyStreetLine } = require('../utils/property-display');
const { dateOnlyString } = require('../utils/date-only');

// If tech_status hasn't been pinged in this long, hide coords so the
// customer page shows its no-map reconnecting state instead of a stale dot.
const STALE_VEHICLE_MS = 5 * 60 * 1000;
const TRACK_PUBLIC_GEOCODE_TIMEOUT_MS = 1500;

// Polling cadence for the customer track page while tech is en-route.
// Socket broadcasts handle state transitions; this poll only refreshes
// vehicle coords + ETA between transitions.
const EN_ROUTE_POLL_SECONDS = 30;
// Scheduled-state poll only exists for the stops-away count (GATE_STOPS_AWAY):
// without it the public page would show the initial count forever — it must
// decrement as stops complete and appear once the count drops under the cap,
// including when stopsAhead is currently null. Gate off → 0, byte-for-byte
// today's behavior.
const SCHEDULED_POLL_SECONDS = 60;

// Customer track page TTL — the page gets left open on a phone well past a
// visit window (backgrounded tabs), and 15-minute links 403'd thumbnails on
// re-render. Shared customer-dwell TTL (24h): long enough for any realistic
// session, still bounded if a URL leaks.
const SERVICE_PHOTO_TTL_SECONDS = PhotoService.CUSTOMER_DWELL_TTL_SECONDS;

// Token format: 64-char lowercase hex (matches encode(gen_random_bytes(32), 'hex')).
// A holder's tracker token (64 hex) or a visit text recipient's own (`vr_` + 48 hex, utils/recipient-track-token.js).
const TOKEN_RE = /^(?:[a-f0-9]{64}|vr_[a-f0-9]{48})$/;
const { isRecipientTrackToken } = require('../utils/recipient-track-token');

router.use(rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please try again in a minute.' },
}));

// EVERY route here is keyed by a bearer token, and a knex error message carries its bound values: the first holder
// lookup binds the token itself. The one chokepoint: whatever a handler throws or passes to next() becomes a fresh
// Error carrying only the driver code, so no token reaches the global handler's log through message or stack.
function sanitizedTrackError(err) {
  const code = err && (typeof err.code === 'string' || typeof err.code === 'number') ? err.code : undefined;
  return Object.assign(new Error('track request failed'), { code });
}
function safeRoute(handler) {
  return async function trackRoute(req, res, next) {
    const safeNext = (err) => (err ? next(sanitizedTrackError(err)) : next());
    try {
      await handler(req, res, safeNext);
    } catch (err) {
      safeNext(err);
    }
  };
}

function firstNameOf(fullName) {
  if (!fullName) return null;
  const trimmed = String(fullName).trim();
  if (!trimmed) return null;
  return trimmed.split(/\s+/)[0];
}

// Full names of the configured service-contact slots (tenant, home buyer,
// property manager) for the card's identity block, excluding unconfirmed SMS auto-links.
function serviceContactNamesOf(customerRow) {
  return publicServiceContactNamesOf(customerRow);
}

function composeWindowIso(scheduledDate, windowTime) {
  // scheduled_date is a DATE; window_start/window_end are TIME.
  // Postgres returns scheduled_date as 'YYYY-MM-DD' string or Date; window_time
  // as 'HH:MM:SS'. Compose into a local ISO that the client parses in its TZ.
  if (!scheduledDate) return null;
  const datePart = scheduledDate instanceof Date
    ? scheduledDate.toISOString().slice(0, 10)
    : String(scheduledDate).slice(0, 10);
  if (!windowTime) return null;
  const timePart = String(windowTime).slice(0, 8); // 'HH:MM:SS'
  // Construct as a local-TZ naive ISO — TrackPage localizes on display.
  return `${datePart}T${timePart}`;
}

function durationMinutes(windowStart, windowEnd) {
  if (!windowStart || !windowEnd) return null;
  const [sh, sm] = String(windowStart).split(':').map(Number);
  const [eh, em] = String(windowEnd).split(':').map(Number);
  if ([sh, sm, eh, em].some(Number.isNaN)) return null;
  return (eh * 60 + em) - (sh * 60 + sm);
}

// Recommendation 3 starts with the rain handoff only. This sentence is
// deliberately timeless: a valid tracking link can be reopened long after
// the handoff's original service day.
const CUSTOMER_MOVE_REASONS = Object.freeze({
  weather_rain: 'Rain interrupted the route for this visit.',
});

const OFFICE_VISIT_CHANGES = Object.freeze({
  cancelled: { kind: 'cancelled', nextActor: 'office' },
  no_show: { kind: 'missed', nextActor: 'office' },
});

const RESCHEDULE_LOG_FIELDS = [
  'original_date', 'original_window', 'new_date', 'new_window',
  'reason_code', 'initiated_by', 'notes', 'created_at',
];

function hhmm(value) {
  const match = /^(\d{2}:\d{2})/.exec(String(value || ''));
  return match ? match[1] : null;
}

function handoffReasonCode(row) {
  if (!row) return null;
  return String(row.reason_code === 'customer_pick' ? row.notes : row.reason_code || '').trim() || null;
}

function isCustomerPickLog(row) {
  return Boolean(row && (row.notes === 'customer_pick' || row.reason_code === 'customer_pick'));
}

function sameDate(left, right) {
  const a = dateOnlyString(left);
  const b = dateOnlyString(right);
  return Boolean(a && b && a === b);
}

function sameWindowStart(left, right) {
  const a = hhmm(left);
  const b = hhmm(String(right || '').split('-')[0]);
  return Boolean(a && b && a === b);
}

function laterThan(left, right) {
  const a = new Date(left).getTime();
  const b = new Date(right).getTime();
  return Number.isFinite(a) && Number.isFinite(b) && a >= b;
}

function customerPickResolution(handoff, latest, service) {
  if (!handoff || !latest || !service.window_start) return false;
  if (latest.reason_code !== 'customer_request' || latest.initiated_by !== 'customer_self_serve') return false;
  return laterThan(latest.created_at, handoff.created_at)
    && sameDate(latest.original_date, handoff.new_date)
    && sameDate(latest.new_date, service.scheduled_date)
    && sameWindowStart(service.window_start, latest.new_window);
}

function autoPlacedPick(handoff, latest, service) {
  if (!service.customer_pick_by || !dateOnlyString(service.scheduled_date) || !hhmm(service.window_start)) return false;
  if (latest?.reason_code !== 'auto_dispatch' || latest?.initiated_by !== 'auto_dispatch') return false;
  // The reschedule_log row commits atomically with the replacement slot.
  // last_auto_dispatch_at is separate best-effort bookkeeping and cannot be
  // display authority: a failed stamp must not turn the committed slot into
  // an unrecognized handoff or bypass day-only redaction.
  return laterThan(latest.created_at, handoff.created_at)
    && sameDate(latest.original_date, handoff.new_date)
    && sameDate(latest.new_date, service.scheduled_date)
    && sameWindowStart(service.window_start, latest.new_window);
}

async function autoPlacedDayOnly(service) {
  if (!service?.customer_pick_by || !service.window_start) return false;
  return dayOnlyVisit(db, service);
}

function trackWindow(row, visitChange, officeRebooking = false, dayOnlyAutoPlaced = false) {
  const dayOnlyReplacement = visitChange?.kind === 'customer_pick'
    && visitChange.stage === 'booked'
    && visitChange.current?.date
    && !visitChange.current.windowStart;
  const hideWindow = officeRebooking || dayOnlyAutoPlaced || dayOnlyReplacement;
  return {
    date: !officeRebooking && dayOnlyAutoPlaced ? dateOnlyString(row.scheduled_date) : null,
    start: hideWindow ? null : composeWindowIso(row.scheduled_date, row.window_start),
    end: hideWindow ? null : composeWindowIso(row.scheduled_date, row.window_end),
  };
}

function isUnplacedCustomerPick(row) {
  return Boolean(row.customer_pick_by && !row.window_start);
}

function allowsScheduledRouteTracking(row, customerState) {
  return customerState === 'scheduled'
    && row.status !== 'rescheduled'
    && isPlacedOrLegacyDateOnly(row);
}

function publicTrackState(row) {
  const state = customerTrackState(row);
  const operationalTerminal = ['cancelled', 'skipped', 'no_show', 'completed'].includes(row.status);
  if (operationalTerminal) return state;
  return row.status === 'rescheduled' || isUnplacedCustomerPick(row) ? 'scheduled' : state;
}

function unverifiedUnplacedVisitChange(service) {
  return service.customer_pick_by && !service.window_start
    ? { kind: 'pending_rebook', nextActor: 'office' }
    : null;
}

async function latestRescheduleLog(serviceId, { customerPickOnly = false, failureLabel } = {}) {
  try {
    const query = db('reschedule_log').where({ scheduled_service_id: serviceId });
    if (customerPickOnly) {
      query.where(function customerPickLog() {
        this.where('notes', 'customer_pick').orWhere('reason_code', 'customer_pick');
      });
    } else {
      // Audit-only rows (for example customer_noshow resolution evidence)
      // do not supersede the handoff or a later slot placement. A placement
      // must either be the handoff itself or carry a changed date/window.
      query.where(function placementOrHandoffLog() {
        this.where('notes', 'customer_pick')
          .orWhere('reason_code', 'customer_pick')
          .orWhere(function changedDate() {
            this.whereNotNull('new_date').whereRaw('new_date IS DISTINCT FROM original_date');
          })
          .orWhere(function changedWindow() {
            this.whereNotNull('new_window')
              .whereRaw("new_window IS DISTINCT FROM COALESCE(original_window, '')");
          });
      });
    }
    return await query.orderBy('created_at', 'desc').first(...RESCHEDULE_LOG_FIELDS);
  } catch (err) {
    logger.warn(`[track-public] ${failureLabel} for ${serviceId}: ${err.message}`);
    return null;
  }
}

async function skippedVisitChange(service) {
  let nextVisitDate = null;
  try {
    nextVisitDate = await require('../services/visit-skip').nextPlanVisitDate(
      db,
      service,
      dateOnlyString(service.scheduled_date),
      { requireServiceAndProperty: true },
    );
  } catch (err) {
    logger.warn(`[track-public] next plan visit read failed for ${service.id}: ${err.message}`);
  }
  return {
    kind: 'skipped',
    nextActor: 'none',
    nextVisit: nextVisitDate ? { date: nextVisitDate } : null,
  };
}

function customerPickStage(service, handoff, latest) {
  // A waiting handoff must still be parked on this handoff's placeholder.
  // A later move makes the old handoff stale even if legacy data left the
  // customer_pick_by marker behind.
  const waitingForCustomer = Boolean(service.customer_pick_by && !service.window_start)
    && sameDate(service.scheduled_date, handoff.new_date)
    && isCustomerPickLog(latest)
    && laterThan(latest.created_at, handoff.created_at);
  const customerBooked = customerPickResolution(handoff, latest, service);
  const autoBooked = autoPlacedPick(handoff, latest, service);
  const booked = customerBooked || autoBooked;
  return waitingForCustomer || booked ? { waitingForCustomer, booked, autoBooked } : null;
}

function customerPickVisitChange(service, handoff, reason, stage, hideAutoPlacedHour, now) {
  const { waitingForCustomer, booked } = stage;
  const deadline = service.customer_pick_by ? new Date(service.customer_pick_by) : null;
  return {
    kind: 'customer_pick',
    stage: waitingForCustomer ? 'awaiting_customer' : 'booked',
    nextActor: waitingForCustomer ? 'customer' : 'none',
    reason,
    previous: {
      date: dateOnlyString(handoff.original_date),
      windowStart: hhmm(String(handoff.original_window || '').split('-')[0]),
    },
    // The handoff's parked date is an internal routing placeholder, not a
    // booked customer promise. Return a current slot only after a durable
    // customer selection or Auto-Dispatch placement proves it is real.
    current: booked ? {
      date: dateOnlyString(service.scheduled_date),
      windowStart: hideAutoPlacedHour ? null : hhmm(service.window_start),
    } : null,
    pickBy: deadline && Number.isFinite(deadline.getTime()) ? deadline.toISOString() : null,
    deadlinePassed: Boolean(waitingForCustomer && deadline && deadline.getTime() <= now.getTime()),
    action: waitingForCustomer
      ? { kind: 'portal_visits', href: '/?tab=schedule', label: 'Open Visits' }
      : null,
  };
}

// The tracker token remains read-only authority. A customer-pick handoff may
// point at the authenticated Schedule tab, whose own customer session returns
// the write-capable reschedule link. The track payload never returns or mints
// a reschedule token.
async function buildVisitChange(service, customerState, now = new Date(), { dayOnlyAutoPlaced } = {}) {
  if (service.status === 'skipped') return skippedVisitChange(service);

  // `rescheduled` is the office-owned pending-rebook status. Its persisted
  // date/window are the abandoned slot, not a current booking promise.
  const officeVisitChange = service.status === 'rescheduled'
    ? { kind: 'pending_rebook', nextActor: 'office' }
    : OFFICE_VISIT_CHANGES[customerState] || null;
  if (officeVisitChange || customerState !== 'scheduled') return officeVisitChange;

  const handoff = await latestRescheduleLog(service.id, {
    customerPickOnly: true,
    failureLabel: 'customer-pick read failed',
  });
  if (!handoff) return unverifiedUnplacedVisitChange(service);

  const reasonCode = handoffReasonCode(handoff);
  // The pilot is rain-only. An unrelated Quick Move retains neutral office
  // recovery until its customer copy is explicitly approved.
  if (!CUSTOMER_MOVE_REASONS[reasonCode]) return unverifiedUnplacedVisitChange(service);

  // Most scheduled polls have no rain handoff and stop above. Only a
  // qualifying pilot row pays for this second query, which decides whether
  // the handoff is still current or was resolved/superseded.
  const latest = await latestRescheduleLog(service.id, {
    failureLabel: 'latest customer-pick resolution read failed',
  });
  const stage = customerPickStage(service, handoff, latest);
  if (!stage) return unverifiedUnplacedVisitChange(service);
  const { waitingForCustomer, booked, autoBooked } = stage;

  // A customer-selected hour is an explicit promise and is never hidden.
  // An automatic placement follows the same canonical day-only verdict as
  // every other customer surface. One verdict drives both this nested field
  // and the top-level window (trackWindow), so no alternate field leaks it.
  const hideAutoPlacedHour = autoBooked
    && (dayOnlyAutoPlaced ?? await autoPlacedDayOnly(service));
  return customerPickVisitChange(
    service,
    handoff,
    CUSTOMER_MOVE_REASONS[reasonCode],
    { waitingForCustomer, booked },
    hideAutoPlacedHour,
    now,
  );
}

function isFreshVehicleTimestamp(updatedAt) {
  const updatedMs = new Date(updatedAt).getTime();
  return Number.isFinite(updatedMs) && (Date.now() - updatedMs) <= STALE_VEHICLE_MS;
}

async function withTimeout(promise, timeoutMs, fallbackValue = null) {
  let timeoutId;
  const timeout = new Promise((resolve) => {
    timeoutId = setTimeout(() => resolve(fallbackValue), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timeoutId));
}

// Approximate truck position for the scheduled-state map (GATE_STOPS_AWAY).
// ROUNDED to ~1km (2 decimal places) on purpose: mid-route the truck is
// parked at another customer's home, and precise coords would disclose
// their address. The precise feed (buildVehicle) stays exclusive to the
// en-route state.
async function buildApproxVehicle(row) {
  if (!row?.technician_id) return null;
  try {
    // Cache-only read: the Bouncie fallback inside resolveFreshTechPosition
    // write-through-persists tech_status, and this runs on the scheduled
    // public GET, which is contractually read-only. A stale/missing cache
    // renders no approx marker rather than mutating; the en-route flows
    // and Bouncie pings keep tech_status warm.
    const pos = await resolveFreshTechPosition({
      techId: row.technician_id,
      allowBouncieFallback: false,
      // Same remap cutoff as the precise feed (round-37 P2).
      cachedNotBefore: techMappingCutoff(row.tech_mapping_changed_at),
      logPrefix: 'track-public-approx',
    });
    if (!pos) return null;
    return {
      lat: Math.round(pos.lat * 100) / 100,
      lng: Math.round(pos.lng * 100) / 100,
      lastReportedAt: pos.lastReportedAt || null,
    };
  } catch {
    return null;
  }
}

// `readOnly` (a visit text recipient's link): no write and no paid call. The tracker's own cached position only (no
// Bouncie fetch, which writes tech_status), and the straight-line ETA (no Distance Matrix).
async function buildVehicle(service, { readOnly = false } = {}) {
  // Phase 2: live tech location + ETA from tech_status. Returns null
  // if either the tech's last GPS ping is missing or the property
  // doesn't have a geocode — TrackPage falls back to a no-map en-route
  // card in either case. Never throws — Distance Matrix outages or DB
  // hiccups degrade to null silently.
  if (!service.technician_id) return null;
  if (finiteNumber(service.latitude) == null || finiteNumber(service.longitude) == null) return null;
  // A recipient's truck needs the visit en route by status AND track state (a mixed row is stale), and a known en-route start:
  // without it nothing proves a fix is from THIS drive.
  if (readOnly && (service.status !== 'en_route' || service.track_state !== 'en_route' || !service.en_route_at)) return null;

  const position = await resolveFreshTechPosition({
    techId: service.technician_id,
    // Same remap floor as the SMS ETA path (round-34 P2): a cached tech_status fix
    // reported before the technician's tracker mapping was last edited may be the
    // OLD vehicle's, so the text and the tracking page never show different vehicles.
    cachedNotBefore: techMappingCutoff(service.tech_mapping_changed_at),
    logPrefix: 'track-public',
    // A recipient sees the truck only while the technician's ACTIVE job is exactly THIS visit, decided inside the one SELECT that
    // returns the fix (tech_status.current_job_id = this visit's id): a grouped visit whose focus moved to a sibling, or a tech who
    // has moved on to another stop, shows no truck, whatever this visit's state still says.
    ...(readOnly ? { allowBouncieFallback: false, strict: true, requireCurrentJobIds: [service.id], requireFixAfter: service.en_route_at } : {}),
  });
  if (!position) return null;

  const eta = await calculateBoundedTrackingEta({
    techLat: position.lat,
    techLng: position.lng,
    customerLat: service.latitude,
    customerLng: service.longitude,
    techUpdatedAt: position.lastReportedAt,
    logPrefix: 'track-public',
    ...(readOnly ? { allowProvider: false } : {}),
  });

  return {
    lat: position.lat,
    lng: position.lng,
    lastReportedAt: position.lastReportedAt,
    stale: false,
    source: position.source || null,
    etaMinutes: eta?.minutes ?? null,
    etaSource: eta?.source ?? null,
  };
}

async function ensureEnRouteDestinationGeocoded(service) {
  if (!service || service.track_state !== 'en_route') return service;
  if (finiteNumber(service.latitude) != null && finiteNumber(service.longitude) != null) return service;
  // ensureCustomerGeocoded resolves the PRIMARY address — when the visit's
  // stamped service address diverges from the primary (secondary/rental
  // booking) that would map/ETA the wrong house. No pin beats a wrong pin.
  // A non-divergent stamp (ordinary primary-address phone booking) keeps
  // the fallback: the primary IS the destination (codex round-4 P1).
  if (service.stamped_address_diverges) return service;
  if (!service.customer_id) return service;

  try {
    const geocoded = await withTimeout(
      ensureCustomerGeocoded(service.customer_id),
      TRACK_PUBLIC_GEOCODE_TIMEOUT_MS,
      null
    );
    const lat = finiteNumber(geocoded?.lat);
    const lng = finiteNumber(geocoded?.lng);
    if (lat == null || lng == null) return service;
    return {
      ...service,
      latitude: lat,
      longitude: lng,
    };
  } catch (err) {
    logger.warn(`[track-public] customer geocode fallback failed for ${service.customer_id}: ${err.message}`);
    return service;
  }
}

// Invoice statuses that mean "the office has not sent this yet" — the exact
// set the send paths' finalize CASE flips to 'sent' (invoice.js). A
// backfill review invoice parks in these until the reviewer acts.
const UNSENT_INVOICE_STATUSES = new Set(['draft', 'scheduled', 'sending']);

async function buildSummary(service) {
  // Invoice: linked by scheduled_service_id (added 20260420000002).
  let invoiceToken = null;
  let invoiceStatus = null;
  try {
    const invoice = await db('invoices')
      .where({ scheduled_service_id: service.id })
      .orderBy('created_at', 'desc')
      .first('token', 'payer_id', 'status');
    // Third-party Bill-To: a payer-billed invoice is the payer's to pay — never
    // expose its token / pay page on the homeowner's public tracking link.
    invoiceToken = invoice && !invoice.payer_id ? (invoice.token || null) : null;
    invoiceStatus = invoice ? String(invoice.status || '').toLowerCase() : null;
  } catch (err) {
    logger.warn(`[track-public] invoice lookup failed: ${err.message}`);
  }

  // Service record — direct lookup by scheduled_service_id FK
  // (migration 20260427000007). Same path tech-track.js uses for
  // photo upload, so customer view + tech upload always resolve to
  // the same row even when a customer has two same-day visits.
  let serviceReportToken = null;
  let photos = [];
  let suppressCustomerArtifacts = false;
  // Non-auto_send delivery postures (typed shadow/internal-only and
  // disabled consultations) never hand the customer report artifacts — not
  // even on the token-scoped tracking page. Hoisted: the backfill invoice
  // guard below reads the same parsed notes.
  let trackNotes = {};
  try {
    const record = await db('service_records')
      .where({ scheduled_service_id: service.id })
      .orderBy('created_at', 'desc')
      .first('id', 'report_view_token', 'structured_notes');
    try {
      trackNotes = typeof record?.structured_notes === 'string'
        ? JSON.parse(record.structured_notes)
        : (record?.structured_notes || {});
    } catch { trackNotes = {}; }
    suppressCustomerArtifacts = !!(
      trackNotes.typedReportDelivery && trackNotes.typedReportDelivery !== 'auto_send'
    );
    serviceReportToken = suppressCustomerArtifacts
      ? null
      : (record?.report_view_token || null);
    if (record?.id && !suppressCustomerArtifacts) {
      const photoRows = await db('service_photos')
        .where({ service_record_id: record.id })
        .orderBy('sort_order', 'asc')
        .limit(6)
        .select('s3_key');
      // Presign each photo on read inside this trusted (token-scoped)
      // boundary. tech-track.js writes only to s3_key — s3_url is the
      // legacy column and is null in practice, which is why the
      // customer track page was rendering an empty photo array even
      // for completed visits with photos attached.
      photos = (await Promise.all(photoRows.map(async (p) => {
        if (!p.s3_key) return null;
        try {
          return await PhotoService.getViewUrl(p.s3_key, SERVICE_PHOTO_TTL_SECONDS);
        } catch (err) {
          logger.warn(`[track-public] presign failed for ${p.s3_key}: ${err.message}`);
          return null;
        }
      }))).filter(Boolean);
    }
  } catch (err) {
    logger.warn(`[track-public] service_records lookup failed: ${err.message}`);
  }

  // Backdated quiet closeout (structured_notes.backfill — the durable marker
  // the completion freezes; same read job-costing keys its untrusted-span
  // policy off). Its completion invoice is minted as an UNREVIEWED draft at
  // face value — deposits/prepaid/account credit deliberately unapplied, no
  // pay link ever sent — for the OFFICE to reconcile. A customer reopening
  // an old /track/:token must not find a Pay button on that draft and pay
  // the unreviewed amount before review (Codex P1, PR #2897 fix round 9).
  // Suppressed only while the invoice is still UNSENT (draft/scheduled/
  // mid-send): the moment the reviewer finalizes a send — the send paths
  // flip exactly these statuses to 'sent' (then viewed/overdue/paid) — the
  // normal pay surface resumes here too. Non-backfill visits are untouched:
  // a live completion's fresh draft is intentionally payable (its pay link
  // goes out in the completion SMS).
  if (invoiceToken && trackNotes.backfill === true
    && UNSENT_INVOICE_STATUSES.has(invoiceStatus)) {
    invoiceToken = null;
  }

  // Review request — most recent for this customer. The CTA links the
  // tracked direct-Google redirect (/api/rate/:token/go — the same target
  // every cadence SMS uses since the DIRECT-GO flip), NOT the raw /rate
  // page (review audit 2026-08-07: this CTA was the main rate-page leak).
  // Suppressed for: internal-only completion summaries, customers who
  // already left a Google review, and expired requests — the track link
  // ships in nearly every visit SMS, so a stale ask here outlives the
  // cadence's own hygiene.
  let reviewUrl = null;
  try {
    if (!suppressCustomerArtifacts) {
      const customerFlag = await db('customers')
        .where({ id: service.customer_id })
        .first('has_left_google_review');
      if (customerFlag?.has_left_google_review !== true) {
        // The customer's newest review ASK governs — ASK_TOUCH_SQL (the same
        // predicate the cap/funnel use) keeps private no-link check-ins from
        // surfacing or shadowing the newest real ask (#3286 fold).
        const { ASK_TOUCH_SQL } = require('../services/review-outreach-templates');
        const rr = await db('review_requests')
          .where({ customer_id: service.customer_id })
          .whereRaw(ASK_TOUCH_SQL)
          .orderBy('created_at', 'desc')
          .first('token', 'expires_at', 'rated_at', 'status', 'sms_sent_at', 'sent_at', 'redirected_at');
        const expired = rr?.expires_at && new Date(rr.expires_at) < new Date();
        // A finalized request (feedback submitted — including a detractor's)
        // must not resurface as a Google ask: the old /rate page showed the
        // alreadySubmitted state, and the /go CTA must not bypass that
        // finality (pre-push audit P1; same set review-gate.js enforces).
        const finalized = Boolean(rr?.rated_at)
          || ['submitted', 'reviewed', 'rated'].includes(rr?.status);
        // DELIVERED only (#3286 fold): a pending/deferred row's send still
        // belongs to processScheduled (click, then the SMS sends anyway) and
        // a failed/suppressed row was blocked by policy or consent. A
        // clicked-through row (redirected_at) means they already acted.
        const delivered = (rr?.sms_sent_at != null || rr?.sent_at != null)
          && !['pending', 'deferred', 'failed', 'suppressed'].includes(String(rr?.status || '').toLowerCase());
        if (rr?.token && !expired && !finalized && delivered && rr.redirected_at == null) {
          reviewUrl = `/api/rate/${rr.token}/go`;
        }
      }
    }
  } catch (err) {
    logger.warn(`[track-public] review_request lookup failed: ${err.message}`);
  }

  return {
    serviceReportToken,
    invoiceToken,
    photos,
    reviewUrl,
    completedAt: service.completed_at || null,
  };
}

// Same privacy headers as the other tokenized PII routes (prep-public.js,
// card-public.js): the payload now carries full contact info, so shared
// browser/proxy caches must never retain it past the request.
const PRIVACY_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Robots-Tag': 'noindex, nofollow',
  'Referrer-Policy': 'no-referrer',
};

// What a visit text recipient's tracker link shows (GATE_CALL_GIVEN_VISIT_TEXTS, owner 2026-11-24, "yes he gets it"):
// the map and the arrival of ONE visit, nothing else. A WHITELIST: a key added to the holder payload never reaches the
// recipient until it is listed here. Absent on purpose: the account holder's name and the service contacts' names, the
// street address and unit, the report, invoice, prep and review tokens, photos and the visit summary, the offer and
// referral cards, the reschedule and sign-in actions, the cancellation reason, the next visit of the plan, and every key
// not named below. `scope` tells the page to hide what only the holder sees. After the visit it is the plain
// "complete" state, with the tech and the service name and nothing about the work (no summary, no links).
// The link's lifetime keeps the reachable states to three (recipientTrackLinkOpen in track-token-expiry.js): en route, on
// property (each capped: 3 h from en_route_at, 4 h from arrived_at), and complete for up to 2 hours after the visit. Scheduled,
// cancelled, skipped, parked and rebooking visits answer 404, so the payload has no visitChange, no schedule state and no scheduled poll.

// The listed keys of `obj`, each one present (null when missing): the recipient payload's whitelist, field by field.
function pickOrNull(obj, keys) {
  return Object.fromEntries(keys.map((k) => [k, obj?.[k] ?? null]));
}

function recipientTrackPayload(full) {
  const state = full.state;
  const enRoute = state === 'en_route';
  return {
    scope: 'visit_recipient',
    state,
    tech: full.tech ? { ...pickOrNull(full.tech, ['firstName', 'photoUrl']), yearsWithWaves: null } : null,
    window: full.window ? pickOrNull(full.window, ['date', 'start', 'end']) : null,
    // The pin for the map and the town, not the street.
    property: pickOrNull(full.property, ['lat', 'lng', 'city']),
    service: pickOrNull(full.service, ['type']),
    // Live position and ETA while the tech drives to this visit (vehicle is null in every other state).
    vehicle: enRoute && full.vehicle
      ? { ...pickOrNull(full.vehicle, ['lat', 'lng', 'lastReportedAt', 'etaMinutes', 'etaSource']), stale: full.vehicle.stale === true }
      : null,
    arrivedAt: full.arrivedAt ?? null,
    meta: {
      // The page's poll is the only live update this link has (no socket): quick while the tech is on the way or on site.
      pollIntervalSeconds: enRoute || state === 'on_property' ? EN_ROUTE_POLL_SECONDS : 0,
    },
  };
}

// ONE eligibility rule for a recipient's link, used by the GET and both POSTs AND by the module that resolves the token
// (recipientLinkEligible in track-token-expiry.js): the lifetime and state pair, the visit's expiry, and a row the page can show
// (a parked customer-pick or rebooking row reads scheduled and is out). A link that fails it answers exactly as an unknown token
// does, on every route.
function recipientLinkEligible(row) {
  return Boolean(row) && recipientLinkEligibleRule(row);
}

// What a recipient's link names while the gate is on, the row stands, it is bound to the visit's customer and the person has not
// declined: { visitId, recipientId, customerId }; else null.
function recipientHit(token) {
  return require('../services/call-visit-recipient').visitForTrackToken(token);
}

// The FINAL read of a recipient link names the recipient row in the SAME query that returns the visit: the row the token
// resolved (its id), still carrying THIS token, still on THIS visit, and bound to the visit's CURRENT customer. A row deleted,
// given a new token, moved to another visit or rebound after the permission reads matches nothing, so the link answers as an
// unknown token. `query` reads 'scheduled_services as s' already narrowed to the visit's id.
function withRecipientRow(query, hit, token) {
  return query
    .join('visit_text_recipients as r', function onRecipientRow() {
      this.on('r.scheduled_service_id', '=', 's.id').andOn('r.customer_id', '=', 's.customer_id');
    })
    .where({ 'r.id': hit.recipientId, 'r.track_token': token })
    // A copy of the customer's every-visit list stands only while the visit's current customer lists the number.
    .where(function listedWhenCopied() {
      this.whereNot('r.source', 'customer_reminder_contact').orWhereExists(function stillListed() {
        this.select(db.raw('1')).from('customer_reminder_contacts as l')
          .whereRaw('l.customer_id = s.customer_id AND l.phone_key = r.phone_key');
      });
    })
    // An admin-entered on-site contact link stands only while the visit still has that exact on-site phone.
    .where(function onsiteStillMatches() {
      this.whereNot('r.source', 'admin_onsite_contact').orWhereExists(function stillOnSite() {
        this.select(db.raw('1')).from('visit_onsite_contacts as oc')
          .whereRaw('oc.scheduled_service_id = s.id AND oc.phone_key = r.phone_key');
      });
    })
    // A stop on the customer's list (owner 2026-11-27) closes the link for every row of the number, in this same final read.
    // A stop on the customer's list, or on a record merged into it, after the customer's own last Restart: the same rule
    // the senders use (reminder-stop-sql.js), in this same final read.
    .whereRaw(`NOT ${require('../services/reminder-stop-sql').stoppedSql('s.customer_id', 'r.phone_key')}`);
}

// A resolved recipient link names a visit, a row and a customer; anything less answers as an unknown token.
const recipientHitComplete = (hit) => Boolean(hit && hit.visitId && hit.recipientId && hit.customerId);

// The POSTs read the visit once more for the same rule the GET applies to its own row (recipientLinkEligible), joined to the
// recipient row as it stands now (withRecipientRow).
async function recipientVisitLive(hit, token) {
  if (!recipientHitComplete(hit)) return false;
  try {
    const visit = await withRecipientRow(db('scheduled_services as s').where({ 's.id': hit.visitId }), hit, token)
      .first('s.customer_id', 's.status', 's.track_state', 's.completed_at', 's.en_route_at', 's.arrived_at', 's.track_token_expires_at', 's.customer_pick_by', 's.window_start');
    // The visit must still belong to the customer the row was bound to (a reassigned visit answers like an unknown token).
    return Boolean(visit) && String(visit.customer_id) === String(hit.customerId) && recipientLinkEligible(visit);
  } catch (err) {
    // After the token lookup: an error answers as an unknown token, with a code-only log.
    logger.warn(`[track-public] recipient visit recheck failed (code=${err?.code || 'none'})`);
    return false;
  }
}

// The visit row both token kinds read: the holder's tracker token and a visit text recipient's own.
// `where` is { 's.track_view_token': token } or { 's.id': visitId }; `narrow` adds to the query before it runs (the recipient's
// own row, withRecipientRow).
function readTrackVisit(where, narrow = (query) => query) {
  return narrow(db('scheduled_services as s')
    .leftJoin('customers as c', 's.customer_id', 'c.id')
    .leftJoin('technicians as t', 's.technician_id', 't.id')
    .leftJoin('services as sv', 's.service_id', 'sv.id')
    .where(where))
    .first(
      's.id',
      's.customer_id',
      's.technician_id',
      's.scheduled_date',
      's.window_start',
      's.window_end',
      's.service_type',
      's.status',
      's.track_state',
      's.en_route_at',
      's.arrived_at',
      's.completed_at',
      's.cancelled_at',
      's.cancellation_reason',
      's.customer_pick_by',
      's.recurring_dispatch_due_date',
      's.service_id',
      's.property_id',
      's.is_recurring',
      's.recurring_parent_id',
      's.is_callback',
      's.followup_included',
      's.track_token_expires_at',
      's.prep_token',
      's.prep_sent_at',
      'c.first_name as cust_first_name',
      'c.last_name as cust_last_name',
      // Service-contact slots (unaliased — getServiceContactSlots reads
      // the raw column names) supply the tenant / property-manager names
      // for the identity block. Deliberately NOT selecting c.email or
      // c.phone: contact PII never enters this tokenized payload.
      ...SERVICE_CONTACT_COLUMNS.map((col) => `c.${col}`),
      'c.service_preferences',
      db.raw('COALESCE(s.service_address_line1, c.address_line1) as address_line1'),
      db.raw(`${stampedLine2Sql('s', 'c')} as address_line2`),
      db.raw('COALESCE(s.service_address_city, c.city) as city'),
      db.raw('COALESCE(s.service_address_state, c.state) as state'),
      db.raw('COALESCE(s.service_address_zip, c.zip) as zip'),
      // Stamped visits carry their own coords (property geocode stamped
      // at booking) — read them first. The customer's primary coords are
      // a valid fallback unless the stamp DIVERGES from the primary:
      // every phone booking stamps, including primary-address bookings,
      // so "stamped" alone must not blank the pin (codex round-4 P1).
      db.raw(`COALESCE(s.lat, CASE WHEN NOT ${stampedDivergesSql('s', 'c')} THEN c.latitude END) as latitude`),
      db.raw(`COALESCE(s.lng, CASE WHEN NOT ${stampedDivergesSql('s', 'c')} THEN c.longitude END) as longitude`),
      db.raw(`${stampedDivergesSql('s', 'c')} as stamped_address_diverges`),
      't.name as tech_name',
      't.bouncie_imei_changed_at as tech_mapping_changed_at',
      't.photo_url as tech_photo_url',
      't.photo_s3_key as tech_photo_s3_key',
      // Customer-friendly description from the service library. Used
      // for the "Today's visit" line on the en-route / on-property
      // cards. Null when scheduled_services.service_id is missing
      // (legacy rows) or when description is unset on the service.
      'sv.description as service_description',
      'sv.customer_visible as service_customer_visible'

    );
}

// A visit text recipient's own link (GATE_CALL_GIVEN_VISIT_TEXTS, `vr_` shape): the same visit, a map-only view. Its own
// handler: after the token lookup, ANY failure answers exactly as an unknown token does (a code-only log); only an error on
// the token lookup itself may surface. It never writes, geocodes or calls a paid ETA, and answers the whitelist only.
async function recipientTrackGet(req, res) {
  const notFound = () => res.status(404).json({ error: 'Not found' });
  const hit = await recipientHit(req.params.token);
  if (!recipientHitComplete(hit)) return notFound();
  try {
    // The payload's one read of the visit is joined to the recipient row as it stands now (withRecipientRow).
    const row = await readTrackVisit({ 's.id': hit.visitId }, (query) => withRecipientRow(query, hit, req.params.token));
    // The visit must still belong to the customer the row was bound to, as of THIS read too.
    if (!row || String(row.customer_id) !== String(hit.customerId) || !recipientLinkEligible(row)) return notFound();
    const state = publicTrackState(row);
    // An eligible row is en route, on site or just completed, so it has no visit change (that is only for a scheduled, cancelled,
    // missed, skipped or rebooking visit): the holder's visit-change reads, which answer a fallback on a failed read, never run here.
    // A FAILED tech_status read (strict) throws into the catch below; a read with no usable fix is vehicle null.
    const vehicle = state === 'en_route' ? await buildVehicle(row, { readOnly: true }) : null;
    const photoUrl = row.technician_id
      // strict: a signing failure throws into the catch below (the unknown-token 404), never a fallback photo.
      ? await resolveTechPhotoUrl(row.tech_photo_s3_key, row.tech_photo_url, SERVICE_PHOTO_TTL_SECONDS, { strict: true })
      : null;
    return res.json(recipientTrackPayload({
      state,
      tech: row.technician_id ? { firstName: firstNameOf(row.tech_name), photoUrl } : null,
      window: trackWindow((await atToldStart(db, [row]))[0], null, false, false),
      property: { lat: parseCoord(row.latitude), lng: parseCoord(row.longitude), city: row.city },
      service: { type: row.service_type },
      vehicle,
      arrivedAt: row.arrived_at,
    }));
  } catch (err) {
    logger.warn(`[track-public] recipient read failed (code=${err?.code || 'none'})`);
    return notFound();
  }
}

const parseCoord = (v) => (v != null ? parseFloat(v) : null);

// See the comment at meta.pollIntervalSeconds. A page that lists homes still ahead refreshes after its own visit is done.
function holderPollSeconds(row, customerState, scheduledRouteTracking, homes = []) {
  if (customerState === 'en_route') return EN_ROUTE_POLL_SECONDS;
  const countsStops = scheduledRouteTracking && gateEnvValue('GATE_STOPS_AWAY') && isServiceDateToday(row.scheduled_date);
  const homesAhead = homes.some((h) => ['scheduled', 'en_route', 'on_property'].includes(h.state));
  return countsStops || homesAhead ? SCHEDULED_POLL_SECONDS : 0;
}

// The holder's tracker page (64-hex track_view_token): unchanged from before the visit text recipient's link.
async function holderTrackGet(req, res, next) {
  try {
    let row = await readTrackVisit({ 's.track_view_token': req.params.token });
    if (!row) return res.status(404).json({ error: 'Not found' });
    if (!isTrackTokenLive(row.track_token_expires_at)) {
      return res.status(404).json({ error: 'Not found' });
    }
    const officeRebooking = row.status === 'rescheduled';
    const unplacedCustomerPick = isUnplacedCustomerPick(row);
    const customerState = publicTrackState(row);
    if (!officeRebooking && !unplacedCustomerPick) row = await ensureEnRouteDestinationGeocoded(row);

    // Presign the tech's photo (if S3-managed) inside this trusted
    // track-token boundary. Falls back to row.tech_photo_url for
    // techs whose photo lives at an external URL (e.g., Google
    // Business). Read-time presigning replaces the deleted public
    // proxy from PR #344 (P0 fix per Codex).
    const [techPhotoUrl, techRel] = row.technician_id
      ? await Promise.all([
          resolveTechPhotoUrl(row.tech_photo_s3_key, row.tech_photo_url, SERVICE_PHOTO_TTL_SECONDS),
          lastVisitTechRelation(row),
        ])
      : [null, { sameAsLastVisit: false, isNewTechForCustomer: false }];

    // Terminal OPERATIONAL statuses win over track_state: no_show,
    // cancelled and skipped are admin-dispatch status flips that don't
    // always move the track_state ENUM (several cancellation paths change
    // status without cancelling tracking, and completion tracking is
    // best-effort after commit). Keying the customer-facing state off a
    // stale track_state='en_route' kept streaming live tech GPS until
    // token expiry for a visit that was already cancelled. Everything
    // non-terminal maps 1:1 from the canonical track_state machine.
    // "N stops before yours" (GATE_STOPS_AWAY): bare counts only — never
    // other customers' info. Scheduled state only (the en-route card's
    // "on the way" copy owns later states); fail-soft null otherwise.
    // readOnly: this GET must never write (route contract, AGENTS.md) —
    // a value that isn't yet the durable clamp floor comes back pending
    // and the page acks via POST /:token/stops-ahead, which persists.
    const scheduledRouteTracking = allowsScheduledRouteTracking(row, customerState);
    const stops = scheduledRouteTracking
      ? await computeStopsAhead(db, row.id, { readOnly: true })
      : null;
    const stopsReady = stops && !stops.pending ? stops : null;
    // The row shape is durable: automatic placement keeps customer_pick_by,
    // while a human-selected hour clears it in the move transaction. Judge
    // day-only before the optional narrative-log reads so a failed log lookup
    // cannot expose the automatic hour through the top-level window.
    const dayOnlyAutoPlaced = customerState === 'scheduled' ? await autoPlacedDayOnly(row) : false;
    const visitChange = await buildVisitChange(row, customerState, new Date(), { dayOnlyAutoPlaced });

    const homes = await runHomes(row); // {} = no list
    const response = {
      state: customerState,
      tech: row.technician_id
        ? {
            firstName: firstNameOf(row.tech_name),
            photoUrl: techPhotoUrl,
            yearsWithWaves: null, // no hire_date column on technicians today
            isNewTechForCustomer: techRel.isNewTechForCustomer,
          }
        : null,
      window: trackWindow((await atToldStart(db, [row]))[0], visitChange, officeRebooking, dayOnlyAutoPlaced),
      property: {
        lat: row.latitude != null ? parseFloat(row.latitude) : null,
        lng: row.longitude != null ? parseFloat(row.longitude) : null,
        addressLine1: row.address_line1 || null,
        addressLine2: row.address_line2 || null,
        city: row.city || null,
        state: row.state || null,
        zip: row.zip || null,
      },
      service: {
        type: row.service_type,
        estimatedDurationMin: durationMinutes(row.window_start, row.window_end),
        // Plain-language summary from services.description. Gated on
        // customer_visible so admin-only services (estimates, internal
        // inspections) don't leak their internal copy to the customer
        // page. Null when scheduled_services has no service_id FK
        // (legacy rows) or when the matched service hides itself from
        // customers — the UI hides the line in either case.
        summary: row.service_customer_visible !== false
          ? (row.service_description || null)
          : null,
      },
      // Gate live-vehicle exposure + the 30s poll on the customer-facing
      // state, not raw track_state: a no-show on an already-en_route job
      // leaves track_state='en_route', and keying off it here would keep
      // streaming fresh tech GPS coords and polling until token expiry
      // even though the customer is shown a terminal missed-visit card.
      vehicle: customerState === 'en_route' ? await buildVehicle(row, { readOnly: false }) : null,
      stopsAhead: stopsReady ? stopsReady.stopsAhead : null,
      // True when a count exists but is not yet the durable clamp floor —
      // the page must POST /:token/stops-ahead (the explicit write path)
      // and render from THAT response, keeping this GET read-only.
      stopsAheadPending: !!(stops && stops.pending),
      routeProgress: stopsReady
        ? { yourStop: stopsReady.yourStop, totalStops: stopsReady.totalStops, currentStop: stopsReady.currentStop, atStop: stopsReady.atStop, headingToStop: stopsReady.headingToStop }
        : null,
      // Truck coords only while the tech is MEASURABLY at or driving to a
      // route stop (atStop/headingToStop). Between stops — lunch, office,
      // home — the truck's position is the tech's personal location, not
      // route information, and must not stream (even rounded); the same
      // reasoning that withholds coords before the route starts.
      vehicleApprox: stopsReady && (stopsReady.atStop || stopsReady.headingToStop)
        ? await buildApproxVehicle(row)
        : null,
      summary: customerState === 'complete' ? await buildSummary(row) : null,
      // GATE_DOC_CROSS_SELL: absent keys = no cards (see trackCards).
      ...(customerState === 'complete' ? await trackCards(req.params.token) : {}),
      ...homes,
      cancellation: customerState === 'cancelled'
        ? { reason: row.cancellation_reason || null, cancelledAt: row.cancelled_at }
        : null,
      visitChange,
      arrivedAt: row.arrived_at || null,
      customerFirstName: row.cust_first_name || null,
      // Client identity block for the card (owner 2026-07-13): names,
      // address, and service ONLY — never email/phone. The en-route SMS
      // sends this same tokenized link to the account's service contacts
      // (tenant / home buyer / property manager), so contact PII stays off
      // it entirely; their names render under the account holder's.
      customer: {
        name: [row.cust_first_name, row.cust_last_name].filter(Boolean).join(' ') || null,
        serviceContactNames: serviceContactNamesOf(row),
      },
      prepToken: null,
      meta: {
        // The scheduled poll exists only for the stops-ahead count, which
        // can only render on the visit's ET service date — retained links
        // for rescheduled/far-future visits and stale links past their
        // date must not poll for a count that cannot appear. Same-day
        // rows keep polling even while the count is above the cap (it can
        // drop into range as stops complete).
        pollIntervalSeconds: holderPollSeconds(row, customerState, scheduledRouteTracking, homes.runHomes),
      },
    };

    // Prep-guide link for the pre-visit cards: a project-based token wins
    // (project prep guides are richer), else the visit's own token — but
    // only once prep_sent_at proves a guide email actually went out. The
    // token alone is minted BEFORE the send is confirmed, so an inactive
    // automation or a rejected email leaves a token with no send; exposing
    // it would show prep the customer never received. Visits that never
    // had prep sent stay null — the card renders no link.
    if (row.id) {
      const linkedProject = await db('projects')
        .where({ scheduled_service_id: row.id })
        .whereNotNull('prep_token')
        .whereNotNull('prep_sent_at')
        .orderBy('created_at', 'desc')
        .first('prep_token');
      response.prepToken = linkedProject?.prep_token
        || (row.prep_sent_at ? row.prep_token : null)
        || null;
    }

    return res.json(response);
  } catch (err) {
    return next(err);
  }
}

// One route, two token shapes: a `vr_` token is a visit text recipient's, anything else the holder's.
router.get('/:token', safeRoute(async (req, res, next) => {
  res.set(PRIVACY_HEADERS);
  if (!TOKEN_RE.test(req.params.token || '')) {
    return res.status(404).json({ error: 'Not found' });
  }
  return isRecipientTrackToken(req.params.token) ? recipientTrackGet(req, res) : holderTrackGet(req, res, next);
}));

// Explicit write path for the stops-ahead clamp floor. The GET above is
// contractually read-only, so when it reports stopsAheadPending the page
// calls this POST: it recomputes server-side (the body is ignored — a
// client can never choose its own count) and persists the floor
// atomically before the number is displayed. Same token gate, same
// router-level rate limit, monotone + skip-unchanged writes, so retries
// are harmless. Returns the displayable payload or nulls (generic state).
router.post('/:token/stops-ahead', safeRoute(async (req, res, next) => {
  res.set(PRIVACY_HEADERS);
  if (!TOKEN_RE.test(req.params.token || '')) {
    return res.status(404).json({ error: 'Not found' });
  }
  try {
    const row = await db('scheduled_services as s')
      .where('s.track_view_token', req.params.token)
      .first(
        's.id', 's.status', 's.track_state', 's.track_token_expires_at',
        's.customer_pick_by', 's.recurring_dispatch_due_date', 's.window_start',
      );
    if (!row) {
      // A visit text recipient's link: valid, but the route count is the holder's, so it answers the generic state
      // (the reduced payload never asks for it) and writes nothing.
      return await recipientVisitLive(await recipientHit(req.params.token), req.params.token)
        ? res.json({ stopsAhead: null, routeProgress: null })
        : res.status(404).json({ error: 'Not found' });
    }
    if (!isTrackTokenLive(row.track_token_expires_at)) {
      return res.status(404).json({ error: 'Not found' });
    }
    // Same terminal-status precedence as the GET: only the scheduled
    // customer state carries a planned count.
    const customerState = customerTrackState(row);
    const stops = allowsScheduledRouteTracking(row, customerState)
      ? await computeStopsAhead(db, row.id)
      : null;
    res.json({
      stopsAhead: stops ? stops.stopsAhead : null,
      routeProgress: stops
        ? { yourStop: stops.yourStop, totalStops: stops.totalStops, currentStop: stops.currentStop, atStop: stops.atStop, headingToStop: stops.headingToStop }
        : null,
    });
  } catch (err) {
    next(err);
  }
}));

// Customer-page-view write companion. The GET above is contractually
// read-only (it is also the 30s en-route poll), so the page opens ONE view by
// POSTing here once, on its first successful load, never on polls. Same token
// resolution and expiry fence as the GET (unknown / malformed / expired = the
// same generic 404, no write), same router-level rate limit, body ignored.
// Answers 204 immediately; the insert is fire-and-forget (bots, staff
// browsers and repeat opens inside the dedupe window are skipped by the
// recorder).
router.post('/:token/view', safeRoute(async (req, res) => {
  res.set(PRIVACY_HEADERS);
  if (!TOKEN_RE.test(req.params.token || '')) {
    return res.status(404).json({ error: 'Not found' });
  }
  try {
    const row = await db('scheduled_services as s')
      .where('s.track_view_token', req.params.token)
      .first('s.id', 's.customer_id', 's.track_token_expires_at');
    if (!row) {
      // A visit text recipient's link: the view counts as no customer's page view (it is not the account holder's),
      // so it records nothing; a valid link answers the same 204.
      return await recipientVisitLive(await recipientHit(req.params.token), req.params.token)
        ? res.status(204).end()
        : res.status(404).json({ error: 'Not found' });
    }
    if (!isTrackTokenLive(row.track_token_expires_at)) {
      return res.status(404).json({ error: 'Not found' });
    }
    void recordPageView({
      req, page: 'track', customerId: row.customer_id, subjectType: 'scheduled_service', subjectId: row.id,
    });
    return res.status(204).end();
  } catch (err) {
    // Never forward the raw error: Knex text can carry the bound
    // track_view_token and the global handler logs err.message/stack.
    // Code-only log; the beacon is best-effort telemetry, so answer 204.
    logViewFailure('lookup', 'track', 'scheduled_service', err);
    return res.status(204).end();
  }
}));

// ── Add-a-service + referral cards (GATE_DOC_CROSS_SELL, owner 2026-11-21) ──
// On a COMPLETED visit's tracker. Each card is a link into the Waves app;
// this router has no card tap route (services/app-link-cards.js). The track
// link also goes to the account's service contacts (tenant, home buyer,
// property manager — see the identity block above), so the cards show only
// on an account whose links go to the account holder alone: no service
// contact on the account and no third-party payer on the job, the visit's
// invoice or the account. A display rule: the app's sign-in decides who may
// act.

// Does any invoice of the visit bill a third party? An invoice can do that
// by itself, with no payer on the job or the account (buildSummary hides
// the pay link for the same reason). Any invoice of this visit counts, by
// either link an invoice carries: the job, or ANY service record of the job
// (a visit can have more than one).
async function visitInvoiceBillsThirdParty(database, visitId, recordIds) {
  const payerInvoice = await database('invoices')
    .where((q) => {
      q.where({ scheduled_service_id: visitId });
      if (recordIds.length) q.orWhereIn('service_record_id', recordIds);
    })
    .whereNotNull('payer_id')
    .first('id');
  return Boolean(payerInvoice);
}

// → the customer id when the token's visit may show the cards, else null.
async function trackCardCustomerId(token) {
  if (!isEnabled('docCrossSell') || !TOKEN_RE.test(token || '')) return null;
  const row = await db('scheduled_services as s')
    .leftJoin('customers as c', 's.customer_id', 'c.id')
    .where('s.track_view_token', token)
    .first(
      's.id', 's.customer_id', 's.status', 's.track_token_expires_at', 's.is_callback',
      's.payer_id as job_payer_id', 'c.payer_id as customer_payer_id',
      'c.active as customer_active', 'c.deleted_at as customer_deleted_at',
      ...SERVICE_CONTACT_COLUMNS.map((col) => `c.${col}`),
      'c.service_preferences',
    );
  if (!row?.customer_id || !isTrackTokenLive(row.track_token_expires_at)) return null;
  // The cards live only as long as the link does (it expires a day after the
  // visit's window). isTrackTokenLive reads a link with no expiry on record
  // as live for good, so such a link carries no cards (owner 2026-11-22,
  // "week": no card on a link months later).
  if (!row.track_token_expires_at) return null;
  if (row.status !== 'completed') return null;
  const { linkReachesOnlyAccountHolder, appOpensForCustomer } = require('../services/app-link-cards');
  // A customer who has since cancelled: the app would not open the cards' tabs.
  if (!appOpensForCustomer(row)) return null;
  if (!linkReachesOnlyAccountHolder(row, [row.job_payer_id, row.customer_payer_id])) return null;
  const records = await db('service_records')
    .where({ scheduled_service_id: row.id })
    .select('id', 'is_callback');
  if (await visitInvoiceBillsThirdParty(db, row.id, records.map((r) => r.id))) return null;
  // A complaint-driven visit gets neither card (owner 2026-08-30, the
  // report's rule): no upsell and no referral ask after a callback. The
  // flag sits on the job and on the service records (any of them); a
  // completed visit can have no service record.
  const { reserviceReportCopyGateOn } = require('../services/service-report/reservice-report');
  const callback = row.is_callback === true || records.some((r) => r.is_callback === true);
  if (reserviceReportCopyGateOn() && callback) return null;
  return row.customer_id;
}

// ── The run's homes (GATE_FIRST_STOP_RUN_TEXT, owner 2026-12-24) ──
// One on-the-way text goes out for a customer's homes back to back (services/first-stop-run.js), so the page it links
// to lists that day's homes. Same audience rule as the cards above, inside loadRun: no list on an account whose links
// also reach a service contact or a third-party payer. Holder payload only (recipientTrackPayload is a whitelist),
// only on the visit's own day. Street, service, start and state: no ids, tokens, notes or codes.
// Best-effort: any failure renders the tracker without the list.
async function runHomes(row) {
  if (!firstStopRunTextLive() || !row.property_id || !isServiceDateToday(row.scheduled_date)) return {};
  try {
    const run = await require('../services/first-stop-run').loadRun(db, row.id, 'en_route');
    if (!run || !run.stops.some((s) => String(s.property_id) !== String(row.property_id))) return {};
    const dayOnly = await dayOnlyIds(db, run.stops);
    const told = await toldStarts(db, run.stops.map((s) => ({ ...s, scheduled_date: s.day })));
    return {
      runHomes: run.stops.map((s) => ({
        address: propertyStreetLine(s),
        service: s.service_type || null,
        windowStart: dayOnly.has(String(s.id)) ? null : composeWindowIso(s.day, told.get(String(s.id)) || s.window_start),
        state: publicTrackState(s),
      })),
    };
  } catch (err) {
    logger.warn(`[track-public] run homes suppressed (code=${err?.code || 'none'})`);
    return {};
  }
}

// Best-effort: any failure renders the tracker without the cards.
async function trackCards(token) {
  try {
    const customerId = await trackCardCustomerId(token);
    if (!customerId) return {};
    return await require('../services/app-link-cards').appLinkCardsForCustomer(customerId);
  } catch (err) {
    logger.warn(`[track-public] cards suppressed (code=${err?.code || 'none'})`);
    return {};
  }
}

router._test = {
  isFreshVehicleTimestamp,
  ensureEnRouteDestinationGeocoded,
  buildSummary,
  buildVehicle,
  buildApproxVehicle,
  buildVisitChange,
  handoffReasonCode,
  autoPlacedDayOnly,
  trackWindow,
  allowsScheduledRouteTracking,
  publicTrackState,
  trackCards,
  runHomes,
  recipientTrackPayload,
};

module.exports = router;
