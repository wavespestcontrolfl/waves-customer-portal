const { moveLockOptions } = require('../services/auto-dispatch/staff-edit-lock');
const { sanitizeTechCompletionPayload } = require('../services/tech-response-filter');
const {
  completeScheduledService,
  serviceDateOnly,
  BACKFILL_MAX_TIME_ON_SITE_MINUTES,
  BACKFILL_RECORD_END_FIELDS,
  syncLinkedJobTimer,
  adjustedCompletionEndInstant,
  REENTRY_EDIT_MAX_MINUTES,
  parseJsonObject,
  completionAllowsTechnicianPestRating,
  completionOwnershipError,
  techTipsGateOn,
  backfillCompletionPlan,
  isPestStockAdvisoryCompletion,
  isLawnTsStockAdvisoryCompletion,
} = require('../services/complete-scheduled-service');
const { COMPLETION_ACCESS_CODE_RE } = require('../services/completion-access-code');
const express = require('express');
const crypto = require('crypto');
// The occurrence fields a manual no-show's reschedule_log freezes (missed-appointment onSkip).
const NO_SHOW_OCCURRENCE_FIELDS = ['scheduled_date', 'window_start', 'window_end', 'service_type', 'service_id', 'property_id'];
const router = express.Router();
const db = require('../models/db');
const visitHold = require('../services/visit-hold');
const { techMoveRefusal, moveRefusalBody } = require('../services/scheduling/tech-move-permission');
const { applyAssignable } = require('../services/technician-eligibility');
const { seriesNoticeNameVars } = require('../services/placement-service-name');
const { adminAuthenticate, requireTechOrAdmin, requireAdmin } = require('../middleware/admin-auth');
const {
  isTechnicianRequest,
  technicianCurrentVisitFilter,
  lockOwnedLiveVisit,
  technicianVisitRowInScope,
  technicianMayReadVisitAccessCodes,
  loadActiveHomesByCustomerIds,
  loadTechPrimaryAccessIds,
  recheckTechFeedAccessRows,
  collectStoredAccessCodes,
  redactFreeTextAccessCodes,
  stripAccessCodePrefs,
} = require('../services/technician-visit-scope');
const { lockOwnCustomer, ownCustomerOnly, visitBusy } = require('../services/technician-visit-scope');
const { mapForCaller, savedMapNames } = require('../services/customers/tech-customer-map');

const DISPATCH_PREF_ALERT_FIELDS = [
  ['neighborhood_gate_code', (v) => `Gate: ${v}`],
  ['property_gate_code', (v) => `Yard gate: ${v}`],
  ['garage_code', (v) => `Garage: ${v}`],
  ['lockbox_code', (v) => `Lockbox: ${v}`],
  ['pets_secured_plan', (v) => `Pet plan: ${v}`],
  ['access_notes', (v) => v],
  ['side_gate_access', (v) => `Side gate: ${v}`],
  ['parking_notes', (v) => `Parking: ${v}`],
  ['special_instructions', (v) => v],
];

function buildDispatchPropertyAlerts(prefs, rawNotes, { redactNotes = false, knownCodes = null } = {}) {
  const alerts = [];
  if (prefs) {
    for (const [key, fmt] of DISPATCH_PREF_ALERT_FIELDS) {
      if (prefs[key]) alerts.push(fmt(prefs[key]));
    }
    if (prefs.pet_count > 0 || prefs.pet_details) {
      alerts.push(`🐾 ${prefs.pet_details || `${prefs.pet_count} pet(s)`}`);
    }
    if (prefs.chemical_sensitivities) {
      alerts.push(`⚠️ Chemical sensitivity: ${prefs.chemical_sensitivity_details || 'yes'}`);
    }
    const mowingAlert = mowingAlertText(prefs);
    if (mowingAlert) alerts.push(mowingAlert);
  }
  const cleaned = stripSchedulerAuditText(rawNotes);
  const displayNotes = redactNotes ? redactFreeTextAccessCodes(cleaned, knownCodes) : cleaned;
  if (displayNotes) alerts.push(displayNotes);
  return alerts;
}

const techCancel = require('../services/tech-cancel-visit');
const techSeries = require('../services/tech-move-series');
const smsTemplatesRouter = require('./admin-sms-templates');
const logger = require('../services/logger');
const { VISIT_NO_CUSTOMER_CODE, VISIT_NO_CUSTOMER_MESSAGE } = require('../services/invoice-helpers');
const { closeoutStock } = require('../services/truck-limits');

const { etDateString, addETDays, parseETDateTime, validScheduleDate, validCalendarDate, dateOnlyString } = require('../utils/datetime-et');
const { arrivalWindowRange, formatSmsTimeRange } = require('../utils/sms-time-format');
const trackTransitions = require('../services/track-transitions');
const { resolveTechPhotoUrl } = require('../services/tech-photo');
const { stampedDivergesSql, stampedLine2Sql } = require('../services/stamped-address');
const { previewText, stripSchedulerAuditText } = require('../utils/visit-notes');
const { mowingAlertText } = require('../utils/mowing-schedule');
const { runBoundedPool, effectivePoolConcurrency } = require('../utils/bounded-pool');
const {
  loadDispatchDayBatches,
  makeMemoizedProfileResolver,
  resolveDispatchAutopay,
} = require('../services/scheduling/dispatch-day-batches');
const CompletionRecap = require('../services/completion-recap');
const { buildRecapVisitContext } = require('../services/recap-visit-context');
const CompletionAttempts = require('../services/completion-attempts');
const PropertyZones = require('../services/property-zones');
const TermiteStations = require('../services/termite-stations');
const { saveStationMap, sendStationMapRefusal } = require('../services/station-map-save');
const { keepStations } = require('../services/visit-capture');
const { resolveZoneRowsImageDrift } = require('../services/service-report/zone-drift');

const { assignDispatchJob, emitDispatchJobUpdate, flushDispatchQualityDates } = require('../services/dispatch-assignment');
const { detectServiceLine, getAdvisoryDefaults, SERVICE_LINE_IDS } = require('../services/service-report/service-line-configs');

const { loadActivityRatingSettings, activityRatingAllowed, ACTIVITY_SCALE_LABELS } = require('../services/technician-activity-rating');
const { customerHasPriorVisitOnLine } = require('../services/visit-history/performed-visits');

const { roachTipKey } = require('../services/roach-kind');
const { TIPS, tipsForVisit, registryLineFor, lawnFindingsFromAssessment, lawnFindingsFromRun } = require('../services/service-report/tip-library');
const { loadTechTipYard } = require('../services/service-report/tech-tip-yard');

const {
  IRRIGATION_SIZING_FIELDS,
  RAIN_SENSOR_CONFIRMED_FIELD,
  parseConfirmedFields,
} = require('../services/irrigation-schedule-confirmation');

const {
  REENTRY_SEND_LOCK_CLASS,
  REENTRY_SEND_SEAL_KEY,
  REENTRY_SEND_SEAL_TTL_MS,
} = require('../services/service-report/email-delivery');

const { previewTreeShrubAssessment, treeShrubReviewSignature, treeShrubPhotosHash } = require('../services/tree-shrub-assessment');
const {
  resolveCompletionProfileForScheduledService,
  resolveCompletionProfileForServiceId,
  resolveCompletionDeliveryPosture,
} = require('../services/service-completion-profiles');
const ActivityIndicators = require('../services/service-report/activity-indicators');
const { gateEnvValue } = require('../config/feature-gates');
const { lawnFastCompleteLive, reserviceAsksLive } = require('../config/feature-gates');
const { addressKey } = require('../services/customer-properties');
const { resolveSeriesTextRelease, COALESCE_SURFACES: SERIES_TEXT_COALESCE_SURFACES, SERIES_TEXT_HOLD_MS, SERIES_TEXT_HELD_WINDOW_MS } = require('../services/series-move-text-coalesce');

// The follow-up override chain (German knockdown windows, two-treatment
// package rules, species gating) lives in ONE place — the obligation module
// — shared by /complete, /schedule-followup, and the shared status writer's
// cancellation re-park hook. Route-local copies drifted (Codex r1–r2 on
// PR #3091 found four leak shapes between them).
const { bookCompletionFollowup } = require('../services/completion-followup-booking');

const { buildPrepaidSeriesContext } = require('../services/prepaid-series');

const {
  recordTrackTransitionFailure,
  recordTrackTransitionResultFailure,
} = require('../services/track-transition-alerts');
const { loadGpsOnSiteMinutes, resolveVisitTimeOnSite } = require('../services/visit-time-on-site');
const { finiteDate, positiveNumber, buildOnSiteLifecycleUpdates, buildCompletionLifecycleUpdates } = require('../utils/service-duration-capture');

// Haversine ETA for the dispatch board tech cards. Returns a whole
// number of minutes, or null when any input is missing or the tech is
// not en route/driving. Internal tool — directional accuracy is enough
// (±25%); avoid Distance Matrix calls on every poll/ping. Road factor
// 1.4× at 30 mph average matches the haversine fallback in
// services/bouncie.js. Floors to 1 min so a tech 100 ft away doesn't
// render "0 min" while still moving.
function computeTechEta(techRow, jobCoords) {
  if (!techRow || !jobCoords) return null;
  if (techRow.status !== 'en_route' && techRow.status !== 'driving') return null;
  const fromLat = techRow.lat == null ? null : Number(techRow.lat);
  const fromLng = techRow.lng == null ? null : Number(techRow.lng);
  const toLat = jobCoords.lat == null ? null : Number(jobCoords.lat);
  const toLng = jobCoords.lng == null ? null : Number(jobCoords.lng);
  if ([fromLat, fromLng, toLat, toLng].some((v) => v == null || Number.isNaN(v))) return null;
  const R = 3959;
  const dLat = (toLat - fromLat) * Math.PI / 180;
  const dLng = (toLng - fromLng) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(fromLat * Math.PI / 180) * Math.cos(toLat * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  const distMi = R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)) * 1.4;
  return Math.max(1, Math.round((distMi / 30) * 60));
}

function oneTapCompletionSubmitEnabled() {
  return ['1', 'true', 'yes', 'on'].includes(String(process.env.ONE_TAP_COMPLETION_SUBMIT_ENABLED || '').trim().toLowerCase());
}

async function renderRequiredTemplate(templateKey, vars, context = {}) {
  try {
    if (typeof smsTemplatesRouter.getTemplate === 'function') {
      const body = await smsTemplatesRouter.getTemplate(templateKey, vars, context);
      if (body) return body;
    }
  } catch (err) {
    throw new Error(`SMS template ${templateKey} could not be rendered: ${err.message}`);
  }
  throw new Error(`SMS template ${templateKey} is missing or inactive`);
}

// Validation/shape plan for the after-the-fact edit (PATCH /:serviceId/
// time-on-site): the forgotten-closeout fix's second leg, correcting a row
// that already completed with an inflated duration. Only completed rows
// qualify — open rows get their correction at close-out (live override or
// backfill). newEnd reuses adjustedCompletionEndInstant: end stamps are
// rewritten only when a real row-backed start exists and start + minutes is
// not in the future; a backfilled row with stripped stamps (or no start)
// gets duration columns + structured_notes only — never fabricated
// timestamps. Pure for testability (_test).
function timeOnSiteEditPlan({ minutes, service = {}, structuredNotes = {}, now = new Date() } = {}) {
  const rounded = Math.round(Number(minutes));
  if (!Number.isFinite(rounded) || rounded < 1 || rounded > BACKFILL_MAX_TIME_ON_SITE_MINUTES) {
    return {
      status: 400,
      error: {
        error: `Time on site must be between 1 and ${BACKFILL_MAX_TIME_ON_SITE_MINUTES} minutes`,
        code: 'time_on_site_invalid',
      },
    };
  }
  if (service.status !== 'completed') {
    return {
      status: 409,
      error: {
        error: 'Time on site can only be edited on a completed visit — close the visit out first',
        code: 'service_not_completed',
      },
    };
  }
  return {
    minutes: rounded,
    newEnd: adjustedCompletionEndInstant(service, rounded, now),
    isBackfillRecord: structuredNotes.backfill === true,
  };
}

// Inside a correction, on the locked visit: it is still this technician's.
function assertStillTheirVisit(req, row) {
  if (row && technicianVisitRowInScope(req, row)) return;
  throw Object.assign(new Error('Not assigned to this service'), { statusCode: 403, code: 'service_not_assigned', isOperational: true });
}

function reentryEditPlan({ exteriorMinutes, interiorMinutes, service = {} } = {}) {
  const invalid = {
    status: 400,
    error: {
      error: `Re-entry minutes must be between 0 and ${REENTRY_EDIT_MAX_MINUTES}`,
      code: 'reentry_invalid',
    },
  };
  const parseSide = (value) => {
    if (value === undefined || value === null || value === '') return undefined;
    const rounded = Math.round(Number(value));
    return Number.isFinite(rounded) && rounded >= 0 && rounded <= REENTRY_EDIT_MAX_MINUTES
      ? rounded
      : NaN;
  };
  const exterior = parseSide(exteriorMinutes);
  const interior = parseSide(interiorMinutes);
  if (Number.isNaN(exterior) || Number.isNaN(interior)) return invalid;
  if (exterior === undefined && interior === undefined) return invalid;
  if (service.status !== 'completed') {
    return {
      status: 409,
      error: {
        error: 'Re-entry can only be edited on a completed visit — close the visit out first',
        code: 'service_not_completed',
      },
    };
  }
  return { exterior, interior };
}

function technicianPestRatingAllowedForService({ completionProfile = null, settings = null, serviceLine = null } = {}) {
  const deliveryPosture = resolveCompletionDeliveryPosture({
    typedFindingsType: completionProfile?.findingsType || null,
    completionMode: completionProfile?.completionMode || null,
    profileDeliveryMode: completionProfile?.deliveryMode || null,
  });
  return completionAllowsTechnicianPestRating({
    typedFindingsType: completionProfile?.findingsType || null,
    isInternalOnlyCompletion: deliveryPosture.isInternalOnly,
  }) && activityRatingAllowed({ settings, serviceLine });
}

router.use(adminAuthenticate, requireTechOrAdmin);
// Every /:serviceId route is pinned to the technician's own visit here, once,
// before the handler (codex #5568 r2/r3 P1). The canonical row predicate
// (technicianVisitRowInScope: assigned to the caller, not a dead status, inside
// the 7-day window) decides; the ONE carve-out is PUT /:serviceId/status, whose
// own terminal-transition logic must still see a same-status retry on a
// cancelled/skipped/no_show row (allowTerminal, codex #4673 r3 P1) — there only
// assignment + window are checked. A missing row is 404; an existing visit
// that is not the caller's answers this router's documented 403
// service_not_assigned. Admins pass.
router.param('serviceId', async (req, res, next, serviceId) => {
  try {
    if (!isTechnicianRequest(req)) return next();
    const { techAccessCutoff } = require('../services/technician-visit-scope');
    const { dateOnly } = require('../services/visit-groups');
    const row = await db('scheduled_services')
      .where('scheduled_services.id', serviceId)
      .first('scheduled_services.id', 'scheduled_services.technician_id', 'scheduled_services.scheduled_date', 'scheduled_services.status');
    if (!row) return res.status(404).json({ error: 'Service not found' });
    // Sent again after its answer was lost, a cancel finds the visit already cancelled.
    const statusRetry = /^(PUT \/[^/]+\/status|POST \/[^/]+\/cancel-together)\/?$/.test(`${req.method} ${req.path}`);
    const assigned = statusRetry
      ? String(row.technician_id || '') === String(req.technicianId || '') && dateOnly(row.scheduled_date) >= techAccessCutoff()
      : technicianVisitRowInScope(req, row);
    if (!assigned) return res.status(403).json({ error: 'Not assigned to this service', code: 'service_not_assigned' });
    return next();
  } catch (err) { return next(err); }
});

// GET /api/admin/dispatch/:serviceId/tech-rating-allowed
// Tech-readable boolean reflecting whether the rating picker should be
// shown for THIS specific scheduled service. Returns `{ allowed: bool }`.
//
// Single source of truth: the server applies the same gates the
// completion handler would apply on write — (a) rating entry switched on
// in the saved settings, (b) service_line resolved via the
// SAME `detectServiceLine` classifier the completion path uses, against
// the saved service-line allow-list. The client previously
// gated locally with `detectServiceCategory`, but that classifier maps
// rodent labels to `pest` while the backend records them as `rodent` —
// resulting in a picker that shows up only to have its data silently
// dropped on completion. Computing the result per-service on the server
// keeps the UI and the write path in agreement.
//
// `firstVisit` (owner ruling 2026-09-24): true when the customer has no
// completed, customer-visible service record on this service line yet —
// the picker then starts at 5 and the tech lowers it if they saw less.
// Only computed when the picker is allowed, and only for the assigned
// tech or an admin (it reads the customer's visit history) — anyone else
// gets `false` and an empty picker, same as before this ruling.
//
// 404 on unknown service; admin-dispatch's existing requireTechOrAdmin
// gate covers auth.
router.get('/:serviceId/tech-rating-allowed', async (req, res, next) => {
  try {
    const svc = await db('scheduled_services')
      .where({ id: req.params.serviceId })
      .first('id', 'service_id', 'service_type', 'customer_id', 'technician_id');
    if (!svc) {
      return res.status(404).json({ error: 'Service not found' });
    }
    const [settings, completionProfile] = await Promise.all([
      loadActivityRatingSettings(db),
      resolveCompletionProfileForScheduledService(svc),
    ]);
    const serviceLine = detectServiceLine(svc.service_type);
    const allowed = technicianPestRatingAllowedForService({
      completionProfile,
      settings,
      serviceLine,
    });
    const mayReadHistory = !completionOwnershipError({
      role: req.techRole,
      actorTechnicianId: req.technicianId,
      assignedTechnicianId: svc.technician_id,
    });
    const firstVisit = allowed && mayReadHistory
      ? !(await customerHasPriorVisitOnLine(db, { customerId: svc.customer_id, serviceLine }))
      : false;
    // The picker caption names what each tap means.
    res.json({ allowed, firstVisit, scaleLabels: allowed ? ACTIVITY_SCALE_LABELS : null });
  } catch (err) { next(err); }
});

// "Irrigation on file" for the portal tip = the customer has entered any of
// the settings the tip asks for. Empty strings, empty arrays and nulls
// don't count; the irrigation_system flag never does.
const IRRIGATION_ON_FILE_CONFIRMED = new Set([...IRRIGATION_SIZING_FIELDS, RAIN_SENSOR_CONFIRMED_FIELD]);
function irrigationSettingsOnFile(prefs) {
  if (!prefs) return false;
  const present = (v) => v != null && v !== '' && !(Array.isArray(v) && v.length === 0);
  // rain_sensor defaults to false on every row (20260401000084), so only an
  // explicit true is customer-entered. The confirmation ledger is shared
  // with turf-profile entries (turf_grass / turf_county) that say nothing
  // about a watering schedule — only the irrigation sizing fields and the
  // rain sensor count as an explicit save.
  return [...IRRIGATION_SIZING_FIELDS, 'irrigation_zones']
    .some((key) => present(prefs[key]))
    || prefs.rain_sensor === true
    || parseConfirmedFields(prefs.irrigation_confirmed_fields).some((f) => IRRIGATION_ON_FILE_CONFIRMED.has(f));
}

const PREVIOUS_RECOMMENDATION_VISIT_LIMIT = 3;
const PREVIOUS_RECOMMENDATION_ITEM_LIMIT = 12;
const PREVIOUS_RECOMMENDATION_SCAN_LIMIT = 500;
const RECOMMENDATION_FIELD_PATTERN = /(^|_)(?:recommendation|recommendations|recommended)(?:_|$)/i;
// Governed rodent options include no-action and already-completed states.
// Neither is a recommendation to carry into a later visit.
const NEGATIVE_RECOMMENDATION_PATTERN = /^(?:no|false|none|not recommended|no action needed|no follow-up needed|not needed at this time|no service needed at this time|completed previously)$/i;

function recommendationTextValues(value) {
  const values = Array.isArray(value) ? value : [value];
  return values
    .filter((item) => typeof item === 'string' || typeof item === 'number')
    .map((item) => String(item).replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

function frozenRecommendationTexts(finding = {}) {
  const rawValues = recommendationTextValues(finding.value);
  if (rawValues.some((value) => NEGATIVE_RECOMMENDATION_PATTERN.test(value))) return [];
  const parts = recommendationTextValues(finding.customerValueParts);
  return parts.length ? parts : recommendationTextValues(finding.customerValueLabel);
}

function legacyRecommendationTexts(values, frozenKeys) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) return [];
  const texts = [];
  for (const [key, value] of Object.entries(values)) {
    if (frozenKeys.has(key) || !RECOMMENDATION_FIELD_PATTERN.test(key)) continue;
    for (const raw of recommendationTextValues(value)) {
      if (NEGATIVE_RECOMMENDATION_PATTERN.test(raw)) continue;
      const mapped = ActivityIndicators.customerLabelForValue(key, raw);
      texts.push(mapped === raw && /^(?:yes|true)$/i.test(raw)
        ? `${ActivityIndicators.customerLabelForField(key)}: ${raw}`
        : mapped);
    }
  }
  return texts;
}

function recommendationTextsFromSnapshot(snapshot = null) {
  const texts = recommendationTextValues(snapshot?.nextStepChips)
    .filter((text) => !NEGATIVE_RECOMMENDATION_PATTERN.test(text));
  const frozenKeys = new Set();
  const findings = Array.isArray(snapshot?.findings) ? snapshot.findings : [];
  for (const finding of findings) {
    const key = String(finding?.fieldKey || '');
    if (!RECOMMENDATION_FIELD_PATTERN.test(key)) continue;
    const frozenTexts = frozenRecommendationTexts(finding);
    // Current snapshots freeze the exact customer copy in findings. Raw
    // value reconstruction remains only when the legacy finding omitted it.
    if (!frozenTexts.length) continue;
    frozenKeys.add(key);
    texts.push(...frozenTexts);
  }
  return texts.concat(legacyRecommendationTexts(snapshot?.values, frozenKeys));
}

function recommendationHistoryFromRecord(record = {}, visitLine = '') {
  const structured = parseJsonObject(record.structured_notes);
  if (structured.backfill || String(structured.visitOutcome || '') === 'incomplete') {
    return { eligible: false, texts: [] };
  }
  const serviceData = parseJsonObject(record.service_data);
  const primaryLine = String(record.service_line || '').trim() || detectServiceLine(record.service_type);
  // Delivery posture describes intent. The report token proves that a
  // customer-facing artifact was actually published for this record.
  const reportPublished = Boolean(record.report_view_token);
  const recordVisible = reportPublished
    && String(structured.typedReportDelivery || 'auto_send') === 'auto_send';
  const primaryVisible = recordVisible && primaryLine === visitLine;
  const snapshots = [];
  if (primaryVisible && serviceData.typedReportSnapshot
    && typeof serviceData.typedReportSnapshot === 'object') {
    snapshots.push(serviceData.typedReportSnapshot);
  }
  const companionSnapshots = Array.isArray(serviceData.companionReportSnapshots)
    ? serviceData.companionReportSnapshots.filter((snapshot) => snapshot
      && recordVisible
      && typeof snapshot === 'object'
      && snapshot.delivery === 'auto_send'
      && detectServiceLine(snapshot.type) === visitLine)
    : [];
  const texts = [
    ...(primaryVisible ? recommendationTextValues(structured.formRecommendations) : []),
    ...snapshots.flatMap(recommendationTextsFromSnapshot),
    ...companionSnapshots.flatMap(recommendationTextsFromSnapshot),
  ];
  const seen = new Set();
  return {
    eligible: primaryVisible || companionSnapshots.length > 0,
    texts: texts.filter((text) => {
      const key = text.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  };
}

function recommendationPremiseKey({
  propertyAddressLine1, propertyAddressLine2, propertyCity, propertyZip,
  serviceAddressLine1, serviceAddressLine2, serviceCity, serviceZip,
}) {
  const linkedProperty = String(propertyAddressLine1 || '').trim();
  const address = linkedProperty
    ? {
      address_line1: propertyAddressLine1,
      address_line2: propertyAddressLine2,
      city: propertyCity,
      zip: propertyZip,
    }
    : {
      address_line1: serviceAddressLine1,
      address_line2: serviceAddressLine2,
      city: serviceCity,
      zip: serviceZip,
    };
  return String(address.address_line1 || '').trim() ? addressKey(address) : '';
}

async function loadPreviousRecommendations({ customerId, serviceType, serviceId, visitDay, propertyScope }) {
  if (!customerId || !/^\d{4}-\d{2}-\d{2}$/.test(String(visitDay || ''))) return [];
  const visitLine = detectServiceLine(serviceType);
  const currentPropertyId = propertyScope?.propertyId || null;
  const currentPremiseKey = recommendationPremiseKey(propertyScope || {});
  // A property-scoped history read must have either the linked property id or
  // a canonical legacy appointment address. Unknown premise is not evidence
  // that a customer-wide record belongs to this appointment.
  if (!currentPropertyId && !currentPremiseKey) return [];
  const output = [];
  const eligibleVisits = new Set();
  const seenRecommendations = new Set();
  let offset = 0;
  let reachedVisitLimit = false;
  while (!reachedVisitLimit) {
    const rows = await db('service_records')
      .leftJoin('scheduled_services as history_visit', 'history_visit.id', 'service_records.scheduled_service_id')
      .leftJoin('customer_properties as history_property', 'history_property.id', 'history_visit.property_id')
      .where({ 'service_records.customer_id': customerId, 'service_records.status': 'completed' })
      .where('service_records.service_date', '<=', visitDay)
      .orderBy('service_records.service_date', 'desc')
      .orderBy('service_records.created_at', 'desc')
      .orderBy('service_records.id', 'desc')
      .limit(PREVIOUS_RECOMMENDATION_SCAN_LIMIT)
      .offset(offset)
      .select(
        'service_records.id as id', 'service_records.scheduled_service_id as scheduled_service_id',
        'service_records.service_type as service_type', 'service_records.service_line as service_line',
        'service_records.service_date as service_date', 'service_records.structured_notes as structured_notes',
        'service_records.service_data as service_data', 'service_records.report_view_token as report_view_token',
        'history_visit.id as history_visit_id', 'history_visit.customer_id as history_visit_customer_id',
        'history_visit.property_id as history_property_id',
        'history_visit.service_address_line1 as history_service_address_line1',
        'history_visit.service_address_line2 as history_service_address_line2',
        'history_visit.service_address_city as history_service_address_city',
        'history_visit.service_address_zip as history_service_address_zip',
        'history_property.address_line1 as history_property_address_line1',
        'history_property.address_line2 as history_property_address_line2',
        'history_property.city as history_property_city', 'history_property.zip as history_property_zip',
      )
      .catch(() => []);
    // Property provenance is a distinct pipeline stage before visibility and
    // visit counting. Linked ids are authoritative when present on both
    // appointments; otherwise the canonical linked-property/legacy-stamp
    // address proves the premise.
    const propertyRows = rows.filter((row) => {
      if (!row.history_visit_id
        || String(row.history_visit_customer_id || '') !== String(customerId)) return false;
      const historyPropertyId = row.history_property_id || null;
      if (currentPropertyId && historyPropertyId) {
        return String(currentPropertyId) === String(historyPropertyId);
      }
      const historyPremiseKey = recommendationPremiseKey({
        propertyAddressLine1: row.history_property_address_line1,
        propertyAddressLine2: row.history_property_address_line2,
        propertyCity: row.history_property_city,
        propertyZip: row.history_property_zip,
        serviceAddressLine1: row.history_service_address_line1,
        serviceAddressLine2: row.history_service_address_line2,
        serviceCity: row.history_service_address_city,
        serviceZip: row.history_service_address_zip,
      });
      return !!currentPremiseKey && historyPremiseKey === currentPremiseKey;
    });
    for (const row of propertyRows) {
      if (String(row.scheduled_service_id || '') === String(serviceId || '')) continue;
      const history = recommendationHistoryFromRecord(row, visitLine);
      // Apply property provenance and customer visibility before the three-
      // visit bound so other premises, backfills, incomplete/suppressed
      // reports, and internal-only companions cannot consume a slot.
      if (!history.eligible) continue;
      // A scheduled visit may intentionally own multiple completed records.
      // The resolved visit link is the counting unit, including legacy visits
      // whose property identity came from their canonical address stamp.
      const visitKey = `scheduled:${row.history_visit_id}`;
      if (!eligibleVisits.has(visitKey)) {
        if (eligibleVisits.size >= PREVIOUS_RECOMMENDATION_VISIT_LIMIT) {
          reachedVisitLimit = true;
          continue;
        }
        eligibleVisits.add(visitKey);
      }
      const serviceDate = dateOnlyString(row.service_date) || '';
      for (const text of history.texts) {
        const recommendationKey = text.toLowerCase();
        if (seenRecommendations.has(recommendationKey)) continue;
        seenRecommendations.add(recommendationKey);
        output.push({ text, serviceDate, serviceRecordId: row.id });
        if (output.length >= PREVIOUS_RECOMMENDATION_ITEM_LIMIT) return output;
      }
    }
    if (reachedVisitLimit || rows.length < PREVIOUS_RECOMMENDATION_SCAN_LIMIT) break;
    offset += rows.length;
  }
  return output;
}

// GET /api/admin/dispatch/:serviceId/blog-posts?q= — the completion forms'
// Waves blog search (GATE_REPORT_BLOG_POST, owner "ok go" 2026-10-01): live
// hub posts matching every typed word, newest first, at most eight, each as
// { id, title, url } under the one link rule (report-blog-post.js). The pick
// rides /complete as blogPostId and is frozen there for every service but
// WDO, termite pre-treat, and palm-only visits (blogPostAllowedFor,
// the completion's own rule), so any other visit answers { available: false }
// too. Read-only; off = the answer is { available: false } with no database
// read.
// The visit a blog search or suggestion is for: a technician only their own
// current visit, admins office-wide (the completion routes' rule), with
// whether it carries a blog post at all (the completion's own rule for
// keeping a pick, complete-scheduled-service). Null once an error answered.
async function blogPostVisit(req, res) {
  const svc = await db('scheduled_services')
    .where({ id: req.params.serviceId })
    .first('id', 'customer_id', 'technician_id', 'status', 'scheduled_date', 'service_type', 'service_id', 'service_key_snapshot', 'is_recurring');
  if (!svc) {
    res.status(404).json({ error: 'Service not found' });
    return null;
  }
  const ownershipError = completionOwnershipError({
    role: req.techRole,
    actorTechnicianId: req.technicianId,
    assignedTechnicianId: svc.technician_id,
  });
  if (ownershipError) {
    res.status(ownershipError.status).json(ownershipError.payload);
    return null;
  }
  if (!technicianVisitRowInScope(req, svc)) {
    res.status(403).json({ error: 'Not assigned to this service', code: 'service_not_assigned' });
    return null;
  }
  const { blogPostAllowedFor } = require('../services/service-report/report-blog-post');
  const profile = await resolveCompletionProfileForScheduledService(svc);
  return { svc, allowed: blogPostAllowedFor({ serviceType: svc.service_type, profile }) };
}

async function loadBlogPostsForQuery(query) {
  const { searchReportBlogPosts, resolveReportBlogPostPick } = require('../services/service-report/report-blog-post');
  const idParam = typeof query?.id === 'string' ? query.id.trim() : '';
  if (idParam) {
    const picked = await resolveReportBlogPostPick((fn) => fn(db), idParam);
    return picked.post ? [picked.post] : [];
  }
  return searchReportBlogPosts(db, query?.q);
}

router.get('/:serviceId/blog-posts', async (req, res, next) => {
  try {
    const gates = require('../config/feature-gates');
    if (!gates.reportBlogPostLive()) {
      return res.json({ available: false, posts: [] });
    }
    const visit = await blogPostVisit(req, res);
    if (!visit) return undefined;
    if (!visit.allowed) return res.json({ available: false, posts: [] });
    const posts = await loadBlogPostsForQuery(req.query);
    // `suggest`: whether a search no post covers can be suggested as a new
    // post (GATE_BLOG_SEARCH_SUGGEST): only to the office (an admin login),
    // the one the suggestion route takes.
    res.json({ available: true, posts, suggest: gates.blogSearchSuggestLive() && req.techRole === 'admin' });
  } catch (err) { next(err); }
});

// POST /api/admin/dispatch/:serviceId/blog-suggestions { phrase } — "Suggest
// a post" from the completion forms' blog search (GATE_BLOG_SEARCH_SUGGEST
// with GATE_REPORT_BLOG_POST; owner mockup approval 2026-10-03, straight into
// the autonomous blog queue). The visit's reach and blog rule are the
// search's own. Answers 201 { status: 'queued' }, 200 { status:
// 'already_queued' }, 409 { status: 'covered' } when a live post now holds
// every word, 409 { status: 'declined' } for a topic the chain tried and
// skipped, 422 { error: 'not_a_topic' }, 429 { error:
// 'too_many_suggestions' }, and 404 with suggestions off or 409 { error:
// 'not_available' } for a visit that carries no post. Every refusal names
// itself in `code`, so the form tells a final answer from a passing failure
// (GitHub Codex P2 on 45144528b8). Never logs the phrase.
// Admin only: suggestions belong to the office form (owner 2026-10-03: the
// tech screen is going away and new work goes to the admin UI), and hiding
// the button from a technician does not keep one from calling the route
// (GitHub Codex P1 on e8a1e9e876).
router.post('/:serviceId/blog-suggestions', requireAdmin, async (req, res, next) => {
  try {
    const gates = require('../config/feature-gates');
    if (!gates.reportBlogPostLive() || !gates.blogSearchSuggestLive()) return res.status(404).json({ enabled: false, code: 'suggestions_off' });
    const visit = await blogPostVisit(req, res);
    if (!visit) return undefined;
    if (!visit.allowed) return res.status(409).json({ error: 'not_available', code: 'not_available' });
    const { suggestReportBlogPost } = require('../services/service-report/report-blog-suggestion');
    const answer = await suggestReportBlogPost(db, {
      phrase: req.body?.phrase,
      actorId: req.technicianId || null,
      scheduledServiceId: visit.svc.id,
      customerId: visit.svc.customer_id || null,
    });
    if (answer.error === 'too_many_suggestions') return res.status(429).json({ ...answer, code: answer.error });
    if (answer.error) return res.status(422).json({ ...answer, code: answer.error });
    if (answer.status === 'covered' || answer.status === 'declined') return res.status(409).json({ ...answer, code: answer.status });
    logger.info(`[blog-suggest] ${answer.status} from service ${visit.svc.id}`);
    return res.status(answer.status === 'queued' ? 201 : 200).json(answer);
  } catch (err) { return next(err); }
});

// GET /api/admin/dispatch/:serviceId/tech-tips — the completion screen's
// tip-picker payload plus the independently gated completion-choice history.
// When both gates are off this remains a no-read availability probe. Read-only.
// A visit's add-on lines by their catalog key: the key stamped on the line,
// else its catalog row's. Fail-soft: a failed read only loses their tips.
async function addonServiceKeys(scheduledServiceId) {
  try {
    const rows = await db('scheduled_service_addons')
      .leftJoin('services', 'services.id', 'scheduled_service_addons.service_id')
      .where({ 'scheduled_service_addons.scheduled_service_id': scheduledServiceId })
      .select('scheduled_service_addons.service_key_snapshot as key_snapshot', 'services.service_key as catalog_key');
    return rows.map((row) => row.key_snapshot || row.catalog_key).filter(Boolean);
  } catch {
    return [];
  }
}

// A lawn visit's tips are ranked by what the tech has CONFIRMED on this
// visit's CURRENT assessment (nothing until they confirm; the sheet asks
// again once it does). The newest row is read whatever its state: after a
// retake the new row is unconfirmed, and an older confirmed row it
// superseded must not keep lifting tips (lawnFindingsFromAssessment
// answers nothing for an unconfirmed row). Ranking only; a failed read
// just loses the lift.
async function lawnFindingsForVisit(svc, serviceLine) {
  if (registryLineFor(serviceLine) !== 'lawn' || !svc.customer_id) return [];
  const lawnAssessment = await db('lawn_assessments')
    .where({ service_id: svc.id, customer_id: svc.customer_id })
    .orderBy('created_at', 'desc')
    .first('id', 'confirmed_by_tech', 'fungus_control', 'thatch_level', 'weed_suppression', 'stress_flags')
    .catch(() => null);
  // The named findings the technician kept on that same confirmed
  // assessment's run (one run per assessment row, so a superseded row's run
  // is never read). A failed read loses only these keys.
  const lawnRun = lawnAssessment?.confirmed_by_tech === true && lawnAssessment.id
    ? await db('lawn_assessment_runs')
      .where({ assessment_id: lawnAssessment.id, customer_id: svc.customer_id })
      .first('reviewed_findings', 'added_details')
      .catch(() => null)
    : null;
  return [...lawnFindingsFromAssessment(lawnAssessment), ...lawnFindingsFromRun(lawnRun)];
}

// Every tip and blog post this customer was ever sent, with no cut-off, and
// the day each last went (tips by id, posts by url): neither repeats until all
// were seen (owner 2026-12-24, 2026-12-29). A failed read is an empty history.
async function tipsAndPostsSent(customerId) {
  const rows = await db('service_records')
    .where({ customer_id: customerId })
    .whereRaw("(structured_notes->'techTips' IS NOT NULL OR structured_notes->'blogPost' IS NOT NULL)")
    // "sent" means the customer could open it: typedReportDelivery is
    // frozen only for non-auto_send postures (review_only /
    // internal_only / disabled), which reports-public 404s.
    .whereRaw("COALESCE(structured_notes->>'typedReportDelivery', 'auto_send') = 'auto_send'")
    // an incomplete closeout freezes its picks but delivers no report
    .whereRaw("COALESCE(structured_notes->>'visitOutcome', '') <> 'incomplete'")
    .orderBy('service_date', 'desc')
    .select('service_date', db.raw("structured_notes->'techTips' AS tech_tips"), db.raw("structured_notes->'blogPost'->>'url' AS blog_post_url"))
    .catch(() => []);
  // Newest first, so reversed, the most recent send of each wins. Values are
  // YYYY-MM-DD calendar days (service_date is a DATE column; pg hands it back
  // as a Date at UTC midnight) — the client formats the day from its
  // components, never through new Date().
  const dated = rows.map((row) => ({ ...row, day: dateOnlyString(row.service_date) || '' })).filter((row) => row.day).reverse();
  const tipsOf = (row) => (Array.isArray(row.tech_tips) ? row.tech_tips : []).filter((tip) => tip?.id);
  return {
    lastSent: Object.fromEntries(dated.flatMap((row) => tipsOf(row).map((tip) => [tip.id, row.day]))),
    lastSentPosts: Object.fromEntries(dated.filter((row) => row.blog_post_url).map((row) => [row.blog_post_url, row.day])),
  };
}

router.get('/:serviceId/tech-tips', async (req, res, next) => {
  try {
    const completionChoicesEnabled = gateEnvValue('GATE_SERVICE_REPORT_COMPLETION_CHOICES');
    const tipsEnabled = techTipsGateOn();
    if (!tipsEnabled && !completionChoicesEnabled) {
      return res.json({ available: false, completionChoicesEnabled: false });
    }
    const svc = await db('scheduled_services')
      .leftJoin('customer_properties as current_property', 'current_property.id', 'scheduled_services.property_id')
      .where({ 'scheduled_services.id': req.params.serviceId })
      .first(
        'scheduled_services.id as id', 'scheduled_services.customer_id as customer_id',
        'scheduled_services.service_type as service_type', 'scheduled_services.scheduled_date as scheduled_date',
        'scheduled_services.technician_id as technician_id', 'scheduled_services.property_id as property_id',
        'scheduled_services.service_address_line1 as service_address_line1',
        'scheduled_services.service_address_line2 as service_address_line2',
        'scheduled_services.service_address_city as service_address_city',
        'scheduled_services.service_address_zip as service_address_zip',
        'current_property.address_line1 as current_property_address_line1',
        'current_property.address_line2 as current_property_address_line2',
        'current_property.city as current_property_city', 'current_property.zip as current_property_zip',
        'scheduled_services.service_id as service_id', 'scheduled_services.service_key_snapshot as service_key_snapshot',
        ...['is_recurring', 'roach_kind', 'followup_source_service_id', 'recurring_parent_id'].map((column) => `scheduled_services.${column}`),
      );
    if (!svc) return res.status(404).json({ error: 'Service not found' });
    // A technician reads only their own assigned visit (the customer's tip
    // history and irrigation status are customer data); admins keep
    // office-wide reach — same rule as the completion routes.
    const ownershipError = completionOwnershipError({
      role: req.techRole,
      actorTechnicianId: req.technicianId,
      assignedTechnicianId: svc.technician_id,
    });
    if (ownershipError) return res.status(ownershipError.status).json(ownershipError.payload);
    // The visit's calendar day as YYYY-MM-DD (same derivation the rest of
    // this file uses for scheduled_date) — never `new Date('YYYY-MM-DD')`,
    // which is UTC midnight, i.e. the previous ET evening.
    const visitDay = dateOnlyString(svc.scheduled_date) || null;
    const previousRecommendations = completionChoicesEnabled
      ? await loadPreviousRecommendations({
        customerId: svc.customer_id,
        serviceType: svc.service_type,
        serviceId: svc.id,
        visitDay,
        propertyScope: {
          propertyId: svc.property_id,
          propertyAddressLine1: svc.current_property_address_line1,
          propertyAddressLine2: svc.current_property_address_line2,
          propertyCity: svc.current_property_city,
          propertyZip: svc.current_property_zip,
          serviceAddressLine1: svc.service_address_line1,
          serviceAddressLine2: svc.service_address_line2,
          serviceCity: svc.service_address_city,
          serviceZip: svc.service_address_zip,
        },
      })
      : [];
    if (!tipsEnabled) {
      return res.json({
        available: false,
        completionChoicesEnabled: true,
        previousRecommendations,
      });
    }
    // The visit's catalog service leads with its own tips (owner-approved
    // service tips, 2026-10-02), and so does each add-on line (a pest visit
    // with a flea or rodent add-on, Codex #5582); an unresolved identity only
    // loses that lead.
    const [serviceKey, addonKeys] = await Promise.all([
      resolveCompletionProfileForScheduledService(svc)
        .then((profile) => roachTipKey(db, svc, profile?.serviceKey || null))
        .catch(() => null),
      addonServiceKeys(svc.id),
    ]);
    const serviceLine = detectServiceLine(svc.service_type);
    // Tips with facts: the picker shows the words the completion freezes and
    // only the tips that fit this yard (grass, irrigation, the visit
    // address's county and city).
    const yard = await loadTechTipYard(db, {
      customerId: svc.customer_id,
      zip: svc.service_address_zip || svc.current_property_zip,
      city: svc.service_address_city || svc.current_property_city,
    });
    // The live post each tip names, for the office form to fill an empty
    // blog slot on a pick (a failed read offers none).
    const blogPosts = await require('../services/service-report/report-blog-post').tipBlogPosts(db, TIPS).catch(() => ({}));
    const library = tipsForVisit({
      serviceLine,
      serviceKey,
      serviceKeys: addonKeys,
      findings: await lawnFindingsForVisit(svc, serviceLine),
      date: /^\d{4}-\d{2}-\d{2}$/.test(visitDay || '') ? visitDay : new Date(),
      yard,
    });
    const [{ lastSent, lastSentPosts }, prefs] = svc.customer_id
      ? await Promise.all([
        tipsAndPostsSent(svc.customer_id),
        // The real settings, never irrigation_system (defaults on since
        // 20260828000002 — proves nothing about the schedule the tip asks for).
        db('property_preferences').where({ customer_id: svc.customer_id })
          .first('watering_days', 'irrigation_run_minutes', 'irrigation_inches_per_week', 'irrigation_system_type', 'irrigation_zones', 'rain_sensor', 'irrigation_confirmed_fields')
          .catch(() => null),
      ])
      : [{ lastSent: {}, lastSentPosts: {} }, null];
    res.json({
      available: true,
      completionChoicesEnabled,
      ...library,
      lastSent,
      lastSentPosts,
      conditions: { irrigation_on_file: irrigationSettingsOnFile(prefs) },
      ...(completionChoicesEnabled ? { previousRecommendations } : {}),
      // Tips with facts: what the tips were matched to, for the picker's
      // one-line note, and the post each tip fills in. `tipSources` stays on
      // the wire for an older cached client; it also offers the blog post on
      // a lawn visit (owner 2026-10-24, decision 6).
      tipSources: true,
      yard: { grass: yard.grassTrusted ? yard.grassLabel : null, irrigationSystem: yard.irrigationSystem, county: yard.county },
      blogPosts,
    });
  } catch (err) { next(err); }
});

// GET /api/admin/dispatch/:serviceId/promises — the completion form's
// promise check (owner "ok yes add these" 2026-10-01): the open promises
// Waves made this visit's customer that a technician can keep at a visit,
// from calls, texts and emails (visit-promises.js). Only while
// GATE_REPORT_WRITER_RULES is live and only on visits the writer covers
// (never lawn or tree, shrub & palm); otherwise a no-read
// { available: false }. Read-only. `include` (comma-separated ids): open
// promises beyond the newest ten that a restored draft had marked, listed
// after them (Codex #5516).
router.get('/:serviceId/promises', async (req, res, next) => {
  try {
    if (!require('../config/feature-gates').reportWriterRulesLive()) {
      return res.json({ available: false, promises: [] });
    }
    const svc = await db('scheduled_services')
      .where({ id: req.params.serviceId })
      .first('id', 'service_id', 'service_type', 'customer_id', 'technician_id', 'status', 'scheduled_date');
    if (!svc) return res.status(404).json({ error: 'Service not found' });
    // A technician reads only their own assigned visit (the customer's
    // promises are customer data); admins keep office-wide reach.
    const ownershipError = completionOwnershipError({
      role: req.techRole,
      actorTechnicianId: req.technicianId,
      assignedTechnicianId: svc.technician_id,
    });
    if (ownershipError) return res.status(ownershipError.status).json(ownershipError.payload);
    // …and only while it is a current assignment: not cancelled or moved
    // off them, inside the field access window (the shared predicate;
    // Codex #5516).
    if (!technicianVisitRowInScope(req, svc)) {
      return res.status(403).json({ error: 'Not assigned to this service', code: 'service_not_assigned' });
    }
    const VisitPromises = require('../services/service-report/visit-promises');
    let profileFailed = false;
    const completionProfile = await resolveCompletionProfileForScheduledService(svc)
      .catch(() => { profileFailed = true; return null; });
    if (!VisitPromises.promiseCheckInScope(svc.service_type, completionProfile, { failed: profileFailed })) {
      return res.json({ available: false, promises: [] });
    }
    const include = String(req.query?.include || '').split(',').map((id) => id.trim()).filter(Boolean);
    const { promises, total } = await VisitPromises.loadVisitPromises(db, { customerId: svc.customer_id, include, forTechnician: isTechnicianRequest(req) });
    res.json({ available: true, promises, total });
  } catch (err) { next(err); }
});

// The visit with the addresses an agreement is matched by.
function visitForAgreement(serviceId) {
  return db('scheduled_services')
    .leftJoin('customer_properties as cp', 'cp.id', 'scheduled_services.property_id')
    .leftJoin('customers as c', 'c.id', 'scheduled_services.customer_id')
    .where('scheduled_services.id', serviceId)
    .first(
      'scheduled_services.id',
      'scheduled_services.customer_id',
      'scheduled_services.technician_id',
      'scheduled_services.service_type',
      'scheduled_services.service_key_snapshot',
      'scheduled_services.source_estimate_id',
      'scheduled_services.status',
      'scheduled_services.scheduled_date',
      'scheduled_services.property_id',
      'scheduled_services.service_address_line1',
      'scheduled_services.service_address_line2',
      'scheduled_services.service_address_city',
      'scheduled_services.service_address_state',
      'scheduled_services.service_address_zip',
      'cp.address_line1 as property_address_line1',
      'cp.address_line2 as property_address_line2',
      'cp.city as property_city',
      'cp.state as property_state',
      'cp.zip as property_zip',
      'c.address_line1 as customer_address_line1',
      'c.address_line2 as customer_address_line2',
      'c.city as customer_city',
      'c.state as customer_state',
      'c.zip as customer_zip',
    );
}

async function agreementOf(svc) {
  const completionProfile = await resolveCompletionProfileForScheduledService(svc).catch(() => null);
  return require('../services/pending-visit-agreement').loadVisitAgreementStatus(svc, { db, completionProfile });
}

// GET /api/admin/dispatch/:serviceId/agreement-status — pre-visit check for unsigned
// or missing written agreements (e.g. Bora-Care / WDO wood treatment contracts per
// FL Rule 5E-14.105). Techs read only their own assigned visit in scope; admins read
// any visit. Never blocks job completion or billing.
router.get('/:serviceId/agreement-status', async (req, res, next) => {
  try {
    const svc = await visitForAgreement(req.params.serviceId);
    if (!svc) return res.status(404).json({ error: 'Service not found' });
    const ownershipError = completionOwnershipError({
      role: req.techRole,
      actorTechnicianId: req.technicianId,
      assignedTechnicianId: svc.technician_id,
    });
    if (ownershipError) return res.status(ownershipError.status).json(ownershipError.payload);
    if (!technicianVisitRowInScope(req, svc)) {
      return res.status(403).json({ error: 'Not assigned to this service', code: 'service_not_assigned' });
    }
    res.json(await agreementOf(svc));
  } catch (err) { next(err); }
});

// A technician resends only an agreement their own visit shows, one tap at a time. The visit stays locked until the email has gone,
// so it cannot be given to somebody else in between.
const resendTheirs = (req, contractId, send) => db.transaction(async (trx) => {
  const { rows: [turn] } = await trx.raw("SELECT pg_try_advisory_xact_lock(hashtext('agreement_resend'), hashtext(?)) AS mine", [String(contractId)]);
  if (!turn.mine) return { ok: false, status: 409, error: 'This agreement is being sent right now.' };
  await trx('scheduled_services').where({ id: req.params.serviceId }).forNoKeyUpdate().noWait().first('id').catch(visitBusy);
  const svc = await visitForAgreement(req.params.serviceId);
  assertStillTheirVisit(req, svc);
  const { contracts } = await agreementOf(svc);
  if (!contracts.some(({ id, canResend }) => canResend && id === contractId)) return { ok: false, status: 404, error: 'Agreement not found for this visit' };
  return send();
});

// POST /api/admin/dispatch/:serviceId/agreement-resend — 1-tap resend of an open unsigned agreement signing link for a
// scheduled visit: the office, or the visit's own technician for an agreement this visit shows.
router.post('/:serviceId/agreement-resend', async (req, res, next) => {
  try {
    const contractId = req.body?.contractId;
    const send = () => require('../services/pending-visit-agreement').resendVisitAgreementEmail({ serviceId: req.params.serviceId, contractId, req, db });
    const result = await (isTechnicianRequest(req) ? resendTheirs(req, contractId, send) : send());
    if (!result.ok) return res.status(result.status).json({ ok: false, error: result.error, code: result.code });
    res.json({ ok: true, sentTo: result.sentTo });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message, code: err.code });
    next(err);
  }
});

// POST /api/admin/dispatch/:serviceId/voice-facts — voice fill for the Fast
// Complete report flow (GATE_FAST_COMPLETE_REPORT): where the technician
// put product down (Inside / Outside / Garage) and the pests they named, read
// from the note they dictated, each fact quoted word for word
// (services/visit-voice-facts.js). Writes nothing: the sheet shows what was
// heard and sends it with the completion. A failed read answers
// { available: true, status: 'failed' } with no facts, never an error, so
// the sheet carries on without them. Off = 404 { enabled: false }.
router.post('/:serviceId/voice-facts', async (req, res, next) => {
  try {
    if (!require('../config/feature-gates').fastCompleteReportLive()) {
      return res.status(404).json({ enabled: false });
    }
    const note = req.body?.note;
    if (typeof note !== 'string') return res.status(400).json({ error: 'note must be text' });
    const svc = await db('scheduled_services')
      .where({ id: req.params.serviceId })
      .first('id', 'technician_id', 'status', 'scheduled_date');
    if (!svc) return res.status(404).json({ error: 'Service not found' });
    // A technician reads only their own assigned visit, while it is a
    // current assignment; admins keep office-wide reach (same rule as the
    // promise check above).
    const ownershipError = completionOwnershipError({
      role: req.techRole,
      actorTechnicianId: req.technicianId,
      assignedTechnicianId: svc.technician_id,
    });
    if (ownershipError) return res.status(ownershipError.status).json(ownershipError.payload);
    if (!technicianVisitRowInScope(req, svc)) {
      return res.status(403).json({ error: 'Not assigned to this service', code: 'service_not_assigned' });
    }
    const { readVoiceFacts } = require('../services/visit-voice-facts');
    const facts = await readVoiceFacts(note);
    res.json({ available: true, ...facts });
  } catch (err) { next(err); }
});

// POST /api/admin/dispatch/:serviceId/lane-facts — lane voice fill (Fast
// Complete step 2, GATE_LANE_VOICE_FILL): a specialty visit's own record
// (bed bug, fire ant, tick, bee & wasp, mud dauber, mosquito) read from the
// note, the places from the lane's own list and at most one value per
// finding group, each with the note's own words (services/visit-lane-facts.js).
// The lane is the completion's own: the visit's completion profile, never a
// typed form, never one the client names. Writes nothing: the form shows
// each field with its words for a person to confirm. A visit with no lane
// answers { available: false }; a failed read answers { available: true,
// status: 'failed' } with nothing filled, never an error. Off = 404.
router.post('/:serviceId/lane-facts', async (req, res, next) => {
  try {
    if (!require('../config/feature-gates').laneVoiceFillLive()) {
      return res.status(404).json({ enabled: false });
    }
    const note = req.body?.note;
    if (typeof note !== 'string') return res.status(400).json({ error: 'note must be text' });
    const svc = await db('scheduled_services')
      .where({ id: req.params.serviceId })
      .first('id', 'technician_id', 'status', 'scheduled_date', 'service_type', 'service_id', 'service_key_snapshot', 'is_recurring');
    if (!svc) return res.status(404).json({ error: 'Service not found' });
    // A technician reads only their own assigned visit, while it is a
    // current assignment; admins keep office-wide reach (the voice fill's
    // rule above).
    const ownershipError = completionOwnershipError({
      role: req.techRole,
      actorTechnicianId: req.technicianId,
      assignedTechnicianId: svc.technician_id,
    });
    if (ownershipError) return res.status(ownershipError.status).json(ownershipError.payload);
    if (!technicianVisitRowInScope(req, svc)) {
      return res.status(403).json({ error: 'Not assigned to this service', code: 'service_not_assigned' });
    }
    const { readLaneFacts, voiceLaneFor } = require('../services/visit-lane-facts');
    const profile = await resolveCompletionProfileForScheduledService(svc);
    const laneKey = voiceLaneFor({ profile, serviceType: svc.service_type });
    if (!laneKey) return res.json({ available: false });
    const facts = await readLaneFacts({ note, laneKey });
    res.json({ available: true, ...facts });
  } catch (err) { next(err); }
});

// POST /api/admin/dispatch/:serviceId/standard-wording { values, activityScore, backfill, products }
// — the standard sentences a typed visit's customer report keeps when its
// record says nothing was found (owner mockup approval 2026-10-03; always on,
// gate retired 2026-12-01), for the office form to show where it greys out
// Generate AI report. Built as /complete builds the report, from the visit's
// own form (its completion profile, never the client's) and the form's own
// fields only (visit-typed-facts.js currentValuesFor), dated as /complete
// dates it (today, or the scheduled day for a backdated closeout); answers
// { available: true, headline, body } only when the report keeps its standard
// wording, else { available: false }. A technician reads only their own
// current visit; admins office-wide (the completion routes' rule). Read-only.
router.post('/:serviceId/standard-wording', async (req, res, next) => {
  try {
    const raw = req.body?.values;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return res.status(400).json({ error: 'values must be an object' });
    const svc = await db('scheduled_services')
      .where({ id: req.params.serviceId })
      .first('id', 'technician_id', 'customer_id', 'status', 'scheduled_date', 'service_type', 'service_id', 'service_key_snapshot', 'is_recurring');
    if (!svc) return res.status(404).json({ error: 'Service not found' });
    const ownershipError = completionOwnershipError({
      role: req.techRole,
      actorTechnicianId: req.technicianId,
      assignedTechnicianId: svc.technician_id,
    });
    if (ownershipError) return res.status(ownershipError.status).json(ownershipError.payload);
    if (!technicianVisitRowInScope(req, svc)) {
      return res.status(403).json({ error: 'Not assigned to this service', code: 'service_not_assigned' });
    }
    const profile = await resolveCompletionProfileForScheduledService(svc);
    if (!profile?.findingsType) return res.json({ available: false });
    const { currentValuesFor } = require('../services/visit-typed-facts');
    const { standardWordingRoutePayload } = require('../services/service-report/standard-wording-preview');
    const backfillPlan = backfillCompletionPlan({
      backfill: req.body?.backfill === true,
      scheduledDate: svc.scheduled_date,
      role: req.techRole,
    });
    const serviceDate = backfillPlan.active ? backfillPlan.serviceDate : etDateString();
    const answer = await standardWordingRoutePayload(db, {
      svc,
      serviceDate,
      profile,
      values: currentValuesFor(profile.findingsType, raw),
      body: req.body,
    });
    return res.json(answer);
  } catch (err) { return next(err); }
});

// Station exceptions for the typed-facts route (GATE_STATION_FAST_COMPLETE): only
// for a termite or rodent bait station visit with no companion form, the program
// the completion itself syncs (stationProgramForProfile), and only the stations
// the sheet showed that are still ACTIVE in this customer's registry for that
// program. The registry is read here, never taken from the client; the reader
// verifies every number, status and quote (services/visit-station-facts.js).
// Gate off, no stations carried or another kind of visit: null.
async function loadAndReadStationFacts({ svc, profile, note, requested }) {
  if (!Array.isArray(requested) || !requested.length) return null;
  if (!require('../config/feature-gates').stationFastCompleteLive()) return null;
  const { readStationExceptions, stationSheetProgramFor, stationRosterMatches } = require('../services/visit-station-facts');
  const program = stationSheetProgramFor(profile);
  if (!program || !svc.customer_id) return null;
  const sent = new Set(requested.map((station) => String(station?.id)));
  let rows;
  try {
    rows = await db('termite_stations')
      .where({ customer_id: svc.customer_id, is_active: true })
      .select('id', 'station_number', 'program', 'is_active');
  } catch {
    return { status: 'failed', exceptions: [] };
  }
  const stations = (Array.isArray(rows) ? rows : [])
    .filter((row) => (row.program || 'termite') === program)
    .map((row) => ({ id: row.id, number: row.station_number, program, is_active: row.is_active }));
  // The sheet's roster must be the registry's: a station retired since the
  // sheet loaded, or added, means the sheet would assert and count stations that
  // are not the property's. No read; the sheet loads the registry again.
  if (!stationRosterMatches(stations.map((station) => station.id), [...sent])) return { status: 'roster_changed', exceptions: [] };
  return readStationExceptions({ note, stations, program });
}

// The answer the sheet takes from that read: `stationRead` is 'read' only when
// the note was read (or had nothing to read) and everything the model returned
// verified; else 'failed' with a detail (`unresolved`: part of what was said could
// not be pinned down, the verified exceptions come beside it).
// A throw, a timeout, a registry error or a roster that came to nothing is
// 'failed', never an empty list the sheet could take for "all stations OK".
async function readStationFactsForVisit(args) {
  const { stationReadVerdict } = require('../services/visit-station-facts');
  try {
    const facts = await loadAndReadStationFacts(args);
    if (!facts) return null;
    const verdict = stationReadVerdict(facts.status);
    // The exceptions that verified ride along even with an 'unresolved' verdict,
    // for the sheet to pre-mark; every other failure carries none.
    return { status: verdict, detail: facts.status, exceptions: facts.exceptions || [] };
  } catch {
    return { status: 'failed', detail: 'error', exceptions: [] };
  }
}

// POST /api/admin/dispatch/:serviceId/typed-facts — typed voice fill (Fast
// Complete step 3, GATE_TYPED_VOICE_FILL): a typed visit's own findings read
// from the note, each pick field's values from the form's own options, each
// with the note's own words (services/visit-typed-facts.js). The form is the
// completion's own: the visit's completion profile findingsType, never one
// the client names. Writes nothing: the form shows each field with its words
// for a person to confirm. A visit whose form this step does not read
// answers { available: false }; a failed read answers { available: true,
// status: 'failed' } with nothing filled, never an error, and a form that
// already holds every field the note could fill answers status
// 'nothing_to_fill' with no model call. Off = 404.
router.post('/:serviceId/typed-facts', async (req, res, next) => {
  try {
    if (!require('../config/feature-gates').typedVoiceFillLive()) {
      return res.status(404).json({ enabled: false });
    }
    const note = req.body?.note;
    if (typeof note !== 'string') return res.status(400).json({ error: 'note must be text' });
    const svc = await db('scheduled_services')
      .where({ id: req.params.serviceId })
      .first('id', 'customer_id', 'technician_id', 'status', 'scheduled_date', 'service_type', 'service_id', 'service_key_snapshot', 'is_recurring');
    if (!svc) return res.status(404).json({ error: 'Service not found' });
    // A technician reads only their own assigned visit, while it is a
    // current assignment; admins keep office-wide reach (the lane fill's
    // rule above).
    const ownershipError = completionOwnershipError({
      role: req.techRole,
      actorTechnicianId: req.technicianId,
      assignedTechnicianId: svc.technician_id,
    });
    if (ownershipError) return res.status(ownershipError.status).json(ownershipError.payload);
    if (!technicianVisitRowInScope(req, svc)) {
      return res.status(403).json({ error: 'Not assigned to this service', code: 'service_not_assigned' });
    }
    const { readTypedFacts, voiceTypeFor } = require('../services/visit-typed-facts');
    const profile = await resolveCompletionProfileForScheduledService(svc);
    const findingsType = voiceTypeFor(profile);
    if (!findingsType) return res.json({ available: false });
    // The form's present values judge the fill (never stored): a field
    // already set is never filled, and a fill that clashes with one is left
    // for a person.
    // The form as served for the visit's own service key; a score the
    // client already holds (scoreSet) leaves nothing to read for when every
    // field is set too.
    // GATE_STATION_FAST_COMPLETE: a request that carries the sheet's stations
    // also reads the station exceptions the note names, beside the fields
    // (a separate read; null leaves the answer exactly as it was).
    const [facts, stationFacts] = await Promise.all([
      // The two reads are independent: a typed read that throws is a failed
      // typed read, and the station read keeps its own verdict (and the other
      // way round: readStationFactsForVisit never throws).
      readTypedFacts({
        note, findingsType, current: req.body?.current, serviceKey: profile?.serviceKey || null, scoreSet: req.body?.scoreSet === true,
      }).catch(() => ({ status: 'failed', type: findingsType, values: {}, heard: {}, unclearFields: [] })),
      readStationFactsForVisit({ svc, profile, note, requested: req.body?.stations }),
    ]);
    res.json({
      available: true,
      ...facts,
      ...(stationFacts ? { stationExceptions: stationFacts.exceptions, stationRead: stationFacts.status, stationReadDetail: stationFacts.detail } : {}),
    });
  } catch (err) { next(err); }
});

// GET /api/admin/dispatch/:serviceId/completion-profile
router.get('/:serviceId/completion-profile', async (req, res, next) => {
  try {
    const profile = await resolveCompletionProfileForServiceId(req.params.serviceId);
    if (!profile) return res.status(404).json({ error: 'Service not found' });
    res.json({ profile });
  } catch (err) { next(err); }
});

// SQL NULL must reach buildPropertyMapPayload as NaN, not Number(null)=0 —
// 0 is finite, so a coordless row would render an "available" map centered
// at 0,0 instead of the missing_coordinates state (codex round-9 P2).
const coordOrNaN = (v) => (v == null ? NaN : Number(v));

// Satellite basemap + the customer's existing zones for the zone-marking
// surfaces (completion-flow capture step and the office desk-backfill flow).
// The image params (center / zoom / 640x340) are built through the SAME
// provider call the customer report uses, so what gets drawn on is
// pixel-identical to what the report renders. The Google image URL is
// returned for LIVE display only — never proxied or stored (provider ToS).
async function buildPropertyMapPayload(customerId, lat, lng) {
  const { getBasemapProvider, isSatelliteTreatmentMapEnabled } = require('../services/maps/basemap-provider');
  if (!isSatelliteTreatmentMapEnabled()) {
    return { available: false, reason: 'disabled' };
  }
  const provider = getBasemapProvider();
  if (!provider?.capabilities?.canDisplayLive) {
    return { available: false, reason: 'provider_unavailable' };
  }
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return { available: false, reason: 'missing_coordinates' };
  }

  const geometryRow = await db('property_geometries')
    .where({ customer_id: customerId })
    .orderBy('version', 'desc')
    .first()
    .catch(() => null);
  const zoom = Number(geometryRow?.zoom) || 20;
  const center = { lat, lng };
  const liveConfig = await provider.getLiveMapConfig({
    center,
    zoom,
    width: 640,
    height: 340,
    mapType: 'satellite',
  });
  if (!liveConfig?.imageUrl) {
    return { available: false, reason: 'provider_config_unavailable' };
  }

  const zones = await db('property_zones')
    .where({ customer_id: customerId, is_active: true })
    .orderBy('letter')
    .catch(() => []);
  // Re-anchor stored marks against the image being served: a re-geocoded
  // customer shifts the image center under the shapes, and preloading them
  // unshifted would have the tech "confirm" marks on the wrong ground.
  // Untrusted marks come back with geometryImage null so the tech redraws.
  const resolvedZones = resolveZoneRowsImageDrift(zones, {
    center: liveConfig.center || center,
    zoom,
    width: liveConfig.width || 640,
    height: liveConfig.height || 340,
  });

  // Termite bait station pins ride the same payload (station-map-v1): the
  // marking surfaces draw stations on the identical image the zones use, so
  // one payload keeps them pixel-consistent. Fail-soft — a station load
  // error must not take down zone marking.
  const stationSlice = await TermiteStations.loadStationsForPropertyMap(db, customerId, {
    center: liveConfig.center || center,
    zoom,
    width: liveConfig.width || 640,
    height: liveConfig.height || 340,
  })
    // `loaded: false` distinguishes a degraded shape from a property that
    // genuinely has no stations — both carry `stations: []` (codex P2 on
    // #3159). Consumers that only draw pins can ignore it; anything INFERRING
    // from the absence of stations must not treat a failed query as fact.
    // The loader swallows its own query failure (so a station outage never
    // takes down zone marking) and reports it via `loaded`, so this must
    // FORWARD that value rather than stamp true — an earlier version stamped
    // unconditionally here and the flag was inert (codex P2 round 3).
    .then((slice) => ({ ...slice, loaded: slice.loaded !== false }))
    .catch(() => ({
      stations: [],
      nextStationNumber: 1,
      nextStationNumberByProgram: { termite: 1, rodent: 1, trapping: 1 },
      loaded: false,
    }));

  return {
    available: true,
    image: {
      url: liveConfig.imageUrl,
      width: liveConfig.width || 640,
      height: liveConfig.height || 340,
      center: liveConfig.center || center,
      zoom,
      attributionText: liveConfig.attributionText || '',
    },
    stations: stationSlice.stations,
    // false = the station query failed and the empty array above is a
    // fallback, not a fact about the property.
    stationsLoaded: stationSlice.loaded !== false,
    nextStationNumber: stationSlice.nextStationNumber,
    nextStationNumberByProgram: stationSlice.nextStationNumberByProgram,
    stationCap: TermiteStations.MAX_ACTIVE_STATIONS,
    zones: resolvedZones.map((zone, i) => ({
      id: zone.id,
      letter: zone.letter,
      label: zone.label,
      category: zone.category,
      serviceLines: Array.isArray(zone.service_lines) ? zone.service_lines : [],
      geometryImage: zone.geometry_image || null,
      // a stored mark exists but drift resolution dropped it: the desk UI
      // must know — the PUT's completeness check rereads the RAW column, so
      // a "clear everything" save would 400 unless this zone gets an
      // explicit entry (redraw or clear tombstone)
      staleMark: Boolean(zones[i]?.geometry_image) && !zone.geometry_image,
    })),
  };
}

// GET /api/admin/dispatch/:serviceId/property-map — the completion flow's
// zone-marking step (service-scoped: the tech is standing on a job).
router.get('/:serviceId/property-map', async (req, res, next) => {
  try {
    const svc = await db('scheduled_services as ss')
      .leftJoin('customers as c', 'ss.customer_id', 'c.id')
      .where('ss.id', req.params.serviceId)
      .select(
        'ss.id',
        'ss.customer_id',
        // The zone-marking map must center on the BOOKED parcel: visit coords
        // first; the primary home only for non-divergent stamps — a divergent
        // stamp with no coords degrades to the map's missing_coordinates
        // state rather than letting zones be drawn on the wrong parcel
        // (codex round-7 P1).
        db.raw(`COALESCE(ss.lat, CASE WHEN NOT ${stampedDivergesSql('ss', 'c')} THEN c.latitude END) as latitude`),
        db.raw(`COALESCE(ss.lng, CASE WHEN NOT ${stampedDivergesSql('ss', 'c')} THEN c.longitude END) as longitude`)
      )
      .first();
    if (!svc || !svc.customer_id) return res.status(404).json({ error: 'Service not found' });
    // Ownership: a technician token must not read the precise coordinates,
    // treatment-zone layout and termite/rodent station map of a customer the
    // technician is not currently serving (ADMIN-BUG-R35; the customer-scoped
    // sibling below is already requireAdmin). A bare technician_id compare
    // (completionOwnershipError) would keep authorizing a visit long after
    // it went dead or aged out — the CANONICAL current-assignment predicate
    // (technicianCurrentVisitFilter: dead statuses excluded, 7-day access
    // window) is the one every other per-visit tech read in this file is
    // supposed to use (codex round-1 P1). Re-queried against the unaliased
    // table because the predicate's columns are table-qualified to
    // `scheduled_services.*`, not this route's `ss` alias.
    if (isTechnicianRequest(req)) {
      const current = await db('scheduled_services')
        .where('scheduled_services.id', req.params.serviceId)
        .modify((q) => technicianCurrentVisitFilter(req, q))
        .first('id');
      if (!current) return res.status(404).json({ error: 'Service not found' });
    }
    // Number(null) is 0 — a finite value that would sail past the payload's
    // missing_coordinates check and center the map at 0,0 (codex round-9 P2).
    const payload = await buildPropertyMapPayload(svc.customer_id, coordOrNaN(svc.latitude), coordOrNaN(svc.longitude));
    // An install visit's planned stations, and the photo they stand on (services/station-plan.js).
    return res.json(await require('../services/station-plan').planForMap(db, { visitId: svc.id, payload }));
  } catch (err) { next(err); }
});

// GET /api/admin/dispatch/customers/:customerId/property-map — same payload,
// customer-scoped, for the office desk-backfill flow (Customer 360 / job
// sheet), where there is no in-flight completion to hang a serviceId on.
router.get('/customers/:customerId/property-map', ownCustomerOnly, async (req, res, next) => {
  try {
    const customer = await db('customers')
      .where({ id: req.params.customerId })
      .select('id', 'latitude', 'longitude')
      .first();
    if (!customer) return res.status(404).json({ error: 'Customer not found' });
    // Same Number(null)=0 trap as the service-scoped handler above.
    const payload = await buildPropertyMapPayload(customer.id, coordOrNaN(customer.latitude), coordOrNaN(customer.longitude));
    return res.json(await mapForCaller(req, customer.id, await require('../services/station-plan').withStationPhotos(payload)));
  } catch (err) { next(err); }
});

// GET /api/admin/dispatch/customers/:customerId/property-outlines — optional
// Customer 360 desktop view of a property's hand-saved Pest/Lawn/Mosquito
// outlines plus the target visit for opening TechTreatmentZoneModal (0 migrations).
router.get('/customers/:customerId/property-outlines', ownCustomerOnly, async (req, res, next) => {
  try {
    const payload = await require('../services/customer-property-outlines').loadCustomerPropertyOutlines(
      req.params.customerId,
      { knex: db, visitScope: (query) => technicianCurrentVisitFilter(req, query) },
    );
    if (!payload) return res.status(404).json({ error: 'Customer not found' });
    // An outline drawn on a colleague's visit: a technician sees that it is saved, not the visit or its picture. A picture's
    // address names the visit it was drawn on, also when the outline was copied to a later visit.
    const outlines = payload.items.map((item) => item.outline).filter(Boolean);
    const named = outlines.flatMap((outline) => [outline.scheduledServiceId, ...(outline.snapshotUrl?.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?=\/)/gi) || [])]);
    const own = await technicianCurrentVisitFilter(req, db('scheduled_services').where({ customer_id: req.params.customerId }).whereIn('scheduled_services.id', named)).pluck('scheduled_services.id');
    const theirs = isTechnicianRequest(req) ? outlines : [];
    for (const outline of theirs) if (!own.some((id) => outline.snapshotUrl?.includes(`/${id}/`))) outline.snapshotUrl = null;
    for (const outline of theirs) if (!own.includes(outline.scheduledServiceId)) { delete outline.scheduledServiceId; delete outline.serviceDate; }
    return res.json(payload);
  } catch (err) { next(err); }
});

// PUT /api/admin/dispatch/customers/:customerId/property-zones — office desk
// backfill: apply satellite marks outside a completion (re-mark a drifted
// property, or backfill shapes onto zones created before the capture UI
// existed). Reuses the completion upsert so there is exactly one write path
// for zone shapes; unlike the completion's post-commit fail-soft sync, this
// IS the primary action, so it runs in its own transaction and fails loudly.
router.put('/customers/:customerId/property-zones', ownCustomerOnly, savedMapNames, async (req, res, next) => {
  try {
    const { customerId } = req.params;
    const zoneShapes = req.body?.zoneShapes;
    if (!Array.isArray(zoneShapes) || !zoneShapes.length) {
      return res.status(400).json({ error: 'zoneShapes must be a non-empty array', code: 'zone_shapes_invalid' });
    }
    const zoneShapesError = PropertyZones.validateZoneShapesBody(zoneShapes);
    if (zoneShapesError) {
      return res.status(400).json({ error: zoneShapesError, code: 'zone_shapes_invalid' });
    }
    const serviceLine = typeof req.body?.serviceLine === 'string'
      ? req.body.serviceLine.trim().toLowerCase() || null
      : null;
    if (serviceLine && !SERVICE_LINE_IDS.includes(serviceLine)) {
      return res.status(400).json({
        error: `serviceLine must be one of: ${SERVICE_LINE_IDS.join(', ')}`,
        code: 'service_line_invalid',
      });
    }

    // One entry per label: a clear + redraw pair for the same label would
    // end UNMARKED in the write path (upsert applies all shapes, THEN all
    // clears) — reject the ambiguity instead of guessing what was meant.
    const seenLabels = new Set();
    for (const entry of zoneShapes) {
      const key = PropertyZones.normalizeZoneLabel(entry?.areaLabel);
      if (!key) continue;
      if (seenLabels.has(key)) {
        return res.status(400).json({
          error: `zoneShapes has more than one entry for "${String(entry.areaLabel).trim()}" — send one final state per zone`,
          code: 'zone_shapes_duplicate',
        });
      }
      seenLabels.add(key);
    }

    const existingZones = await db('property_zones')
      .where({ customer_id: customerId, is_active: true })
      .select('label', 'geometry_image', 'service_lines');

    // A shape for a label with no existing row CREATES that row — without a
    // scoped service line it lands with service_lines: [], which matches
    // EVERY report line (a pest-only mark would leak onto lawn/tree reports).
    const knownKeys = new Set(existingZones.map((zone) => PropertyZones.normalizeZoneLabel(zone.label)));
    const createsRows = zoneShapes.some((entry) => entry?.clear !== true
      && !knownKeys.has(PropertyZones.normalizeZoneLabel(entry?.areaLabel)));
    if (createsRows && !serviceLine) {
      return res.status(400).json({
        error: 'serviceLine is required when the payload introduces a new zone label',
        code: 'service_line_required',
      });
    }

    // Partial saves are rejected: the report's satellite overlay goes
    // image-only once ANY zone carries a mark and drops the rest, so a save
    // that leaves some zones unmarked while others end marked would silently
    // omit treated zones from the customer's coverage map. All-marked or
    // all-cleared are both acceptable end states. Scoped to the selected
    // service line the way reports scope zones — an unmarked lawn-only row
    // never co-renders on a pest overlay, so it must not block a pest save.
    const gaps = PropertyZones.zoneShapeCoverageGaps(existingZones, zoneShapes, { serviceLine });
    if (gaps) {
      return res.status(400).json({
        error: `every zone needs a mark (or an explicit clear) before saving — missing: ${gaps.join(', ')}`,
        code: 'zone_shapes_incomplete',
        missing: gaps,
      });
    }

    const summary = await db.transaction(async (trx) => await lockOwnCustomer(trx, req, customerId)
      && PropertyZones.upsertZonesForCompletion(trx, {
        customerId,
        serviceLine,
        areaLabels: [],
        zoneShapes,
      }));
    if (!summary) return res.status(404).json({ error: 'Customer not found' });
    return res.json({ ok: true, summary });
  } catch (err) { next(err); }
});

// PUT /api/admin/dispatch/customers/:customerId/termite-stations — office
// desk flow for the bait station map (station-map-v1): drop/move/retire pins
// outside a completion. This is how a taken-over account gets its stations
// on the map before our first visit — Virginia marks them from the satellite
// view and the tech confirms positions in the field. Statuses are rejected
// here (no visit to hang a check on); unlike the completion's post-commit
// fail-soft sync this IS the primary action, so it runs in its own
// transaction and fails loudly.
router.put('/customers/:customerId/termite-stations', ownCustomerOnly, savedMapNames, async (req, res, next) => {
  try {
    const customer = await db('customers').where({ id: req.params.customerId }).select('id').first();
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    const summary = await saveStationMap(db, { customerId: customer.id, body: req.body, mayWrite: (trx) => lockOwnCustomer(trx, req, customer.id) });
    return res.json({ ok: true, summary });
  } catch (err) {
    if (sendStationMapRefusal(res, err)) return undefined;
    return next(err);
  }
});

// PUT /api/admin/dispatch/:serviceId/station-plan — the technician's own arrangement of an install visit's PLANNED
// stations (body: { stations: [{ shape }], seen: [shape] }, `seen` the pins the map showed), a visit of their own only. Nothing is installed by it: finishing the visit does.
router.put('/:serviceId/station-plan', async (req, res, next) => {
  try {
    const visit = await db('scheduled_services')
      .where('scheduled_services.id', req.params.serviceId)
      .modify((q) => { if (isTechnicianRequest(req)) technicianCurrentVisitFilter(req, q); })
      .first('id');
    if (!visit) return res.status(404).json({ error: 'Service not found' });
    const entries = req.body?.stations;
    const invalid = TermiteStations.validateStationEntriesBody(entries, { allowStatus: false });
    const { seen } = req.body || {};
    if (invalid || !Array.isArray(seen) || !entries?.length || entries.some((entry) => entry.id != null || !entry.shape)) {
      return res.status(400).json({ error: invalid || 'stations must be the planned stations, each with its shape', code: 'termite_stations_invalid' });
    }
    if (!(await require('../services/station-plan').savePlan(db, { visitId: visit.id, entries, seen }))) {
      return res.status(409).json({ error: 'The stations on this property changed, so they are loaded again. Check the map.', code: 'station_roster_changed' });
    }
    return res.json({ ok: true });
  } catch (err) { return next(err); }
});

// PUT /api/admin/dispatch/:serviceId/stations — the same save from a bait station
// visit's Complete service sheet. A technician may edit the map only of a visit that
// is currently theirs (the property-map read's own rule); any technician may retire.
router.put('/:serviceId/stations', async (req, res, next) => {
  try {
    const visit = await db('scheduled_services')
      .where('scheduled_services.id', req.params.serviceId)
      .modify((q) => { if (isTechnicianRequest(req)) technicianCurrentVisitFilter(req, q); })
      .first('id', 'customer_id');
    if (!visit?.customer_id) return res.status(404).json({ error: 'Service not found' });
    const summary = await saveStationMap(db, { customerId: visit.customer_id, body: req.body, strict: true,
      // The pictures of stations found in the visit's video or photos. The map is saved either way.
      onSaved: (idOf) => keepStations({ visitId: visit.id, stations: req.body.stations, idOf }).catch((err) => logger.warn('[dispatch] station pictures not kept', { serviceId: visit.id, error: err.message })) });
    logger.info('[dispatch] station map saved from a visit', { serviceId: visit.id, technicianId: req.technicianId, ...summary });
    return res.json({ ok: true, summary });
  } catch (err) {
    if (sendStationMapRefusal(res, err)) return undefined;
    return next(err);
  }
});

// POST /api/admin/dispatch/recap-preview
router.post('/recap-preview', async (req, res, next) => {
  try {
    const body = req.body || {};
    // The preview runs the paid model chain: a technician needs a visit of
    // their own; admins keep the id-less path (codex #5568 r7 P1).
    if (isTechnicianRequest(req)) {
      const owned = body.serviceId
        ? await technicianCurrentVisitFilter(req, db('scheduled_services').where('scheduled_services.id', body.serviceId)).first('scheduled_services.id')
        : null;
      if (!owned) return res.status(404).json({ error: 'Scheduled service not found' });
    }
    // Season/weather/expectations context (owner directive 2026-07-21).
    // serviceId → customer geocode for the weather line; without it the
    // season + what-to-expect context still applies. Best-effort only.
    let visitContext = '';
    try {
      let customerId = null;
      if (body.serviceId) {
        const svcRow = await technicianCurrentVisitFilter(req, db('scheduled_services').where('scheduled_services.id', body.serviceId)).first('customer_id');
        customerId = svcRow?.customer_id || null;
      }
      visitContext = await buildRecapVisitContext({ serviceType: body.serviceType, customerId });
    } catch { /* context is polish — never block the draft */ }
    const result = await CompletionRecap.generateRecap({ ...body, visitContext });
    res.json({
      recap: result.recap,
      source: result.source,
      smsPreview: CompletionRecap.composeCompletionSmsPreview({
        recap: result.recap,
        willInvoice: !!req.body?.willInvoice,
        willReview: !!req.body?.willReview && !req.body?.willInvoice,
      }),
    });
  } catch (err) { next(err); }
});

function orderDispatchDayRows(services) {
  if (!Array.isArray(services) || services.length <= 1) return Array.isArray(services) ? services : [];
  const { effectiveDayOrder } = require('../services/route-reorder-window-fit');
  const liveByTech = new Map();
  for (const s of services) {
    if (!s || !s.technician_id || !['pending', 'confirmed', 'en_route', 'on_site'].includes(s.status)) continue;
    const key = String(s.technician_id);
    if (!liveByTech.has(key)) liveByTech.set(key, []);
    liveByTech.get(key).push(s);
  }
  const orderedByTech = new Map();
  for (const [key, list] of liveByTech) orderedByTech.set(key, effectiveDayOrder(list));
  const emittedTech = new Set();
  const out = [];
  for (const s of services) {
    if (s && s.technician_id && liveByTech.has(String(s.technician_id))
      && ['pending', 'confirmed', 'en_route', 'on_site'].includes(s.status)) {
      const key = String(s.technician_id);
      if (!emittedTech.has(key)) {
        emittedTech.add(key);
        out.push(...orderedByTech.get(key));
      }
    } else {
      out.push(s);
    }
  }
  return out;
}

// GET /api/admin/dispatch/today (or /:date)
router.get('/:date?', async (req, res, next) => {
  try {
    // Validate date param — reject non-date strings like "technicians", "products", etc.
    const rawDate = req.params.date;
    if (rawDate && !/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) return next();
    const date = rawDate || etDateString();

    const services = await db('scheduled_services')
      .where({ 'scheduled_services.scheduled_date': date })
      // A technician token is scoped to their OWN current assignments, same
      // as the admin-schedule day feed (scopeToAssignedTech) — this route
      // has no client caller by date any more, but stays reachable directly
      // and must never hand one tech another tech's customers, access codes,
      // rates or invoice totals for any day (ADMIN-BUG-R04).
      .modify((q) => technicianCurrentVisitFilter(req, q))
      // GATE_VISIT_HOLD: a held visit is off the dispatch day feed (gate off: no clause).
      .modify((q) => visitHold.excludeHeld(q, 'scheduled_services'))
      .leftJoin('customers', 'scheduled_services.customer_id', 'customers.id')
      .leftJoin('technicians', 'scheduled_services.technician_id', 'technicians.id')
      .select(
        'scheduled_services.*',
        'customers.first_name', 'customers.last_name', 'customers.phone as customer_phone',
        // Visit-specific address (stamped at booking for property-aware
        // visits, e.g. a customer's rental) wins over the customer's primary
        // mirror — same output field names, so every consumer keeps working.
        db.raw('COALESCE(scheduled_services.service_address_line1, customers.address_line1) as address_line1'),
        // Divergent stamps keep THEIR unit line; non-divergent stamps fall
        // back to the primary's unit (codex round-4/round-5 P2).
        db.raw(`${stampedLine2Sql('scheduled_services', 'customers')} as address_line2`),
        db.raw('COALESCE(scheduled_services.service_address_city, customers.city) as city'),
        db.raw('COALESCE(scheduled_services.service_address_state, customers.state) as state'),
        db.raw('COALESCE(scheduled_services.service_address_zip, customers.zip) as zip'),
        'customers.address_line1 as customer_address_line1',
        'customers.address_line2 as customer_address_line2',
        'customers.city as customer_city',
        'customers.zip as customer_zip',
        'customers.waveguard_tier', 'customers.monthly_rate', 'customers.lawn_type',
        'customers.autopay_enabled', 'customers.autopay_paused_until',
        'customers.autopay_payment_method_id',
        'customers.ach_status',
        'technicians.name as tech_name'
      )
      .orderByRaw('COALESCE(route_order, 999), window_start');

    // Partly numbered or clock-inverted days fall back to clock order per tech
    // while keeping route_order as a same-hour tiebreak (owner 2026-11-29).
    const orderedServices = orderDispatchDayRows(services);

    // Truck-GPS time on site for the completed visits (one query); the visit card marks its source.
    const gpsOnSite = await loadGpsOnSiteMinutes(db, orderedServices.filter((s) => s.status === 'completed').map((s) => s.id));
    // Enrich with property preferences and last service
    const activeHomesByCustomer = isTechnicianRequest(req)
      ? await loadActiveHomesByCustomerIds(db, orderedServices.map((s) => s.customer_id))
      : null;
    const techPrimaryAllowedIds = await loadTechPrimaryAccessIds(db, req, orderedServices, activeHomesByCustomer);
    const techRecheckCandidates = [];
    const {
      prefsByCustomer,
      lastServicesBatch,
      statusLogsByJob,
      checkoutInvoicesByService,
      paymentMethodsResult,
      projectsByService,
    } = await loadDispatchDayBatches(db, orderedServices);
    const resolveCachedProfile = makeMemoizedProfileResolver((svc) => resolveCompletionProfileForScheduledService(svc));
    const enriched = await runBoundedPool(effectivePoolConcurrency(db), orderedServices.map((s) => async () => {
      const prefs = prefsByCustomer.get(String(s.customer_id)) || null;
      // Any-line latest keeps the "Last:" card + new-customer detection
      // semantics; the line-scoped record feeds the service dashboard so a
      // pest visit never shows the customer's lawn notes (multi-service
      // customers were leaking cross-line notes into the Protocol panel).
      // Paged same-line search — a fixed window silently lost history for
      // high-cadence customers (two weekly lines ≈ 104 rows between annual
      // termite visits).
      const { lastService, lastLineService } = await lastServicesBatch.resolve(s.customer_id, s.service_type);
      const statusLog = statusLogsByJob.get(String(s.id)) || [];
      const checkoutInvoice = checkoutInvoicesByService.get(String(s.id)) || null;
      const autopayActive = resolveDispatchAutopay(s, paymentMethodsResult);
      const { profile: completionProfile, failed: dispatchProfileLookupFailed } = await resolveCachedProfile(s);
      // Trace verdict for the dispatch surface (codex P2 r24):
      // CompletionPanel opened from DispatchPageV2 reads THIS feed, and
      // the client treats an absent flag as eligible — without the
      // verdict, gate-on dispatch completions still exposed the tracer
      // on ineligible lanes (the save route then 403s) and ran outline
      // lanes through the perimeter workflow into the capture-mode
      // validator. Same shared helpers as the schedule feeds; fail-soft
      // (absent flags = eligible; capture stays the fail-open surface).
      let dispatchTraceVerdict = null;
      let dispatchAddonVerdicts = [];
      // Required at THIS scope, not inside the try below: the feed fields are
      // spread into the row far outside that block.
      const { traceFeedFields } = require('../services/service-report/trace-eligibility');
      try {
        const {
          resolveTraceEligibility, resolveAddonVerdicts, traceEligibilityGateOn,
        } = require('../services/service-report/trace-eligibility');
        const { photoMarksGateOn } = require('../services/service-report/photo-marks');
        // A profile OUTAGE omits the verdict (fail open, codex P2 r28)
        // instead of classifying a typed primary from its editable label
        // — the save route catches the same outage and fails open.
        // Also needed with only the marks gate on, so a photo lane hides the
        // satellite tracer (codex P2).
        if ((traceEligibilityGateOn() || photoMarksGateOn()) && !dispatchProfileLookupFailed) {
          // Primary and add-ons stay SEPARATE for traceFeedFields (codex P1
          // r7): collapsing first makes the tracer affordance depend on line
          // order. dispatchTraceVerdict keeps the collapsed value for any
          // other consumer.
          dispatchAddonVerdicts = await resolveAddonVerdicts(s.id, db);
          dispatchTraceVerdict = resolveTraceEligibility({
            serviceKey: completionProfile?.serviceKey || null,
            findingsType: completionProfile?.findingsType || null,
            displayName: s.service_type || '',
          });
        }
      } catch { dispatchTraceVerdict = null; dispatchAddonVerdicts = []; }
      // Only fan out the series-context lookup for visits that are actually
      // prepaid — most rows aren't, and we don't want N extra family-fetches
      // per day on the dispatch list.
      const prepaidSeriesContext = s.prepaid_amount != null && Number(s.prepaid_amount) > 0
        ? await buildPrepaidSeriesContext(db, s).catch(() => null)
        : null;
      const linkedProject = projectsByService.get(String(s.id)) || null;

      // Build property notes — technicians receive raw entry codes only for
      // non-ended visits in [yesterday..tomorrow] ET at the matching home.
      const knownCodes = isTechnicianRequest(req) ? collectStoredAccessCodes(prefs, s) : null;
      const allowTechVisitWindow = technicianMayReadVisitAccessCodes(req, s);
      const allowTechPrimaryPrefs = !isTechnicianRequest(req) || (allowTechVisitWindow && techPrimaryAllowedIds.has(s.id));
      const alertPrefs = allowTechPrimaryPrefs ? prefs : stripAccessCodePrefs(prefs, knownCodes);
      const alerts = buildDispatchPropertyAlerts(alertPrefs, s.notes, { redactNotes: !allowTechVisitWindow, knownCodes });
      const rowNotes = allowTechVisitWindow ? (s.notes || '') : (redactFreeTextAccessCodes(s.notes || '', knownCodes) || '');
      const rowLastNotes = previewText(
        isTechnicianRequest(req) ? redactFreeTextAccessCodes(lastService?.technician_notes, knownCodes) : lastService?.technician_notes,
      );

      const row = {
        id: s.id,
        routeOrder: s.route_order,
        customerName: `${s.first_name} ${s.last_name}`,
        customerId: s.customer_id,
        customerPhone: s.customer_phone,
        address: [[s.address_line1, s.address_line2].filter(Boolean).join(" "), s.city, [s.state, s.zip].filter(Boolean).join(" ")].filter(Boolean).join(", "),
        city: s.city,
        serviceType: s.service_type,
        scheduledDate: s.scheduled_date,
        windowStart: s.window_start,
        windowEnd: s.window_end,
        status: s.status,
        notes: rowNotes,
        createdAt: s.created_at,
        technicianId: s.technician_id,
        technicianName: s.tech_name,
        customerConfirmed: s.customer_confirmed,
        waveguardTier: s.waveguard_tier,
        monthlyRate: parseFloat(s.monthly_rate || 0),
        isCallback: !!s.is_callback,
        autopayActive,
        autopayEnabled: s.autopay_enabled !== false,
        // A photo lane must not offer the satellite tracer (codex P2).
        ...traceFeedFields(dispatchTraceVerdict, dispatchAddonVerdicts),
        estimatedPrice: s.estimated_price != null ? Number(s.estimated_price) : null,
        prepaidAmount: s.prepaid_amount != null ? Number(s.prepaid_amount) : null,
        prepaidMethod: s.prepaid_method || null,
        prepaidNote: s.prepaid_note || null,
        prepaidAt: s.prepaid_at || null,
        prepaidSeriesContext,
        createInvoiceOnComplete: !!s.create_invoice_on_complete,
        checkoutInvoiceId: checkoutInvoice?.id || null,
        checkoutInvoiceStatus: checkoutInvoice?.status || null,
        checkoutInvoiceTotal: checkoutInvoice?.total != null ? Number(checkoutInvoice.total) : null,
        completionProfile,
        // Whether the inspection-credit lane is actually live. The closeout
        // panel renders its promise checkbox only on true (Codex #3175 P1):
        // an offered, pre-checked promise the server silently ignores reads
        // to the tech — and then to the customer — as a credit that was
        // recorded. Same rule as the card-on-file checkbox.
        inspectionCreditAvailable: require('../config/feature-gates').isEnabled('inspectionCredit'),
        // A resolver OUTAGE is not "no profile" (Codex #3178 r33 P2,
        // mirroring the schedule feed): the CompletionPanel hides the
        // credit toggle when the profile is null, and without this marker
        // the submit payload would fabricate an explicit default-true for
        // a control the tech never saw.
        completionProfileLookupFailed: dispatchProfileLookupFailed === true,
        // Typed-findings schema embedded per appointment so mobile completion
        // never blocks on a registry fetch (bad-network field conditions).
        // Null for everything except cut-over specialty types.
        findingsSchema: completionProfile?.findingsType
          // serviceKey scopes combo-module sections (owner spec §3) — a pure
          // trap check never sees the exclusion/sanitation modules.
          ? ActivityIndicators.findingsSchemaForType(completionProfile.findingsType, { serviceKey: completionProfile.serviceKey })
          : null,
        // Companion section schemas (combined-service-completions.md),
        // embedded beside findingsSchema for the same reason: mobile
        // completion must never block on a registry fetch.
        companionSchemas: completionProfile
          ? (completionProfile.companions || [])
            .map((c) => {
              const schema = ActivityIndicators.findingsSchemaForType(c.type, { serviceKey: completionProfile.serviceKey, companion: true });
              // delivery rides along (same contract as the schedule feed) so
              // the client's generation gate can skip internal_only
              // companions instead of arming a request the server 400s
              // (codex r27 #3420). The global kill env coerces the
              // advertised posture the same way completion freezes it
              // (codex r74) — the client must not open Generate for a
              // companion whose body completion will refuse to attach.
              return schema
                ? {
                  ...schema,
                  delivery: process.env.SPECIALTY_REPORT_DELIVERY_DISABLED === 'true'
                    ? 'internal_only' : (c.delivery || 'auto_send'),
                }
                : null;
            })
            .filter(Boolean)
          : null,
        linkedProject: linkedProject ? {
          id: linkedProject.id,
          status: linkedProject.status,
          projectType: linkedProject.project_type,
          title: linkedProject.title,
          hasReportToken: !!linkedProject.report_token,
          serviceRecordId: linkedProject.service_record_id || null,
          portalVisible: linkedProject.portal_visible === true,
        } : null,
        isRecurring: !!s.is_recurring,
        recurringParentId: s.recurring_parent_id || null,
        recurringPattern: s.recurring_pattern || null,
        lawnType: s.lawn_type,
        propertyAlerts: alerts,
        lastServiceDate: lastService?.service_date || null,
        lastServiceType: lastService?.service_type || null,
        // Technician-authored notes get the word-boundary preview only — the
        // scheduler-audit filter is for scheduled_services.notes (where ops
        // sessions write audit trails), and would false-positive on genuine
        // tech prose like "No SMS sent because the phone is disconnected".
        lastServiceNotes: rowLastNotes,
        // Line-scoped last visit for the service dashboards (Protocol panel):
        // null when the customer has no completed history on THIS line.
        lastLineServiceDate: lastLineService?.service_date || null,
        lastLineServiceType: lastLineService?.service_type || null,
        lastLineServiceNotes: previewText(
          isTechnicianRequest(req) ? redactFreeTextAccessCodes(lastLineService?.technician_notes, knownCodes) : lastLineService?.technician_notes,
        ),
        actualStartTime: s.actual_start_time,
        actualEndTime: s.actual_end_time,
        serviceTimeMinutes: s.service_time_minutes,
        // { minutes, evidence }: hand correction, else truck GPS, else the number above (evidence 'not_gps').
        timeOnSite: s.status === 'completed' ? resolveVisitTimeOnSite({
          adjustedMinutes: s.time_on_site_adjusted_minutes, gpsMinutes: gpsOnSite.get(s.id), fallbackMinutes: s.service_time_minutes,
        }) : null,
        checkInTime: s.check_in_time || s.actual_start_time,
        checkOutTime: s.check_out_time || s.actual_end_time,
        statusLog: statusLog.map(l => ({
          status: l.status,
          at: l.at,
          notes: allowTechVisitWindow ? (l.notes || null) : (redactFreeTextAccessCodes(l.notes, knownCodes) || null),
        })),
      };
      if (isTechnicianRequest(req)) {
        techRecheckCandidates.push({
          visit: s, row, prefs, hadWindow: allowTechVisitWindow, hadPrimary: allowTechPrimaryPrefs,
        });
      }
      return row;
    }));

    await require('../services/onsite-contact').attachOnSiteContactsForRequest(db, enriched, req);
    const droppedIds = await recheckTechFeedAccessRows(db, req, techRecheckCandidates, (candidate, { lostWindow }) => {
      const knownCodes = collectStoredAccessCodes(candidate.prefs, candidate.visit);
      const safeNotes = lostWindow ? redactFreeTextAccessCodes(candidate.visit.notes || '', knownCodes) : candidate.visit.notes;
      candidate.row.propertyAlerts = buildDispatchPropertyAlerts(stripAccessCodePrefs(candidate.prefs, knownCodes), safeNotes, { redactNotes: lostWindow, knownCodes });
      if (lostWindow) {
        candidate.row.notes = safeNotes || '';
        candidate.row.lastServiceNotes = redactFreeTextAccessCodes(candidate.row.lastServiceNotes, knownCodes);
        candidate.row.lastLineServiceNotes = redactFreeTextAccessCodes(candidate.row.lastLineServiceNotes, knownCodes);
        if (Array.isArray(candidate.row.statusLog)) {
          candidate.row.statusLog = candidate.row.statusLog.map((l) => ({ ...l, notes: redactFreeTextAccessCodes(l.notes, knownCodes) || null }));
        }
      }
    });
    const visibleEnriched = droppedIds.size ? enriched.filter((r) => !droppedIds.has(r.id)) : enriched;
    // Tech summary
    const techs = {};
    visibleEnriched.forEach(s => {
      if (!s.technicianId) return;
      if (!techs[s.technicianId]) {
        techs[s.technicianId] = {
          technicianId: s.technicianId, technicianName: s.technicianName,
          initials: s.technicianName?.split(' ').map(n => n[0]).join('') || '?', serviceCount: 0, completedCount: 0,
        };
      }
      techs[s.technicianId].serviceCount++;
      if (s.status === 'completed') techs[s.technicianId].completedCount++;
    });

    res.json({ date, services: visibleEnriched, techSummary: Object.values(techs) });
  } catch (err) { next(err); }
});

// PATCH /api/admin/dispatch/:serviceId/note — save the staff-facing appointment note
router.patch('/:serviceId/note', async (req, res, next) => {
  try {
    const { notes } = req.body;
    const text = (notes == null ? '' : String(notes)).slice(0, 2000);
    let updatedNotes = null;
    // codex-review (PR #4673): the row is now locked FOR UPDATE and
    // re-verified through the canonical technician ownership predicate
    // (ADMIN-BUG-R35 fixed the bare technician_id compare; this closes the
    // remaining reassignment race — a mismatch lands INSIDE the same lock
    // this update runs under, not a second unlocked SELECT that only
    // narrows the window). codex round 4 P2: the note is a non-lifecycle
    // edit the feed keeps open on a recently COMPLETED visit (7-day
    // window, MobileAppointmentDetailSheet / ScheduleCustomerSidebar), so
    // it uses the read-window predicate (allowCompleted →
    // technicianCurrentVisitFilter) rather than the live one — still
    // fenced to the technician's own, non-dead, in-window rows.
    await db.transaction(async (trx) => {
      const lockedVisit = await lockOwnedLiveVisit(
        trx,
        req,
        req.params.serviceId,
        ['id', 'customer_id', 'property_id', 'scheduled_date', 'window_start', 'status', 'technician_id', 'notes'],
        { allowCompleted: true },
      );
      await require('../services/scheduling/schedule-notes-and-alerts').assertSafeScheduleNoteWrite(
        trx,
        req,
        lockedVisit,
        text,
        { mode: 'note_only', notesChanged: true },
      );
      const updated = await trx('scheduled_services')
        .where({ id: req.params.serviceId })
        .update({ notes: text, updated_at: new Date() })
        .returning(['id', 'notes']);
      updatedNotes = updated[0]?.notes ?? text;
    });
    res.json({ success: true, notes: updatedNotes });
  } catch (err) {
    if (err && err.status && err.code) {
      return res.status(err.status).json({ error: err.message, code: err.code });
    }
    next(err);
  }
});

// PATCH /api/admin/dispatch/:serviceId/time-on-site — after-the-fact
// correction of a completed visit's recorded duration (forgotten-closeout
// fix, second leg: the visit already closed out with the inflated timer).
// The office, or the visit's own technician, whose save leaves the job timer
// (and so the timesheet) alone. A pure data correction by design: no status transition, no
// markComplete, and NO customer communications of any kind — the visit's
// comms already fired (or were suppressed) at its real completion.
//
// What it rewrites (single transaction):
//  - scheduled_services: both duration families (service_time_minutes +
//    actual_duration_minutes), and — only when the row carries a real
//    start AND start + minutes is not in the future — every kept end stamp
//    (actual_end_time/check_out_time/completed_at) to start + minutes, so
//    timestamp-pair readers agree with the corrected duration. Rows without
//    a usable start (incl. backfilled closeouts with stripped stamps) get
//    duration columns only — never fabricated timestamps.
//  - service_records (latest row, when present): structured_notes.timeOnSite
//    (what the report's on-site metric reads), a durable timeOnSiteAdjusted
//    marker with the first pre-edit value in timeOnSitePrior, the same end
//    stamps, and pdf_storage_key → NULL so the cached report PDF re-renders
//    with the corrected figure (its cache signature does not vary on
//    duration).
// Post-commit: job costing recalc (labor books from the corrected value —
// the durable structured_notes.timeOnSiteAdjusted marker re-derives an
// overrideLaborMinutes that outranks even a job-tied time entry, here and
// on every later no-opts recalculation; see calculateJobCost) and an
// activity_log audit entry — both best-effort, never failing the edit.
// Known scope-out: estimate-actuals only re-reconciles rows inside its
// 7-day nightly rescan window.
router.patch('/:serviceId/time-on-site', async (req, res, next) => {
  try {
    const svc = await db('scheduled_services').where({ id: req.params.serviceId }).first();
    if (!svc) return res.status(404).json({ error: 'Service not found' });

    // Canonical record resolution (codex P2 #3152 round 2): visits completed
    // before migration 20260427000007 have service_records rows with a NULL
    // scheduled_service_id, so an FK-only lookup would miss a record that
    // exists and leave the customer report (and job costing's marker read)
    // uncorrected. resolveServiceRecord is job-costing's own resolver — FK
    // first, then the legacy (customer, date, type) soft-join with ambiguity
    // detection — so the record this edit stamps is the SAME record
    // calculateJobCost reads the marker from. An AMBIGUOUS legacy match is
    // left untouched (job-costing skips those too: correcting the newest of
    // several colliding records would stamp the wrong visit); the
    // scheduled_services columns still correct, and the response says the
    // record leg was skipped. Lookup failures PROPAGATE (codex P2 #3152):
    // a thrown error here is a real DB failure — a 500 the admin retries,
    // never a 200 that silently skipped the report-side correction.
    // Schema lookup failures PROPAGATE too (codex P2 #3152 round 4): a
    // degraded {} would make resolveServiceRecord skip the authoritative FK
    // lookup AND strip the pdf-invalidation / timing / FK-heal legs off the
    // record update — a partial correction behind a 200. A transient
    // metadata failure must 500 so the admin retries whole.
    const serviceRecordCols = await db('service_records').columnInfo();

    const plan = timeOnSiteEditPlan({ minutes: req.body?.minutes, service: svc });
    if (plan.error) return res.status(plan.status).json(plan.error);

    let previousMinutes = null;
    let recordUpdated = false;
    let recordAmbiguous = false;
    let newEnd = null;
    let committedCorrectionSeq = null;
    let timerEntriesSnapshot = null;
    await db.transaction(async (trx) => {
      // Prior minutes come from the LOCKED row (codex P2 #3152 round 10):
      // two concurrent corrections serialize on this lock, and each audit
      // entry must record the value it actually superseded — the first
      // correction's committed minutes, not a shared pre-lock snapshot.
      const lockedSvc = await trx('scheduled_services').where({ id: svc.id }).forUpdate().first();
      // The revision this save commits — the raw COALESCE(seq,0)+1 bump
      // writes the same value; safe to compute here under the row lock.
      committedCorrectionSeq = (Number(lockedSvc?.time_on_site_correction_seq) || 0) + 1;
      // Linked-timer snapshot INSIDE the correction transaction (codex P2
      // #3152 round 23): this is the sync's version boundary — a payroll
      // edit after this commit outdates the snapshot and rejects the sync.
      // (No try/catch: a failed statement would poison the transaction
      // anyway, and time_entries is a core table like the others read here.)
      timerEntriesSnapshot = await trx('time_entries')
        .where({ job_id: svc.id, entry_type: 'job' })
        .whereNot('status', 'voided')
        .select('id', 'clock_in', 'clock_out', 'duration_minutes', 'status', 'updated_at');
      previousMinutes = positiveNumber(lockedSvc?.service_time_minutes)
        || positiveNumber(lockedSvc?.actual_duration_minutes) || null;
      assertStillTheirVisit(req, lockedSvc);
      // Record resolution runs UNDER the same row lock (codex P2 #3152
      // round 13): the status-route-first flow leaves the visit completed
      // while a later /complete finalization creates its service_records
      // row inside a transaction that updates this same scheduled_services
      // row. Resolving before the lock could permanently miss that fresh
      // record; blocking here until the finalization commits, then
      // resolving through the trx, sees whatever record exists once it
      // settled. Runs BEFORE any write so a resolution failure aborts the
      // whole correction.
      const { record: resolvedRecord, viaFk: recordViaFk, ambiguous } = await require('../services/job-costing')
        .resolveServiceRecord(trx, lockedSvc || svc, serviceRecordCols);
      recordAmbiguous = ambiguous;
      const record = ambiguous ? null : resolvedRecord;
      if (ambiguous) {
        logger.warn(`[time-on-site] ambiguous legacy service_record match for service ${svc.id} — correcting scheduled_services only`);
      }
      // End instant from the LOCKED row too — its start fields are the
      // settled truth after any in-flight finalization.
      newEnd = adjustedCompletionEndInstant(lockedSvc || svc, plan.minutes);
      const serviceUpdate = {
        service_time_minutes: plan.minutes,
        actual_duration_minutes: plan.minutes,
        // Durable stamp on the visit ROW (codex P2 #3152 round 5): the
        // structured_notes marker can't exist when the record leg is skipped
        // (no/ambiguous legacy record), and without a durable signal every
        // later no-opts job-cost recalculation re-books labor from the
        // inflated job-linked time entry. calculateJobCost reads this column
        // off the row it already holds.
        time_on_site_adjusted_minutes: plan.minutes,
        // Monotonic revision (codex P2 #3152 round 17): the fences compare
        // THIS, not the minutes value — a same-minutes re-save (repairing
        // previously clamped end fields) must still read as a new
        // correction to any in-flight finalization or tracker write.
        time_on_site_correction_seq: trx.raw('COALESCE(time_on_site_correction_seq, 0) + 1'),
        updated_at: new Date(),
      };
      let clearedDerivedEnd = false;
      if (newEnd) {
        // Both timestamp families together, plus completed_at — same-day
        // stamps stay on the visit's day, so billing recovery's aging and
        // pricing-reality-check's month bucketing never shift buckets.
        serviceUpdate.actual_end_time = newEnd;
        serviceUpdate.check_out_time = newEnd;
        serviceUpdate.completed_at = newEnd;
      } else {
        // Clamped re-correction (codex P2 #3152 round 25): this save cannot
        // derive a nonfuture end (start + minutes is still ahead of the
        // wall clock). If the CURRENT end stamps are the DERIVED shape a
        // prior correction wrote (start + previously stamped minutes),
        // leaving them would pair the old derived completion instant with
        // the new larger duration — the customer timeline prefers the
        // timestamp pair and would show an inconsistent span. Derived
        // stamps are cleared to the unknown-end posture (explicit duration
        // columns win at read time, as in backfill); completed_at is KEPT —
        // it drives day-window attribution (billing aging, pricing month
        // buckets) and both instants sit on the same service day, while a
        // NULL there has previously hidden visits from Billing Recovery. A
        // genuine wall-clock closeout end never matches the derived shape
        // and is preserved untouched.
        const priorStampedMinutes = Number(lockedSvc?.time_on_site_adjusted_minutes);
        const shapeStart = [lockedSvc?.actual_start_time, lockedSvc?.check_in_time, lockedSvc?.arrived_at]
          .map((v) => finiteDate(v))
          .find(Boolean);
        const currentEnd = finiteDate(lockedSvc?.actual_end_time) || finiteDate(lockedSvc?.check_out_time);
        if (Number.isFinite(priorStampedMinutes) && priorStampedMinutes > 0 && shapeStart && currentEnd
          && Math.abs(currentEnd.getTime() - (shapeStart.getTime() + priorStampedMinutes * 60000)) < 1000) {
          serviceUpdate.actual_end_time = null;
          serviceUpdate.check_out_time = null;
          clearedDerivedEnd = true;
        }
      }
      await trx('scheduled_services').where({ id: svc.id }).update(serviceUpdate);

      if (record) {
        const recordCols = serviceRecordCols;
        const recordUpdate = {
          // ATOMIC key merge (codex P1 #3152, same clobber class as
          // pdf-queue.js clearLawnPdfCorrectionMarker): a whole-column
          // read-modify-write races the completion flow's post-commit
          // structured_notes writers (SMS status, photo notes) — either side
          // could erase the other's keys. This single statement merges ONLY
          // the correction keys against the column's CURRENT value, and
          // captures timeOnSitePrior from that same value — first edit only
          // (`-> 'timeOnSitePrior' IS NOT NULL` detects the key even when it
          // holds JSON null, which is exactly what a no-prior first edit
          // writes).
          structured_notes: trx.raw(
            `(COALESCE(structured_notes::jsonb, '{}'::jsonb) || ?::jsonb)
             || jsonb_build_object('timeOnSiteRev',
                  COALESCE(NULLIF(COALESCE(structured_notes::jsonb, '{}'::jsonb) ->> 'timeOnSiteRev', ''), '0')::int + 1)
             || (CASE WHEN COALESCE(structured_notes::jsonb, '{}'::jsonb) -> 'timeOnSitePrior' IS NOT NULL
                  THEN '{}'::jsonb
                  ELSE jsonb_build_object('timeOnSitePrior', COALESCE(structured_notes::jsonb -> 'timeOnSite', 'null'::jsonb))
                END)`,
            [JSON.stringify({ timeOnSite: plan.minutes, timeOnSiteAdjusted: true })],
          ),
        };
        if (newEnd) {
          for (const field of BACKFILL_RECORD_END_FIELDS) {
            if (recordCols[field]) recordUpdate[field] = newEnd;
          }
        } else if (clearedDerivedEnd) {
          // Mirror the row-side clearing (codex P2 #3152 round 25): the
          // record's end fields carry the same prior-derived instant and
          // feed the customer timeline directly. completed_at is EXEMPT on
          // the record too (codex P2 round 26) — it is the durable
          // completion stamp report logic keys off (mowing-history cap
          // falls back to updated_at without it), same reasoning that
          // keeps the scheduled_services stamp; only the duration-pair
          // end fields clear.
          for (const field of BACKFILL_RECORD_END_FIELDS) {
            if (field !== 'completed_at' && recordCols[field]) recordUpdate[field] = null;
          }
        }
        if (recordCols.pdf_storage_key) recordUpdate.pdf_storage_key = null;
        // FK-heal (codex P2 #3152 round 3): a pre-FK record found through the
        // legacy soft-join gets its scheduled_service_id stamped in the same
        // update, so every later lookup — this endpoint, job costing's marker
        // read — is tuple-independent and a subsequent date/service-type edit
        // can no longer orphan the corrected record.
        if (!recordViaFk && recordCols.scheduled_service_id) {
          recordUpdate.scheduled_service_id = svc.id;
        }
        await trx('service_records').where({ id: record.id }).update(recordUpdate);
        recordUpdated = true;
      }

      // The audit rides the correction transaction (codex P2 #3152 round
      // 19): concurrent corrections serialize on the row lock, so in-trx
      // inserts land in COMMIT order — outside the transaction, whichever
      // request finished its independent costing run first wrote its audit
      // first, and activity_log.created_at could present "45 → 60" before
      // "original → 45". The committed revision is frozen in metadata too,
      // so readers can order by it even across clock skew. Atomic with the
      // correction on purpose: an audit that can't be written rolls the
      // correction back rather than leaving an unaudited financial-adjacent
      // change (previousMinutes accuracy is already load-bearing per round
      // 10 — this is the same posture).
      await trx('activity_log').insert({
        admin_user_id: req.technicianId,
        customer_id: svc.customer_id,
        action: 'time_on_site_adjusted',
        description: `Time on site corrected to ${plan.minutes} min (was ${previousMinutes != null ? `${previousMinutes} min` : 'unrecorded'}) for ${svc.service_type || 'service'}`,
        metadata: JSON.stringify({
          scheduled_service_id: svc.id,
          previous_minutes: previousMinutes,
          new_minutes: plan.minutes,
          end_stamps_rewritten: !!newEnd,
          // Same value the raw COALESCE(seq,0)+1 bump commits — safe to
          // compute in JS because this transaction holds the row lock.
          correction_seq: committedCorrectionSeq,
        }),
      });
    });

    // Linked job timer (codex P1, pre-push audit round 20): the forgotten
    // closeout that inflated the visit timer usually inflated the linked
    // time_entries row too — job costing overrides it via the durable
    // stamp, but timesheet detail, utilization, and actual-duration
    // analytics read time_entries directly, so the visit would still look
    // uncorrected there. Route the fix through the audited admin-edit
    // workflow WHEN SAFE: exactly one non-voided closed job entry whose
    // recorded span exceeds the corrected minutes. adminEditEntry preserves
    // originals, recomputes the paid duration, and returns the day to
    // pending for re-approval; an approved/immutable week or an ambiguous
    // shape is SURFACED in the response instead of forced — the client
    // warns that the timer needs a separate Timesheets correction.
    // A technician's correction never reaches their own timesheet: paid time is the office's to change.
    const { corrected: timeEntryCorrected, blocked: timeEntryCorrectionBlocked } = isTechnicianRequest(req) ? {} : await syncLinkedJobTimer({
      serviceId: svc.id,
      minutes: plan.minutes,
      committedSeq: committedCorrectionSeq,
      editedBy: req.technicianId,
      entriesSnapshot: timerEntriesSnapshot,
    });

    // A failed recalc is SURFACED, not swallowed (codex P2 #3152 round 9):
    // the correction itself stands (costing is derived state any later
    // recalc heals from the durable stamp), but the response says so and
    // the client warns instead of promising updated job costing.
    let costingUpdated = false;
    try {
      const JobCosting = require('../services/job-costing');
      // NO request-local minutes here (codex P2 #3152 round 7): concurrent
      // corrections of the same visit serialize their transactions on the
      // scheduled_services row lock, but their post-commit recalcs can
      // interleave — an older request's recalc finishing last would bake ITS
      // stale minutes into job_costs while the row carries the newer value.
      // calculateJobCost re-reads the row and derives the override from the
      // durable time_on_site_adjusted_minutes stamp committed above (round
      // 5), so whichever recalc runs last converges on the newest committed
      // correction, and any interleaving self-heals on the next recalc —
      // no request-local state involved. A staleSkipped result still counts
      // as updated: it means a NEWER correction owns the costing and its
      // own recalculation lands (or landed) the truth.
      await JobCosting.calculateJobCost(svc.id);
      costingUpdated = true;
    } catch (err) {
      logger.warn(`[time-on-site] job costing recalc failed for service ${svc.id}: ${err.message}`);
    }
    res.json({
      success: true,
      timeOnSiteMinutes: plan.minutes,
      endStampsRewritten: !!newEnd,
      recordUpdated,
      costingUpdated,
      ...(recordAmbiguous ? { recordAmbiguous: true } : {}),
      ...(timeEntryCorrected != null ? { timeEntryCorrected } : {}),
      ...(timeEntryCorrectionBlocked ? { timeEntryCorrectionBlocked } : {}),
    });
  } catch (err) { next(err); }
});

// GET /api/admin/dispatch/:serviceId/reentry-defaults — the re-entry
// stepper seeds for the completion panel: what a hands-off completion
// would persist for this visit's service type (before any product-label
// REI floor, which only ever raises the exterior side). Tech-or-admin
// (router base auth) unlike the admin-only stored-advisory endpoints
// below, because the steppers are a tech control at closeout; exposes
// line defaults only, never a stored advisory.
router.get('/:serviceId/reentry-defaults', async (req, res, next) => {
  try {
    const svc = await db('scheduled_services').where({ id: req.params.serviceId }).first();
    if (!svc) return res.status(404).json({ error: 'Service not found' });
    // `applicationsRecorded=1` = the panel currently records spray evidence
    // (spray-class product or treatment-applied action) on a visit whose
    // identity alone is no-spray — seeds return to the line defaults so the
    // steppers reappear and the tech can adjust (codex inline r6).
    const applicationsRecorded = ['1', 'true'].includes(String(req.query.applicationsRecorded || '').toLowerCase());
    const lineAdvisoryDefaults = getAdvisoryDefaults(svc.service_type, { applicationsRecorded });
    // `products` = the picked products with their methods: their labels set the time, never under the line default.
    const { parseReentryProducts, reentryLabelSeed, raiseToLabel } = require('../services/reentry-label-seed');
    const lineExterior = Number(lineAdvisoryDefaults?.exterior_reentry_min) || 0;
    const label = await reentryLabelSeed(parseReentryProducts(req.query.products), lineExterior, db, detectServiceLine(svc.service_type));
    res.json({
      exteriorMinutes: label?.minutes ?? lineExterior,
      interiorMinutes: raiseToLabel(lineAdvisoryDefaults, label?.minutes ?? 0).interior_reentry_min,
      ...(label ? { labelTime: label.time } : {}),
    });
  } catch (err) { next(err); }
});

// GET /api/admin/dispatch/:serviceId/reentry — the completed visit's stored
// re-entry windows plus the service-line defaults a fresh completion would
// write. Read-only seed for the appointment editor's re-entry fields; the
// STORED advisory values are returned raw (not scope-normalized) because
// this is the edit surface — the admin corrects what is persisted, and the
// display surfaces keep making their own normalization call.
router.get('/:serviceId/reentry', async (req, res, next) => {
  try {
    const svc = await db('scheduled_services').where({ id: req.params.serviceId }).first();
    if (!svc) return res.status(404).json({ error: 'Service not found' });
    // Type-aware (not just line-aware): cockroach-family visits default to
    // a 120-min interior window (owner rule 2026-08-11) — the editor's
    // defaults must match what a fresh completion would persist.
    const lineAdvisoryDefaults = getAdvisoryDefaults(svc.service_type);
    const defaults = {
      exteriorMinutes: Number(lineAdvisoryDefaults?.exterior_reentry_min) || 0,
      interiorMinutes: Number(lineAdvisoryDefaults?.interior_reentry_min) || 0,
    };
    // Schema lookup failures PROPAGATE (same posture as the time-on-site
    // edit): a degraded {} would silently report "no record" for a visit
    // that has one.
    const serviceRecordCols = await db('service_records').columnInfo();
    if (!serviceRecordCols.advisory) return res.json({ hasRecord: false, defaults });
    const { record, ambiguous } = await require('../services/job-costing')
      .resolveServiceRecord(db, svc, serviceRecordCols);
    if (ambiguous || !record) {
      return res.json({ hasRecord: false, ...(ambiguous ? { recordAmbiguous: true } : {}), defaults });
    }
    // Legacy (pre-service_report_v1) records render from the old dry-time
    // fields, not the advisory — editing one would audit a correction the
    // customer never sees (codex P2 PR #3180). Hide the editor for them.
    if (serviceRecordCols.report_template_version
      && String(record.report_template_version || '') !== 'service_report_v1') {
      return res.json({ hasRecord: false, legacyRecord: true, defaults });
    }
    // An incomplete-visit closeout creates a v1 record with status
    // 'incomplete' that report delivery excludes (same gate as
    // shouldSendServiceReportV1Delivery) — hide the editor there too, or an
    // edit would look successful while no customer surface shows it
    // (codex P2 PR #3180 r2).
    {
      const recordStatus = String(record.status || '').toLowerCase();
      if (recordStatus !== 'completed' && recordStatus !== 'complete') {
        return res.json({ hasRecord: false, incompleteRecord: true, defaults });
      }
    }
    const advisory = parseJsonObject(record.advisory);
    const minutesOrNull = (value) => {
      const n = Number(value);
      return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
    };
    const adjustedMarker = advisory.reentry_adjusted;
    res.json({
      hasRecord: true,
      exteriorMinutes: minutesOrNull(advisory.exterior_reentry_min),
      interiorMinutes: minutesOrNull(advisory.interior_reentry_min),
      adjusted: adjustedMarker === true
        || (!!adjustedMarker && typeof adjustedMarker === 'object'
          && (adjustedMarker.exterior === true || adjustedMarker.interior === true)),
      defaults,
    });
  } catch (err) { next(err); }
});

// PATCH /api/admin/dispatch/:serviceId/reentry — after-the-fact correction
// of a completed visit's re-entry windows (interior/exterior dry-down
// minutes on the report and its Re-Entry card). The office, or the visit's own
// technician, and a pure data
// correction like the time-on-site edit above: no status transition, no
// markComplete, and NO customer communications — the completion comms
// already fired with the advisory as it stood.
//
// Gates (fail-closed, nothing half-lands): completed visits only; a
// service_report_v1 record must exist (legacy records render from the old
// dry-time fields — an "edit" there would audit a change the customer never
// sees); an exterior correction may not undercut the most restrictive label
// REI of the products applied on the visit (same productReentryFloor
// floor the completion path applies).
//
// What it writes (single transaction):
//  - service_records.advisory: the typed exterior/interior minutes plus a
//    durable PER-SIDE `reentry_adjusted: { exterior, interior }` marker that
//    (a) makes a typed window authoritative over scope-derived zeroing in
//    normalizeAdvisoryForTreatmentScope for ITS side only — a one-sided
//    edit never resurrects the untouched side — and (b) is stamped beside a
//    first-edit-only `reentry_prior` snapshot of the pre-correction values.
//    The merge is a single-statement jsonb expression against the column's
//    CURRENT value (same clobber-avoidance posture as the time-on-site
//    structured_notes merge).
//  - service_records.structured_notes: `reentryAdjusted: true` + a per-save
//    `reentryRev` bump — the stale-render fence reentryAdjustedPdfSignature
//    folds into every PDF-key composition site.
//  - pdf_storage_key → NULL so the next view re-renders the report PDF.
//  - FK-heal: a pre-FK record found through the legacy soft-join gets its
//    scheduled_service_id stamped so later lookups are tuple-independent.
// The audit rides the transaction (activity_log `reentry_adjusted`), and
// record resolution runs under the scheduled_services row lock so an
// in-flight completion finalization's fresh record is seen (same reasoning
// as the time-on-site edit). No job-costing leg — re-entry never prices.
router.patch('/:serviceId/reentry', async (req, res, next) => {
  try {
    const svc = await db('scheduled_services').where({ id: req.params.serviceId }).first();
    if (!svc) return res.status(404).json({ error: 'Service not found' });
    const serviceRecordCols = await db('service_records').columnInfo();
    if (!serviceRecordCols.advisory) {
      return res.status(409).json({
        error: 'This deployment has no advisory column to correct',
        code: 'advisory_unsupported',
      });
    }
    const plan = reentryEditPlan({
      exteriorMinutes: req.body?.exteriorMinutes,
      interiorMinutes: req.body?.interiorMinutes,
      service: svc,
    });
    if (plan.error) return res.status(plan.status).json(plan.error);

    let outcome = null;
    await db.transaction(async (trx) => {
      // Row lock first: serializes with a completion finalization that is
      // creating this visit's service_records row inside its own
      // transaction, and with a concurrent re-entry correction.
      const lockedSvc = await trx('scheduled_services').where({ id: svc.id }).forUpdate().first();
      assertStillTheirVisit(req, lockedSvc);
      const { record, viaFk, ambiguous } = await require('../services/job-costing')
        .resolveServiceRecord(trx, lockedSvc || svc, serviceRecordCols);
      if (ambiguous) {
        // Unlike the time-on-site edit there is nothing else to correct —
        // the advisory lives only on the record, so an ambiguous legacy
        // match aborts the whole correction instead of half-landing it.
        outcome = {
          status: 409,
          body: {
            error: 'Several legacy report records match this visit — correct the record manually',
            code: 'record_ambiguous',
          },
        };
        return;
      }
      if (!record) {
        outcome = {
          status: 404,
          body: {
            error: 'No report record found for this visit — there is no re-entry advisory to correct',
            code: 'record_not_found',
          },
        };
        return;
      }
      // Legacy (pre-service_report_v1) records render from the old dry-time
      // fields, not the advisory — a "successful" edit here would audit a
      // correction the customer never sees (codex P2 PR #3180).
      if (serviceRecordCols.report_template_version
        && String(record.report_template_version || '') !== 'service_report_v1') {
        outcome = {
          status: 409,
          body: {
            error: 'This visit predates the current report format — its re-entry guidance is not editable here',
            code: 'record_legacy',
          },
        };
        return;
      }
      // Incomplete-visit closeouts create a v1 record whose status
      // ('incomplete') report delivery excludes — same rule as
      // shouldSendServiceReportV1Delivery. A correction there would audit a
      // change no customer surface shows (codex P2 PR #3180 r2).
      const recordStatus = String(record.status || '').toLowerCase();
      if (recordStatus !== 'completed' && recordStatus !== 'complete') {
        outcome = {
          status: 409,
          body: {
            error: 'This visit closed out as incomplete — its report is not delivered to the customer, so there is no re-entry guidance to correct',
            code: 'record_incomplete',
          },
        };
        return;
      }
      // Manufacturer REI floor (codex P1 PR #3180): the completion path
      // floors the exterior window against the most restrictive label REI of
      // the products actually applied (productReentryFloor) — a
      // correction must not undercut it, or the permanent report says an
      // area is ready before the label permits. Interior is not floored,
      // matching the completion path (rei_hours is the outdoor-treatment
      // REI). The service_products read has no soft-catch on purpose: a
      // lookup failure 500s and the admin retries, rather than skipping a
      // safety floor.
      // A technician's inside minutes keep the label's floor too, as at completion (complete-scheduled-service.js).
      const floored = { Exterior: plan.exterior, ...(isTechnicianRequest(req) ? { Interior: plan.interior } : {}) };
      if (Object.values(floored).some((minutes) => minutes !== undefined)) {
        // Inline STRICT resolution, not productReentryFloor: the
        // helper's .catch(() => []) posture and its filter(Boolean) both
        // fail OPEN — a catalog lookup failure or a deleted product
        // (ON DELETE SET NULL leaves service_products.product_id null)
        // would resolve to a null floor and accept an exterior value the
        // label may forbid. Here every applied row must resolve to a
        // catalog product or the correction is refused, and a lookup
        // failure propagates (500 → the admin retries) instead of skipping
        // the floor (codex P1 PR #3180 r2/r3).
        const appliedRows = await trx('service_products')
          .where({ service_record_id: record.id })
          .select('product_id');
        const productIds = [...new Set(appliedRows.map((p) => p.product_id).filter(Boolean).map(String))];
        const catalogRows = productIds.length
          ? await trx('products_catalog').whereIn('id', productIds).select('id', 'rei_hours')
          : [];
        if (appliedRows.some((p) => !p.product_id) || catalogRows.length !== productIds.length) {
          outcome = {
            status: 409,
            body: {
              error: 'A product applied on this visit no longer resolves to the catalog, so its label re-entry interval can\'t be verified — the re-entry window is not editable here',
              code: 'reentry_rei_unverifiable',
            },
          };
          return;
        }
        // A resolvable product with NO rei_hours on file carries no label
        // REI ("until dry") — that's a real answer, not a verification
        // failure; only finite intervals floor, most restrictive wins
        // (same rule as the completion path's productReentryFloor).
        const productFloor = Math.max(0, ...catalogRows.map((row) => Math.round(Number(row.rei_hours) * 60)).filter(Number.isFinite));
        const under = Object.keys(floored).find((side) => floored[side] < productFloor);
        if (under) {
          outcome = {
            status: 400,
            body: {
              error: `${under} re-entry can't be below ${productFloor} minutes — a product applied on this visit carries that label re-entry interval`,
              code: 'reentry_below_product_rei',
              productReiMinutes: productFloor,
            },
          };
          return;
        }
      }
      // Send-seal handshake (codex P1 PR #3180 r3): the report-email sender
      // verifies the re-entry revision and stamps a send-window seal under
      // this same advisory lock, then dispatches. Taking the lock HERE means
      // this correction can commit neither inside that check-and-seal
      // transaction nor mid-dispatch: any seal the sender committed is
      // visible after the lock is acquired, and a fresh one refuses the
      // correction (retry in a minute — the email will carry what the
      // customer was actually sent). Seals older than the TTL are a crashed
      // sender and are ignored. Lock order everywhere: scheduled_services
      // row lock first, then this advisory lock; the sender takes only the
      // advisory lock, so no cycle exists.
      await trx.raw(
        'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
        [REENTRY_SEND_LOCK_CLASS, String(record.id)],
      );
      const sealRow = await trx('service_records')
        .where({ id: record.id })
        .first('structured_notes');
      const sealAt = Date.parse(parseJsonObject(sealRow?.structured_notes)[REENTRY_SEND_SEAL_KEY] || '');
      if (Number.isFinite(sealAt) && Date.now() - sealAt < REENTRY_SEND_SEAL_TTL_MS) {
        outcome = {
          status: 409,
          body: {
            error: 'This visit\'s report email is being sent right now — retry the re-entry correction in a minute',
            code: 'send_in_flight',
          },
        };
        return;
      }
      const previousAdvisory = parseJsonObject(record.advisory);
      // Per-side authority marker (codex P1 PR #3180): a one-sided edit must
      // not make the UNTOUCHED side authoritative — read-time scope zeroing
      // keeps governing it (normalizeAdvisoryForTreatmentScope). The union
      // with the prior marker is computed from the under-lock read; every
      // advisory writer (completion, this PATCH) serializes on the
      // scheduled_services row lock, so the shallow jsonb replace is safe.
      const prevMarker = previousAdvisory.reentry_adjusted;
      const prevSideAdjusted = (side) => prevMarker === true
        || (!!prevMarker && typeof prevMarker === 'object' && prevMarker[side] === true);
      const mergeKeys = {
        reentry_adjusted: {
          exterior: prevSideAdjusted('exterior') || plan.exterior !== undefined,
          interior: prevSideAdjusted('interior') || plan.interior !== undefined,
        },
      };
      if (plan.exterior !== undefined) mergeKeys.exterior_reentry_min = plan.exterior;
      if (plan.interior !== undefined) mergeKeys.interior_reentry_min = plan.interior;
      const recordUpdate = {
        // ATOMIC key merge against the column's CURRENT value — a
        // whole-column read-modify-write could erase keys a concurrent
        // writer lands between our read and this update. reentry_prior is
        // captured first-edit-only (`-> 'reentry_prior' IS NOT NULL`
        // detects the key even when a side holds JSON null, which is what
        // a no-prior first edit writes).
        advisory: trx.raw(
          `(COALESCE(advisory::jsonb, '{}'::jsonb) || ?::jsonb)
           || (CASE WHEN COALESCE(advisory::jsonb, '{}'::jsonb) -> 'reentry_prior' IS NOT NULL
                THEN '{}'::jsonb
                ELSE jsonb_build_object('reentry_prior', jsonb_build_object(
                  'exterior_reentry_min', COALESCE(advisory::jsonb -> 'exterior_reentry_min', 'null'::jsonb),
                  'interior_reentry_min', COALESCE(advisory::jsonb -> 'interior_reentry_min', 'null'::jsonb)))
              END)`,
          [JSON.stringify(mergeKeys)],
        ),
        // Stale-render fence (codex P1 PR #3180): nulling pdf_storage_key
        // alone is not durable — a render already in flight with the
        // pre-correction advisory would write the deterministic key back and
        // serve the old guidance forever. reentryAdjustedPdfSignature folds
        // this per-save rev into every PDF-key composition site, so the
        // stale renderer's key no longer matches. Lives in structured_notes
        // (not advisory) because every composition site already loads
        // structured_notes; same atomic-merge shape as the time-on-site
        // fence above.
        structured_notes: trx.raw(
          `(COALESCE(structured_notes::jsonb, '{}'::jsonb) || ?::jsonb)
           || jsonb_build_object('reentryRev',
                COALESCE(NULLIF(COALESCE(structured_notes::jsonb, '{}'::jsonb) ->> 'reentryRev', ''), '0')::int + 1)`,
          [JSON.stringify({ reentryAdjusted: true })],
        ),
      };
      if (serviceRecordCols.pdf_storage_key) recordUpdate.pdf_storage_key = null;
      if (!viaFk && serviceRecordCols.scheduled_service_id) {
        recordUpdate.scheduled_service_id = svc.id;
      }
      await trx('service_records').where({ id: record.id }).update(recordUpdate);

      // Audit rides the correction transaction — an audit that can't be
      // written rolls the correction back rather than leaving an unaudited
      // change to customer safety guidance.
      const describeSide = (label, value) => (value === undefined
        ? null
        : `${label} ${value === 0 ? 'cleared' : `${value} min`}`);
      const changed = [
        describeSide('exterior', plan.exterior),
        describeSide('interior', plan.interior),
      ].filter(Boolean).join(', ');
      await trx('activity_log').insert({
        admin_user_id: req.technicianId,
        customer_id: svc.customer_id,
        action: 'reentry_adjusted',
        description: `Re-entry corrected (${changed}) for ${svc.service_type || 'service'}`,
        metadata: JSON.stringify({
          scheduled_service_id: svc.id,
          service_record_id: record.id,
          previous: {
            exterior_reentry_min: previousAdvisory.exterior_reentry_min ?? null,
            interior_reentry_min: previousAdvisory.interior_reentry_min ?? null,
          },
          new: {
            ...(plan.exterior !== undefined ? { exterior_reentry_min: plan.exterior } : {}),
            ...(plan.interior !== undefined ? { interior_reentry_min: plan.interior } : {}),
          },
        }),
      });
      outcome = {
        status: 200,
        body: {
          success: true,
          ...(plan.exterior !== undefined ? { exteriorMinutes: plan.exterior } : {}),
          ...(plan.interior !== undefined ? { interiorMinutes: plan.interior } : {}),
          recordUpdated: true,
        },
      };
    });
    res.status(outcome.status).json(outcome.body);
  } catch (err) { next(err); }
});

// PUT /api/admin/dispatch/:serviceId/status
//
// First call site to migrate to services/job-status.js#transitionJobStatus
// — the canonical sole-writer for scheduled_services.status. Behavior
// changes vs. the prior direct-UPDATE flow:
//
//   1. Atomic guard: the UPDATE is filtered by `WHERE status =
//      fromStatus`, so a concurrent transition between our SELECT
//      and our UPDATE rejects with 0-rowcount → throws → 409. Legacy
//      route was last-write-wins.
//   2. job_status_history insert lands inside the same trx as the
//      status flip (was: never written by this route).
//   3. Auto-resolve of open tech_late / unassigned_overdue alerts is
//      now atomic with the status change, not best-effort outside
//      the trx. Same trx commits or rolls back together.
//   4. customer:job_update + dispatch:job_update broadcasts now fire
//      on every status change through this route (post-commit, via
//      transitionJobStatus). Was: not emitted from here at all. The
//      customer's track page now updates live, and other dispatcher
//      tabs re-render via dispatch:job_update (PR #322 listener).
//   5. actual_start_time / actual_end_time / service_time_minutes
//      land inside the same trx as the status flip (was: same UPDATE
//      statement; semantically equivalent).
//
// What stays the same:
//   - track-transitions.markEnRoute / markComplete / cancel (track_state
//     is a separate customer-visible state machine; en_route still
//     fires the tracking-link SMS via that helper).
//   - activity_log INSERT (admin-side audit, distinct table).

// Read-only card-hold cancel preview: whether this visit carries a held card
// and whether cancelling RIGHT NOW would charge the late-cancel fee. The
// cancel UIs call this before the status flip so they only ask the
// business-initiated-waive question when a fee would actually fire.
// Covers BOTH fee lanes — the estimate card hold and the appointment-card
// (/secure) rail — merged so the client confirm prompts work unchanged;
// the lanes are mutually exclusive per visit (the appointment rail skips
// any visit with a hold row).
// Merge the two fee-rail previews into the one verdict the cancel UIs read.
//   - A HELD hold answers outright — unless its own verdict is undetermined
//     (state lookup failed, raced, or timeless): then the appointment rail is
//     asked and wins ONLY with a stronger verdict — a fee event or its own
//     undetermined answer (willCharge true / null). A "nothing will be
//     charged" appointment verdict can't outrank an unknown hold state
//     (pre-push P1s on #3800 r7).
//   - A CLOSED hold (released / charged) must NOT short-circuit: the
//     appointment rail may still carry an in-flight charge or a live
//     consent for the same visit (pre-push P0 on #3800 r3). Its closed-
//     state verdict stands only when the appointment rail has nothing of
//     its own to say — no row, deferred to the hold lane, or DARK (no
//     lookup at all — Codex #3800 r7 P1; the gates are independent).
// `askAppointmentRail` is invoked lazily so an authoritative hold verdict
// makes no second lookup.
const APPT_RAIL_SILENT_CODES = new Set(['no_card', 'card_hold_lane', 'rail_dark']);
async function mergeCardHoldPreviews(holdPreview, askAppointmentRail) {
  const holdUnresolved = holdPreview.rule?.code === 'unresolved';
  if (holdPreview.held && !holdUnresolved) return holdPreview;
  const apptPreview = await askAppointmentRail();
  if (holdUnresolved) return apptPreview.rule?.willCharge === false ? holdPreview : apptShape(apptPreview);
  if (holdPreview.rule?.code !== 'no_card' && APPT_RAIL_SILENT_CODES.has(apptPreview.rule?.code)) return holdPreview;
  return apptShape(apptPreview);
}
function apptShape(apptPreview) {
  return {
    held: apptPreview.secured === true,
    feeApplies: apptPreview.feeApplies === true,
    ...(apptPreview.feeAmount != null ? { feeAmount: apptPreview.feeAmount } : {}),
    ...(apptPreview.unresolved ? { unresolved: true } : {}),
    // Operator-facing rule (code + sentence): will the card be charged, and
    // which rule decides it — rendered at the foot of the cancel card.
    rule: apptPreview.rule,
  };
}
// The office, and a technician who may cancel their own visits (router.param pins the visit).
function requireVisitCancel(req, res, next) {
  return techCancel.mayCancelVisits(req) ? next() : requireAdmin(req, res, next);
}
router.get('/:serviceId/card-hold', requireVisitCancel, async (req, res, next) => {
  try {
    const CardHolds = require('../services/estimate-card-holds');
    const holdPreview = await CardHolds.cardHoldCancelPreview(req.params.serviceId);
    const ApptCardRequests = require('../services/appointment-card-request');
    const preview = await mergeCardHoldPreviews(holdPreview, () => ApptCardRequests.appointmentCardCancelPreview(req.params.serviceId));
    // `?skip=1` (the schedule sidebar's cancel window) also asks whether the office may skip this visit instead. Every
    // other caller of this preview gets the answer it always got, and pays for no skip check.
    res.json(req.query.skip === '1' ? { ...preview, skip: await skipPreviewForCancelWindow(req) } : preview);
  } catch (err) { next(err); }
});
// The jobs linked with this visit that the cancel window may offer to cancel with it: { together } or { together: null }.
router.get('/:serviceId/cancel-together', requireVisitCancel, async (req, res, next) => {
  try {
    res.json({ together: await require('../services/linked-visits-cancel').cancelOffer(req, req.params.serviceId) });
  } catch (err) { next(err); }
});
// "Cancel both": this visit and the jobs linked with it that day, all or none. Body: { stamp } from the GET, notifyCustomer,
// waiveFeeFor (the fee visits whose fee is waived), notes. 409 jobs_changed when they are no longer the jobs shown.
router.post('/:serviceId/cancel-together', requireVisitCancel, async (req, res, next) => {
  try {
    const { stamp, notifyCustomer, notes, waiveFeeFor } = req.body || {};
    const done = await require('../services/linked-visits-cancel').cancelTogether(req, req.params.serviceId, { stamp, notifyCustomer, notes, waiveFeeFor });
    res.json({ success: true, cancelledCount: done.ids.length, cancelledIds: done.ids, ...done.notice });
  } catch (err) {
    if (err.code === 'jobs_changed') return res.status(409).json({ error: err.message, code: err.code });
    return next(err);
  }
});
// The cancel window's "Skip this visit" choice (visit-skip.js): whether this visit may be skipped, the plan's next
// visit and, for a lawn plan on rounds, the round the skip drops. Best-effort: a failed check answers null, the
// window then offers no skip, and the fee preview above is never held up by it.
async function skipPreviewForCancelWindow(req) {
  try {
    return await require('../services/visit-skip').skipPreview(req.params.serviceId, {
      allowed: techCancel.mayCancelVisits(req), actorId: req.technicianId || null,
    });
  } catch (e) {
    logger.warn(`[admin-dispatch] skip preview failed for ${req.params.serviceId}: ${e.message}`);
    return null;
  }
}

router.put('/:serviceId/status', serviceStatusHandler);
// The cancellation text step (or the no-text suppression) of a post-commit cancel, under the request's fence when it has one.
// Never throws: a failure is logged and the outcome object reports what is known. Returns the outcome the reply reports.
async function sendCancelNotice({ req, svc, notifyCustomer, fence, fallback }) {
  let outcome = fallback;
  try {
    const AppointmentReminders = require('../services/appointment-reminders');
    // Out-param so the response can tell the operator the cancel committed but the requested text didn't go out (missing
    // reminder row/phone, consent block, provider failure).
    outcome = notifyCustomer !== false ? {} : null;
    req.ibCancelNoticeOutcome = outcome;
    await AppointmentReminders.handleCancellation(svc.id, {
      sendNotification: notifyCustomer !== false,
      ...(outcome ? { outcome } : {}),
      // Set only by cancelServiceFromBar: the text the Intelligence Bar card approved, per recipient.
      ...(req.ibApprovedCancelNotice ? { approvedNotice: req.ibApprovedCancelNotice } : {}),
      // The approved text AND the no-text choice both run under the fence (the no-text suppression is a marker write too).
      ...(fence && (req.ibApprovedCancelNotice || notifyCustomer === false) ? { cancelGeneration: fence } : {}),
    });
  } catch (e) { logger.error(`[admin-dispatch] cancellation reminder handling failed: ${e.message}`); }
  return outcome;
}

// The post-commit effects of a cancel (the text, then the invoice/credit/linked-visit follow-through), for the Dispatch handler and
// the Intelligence Bar replay. Only the Intelligence Bar cancel carries a recovery record (req.ibCancelBundleId, written in the
// cancel transaction by cancelServiceFromBar): the request takes its lease, notes the text outcome and marks the record complete.
// If liveStart reports the bundle is no longer the request's (the recovery sweep holds or finished it, it expired and staff are
// resolving it by hand, or the heartbeat could not be written) the request does NOT run the effects: the sweep owns them, and a
// request that paused past its lease must not send an untouched text or move money after the office was told otherwise.
// Returns the text outcome the reply reports.
async function runCancelPostCommitEffects({ req, svc, notifyCustomer, notes, cancelNoticeOutcome }) {
  const cancelBundles = require('../services/ib-cancel-effect-bundles');
  await cancelBundles.liveStart(req);
  if (req.ibCancelBundleLost) return cancelNoticeOutcome;
  // One fence for the whole post-commit work (null without a recovery record): the text claim and the handoff stamp, then every
  // follow-through step, each re-prove in their own transaction that this request still owns the bundle and the visit is still
  // the approved cancel. A request that paused past its lease cannot send an untouched text after the office was told otherwise.
  const fence = await cancelBundles.liveFence(req);
  if (req.ibCancelBundleLost) return cancelNoticeOutcome;
  const outcome = await sendCancelNotice({ req, svc, notifyCustomer, fence, fallback: cancelNoticeOutcome });
  // The text outcome is recorded FIRST, under the request's ownership protection (it never overwrites a sweep's): when a restore
  // or a lost lease stopped the fan-out after some recipients were reached, that delivery evidence (partial, uncertain) must
  // survive, because the restore clears the reminder's claim token and the sweep could not rebuild it. A fence refusal that
  // reached nobody records nothing (the marker is untouched: the text stays open for the sweep). Then a refusal stands down.
  await cancelBundles.liveNotice(req, outcome);
  if (await cancelBundles.liveStandDown(req, fence)) return outcome;
  // The text step may have outlasted the request's lease: the sweep can have taken the bundle (and abandoned it after a restore)
  // meanwhile. Renew the lease, and when ownership is gone run NO money, linked-visit or tracker step.
  if (!req.ibCancelBundleLost) await cancelBundles.liveStart(req);
  if (req.ibCancelBundleLost) return outcome;

  // Share fee outcome alerts, invoice cleanup, and tracker updates with series cancellations. The helper uses the committed
  // cancellation time so retrying a failed fee check never moves a timely cancel into the window.
  await require('../services/visit-cancellation-followthrough').runVisitCancellationFollowThrough({
    targetIds: [svc.id],
    actorId: req.technicianId,
    waiveFee: techCancel.waivesFee(req),
    reason: notes || null,
    source: 'admin-dispatch',
    // Set only by cancelServiceFromBar: the linked visits the card approved (each re-checked under its lock).
    // With a recovery record the children are the bundle's own copies, each pinned with its restoration count, so the child-lock
    // recheck also catches a child that was cancelled, restored and offered again (as the sweep's follow-through does).
    ...(req.ibApprovedLinkedChildren ? { linkedChildren: req.ibPinnedLinkedChildren || req.ibApprovedLinkedChildren, linkedChildReport: req.ibLinkedChildReport } : {}),
    // Set only by cancelServiceFromBar: the money effects the card showed (invoices to void at those amounts and PaymentIntents,
    // credits to reverse, no card rail). The follow-through acts on these only.
    ...(req.ibApprovedMoney ? { pinnedEffects: { [svc.id]: req.ibApprovedMoney }, moneyReport: req.ibMoneyReport } : {}),
    // Set only for a cancel with a recovery record: every step re-proves, in its own transaction, that this request still owns
    // the bundle and the visit is still the approved cancel. A refusal stands the request down (the sweep owns the outcome).
    ...(fence ? { cancelFence: fence } : {}),
  });
  if (await cancelBundles.liveStandDown(req, fence)) return outcome;
  await cancelBundles.liveFinish(req);
  return outcome;
}

// What the recovery record tells the Intelligence Bar's reply: the sweep took the bundle over while the request ran (its lease
// ran out, so the sweep owns the outcome), and/or the approved text has no terminal outcome yet (the sweep sends it).
function ibRecoveryReplyFlags(req) {
  return {
    ...(req.ibCancelBundleLost ? { recoveryOwnsOutcome: true } : {}),
    ...(req.ibCancelTextPending ? { textRetryScheduled: true } : {}),
  };
}

// The office skipped one plan visit (visit-skip.js): no customer text, no make-up visit, and the reminder trigger
// has already cancelled its reminder row. The assigned technician hears it like a cancel (the notice a plan-hold
// skip sends); a resend of an already skipped visit is not a new skip. The committed row names the holder: a
// reassignment can land between the route's read and the transition.
function notifyTechOfSkippedVisit({ req, svc, transition, fromStatus }) {
  const row = transition?.adminPayload || null;
  const technicianId = row?.tech_id || svc.technician_id;
  if (fromStatus === 'skipped' || !technicianId) return;
  const schedule = row || svc;
  void require('../services/tech-visit-notifications').notifyVisitCancelled({
    visitId: svc.id, technicianId, actorId: req.technicianId || null,
    snapshot: { date: schedule.scheduled_date, windowStart: schedule.window_start || null, windowEnd: schedule.window_end || null },
    previousStatus: fromStatus,
  });
}

function techForbiddenStatusAction(req, _svc, toStatus) {
  if (req.techRole === 'admin') return false;
  if (toStatus === 'skipped' || toStatus === 'cancelled') return !techCancel.mayCancelVisits(req);
  return toStatus === 'no_show';
}

async function serviceStatusHandler(req, res, next) {
  try {
    const { status: toStatus, notes, lat, lng, notifyCustomer, scope = 'this_only' } = req.body;
    // Same closed target allow-list as admin-schedule's PUT /:id/status
    // (r1-sched-routes-2): this route handed 'pending' / 'rescheduled' / any
    // string straight to transitionJobStatus too, so a technician could
    // un-confirm or hand-stamp a reschedule on their own visit here after
    // the schedule route refused it (pre-push fallback audit, PR #4673).
    // Refused for every caller, before the row lookup; 'completed' still
    // reaches its own USE_COMPLETION_FLOW refusal below.
    const { STATUS_ROUTE_ALLOWED_TARGETS } = require('../services/job-status');
    if (!STATUS_ROUTE_ALLOWED_TARGETS.has(toStatus)) {
      return res.status(400).json({ error: `Invalid status '${toStatus}'`, code: 'invalid_status' });
    }
    // Populated by the single-cancel branch when a cancellation text was
    // requested — surfaces send failures in the response.
    let cancelNoticeOutcome = null;
    const svc = await db('scheduled_services').where('scheduled_services.id', req.params.serviceId)
      .leftJoin('customers', 'scheduled_services.customer_id', 'customers.id')
      .leftJoin('technicians', 'scheduled_services.technician_id', 'technicians.id')
      .select('scheduled_services.*', 'customers.first_name', 'customers.phone as cust_phone', 'customers.city', 'technicians.name as tech_name')
      .first();

    if (!svc) return res.status(404).json({ error: 'Service not found' });

    // A technician token is scoped to visits currently assigned to it (ADMIN-BUG-R35). Admin requests stay unscoped.
    {
      const ownershipError = completionOwnershipError({
        role: req.techRole,
        actorTechnicianId: req.technicianId,
        assignedTechnicianId: svc.technician_id,
      });
      if (ownershipError) return res.status(ownershipError.status).json(ownershipError.payload);
    }
    // no_show (invoice void + card-on-file fee charge) stays admin-only even on the tech's own visit. Cancel and
    // skip open to that technician with GATE_TECH_CANCEL_VISITS (services/tech-cancel-visit.js).
    if (techForbiddenStatusAction(req, svc, toStatus)) {
      return res.status(403).json({ error: 'Admin access required for this action', code: 'admin_required' });
    }

    // ⛔ 'completed' is NOT a bare status here. Only POST /:serviceId/complete
    // mints the service_records row + invoice; flipping the row to completed
    // through this route finishes the visit with NO completion record, and
    // Billing Recovery's leak query keys on service_records — silent unbilled
    // work. Refuse before any write (the completed branches below stay only
    // for the shared lifecycle/takeover predicates; this entry never reaches
    // them).
    if (toStatus === 'completed') {
      return res.status(409).json({
        error: 'Use the completion flow to complete a visit (it mints the service record and invoice).',
        code: 'USE_COMPLETION_FLOW',
      });
    }

    // Day-of lifecycle guard: en_route / on_site / completed are field
    // actions that only happen on (or after) the scheduled day. A
    // future-dated job here means a stale dispatch tab racing a live
    // reschedule (rebooker allowLive) or a flip on the wrong day's
    // board — and proceeding would commit the operational status while
    // the track-side helper below refuses (future_scheduled_date),
    // leaving status and track_state divergent with the tech never
    // freed. Reject before the transition; cancelling or confirming a
    // future job stays allowed. To genuinely run a job early,
    // reschedule it to today first.
    const DAY_OF_LIFECYCLE_STATUSES = new Set(['en_route', 'on_site', 'completed', 'no_show']);
    if (DAY_OF_LIFECYCLE_STATUSES.has(toStatus)
      && trackTransitions.isFutureScheduledDate(svc.scheduled_date)) {
      return res.status(409).json({
        error: `This job is scheduled for ${serviceDateOnly(svc.scheduled_date)} — it may have been rescheduled while this board was open. Refresh, or move it to today to run it early.`,
        code: 'future_scheduled_date',
      });
    }

    // A no-show is terminal. Once a row is no_show this route must not flip
    // it anywhere: re-sending no_show is idempotent success; any other
    // target (cancelled/completed/...) would erase the missed-visit state
    // and fire a contradictory notice, because fromStatus is read fresh as
    // no_show and transitionJobStatus's atomic guard would accept it.
    if (svc.status === 'no_show') {
      if (toStatus === 'no_show') {
        // Only same-status retry path that SKIPS transitionJobStatus — so
        // its post-commit follow-up re-park hook can't re-fire here. If the
        // original no_show's re-park failed transiently, this retry is the
        // recovery vehicle: re-attempt it directly (dedup-guarded,
        // fire-and-forget; Codex r4).
        {
          // The package visit 2 retire (job-status no-show cascade) re-runs too.
          void require('../services/call-booking-catalog').cancelCallFollowUpsForParentCancel({ conn: db, parentServiceId: svc.id, packageOnly: true }).catch(() => {});
          const { handleFollowupChildCancellation } = require('../services/typed-followup-obligation');
          void handleFollowupChildCancellation({ jobId: svc.id, toStatus: 'no_show' }).catch(() => {});
        }
        // The invoice-void + credit-reversal seam can also have been lost
        // to a crash between the status commit and the post-success block
        // (Codex #3178 r25 P1) — this replay is its recovery vehicle too.
        // Idempotent: a seam that already ran finds nothing to void or
        // reverse. Best-effort — never fail the idempotent success.
        try {
          await require('../services/invoice').voidOpenInvoicesForCancelledService(svc.id);
          await require('../services/post-visit-followup').cancelPendingFollowupsForVisit(svc.id, 'visit_no_show');
        } catch (e) { logger.error(`[admin-dispatch] no-show replay money seam failed for ${svc.id}: ${e.message}`); }
        return res.json({ success: true, alreadyNoShow: true });
      }
      return res.status(409).json({
        error: 'This visit was already marked as a no-show. Refresh and try again.',
        code: 'already_no_show',
      });
    }

    // ALL terminal statuses are one-way, not just no_show (#2717 server
    // hardening): fromStatus is read fresh from the row, so a stale board
    // on another device could flip a completed compliance visit to
    // cancelled (firing a contradictory customer notice) hours after the
    // work was done — the client cannot guard the two-device case. Only a
    // DIFFERENT target 409s; a same-status re-send flows through so a
    // retry after a partial failure reruns the idempotent post-commit
    // effects below (invoice void, reminder handling, track state).
    {
      const { evaluateTerminalTransition } = require('../services/job-status');
      const terminal = evaluateTerminalTransition(svc.status, toStatus);
      if (terminal?.conflict) {
        return res.status(409).json({
          error: `This visit is already ${terminal.status}. Refresh and try again.`,
          code: 'already_terminal',
          status: terminal.status,
        });
      }
    }

    // No-show is only valid FROM an active visit state, and only once the
    // visit window has actually started. The mobile detail sheet exposes
    // "Mark as no-show" on every same-day row, so without these guards an
    // accidental tap on a later-today visit would terminalize it and text
    // the customer "we missed you at {time}" before the appointment time
    // had even arrived. (The day-of guard above rejects future dates; this
    // covers same-day-before-window and non-active sources.)
    if (toStatus === 'no_show') {
      const NO_SHOW_SOURCE_STATES = new Set(['pending', 'confirmed', 'rescheduled', 'en_route', 'on_site']);
      if (!NO_SHOW_SOURCE_STATES.has(svc.status)) {
        return res.status(409).json({
          error: `Can't mark this visit as a no-show — it's already ${svc.status}. Refresh and try again.`,
          code: 'not_active_visit',
        });
      }
      const nsDatePart = svc.scheduled_date instanceof Date
        ? svc.scheduled_date.toISOString().slice(0, 10)
        : String(svc.scheduled_date || '').slice(0, 10);
      const nsTimePart = svc.window_start ? String(svc.window_start).slice(0, 8) : null;
      // No date/window recorded → don't block (legacy rows). Otherwise the
      // window-start instant (ET wall-clock → absolute) must be in the past.
      const nsWindowReached = !/^\d{4}-\d{2}-\d{2}$/.test(nsDatePart) || !nsTimePart
        || parseETDateTime(`${nsDatePart}T${nsTimePart}`).getTime() <= Date.now();
      if (!nsWindowReached) {
        return res.status(409).json({
          error: "This visit's window hasn't started yet — you can mark it a no-show once the appointment time has passed.",
          code: 'window_not_reached',
        });
      }
    }

    if (toStatus === 'cancelled' && ['following', 'series'].includes(scope)) {
      const parentId = svc.recurring_parent_id || svc.id;
      const parent = await db('scheduled_services').where({ id: parentId }).first();
      if (!parent || (!parent.is_recurring && !parent.recurring_pattern)) {
        return res.status(400).json({ error: 'Service is not part of a recurring series' });
      }

      // The cancel itself (prepay-invoice refusal, series locks, paid-visit
      // refusal, per-row transitions, plan stop, reminders, fee rails and
      // invoice voids) lives in services/recurring-series-cancel.js, shared
      // with the moving flow's Apply move.
      const { cancelSeriesRemainder, SeriesCancelError } = require('../services/recurring-series-cancel');
      let outcome;
      try {
        outcome = await cancelSeriesRemainder({
          parentId,
          customerId: svc.customer_id,
          serviceType: svc.service_type,
          recurringPattern: svc.recurring_pattern,
          scope,
          fromDate: svc.scheduled_date,
          anchorId: svc.id,
          notifyCustomer, notes, lat, lng,
          actorId: req.technicianId,
          waiveFee: techCancel.waivesFee(req),
          source: 'admin-dispatch',
          checkTargets: (_targets, trx) => techCancel.lostVisit(req, svc.id, trx),
        });
      } catch (err) {
        if (err instanceof SeriesCancelError) return res.status(err.status).json(techCancel.planRefusal(req, err.body));
        throw err;
      }
      const { targets, ongoingStopped } = outcome;
      cancelNoticeOutcome = outcome.cancelNoticeOutcome;
      await techCancel.tellOfficeOfCancel(req, svc, { toStatus, planVisits: targets.length });

      await db('activity_log').insert({
        admin_user_id: req.technicianId,
        customer_id: svc.customer_id,
        action: 'status_changed',
        description: `${svc.tech_name} cancelled ${targets.length} ${scope === 'series' ? 'series' : 'future'} appointments for ${svc.first_name}`
          + (ongoingStopped > 0 ? ' and stopped the ongoing recurring plan' : ''),
      });

      return res.json({
        success: true,
        cancelledCount: targets.length,
        scope,
        ...(cancelNoticeOutcome && cancelNoticeOutcome.notificationSent !== undefined
          ? {
              notificationSent: cancelNoticeOutcome.notificationSent,
              notificationError: cancelNoticeOutcome.notificationError || null,
              ...(cancelNoticeOutcome.notificationPartial ? { notificationPartial: true } : {}),
              ...(cancelNoticeOutcome.notificationUncertain ? { notificationUncertain: true } : {}),
            }
          : {}),
      });
    }

    const fromStatus = svc.status;
    const { transitionJobStatus } = require('../services/job-status');
    // An OFFICE CONFIRM of a pending office-review booking (outbound-callback
    // or voice-agent) owes the shared activation legs, and its
    // `customer_confirmed` stamp is the RECEIPT for those legs having run —
    // so this route defers the stamp to the post-commit hook's success and
    // tells the shared writer to stand down (see runOfficeConfirmActivation).
    const { OFFICE_REVIEW_PENDING_SOURCE_ACTIONS } = require('../services/call-booking-source-actions');
    const isOfficeReviewConfirm = toStatus === 'confirmed'
      && OFFICE_REVIEW_PENDING_SOURCE_ACTIONS.includes(svc.source_action);
    // ⭐ A TECHNICIAN RUNNING THE VISIT IS A FIELD CONFIRMATION — the same
    // day-of takeover semantics as the admin-schedule status route: an
    // office-review row still owing activation (customer_confirmed unset —
    // covers pending AND the confirmed-but-unstamped activation-retry state)
    // moved straight to en_route/on_site/completed by ITS OWN technician must
    // carry the durable field stamp, or the lazy activation runs the
    // office-side card funnel on a visit the tech is standing at. This route
    // is not tech-ownership-scoped like admin-schedule, so the predicate
    // enforces assignment itself: only the visit's current technician can
    // field-stamp it.
    const takeoverCandidate = req.techRole === 'technician'
      && req.technicianId
      && String(svc.technician_id || '') === String(req.technicianId)
      && OFFICE_REVIEW_PENDING_SOURCE_ACTIONS.includes(svc.source_action)
      && svc.customer_confirmed !== true
      && ['pending', 'confirmed'].includes(fromStatus)
      && ['en_route', 'on_site', 'completed'].includes(toStatus);
    // The EXPLICIT technician confirm owes the same proof as the takeover:
    // this route finds the visit by ID with no ownership predicate, so a
    // technician token confirming ANOTHER technician's office-review visit
    // would stamp it field-confirmed and skip the card funnel.
    const explicitFieldConfirm = isOfficeReviewConfirm && req.techRole === 'technician';
    // A street-level address hold is released ONLY by the office: a technician token may neither
    // confirm it nor run it day-of (the office must confirm the address with the customer first).
    // For EVERY role the day-of advances (en route, on site, completed) are refused too: the
    // office's path is confirm first (the hold card's "Confirm address & book"), then advance.
    // Only an unconfirmed voice_agent row can be a hold, so nothing else pays for the lookup.
    const heldAdvance = ['en_route', 'on_site', 'completed', 'no_show'].includes(toStatus)
      && svc.source_action === 'voice_agent' && svc.customer_confirmed !== true;
    const holdGuardApplies = (req.techRole === 'technician' && (isOfficeReviewConfirm || takeoverCandidate)) || heldAdvance;
    if (holdGuardApplies && await require('../services/street-level-hold').isStreetLevelHoldVisit(svc.id)) {
      return res.status(409).json({
        error: 'Office must confirm the address first. This booking is waiting on an address check before it can be dispatched.',
        code: 'street_level_hold',
      });
    }
    // A skip is only for an open plan visit with no invoice, card or linked visit on it (visit-skip.js). Judged here
    // first, before the transaction: a refusal holds no row lock, and any PaymentIntent the invoice read looks up
    // lands in this cache. Judged again under the row lock below. A resend of an already skipped visit is not judged.
    let skipPiCache = null;
    if (toStatus === 'skipped' && fromStatus !== 'skipped') {
      skipPiCache = new Map();
      const skip = await require('../services/visit-skip').skipVerdict(svc, { allowed: techCancel.mayCancelVisits(req), actorId: req.technicianId || null, piCache: skipPiCache });
      if (!skip.eligible) return res.status(409).json({ error: skip.message, code: `skip_${skip.code}` });
    }
    // Hoisted: the post-commit activation below must key skipCardRequest on
    // the SAME row-locked verification — a technician token alone is not
    // proof, and passing skipCardRequest for an unowned confirm permanently
    // suppressed the card funnel (customer_confirmed stamps, no retry rail).
    let fieldConfirmVerified = false;
    // The transition's committed payload — the voice-confirm card below
    // must name the holder as WRITTEN, not as read.
    let transition = null;
    // A manual no-show's reschedule_log freezes the occurrence as it stood when the
    // status flipped — read under THIS transaction's row lock, never the
    // pre-transaction `svc` snapshot an edit could have raced (Codex #5669 r1).
    let noShowOccurrence = null;
    try {
      await db.transaction(async (trx) => {
        // ⭐ OWNERSHIP IS PROVEN UNDER THE ROW LOCK, NOT THE SNAPSHOT. The
        // pre-transaction `svc` read races a reassignment: dispatch can move
        // the visit to another technician between that SELECT and this
        // transaction, and the FORMER tech's transition would still stamp the
        // field confirm. Re-read FOR UPDATE and re-verify assignment + the
        // owed-activation state here — the same row-locked re-check
        // admin-schedule runs for its technician requests. ONE verification
        // covers BOTH field-stamp paths (explicit confirm and day-of
        // takeover); an unverified explicit confirm still commits, just as an
        // OFFICE confirm — the card funnel runs, which is the fail-closed
        // direction.
        // codex-review (PR #4673): ownership was decided from the
        // pre-transaction `svc` snapshot — assignDispatchJob (or any other
        // reassignment) landing between that read and this transaction
        // leaves the status CAS itself untouched (it keys on fromStatus,
        // not technician_id), so the FORMER technician's transition still
        // committed against the newly-reassigned visit. The shared
        // lockOwnedLiveVisit helper re-verifies the row under a FOR UPDATE
        // lock through the canonical technicianLiveVisitFilter predicate
        // (dead statuses, completed rows, and the 7-day access window all
        // fail it too, not just a technician_id compare) before
        // transitionJobStatus ever runs — the SAME check the field-confirm
        // path below reuses instead of re-verifying itself.
        const lockedRow = await lockOwnedLiveVisit(trx, req, svc.id, ['technician_id', 'customer_confirmed', 'status', ...NO_SHOW_OCCURRENCE_FIELDS], {
          // A same-status resend of an already-TERMINAL row (cancelled/
          // skipped — job-status.js's own ONE_WAY_FROM_STATUSES; 'completed'
          // can't reach here, it's refused earlier as USE_COMPLETION_FLOW,
          // and 'no_show' has its own dedicated idempotent-retry branch that
          // returns before this transaction) is the one case the terminal-
          // transition check above explicitly lets through — it must not be
          // re-rejected here for being terminal. Scoped to fromStatus
          // itself being terminal (codex-review P1): a same-status resend
          // of an ordinary LIVE status (e.g. re-confirming an already-
          // confirmed visit) is NOT this case and must stay subject to the
          // full technicianLiveVisitFilter (staleness included) — the
          // earlier, broader `toStatus === fromStatus` check let a stale
          // live-status resend bypass the 7-day window too.
          allowTerminal: toStatus === fromStatus && ['cancelled', 'skipped'].includes(fromStatus),
        });
        if (toStatus === 'no_show' && lockedRow) noShowOccurrence = { id: svc.id, ...lockedRow };
        // The same guard again UNDER the row lock: a concurrent call pass may promote this booking to a
        // hold after the pre-check above; the promoter takes the same lock and re-reads eligibility.
        if (holdGuardApplies) await require('../services/street-level-hold').assertNotLiveHoldUnderLock(trx, svc.id);
        // The office confirmed the address the dialog SHOWED (a hold card's "Confirm address & book"):
        // under the row lock it must still be the visit's address. Absent field = today's behavior.
        if (isOfficeReviewConfirm && typeof req.body?.expected_service_address === 'string') {
          await require('../services/street-level-hold').assertExpectedServiceAddress(trx, svc.id, req.body.expected_service_address);
        }
        // Record the address this approval is for (same transaction, same row lock), so a later retry of
        // the activation cannot release the hold against an address that changed afterwards.
        if (isOfficeReviewConfirm && svc.source_action === 'voice_agent' && svc.customer_confirmed !== true) {
          await require('../services/street-level-hold').recordApprovedAddressWitness(trx, svc.id);
        }
        if ((takeoverCandidate || explicitFieldConfirm) && req.technicianId) {
          const locked = lockedRow;
          fieldConfirmVerified = !!locked
            && String(locked.technician_id || '') === String(req.technicianId)
            && locked.customer_confirmed !== true
            && ['pending', 'confirmed'].includes(String(locked.status));
        }
        const isFieldLifecycleTakeover = takeoverCandidate && fieldConfirmVerified;
        // The skip rule again, under the row lock: an invoice, a card or a change to the visit that landed since the
        // check above refuses the skip. It reads PaymentIntents from that check's cache, never from Stripe.
        if (skipPiCache) {
          await require('../services/visit-skip').assertSkippable(trx, svc.id, { allowed: techCancel.mayCancelVisits(req), actorId: req.technicianId || null, piCache: skipPiCache });
        }
        // Set only by cancelServiceFromBar: the Intelligence Bar cancel card re-checks what it showed, under this lock.
        if (typeof req.ibBeforeCancelCommit === 'function') await req.ibBeforeCancelCommit(trx);
        // Lifecycle timestamps live on the same row as status; flip
        // them inside the same trx so a rollback also rolls back the
        // timestamp change. transitionJobStatus owns the status +
        // updated_at columns (atomic guard); we own the service timing
        // columns (no constraint conflict).
        const lifecycleUpdates = {};
        const lifecycleAt = new Date();
        // ⭐ THE FIELD-CONFIRM MODE RIDES THE STATUS TRANSACTION. A technician
        // confirming an office-review row must leave the durable stamp even if
        // everything after the commit dies — the hourly retry has ONLY this
        // marker to know the card funnel is skipped. Same-trx, never
        // swallowed: a stamp failure rolls the confirmation back with it.
        // Owner-proven under the row lock above — a tech token that does NOT
        // own the visit confirms it as an OFFICE confirm (no stamp, card
        // funnel intact).
        if (explicitFieldConfirm && fieldConfirmVerified) {
          lifecycleUpdates.field_confirmed_at = svc.field_confirmed_at || lifecycleAt;
        }
        if (toStatus === 'confirmed' && !isOfficeReviewConfirm) {
          // Same lifecycle semantics as the admin-schedule status route. For a
          // pending outbound-review booking this is the flag the shared-writer
          // guard and the customer self-service filters key on — without it a
          // dispatch-side confirm left the row permanently review-locked.
          // OFFICE-REVIEW rows are the exception: for them the same column is
          // also the activation receipt, so it is stamped post-commit, only
          // once the shared confirm hook's core legs succeed.
          lifecycleUpdates.customer_confirmed = true;
        }
        if (toStatus === 'on_site') {
          Object.assign(lifecycleUpdates, buildOnSiteLifecycleUpdates(svc, lifecycleAt));
        }
        if (toStatus === 'completed') {
          Object.assign(lifecycleUpdates, buildCompletionLifecycleUpdates(svc, lifecycleAt));
        }
        if (isFieldLifecycleTakeover) {
          lifecycleUpdates.field_confirmed_at = svc.field_confirmed_at || lifecycleAt;
        }
        if (Object.keys(lifecycleUpdates).length > 0) {
          await trx('scheduled_services').where({ id: svc.id }).update(lifecycleUpdates);
        }

        // Status flip + atomic guard + job_status_history INSERT +
        // overdue-alert auto-resolve, all inside this trx. Broadcasts
        // (customer:job_update, dispatch:job_update, dispatch:alert_resolved)
        // chain on trx.executionPromise — fire post-commit, suppressed
        // on rollback.
        transition = await transitionJobStatus({
          jobId: svc.id,
          fromStatus,
          toStatus,
          transitionedBy: req.technicianId,
          lat,
          lng,
          notes,
          trx,
          // This route owns the cancellation notice end-to-end (its cancel
          // branch below sends or suppresses per the request flag) — the
          // shared-writer hook must stand down entirely, or its
          // fire-and-forget claim could race and steal the marker from the
          // operator-requested text.
          notifyCustomer: notifyCustomer === false ? 'caller_suppress' : 'caller',
          // Set only by cancelServiceFromBar: the pinned follow-through below does the invoice void and credit
          // reversal on the card's effects, so the shared writer's unpinned money seam stands down.
          ...(req.ibApprovedMoney ? { moneySeam: 'caller' } : {}),
          // The card approved the text: the durable claim is minted in a state no sweep adopts (see job-status.js).
          // A card that explicitly said NO text is a disposition too: its terminal 'suppressed' marker is persisted in
          // this transaction whatever GATE_CANCEL_NOTICE_HOOK says, so no pod can late-claim the row and text it.
          ...(req.ibApprovedCancelNotice || req.ibApprovedNoText ? { cancelNoticeApproved: true } : {}),
          // This route runs the OFFICE version of the activation itself
          // (below) — the shared writer must not fire its lazy one too.
          legacyOutboundActivation: isOfficeReviewConfirm ? 'caller' : undefined,
        });
      });
    } catch (err) {
      if (err && err.status && err.code) {
        return res.status(err.status).json({ error: err.message, code: err.code });
      }
      // transitionJobStatus throws when fromStatus mismatch — surface
      // as 409 so the client can refetch and retry. Other errors
      // bubble to the outer next(err).
      if (err && err.message && err.message.includes('not in state')) {
        return res.status(409).json({
          error: `Job is no longer in state ${fromStatus} (concurrent transition). Refresh and try again.`,
        });
      }
      throw err;
    }
    // The status change is committed from here on. Only the Intelligence Bar replay (cancelServiceFromBar) reads this:
    // a failure after this point must not make it record the action as failed (see there).
    req.ibCommitted = true;
    await techCancel.tellOfficeOfCancel(req, svc, { toStatus });

    // Office confirmation of a pending outbound-review booking from THIS route
    // must run the same side effects as the admin-schedule confirm path (arm
    // deferred reminders, convert the originating call lead, resolve the
    // outbound_booking_review card) — shared hook so the two can't drift.
    // Post-commit, and hook-first/stamp-on-success: the customer_confirmed
    // stamp deferred above lands inside this helper, ONLY when the core legs
    // ran. A failure leaves the row confirmed-but-unstamped for the hourly
    // legacy-activation sweep to retry, instead of stamping a half-armed row
    // that both retry rails then skip forever.
    // (Voice-agent bookings share this lifecycle via
    // OFFICE_REVIEW_PENDING_SOURCE_ACTIONS: office confirm is what arms
    // reminders for them too.)
    // A voice-agent booking is inserted SILENT (relay-booking.js: a pending
    // office-review row is not yet real); the office confirm is when it
    // becomes a visit on the tech's route, and no assignment write follows —
    // so the "new visit" card fires here, post-commit. Call-created
    // office-review rows were announced at insert (call-proc) and stay quiet.
    // Recipient and schedule come from the COMMITTED row the transition
    // returned (codex r9 P1): the status CAS pins only the status, so a
    // reassignment that lands between this route's `svc` read and the
    // transition confirms the NEW holder's row — the earlier read would
    // name a technician the write-time guard then drops, leaving the real
    // holder with no card at all.
    const confirmedRow = transition?.adminPayload || null;
    let officeConfirmActivated = false;
    if (isOfficeReviewConfirm) {
      const { runOfficeConfirmActivation } = require('../services/outbound-review-confirm');
      // A technician token alone is NOT a field confirm — only the
      // row-locked ownership verification above is: an unowned technician
      // confirm runs the OFFICE funnel (fail closed; passing skipCardRequest
      // on the token alone permanently suppressed card collection, since
      // customer_confirmed stamps and no retry rail restores the funnel).
      // The tech that DOES own the visit collects the card in person, so the
      // office-only funnel — and the clearance stamp that arms the pre-visit
      // sweep behind it — must not fire. Same distinction admin-schedule and
      // tech-track draw. (field_confirmed_at was stamped INSIDE the status
      // transaction above under the same verification — atomic with the
      // confirmation, never swallowed.)
      officeConfirmActivated = await runOfficeConfirmActivation(db, svc, 'admin-dispatch', {
        skipCardRequest: fieldConfirmVerified,
      });
    }
    // The tech's "new visit" card keys on a real approval — the pending -> confirmed flip OR a
    // successful activation — so an office approval of a MOVED hold (confirmed -> confirmed)
    // tells the technician too.
    if (isOfficeReviewConfirm && (fromStatus === 'pending' || officeConfirmActivated) && confirmedRow?.tech_id
      && svc.source_action === require('../services/call-booking-source-actions').VOICE_AGENT_BOOKING_SOURCE_ACTION) {
      void require('../services/tech-visit-notifications').notifyTechVisitChange({
        visitId: svc.id, kind: 'assigned', technicianId: confirmedRow.tech_id, actorId: req.technicianId || null,
        snapshot: { date: confirmedRow.scheduled_date, windowStart: confirmedRow.window_start || null, windowEnd: confirmedRow.window_end || null },
      });
    }

    // Customer-visible track_state is owned by services/track-transitions.js.
    // The status update above is the operational source-of-truth on
    // scheduled_services; this helper owns track_state, lifecycle
    // timestamps for the customer tracker, and the en-route SMS fire.
    if (toStatus === 'en_route') {
      try {
        const result = await trackTransitions.markEnRoute(svc.id, {
          actorType: 'admin',
          actorId: req.technicianId,
        });
        await recordTrackTransitionResultFailure({
          jobId: svc.id,
          action: 'mark_en_route',
          actorId: req.technicianId,
          result,
        });
      } catch (e) {
        logger.error(`[admin-dispatch] markEnRoute failed: ${e.message}`);
        await recordTrackTransitionFailure({
          jobId: svc.id,
          action: 'mark_en_route',
          actorId: req.technicianId,
          error: e,
        });
      }
    } else if (toStatus === 'on_site') {
      try {
        const result = await trackTransitions.markOnProperty(svc.id, {
          // Audit provenance for the grouped fan-out (codex #3603 r3): the
          // admin is the actor; the assigned tech stays the one named to
          // the customer (actingTechId deliberately NOT set).
          actorType: 'admin',
          actorId: req.technicianId,
        });
        await recordTrackTransitionResultFailure({
          jobId: svc.id,
          action: 'mark_on_property',
          actorId: req.technicianId,
          result,
        });
      } catch (e) {
        logger.error(`[admin-dispatch] markOnProperty failed: ${e.message}`);
        await recordTrackTransitionFailure({
          jobId: svc.id,
          action: 'mark_on_property',
          actorId: req.technicianId,
          error: e,
        });
      }
    } else if (toStatus === 'completed') {
      try {
        const result = await trackTransitions.markComplete(svc.id, {
          actorType: 'admin',
          actorId: req.technicianId,
        });
        await recordTrackTransitionResultFailure({
          jobId: svc.id,
          action: 'mark_complete',
          actorId: req.technicianId,
          result,
        });
      } catch (e) {
        logger.error(`[admin-dispatch] markComplete failed: ${e.message}`);
        await recordTrackTransitionFailure({
          jobId: svc.id,
          action: 'mark_complete',
          actorId: req.technicianId,
          error: e,
        });
      }
      // Referral reward: marking a recurring first visit completed via this status
      // action completes the service too, so it must credit like /complete + the
      // recap path. The helper self-gates (recurring + first-time + once-per-
      // referee + idempotent); best-effort, never blocks the status change.
      try {
        const referralEngine = require('../services/referral-engine');
        await referralEngine.creditReferralOnFirstService({ customerId: svc.customer_id, serviceId: svc.id });
      } catch (referralErr) {
        logger.warn(`[referral] status-complete credit failed for customer=${svc?.customer_id}: ${referralErr.message}`);
      }
      // A completed service means the deal closed — convert the originating
      // lead to won if it's still open. Best-effort + idempotent; the contact
      // fallback only matches never-converted leads, so a recurring customer's
      // routine completion never sweeps unrelated leads.
      try {
        const { convertLeadFromEvent } = require('../services/lead-estimate-link');
        // `booking` first: recurring-series-extend-hook.test.js anchors on the
        // `source: 'service_completed', customerId: svc.customer_id });` tail.
        await convertLeadFromEvent({ booking: svc, source: 'service_completed', customerId: svc.customer_id });
      } catch (leadErr) {
        logger.warn(`[lead-trigger] status-complete conversion failed for customer=${svc?.customer_id}: ${leadErr.message}`);
      }
      // Recurring plan refill / end-of-plan flag — same maintenance the
      // admin-schedule completion path runs. It historically lived ONLY on
      // that route, which no production completion calls, so ongoing series
      // completed through dispatch ran dry with no refill and no alert.
      // Failure-isolated: never fails the committed status flip.
      try {
        const { runPostCompletionSeriesMaintenance } = require('../services/recurring-series-extend');
        await runPostCompletionSeriesMaintenance({ db, svc, source: 'dispatch_status_complete' });
      } catch (seriesErr) {
        logger.error(`[admin-dispatch] recurring series maintenance failed (non-blocking): ${seriesErr.message}`);
      }
    } else if (toStatus === 'cancelled') {
      // Only the Intelligence Bar cancel carries a recovery record (req.ibCancelBundleId, written in the cancel
      // transaction by cancelServiceFromBar): this request keeps its lease, notes the text outcome and marks the record
      // complete. If the process dies first, the recovery sweep finishes what the card approved (ib-cancel-effect-bundles.js).
      cancelNoticeOutcome = await runCancelPostCommitEffects({ req, svc, notifyCustomer, notes, cancelNoticeOutcome });
      // Counted-plan reseed (owner ruling 2026-09-24): a single-visit cancel
      // inside a 9-application plan adds one back at the end of the series.
      // Only this single-visit branch — the 'following' / 'series' scope
      // above stops the plan. Gated, failure-isolated, post-commit.
      await require('../services/recurring-series-cancel-reseed').runPostCancelSeriesReseed({ db, serviceId: svc.id, source: 'admin-dispatch-status-cancel' });
      await require('../services/post-visit-followup').cancelPendingFollowupsForVisit(svc.id, 'visit_cancelled');
    } else if (toStatus === 'skipped') {
      notifyTechOfSkippedVisit({ req, svc, transition, fromStatus });
      await require('../services/post-visit-followup').cancelPendingFollowupsForVisit(svc.id, 'visit_skipped');
    } else if (toStatus === 'no_show') {
      // Free the tech on the dispatch roster. A no-show marked after the
      // job already went en_route/on_site leaves tech_status.current_job_id
      // pointing at it — completed/cancelled clear it via track-transitions
      // (markComplete/cancel), but this path runs none of those. No-op if
      // the tech has already moved on (clearTechCurrentJob matches on the
      // current_job_id). Best-effort.
      if (svc.technician_id) {
        try {
          const { clearTechCurrentJob } = require('../services/tech-status');
          await clearTechCurrentJob({ tech_id: svc.technician_id, current_job_id: svc.id, status: 'idle' });
        } catch (e) { logger.error(`[admin-dispatch] no-show tech_status clear failed: ${e.message}`); }
      }

      // Void any still-open invoice pre-minted for this visit (the
      // pre-completion / Charge-now path links via invoices.scheduled_service_id)
      // so billing doesn't chase a service the customer was just told was
      // missed. Same money-state-safe helper the cancellation branch uses
      // (skips applied payments / live PaymentIntents); best-effort.
      try {
        const InvoiceService = require('../services/invoice');
        // Inspection-credit reversal runs inside the void helper (after the
        // voids restore any applied credit) — shared hook, can't be forgotten.
        await InvoiceService.voidOpenInvoicesForCancelledService(svc.id);
        await require('../services/post-visit-followup').cancelPendingFollowupsForVisit(svc.id, 'visit_no_show');
      } catch (e) { logger.error(`[admin-dispatch] no-show invoice void sweep failed: ${e.message}`); }

      // One-time card-on-file hold: a no-show triggers the flat fee against the
      // saved card (dark until ONE_TIME_CARD_HOLD; no-op when no hold exists).
      // Best-effort — never fail the committed status flip. The outcome feeds
      // the customer notice below so its charge line is truthful:
      // 'none' | 'charged' | 'review' | 'held'. See runNoShowFeeStep for the
      // outcome meanings (review = Stripe MAY have accepted the fee; held = a
      // collections dispute hold refused it before Stripe was contacted).
      const noShowFeeOutcome = await require('../services/no-show-fee-step').runNoShowFeeStep({ svc });

      // Notify the customer we missed them and invite a reschedule.
      // Best-effort — a Twilio/template failure must not fail the
      // status flip that already committed above.
      try {
        const AppointmentReminders = require('../services/appointment-reminders');
        await AppointmentReminders.handleNoShow(svc.id, {
          sendNotification: notifyCustomer !== false,
          feeOutcome: noShowFeeOutcome,
          // Authenticated dispatcher action with an explicit notify
          // choice — operator provenance for the 8AM-8PM send window
          // (same contract as the rain-out/quick-move moves).
          operatorInitiated: true,
        });
      } catch (e) { logger.error(`[admin-dispatch] no-show notice handling failed: ${e.message}`); }

      // Record the miss so manual no-shows accrue toward the
      // two-no-shows-in-90-days "we've missed you" outreach task, same as
      // the nightly auto-detection. The nightly sweep only scans
      // pending/confirmed rows (scheduler.js missed-appointment check), so
      // once this branch flips the row to no_show it would otherwise never
      // count. Dedup on scheduled_service_id mirrors the sweep's
      // alreadyFlagged guard so a visit the nightly job already logged
      // (while it was still pending) isn't double-counted. Best-effort.
      try {
        // Occurrence-aware dedup: a soft Quick Move no-show logs
        // customer_noshow for an EARLIER slot of this same row
        // (original_date + original_window = the slot that was missed), and
        // that earlier miss must not suppress counting THIS one — including
        // a rebook LATER THE SAME DAY, which only the window distinguishes
        // (codex r2). Match only rows recorded for the current slot; NULL
        // slot fields match legacy rows to preserve their old per-row dedup.
        // the occurrence locked by the transition, never the pre-transaction read (Codex #5669 r3)
        const missedOcc = noShowOccurrence || svc;
        const missedDateStr = missedOcc.scheduled_date
          ? String(missedOcc.scheduled_date instanceof Date ? missedOcc.scheduled_date.toISOString() : missedOcc.scheduled_date).slice(0, 10)
          : null;
        const missedWindowStr = missedOcc.window_start ? `${missedOcc.window_start}-${missedOcc.window_end}` : null;
        const alreadyFlagged = await db('reschedule_log')
          .where({ scheduled_service_id: svc.id, reason_code: 'customer_noshow' })
          .where(function occurrenceMatch() {
            if (!missedDateStr) return; // no slot info — legacy per-row dedup
            this.whereNull('original_date').orWhere(function currentSlot() {
              this.where('original_date', missedDateStr);
              if (missedWindowStr) {
                this.andWhere(function sameWindow() {
                  this.where('original_window', missedWindowStr).orWhereNull('original_window');
                });
              }
            });
          })
          .first('id');
        if (alreadyFlagged) {
          // The nightly check already flagged this occurrence, so no second row is
          // logged — but a person has now called it a no-show: that confirms the
          // existing row (reopening one settled earlier) and its card.
          await require('../services/not-closed-out').confirmMiss({
            logId: alreadyFlagged.id, confirmedBy: req.technicianId, reopen: true,
          });
        }
        if (!alreadyFlagged) {
          const missedAppointment = require('../services/workflows/missed-appointment');
          // the occurrence as it stood under the transition's row lock
          await missedAppointment.onSkip(svc.id, 'manual_no_show', undefined, { occurrence: noShowOccurrence });
        }
      } catch (e) { logger.error(`[admin-dispatch] no-show reschedule_log record failed: ${e.message}`); }
    }

    await db('activity_log').insert({
      admin_user_id: req.technicianId, customer_id: svc.customer_id,
      action: toStatus === 'completed' ? 'service_completed' : 'status_changed',
      description: `${svc.tech_name} marked ${svc.service_type} as ${toStatus} for ${svc.first_name}`,
    });

    res.json({
      success: true,
      ...(cancelNoticeOutcome && cancelNoticeOutcome.notificationSent !== undefined
        ? {
            notificationSent: cancelNoticeOutcome.notificationSent,
            notificationError: cancelNoticeOutcome.notificationError || null,
            ...(cancelNoticeOutcome.notificationPartial ? { notificationPartial: true } : {}),
            ...(cancelNoticeOutcome.notificationUncertain ? { notificationUncertain: true } : {}),
          }
        : {}),
      ...(req.ibLinkedChildReport ? { linkedVisitsSkipped: req.ibLinkedChildReport.skipped } : {}),
      ...(req.ibMoneyReport ? { moneySkipped: req.ibMoneyReport.skipped } : {}),
      ...ibRecoveryReplyFlags(req),
    });
  } catch (err) { next(err); }
}

// The Intelligence Bar's cancel of a visit with an invoice, credit or linked visit (GATE_IB_CANCEL_WITH_EFFECTS, owner
// decision 2026-10-12) runs the SAME handler as PUT /:serviceId/status, without an HTTP request (the sendInvoiceFromBar
// pattern in admin-invoices.js): the handler gets the only request fields it reads and a capture response, and the
// promise resolves the reply it would send, { status, json }. The body is the carded one and nothing else: status
// 'cancelled', scope 'this_only', the operator's reason and notifyCustomer as the card showed it. No waiveCardHoldFee
// and no coordinates. `beforeCommit(trx)` runs inside the handler's cancel transaction right after it locks the visit.
// `approvedNotice` and `linkedChildren` carry what the card showed: the send uses exactly that text, and the linked
// visits not on the card (or changed since) are left alone and reported as `linkedVisitsSkipped`.
// `recovery` ({ pendingActionId }) turns on the recovery record: right after `beforeCommit`'s re-check passes, the cancel
// transaction also writes one ib_cancel_effect_bundles row holding the card's approved effects (the pinned invoices and
// credits, the approved text per recipient or the no-text choice, the approved linked visits, the pending action id and the
// actor), so the work after the commit survives a process exit (services/ib-cancel-effect-bundles.js). Any failure to
// write it aborts the cancel. Without `recovery` nothing is written.
function cancelServiceFromBar({ serviceId, notifyCustomer, notes, actor, beforeCommit, approvedNotice, linkedChildren, approvedMoney, recovery }) {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(json) { resolve({ status: this.statusCode, json }); return this; },
    };
    const req = {
      params: { serviceId },
      body: { status: 'cancelled', scope: 'this_only', notifyCustomer: notifyCustomer !== false, ...(notes ? { notes } : {}) },
      techRole: 'admin',
      technicianId: actor?.technicianId || null,
      ibBeforeCancelCommit: recovery
        ? async (trx) => {
          if (beforeCommit) await beforeCommit(trx);
          req.ibCancelBundleId = await require('../services/ib-cancel-effect-bundles').insertBundle(trx, {
            pendingActionId: recovery.pendingActionId || null,
            scheduledServiceId: serviceId,
            actorId: actor?.technicianId || null,
            notes,
            notifyCustomer: notifyCustomer !== false,
            approvedNotice: approvedNotice || null,
            linkedChildren: Array.isArray(linkedChildren) ? linkedChildren : [],
            approvedMoney: approvedMoney || {},
          });
        }
        : beforeCommit,
      // The card's approvals: the text per recipient ([{ recipient_key, body }]) and the linked visits
      // ([{ id, status, scheduled_date, service_type }]). The handler's cascade cancels only those.
      ibApprovedCancelNotice: approvedNotice || null,
      // The card explicitly chose no customer text (notifyCustomer false): that choice must be durable too.
      ibApprovedNoText: notifyCustomer === false,
      ibApprovedLinkedChildren: Array.isArray(linkedChildren) ? linkedChildren : null,
      ibLinkedChildReport: Array.isArray(linkedChildren) ? { skipped: [] } : null,
      // The card's money effects ({ invoices, creditReversalOfferIds }); anything that changed is skipped and reported.
      ibApprovedMoney: approvedMoney || null,
      ibMoneyReport: approvedMoney ? { skipped: [] } : null,
    };
    // A failure AFTER the cancel committed (the activity log insert, a settlement step...) must not reject: the visit is
    // cancelled, the text and the money settlement may already have run, and a rejection would make the caller record
    // the action as failed and drop the receipt with its warnings. Resolve what is known, flagged postCommitFailure.
    const fail = (err) => {
      if (!req.ibCommitted) { reject(err); return; }
      logger.error(`[admin-dispatch] bar cancel of ${serviceId} committed, then a later step failed: ${err && err.message}`);
      const notice = req.ibCancelNoticeOutcome;
      resolve({
        status: 200,
        json: {
          success: true,
          postCommitFailure: (err && err.message) || 'a step after the cancel failed',
          ...(notice && notice.notificationSent !== undefined
            ? {
                notificationSent: notice.notificationSent,
                notificationError: notice.notificationError || null,
                ...(notice.notificationPartial ? { notificationPartial: true } : {}),
                ...(notice.notificationUncertain ? { notificationUncertain: true } : {}),
              }
            : {}),
          ...(req.ibLinkedChildReport ? { linkedVisitsSkipped: req.ibLinkedChildReport.skipped } : {}),
          ...(req.ibMoneyReport ? { moneySkipped: req.ibMoneyReport.skipped } : {}),
          ...ibRecoveryReplyFlags(req),
        },
      });
    };
    Promise.resolve(serviceStatusHandler(req, res, fail)).catch(fail);
  });
}

// GET /api/admin/dispatch/:serviceId/complete-preview
//
// Read-only preview for the one-tap "Complete - Protocol Performed"
// flow. Resolves the standard protocol defaults for the service
// without writing anything, and returns the bundle the tech would be
// attesting to plus a stable snapshot hash. It is intentionally gated
// until the submit-side handshake/resume path is present; otherwise a
// backend-only preview can advertise an action the UI cannot safely
// complete.
//
// Response shape:
//   200 { available: true, mode: 'one_tap_available',
//         snapshotHash, buttonCopy, attestationText, summary }
//   200 { available: false, reason: '<resolver reason>', ...details }
//
// Both branches return 200 — the `available` flag drives the client.
// The route returns 4xx only for service-not-found, auth, or input
// validation errors.
router.get('/:serviceId/complete-preview', async (req, res, next) => {
  try {
    const { resolveStandardCompletionDefaults, CUSTOMER_INTERACTION_CHOICES } =
      require('../services/completion-defaults-resolver');

    const customerInteractionChoice = req.query.customerInteraction || null;
    if (customerInteractionChoice
      && !CUSTOMER_INTERACTION_CHOICES.includes(customerInteractionChoice)
    ) {
      return res.status(400).json({
        error: 'Invalid customerInteraction value.',
        code: 'customer_interaction_invalid',
        validChoices: CUSTOMER_INTERACTION_CHOICES,
      });
    }

    if (!oneTapCompletionSubmitEnabled()) {
      return res.json({
        available: false,
        reason: 'one_tap_submit_not_enabled',
        mode: 'detailed_form_required',
      });
    }

    const result = await resolveStandardCompletionDefaults({
      serviceId: req.params.serviceId,
      customerInteractionChoice,
      now: new Date(),
    });

    if (!result.ok) {
      if (result.reason === 'service_not_found') {
        return res.status(404).json({ error: 'Service not found', code: 'service_not_found' });
      }
      return res.json({
        available: false,
        reason: result.reason,
        // Surface the reason-specific detail fields the resolver
        // returned without re-listing them here — the resolver owns
        // the shape per reason, the route is just a pass-through.
        ...result,
        ok: undefined,
      });
    }

    const { snapshot, snapshotHash } = result;
    return res.json({
      available: true,
      mode: 'one_tap_available',
      snapshotHash,
      buttonCopy: 'Complete — Protocol Performed',
      attestationText: snapshot.techAttestationText,
      summary: {
        protocolName: snapshot.protocolName,
        protocolKey: snapshot.protocolKey,
        protocolTemplateVersion: snapshot.protocolTemplateVersion,
        products: snapshot.products.map((p) => p.productName),
        areas: snapshot.areas.map((a) => a.label),
        actions: snapshot.actions.map((a) => ({ label: a.label, required: a.required })),
        customerInteraction: snapshot.customerInteraction,
        customerInteractionSource: snapshot.customerInteractionSource,
        sendSms: snapshot.sendSms,
        review: snapshot.review,
        recapMode: snapshot.recapMode,
      },
    });
  } catch (err) { next(err); }
});

// GET /api/admin/dispatch/:serviceId/default-products (owner ruling
// 2026-09-26): the Complete Service drawer's product list, for a non-lawn
// spray/granule/bait service, prefilled from the service's protocol visit
// (server/config/protocols.json visit.completionDefaultProducts) — see
// server/services/completion-product-defaults.js for the resolution and
// each product's protocol-specified application method. Read-only and
// fail-soft: any resolution error answers an empty product list (never
// 500s the drawer open). No services.default_products fallback (Codex r2
// P2, PR #5049): the client only ever seeds source 'protocol_visit', so a
// second, unreachable source was dead code and was removed.
//
// Response: { serviceId, programKey, matchedVisit: {visit, reason, matched},
//   source: 'protocol_visit' | 'excluded_lawn' | 'none',
//   products: [{ id, name, category, formulation, defaultRatePer1000,
//     rateUnit, defaultRate, defaultUnit, applicationMethod,
//     completionApplicationMethod, epaRegNumber,
//     source: { programKey, visit, origin } }],
//   unresolved: ['<name with no matching active catalog row>'],
//   materials: what the visit can count off stock with no product line (services/visit-stock-usage.js),
//   pestBand, pestSizing: on a visit that sprays the outside band, the sprayer's output and the home's size }
router.get('/:serviceId/default-products', async (req, res, next) => {
  try {
    const scheduled = await technicianCurrentVisitFilter(req,
      db('scheduled_services').where({ id: req.params.serviceId })).first('id', 'service_type', 'customer_id', 'property_id', 'scheduled_date', 'technician_id', 'assigned_equipment_system_id');
    if (!scheduled) return res.status(404).json({ error: 'Service not found' });
    const { resolveCompletionProductDefaults } = require('../services/completion-product-defaults');
    const defaults = await require('../services/pest-band-sprayer').withPestBand(await resolveCompletionProductDefaults({ db, serviceId: req.params.serviceId }), scheduled);
    // `grassType`: the visit's own lawn, for the full form's Bahia line on any product picked there, a one-time lawn visit's too.
    const result = { ...defaults, materials: await require('../services/visit-stock-usage').materialsForVisit(db, req.params.serviceId),
      grassType: await require('../services/job-card-lawn-grass').visitGrassType(req.params.serviceId, db) };
    // The resolution reads the visit's application history; a reassignment
    // during that read must not hand it to the former technician (same
    // before-and-after check as the Job Card route).
    const recheck = technicianCurrentVisitFilter(req, db('scheduled_services').where('scheduled_services.id', req.params.serviceId));
    const includeFertilizer = ['tree_shrub', 'palm'].includes(detectServiceLine(scheduled.service_type));
    // The home's size, so the full form's outside tanks are this home's own, as on the Job tab and the short sheet.
    const { pestSizing } = result.pestBand
      ? await require('../services/pest-tank-sizing').pestSizingForCard({ serviceId: req.params.serviceId, serviceLine: 'pest' }) : {};
    // Taurus SC's yearly label limit at this home (from the compliance ledger) for the pest house mix: unknown (no key) leaves Taurus off it.
    const taurusYearly = pestSizing ? pestSizing.taurusYearly : await require('../services/taurus-yearly-count').taurusYearlyCount(scheduled);
    const stillInScope = includeFertilizer
      ? await recheck.leftJoin('customers', 'customers.id', 'scheduled_services.customer_id')
        .first('scheduled_services.id', 'scheduled_services.scheduled_date', 'scheduled_services.service_address_line1',
          'scheduled_services.service_address_city', 'scheduled_services.service_address_zip',
          'customers.address_line1', 'customers.city', 'customers.zip')
      : await recheck.first('id');
    if (!stillInScope) return res.status(404).json({ error: 'Service not found' });
    if (includeFertilizer) {
      const { inferTreeShrubOrdinanceZone } = require('../services/tree-shrub-closeout');
      const { nutriRootPickerEvidence } = require('../services/tree-shrub-fertilizer-evidence');
      const zone = inferTreeShrubOrdinanceZone(stillInScope);
      return res.json({ ...result, ...(taurusYearly ? { taurusYearly } : {}), treeShrubFertilizer: { ordinanceZone: zone, ...nutriRootPickerEvidence({ zone, serviceDate: stillInScope.scheduled_date }) } });
    }
    res.json({ ...result, ...(pestSizing && { pestSizing }), ...(taurusYearly ? { taurusYearly } : {}) });
  } catch (err) { next(err); }
});

// GET and PUT /:serviceId/late-products — the products on a finished pest, bee and wasp or lawn visit, and adding, correcting or taking one off
// (owner 2026-12-30). The office, and the visit's own technician: router.param, then again on the locked row. Nothing reaches the customer.
const lateProductsRoute = (handler) => async (req, res, next) => {
  try {
    return res.json(await handler(require('../services/visit-late-products'), req));
  } catch (err) {
    if (!err.extra) return next(err);
    return res.status(err.status).json({ error: err.message, code: err.code, ...err.extra });
  }
};
router.get('/:serviceId/late-products', lateProductsRoute((late, req) => late.readLateProducts(req.params.serviceId)));
router.put('/:serviceId/late-products', lateProductsRoute((late, req) => late.saveLateProducts({
  serviceId: req.params.serviceId, body: req.body, actor: { id: req.technicianId || null, role: req.techRole },
  mayWrite: (svc) => technicianVisitRowInScope(req, svc),
})));

// Lightweight side-effects poll for the completion panel (codex P1 #3187
// r11): while a committed completion's side effects run, the client polls
// THIS read-only status instead of replaying the media-bearing completion
// POST (base64 photos, ~MBs) every five seconds. All derivation lives in
// CompletionAttempts.completionStatusForService; auth = the router-wide
// adminAuthenticate + requireTechOrAdmin.
router.get('/:serviceId/completion-status', async (req, res) => {
  try {
    // Same per-visit technician boundary as the completion POST (codex P2
    // #3187 r12): the status carries attempt state, serviceRecordId, and —
    // same-key — the stored completion response, so a technician may read
    // it only for their own assigned visit; admins keep office-wide reach.
    const svc = await db('scheduled_services')
      .where({ id: req.params.serviceId })
      .select('id', 'technician_id')
      .first();
    if (!svc) return res.status(404).json({ error: 'Service not found' });
    const ownershipError = completionOwnershipError({
      role: req.techRole,
      actorTechnicianId: req.technicianId,
      assignedTechnicianId: svc.technician_id,
    });
    if (ownershipError) {
      return res.status(ownershipError.status).json(ownershipError.payload);
    }

    {
      // One atomic re-read (not the svc snapshot above; runs AFTER ownership so an unowned tech never learns visit ids — codex r10 P2) so a group
      // attachment that landed after the load is still seen, and lookup
      // errors propagate (fail closed) instead of silently allowing a
      // duplicate completion. An orphaned visit pointer also blocks —
      // dissolution NULLs child visit_id in the same transaction, so an
      // orphan means something is mid-flight or broken, never "go ahead".
      const membership = await db('scheduled_services as ss')
        .leftJoin('service_visits as sv', 'sv.id', 'ss.visit_id')
        .where('ss.id', req.params.serviceId)
        .first('ss.visit_id', 'sv.status as visit_status', 'sv.behavior_version');
      if (membership && membership.visit_id
          && String(membership.visit_status || '') !== 'dissolved') {
        // READ-ONLY here (codex #3590 r2 P1: nothing may mutate the visit
        // before ownership/validation): hard-409 only when a completion
        // packet exists — that is the double-completion race the guard
        // exists for. An OPEN packet-less visit falls through; the
        // POST-claim re-check (after ownership + validators + the durable
        // claim) applies the Phase-1 dissolve fallback atomically.
        const packet = await db('visit_completion_packets')
          .where({ visit_id: membership.visit_id }).first('id');
        if (packet || Number(membership.behavior_version) >= 2 || ['closing', 'closed'].includes(String(membership.visit_status || ''))) {
          return res.status(409).json({
            error: 'This service is part of a grouped visit — complete it from the visit sheet, or use "Separate these services" first.',
            code: 'visit_grouped',
            visitId: membership.visit_id,
          });
        }
      }
    }

    const status = await CompletionAttempts.completionStatusForService({
      serviceId: req.params.serviceId,
      idempotencyKey: String(req.query.idempotencyKey || ''),
    });
    res.json(sanitizeTechCompletionPayload(req, status));
  } catch (e) {
    logger.error(`[dispatch] completion-status read failed for ${req.params.serviceId}: ${e.message}`);
    res.status(500).json({ error: 'Failed to read completion status' });
  }
});

// Completion invoice-candidate lookups + reconciliation live in
// services/completion-invoice-candidate.js (shared with the card-expiry
// exemption so both read the same rows through the same rules).

router.post('/:serviceId/complete', async (req, res, next) => {
  try {
    if (req.body?.autoGenerateReport === true) {
      return res.status(400).json({
        error: 'Preview and generate the service report before completing this visit.',
        code: 'auto_report_requires_preview',
      });
    }
    const result = await completeScheduledService({
      serviceId: req.params.serviceId,
      body: req.body,
      actor: { techRole: req.techRole, technicianId: req.technicianId, technician: req.technician },
      idempotencyKey: req.get('Idempotency-Key'),
    });
    return res.status(result.status).json(sanitizeTechCompletionPayload(req, result.body));
  } catch (err) {
    return next(err);
  }
});

// PUT /api/admin/dispatch/:serviceId/reorder
// Fenced + stale-guarded (uncapped audit r22 P1): every route_order writer
// holds the tech-day 'slot-reserve' advisory lock or it can interleave with
// the nightly reorder's fenced rewrite and leave a mixed sequence. The write
// is keyed to the tech-day read before the lock — a row that moved while we
// waited misses the predicate and the request 409s instead of stamping a
// stale sequence onto the row's new day.
router.put('/:serviceId/reorder', async (req, res, next) => {
  try {
    const { lockTechDays } = require('../services/scheduling/tech-day-lock');
    let reorderedDay = null;
    await db.transaction(async (trx) => {
      // codex-review (PR #4673 round 3): lockOwnedLiveVisit's FOR UPDATE
      // taken BEFORE lockTechDays inverted the lock order
      // dispatch-assignment.js:204 uses (advisory tech-day lock first, THEN
      // row lock/update) — two concurrent transactions taking the two locks
      // in opposite orders can deadlock. Read the provisional row UNLOCKED
      // (same as dispatch-assignment.js's own `dayRow` read), THEN take the
      // advisory lock, THEN validate ownership through the canonical
      // technicianVisitRowInScope predicate (dead statuses, staleness — not
      // just a technician_id compare) before the write. A row that changed
      // between the provisional read and the lock is caught by the same
      // "0 rows updated = stale, 409" CAS the update already relied on.
      const prov = await trx('scheduled_services')
        .where({ id: req.params.serviceId })
        .first('technician_id', 'status', 'scheduled_date', trx.raw("to_char(scheduled_date, 'YYYY-MM-DD') as day"));
      if (!prov) throw Object.assign(new Error('Service not found'), { status: 404, code: 'not_found' });
      if (!technicianVisitRowInScope(req, prov)) {
        throw Object.assign(new Error('Not assigned to this service'), { status: 403, code: 'service_not_assigned' });
      }
      const { routeOrderValueForDate } = require('../services/scheduling/route-order-horizon');
      const nextRouteOrder = routeOrderValueForDate(prov.day, req.body.routeOrder);
      await lockTechDays(trx, [{ techId: prov.technician_id, date: prov.day }]);
      const updated = await trx('scheduled_services')
        .where({ id: req.params.serviceId })
        .whereRaw("to_char(scheduled_date, 'YYYY-MM-DD') = ?", [prov.day])
        .modify((q) => (prov.technician_id ? q.where('technician_id', prov.technician_id) : q.whereNull('technician_id')))
        .update({ route_order: nextRouteOrder });
      if (updated !== 1) throw Object.assign(new Error('schedule changed while reordering'), { code: 'STALE_OPTIMIZE' });
      reorderedDay = prov.day;
    });
    // A manual reorder writes route_order directly, outside the batched
    // dispatch/rebooker paths — without this the day's card stays stale
    // after an operator fixes the route (codex #4295 r2 P2).
    if (reorderedDay) {
      try {
        await require('../services/scheduling/quality-after-change').refreshScheduleQualityAfterChange({ dates: [reorderedDay] });
      } catch (e) {
        logger.error(`[dispatch] reorder route quality refresh failed: ${e.message}`);
      }
    }
    res.json({ success: true });
  } catch (err) {
    if (err && err.status && err.code) return res.status(err.status).json({ error: err.message, code: err.code });
    if (err.code === 'STALE_OPTIMIZE') return res.status(409).json({ error: 'Schedule changed while reordering — reload and retry' });
    next(err);
  }
});

// PUT /api/admin/dispatch/reorder-bulk
// One transaction, complete tech-day lock union acquired ONCE sorted, every
// write keyed to its pre-lock tech-day — same contract as the single-row
// endpoint above. The pre-fence version wrote row-by-row unfenced and
// non-transactional: racing the nightly reorder could land half the manual
// order before its rewrite and half after (uncapped audit r22 P1).
router.put('/reorder/bulk', async (req, res, next) => {
  try {
    const { order } = req.body;
    const { lockTechDays } = require('../services/scheduling/tech-day-lock');
    const reorderedDays = new Set();
    await db.transaction(async (trx) => {
      // codex-review (PR #4673 round 3): a FOR UPDATE here, before
      // lockTechDays, would invert the lock order dispatch-assignment.js:204
      // uses (advisory tech-day lock first, then row lock/update) and could
      // deadlock a concurrent reassignment. Read UNLOCKED — the tech-day
      // advisory lock below already fences the concurrent-write case this
      // batch cares about, and the per-item "0 rows updated = stale" CAS
      // below catches anything that changed between this read and the lock.
      const rows = await trx('scheduled_services')
        .whereIn('id', (order || []).map((i) => i.serviceId))
        .select('id', 'technician_id', 'status', 'scheduled_date', trx.raw("to_char(scheduled_date, 'YYYY-MM-DD') as day"));
      const byId = new Map(rows.map((r) => [String(r.id), r]));
      await lockTechDays(trx, rows.map((r) => ({ techId: r.technician_id, date: r.day })));
      for (const item of order || []) {
        const prov = byId.get(String(item.serviceId));
        if (!prov) continue; // pre-fence behavior: unknown id was a silent no-op
        // Ownership: a technician token may only reorder its OWN CURRENT
        // visits — a row belonging to another tech, a dead-status row, or
        // one outside the 7-day access window is skipped, same as an
        // unknown id (ADMIN-BUG-R35 / codex-review: not just a bare
        // technician_id compare).
        if (!technicianVisitRowInScope(req, prov)) continue;
        const { routeOrderValueForDate } = require('../services/scheduling/route-order-horizon');
        const nextRouteOrder = routeOrderValueForDate(prov.day, item.routeOrder);
        const updated = await trx('scheduled_services')
          .where({ id: item.serviceId })
          .whereRaw("to_char(scheduled_date, 'YYYY-MM-DD') = ?", [prov.day])
          .modify((q) => (prov.technician_id ? q.where('technician_id', prov.technician_id) : q.whereNull('technician_id')))
          .update({ route_order: nextRouteOrder });
        if (updated !== 1) throw Object.assign(new Error('schedule changed while reordering'), { code: 'STALE_OPTIMIZE' });
        reorderedDays.add(prov.day);
      }
    });
    // One refresh for every date this bulk reorder touched — a manual
    // reorder writes route_order directly, outside the batched
    // dispatch/rebooker paths (codex #4295 r2 P2).
    if (reorderedDays.size) {
      try {
        await require('../services/scheduling/quality-after-change').refreshScheduleQualityAfterChange({ dates: [...reorderedDays] });
      } catch (e) {
        logger.error(`[dispatch] bulk reorder route quality refresh failed: ${e.message}`);
      }
    }
    res.json({ success: true });
  } catch (err) {
    if (err.code === 'STALE_OPTIMIZE') return res.status(409).json({ error: 'Schedule changed while reordering — reload and retry' });
    next(err);
  }
});

// Owner-only vendor/COGS columns on products_catalog (same rule as
// admin-inventory's OWNER_ONLY_PRODUCT_FIELDS / stripOwnerPricing, the
// 2026-08-25 role lockdown — "per-product cost/COGS fields — owner-only").
// This route selected the raw row with none of that projection
// (ADMIN-BUG-R43); pest-recap.js's own read of this same table already
// avoids the trap with an explicit agronomic select list.
const { dialRatesFor } = require('../services/spreader-settings');
const { spotWater } = require('../config/label-rate-steps');
const { lawnTargets } = require('../services/lawn-target-photos');
const CATALOG_OWNER_ONLY_FIELDS = [
  'best_price', 'best_vendor', 'best_vendor_pricing_id',
  'best_price_amount_cached', 'best_price_vendor_id_cached',
  'best_price_updated_at', 'best_price_status',
  'cost_per_unit', 'cost_unit', 'monthly_cost_estimate',
  'needs_pricing', 'siteone_sku', 'auto_reorder_vendor_id', 'reorder_quantity',
];
function stripCatalogOwnerPricing(row) {
  const out = { ...row };
  for (const key of CATALOG_OWNER_ONLY_FIELDS) delete out[key];
  return out;
}

// What the visit and project forms read of a product (products-catalog-form-fields.test.js follows their code). The label texts, prices and
// review columns are two thirds of a row and no form shows them: a technician on a weak signal should not wait for them.
const FORM_CATALOG_FIELDS = [
  'id', 'name', 'display_name', 'category', 'subcategory', 'active', 'active_ingredient', 'product_type', 'formulation', 'epa_reg_number',
  'moa_group', 'irac_group', 'frac_group', 'hrac_group', 'hrac_group_secondary', 'analysis_n', 'analysis_p',
  'default_rate', 'default_unit', 'rate_unit', 'default_rate_per_1000', 'max_label_rate_per_1000', 'application_method',
  'use_site_rates', 'target_pests', 'service_lines', 'inventory_on_hand', 'inventory_unit', 'low_stock_threshold', 'unit_weight_oz',
];

const withLawnFacts = (product) => ({ ...product, dial_rates: dialRatesFor(product.name), spot_water: spotWater(product.name), treats: lawnTargets(product) });

// GET /api/admin/dispatch/products/catalog (?fields=form: only FORM_CATALOG_FIELDS of each product; else the whole row)
router.get('/products/catalog', async (req, res, next) => {
  try {
    const products = await db('products_catalog')
      .where({ active: true, tech_selectable: true })
      .orderBy('category')
      .orderBy('name')
      .select(req.query.fields === 'form' ? FORM_CATALOG_FIELDS : '*');
    const isAdminRequest = req.techRole === 'admin';
    const shown = isAdminRequest ? products : (await closeoutStock(req, { products })).products.map(stripCatalogOwnerPricing);
    res.json({ products: shown.map(withLawnFacts) });
  } catch (err) { next(err); }
});

// =========================================================================
// PEST CONTROL SERVICE RECAP
// Lightweight "complete + customer recap" path for pest_control services
// (the recurring/one-time pest visits that were being forced into the
// heavy CreateProjectModal). Recap-only completion — no invoicing —
// writing service_records + service_products and optionally texting the
// customer. The router runs requireTechOrAdmin (line ~746) so the tech
// portal reaches these too. See services/pest-recap.js.
// =========================================================================
const PestRecap = require('../services/pest-recap');

function recapActor(req) {
  return {
    actorType: req.techRole === 'admin' ? 'admin' : 'tech',
    actorId: req.technicianId || null,
  };
}

// Techs may only recap their own assigned services; admins any. Returns
// true if allowed, otherwise writes the response and returns false.
async function assertRecapOwnership(req, res) {
  if (req.techRole === 'admin') return true;
  const svc = await db('scheduled_services')
    .where({ id: req.params.serviceId })
    .first('technician_id', 'status', 'scheduled_date');
  if (!svc) { res.status(404).json({ error: 'Service not found' }); return false; }
  if (!technicianVisitRowInScope(req, svc)) {
    res.status(403).json({ error: 'Not assigned to this service' });
    return false;
  }
  return true;
}

function recapStatusForReason(reason) {
  if (reason === 'not_found') return 404;
  // Conflict: pest-control gate, a cancelled/skipped visit that can't be
  // recapped, or a stale recap against a job rescheduled to a future day.
  if (reason === 'not_pest_control' || reason === 'service_cancelled' || reason === 'service_skipped'
    || reason === 'future_scheduled_date' || reason === 'visit_identity_changed'
    || reason === VISIT_NO_CUSTOMER_CODE) return 409;
  return 400;
}

async function stripRecentCommsIfReassigned(req, ctx, payload) {
  if (!(payload.recentCustomerComms || payload.customerMessages) || req.techRole === 'admin') return payload;
  const omit = () => { const { recentCustomerComms: _comms, customerMessages: _messages, ...rest } = payload; return rest; };
  const day = dateOnlyString(ctx.service?.scheduledDate);
  if (!ctx.service?.id || !ctx.service?.customerId || !day) return omit();
  try {
    const still = await db('scheduled_services')
      .where({ id: ctx.service.id, customer_id: ctx.service.customerId, scheduled_date: day })
      .first('technician_id', 'status', 'scheduled_date');
    return still && technicianVisitRowInScope(req, still) ? payload : omit();
  } catch (err) {
    logger.warn(`[pest-recap/context] ownership recheck failed for ${ctx.service.id}: ${err?.code || 'Error'}`);
    return omit();
  }
}

// GET /:serviceId/customer-messages — what the customer reported and their recent texts and emails, for the assessment
// sheet and the full form (the other complete sheets carry `customerMessages` in their own context). Same screens, gate
// and reassignment recheck as the contexts. {} when there is nothing to show.
router.get('/:serviceId/customer-messages', async (req, res, next) => {
  try {
    if (!(await assertRecapOwnership(req, res))) return;
    const row = await db('scheduled_services').where({ id: req.params.serviceId })
      .first('id', 'customer_id', 'scheduled_date', 'service_type');
    if (!row) return res.status(404).json({ error: 'Service not found' });
    const service = {
      id: row.id, customerId: row.customer_id, scheduledDate: dateOnlyString(row.scheduled_date), serviceType: row.service_type,
    };
    const found = await require('../services/closeout-handoff').customerMessagesForVisit(db, service);
    return res.json(await stripRecentCommsIfReassigned(req, { service }, found));
  } catch (err) { return next(err); }
});

// What ?include= adds to the pest sheet's context: the picker's most-used list, and at a stop with a lawn visit also what its lawn
// page reads of a product, so one sheet reads the products once.
const CONTEXT_INCLUDES = {
  common_products: { includeCommonProducts: true },
  'common_products,lawn_products': { includeCommonProducts: true, productColumns: FORM_CATALOG_FIELDS, shown: withLawnFacts },
};

// GET /:serviceId/pest-recap/context — service info + timeline + product catalog.
router.get('/:serviceId/pest-recap/context', async (req, res, next) => {
  try {
    if (!(await assertRecapOwnership(req, res))) return;
    const { shown, ...include } = { shown: (product) => product, ...CONTEXT_INCLUDES[req.query.include] };
    // The stock is read here, never after the ownership check that lets the customer's messages through.
    const ctx = await closeoutStock(req, await PestRecap.buildRecapContext(req.params.serviceId, undefined, include));
    if (!ctx.ok) return res.status(recapStatusForReason(ctx.reason)).json({ error: ctx.reason });
    ctx.products = ctx.products.map(shown);
    const gates = require('../config/feature-gates');
    // GATE_ONE_TAP_REPORT: the pest report sheet runs the one-tap flow. The key exists only while the gate is live, and
    // only for a visit of a recurring series or a re-service (the pest re-service, or a free callback booked under a
    // regular key: the sheet's own isReserviceVisit); a one-time visit keeps today's sheet.
    // /complete takes a pest visit's stock below zero instead of refusing (the same rule), so the sheet lets a
    // 0-in-stock product through. The key exists only on a pest visit.
    const stockAdvisory = isPestStockAdvisoryCompletion({ service_type: ctx.service?.serviceType });
    const [taurusYearly, topchoice, handoff, treatmentAddons, undoSend] = await Promise.all([
      // Taurus SC's yearly label limit at this home (from the compliance ledger): whether another 0.03% application fits, so the house mix can leave it out.
      // Unknown (no key) leaves Taurus off the house mix; the count never blocks the sheet.
      require('../services/taurus-yearly-count').taurusYearlyCount({
        id: ctx.service?.id, customer_id: ctx.service?.customerId, property_id: ctx.service?.propertyId,
        scheduled_date: ctx.service?.scheduledDate,
      }),
      require('../services/topchoice-yearly-count').autofillContextFields(ctx),
      require('../services/closeout-handoff').handoffContextField(db, ctx, null, { includeRecentComms: true, techRole: req.techRole }),
      require('../services/closeout-handoff').treatmentAddonsContextField(db, req.params.serviceId),
      require('../services/staged-service-completion').undoSendContextField(db, ctx, req, 'pest'),
    ]);
    const safeHandoff = await stripRecentCommsIfReassigned(req, ctx, handoff);
    res.json({
      ...ctx,
      ...(taurusYearly ? { taurusYearly } : {}),
      ...topchoice,
      ...require('../services/closeout-handoff').phase1ContextField(),
      ...safeHandoff,
      ...treatmentAddons,
      ...undoSend,
      // The pest Fast Complete sheet shows its Wrap-up section (a sheet from before the section was permanent still reads this key).
      wrapUp: true,
      ...(gates.oneTapReportLive()
        && (ctx.service?.isRecurring === true || ctx.service?.isCallback === true || ctx.service?.serviceKey === 'pest_re_service')
        ? { oneTap: true } : {}),
      ...(stockAdvisory ? { stockAdvisory: true } : {}),
      ...require('../utils/closeout-voice-split').oneBreathContextField(req.techRole),
    });
  } catch (err) { next(err); }
});

// POST /:serviceId/pest-recap/draft — AI-draft the customer recap copy.
router.post('/:serviceId/pest-recap/draft', async (req, res, next) => {
  try {
    if (!(await assertRecapOwnership(req, res))) return;
    const { technicianNotes, areasTreated, products } = req.body || {};
    const result = await PestRecap.draftRecapMessage({
      serviceId: req.params.serviceId,
      technicianNotes,
      areasTreated,
      products: Array.isArray(products) ? products : [],
      includeCustomerComms: req.body?.includeCustomerComms === true,
    });
    if (!result.ok) return res.status(recapStatusForReason(result.reason)).json({ error: result.reason });
    res.json(result);
  } catch (err) { next(err); }
});

// POST /:serviceId/pest-recap/report-note — the technician's own note as the customer's report will show it (report speed
// plan step 2, owner 2026-11-19 *note I*, *read first*). One model call tidies the note, the report's checks read the answer,
// and the fixed sentence stands in when no tidied note passes: { ok, text, source: 'cleaned' | 'fixed', reason? }. The
// technician reads the text on the sheet before it is sent. Writes nothing, sends nothing; up to four paid provider calls
// for a note (two tries, each with the fallback provider) unless the same note was tidied in the last 30 minutes. The
// param is NAMED :reportNoteServiceId, not :serviceId, so router.param('serviceId') does not read the visit first (the
// lawn-fast routes' reason): the dark gate (404 {enabled:false}, nothing read), the id must be a uuid, then the sibling
// routes' ownership assertion. The fixed sentence names no area: the body's labels are not read, so no free text from
// the request reaches the report. See services/service-report/report-own-note-writer.js.
function reportNoteVisitRefusal({ ok, reason, svc, profile, eligible }) {
  if (!ok) return reason;
  // A failed profile lookup is an outage the sheet may retry (503), not an ineligible visit.
  if (!profile) return 'profile_unavailable';
  // The completion takes a note only on the report's pest layout (detectServiceLine of the visit label), so a pest
  // profile under a label read as another line is refused here too (409): the sheet writes the writer's report.
  if (!eligible || detectServiceLine(svc.service_type || '') !== 'pest') return 'not_pest_control';
  return svc.customer_id ? null : VISIT_NO_CUSTOMER_CODE;
}
// Dark gate ahead of the limiter: while off, a request is the 404 and never spends the staff bucket. Paid calls: a cap
// per staff bucket (rate-limit-key.js), like the voice-fill reads.
const reportOwnNoteGate = (req, res, next) => (
  require('../config/feature-gates').reportOwnNoteLive() ? next() : res.status(404).json({ enabled: false })
);
const reportOwnNoteLimiter = require('express-rate-limit')({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: require('../middleware/rate-limit-key').rateLimitKey,
  message: { error: 'Too many note previews. Type the report for now.' },
});
router.post('/:reportNoteServiceId/pest-recap/report-note', reportOwnNoteGate, reportOwnNoteLimiter, async (req, res, next) => {
  try {
    const id = req.params.reportNoteServiceId;
    if (!require('../services/reservice-office-request').isUuid(id)) {
      return res.status(404).json({ error: 'Service not found', code: 'not_found' });
    }
    req.params.serviceId = id;
    if (!(await assertRecapOwnership(req, res))) return;
    // Strict: a failed profile probe refuses (500), never a synthesized pest profile that reaches the paid call.
    const visit = await PestRecap.resolveEligibility(req.params.serviceId, db, { strict: true });
    // The row the writer reads is judged again, before any refusal names the visit: a visit reassigned since the
    // ownership read is refused.
    if (visit.ok && !technicianVisitRowInScope(req, visit.svc)) {
      return res.status(403).json({ error: 'Not assigned to this service', code: 'service_not_assigned' });
    }
    const refusal = reportNoteVisitRefusal(visit);
    if (refusal) {
      return res.status(refusal === 'profile_unavailable' ? 503 : recapStatusForReason(refusal)).json({ error: refusal, code: refusal });
    }
    const { note } = req.body || {};
    // The codes on the customer's file are read for this customer before any model reads the note.
    const { text, source, reason } = await require('../services/service-report/report-own-note-writer').cleanReportNote({
      note: typeof note === 'string' ? note : '',
      serviceType: visit.svc.service_type,
      db,
      customerId: visit.svc.customer_id,
    });
    res.json({
      ok: true, text, source, ...(reason ? { reason } : {}),
    });
  } catch (err) { next(err); }
});

// GATE_FAST_COMPLETE_UNDO_SEND: dark gate ahead of 60s server-held Undo Send routes.
// Off = 404 { enabled: false } with zero DB queries. Uses :stageCompleteServiceId (not :serviceId)
// so router.param('serviceId') never loads visits when gated off.
const fastCompleteUndoSendGate = (_req, res, next) => (
  require('../services/staged-service-completion').isUndoSendGateLive()
    ? next()
    : res.status(404).json({ enabled: false })
);

async function resolveStageCompleteService(req, res) {
  const id = req.params.stageCompleteServiceId;
  if (!require('../services/reservice-office-request').isUuid(id)) {
    res.status(404).json({ error: 'Service not found', code: 'not_found' });
    return null;
  }
  req.params.serviceId = id;
  if (!(await assertRecapOwnership(req, res))) return null;
  return id;
}

async function resolveExistingOrLiveStageService(req, res) {
  const id = req.params.stageCompleteServiceId;
  if (!require('../services/reservice-office-request').isUuid(id)) {
    res.status(404).json({ error: 'Service not found', code: 'not_found' });
    return null;
  }
  req.params.serviceId = id;
  if (!(await assertRecapOwnership(req, res))) return null;
  const stagedSvc = require('../services/staged-service-completion');
  const gateLive = stagedSvc.isUndoSendGateLive();
  if (!gateLive && !(await stagedSvc.hasAnyStagedRow({ scheduledServiceId: id }))) {
    res.status(404).json({ enabled: false });
    return null;
  }
  return id;
}

router.post('/:stageCompleteServiceId/stage-complete', fastCompleteUndoSendGate, async (req, res, next) => {
  try {
    const id = await resolveStageCompleteService(req, res);
    if (!id) return;
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const { serviceLine = null, ...completionBody } = body;
    const result = await require('../services/staged-service-completion').stageServiceCompletion({
      scheduledServiceId: id,
      actor: { techRole: req.techRole, technicianId: req.technicianId, technician: req.technician },
      serviceLine: typeof serviceLine === 'string' && serviceLine.trim() ? serviceLine.trim() : null,
      body: completionBody,
      idempotencyKey: completionBody.idempotencyKey || req.get('Idempotency-Key') || null,
    });
    res.status(result.status).json(sanitizeTechCompletionPayload(req, result.body));
  } catch (err) { next(err); }
});

router.post('/:stageCompleteServiceId/stage-complete/cancel', async (req, res, next) => {
  try {
    const id = await resolveExistingOrLiveStageService(req, res);
    if (!id) return;
    const rawStageId = typeof req.body?.stageId === 'string' ? req.body.stageId.trim() : '';
    if (!rawStageId || !require('../services/reservice-office-request').isUuid(rawStageId)) {
      res.status(400).json({
        ok: false,
        cancelled: false,
        code: rawStageId ? 'invalid_stage_id' : 'stage_id_required',
        error: 'Reload the job before undoing.',
      });
      return;
    }
    const result = await require('../services/staged-service-completion').cancelStagedCompletion({
      scheduledServiceId: id,
      stageId: rawStageId,
    });
    res.status(result.status).json(sanitizeTechCompletionPayload(req, result.body));
  } catch (err) { next(err); }
});

router.post('/:stageCompleteServiceId/stage-complete/flush', async (req, res, next) => {
  try {
    const id = await resolveExistingOrLiveStageService(req, res);
    if (!id) return;
    const rawStageId = typeof req.body?.stageId === 'string' ? req.body.stageId.trim() : '';
    if (!rawStageId || !require('../services/reservice-office-request').isUuid(rawStageId)) {
      res.status(400).json({
        error: 'Reload the job before sending.',
        code: rawStageId ? 'invalid_stage_id' : 'stage_id_required',
      });
      return;
    }
    const result = await require('../services/staged-service-completion').flushStagedCompletion({
      scheduledServiceId: id,
      stageId: rawStageId,
    });
    res.status(result.status).json(sanitizeTechCompletionPayload(req, result.body));
  } catch (err) { next(err); }
});

router.get('/:stageCompleteServiceId/stage-complete/status', async (req, res, next) => {
  try {
    const id = await resolveExistingOrLiveStageService(req, res);
    if (!id) return;
    const rawStageId = typeof req.query?.stageId === 'string' ? req.query.stageId.trim() : '';
    if (rawStageId && !require('../services/reservice-office-request').isUuid(rawStageId)) {
      res.json({ ok: true, staged: null });
      return;
    }
    const staged = await require('../services/staged-service-completion').getStagedCompletionStatus({
      scheduledServiceId: id,
      stageId: rawStageId || null,
    });
    res.json(sanitizeTechCompletionPayload(req, { ok: true, staged }));
  } catch (err) { next(err); }
});

// POST /:serviceId/pest-recap — commit the recap (complete, no bill).
// Whether this recap must consume the kit: a first completion always; a
// priorCompleted recap only when it is the RETRY of the completing recap —
// the durable completion_supplies_owed marker the transition wrote is still
// set (submitRecap commits the status before the consumption call, so a
// process death in between must not lose the kit). Never record age.
async function recapSuppliesOwed(result) {
  if (result.priorCompleted !== true) return true;
  if (!result.recordId) return false;
  try {
    const { completionSuppliesOwed } = require('../services/supplies-consumption');
    return completionSuppliesOwed(await db('service_records').where({ id: result.recordId }).first('field_flags'));
  } catch (err) {
    // A failed read establishes nothing: consuming anyway would deduct
    // today's kit for a HISTORICAL completion edited now — one completed
    // before consumption existed has no movement, so the at-most-once index
    // cannot stop it (hook r27 P1). Fail CLOSED: the durable marker (if
    // set) stays for the next recap of this record; the miss is error-level
    // so it is never silent.
    logger.error(`[dispatch] recap supplies-owed read failed for record ${result.recordId} — settlement deferred, marker kept: ${err.message}`);
    return false;
  }
}

// Recap consumable settlement: consume when owed (same hook as
// /:serviceId/complete, same at-most-once index), clear the owed marker per
// the shared lifecycle in supplies-consumption.js (kept only when the
// hand-off bell was lost), then the job-cost recalc a kit movement's
// cost_used warrants (idempotent UPSERT, fire-and-forget — GH codex r4 P2).
// Never throws: the recap response never waits on a supplies write.
async function settleRecapSupplies(serviceId, result) {
  if (!(await recapSuppliesOwed(result))) return;
  try {
    const { settleOwedCompletionSupplies } = require('../services/supplies-consumption');
    const svcRow = await db('scheduled_services').where({ id: serviceId }).first('customer_id', 'technician_id', 'service_type');
    const consumption = await settleOwedCompletionSupplies(db, {
      scheduledServiceId: serviceId,
      serviceRecordId: result.recordId || null,
      customerId: svcRow?.customer_id || null,
      technicianId: svcRow?.technician_id || null,
      isIncompleteVisit: false,
      visitPerformed: result.priorNonPerformed !== true,
      serviceLine: detectServiceLine(svcRow?.service_type || 'Pest Control'),
      serviceType: svcRow?.service_type || null,
    });
    if (consumption?.consumed?.length) {
      const JobCosting = require('../services/job-costing');
      void JobCosting.calculateJobCost(serviceId).catch((jcErr) => logger.warn(`[dispatch] recap job costing after supplies consumption failed: ${jcErr.message}`));
    }
  } catch (err) { logger.error(`[dispatch] recap supplies consumption failed: ${err.message}`); }
}

// The feet around the home a technician tapped, kept for that home's next visits.
router.post('/:serviceId/home-feet', async (req, res, next) => {
  try {
    if (!(await assertRecapOwnership(req, res))) return;
    const { ok, status, ...body } = await require('../services/pest-home-feet').saveHomeFeet(req.params.serviceId, req.body?.feet, { actorId: req.technicianId || null });
    res.status(ok ? 200 : status).json(body);
  } catch (err) { next(err); }
});

router.post('/:serviceId/pest-recap', async (req, res, next) => {
  try {
    if (!(await assertRecapOwnership(req, res))) return;
    // Visit-group guard (codex #3590 r4; AFTER ownership per r10 P2 so an
    // unowned tech never learns visit ids): a grouped row completes
    // per-row only when its visit is dissolvable — same contract as
    // /:serviceId/complete. An open packet-less visit is dissolved INSIDE
    // submitRecap's transaction (codex r13: the recap has no durable
    // attempt whose replay could retry a post-commit cleanup); packet or
    // closing/closed hard-blocks; not_found falls through to the 404.
    {
      const gate = await require('../services/visit-groups').ensureLegacyCompletable(req.params.serviceId);
      if (!gate.ok && gate.reason !== 'not_found') {
        return res.status(409).json({
          error: 'This service is part of a grouped visit — complete it from the visit sheet, or use "Separate these services" first.',
          code: 'visit_grouped',
          visitId: gate.visitId || null,
        });
      }
    }
    const { actorType, actorId } = recapActor(req);
    const {
      technicianNotes, products, productsConfirmed, productsPreserve, customerRecap, sendSms, clientPestRating, expectedVisit,
    } = req.body || {};
    const result = await PestRecap.submitRecap({
      serviceId: req.params.serviceId,
      actorType,
      actorId,
      technicianNotes,
      products,
      productsConfirmed: productsConfirmed === true,
      productsPreserve: Array.isArray(productsPreserve) ? productsPreserve : [],
      customerRecap,
      sendSms: !!sendSms,
      clientPestRating: clientPestRating == null ? null : clientPestRating,
      expectedVisit: expectedVisit && typeof expectedVisit === 'object' && !Array.isArray(expectedVisit) ? expectedVisit : null,
    });
    if (!result.ok) return res.status(recapStatusForReason(result.reason)).json(result.reason === VISIT_NO_CUSTOMER_CODE
      ? { error: VISIT_NO_CUSTOMER_MESSAGE, code: VISIT_NO_CUSTOMER_CODE }
      : { error: result.reason });
    await settleRecapSupplies(req.params.serviceId, result);
    res.json(result);
  } catch (err) { next(err); }
});

// =========================================================================
// TYPED FINDINGS — AI RECOMMENDATIONS DRAFT
// =========================================================================
// The recommendations-only findings-recap draft route and its prompt
// builder were retired 2026-08-15 (owner): typed completions use the single
// full Generate AI report action (/admin/schedule/generate-report), whose
// payload carries the structured findings. These requires stay for the
// photo-analysis draft route below.
const MODELS = require('../config/models');
const { dispatchWithFallback } = require('../services/llm/call');

// POST /:serviceId/schedule-followup — book the suggested follow-up visit
// for a typed specialty completion as a PENDING appointment. The gates,
// idempotency and write live in services/completion-followup-booking.js
// (shared with the Intelligence Bar closeout repair); this route owns the
// technician-ownership check and relays the service's answer verbatim.
router.post('/:serviceId/schedule-followup', async (req, res, next) => {
  try {
    if (!(await assertRecapOwnership(req, res))) return;
    const { date, windowStart = null, windowEnd = null, technicianId = null } = req.body || {};
    const { status, body } = await bookCompletionFollowup({
      serviceId: req.params.serviceId,
      date,
      windowStart,
      windowEnd,
      technicianId,
      isAdmin: req.techRole === 'admin',
      actorId: req.technicianId || null,
    });
    res.status(status).json(body);
  } catch (err) { next(err); }
});

// GET /:serviceId/followup-visit-line?visitId= — the Waves-written line a Wrap-up follow-up text adds for a booked
// visit of this customer ("Add the visit to this text"). Admin only, as the composer is; the completion re-derives it.
router.get('/:serviceId/followup-visit-line', requireAdmin, async (req, res, next) => {
  try {
    const { isUuid } = require('../services/reservice-office-request');
    const { serviceId } = req.params;
    const visitId = String(req.query.visitId || '');
    if (!require('../config/feature-gates').visitFollowupComposerLive()) return res.status(403).json({ error: 'Not available' });
    if (!isUuid(serviceId) || !isUuid(visitId)) return res.status(400).json({ error: 'serviceId and visitId are required' });
    const svc = await db('scheduled_services').where({ id: serviceId }).first('customer_id');
    const visit = svc?.customer_id
      ? await require('../services/post-visit-followup').attachedVisitLine(db, { visitId, customerId: svc.customer_id })
      : null;
    if (!visit) return res.status(404).json({ error: 'That visit is not on this customer\'s schedule.' });
    res.json({ visitId: visit.visitId, line: visit.line, date: visit.date, noun: visit.noun });
  } catch (err) { next(err); }
});

// POST /:serviceId/photo-analysis/draft — AI-describe the attached
// completion photos for the customer report (owner spec 2026-06-12;
// standardized on the Lawn Gemini 4 Neon -> 3.8 Flash -> GPT-6.2 Sol chain
// and raised to 10 photos on 2026-12-16).
// Photos arrive as data-URLs straight from the panel (they only reach S3
// at submit), so the analysis needs no storage round-trip. Trust shape:
// assigned tech only, typed profile authoritative, output banned-copy
// validated with one retry, never in the critical path — a 502 just means
// the tech writes (or skips) the photo copy manually.
router.post('/:serviceId/photo-analysis/draft', async (req, res) => {
  try {
    if (!(await assertRecapOwnership(req, res))) return;
    const PhotoAnalysis = require('../services/service-report/photo-analysis');
    const { fastFlashRetryOptions } = require('../services/lawn-visit-assessment');
    const { photos, photoIds, structuredFindings, context } = req.body || {};
    const earlyCheck = PhotoAnalysis.validatePhotoAnalysisRequest({
      photos, photoIds,
      findingsType: null, photoProfile: null, context: null,
      isTypedFindingsType: ActivityIndicators.isTypedFindingsType,
      findingsSchemaForType: ActivityIndicators.findingsSchemaForType,
    });
    if (earlyCheck.error) {
      return res.status(earlyCheck.status).json({ error: earlyCheck.error, code: earlyCheck.code });
    }
    const svc = await db('scheduled_services')
      .where({ id: req.params.serviceId })
      .first('id', 'customer_id', 'service_type', 'service_id');
    if (!svc) return res.status(404).json({ error: 'Service not found' });
    const photoProfile = await resolveCompletionProfileForScheduledService(svc).catch(() => null);
    const resolved = PhotoAnalysis.validatePhotoAnalysisRequest({
      photos, photoIds,
      findingsType: structuredFindings?.type,
      photoProfile,
      context,
      isTypedFindingsType: ActivityIndicators.isTypedFindingsType,
      findingsSchemaForType: ActivityIndicators.findingsSchemaForType,
      accessCodeRe: COMPLETION_ACCESS_CODE_RE,
    });
    if (resolved.error) {
      return res.status(resolved.status).json({ error: resolved.error, ...(resolved.code ? { code: resolved.code } : {}) });
    }
    // Decode with the same size cap the completion upload enforces — a
    // photo too big to persist is too big to analyze (the helper default
    // is the looser 15MB buffer cap, not the 2MB completion data-URL cap).
    const { decodeDataUrlPhoto, MAX_COMPLETION_PHOTO_DATA_URL_BYTES } = require('../services/service-photos');
    const PhotoService = require('../services/photos');
    const imgResult = await PhotoAnalysis.resolvePhotoAnalysisImages({
      photos, photoIds, scheduledServiceId: req.params.serviceId,
      db, PhotoService, decodeDataUrlPhoto, maxBytes: MAX_COMPLETION_PHOTO_DATA_URL_BYTES,
    });
    if (imgResult.error) {
      return res.status(imgResult.status).json({ error: imgResult.error, code: imgResult.code });
    }
    const basePrompt = PhotoAnalysis.buildPhotoAnalysisPrompt({
      schema: resolved.schema,
      values: structuredFindings?.values || {},
      photoCount: resolved.photoCount,
      serviceType: svc.service_type,
      contextLines: resolved.contextLines,
    });
    const policy = MODELS.TEXT_POLICIES.photoCaptions;
    const generated = await dispatchWithFallback(
      policy,
      { laneId: 'photo_scoring', text: basePrompt, images: imgResult.images, jsonMode: false, maxTokens: 4096, temperature: 0.2, timeoutMs: 75000 },
      {
        validate: (candidate) => {
          const parsed = PhotoAnalysis.parsePhotoAnalysisResponse(candidate.text, { photoCount: resolved.photoCount });
          return parsed.ok ? null : (parsed.error || 'invalid_photo_analysis');
        },
        reserveFallbackBudget: true,
        ...fastFlashRetryOptions(policy),
      },
    );
    const result = generated.ok
      ? PhotoAnalysis.parsePhotoAnalysisResponse(generated.text, { photoCount: resolved.photoCount })
      : { ok: false };
    if (!result.ok) {
      const viol = result.violations?.length ? ` (${result.violations.join(', ')})` : '';
      logger.warn(`[dispatch] photo analysis failed for ${req.params.serviceId}: ${result.error}${viol}`);
      return res.status(502).json({ error: 'Photo analysis failed the customer-copy quality check — caption the photos manually or skip.' });
    }
    res.json({ photoSummary: result.photoSummary, captions: result.captions, ...imgResult.responseMeta });
  } catch (err) {
    logger.warn(`[dispatch] photo analysis failed for ${req.params.serviceId}: ${err.message}`);
    res.status(502).json({ error: 'Photo analysis failed' });
  }
});

// =========================================================================
// RESCHEDULE ENDPOINTS
// =========================================================================
const SmartRebooker = require('../services/rebooker');
const { collectiveMoveGateOn } = require('../services/rebooker');
const { assertAdminAppointmentWindow } = require('../services/scheduling/window-rules');
const ForecastAnalyzer = require('../services/forecast-analyzer');

function parseRescheduleWindow(w) {
  if (!w) return { start: null, end: null };
  if (typeof w === 'object') return { start: w.start || null, end: w.end || null };
  const m = String(w).match(/^(\d{1,2}:\d{2})-(\d{1,2}:\d{2})$/);
  if (!m) return { start: null, end: null };
  return { start: m[1], end: m[2] };
}

function normalizeHHMM(value) {
  // Accept HH:MM:SS too (series-move incident 2026-08-29/30, twice): the
  // rebooker returns SIBLING occurrence windowStart as the raw pg time
  // ('13:00:00'); rejecting it made rescheduleReminderTime fall back to
  // 08:00 and every collective move re-armed sibling reminders five hours
  // early.
  const m = String(value || '').match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (!m) return null;
  return `${String(parseInt(m[1], 10)).padStart(2, '0')}:${m[2]}`;
}

function invalidRescheduleWindow(message) {
  const err = new Error(message);
  err.status = 422;
  err.statusCode = 422;
  err.isOperational = true;
  err.code = 'INVALID_APPOINTMENT_WINDOW';
  return err;
}

// The duration the rebooker persists for this row (window span, else
// estimated_duration_minutes); null when neither exists.
function visitDurationMinutes(row) {
  if (row?.window_start && row?.window_end) {
    const [h1, m1] = String(row.window_start).split(':').map(Number);
    const [h2, m2] = String(row.window_end).split(':').map(Number);
    const span = (h2 * 60 + (m2 || 0)) - (h1 * 60 + (m1 || 0));
    if (span > 0) return span;
  }
  const d = parseInt(row?.estimated_duration_minutes, 10);
  return Number.isInteger(d) && d > 0 ? d : null;
}

// Resolve + validate the window a dispatch reschedule will persist, against
// the visit's CURRENT row (shared rules: scheduling/window-rules.js):
//   - absent window (date-only move): the stored window rides onto the new
//     date, so it must satisfy the rules (a legacy 07:00 row is refused);
//     a windowless row (both null) still moves;
//   - { start } without an end: the rebooker persists `win.end ||
//     service.window_end`, so the end is DERIVED from the row's own
//     duration here and submitted explicitly (19:00 on a 2-hour visit is
//     19:00-21:00 — refused — never 19:00-11:00); no derivable duration →
//     an explicit end is required (422). Covers the RescheduleModal's
//     deriveWindowFromCurrentVisit opt-in too;
//   - full window: validated as given. Any supplied value with no start is
//     malformed (422), never a silent date-only move.
// The scheduling fields resolveRescheduleWindow's derivation/validation READ,
// in the shape the rebooker's EXISTING options.expect predicate takes (knex
// object form renders null as IS NULL). This read happens outside the
// rebooker's transaction, and the rebooker's own CAS pins status + tracker
// state (plus the duration only for its own null-end derivation) — not the
// date/window/duration THIS resolution derived from. So a concurrent resize
// between the two could make a start-only move persist an end built on the
// stale duration, and a concurrent edit to an invalid stored window could
// slip past a date-only move's validation. Feeding those fields into
// options.expect ANDs them into the rebooker's own UPDATE, so a mismatch is
// the existing changed-concurrently 409 — no second mechanism.
function rescheduleExpectPredicate(observed) {
  if (!observed || !observed.read) return null;
  const date = observed.scheduled_date instanceof Date
    ? observed.scheduled_date.toISOString().slice(0, 10)
    : (observed.scheduled_date ? String(observed.scheduled_date).split('T')[0] : null);
  return {
    ...(date ? { scheduled_date: date } : {}),
    window_start: observed.window_start ?? null,
    window_end: observed.window_end ?? null,
    estimated_duration_minutes: observed.estimated_duration_minutes ?? null,
  };
}

// `observed`, when passed, is filled with the row this resolution actually
// read (see rescheduleExpectPredicate) — a full explicit window reads nothing
// and leaves it untouched; callers that need a pin regardless call
// ensureObservedAnchor afterwards.
// A full explicit window derives nothing, so resolveRescheduleWindow reads
// nothing — but the move still needs the anchor it OBSERVED (date, window,
// duration) as its pin: the series path tells a legitimate round trip
// (A→B, B→A, A→B) from a stale retry by the observed date, and fences the
// delta basis on it (codex r18 P2). Reads the row only when the resolution
// did not.
async function ensureObservedAnchor(serviceId, observed) {
  if (!observed || observed.read) return observed;
  const row = await db('scheduled_services').where({ id: serviceId })
    .first('scheduled_date', 'window_start', 'window_end', 'estimated_duration_minutes', 'is_recurring', 'visit_id');
  if (row) Object.assign(observed, row, { read: true });
  return observed;
}

async function resolveRescheduleWindow(serviceId, window, observed = null) {
  const record = (row) => {
    if (observed && row) Object.assign(observed, row, { read: true });
    return row;
  };
  if (window == null || window === '') {
    const row = record(await db('scheduled_services').where({ id: serviceId })
      .first('scheduled_date', 'window_start', 'window_end', 'estimated_duration_minutes'));
    // pg TIME values carry seconds — the validator's parser accepts them.
    // An end-less row is judged on the duration the rebooker persists
    // (visitDurationMinutes: span → estimated_duration_minutes), so 19:00 +
    // 120 min is 19:00-21:00 and refused, not a 60-min block.
    if (row && (row.window_start || row.window_end)) {
      assertAdminAppointmentWindow({
        windowStart: row.window_start,
        windowEnd: row.window_end,
        durationMinutes: visitDurationMinutes(row) || undefined,
      });
    }
    return window;
  }
  const win = parseRescheduleWindow(window);
  if (!win.start) {
    throw invalidRescheduleWindow(`Reschedule window must be "HH:MM-HH:MM" or { start, end } — got ${JSON.stringify(window)}`);
  }
  let effective = window;
  if (!win.end) {
    const row = record(await db('scheduled_services')
      .where({ id: serviceId })
      .first('scheduled_date', 'window_start', 'window_end', 'estimated_duration_minutes'));
    const dur = visitDurationMinutes(row);
    if (!dur) {
      throw invalidRescheduleWindow('This visit has no stored duration — supply an explicit end time (HH:MM) with the new start');
    }
    const [sh, sm] = String(win.start).split(':').map(Number);
    const endTotal = sh * 60 + (sm || 0) + dur;
    if (endTotal > 23 * 60 + 59) {
      throw Object.assign(new Error("That start time would run past midnight for this visit's duration — pick an earlier hour"), {
        statusCode: 409, isOperational: true, code: 'WINDOW_CROSSES_MIDNIGHT',
      });
    }
    win.end = `${String(Math.floor(endTotal / 60)).padStart(2, '0')}:${String(endTotal % 60).padStart(2, '0')}`;
    effective = { ...(typeof window === 'object' ? window : {}), start: win.start, end: win.end };
  }
  assertAdminAppointmentWindow({ windowStart: win.start, windowEnd: win.end });
  return effective;
}

function rescheduleReminderTime(date, window) {
  const win = parseRescheduleWindow(window);
  return `${String(date).split('T')[0]}T${normalizeHHMM(win.start) || '08:00'}`;
}

// Returns true when the reminder row was synced, 'stale' when the caller's
// expectSchedule pin no longer matched (the visit was rescheduled AGAIN
// since — that newer move owns the reminder; nothing of this move's is
// left to sync, close or re-arm on it), false when the sync failed or
// handleReschedule reported no row (it resolves null on its failure
// paths) — callers that record completion (applySeriesMoveEffects) stamp
// only on true/'stale'; single-visit callers keep their fire-and-forget
// contract.
async function syncRescheduleReminder(serviceId, date, window, { willNotify = false, expectSchedule = null, preserveMoveHold = false } = {}) {
  try {
    const AppointmentReminders = require('../services/appointment-reminders');
    const synced = await AppointmentReminders.handleReschedule(
      serviceId,
      rescheduleReminderTime(date, window),
      // This route sends its own reschedule SMS (below) rather than letting
      // handleReschedule send one, so always sendNotification:false. When we
      // ARE about to notify, coverDueWindows keeps the day-before flag covered
      // until our SMS settles + markRescheduleNoticeSent runs, so the 15-min
      // cron can't fire a duplicate reminder in the gap. A non-notifying move
      // leaves the 24h reminder pending so the cron still reminds the customer.
      { sendNotification: false,
      // A partial/unverifiable unit move deliberately retains the cohort
      // hold — this unconditional post-move sync must not release it
      // (codex #3609 r37).
      ...(preserveMoveHold ? { preserveMoveHold: true } : {}), coverDueWindows: willNotify,
      // willNotify=false means this move sends no replacement notice of its
      // own (Day-grid resize/bulk move always set notifyCustomer:false; a
      // rain-out whose moved-SMS didn't send lands here too) — a still-
      // pending creation confirmation must stay pending so the deferred
      // sendConfirmation / stranded sweep still delivers it with the new
      // time, exactly like the sibling re-arms in admin-schedule.js's bulk
      // reschedule and auto-dispatch/apply.js (ADMIN-BUG-R24).
      ...(willNotify ? {} : { keepPendingConfirmation: true }),
      ...(expectSchedule ? { expectSchedule } : {}) },
    );
    if (synced && synced.skippedStale === true) return 'stale';
    if (synced !== null) return true;
    // handleReschedule resolves null both for a failure and for a visit that
    // simply has no appointment_reminders row (legacy visits predate the
    // table). A confirmed missing row is a completed no-op — nothing to
    // sync — not a reason to keep the operation retryable forever.
    const reminderRow = await db('appointment_reminders').where({ scheduled_service_id: serviceId }).first('id');
    if (!reminderRow) {
      logger.info(`[dispatch] no appointment_reminders row for ${serviceId} — reminder sync is a no-op`);
      return true;
    }
    return false;
  } catch (err) {
    logger.warn(`[dispatch] Reschedule committed for ${serviceId}, but reminder sync failed: ${err.message}`);
    return false;
  }
}

// Returns true when the close ran (markRescheduleNoticeSent swallows its
// own errors and resolves null — that is a failed close, reported false);
// single-visit callers ignore it, the series effects retry on it.
async function markRescheduleReminderNotified(serviceIds, options = {}) {
  try {
    const AppointmentReminders = require('../services/appointment-reminders');
    const outcome = await AppointmentReminders.markRescheduleNoticeSent(serviceIds, options);
    return outcome !== null && outcome !== undefined;
  } catch (err) {
    const count = Array.isArray(serviceIds) ? serviceIds.length : 1;
    logger.warn(`[dispatch] Reschedule SMS sent for ${count} appointment(s), but reminder notice sync failed: ${err.message}`);
    return false;
  }
}

// Snapshot the reminder rows THIS request just synced (appointment_time +
// updated_at), captured right after syncRescheduleReminder and BEFORE the SMS
// attempt — so the values reflect this invocation's own write, not a newer
// reschedule that may land during the (slow) send. rearmRescheduleReminderWindows
// guards its write on these so it never stomps a row that moved on underneath.
//
// Best-effort, with a DISTINCT failure result: [] means the read succeeded and
// found no reminder rows (genuinely nothing to re-arm), while a failed read
// returns { failed: true, guards: [] }. The snapshot only GUARDS the re-arm,
// so the read failing must never abort the reschedule/SMS itself — but it also
// must not masquerade as "no rows": syncRescheduleReminder already covered the
// due windows in anticipation of this route's SMS, so a blocked send that then
// silently skipped the re-arm would leave BOTH reminders suppressed and the
// customer hearing nothing. rearmRescheduleReminderWindows sees the marker and
// degrades to its unguarded fallback (same failure shape as reschedule-sms.js's
// reminderGuardReadFailed path).
async function captureReminderGuards(serviceIds) {
  const ids = (Array.isArray(serviceIds) ? serviceIds : [serviceIds]).filter(Boolean);
  if (!ids.length) return [];
  try {
    const rows = await db('appointment_reminders')
      .whereIn('scheduled_service_id', ids)
      .select('scheduled_service_id', 'appointment_time', 'updated_at');
    return rows.map((r) => ({
      scheduledServiceId: r.scheduled_service_id,
      appointmentTime: r.appointment_time,
      updatedAt: r.updated_at,
    }));
  } catch (err) {
    logger.error(`[dispatch] reminder guard snapshot failed (${ids.join(', ')}): ${err.message} — a blocked/failed send will re-arm unguarded`);
    return { failed: true, guards: [] };
  }
}

// No-send compensation (mirrors reschedule-public.js): syncRescheduleReminder
// with willNotify:true covers any due 24h/72h window in anticipation of THIS
// route's own SMS. When that SMS never actually goes out (no phone / blocked /
// send threw), the covered flags would suppress every reminder of the new
// time — re-arm so the 15-min cron still reminds the customer. A possible
// duplicate was the risk covering guards against; silence is worse.
//
// Each window only re-arms while the cron can still deliver it (shared
// AppointmentReminders boundary predicates): the 72h window needs the
// appointment more than 24.25h out (reminder72hStillReachable — the cron's
// 72h branch never fires once the appointment is within 24.25h, so clearing
// the flag for a same/next-day appointment leaves a dead armed window the
// scan re-selects every 15 minutes forever, and the covered flag the sync
// stamped was already the correct terminal state; the re-armed 24h window
// carries the fallback notice for those); the 24h window needs the START
// still in the future (reminder24hStillReachable — a same-day move can be
// valid because its window END hasn't elapsed while the start already
// passed, and the cron's 24h branch requires hoursUntil > 0, so a cleared
// flag there can never send either — the row would just rescan forever).
// A guard with neither window deliverable skips its write entirely.
//
// Guarded per-row on the appointment_time + updated_at captured at read time
// (captureReminderGuards, before the SMS): the re-arm is scoped by service id
// alone would clobber a NEWER reschedule that committed while this request's
// send was in flight — that newer move re-stamped appointment_time (or bumped
// updated_at via its own markRescheduleNoticeSent), so clearing the flags here
// would undo its covered/sent state and double-text the customer. Zero rows
// matched = the row moved on underneath; skip it, the newer reschedule owns it.
// Mirrors handleReschedule's own re-arm guard shape (id + appointment_time +
// updated_at + suppressed_by_sibling).
//
// When the pre-send snapshot READ failed (guards is captureReminderGuards'
// { failed: true } marker — NOT the genuine-empty [], which stays a no-op),
// the re-arm can't be scoped by pre-send row state. Fall back to the re-arm
// scoped as tightly as the static predicates allow: the caller-supplied
// service ids (unguardedFallback) plus the sibling-suppressed/cancelled
// carve-outs, which don't depend on the snapshot; the 72h band is judged from
// each entry's caller-known NEW appointment time — the same date+window the
// caller's own syncRescheduleReminder stamped onto the row, i.e. what the
// cleared flag would fire for. Trade-off, decided per the same precedent as
// reschedule-sms.js's reminderGuardReadFailed path ("silence is worse"): the
// snapshot guard only prevents a POSSIBLE duplicate text when a newer
// reschedule re-stamped the row mid-send; skipping the re-arm instead risks
// the customer never hearing about the new time at all. Prefer the re-arm,
// accept the narrow double-text window, and log loudly.
// Returns { ok } — false when any applicable re-arm write failed (or a
// failed snapshot had no fallback scope), so a durable caller can keep its
// operation retryable instead of concluding over covered windows (codex
// r14 P1). Single-visit callers ignore it.
async function rearmRescheduleReminderWindows(guards, unguardedFallback) {
  const snapshotFailed = Boolean(guards) && !Array.isArray(guards) && guards.failed === true;
  const list = (snapshotFailed
    ? (Array.isArray(unguardedFallback) ? unguardedFallback : [unguardedFallback])
    : (Array.isArray(guards) ? guards : [guards])
  ).filter((g) => g && g.scheduledServiceId);
  if (!list.length) {
    // Failure marker but no caller-supplied scope: never fall back to an
    // unscoped update — surface the stuck-suppressed risk instead.
    if (snapshotFailed) {
      logger.error('[dispatch] reminder re-arm skipped after snapshot-read failure: no fallback scope supplied');
      return { ok: false };
    }
    return { ok: true };
  }
  let failed = 0;
  // Shared boundary predicates — never a local copy of the cron's cutoffs.
  const { reminder72hStillReachable, reminder24hStillReachable } = require('../services/appointment-reminders');
  // Same update-builder shape as reschedule-sms.js's rearmUpdateFor: each
  // window re-arms only while the cron can still deliver it; null when
  // neither can (skip the write — don't bump updated_at on a row whose
  // flags aren't changing).
  const rearmUpdateFor = (apptTime) => {
    const windows = {
      ...(reminder72hStillReachable(apptTime) ? {
        reminder_72h_sent: false,
        reminder_72h_sent_at: null,
      } : {}),
      ...(reminder24hStillReachable(apptTime) ? {
        reminder_24h_sent: false,
        reminder_24h_sent_at: null,
      } : {}),
    };
    if (Object.keys(windows).length === 0) return null;
    return { ...windows, updated_at: db.fn.now() };
  };
  if (snapshotFailed) {
    logger.warn(`[dispatch] re-arming reminders for ${list.map((g) => g.scheduledServiceId).join(', ')} WITHOUT the pre-send snapshot guard (snapshot read had failed) — a concurrent newer reschedule may get a duplicate reminder`);
  }
  for (const g of list) {
    try {
      // g.appointmentTime is the row's just-synced NEW time (captured by
      // captureReminderGuards after syncRescheduleReminder; on the fallback
      // path, recomputed by the caller from the same date+window it synced),
      // and on the guarded path the appointment_time predicate below means
      // the update only lands on a row still at that time — so the band
      // decision is judged against exactly the appointment the cleared flag
      // would fire for.
      const rearmUpdate = rearmUpdateFor(g.appointmentTime);
      if (!rearmUpdate) {
        logger.info(`[dispatch] no reminder window re-armed for ${g.scheduledServiceId} — the appointment start has already passed, so the cron could never deliver a cleared flag`);
        continue;
      }
      let query = db('appointment_reminders')
        .where({ scheduled_service_id: g.scheduledServiceId })
        // A sibling-suppressed row is suppressed BY SETTING both sent flags —
        // clearing them here would put it back in the cron's send set alongside
        // the slot's owner (two texts per window for one slot). Same carve-out
        // the success path takes in markRescheduleNoticeSent. A cancelled row
        // must stay silent for the same reason. Both survive the lost snapshot.
        .where('suppressed_by_sibling', false)
        .where('cancelled', false);
      if (!snapshotFailed) {
        // The move-on-underneath guard: only re-arm the exact row state this
        // invocation synced. A newer reschedule changes at least one of these.
        query = query
          .where('appointment_time', g.appointmentTime)
          .where('updated_at', g.updatedAt);
      }
      await query.update(rearmUpdate);
    } catch (err) {
      failed += 1;
      logger.error(`[dispatch] reminder re-arm after failed notice failed (${g.scheduledServiceId}): ${err.message}`);
    }
  }
  return { ok: failed === 0 };
}

// GET /api/admin/dispatch/:serviceId/reschedule-options
router.get('/:serviceId/reschedule-options', async (req, res, next) => {
  try {
    // A technician whose Team tab switch is off sees why.
    const refusal = await techMoveRefusal(req);
    if (refusal) return res.status(refusal.status).json(refusal.payload);
    // Route-checked day list: only an admin's list may buy Google road
    // times; a technician's stays on the estimate.
    const options = await SmartRebooker.findRescheduleOptions(req.params.serviceId, undefined, {
      caller: { isAdmin: req.techRole === 'admin', technicianId: req.technicianId },
    });
    res.json({ options });
  } catch (err) { next(err); }
});

// GET /api/admin/dispatch/:serviceId/rain-out-options
//
// Dispatch-side weather-reschedule option set — later-today (+2h/+4h)
// windows plus route-scored day options badged with NWS rain chance.
// Mirrors the tech route GET /api/tech/services/:id/rain-out-options
// but WITHOUT the tech-assignment check: any dispatcher may rain-out a
// stop on a tech's behalf. Shared engine: services/rain-out.js.
router.get('/:serviceId/rain-out-options', async (req, res, next) => {
  try {
    const svc = await db('scheduled_services')
      .where({ id: req.params.serviceId })
      .first('id', 'scheduled_date', 'is_recurring');
    if (!svc) return res.status(404).json({ error: 'Service not found' });
    // A technician whose Team tab switch is off sees
    // why, not move choices the commit would refuse (plus the customer-pick
    // offer).
    {
      const refusal = await techMoveRefusal(req);
      if (refusal) return res.status(refusal.status).json(await moveRefusalBody(refusal, req.params.serviceId));
    }

    // Same stale-tap guard as the tech route: the moved-first rain-out
    // is a same-day "weather is hitting the route now" action. A job
    // already pushed to a future date can't be rained out onto today.
    if (trackTransitions.isFutureScheduledDate(svc.scheduled_date)) {
      return res.status(409).json({
        error: "This job is scheduled for a future date — rain-out applies to today's route.",
        code: 'future_scheduled_date',
      });
    }

    const RainOut = require('../services/rain-out');
    // This route has no assignment check by design, so the name policy
    // has to come from the CALLER, not the service's technician_id.
    const options = await RainOut.getOptions(req.params.serviceId, {
      caller: { isAdmin: req.techRole === 'admin', technicianId: req.technicianId },
      reasonCode: typeof req.query.reasonCode === 'string' ? req.query.reasonCode : null,
      // POST /rain-out below commits as the office for every caller of this route, and takes scope 'customer'.
      initiatedBy: 'admin', wholeDay: true,
    });
    if (!options.ok) {
      return res.status(options.reason === 'not_found' ? 404 : 409).json({ error: options.reason });
    }
    // Offer only what POST /rain-out below accepts: under
    // GATE_COLLECTIVE_SERIES_ANCHOR it refuses a non-admin any date change on
    // a recurring visit (the move would shift the whole series), so such a
    // caller gets today's options only, and `sameDayOnly` tells the sheet to
    // keep its custom date on today (GATE_TECH_MOVE_SERIES lifts both). The tech route (/api/tech) is a separate
    // contract this route does not change (its options and commit stay as they
    // were).
    if (!techSeries.mayMoveSeries(req) && process.env.GATE_COLLECTIVE_SERIES_ANCHOR === 'true' && svc.is_recurring) {
      // An overdue visit (dated before today): even a later-today slot is a
      // date change, so POST refuses every option. Say so here instead.
      if (serviceDateOnly(svc.scheduled_date) !== etDateString()) {
        return res.status(403).json({ error: 'Moving this overdue recurring visit would shift its whole series. Ask the office to move it.', code: 'admin_required' });
      }
      return res.json({ ...options, days: [], sameDayOnly: true });
    }
    return res.json(options);
  } catch (err) { next(err); }
});

// POST /api/admin/dispatch/:serviceId/rain-out/sms-preview
// body: { reasonCode, message, target: { date, window } }
//
// Server-side segment counter for the Quick Move sheet's message box:
// renders the body commit() measures (the Custom rung's exact body, or a
// preset reason's v3 notice + appended note — same template row, link
// selection, and renderer normalizations) and returns the 2-segment math —
// the sheet keeps no client-side render mirrors (codex #3363 r9).
// Advisory + read-only: never mints short codes, never moves anything;
// commit() re-renders and enforces.
router.post('/:serviceId/rain-out/sms-preview', async (req, res, next) => {
  try {
    const svc = await db('scheduled_services')
      .where({ id: req.params.serviceId })
      .first('id', 'technician_id');
    if (!svc) return res.status(404).json({ error: 'Service not found' });
    const ownershipError = completionOwnershipError({
      role: req.techRole,
      actorTechnicianId: req.technicianId,
      assignedTechnicianId: svc.technician_id,
    });
    if (ownershipError) return res.status(ownershipError.status).json(ownershipError.payload);
    const refusal = await techMoveRefusal(req);
    if (refusal) return res.status(refusal.status).json(refusal.payload);

    const { reasonCode, message, target, stops } = req.body || {};
    if (target?.date && !/^\d{4}-\d{2}-\d{2}$/.test(String(target.date))) {
      return res.status(400).json({ error: 'target.date must be YYYY-MM-DD' });
    }
    const RainOut = require('../services/rain-out');
    const result = await RainOut.previewMovedSms({
      serviceId: req.params.serviceId,
      reasonCode,
      customMessage: message,
      target, stops,
    });
    if (!result.ok) {
      const code = result.reason === 'not_found' ? 404
        : ['bad_reason', 'bad_target'].includes(result.reason) ? 400 : 409;
      return res.status(code).json({ error: result.reason });
    }
    return res.json(result);
  } catch (err) { next(err); }
});

// POST /api/admin/dispatch/:serviceId/rain-out/target-check
// body: { target: { date, window: { start, end } } }
//
// Advisory overlap probe for the Quick Move sheet: the custom-time picker
// (and any selected preset) re-checks here on every change so the
// dispatcher sees the overlapped stop's customer + window BEFORE tapping
// Move instead of discovering it as commit's SLOT_TAKEN rejection.
// Warn-only + read-only: the sheet never disables Move on this data and
// nothing is locked or reserved — the rebooker's rung-1-locked probe at
// commit stays the enforcer.
// Router-inherited requireTechOrAdmin, NOT requireAdmin: this sheet is the
// canonical Quick Move surface and every neighbouring rain-out endpoint is
// tech-reachable, so admin-gating just this one left tech-role dispatchers
// with a silently-swallowed 403 and no warning at all. The enumeration risk
// codex raised is closed by the payload instead of the door: `caller` drives
// nameScope, so a non-admin gets names only for their OWN assigned stops and
// arbitrary probes come back window-only.
router.post('/:serviceId/rain-out/target-check', async (req, res, next) => {
  try {
    const { target, reasonCode } = req.body || {};
    if (target?.date && !/^\d{4}-\d{2}-\d{2}$/.test(String(target.date))) {
      return res.status(400).json({ error: 'target.date must be YYYY-MM-DD' });
    }
    const RainOut = require('../services/rain-out');
    const result = await RainOut.checkTarget({
      serviceId: req.params.serviceId,
      target,
      reasonCode: typeof reasonCode === 'string' ? reasonCode : null,
      caller: { isAdmin: req.techRole === 'admin', technicianId: req.technicianId },
    });
    if (!result.ok) {
      return res.status(result.reason === 'not_found' ? 404 : 400).json({ error: result.reason });
    }
    return res.json(result);
  } catch (err) { next(err); }
});

// POST /api/admin/dispatch/slot-check
// body: { targets: [{ date, window: { start, end }, excludeServiceIds? }] }
//
// Batch advisory overlap probe for the generic date/time pickers (edit,
// reschedule, create, bulk move) — the picker-agnostic sibling of
// target-check above, same requireTechOrAdmin inheritance and the same
// caller-driven nameScope (admins get names, everyone else window-only).
// Warn-only + read-only: none of these surfaces disable saving on this
// data. Always on — no gate. Validation (cap 25, YYYY-MM-DD dates, HH:MM
// windows) lives in checkSlots; !ok maps to 400 here.
//
// GATE_TECH_LOGIN_PRIVACY on, technician caller: a target's serviceId must be
// the caller's own visit and its technicianId the caller's own id (or absent),
// else the arrival check would describe another route's stops (audit A12).
// Refused like router.param('serviceId'): 404 for a missing visit, 403
// service_not_assigned for one that is not the caller's. Window-only occupancy
// (no ids) stays. Admin callers and the gate off: unchanged.
const CANONICAL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function foreignSlotCheckRefusal(req) {
  if (!isTechnicianRequest(req)) return null;
  const targets = Array.isArray(req.body?.targets) ? req.body.targets : [];
  // Every id present anywhere in the body must be a canonical hyphenated UUID. checkSlots validates with Joi.guid(),
  // which also takes braced and unhyphenated forms (and Postgres reads them), so an id in another form must never
  // slip past the ownership check below: it is refused, not skipped.
  const carriers = [req.body, ...targets];
  const badId = carriers.some((c) => ['serviceId', 'technicianId'].some((key) => (
    c != null && typeof c === 'object' && c[key] != null && !(typeof c[key] === 'string' && CANONICAL_UUID_RE.test(c[key]))
  )));
  if (badId) return { status: 400, body: { error: 'serviceId and technicianId must be plain UUIDs' } };
  const notOwn = { status: 403, body: { error: 'Not assigned to this service', code: 'service_not_assigned' } };
  if (carriers.some((c) => c?.technicianId != null && String(c.technicianId) !== String(req.technicianId))) return notOwn;
  const ids = [...new Set(carriers.map((c) => c?.serviceId).filter((id) => typeof id === 'string'))];
  if (!ids.length) return null;
  const rows = await db('scheduled_services')
    .whereIn('id', ids)
    .select('id', 'technician_id', 'status', 'scheduled_date');
  if (rows.length < ids.length) return { status: 404, body: { error: 'Service not found' } };
  return rows.every((row) => technicianVisitRowInScope(req, row)) ? null : notOwn;
}

router.post('/slot-check', async (req, res, next) => {
  try {
    // checkSlots' own 25-target cap, applied before the ownership scan reads a
    // single id: an oversized array never reaches a query (same 400 as before).
    const RainOut = require('../services/rain-out');
    if (Array.isArray(req.body?.targets) && req.body.targets.length > RainOut.SLOT_CHECK_TARGET_CAP) {
      return res.status(400).json({ error: 'too_many_targets' });
    }
    const refusal = await foreignSlotCheckRefusal(req);
    if (refusal) return res.status(refusal.status).json(refusal.body);
    const result = await RainOut.checkSlots({
      targets: req.body?.targets,
      caller: { isAdmin: req.techRole === 'admin', technicianId: req.technicianId },
    });
    if (!result.ok) return res.status(400).json({ error: result.reason });
    return res.json(result);
  } catch (err) { next(err); }
});

// GET /api/admin/dispatch/:serviceId/tree-shrub/fast-context
// What the Tree & Shrub Fast Complete sheet loads: eligibility, the visit
// identity (echoed back as `expectedVisit` on /complete), the catalog with
// per-product compliance flags, the protocol month's suggested products, the
// last visit's values and the rotation / palm-spacing warnings. Read-only
// (owner 2026-10-01: every tech completes T&S here, no per-tech flag). See
// services/tree-shrub-fast-context.js.
router.get('/:serviceId/tree-shrub/fast-context', async (req, res, next) => {
  try {
    if (!(await assertRecapOwnership(req, res))) return;
    const ctx = await closeoutStock(req, await require('../services/tree-shrub-fast-context').buildTreeShrubFastContext(req.params.serviceId));
    if (!ctx.ok) return res.status(recapStatusForReason(ctx.reason)).json({ error: ctx.reason });
    const { ok, ...body } = ctx;
    // /complete takes a tree & shrub visit's stock below zero instead of refusing (the same rule), so the sheet lets a
    // 0-in-stock product through. The key exists only on a lawn or tree & shrub visit.
    res.json({
      enabled: true,
      ...body,
      ...require('../services/closeout-handoff').phase1ContextField(),
      ...await stripRecentCommsIfReassigned(req, body, await require('../services/closeout-handoff')
        .handoffContextField(db, body, 'tree_shrub', { includeRecentComms: true, techRole: req.techRole })),
      ...await require('../services/closeout-handoff').treatmentAddonsContextField(db, req.params.serviceId),
      ...await require('../services/staged-service-completion').undoSendContextField(db, body, req, 'tree_shrub'),
      ...(isLawnTsStockAdvisoryCompletion({ service_type: body.service?.serviceType }) ? { stockAdvisory: true } : {}),
    });
  } catch (err) { next(err); }
});

// GET /api/admin/dispatch/:serviceId/lawn-reservice/fast-context
// What the lawn re-service Fast Complete sheet loads: the visit identity
// (echoed back as `expectedVisit` on /complete), the customer's booking words,
// the active catalog the picker searches, and the property's last completed
// lawn visit with its products (suggestion tiles, amounts only from what that
// visit recorded). Read-only (no per-tech flag). A visit whose live completion
// profile is not lawn_re_service is refused (409 not_lawn_re_service); any
// other ineligibility answers 200 `eligible: false` with a reason, like the
// tree-shrub context. See services/lawn-reservice-fast-context.js.
router.get('/:serviceId/lawn-reservice/fast-context', async (req, res, next) => {
  try {
    if (!(await assertRecapOwnership(req, res))) return;
    const ctx = await closeoutStock(req, await require('../services/lawn-reservice-fast-context').buildLawnReserviceFastContext(req.params.serviceId));
    if (!ctx.ok) {
      const status = ctx.reason === 'not_lawn_re_service' ? 409 : recapStatusForReason(ctx.reason);
      return res.status(status).json({ error: ctx.reason, code: ctx.reason });
    }
    const { ok, ...body } = ctx;
    const handoff = await stripRecentCommsIfReassigned(req, body, await require('../services/closeout-handoff')
      .handoffContextField(db, body, 'lawn', { includeRecentComms: true, techRole: req.techRole }));
    res.json({
      enabled: true,
      ...body,
      ...require('../services/closeout-handoff').phase1ContextField(),
      ...(handoff.lastTechHandoff ? { lastTechHandoff: handoff.lastTechHandoff } : {}),
      ...(handoff.customerMessages ? { customerMessages: handoff.customerMessages } : {}),
      ...await require('../services/staged-service-completion').undoSendContextField(db, body, req, 'lawn'),
    });
  } catch (err) { next(err); }
});

// GET /api/admin/dispatch/:serviceId/termite-treatment/fast-context, /termite-inspection/fast-context, /rodent-trapping/fast-context and /mosquito/fast-context
// What these short forms load (services/termite-treatment-fast-context.js).
// Same refusals as the lawn re-service context above: 409 when the visit is another type.
async function sendShortFormContext(req, res, builder, otherType, line = 'termite') {
  if (!(await assertRecapOwnership(req, res))) return;
  const ctx = await closeoutStock(req, await require('../services/termite-treatment-fast-context')[builder](req.params.serviceId));
  if (!ctx.ok) {
    const status = ctx.reason === otherType ? 409 : recapStatusForReason(ctx.reason);
    res.status(status).json({ error: ctx.reason, code: ctx.reason });
    return;
  }
  const { ok, ...body } = ctx;
  const handoff = require('../services/closeout-handoff');
  res.json({
    enabled: true,
    ...body,
    ...handoff.phase1ContextField(),
    ...await stripRecentCommsIfReassigned(req, body, await handoff
      .handoffContextField(db, body, line, { includeRecentComms: true, techRole: req.techRole })),
    ...await handoff.treatmentAddonsContextField(db, req.params.serviceId),
    ...await require('../services/staged-service-completion').undoSendContextField(db, body, req, line),
  });
}
router.get('/:serviceId/termite-treatment/fast-context', async (req, res, next) => {
  try { await sendShortFormContext(req, res, 'buildTermiteTreatmentFastContext', 'not_termite_treatment'); } catch (err) { next(err); }
});
router.get('/:serviceId/termite-inspection/fast-context', async (req, res, next) => {
  try { await sendShortFormContext(req, res, 'buildTermiteInspectionFastContext', 'not_termite_inspection'); } catch (err) { next(err); }
});
router.get('/:serviceId/rodent-trapping/fast-context', async (req, res, next) => {
  try { await sendShortFormContext(req, res, 'buildRodentTrappingFastContext', 'not_rodent_trapping', 'rodent'); } catch (err) { next(err); }
});
router.get('/:serviceId/mosquito/fast-context', async (req, res, next) => {
  try { await sendShortFormContext(req, res, 'buildMosquitoFastContext', 'not_mosquito', 'mosquito'); } catch (err) { next(err); }
});

// GET /api/admin/dispatch/:reserviceAsksServiceId/reservice-asks
// Every message in which the customer described the problem behind a pest or
// lawn re-service: the booking words, texts, calls and emails
// from 10 days before the booking to now, each scrubbed and marked quoted or
// paraphrased (step S1 of the consolidated re-service report). Read-only; dark
// behind GATE_RESERVICE_ASKS. The path param is NAMED :reserviceAsksServiceId,
// not :serviceId, so router.param('serviceId') never runs its lookup first (the
// lawn-fast routes' reason): the steps run in this order, the dark gate (404
// {enabled:false}, nothing read), the id must be a uuid (404 not_found, nothing
// read), then the sibling routes' ownership assertion (assertRecapOwnership
// reads req.params.serviceId, set after validation). A visit that is not a
// re-service is refused (409 not_reservice). See services/reservice-asks.js.
router.get('/:reserviceAsksServiceId/reservice-asks', async (req, res, next) => {
  try {
    if (!reserviceAsksLive()) return res.status(404).json({ enabled: false });
    const id = req.params.reserviceAsksServiceId;
    if (!require('../services/reservice-office-request').isUuid(id)) {
      return res.status(404).json({ error: 'Service not found', code: 'not_found' });
    }
    req.params.serviceId = id;
    if (!(await assertRecapOwnership(req, res))) return;
    // Owner ruling D1 A (2026-11-04): no call words on a technician screen, so the
    // call channel is left out for a technician caller. Texts and emails stay.
    const asks = await require('../services/reservice-asks').gatherReserviceAsks(
      req.params.serviceId,
      ...(req.techRole === 'admin' ? [] : [{ skipCalls: true }])
    );
    if (!asks.ok) {
      const status = asks.reason === 'not_reservice' ? 409 : recapStatusForReason(asks.reason);
      return res.status(status).json({ error: asks.reason, code: asks.reason });
    }
    const { ok, ...body } = asks;
    res.json({ enabled: true, ...body });
  } catch (err) { next(err); }
});

// Every lawn-fast route (the path param is NAMED :lawnFastServiceId, not :serviceId, so
// router.param('serviceId') does not fire on it: that hook's lookup would raise Postgres
// 22P02, a 500, on a malformed id before any handler ran). The handler runs the same
// steps in this order: the dark gate (404 {enabled:false}, nothing read), the id must be
// a uuid (404 not_found, scheduled_services.id is a uuid column), then the SAME ownership
// assertion the sibling routes use (a technician only reaches their own visit, admins any;
// assertRecapOwnership reads req.params.serviceId, set here after validation). Returns
// the id, or null after answering. Behind the router-level adminAuthenticate +
// requireTechOrAdmin above, like every route in this file.
async function lawnFastRequestId(req, res, { gated = true } = {}) {
  if (gated && !lawnFastCompleteLive()) { res.status(404).json({ enabled: false }); return null; }
  const id = req.params.lawnFastServiceId;
  if (!require('../services/lawn-fast-complete').isUuid(id)) {
    res.status(404).json({ error: 'Service not found', code: 'not_found' });
    return null;
  }
  req.params.serviceId = id;
  return (await assertRecapOwnership(req, res)) ? id : null;
}

// New-sod capability signal: a sheet that understands the context's `newSod` sends `sodAware=1` (query string).
const sodAwareRequest = (req) => req.query?.sodAware === '1';

function tetrinoScoutRequest(req) {
  const target = String(req.query?.tetrinoTarget || '').trim().toLowerCase();
  const observations = String(req.query?.tetrinoCurrentObservations || '').trim();
  const pressure = String(req.query?.tetrinoPressure || '').trim().toLowerCase();
  const grubTimingEvidence = String(req.query?.grubTimingEvidence || '').trim();
  if (!target && !observations && !pressure && !grubTimingEvidence) return undefined;
  if (!['chinch', 'grubs', 'none'].includes(target) || observations.length > 1000
    || (pressure && !['ordinary', 'high'].includes(pressure)) || grubTimingEvidence.length > 1000) return null;
  return { tetrinoTarget: target, tetrinoCurrentObservations: observations, tetrinoPressure: pressure, grubTimingEvidence };
}

function confirmedChinchNymphsRequest(req) {
  const raw = String(req.query?.confirmedChinchNymphs || '').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

// GET /api/admin/dispatch/:lawnFastServiceId/lawn-fast/context
// What the regular lawn Fast Complete sheet opens with (owner 2026-10-03: every
// lawn visit type is eligible, recurring program visits first): the eligibility
// verdict with a reason, the visit identity (echoed back as `expectedVisit` on
// /complete, with the `visitType` echoed in the `lawnFast` block), the planned
// products each with its post-application watering rule, whether a CONFIRMED lawn
// assessment exists, and the advisory photo status. Read-only; dark behind
// GATE_LAWN_FAST_COMPLETE. The lawn re-service keeps its own sheet. An ineligible
// visit answers 200 `eligible: false` with a reason. See services/lawn-fast-complete.js.
router.get('/:lawnFastServiceId/lawn-fast/context', async (req, res, next) => {
  try {
    // `finished=1`: the products of a visit already finished, so the gate, its status and the form it was finished on hold nothing back.
    const asksFinished = req.query?.finished === '1';
    const serviceId = await lawnFastRequestId(req, res, { gated: !asksFinished });
    if (!serviceId) return;
    const tetrinoScout = tetrinoScoutRequest(req);
    if (tetrinoScout === null) return res.status(400).json({ error: 'Check the May scouting fields and try again.', code: 'tetrino_scout_invalid' });
    const finished = asksFinished && (await require('../services/visit-late-products').readLateProducts(serviceId)).line === 'lawn';
    // The new-sod holds go only to a sheet that sends `sodAware=1` (it understands `newSod`).
    const ctx = await require('../services/lawn-fast-complete').buildLawnFastContext(serviceId, { technicianId: req.technicianId, ...(finished ? { finished } : {}), ...(sodAwareRequest(req) ? { sodAware: true } : {}), ...(tetrinoScout ? { tetrinoScout } : {}), ...(confirmedChinchNymphsRequest(req) ? { confirmedChinchNymphs: true } : {}) });
    if (!ctx.ok) return res.status(recapStatusForReason(ctx.reason)).json({ error: ctx.reason, code: ctx.reason });
    const { ok, ...body } = ctx;
    // /complete takes a lawn visit's stock below zero instead of refusing (the same rule), so the sheet lets a
    // 0-in-stock product through. The key exists only on a lawn or tree & shrub visit.
    const [handoff, treatmentAddons, undoSend] = await Promise.all([
      require('../services/closeout-handoff').handoffContextField(db, body, 'lawn', { includeRecentComms: true, techRole: req.techRole }),
      require('../services/closeout-handoff').treatmentAddonsContextField(db, serviceId),
      require('../services/staged-service-completion').undoSendContextField(db, body, req, 'lawn'),
    ]);
    const safeHandoff = await stripRecentCommsIfReassigned(req, body, handoff);
    res.json({
      enabled: true,
      ...body,
      ...require('../services/closeout-handoff').phase1ContextField(),
      ...safeHandoff,
      ...treatmentAddons,
      ...undoSend,
      ...(require('../config/feature-gates').oneBreathCloseoutAllowedForRole?.(req.techRole) ? { oneBreathCloseout: true } : {}),
      ...(isLawnTsStockAdvisoryCompletion({ service_type: body.service?.serviceType }) ? { stockAdvisory: true } : {}),
    });
  } catch (err) { next(err); }
});

// POST /api/admin/dispatch/:lawnFastServiceId/lawn-fast/watering-preview
// body: { productIds: [catalog product ids], targets?: { [productId]: [target] } }
// Each chosen product's watering rule and the one watering instruction the
// customer report would print for them, built by the report's own functions so
// the sheet's sentence can never differ from the report's. Read-only; sends
// nothing. Dark behind GATE_LAWN_FAST_COMPLETE.
router.post('/:lawnFastServiceId/lawn-fast/watering-preview', async (req, res, next) => {
  try {
    const serviceId = await lawnFastRequestId(req, res);
    if (!serviceId) return;
    const result = await require('../services/lawn-fast-complete').buildLawnFastWateringPreview({
      serviceId,
      productIds: req.body?.productIds,
      targets: req.body?.targets,
    });
    if (!result.ok) {
      const status = result.reason === 'not_found' ? 404 : 400;
      return res.status(status).json({ error: result.reason, code: result.reason });
    }
    const { ok, ...body } = result;
    res.json({ enabled: true, ...body });
  } catch (err) { next(err); }
});

// GET /api/admin/dispatch/:lawnFastServiceId/lawn-fast/treatment-guide?assessmentId=&weeds=dollarweed,sedge
// (`weeds`: the known weed keys the technician's note names, never its words; see shared/lawn-named-weeds.cjs)
// The "Suggested from this lawn" cards for the visit's confirmed lawn assessment (owner 2026-10-08):
// one card per photo finding from a fixed rule table, each with its check to do first and a product
// the technician taps. Read-only; no model call. Dark behind GATE_LAWN_TREATMENT_GUIDE (404
// {enabled:false} while off, nothing read). See services/lawn-treatment-guide.js.
const TREATMENT_GUIDE_STATUS = { invalid_assessment: 400, not_found: 404, not_eligible: 409, not_confirmed: 409, not_usable: 409 };
router.get('/:lawnFastServiceId/lawn-fast/treatment-guide', async (req, res, next) => {
  try {
    if (!require('../config/feature-gates').lawnTreatmentGuideLive()) return res.status(404).json({ enabled: false });
    const serviceId = await lawnFastRequestId(req, res);
    if (!serviceId) return;
    const namedWeeds = require('../../shared/lawn-named-weeds.cjs').parseWeedKeys(req.query.weeds);
    const result = await require('../services/lawn-fast-complete').buildLawnTreatmentGuide({ serviceId, assessmentId: req.query.assessmentId, ...(namedWeeds.length ? { namedWeeds } : {}), ...(confirmedChinchNymphsRequest(req) ? { confirmedChinchNymphs: true } : {}) });
    if (!result.ok) {
      const status = TREATMENT_GUIDE_STATUS[result.reason] || recapStatusForReason(result.reason);
      return res.status(status).json({ error: result.reason, code: result.reason });
    }
    const { ok, ...body } = result;
    res.json({ enabled: true, ...body });
  } catch (err) { next(err); }
});

// POST /api/admin/dispatch/:lawnFastServiceId/lawn-fast/prepare-recommendations
// body: { assessmentId, productIds: [catalog product ids] } (the products of the rows the sheet is about to send to /complete)
// Starts the completion's lawn recommendation call before the Complete tap, so the completion does not wait on it (report
// speed plan step 4, owner 2026-11-19). Answers 202 once the call is running; the answer stays in the server's memory and
// the completion uses it only when the saved visit matches. Writes nothing, sends nothing; one paid model call unless an
// answer for the same observations and products is already held. Dark behind GATE_LAWN_REC_PREPARE (404 {enabled:false} while
// off, nothing read). See services/lawn-fast-complete.js prepareLawnRecommendations.
const PREPARE_RECOMMENDATIONS_STATUS = { invalid_assessment: 400, invalid_products: 400, not_found: 404, not_eligible: 409, not_confirmed: 409, not_usable: 409 };
router.post('/:lawnFastServiceId/lawn-fast/prepare-recommendations', async (req, res, next) => {
  try {
    if (!require('../config/feature-gates').lawnRecPrepareLive()) return res.status(404).json({ enabled: false });
    const serviceId = await lawnFastRequestId(req, res);
    if (!serviceId) return;
    const result = await require('../services/lawn-fast-complete').prepareLawnRecommendations({ serviceId, assessmentId: req.body?.assessmentId, productIds: req.body?.productIds });
    if (!result.ok) {
      const status = PREPARE_RECOMMENDATIONS_STATUS[result.reason] || recapStatusForReason(result.reason);
      return res.status(status).json({ error: result.reason, code: result.reason });
    }
    res.status(202).json({ enabled: true, started: result.started });
  } catch (err) { next(err); }
});

// POST /api/admin/dispatch/:lawnFastServiceId/lawn-fast/trouble-areas/:areaId/clear
// A technician clears one known trouble area of the visit's lawn (the sheet's Clear, after its confirm). Dark behind
// GATE_LAWN_TROUBLE_AREAS (404 {enabled:false} while off, nothing read or written). The area must be an ACTIVE one of the
// visit's own property, so an id from another lawn clears nothing (404). Technician and office only; no customer text, no
// report change. See services/lawn-trouble-areas.js.
router.post('/:lawnFastServiceId/lawn-fast/trouble-areas/:areaId/clear', async (req, res, next) => {
  try {
    if (!require('../config/feature-gates').lawnTroubleAreasLive()) return res.status(404).json({ enabled: false });
    const serviceId = await lawnFastRequestId(req, res);
    if (!serviceId) return;
    // The eligibility, the property and the clear run inside ONE transaction that first locks the visit (lockOwnedLiveVisit, the helper the
    // other technician mutations on this route use: FOR UPDATE, no NOWAIT), so a reassignment landing after the ownership check above can
    // never let the former technician clear. The same eligibility the sheet's context applies: only a visit the lawn sheet can complete (a
    // lawn visit with no re-service, assessment, project, companion or grouped-stop lane, and not closed) may clear a lawn's trouble area.
    const outcome = await db.transaction(async (trx) => {
      await lockOwnedLiveVisit(trx, req, serviceId, ['id']);
      const eligibility = await require('../services/lawn-fast-complete').resolveLawnFastEligibility(serviceId, trx, { withVisitType: false });
      if (!eligibility.ok) return { status: recapStatusForReason(eligibility.reason), body: { error: eligibility.reason, code: eligibility.reason } };
      if (eligibility.reason) return { status: 409, body: { error: 'This visit cannot be completed on the quick sheet.', code: 'lawn_fast_not_eligible', reason: eligibility.reason } };
      const cleared = await require('../services/lawn-trouble-areas').clearArea(trx, {
        areaId: req.params.areaId,
        // The same property the context listed the areas from (the visit's link, else the resolved one).
        propertyId: await require('../services/lawn-trouble-areas').propertyOf(trx, eligibility.svc),
        technicianId: req.technicianId || null,
      });
      if (!cleared) return { status: 404, body: { error: 'That trouble area is not on this lawn.', code: 'trouble_area_not_found' } };
      return { status: 200, body: { enabled: true, cleared: { id: cleared.id, place: cleared.place, type: cleared.type } } };
    });
    return res.status(outcome.status).json(outcome.body);
  } catch (err) {
    if (err && err.status && err.code) return res.status(err.status).json({ error: err.message, code: err.code });
    next(err);
  }
});

// POST /api/admin/dispatch/:lawnFastServiceId/lawn-fast/sod-rooted
// body: { sodLaidOn: 'YYYY-MM-DD' } (the sod date the sheet rendered)
// The technician's "Sod mowed twice and does not lift" tick on a home with new sod. Saves property_preferences.sod_rooted_on = the visit's ET day, from
// day 31 of the record whose sod date the sheet rendered (a changed record is 409 sod_record_changed), and never for a
// visit on a later day than today (409 sod_rooted_future_visit). Idempotent; never moves or clears a saved day. Sent only by a
// sod-aware sheet (`?sodAware=1`; without it 404 {enabled:false}). Lock order: the customer's property-preferences advisory
// lock, the customer row (FOR SHARE), the visit row (lockOwnedLiveVisit, as the clear route above), then the preferences row
// FOR UPDATE: the customer before its visits, as the review-reply runner and publisher take them.
// Technician and office only; no customer text, no report change. See services/lawn-sod-sheet.js.
router.post('/:lawnFastServiceId/lawn-fast/sod-rooted', async (req, res, next) => {
  try {
    if (!sodAwareRequest(req)) return res.status(404).json({ enabled: false });
    const serviceId = await lawnFastRequestId(req, res);
    if (!serviceId) return;
    const owner = await db('scheduled_services').where({ id: serviceId }).first('customer_id');
    if (!owner?.customer_id) return res.status(404).json({ error: 'Service not found', code: 'not_found' });
    const outcome = await db.transaction(async (trx) => {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['property-preferences', String(owner.customer_id)]);
      // The customer row before its visit row.
      const customer = await trx('customers').where({ id: owner.customer_id }).whereNull('deleted_at').forShare().first('id');
      if (!customer) return { status: 404, body: { error: 'Customer not found.', code: 'not_found' } };
      await lockOwnedLiveVisit(trx, req, serviceId, ['id']);
      const eligibility = await require('../services/lawn-fast-complete').resolveLawnFastEligibility(serviceId, trx, { withVisitType: false });
      if (!eligibility.ok) return { status: recapStatusForReason(eligibility.reason), body: { error: eligibility.reason, code: eligibility.reason } };
      if (eligibility.reason) return { status: 409, body: { error: 'This visit cannot be completed on the quick sheet.', code: 'lawn_fast_not_eligible', reason: eligibility.reason } };
      // The customer changed since the lock was taken: the lock covers another customer, so write nothing.
      if (String(eligibility.svc.customer_id) !== String(owner.customer_id)) return { status: 409, body: { error: 'This visit changed. Close the sheet and open it again.', code: 'visit_identity_changed' } };
      return require('../services/lawn-sod-sheet').confirmSodRooted(trx, { svc: eligibility.svc, expectedLaidOn: req.body?.sodLaidOn });
    });
    return res.status(outcome.status).json(outcome.status === 200 ? { enabled: true, ...outcome.body } : outcome.body);
  } catch (err) {
    if (err && err.status && err.code) return res.status(err.status).json({ error: err.message, code: err.code });
    next(err);
  }
});

// POST /api/admin/dispatch/:serviceId/fast-complete/voice-fill/clip
// multipart: audio (the recording), sheet: 'pest_reservice', duration_seconds
// Fast Complete voice fill (dark behind GATE_FAST_COMPLETE_VOICE_FILL). Owner
// ruling 2026-10-03 ("always our transcriber"): the sheet's mic records, and this
// route transcribes the clip with the sheet's own product names, then maps what
// the tech said onto the sheet's own choices through one structured model call
// and answers the VALIDATED fill: products {productId, amount, unit,
// sameAsLast, method, heard}, visit fields, customerNote, officeNote and
// `unclear` items (anything off-list, ambiguous or unspoken; each becomes a
// Check chip on the sheet). It only suggests: nothing is saved or completed, and
// neither the audio nor the transcript is stored, logged or returned (the audit
// line carries sizes and counts only; the notes never reach the report writer
// from here). A visit whose live completion profile is not pest_re_service is
// refused (409). A transcriber or model failure is 502 and the client keeps the
// typed sheet. See services/fast-complete-voice-fill.js.
// Paid model call: cap per staff bucket (same key as every other paid-LLM
// limiter, rate-limit-key.js), like the dictation upload.
const fastCompleteVoiceFillLimiter = require('express-rate-limit')({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: require('../middleware/rate-limit-key').rateLimitKey,
  message: { error: 'Too many voice fills. Keep typing for now.' },
});
// Dark gate ahead of the limiter: while off, a request is the 404 and never
// spends the staff bucket.
const fastCompleteVoiceFillGate = (req, res, next) => (
  require('../config/feature-gates').fastCompleteVoiceFillLive() ? next() : res.status(404).json({ enabled: false })
);
// The audio policy (containers, 15 MB cap, multer handling) is field dictation's own: services/dictation-upload.js.
const { dictationAudioUpload, dictationClipType, formatCaptureTelemetry } = require('../services/dictation-upload');
const voiceFillClipParse = dictationAudioUpload({ error: 'Recording too large (15 MB max)', code: 'clip_too_large' });
// Ownership before the body is read: a technician never uploads against a visit that is not theirs.
const voiceFillClipOwner = async (req, res, next) => {
  try {
    if (await assertRecapOwnership(req, res)) next();
  } catch (err) { next(err); }
};
const VOICE_FILL_CLIP_UNAVAILABLE = new Set(['model_failed', 'catalog_unavailable', 'transcription_failed', 'transcription_unreliable']);
router.post('/:serviceId/fast-complete/voice-fill/clip', fastCompleteVoiceFillGate, fastCompleteVoiceFillLimiter, voiceFillClipOwner, voiceFillClipParse, async (req, res, next) => {
  try {
    const VoiceFill = require('../services/fast-complete-voice-fill');
    const sheet = req.body?.sheet;
    if (sheet !== VoiceFill.SHEET) return res.status(400).json({ error: 'Unknown sheet', code: 'unknown_sheet' });
    if (!req.file || !req.file.buffer?.length) return res.status(400).json({ error: 'No audio provided', code: 'no_audio' });
    const { baseType, filename } = dictationClipType(req.file);
    if (!filename) return res.status(415).json({ error: `Unsupported audio type: ${baseType || 'unknown'}`, code: 'bad_audio_type' });
    const result = await VoiceFill.voiceFillFromClip({
      serviceId: req.params.serviceId, sheet, audio: req.file.buffer, mimeType: baseType, filename,
      durationSeconds: Number(req.body?.duration_seconds) || 0,
    });
    const size = `bytes=${req.file.buffer.length} type=${baseType}`;
    const captureMeta = formatCaptureTelemetry(req);
    if (!result.ok) {
      logger.info(`[voice-fill] clip service=${req.params.serviceId} tech=${req.technicianId} sheet=${sheet} ${size} ok=false reason=${result.reason}${captureMeta}`);
      if (VOICE_FILL_CLIP_UNAVAILABLE.has(result.reason)) return res.status(502).json({ error: 'Voice fill is unavailable right now. Keep typing.' });
      if (result.reason === 'clip_too_long') return res.status(413).json({ error: 'That was too long to fill at once. Say it in shorter pieces.', code: 'clip_too_long' });
      // Nothing was said: an empty fill, so the sheet simply stays as it is.
      if (result.reason === 'nothing_heard') return res.json({ enabled: true, heardNothing: true, products: [], visit: null, customerNote: '', officeNote: '', unclear: [] });
      const status = result.reason === 'not_pest_re_service' || result.reason === 'not_eligible' ? 409 : recapStatusForReason(result.reason);
      return res.status(status).json({ error: result.reason, code: result.reason });
    }
    const counts = VoiceFill.fillCounts(result.fill);
    logger.info(`[voice-fill] clip service=${req.params.serviceId} tech=${req.technicianId} sheet=${sheet} ${size} chars=${result.chars} ok=true products=${counts.products} visitFields=${counts.visitFields} unclear=${counts.unclear} customerNote=${counts.hasCustomerNote} officeNote=${counts.hasOfficeNote}${captureMeta}`);
    return res.json({ enabled: true, ...result.fill });
  } catch (err) { next(err); }
});

// The note's two voice-fill reads: the report flow (any untyped pest visit, a
// regular visit or a re-service) and the lawn re-service sheet (while its own gate
// is on). Same gate GATE_FAST_COMPLETE_VOICE_FILL, same ownership fence.
// Each is a paid call with its own staff bucket, so a long note dictated in pieces
// never spends the product read's budget.
const voiceFillBucket = (max, error) => require('express-rate-limit')({
  windowMs: 15 * 60 * 1000,
  max,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: require('../middleware/rate-limit-key').rateLimitKey,
  message: { error },
});
const voiceFillDictationLimiter = voiceFillBucket(40, 'Too many dictation clips. Type your notes for now.');
const voiceFillProductsLimiter = voiceFillBucket(30, 'Too many voice fills. Pick the products by hand for now.');
// A refusal about the visit itself (gone, not a pest visit the sheet takes).
const voiceFillVisitRefusal = (res, reason) => res
  .status(reason === 'not_pest_re_service' || reason === 'not_eligible' ? 409 : recapStatusForReason(reason))
  .json({ error: reason, code: reason });
const VOICE_FILL_VISIT_REASONS = new Set(['not_found', 'not_pest_re_service', 'not_eligible']);

// Dedicated optional yard-finding photo upload for the Complete Service "Send an estimate" bar.
// Stores EXIF-stripped JPEG under service-photos/field-findings/<serviceId>/<photoId>.jpg (never `service_photos`).
const fieldFindingPhotoLimiter = voiceFillBucket(60, 'Too many photo uploads. Try again in a few minutes.');
const fieldFindingPhotoUpload = require('multer')({
  storage: require('multer').memoryStorage(),
  limits: { files: 1, fileSize: 10 * 1024 * 1024 },
});
const fieldFindingPhotoParse = (req, res, next) => {
  fieldFindingPhotoUpload.single('photo')(req, res, (err) => {
    if (!err) return next();
    return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Photo must be 10 MB or smaller' : 'Upload one image in the photo field' });
  });
};
const fieldFindingUploadGateError = (req) => {
  const gates = require('../config/feature-gates');
  if (gates.fastCompletePhase1Live?.() !== true) return { status: 404, body: { enabled: false } };
  if (gates.fieldFindingBarAllowedForRole?.(req.techRole) !== true) return { status: 403, body: { error: 'Yard-finding photo upload is currently in admin pilot mode.' } };
  return null;
};
router.post('/:serviceId/field-finding-photo', fieldFindingPhotoLimiter, voiceFillClipOwner, fieldFindingPhotoParse, async (req, res) => {
  try {
    const blocked = fieldFindingUploadGateError(req);
    if (blocked) return res.status(blocked.status).json(blocked.body);
    if (!req.file?.buffer?.length) return res.status(400).json({ error: 'Photo file is required' });
    const svc = await db('scheduled_services').where({ id: req.params.serviceId }).first('id', 'status');
    if (!svc) return res.status(404).json({ error: 'Service not found' });
    if (['completed', 'cancelled', 'skipped'].includes(svc.status)) {
      return res.status(409).json({ error: 'Cannot attach a yard finding photo to a closed visit' });
    }
    const { uploadFieldFindingPhotoBuffer } = require('../services/field-finding-photo');
    const uploaded = await uploadFieldFindingPhotoBuffer({ serviceId: svc.id, buffer: req.file.buffer });
    return res.json({ photoId: uploaded.photoId, photoUrl: uploaded.photoUrl });
  } catch (err) {
    if (err?.code === 'storage_not_configured') return res.status(503).json({ error: 'Photo storage is not configured' });
    logger.warn(`[field-finding-photo] upload failed for ${req.params.serviceId}: ${err?.code || err?.message || 'error'}`);
    return res.status(400).json({ error: 'Could not process photo image' });
  }
});

// POST /api/admin/dispatch/:serviceId/fast-complete/voice-fill/dictation
// multipart: audio (the recording), duration_seconds
// The report flow's note mic (owner ruling 2026-10-03, "always our transcriber"):
// the clip is transcribed with the sheet's own product names and the words come
// back for the note box, where the tech reads and edits them. Nothing is stored (except an
// ADMIN login's clip during the 7-day pilot: services/dictation-pilot-storage.js);
// the audit line carries sizes only. Silence answers { text: '' }.
router.post('/:serviceId/fast-complete/voice-fill/dictation', fastCompleteVoiceFillGate, voiceFillDictationLimiter, voiceFillClipOwner, voiceFillClipParse, async (req, res, next) => {
  try {
    const totalStart = Date.now();
    const VoiceFill = require('../services/fast-complete-voice-fill');
    const { loadVisitRecordName, formatVisitNoteTranscript } = require('../utils/visit-dictation-format');
    if (!req.file || !req.file.buffer?.length) return res.status(400).json({ error: 'No audio provided', code: 'no_audio' });
    const { baseType, filename } = dictationClipType(req.file);
    if (!filename) return res.status(415).json({ error: `Unsupported audio type: ${baseType || 'unknown'}`, code: 'bad_audio_type' });
    const durationSeconds = Number(req.body?.duration_seconds) || 0;
    const result = await VoiceFill.transcribeVisitClip({
      serviceId: req.params.serviceId, audio: req.file.buffer, mimeType: baseType, filename, durationSeconds, techRole: req.techRole,
    });
    const size = `bytes=${req.file.buffer.length} type=${baseType} durationSec=${durationSeconds}`;
    const captureMeta = formatCaptureTelemetry(req);
    const timings = result.timings || { ctxMs: 0, transcribeMs: 0 };
    const answer = (payload) => res.json(require('../services/dictation-pilot-storage').withPilotClip(req, payload, {
      mimeType: baseType, ext: filename.split('.').pop(), durationSeconds, surface: 'visit_note', channel: 'tech_note', context: 'service',
      captureMeta, heard: result.text, panCount: result.panCount,
    }));
    if (!result.ok) {
      logger.info(`[voice-fill] dictation service=${req.params.serviceId} tech=${req.technicianId} ${size} ok=false reason=${result.reason} ctxMs=${timings.ctxMs} transcribeMs=${timings.transcribeMs} totalMs=${Date.now() - totalStart}${captureMeta}`);
      if (result.reason === 'nothing_heard') return answer({ text: '' });
      if (VOICE_FILL_VISIT_REASONS.has(result.reason)) return voiceFillVisitRefusal(res, result.reason);
      return res.status(502).json({ error: 'Transcription unavailable. Type your notes instead.' });
    }
    const formatStart = Date.now();
    const recordName = await loadVisitRecordName(req.params.serviceId, db, req);
    const formatted = formatVisitNoteTranscript(result.text, { recordName });
    const formatMs = Date.now() - formatStart;
    logger.info(`[voice-fill] dictation service=${req.params.serviceId} tech=${req.technicianId} ${size} ok=true chars=${formatted.payload.text.length} cleaned=${formatted.cleaned} ctxMs=${timings.ctxMs} transcribeMs=${timings.transcribeMs} formatMs=${formatMs} totalMs=${Date.now() - totalStart}${captureMeta}`);
    return answer(formatted.payload);
  } catch (err) { next(err); }
});

// POST /api/admin/dispatch/:serviceId/fast-complete/voice-fill/products
// body: { note }
// The report flow's product read: the products the note names, each with the
// amount, unit and way the tech said for it and the words it stood on, checked by
// the same rules as the re-service sheet's fill (services/fast-complete-voice-fill.js
// voiceProductsFromNote). It only suggests: the sheet shows each as an unconfirmed
// row the tech confirms, and writes nothing here. A failed read answers
// { available: true, status: 'failed' }, never an error, so the sheet carries on
// with the products picked by hand. The audit line carries counts only.
router.post('/:serviceId/fast-complete/voice-fill/products', fastCompleteVoiceFillGate, voiceFillProductsLimiter, async (req, res, next) => {
  try {
    if (!(await assertRecapOwnership(req, res))) return;
    const note = req.body?.note;
    if (typeof note !== 'string') return res.status(400).json({ error: 'note must be text', code: 'bad_note' });
    const VoiceFill = require('../services/fast-complete-voice-fill');
    const { buildCloseoutVoiceExtras } = require('../utils/closeout-voice-split');
    const { split, extras } = await buildCloseoutVoiceExtras({ serviceId: req.params.serviceId, note, req, knex: db });
    const result = await VoiceFill.voiceProductsFromNote({ serviceId: req.params.serviceId, note: split.hasExplicitMarker ? split.customerNote : note, techRole: req.techRole });
    if (!result.ok) {
      logger.info(`[voice-fill] products service=${req.params.serviceId} tech=${req.technicianId} chars=${note.trim().length} ok=false reason=${result.reason}`);
      if (VOICE_FILL_VISIT_REASONS.has(result.reason)) return voiceFillVisitRefusal(res, result.reason);
      return res.json({ enabled: true, available: true, status: 'failed', reason: result.reason, products: [], unclear: [], ...extras });
    }
    logger.info(`[voice-fill] products service=${req.params.serviceId} tech=${req.technicianId} chars=${result.chars} ok=true products=${result.fill.products.length} unclear=${result.fill.unclear.length}`);
    return res.json({ enabled: true, available: true, status: 'read', products: result.fill.products, notUsed: result.fill.notUsed, unclear: result.fill.unclear, ...extras });
  } catch (err) { next(err); }
});

// POST /api/admin/dispatch/:serviceId/tree-shrub/assess-preview
// body: { photos: [{ data: <dataURL> }] }
// Reads the closeout photos (NO persistence, no score) and returns the
// tech-facing findings the Tree & Shrub closeout summary renders. The tech then
// confirms/hides/edits and the decisions are submitted with completion.
router.post('/:serviceId/tree-shrub/assess-preview', async (req, res) => {
  try {
    // The TREE_SHRUB_REPORT_V2 kill-switch is retired (owner ungated
    // 2026-07-09) — the feature is fully rolled out, matching the
    // now-unconditional completion auto-score hook. Ownership + service-line
    // guards below still bound who can trigger the paid dual-vision call.
    // Per-service ownership (same guard as photo-analysis/draft): a tech may only
    // score photos for a service they're assigned to; admins are unrestricted.
    if (!(await assertRecapOwnership(req, res))) return;
    const svc = await db('scheduled_services')
      .where({ id: req.params.serviceId })
      .first('id', 'service_type', 'scheduled_date');
    if (!svc) return res.status(404).json({ error: 'Service not found' });
    if (detectServiceLine(svc.service_type) !== 'tree_shrub') {
      return res.status(409).json({ error: 'Not a tree & shrub service', code: 'not_tree_shrub' });
    }
    const { photos } = req.body || {};
    if (!Array.isArray(photos) || !photos.length) {
      return res.status(400).json({ error: 'photos array is required', code: 'photos_required' });
    }
    if (photos.length > 5) {
      return res.status(400).json({ error: 'At most 5 photos can be analyzed', code: 'too_many_photos' });
    }
    const { decodeDataUrlPhoto, MAX_COMPLETION_PHOTO_DATA_URL_BYTES } = require('../services/service-photos');
    const result = await previewTreeShrubAssessment({
      photos,
      // GATE_TS_WATCH_LIST: the visit's month for the watch read, only when the
      // caller asks for it (the Fast Complete sheet shows the list; the full
      // form does not, so it never pays for or waits on the extra call).
      month: req.body?.watchList === true
        ? require('../services/tree-shrub-watch-items').visitWatchMonth(svc.scheduled_date)
        : null,
      loadImage: (photo) => {
        try {
          const decoded = decodeDataUrlPhoto(photo?.data, { maxBytes: MAX_COMPLETION_PHOTO_DATA_URL_BYTES });
          return { base64: decoded.buffer.toString('base64'), mimeType: decoded.mimeType };
        } catch { return null; }
      },
    });
    if (!result) {
      return res.status(200).json({ signs: null, findings: [], aiSummary: 'AI photo review could not read these photos.', suggestedCustomerAction: 'No action needed', status: 'failed' });
    }
    // Sign the signs + observation + the EXACT photo set so the completion handler
    // can verify the review came from this preview for these images.
    const photosHash = treeShrubPhotosHash(photos.map((p) => p && p.data));
    result.signature = treeShrubReviewSignature(result.signs, result.scoredCount, req.params.serviceId, photosHash, result.observations);
    // GATE_TS_LIGHTING: the per-photo light read (present only while the gate is on)
    // is signed on its own, so the signature above is the same whether or not it is.
    if (Array.isArray(result.photoLights)) {
      result.lightSignature = require('../services/tree-shrub-lighting').lightSignature(result.photoLights, req.params.serviceId, photosHash);
    }
    return res.json({ ...result, photosHash, status: 'complete' });
  } catch (err) {
    return res.status(500).json({ error: 'Tree & shrub assessment preview failed', detail: err.message });
  }
});

// POST /api/admin/dispatch/:serviceId/rain-out
// body: { reasonCode, scope: 'job'|'route', target: { date, window },
//         alt?: { date, window }, notifyCustomer? }
//
// Dispatch-side moved-first rain-out. Route scope uses the job's OWN
// assigned technician (not the acting dispatcher) so "rest of route"
// means that tech's remaining stops. Shared engine: services/rain-out.js.
router.post('/:serviceId/rain-out', async (req, res, next) => {
  try {
    const svc = await db('scheduled_services')
      .where({ id: req.params.serviceId })
      .first('id', 'technician_id', 'scheduled_date', 'is_recurring');
    if (!svc) return res.status(404).json({ error: 'Service not found' });

    // Ownership: this route ran WITHOUT the tech-assignment check the
    // tech-track twin (tech-track.js) already enforces — a technician token
    // could rain-out (and, at scope='route', move every remaining stop on)
    // another technician's day (ADMIN-BUG-R35).
    {
      const ownershipError = completionOwnershipError({
        role: req.techRole,
        actorTechnicianId: req.technicianId,
        assignedTechnicianId: svc.technician_id,
      });
      if (ownershipError) return res.status(ownershipError.status).json(ownershipError.payload);
    }
    // The commit is the enforcer.
    {
      const refusal = await techMoveRefusal(req);
      if (refusal) return res.status(refusal.status).json(refusal.payload);
    }

    if (trackTransitions.isFutureScheduledDate(svc.scheduled_date)) {
      return res.status(409).json({
        error: "This job is scheduled for a future date — rain-out applies to today's route.",
        code: 'future_scheduled_date',
      });
    }

    const { reasonCode, scope, target, notifyCustomer, customerNote, shownStops } = req.body || {};
    // Blast-radius: scope='route' moves every remaining stop on the tech's
    // day and texts each of those customers — admin-only even on the tech's
    // own visit (same rationale as series/following cancel above).
    if (req.techRole !== 'admin' && scope === 'route') {
      return res.status(403).json({ error: 'Admin access required for this action', code: 'admin_required' });
    }
    if (target?.date && !/^\d{4}-\d{2}-\d{2}$/.test(String(target.date))) {
      return res.status(400).json({ error: 'target.date must be YYYY-MM-DD' });
    }
    // codex-review P0: RainOut.commit's own collective-anchoring rule
    // (rain-out.js, GATE_COLLECTIVE_SERIES_ANCHOR) shifts the visit's WHOLE
    // FUTURE SERIES whenever a recurring job's date actually changes —
    // independent of scope, so a plain scope='job' rain-out on the
    // technician's own recurring visit reaches the same series-wide blast
    // radius scope='route' is already admin-gated for. Refuse it here
    // before RainOut.commit ever runs the implicit expansion.
    if (
      !techSeries.mayMoveSeries(req)
      && process.env.GATE_COLLECTIVE_SERIES_ANCHOR === 'true'
      && svc.is_recurring
      && target?.date
      && String(target.date) !== serviceDateOnly(svc.scheduled_date)
    ) {
      return res.status(403).json({ error: 'Admin access required for this action', code: 'admin_required' });
    }

    // codex-review (PR #4673): re-verify assignment as late as possible,
    // immediately before handing off, through the canonical
    // technicianLiveVisitFilter predicate (FOR UPDATE lock, released as
    // soon as this pre-check transaction commits) — this narrows the
    // window but RainOut.commit still does its own unlocked re-read with
    // no caller-supplied CAS on the visit itself, so the REAL fence is
    // requireAssignedTechnicianId below, which threads technician_id into
    // the rebooker's own atomic write predicate (options.expect) the same
    // way rescheduleOptions.expect does for POST /:id/reschedule.
    if (req.techRole !== 'admin') {
      try {
        await db.transaction((trx) => lockOwnedLiveVisit(trx, req, req.params.serviceId, ['id']));
      } catch (err) {
        if (err && err.status && err.code) return res.status(err.status).json({ error: err.message, code: err.code });
        throw err;
      }
    }

    const result = await require('../services/rain-out').commit({
      serviceId: req.params.serviceId,
      technicianId: svc.technician_id, reasonCode, target,
      scope: ['route', 'customer'].includes(scope) ? scope : 'job', shownStops,
      notifyCustomer: notifyCustomer !== false,
      // Optional dispatcher note appended to the moved-SMS; the service
      // sanitizes (≤200 chars, no links, no emoji, outbound-guard-clean)
      // and rejects with the note_* reasons below.
      customerNote,
      // Stamps sms_log.admin_user_id on each moved-SMS so the durable
      // record shows which operator drove the send / authored the note.
      actorUserId: req.technicianId || null,
      initiatedBy: 'admin',
      // Authenticated dispatch-board click — the moved SMS is exempt from
      // the 8AM-8PM send window (operator-initiated, not machine-initiated).
      operatorInitiated: true,
      // Fences the SINGLE-JOB write itself (rain-out.js merges this into
      // the rebooker's options.expect CAS) — a reassignment landing after
      // the lock above releases still makes the write miss and 409, instead
      // of silently letting the former technician's move commit.
      requireAssignedTechnicianId: req.techRole !== 'admin' ? req.technicianId : null,
      allowSeriesForAssignedTechnician: techSeries.mayMoveSeries(req), movesWholePlan: techSeries.mayMoveSeries(req),
      ...(req.techRole === 'admin' && req.technicianId ? { roadSpender: req.technicianId } : {}),
      // Set by quickMoveReply only (an approved card); an HTTP request has no such property.
      approved: req.approvedMove,
    });

    if (!result.ok) {
      const code = result.reason === 'not_found' ? 404
        : ['bad_reason', 'bad_target', 'noshow_route_scope', 'target_not_later',
          'note_too_long', 'note_link_blocked', 'note_guard_blocked',
          'note_compliance_blocked', 'note_invalid', 'custom_route_scope', 'customer_day_reason', 'custom_requires_note', 'note_too_many_segments',
        ].includes(result.reason) ? 400 : 409;
      return res.status(code).json({ error: result.reason, results: result.results || [] });
    }

    // Each moved stop: re-arm its appointment reminder onto the new slot and
    // re-render any open dispatcher boards. Mirrors the /reschedule path — the
    // rain-out sends its own "we moved you" SMS inside commit(), so cover the
    // due windows (and mark the notice sent) only when that SMS actually went
    // out; otherwise leave the 24h/72h reminder pending so the cron still
    // reminds the customer on the new slot.
    // Dates this rain-out touched, refreshed once after the loop — a route
    // -scoped rain-out moves a whole day's stops (codex #4295 r1 P2). Seeded
    // with the dates commit()'s own per-job rebooker calls already collected
    // (their shared qualityDates Set, codex #4295 r2 P2) so this one flush
    // covers those too instead of each rebooker call refreshing inline.
    const qualityDates = new Set(result.qualityDates || []);
    for (const moved of result.results || []) {
      if (!moved.ok) continue;
      // A member carried by its visit's unit move (coveredByVisit) had its
      // reminder synced by moveVisitAsUnit with its OWN landed window; the
      // covered result carries no window, and re-syncing here would fall
      // back to 08:00 (local codex audit). Board refresh only.
      if (!moved.coveredByVisit) {
        const told = require('../services/customer-day-move').closesReminder(moved);
        await syncRescheduleReminder(moved.id, moved.newDate, moved.newWindow, { willNotify: told, preserveMoveHold: moved.needsAttention?.code === 'VISIT_MOVE_INCOMPLETE', expectSchedule: moved.expectSchedule });
        if (told) await markRescheduleReminderNotified(moved.id, { expectSchedule: moved.expectSchedule });
      }
      try {
        await emitDispatchJobUpdate({ jobId: moved.id, actorId: req.technicianId, qualityDates });
      } catch (err) {
        logger.error(`[dispatch] rain-out board broadcast failed for ${moved.id}: ${err.message}`);
      }
    }
    try {
      await flushDispatchQualityDates(qualityDates);
    } catch (err) {
      logger.error(`[dispatch] rain-out route quality refresh failed: ${err.message}`);
    }

    await techSeries.tellOfficeOfSeriesMove(req, req.params.serviceId, svc.scheduled_date, result.results);
    logger.info(
      `[admin-dispatch] rain-out service=${req.params.serviceId} actor=${req.technicianId} ` +
      `scope=${['route', 'customer'].includes(scope) ? scope : 'job'} moved=${result.movedCount} failed=${result.failedCount}`
    );
    return res.json(result);
  } catch (err) { next(err); }
});

// The two Quick Move route handlers above, run in process for the Intelligence Bar (quick-move-tools.js) as the office:
// { status, json } exactly as the route would answer. `handler` is 'options' or 'commit'. A thrown error
// propagates to the caller (the route would hand it to the error middleware). `approvedMove` binds a commit to the
// card the operator confirmed (rain-out.js cardPins).
async function quickMoveReply(handler, { serviceId, query = {}, body = {}, actorTechnicianId = null, approvedMove = null }) {
  const path = { options: '/:serviceId/rain-out-options', commit: '/:serviceId/rain-out' }[handler];
  const route = router.stack.find((layer) => layer.route?.path === path)?.route;
  if (!route) throw new Error(`unknown Quick Move handler: ${handler}`);
  let failure = null;
  const reply = { status: 200, json: undefined };
  const res = {
    status(code) { reply.status = code; return res; },
    json(payload) { reply.json = payload; return res; },
  };
  const req = { params: { serviceId }, query, body, techRole: 'admin', technicianId: actorTechnicianId, approvedMove };
  await route.stack.at(-1).handle(req, res, (err) => { failure = err; });
  if (failure) throw failure;
  return reply;
}

// POST /api/admin/dispatch/:serviceId/customer-pick
// body: { reasonCode }
//
// Quick Move "let the customer pick a day" (owner
// 2026-11-01), the dispatch twin of POST /api/tech/services/:id/customer-pick:
// the visit leaves today's route and the customer gets one text with their
// reschedule link (services/rain-out.js handOffToCustomer). Same ownership and
// stale-tap checks as POST /rain-out above. The hand-off moves only this visit
// (never its series) and texts only this customer, so the rain-out route's
// admin-only scope and series refusals do not apply. A technician whose "Can
// move visits" switch is off may use this option only.
router.post('/:serviceId/customer-pick', async (req, res, next) => {
  try {
    const svc = await db('scheduled_services')
      .where({ id: req.params.serviceId })
      .first('id', 'technician_id', 'scheduled_date');
    if (!svc) return res.status(404).json({ error: 'Service not found' });
    {
      const ownershipError = completionOwnershipError({
        role: req.techRole,
        actorTechnicianId: req.technicianId,
        assignedTechnicianId: svc.technician_id,
      });
      if (ownershipError) return res.status(ownershipError.status).json(ownershipError.payload);
    }
    {
      const refusal = await techMoveRefusal(req, { mode: 'customer_pick' });
      if (refusal) return res.status(refusal.status).json(refusal.payload);
    }
    if (trackTransitions.isFutureScheduledDate(svc.scheduled_date)) {
      return res.status(409).json({
        error: "This job is scheduled for a future date — Quick Move applies to today's route.",
        code: 'future_scheduled_date',
      });
    }
    // Same late assignment re-check as POST /rain-out; the real fence is
    // requireAssignedTechnicianId on the hand-off's own locked write.
    if (req.techRole !== 'admin') {
      try {
        await db.transaction((trx) => lockOwnedLiveVisit(trx, req, req.params.serviceId, ['id']));
      } catch (err) {
        if (err && err.status && err.code) return res.status(err.status).json({ error: err.message, code: err.code });
        throw err;
      }
    }

    const RainOut = require('../services/rain-out');
    const result = await RainOut.handOffToCustomer({
      serviceId: req.params.serviceId,
      reasonCode: req.body?.reasonCode,
      initiatedBy: 'admin',
      // Stamps sms_log.admin_user_id on the text.
      actorUserId: req.technicianId,
      requireAssignedTechnicianId: req.techRole !== 'admin' ? req.technicianId : null,
      // An authenticated dispatch click: the text is exempt from the send window.
      operatorInitiated: true,
    });
    if (!result.ok) {
      // Every refusal wrote nothing. 409 = the visit's state, not the request.
      const refused = RainOut.pickRefusalResponse(result.reason);
      return res.status(refused.status).json(refused.body);
    }

    // The board update and one route-quality flush for both days, as above.
    // No reminder sync: the hand-off pre-closed the visit's reminder itself.
    // Best-effort: the hand-off already committed.
    const qualityDates = new Set(result.qualityDates);
    try {
      await emitDispatchJobUpdate({ jobId: req.params.serviceId, actorId: req.technicianId, qualityDates });
    } catch (err) {
      logger.error(`[dispatch] customer-pick board broadcast failed for ${req.params.serviceId}: ${err.message}`);
    }
    try {
      await flushDispatchQualityDates(qualityDates);
    } catch (err) {
      logger.error(`[dispatch] customer-pick route quality refresh failed: ${err.message}`);
    }

    logger.info(`[admin-dispatch] customer-pick service=${req.params.serviceId} actor=${req.technicianId} due=${result.dueDate} texted=${result.textSent}`);
    return res.json(result);
  } catch (err) { next(err); }
});

// ── 1-tap Post-Rain Route Mover (GATE_RAINOUT_BATCH_MOVER, admin-only) ─────
const rainoutBatchMoverGate = (req, res, next) => (
  require('../services/scheduling/rain-outdoor-hold').isOutdoorHoldGateLive()
    ? next()
    : res.status(404).json({ enabled: false })
);

// POST /api/admin/dispatch/rain-out/batch-preview
// Zero Google Maps spend: previews movable outdoor stops, kept indoor/afternoon
// stops, pre-split reminders-off Office Call List, and per-stop Pick-Link eligibility.
router.post('/rain-out/batch-preview', requireAdmin, rainoutBatchMoverGate, async (req, res, next) => {
  try {
    const { date, technicianId, block, reasonCode } = req.body || {};
    const RainOutBatch = require('../services/rain-out-batch');
    const result = await RainOutBatch.previewBatchRainOut({
      date,
      technicianId: technicianId || null,
      block: block || 'morning',
      reasonCode: reasonCode || 'weather_rain',
    });
    if (!result.ok) {
      return res.status(400).json({ error: result.reason, code: result.reason });
    }
    return res.json({ enabled: true, ...result });
  } catch (err) { next(err); }
});

const BATCH_COMMIT_BAD_REASONS = new Set([
  'bad_date', 'past_date', 'date_too_far', 'bad_reason', 'bad_block', 'batch_key_required', 'pick_link_requires_notify',
]);

const BATCH_SKIP_REMINDER_REASONS = new Set([
  'slot_changed',
  'status_changed',
  'service_missing',
  'recipient_recheck_failed',
  'notice_reconcile_failed',
  'lease_lost',
]);

function batchItemExpectSchedule(item) {
  const cleanDate = dateOnlyString(item?.newDate);
  if (!cleanDate) return null;
  const start = item?.newWindow?.start ? String(item.newWindow.start).slice(0, 5) : null;
  return { date: cleanDate, windowStart: start };
}

function shouldSkipBatchReminderEffects(item) {
  return item.skipReminderEffects === true
    || item.deduplicatedNotice === true
    || item.leaseLost === true
    || BATCH_SKIP_REMINDER_REASONS.has(item.smsReason);
}

async function syncBatchMovedItemReminders(item, { syncReminder, markNotified }) {
  const expectSchedule = batchItemExpectSchedule(item);
  const guardOpt = expectSchedule ? { expectSchedule } : {};
  if (item.incomplete) {
    await syncReminder(item.id, item.newDate, item.newWindow, {
      willNotify: false, preserveMoveHold: true, ...guardOpt,
    });
    return;
  }
  let syncOutcome = item.reminderSynced === true ? true : null;
  if (syncOutcome !== true) {
    syncOutcome = await syncReminder(item.id, item.newDate, item.newWindow, {
      willNotify: item.smsSent === true,
      ...guardOpt,
    });
  }
  if (item.smsSent === true && syncOutcome !== 'stale') {
    await markNotified(item.id, guardOpt);
  }
}

async function broadcastBatchItemUpdates(item, { actorId, qualityDates, emitUpdate }) {
  const ids = [...new Set([item.id, ...(Array.isArray(item.carriedIds) ? item.carriedIds : [])].filter(Boolean))];
  for (const jobId of ids) {
    try {
      await emitUpdate({ jobId, actorId, qualityDates });
    } catch (err) {
      logger.error(`[dispatch] batch rain-out board broadcast failed for ${jobId}: ${err.message}`);
    }
  }
}

async function applyBatchRainOutSideEffects(req, result, deps = {}) {
  const syncReminder = deps.syncRescheduleReminder || syncRescheduleReminder;
  const markNotified = deps.markRescheduleReminderNotified || markRescheduleReminderNotified;
  const emitUpdate = deps.emitDispatchJobUpdate || emitDispatchJobUpdate;
  const flushQuality = deps.flushDispatchQualityDates || flushDispatchQualityDates;
  const qualityDates = new Set(result.qualityDates || []);
  for (const item of result.results || []) {
    if (!item.ok || item.skippedIdempotent || item.alreadyMoved || shouldSkipBatchReminderEffects(item)) continue;
    if (item.mode === 'moved' && item.newDate && item.newWindow) {
      await syncBatchMovedItemReminders(item, { syncReminder, markNotified });
    }
    if (item.boardBroadcastBySeriesEffects === true) continue;
    await broadcastBatchItemUpdates(item, { actorId: req.technicianId, qualityDates, emitUpdate });
  }
  try {
    await flushQuality(qualityDates);
  } catch (err) {
    logger.error(`[dispatch] batch rain-out route quality refresh failed: ${err.message}`);
  }
}

// POST /api/admin/dispatch/rain-out/batch-commit
// Commits approved batch moves with strict non-overlap, pre-split reminders-off
// Call List, 07:30 ET text hold, idempotent batchKey, and optional outdoor self-book hold.
router.post('/rain-out/batch-commit', requireAdmin, rainoutBatchMoverGate, async (req, res, next) => {
  try {
    const body = req.body || {};
    const RainOutBatch = require('../services/rain-out-batch');
    const result = await RainOutBatch.commitBatchRainOut({
      date: body.date,
      technicianId: body.technicianId || null,
      block: body.block || 'morning',
      reasonCode: body.reasonCode || 'weather_rain',
      batchKey: body.batchKey,
      moves: Array.isArray(body.moves) ? body.moves : [],
      sendPickLinkIds: Array.isArray(body.sendPickLinkIds) ? body.sendPickLinkIds : [],
      notifyCustomer: body.notifyCustomer !== false,
      pauseOutdoorSelfBook: body.pauseOutdoorSelfBook === true,
      actorUserId: req.technicianId || null,
    });
    if (!result.ok && BATCH_COMMIT_BAD_REASONS.has(result.reason)) {
      return res.status(400).json({ error: result.reason, code: result.reason });
    }
    await applyBatchRainOutSideEffects(req, result);
    logger.info(
      `[admin-dispatch] rain-out-batch date=${body.date} actor=${req.technicianId} batch=${body.batchKey} ` +
      `moved=${result.movedCount} pick=${result.pickHandoffCount} deferredSms=${result.deferredSmsCount} callList=${result.callListCount}`
    );
    return res.json({ enabled: true, ...result });
  } catch (err) { next(err); }
});

// POST /api/admin/dispatch/rain-out/outdoor-hold/clear
router.post('/rain-out/outdoor-hold/clear', requireAdmin, rainoutBatchMoverGate, async (req, res, next) => {
  try {
    const { date, technicianId, batchKey } = req.body || {};
    if (date && !require('../utils/date-only').validDateOnly(String(date))) {
      return res.status(400).json({ error: 'bad_date', code: 'bad_date' });
    }
    const { clearOutdoorHold } = require('../services/scheduling/rain-outdoor-hold');
    const cleared = await clearOutdoorHold({ date: date || null, technicianId: technicianId || null, batchKey: batchKey || null });
    return res.json({ enabled: true, ...cleared });
  } catch (err) { next(err); }
});

// Post-commit effects of a COMMITTED series move, shared by every staff
// surface that lands one (dispatch drag, edit modal, a choke-point delegation
// from a single-visit call): the schedule_conflict card for occurrences that
// went windowless, each occurrence's reminder sync with its guard snapshot
// captured IMMEDIATELY after (an awaited board broadcast between a sync and
// its capture would capture a concurrent dispatcher's newer reschedule as
// "ours" and a later SMS failure would re-arm against it — double-texting
// the customer), board broadcasts only after every sync→capture pair, then
// ONE appointment_series_rescheduled text.
//
// Idempotency (series_moves row, rebooker.rescheduleSeries): ONE pass holds a
// short lease on the row (effects_lease_until) while it runs; each effect
// runs only when its completion marker (conflict_card_at /
// reminders_synced_at / notified_at) is still NULL and stamps it AFTER
// landing. A replayed operation (same operation_key), a retried pass, or a
// second concurrent pass therefore never double-cards or double-texts; a
// pass that dies mid-way leaves an expired lease + unfinished markers, so
// the next retry finishes exactly the incomplete effects. The lease carries
// an owner token: stamps and the release are fenced on it, so a pass that
// outlives its lease can neither stamp over nor release a successor's. The
// one remaining window is provider-send → notified_at stamp (at-least-once
// by design).
// `notify` is explicit and suppresses ONLY the immediate customer text —
// reminder re-sync, tracker refresh and board broadcasts always run.
const SERIES_EFFECTS_LEASE_MS = 5 * 60 * 1000;
// What this series notice IS, decided once: which template renders it, the
// message type it is recorded under, and whether it carries a promised slot.
// Separated from applySeriesMoveEffects, which is far over the complexity
// budget and must not grow with it (codex P2 round 13).
//
// The message type is the REAL template identity: a placement confirmation
// tells the customer their later commitments are unchanged until staff
// review, so it must not read downstream as the series-move confirmation
// that supersedes every sibling's promised window. And rendered_slot_ms is
// recorded ONLY when the text actually quoted an arrival range — with a
// windowless anchor the copy omits window_text, while rescheduleReminderTime
// would default the missing start to 08:00, recording a promised time the
// customer was never given for the no-show detector to alert against (both
// codex P1, PR #4403 round 12).
function seriesNoticeIdentity({ result, newDate, startForText }) {
  const placement = result.futurePlacementDays === 3;
  const renderedSlotMs = startForText
    ? parseETDateTime(rescheduleReminderTime(String(newDate).split('T')[0], { start: startForText })).getTime()
    : null;
  return {
    templateKey: placement ? 'appointment_recurring_placement_confirmed' : 'appointment_series_rescheduled',
    messageType: placement ? 'appointment_recurring_placement_confirmed' : 'reschedule_series_confirmation',
    slotMeta: renderedSlotMs ? { rendered_slot_ms: renderedSlotMs } : {},
  };
}

// GATE_DAY_ONLY_PROMISE part B2: may this series notice promise only the first date (and say each arrival window comes the
// day before)? The anchor's recorded/inferred intent decides (an office move or a system placement: day only; a time the
// customer picked: its window). The date must change, the quoted start must be more than 24.25 h out, and a date-only move
// (no start) keeps today's copy. Gate off: false, nothing read. Never throws.
async function seriesNoticeDayOnly({ result, serviceId, customerId, newDate, startForText }) {
  if (!startForText) return false;
  return require('../services/day-only-move-notice').moveNoticeDayOnly({
    serviceId,
    customerId,
    newStartAt: parseETDateTime(rescheduleReminderTime(String(newDate).split('T')[0], { start: startForText })),
    oldDate: result.originalDate,
    newDate: String(newDate).split('T')[0],
  });
}

// The day-only series row's body, or null (then today's row renders). Resets `state` to the window copy when the row fails.
async function renderSeriesDayBody({ state, templateKey, vars, serviceId }) {
  const dayMove = require('../services/day-only-move-notice');
  const { applyGuardedSeriesCopy } = require('../services/save-sms-preview');
  const key = state.dayOnly ? dayMove.seriesDayKey(templateKey) : null;
  const body = key ? await dayMove.renderDayRow(key, vars, { workflow: 'dispatch_series_reschedule', entity_type: 'scheduled_service', entity_id: serviceId }) : null;
  if (state.dayOnly && !body) dayMove.dayFellBack(state, state.keep);
  return body ? applyGuardedSeriesCopy(body, templateKey) : null;
}

function farFutureConflictFeed(dueConflicts, preserved, cardOnly) {
  const { etDateString, addETDays, validCalendarDate } = require('../utils/datetime-et');
  const bellHorizonDate = etDateString(addETDays(new Date(), 30));
  const actionDates = [...dueConflicts.map((c) => c.date), ...(cardOnly ? [] : preserved.map((c) => c.date))];
  const farFutureOnly = actionDates.length > 0 && actionDates.every((d) => validCalendarDate(String(d)) && String(d) > bellHorizonDate);
  return farFutureOnly ? { feed: 'activity' } : {};
}

async function applySeriesMoveEffects({ result, serviceId, newDate, newWindow, notify: notifyArg, actorId, reasonText, qualityDates = null, customerInitiated, customerInitiatedPhone }) {
  const occurrences = Array.isArray(result.rescheduledOccurrences) ? result.rescheduledOccurrences : [];
  // The text is driven by the intent the OPERATION was recorded with
  // (result.notifyRequested — set by the move, carried by a replay, read
  // from the row by the reconciler); the caller's flag only applies to a
  // result that carries none (codex r13 P2: a retry with a different
  // notifyCustomer must not send a text the original move did not ask
  // for, or drop one it did).
  const notify = typeof result.notifyRequested === 'boolean' ? result.notifyRequested : notifyArg;
  const seriesMoveId = result.seriesMoveId || null;
  const preserved = Array.isArray(result.preservedOccurrences) ? result.preservedOccurrences : [];
  const conflicts = occurrences
    .filter((occ) => occ.conflicted)
    .map((occ) => ({ id: occ.id, date: String(occ.date).split('T')[0] }));
  // Advisory overlaps the move accepted (staff surfaces) — same card, same
  // marker: the operator learns about every double-booking the sweep
  // committed, and a dying pass leaves it for the reconciler.
  const overlapDates = Array.isArray(result.overlapDates) ? result.overlapDates.map((d) => String(d).split('T')[0]) : [];
  // Call-created follow-ups the move shifted with the primary: their
  // reminder rows sync (and their boards refresh) with the cadence rows,
  // but they are never texted, closed or re-armed here — nothing covers
  // them but the reminder cron (codex r19 P1).
  const followUps = Array.isArray(result.followUpOccurrences) ? result.followUpOccurrences : [];
  // Grouped-visit partners the move carried (GATE_SERIES_MOVE_CARRIES_VISIT)
  // are the same appointment as their occurrence: the series notice covers
  // them, so their reminders sync, close and re-arm exactly like the
  // occurrences' (owned on the time THIS move recorded). They are never
  // counted, conflicted or quoted by the text, and Quick Move's anchor-only
  // close scope leaves them out like any sibling.
  const carriedPartners = (Array.isArray(result.carriedVisitMembers) ? result.carriedVisitMembers : [])
    .map((k) => ({ id: k.id, date: k.date, windowStart: k.windowStart, windowEnd: k.windowEnd }));
  const reminderOccurrences = [...occurrences, ...carriedPartners];
  const leaseOwner = crypto.randomUUID();
  // Every marker write is fenced on the owner token: only the pass holding
  // the CURRENT lease can stamp or release.
  const ownedRow = (q) => q.where({ id: seriesMoveId, effects_lease_owner: leaseOwner });
  let markers = { conflict_card_at: null, reminders_synced_at: null, notified_at: null };
  if (seriesMoveId) {
    // Lease: NULL or expired → ours. A marker-store failure resolves to
    // running the effects — a possible duplicate beats a silent skip (the
    // same call the guard-snapshot fallback below makes).
    try {
      const leased = await db('series_moves')
        .where({ id: seriesMoveId })
        .where((q) => q.whereNull('effects_lease_until').orWhere('effects_lease_until', '<', db.fn.now()))
        .update({ effects_lease_until: new Date(Date.now() + SERIES_EFFECTS_LEASE_MS), effects_lease_owner: leaseOwner });
      if (Number(leased) === 0) {
        return { notificationSent: false, notificationError: 'effects_in_progress', conflicts, seriesMoveId, inProgress: true };
      }
      markers = (await ownedRow(db('series_moves')).first('conflict_card_at', 'reminders_synced_at', 'notified_at', 'customer_notified', 'status', 'source_surface', 'created_at', 'customer_id', 'anchor_service_id', 'result')) || markers;
    } catch (err) {
      // Without a held lease no marker write can land (they are fenced on
      // the owner), so effects run here would be unrecorded and repeated by
      // the reconciler — and could race a concurrent pass. The committed row
      // IS the durable retry: report retryable and let the reconciler run it.
      logger.warn(`[dispatch] series_moves lease unavailable for ${seriesMoveId} — effects deferred to the reconciler: ${err.message}`);
      return { notificationSent: false, notificationError: 'lease_unavailable', conflicts, seriesMoveId, inProgress: true };
    }
  }
  const stampMarker = async (col, extra = {}) => {
    if (!seriesMoveId) return;
    try {
      const stamped = await ownedRow(db('series_moves')).whereNull(col).update({ [col]: db.fn.now(), ...extra });
      if (Number(stamped) === 0) {
        logger.warn(`[dispatch] series_moves ${col} stamp lost the lease for ${seriesMoveId} — the effect ran past the lease; a successor may repeat it`);
      }
    } catch (err) {
      logger.warn(`[dispatch] series_moves ${col} stamp failed for ${seriesMoveId}: ${err.message}`);
    }
  };
  const releaseLease = async () => {
    if (!seriesMoveId) return;
    try {
      await ownedRow(db('series_moves')).update({ effects_lease_until: null, effects_lease_owner: null });
    } catch (err) {
      logger.warn(`[dispatch] series_moves lease release failed for ${seriesMoveId}: ${err.message}`);
    }
  };

  try {
    // A SUPERSEDED operation (a later move under the same derived key
    // retired it) still owes the operator its conflict card when it died
    // before ringing it: the successor kept those siblings windowless but
    // probed nothing, so it recorded no conflicts of its own. Reminders and
    // the customer text belong to the successor — this pass rings the card
    // for the rows STILL windowless and concludes (codex r10 P1).
    const cardOnly = markers.status === 'superseded';
    let dueConflicts = conflicts;
    if (cardOnly && conflicts.length && !markers.conflict_card_at) {
      const stillWindowless = new Set((await db('scheduled_services')
        .whereIn('id', conflicts.map((c) => c.id))
        .whereNull('window_start')
        .whereNotIn('status', ['cancelled', 'completed', 'skipped', 'no_show'])
        .select('id')).map((r) => String(r.id)));
      dueConflicts = conflicts.filter((c) => stillWindowless.has(String(c.id)));
      if (!dueConflicts.length) await stampMarker('conflict_card_at');
    }
    // Occurrences the rebooker committed WITHOUT a window (their projected
    // window held a seeded placeholder beyond the clash horizon): date and
    // tech are kept; the operator sets a time from dispatch. Those rows often
    // land outside the reloaded week view — surface them in the response AND
    // ring the bell so a series move can't silently leave untimed visits.
    // Ring only for a real conflict (an untimed visit, or a kept appointment
    // that needs a cadence review). A move whose only finding is an accepted
    // overlap rings nothing (owner 2026-10-01: six bells in 72h, every one with
    // no conflicts and no preserved visits); the overlap still rides the move's
    // response, and it is listed in the card below when a real conflict rings one.
    if ((dueConflicts.length || (!cardOnly && preserved.length)) && !markers.conflict_card_at) {
      try {
        const NotificationService = require('../services/notification-service');
        const parts = [];
        if (!cardOnly && preserved.length) parts.push(`${preserved.length} future visit(s) kept existing appointments because of staff locks, reschedule holds, confirmed timing, or visit commitments (${preserved.map((c) => c.date).join(', ')}) — review their cadence in dispatch`);
        if (dueConflicts.length) parts.push(`${dueConflicts.length} future visit(s) landed on already-booked windows and kept their date and technician but have NO time window (${dueConflicts.map((c) => c.date).join(', ')}) — set a time from dispatch`);
        if (!cardOnly && overlapDates.length) parts.push(result.arrivalWindowDates?.length
          ? `${overlapDates.length} occurrence(s) need route review to keep every promised arrival window (${overlapDates.join(', ')}) — check those days' routes`
          : `${overlapDates.length} occurrence(s) now overlap other appointments and were kept on the calendar (${overlapDates.join(', ')}) — check those days' routes`);
        // Deep link: AdminDispatchPage mounts the Schedule tab only with
        // ?tab=schedule (Board is the default); DispatchPageV2 then reads
        // ?date= (opens that day) and ?appointment= (opens that visit's
        // detail sheet). Nothing reads a service id. Land on the earliest
        // affected day, focused on the first untimed conflict when there is one.
        // An untimed conflict outranks earlier preserved/overlap days: it is
        // the visit that still needs a time, so it gets the focus (codex r2).
        const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d));
        // Conflicts strictly more than 30 days out (e.g. next year) go to Activity-only
        // instead of ringing the phone bell now; auto-dispatch/audit.js recurring-no-window
        // surfaces them automatically once they enter the upcoming dispatch window.
        const futureFeedMeta = farFutureConflictFeed(dueConflicts, preserved, cardOnly);
        const focusConflict = [...dueConflicts].filter((c) => isDate(c.date)).sort((a, b) => a.date.localeCompare(b.date))[0] || null;
        const otherDates = cardOnly ? [] : [...overlapDates, ...preserved.map((c) => c.date)].filter(isDate).sort();
        const link = focusConflict
          ? `/admin/dispatch?tab=schedule&date=${focusConflict.date}&appointment=${encodeURIComponent(focusConflict.id)}`
          : otherDates.length ? `/admin/dispatch?tab=schedule&date=${otherDates[0]}` : '/admin/dispatch?tab=schedule';
        const notif = await NotificationService.notifyAdmin(
          'schedule_conflict',
          preserved.length ? 'Recurring move needs a future visit review' : 'Series move left visits without a time window',
          `A series move shifted a recurring plan: ${parts.join('; ')}.`,
          // A card-only pass stores only the conflicts it rings for: the
          // successor owns the preserved and overlap work (admin-alert-relevance.js
          // settles the card by the items it names).
          { bell: true, link, metadata: { scheduledServiceId: serviceId, seriesMoveId, conflicts: dueConflicts,
            overlapDates: cardOnly ? [] : overlapDates, preservedOccurrences: cardOnly ? [] : preserved,
            ...futureFeedMeta } }
        );
        if (!notif?.id) logger.error(`[dispatch] schedule_conflict notification insert FAILED for ${serviceId}: ${JSON.stringify(conflicts)}`);
        else await stampMarker('conflict_card_at');
      } catch (err) {
        logger.error(`[dispatch] schedule_conflict notification failed for ${serviceId}: ${err.message}`);
      }
    }

    // The successor owns preserved commitments and accepted overlaps. With
    // no still-untimed conflict, this superseded operation owes no old card.
    if (cardOnly && !dueConflicts.length && !markers.conflict_card_at) await stampMarker('conflict_card_at');
    // An overlap-only move owes no card (above), but its conflict_count still
    // counts the overlaps: stamp the card marker so the recovery sweep
    // (conflict_count > 0 AND conflict_card_at IS NULL) treats it as finished.
    if (!cardOnly && !dueConflicts.length && !preserved.length && overlapDates.length && !markers.conflict_card_at) await stampMarker('conflict_card_at');
    if (cardOnly) return { notificationSent: false, notificationError: 'superseded', conflicts: dueConflicts, seriesMoveId };
    const seriesReminderGuards = [];
    let seriesGuardSnapshotFailed = false;
    const remindersThisPass = !markers.reminders_synced_at;
    let allRemindersSynced = true;
    // The reminder time THIS move recorded per occurrence — exactly what
    // syncRescheduleReminder stamps. An occurrence rescheduled AGAIN since
    // (the sync reports it stale, or its guard reads another time on a
    // retry pass) belongs to that newer move: its reminder is neither
    // closed under the series notice nor re-armed here — closing would
    // silence the newer schedule's reminders, re-arming would clear flags
    // the newer move owns and duplicate its texts (codex r8 P1).
    const recordedReminderTimeById = new Map(reminderOccurrences.map((occurrence) => [
      String(occurrence.id),
      parseETDateTime(rescheduleReminderTime(occurrence.date, { start: occurrence.windowStart, end: occurrence.windowEnd })).getTime(),
    ]));
    const staleOccurrenceIds = new Set();
    const ownsRecordedTime = (guard) => {
      const recorded = recordedReminderTimeById.get(String(guard.scheduledServiceId));
      const at = new Date(guard.appointmentTime).getTime();
      return recorded !== undefined && Number.isFinite(at) && at === recorded;
    };
    // Keeps the guards still on this move's time; a guard on another time
    // marks its occurrence stale. The failure marker passes through as-is.
    const ownedGuards = (guards) => {
      if (!Array.isArray(guards)) return guards;
      const owned = [];
      for (const guard of guards) {
        if (ownsRecordedTime(guard)) owned.push(guard);
        else staleOccurrenceIds.add(String(guard.scheduledServiceId));
      }
      return owned;
    };
    // Close/re-arm scope: owned occurrences that HAVE a window. A conflicted
    // (windowless) landing, or any windowless row, carries a placeholder
    // reminder the DB sync trigger holds preclosed (windows_preclosed);
    // closing it through markRescheduleNoticeSent would recompute flags
    // from the synthetic 08:00 time, and re-arming it would clear the held
    // flags — either way a reminder for a window nobody set (hook r20 P1).
    // The sync itself still runs for them (handleReschedule keeps the
    // marker carve-out); only the close and the re-arm skip them.
    const ownedOccurrences = () => reminderOccurrences.filter((occurrence) => !staleOccurrenceIds.has(String(occurrence.id))
      && occurrence.conflicted !== true && !!occurrence.windowStart);
    if (remindersThisPass) {
      for (const occurrence of reminderOccurrences) {
        // expectSchedule: the reminder moves only if the visit still sits on
        // the slot THIS move recorded — a replayed/retried pass whose
        // occurrence was rescheduled again in between must not drag its
        // reminder back to the superseded slot.
        const synced = await syncRescheduleReminder(
          occurrence.id,
          occurrence.date,
          { start: occurrence.windowStart, end: occurrence.windowEnd },
          {
            willNotify: notify,
            expectSchedule: {
              date: String(occurrence.date).split('T')[0],
              windowStart: occurrence.windowStart ? String(occurrence.windowStart).slice(0, 5) : null,
            },
          },
        );
        if (synced === 'stale') {
          staleOccurrenceIds.add(String(occurrence.id));
          continue;
        }
        if (!synced) allRemindersSynced = false;
        const occurrenceGuards = await captureReminderGuards(occurrence.id);
        if (Array.isArray(occurrenceGuards)) {
          seriesReminderGuards.push(...ownedGuards(occurrenceGuards));
        } else {
          // Per-occurrence snapshot read failed — degrade the WHOLE set to the
          // unguarded fallback below. rearmRescheduleReminderWindows' failure
          // marker is all-or-nothing; a partially-guarded list would silently
          // skip the re-arm for the failed occurrence, and silence is worse
          // than a possible duplicate.
          seriesGuardSnapshotFailed = true;
        }
      }
      for (const followUp of followUps) {
        const synced = await syncRescheduleReminder(
          followUp.id,
          followUp.date,
          { start: followUp.windowStart, end: followUp.windowEnd },
          { willNotify: false, expectSchedule: { date: String(followUp.date).split('T')[0], windowStart: followUp.windowStart ? String(followUp.windowStart).slice(0, 5) : null } },
        );
        if (!synced) allRemindersSynced = false;
      }
      let allBroadcast = true;
      // A series move broadcasts every future occurrence; one refresh covers
      // all of their dates (codex #4295 r1 P2). A caller that already
      // collected the rebooker's own move dates (codex #4295 r2 P2) hands
      // its Set in so this reuses it instead of flushing twice; a caller
      // with none (the reconciler, replaying an already-committed row) gets
      // its own.
      // A caller that owns the Set flushes it once itself after every series
      // effect has settled — a batch (rain-out, Edit Appointment) must not
      // refresh per series (codex #4295 r3 P2); only a caller with none gets
      // the flush here.
      const ownsFlush = !qualityDates;
      const seriesQualityDates = qualityDates || new Set();
      for (const occurrence of [...reminderOccurrences, ...followUps]) {
        try {
          await emitDispatchJobUpdate({ jobId: occurrence.id, actorId, qualityDates: seriesQualityDates });
        } catch (err) {
          allBroadcast = false;
          logger.error(`[dispatch] series reschedule board broadcast failed for ${occurrence.id}: ${err.message}`);
        }
      }
      if (ownsFlush) {
        try {
          await flushDispatchQualityDates(seriesQualityDates);
        } catch (err) {
          logger.error(`[dispatch] series reschedule route quality refresh failed: ${err.message}`);
        }
      }
      // Completion means EVERY occurrence's reminder synced AND every board
      // broadcast went out — a swallowed failure of either leaves the marker
      // unstamped so the next pass re-runs both (the sync is idempotent for
      // already-synced rows; a re-emit is harmless).
      if (allRemindersSynced && allBroadcast) await stampMarker('reminders_synced_at');
      else logger.warn(`[dispatch] series move ${seriesMoveId || serviceId}: reminder sync or board broadcast incomplete — reminders_synced_at left unstamped for retry`);
    }

    // GATE_SERIES_MOVE_TEXT_COALESCE (owner 2026-10-06): a staff move's text
    // waits for a newer move of the same series. `text.send` is whether this
    // pass may text now (a held or superseded text is not sent, and a
    // superseded one is concluded inside the call); `text.sent` is the
    // initial result, null for a text that is pending or superseded so a
    // staff screen shows no "text failed" notice. Gate off: send = notify.
    const text = await resolveSeriesTextRelease({ notify, seriesMoveId, markers, stampMarker, ownedRow });
    let notificationSent = text.sent;
    let notificationError = null;
    // notified_at = the notification attempt CONCLUDED (sent, or a definitive
    // non-send: no customer, opted out / no eligible recipient, appointment
    // terminal or moved again, anchor superseded); customer_notified says
    // whether a text actually went out. Only transient failures (provider
    // deferral, thrown error) leave it NULL for the reconciler to retry —
    // otherwise a permanent non-send would be re-attempted forever, starve
    // newer rows, and could send a stale notice months later if eligibility
    // ever changed.
    let definitiveNonSend = false;
    // The text and the reminder close are recorded as SEPARATE steps:
    // customer_notified = the series text went out (written before the
    // close is attempted); notified_at = the effect CONCLUDED, close
    // included. markRescheduleNoticeSent swallows its own errors, so a
    // close that fails must leave notified_at NULL for the reconciler to
    // redo the close — and only the close: a row with customer_notified
    // already true never sends again (hook r16 P1).
    const recordCustomerNotified = async () => {
      if (!seriesMoveId) return;
      try {
        const stamped = await ownedRow(db('series_moves')).update({ customer_notified: true });
        if (Number(stamped) === 0) logger.warn(`[dispatch] series_moves customer_notified stamp lost the lease for ${seriesMoveId}`);
      } catch (err) {
        logger.warn(`[dispatch] series_moves customer_notified stamp failed for ${seriesMoveId}: ${err.message}`);
      }
    };
    // Guarded close: each reminder row is closed only if it still carries
    // the state THIS pass synced (or, on a retry pass, the state read just
    // before the close) — a row a concurrent reschedule moved on keeps its
    // own flags.
    // Close scope: every owned occurrence — except for a Quick Move
    // operation, whose text is its OWN anchor-only moved-SMS: the siblings
    // were synced with notifications off and never covered by that text,
    // so a close-only recovery after a failed anchor close must not
    // suppress their still-due reminders (codex r18 P1).
    const closeScope = () => (markers.source_surface === 'quick_move'
      ? ownedOccurrences().filter((occurrence) => String(occurrence.id) === String(serviceId))
      : ownedOccurrences());
    const closeSeriesReminders = async () => {
      const closeGuards = seriesReminderGuards.length && markers.source_surface !== 'quick_move'
        ? seriesReminderGuards
        : ownedGuards(await captureReminderGuards(closeScope().map((occurrence) => occurrence.id)));
      const guardsByServiceId = Array.isArray(closeGuards)
        ? Object.fromEntries(closeGuards.map((g) => [g.scheduledServiceId, { appointmentTime: g.appointmentTime, updatedAt: g.updatedAt }]))
        : null;
      // Only the occurrences still on this move's slot close — an id
      // absent from the guard map closes UNGUARDED, so a stale one must
      // leave the list, not just the map — and when a snapshot exists at
      // all, only ids IN it close: a per-occurrence snapshot failure
      // (partial map) must not turn into an unguarded close of that
      // occurrence over a newer reschedule (codex r9 P2). An occurrence
      // with no reminder row has nothing to close anyway.
      const closeIds = closeScope()
        .map((occurrence) => occurrence.id)
        .filter((id) => !guardsByServiceId || Object.prototype.hasOwnProperty.call(guardsByServiceId, id));
      const closed = await markRescheduleReminderNotified(closeIds, guardsByServiceId ? { guardsByServiceId } : {});
      if (!closed) {
        logger.warn(`[dispatch] series move ${seriesMoveId || serviceId}: reminder close failed after the series text — notified_at left unstamped for the reconciler to redo the close`);
        return false;
      }
      await stampMarker('notified_at', { customer_notified: true });
      return true;
    };
    // Quick Move sends its own moved-SMS live and CLAIMS it on the row
    // (notified_at with customer_notified=false, see rain-out); a claim
    // older than the lease horizon is a pass that died before sending —
    // not a concluded non-send — and the recovery text is this pass's
    // series confirmation (codex r14 P1). Other surfaces' notified_at with
    // customer_notified=false is a definitive non-send and stays concluded.
    const staleQuickMoveClaim = markers.source_surface === 'quick_move'
      && markers.customer_notified === false
      && !!markers.notified_at
      && new Date(markers.notified_at).getTime() < Date.now() - SERIES_EFFECTS_LEASE_MS;
    if (text.send && markers.notified_at && !staleQuickMoveClaim) {
      notificationSent = markers.customer_notified === true;
      if (!notificationSent) notificationError = 'notification concluded earlier without a send';
    } else if (text.send && markers.customer_notified === true) {
      // The text went out on an earlier pass that died (or failed) before
      // the close concluded — redo the close only.
      notificationSent = true;
      await closeSeriesReminders();
    } else if (text.send) {
      // Recipient routing, opt-in/opt-out and service-contact delivery come
      // from the shared appointment sender (AppointmentReminders.
      // safeSendAppointment — the same path sendRescheduleNoticeForVisit
      // uses), never a direct customers.phone text: a primary who opted out,
      // has no phone, or routes appointment texts to an authorized service
      // contact gets exactly what the single-visit notice would do.
      const svc = await db('scheduled_services').where({ id: serviceId }).first('customer_id', 'scheduled_date', 'window_start', 'visit_id', 'service_type');
      const customer = svc?.customer_id ? await db('customers').where({ id: svc.customer_id }).first() : null;
      // The text quotes the slot the series move RECORDED for the anchor —
      // date and arrival window. A replayed/retried pass whose anchor was
      // corrected since (another date, or another window on the same date)
      // must not send the obsolete slot; the later move's own notice covers
      // the customer.
      const anchorOcc = occurrences.find((occ) => String(occ.id) === String(serviceId));
      const hm = (t) => (t ? String(t).slice(0, 5) : null);
      const recordedStart = anchorOcc ? hm(anchorOcc.windowStart) : hm(parseRescheduleWindow(newWindow).start);
      const anchorStillOnRecordedSlot = (row) => String(row.scheduled_date instanceof Date ? row.scheduled_date.toISOString() : row.scheduled_date || '').slice(0, 10) === String(newDate).split('T')[0]
        && (!anchorOcc || hm(row.window_start) === recordedStart);
      // A grouped anchor's text quotes its stop's landed start: the anchor
      // must still sit in that visit, and the visit still start there (a
      // partner moved or detached since makes the quoted window obsolete).
      const stopStillOnRecordedStart = async (row) => {
        if (!anchorOcc?.visitWindowStart) return true;
        if (String(row.visit_id || '') !== String(anchorOcc.visitId || '')) return false;
        const visit = await db('service_visits').where({ id: row.visit_id }).first('window_start');
        return !!visit && hm(visit.window_start) === hm(anchorOcc.visitWindowStart);
      };
      if (!customer) {
        notificationError = 'Customer not found';
        definitiveNonSend = true;
      } else if (!anchorStillOnRecordedSlot(svc) || !(await stopStillOnRecordedStart(svc))) {
        notificationError = 'anchor_changed';
        definitiveNonSend = true;
      } else {
        const displayDate = new Date(String(newDate).split('T')[0] + 'T12:00:00')
          .toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'America/New_York' });
        // The anchor's landing window (the caller's, or its own kept window on
        // a date-only move) — window_text quotes the 2-hour arrival promise
        // from that start, never the job-duration block (see sms-time-format).
        // A grouped anchor quotes its STOP's landed start (the earliest member,
        // recorded by the move as visitWindowStart) — the unit mover's rule
        // (visitMove.visitStart, codex #3609 r25 P1).
        const startForText = anchorOcc?.visitWindowStart || anchorOcc?.windowStart || parseRescheduleWindow(newWindow).start;
        const arrivalRange = arrivalWindowRange(startForText);
        const windowText = arrivalRange ? `, ${formatSmsTimeRange(arrivalRange)}` : '';
        // Persist the promised arrival instant the same way the single-visit
        // reschedule path does (appointment-reminders.js's reschedule notice:
        // rendered_slot_ms: newApptTime.getTime()) — without it the no-show
        // detector's promise-evidence predicate (messaging_audit_log rows
        // with purpose='appointment' need rendered_slot_ms IS NOT NULL to
        // count as a scheduling notice) never picks this series notice up,
        // and keeps enforcing the pre-move window after a customer-notified
        // series move (codex P1).
        const notice = seriesNoticeIdentity({ result, newDate, startForText }); notice.slotMeta.staff_action_confirmation = STAFF_REPLY_CLEARING_SERIES_SURFACES.has(markers.source_surface);
        // sendOutcome: the sender reports a DEFERRED send (send window,
        // provider hold) separately from a definitive non-send, and
        // providerAccepted once ANY recipient's handoff succeeded — read in
        // the catch too, because a fan-out can accept one contact and then
        // throw on a later one.
        const sendOutcome = {};
        try {
          const AppointmentReminders = require('../services/appointment-reminders');
          // Visit-aware (app property scope, PR 3): the anchor visit's NON-primary
          // saved property owns notify-primary for the series notice.
          const prefs = await AppointmentReminders.visitPrefsRow(customer.id, serviceId);
          // The placement text names the anchor's service (owner 2026-10-26:
          // a customer with a pest series and a mosquito series read the
          // mosquito placement as her pest visit moving). Same customer-facing
          // label the reminders use; "visit" when the visit has no clean name.
          // The series-moved copy has no {service_name}, so it is not looked up.
          const nameVars = await seriesNoticeNameVars(notice.templateKey, serviceId, svc.service_type);
          const dayState = { dayOnly: await seriesNoticeDayOnly({ result, serviceId, customerId: customer.id, newDate, startForText }), keep: {} };
          notificationSent = await AppointmentReminders.safeSendAppointment(customer, prefs || {}, async (contact) => {
            const firstName = String(contact?.name || '').trim().split(/\s+/)[0] || customer.first_name || 'there';
            const dayBody = await renderSeriesDayBody({
              state: dayState, templateKey: notice.templateKey, serviceId, vars: { first_name: firstName, start_date: displayDate, ...nameVars },
            });
            if (dayBody) return dayBody;
            const rendered = await renderRequiredTemplate(
              notice.templateKey,
              { first_name: firstName, start_date: displayDate, window_text: windowText, ...nameVars },
              { workflow: 'dispatch_series_reschedule', entity_type: 'scheduled_service', entity_id: serviceId },
            );
            return require('../services/save-sms-preview').applyGuardedSeriesCopy(rendered, notice.templateKey);
          }, notice.messageType, 'appointment',
          require('../services/day-only-move-notice').withDayMeta(
            { scheduled_service_id: serviceId, series_move_id: seriesMoveId, reasonText, ...notice.slotMeta }, dayState, notice.slotMeta.rendered_slot_ms,
          ), {
            // Authenticated staff explicitly asked to notify the customer of
            // the series move — exempt from the 8AM-8PM send window like the
            // neighboring rain-out and quick-move actions. Owner rulings
            // 2026-11-02 & 2026-11-27 (resched A): ONLY the live reply handler
            // (`sms-scheduling-act.js`) passes `customerInitiated: true` so the
            // account holder's confirmation sends immediately overnight; delayed
            // reconciler retries pass no flag and stay inside the 8AM-8PM fence
            // so a failed daytime confirmation never texts at night hours later.
            operatorInitiated: STAFF_SERIES_SURFACES.has(markers.source_surface),
            customerInitiated: customerInitiated === true,
            customerInitiatedPhone,
            sendOutcome,
            preDispatchCheck: async () => {
              const row = await db('scheduled_services').where({ id: serviceId }).first('scheduled_date', 'window_start', 'status', 'visit_id');
              if (!row) return { ok: false, code: 'appointment_missing', reason: 'appointment no longer exists' };
              if (['cancelled', 'completed', 'skipped', 'no_show'].includes(String(row.status))) {
                return { ok: false, code: 'appointment_terminal', reason: `appointment is now ${row.status}` };
              }
              return anchorStillOnRecordedSlot(row) && await stopStillOnRecordedStart(row)
                ? { ok: true }
                : { ok: false, code: 'appointment_moved', reason: 'appointment changed again before the series text was sent' };
            },
          });
          if (!notificationSent) {
            notificationError = 'customer was not notified (no eligible recipient, opted out, or the text was blocked)';
            // Only a definitive non-send concludes the effect: a quiet-hours
            // deferral OR a retryable provider failure (Twilio 429/5xx —
            // the sender sets sendOutcome.retryable) leaves notified_at
            // unstamped so the reconciler retries the text (codex r9 P1).
            definitiveNonSend = sendOutcome.lastDeferred !== true && sendOutcome.retryable !== true;
          }
          if (notificationSent) {
            // The send is recorded BEFORE the close is attempted, so a
            // pass that dies or fails between the two is redone as a
            // close-only pass, never as a second text.
            await recordCustomerNotified();
            await closeSeriesReminders();
          }
        } catch (err) {
          notificationError = err.message;
          logger.warn(`[dispatch] Series reschedule committed for ${serviceId}, but SMS notification failed: ${err.message}`);
          if (sendOutcome.providerAccepted === true) {
            // A recipient already accepted the text before the throw: the
            // delivery stands — record it and close, or a retry would send
            // that recipient a duplicate (codex r14 P1).
            notificationSent = true;
            notificationError = null;
            await recordCustomerNotified();
            await closeSeriesReminders();
          }
        }
      }
      if (!notificationSent) {
        // Nothing went out, so the due windows the sync covered above (this
        // pass, or an earlier pass that died before texting) must be handed
        // back to the reminder cron. A retry pass holds no snapshot of the
        // earlier pass's sync, so it reads one NOW — the rows as they stand,
        // kept only where the time is still this move's — and re-arms
        // guarded on that. Fallback scope — a failed guard snapshot — is
        // each owned occurrence's NEW time, recomputed exactly as
        // syncRescheduleReminder stamped it; a possible duplicate beats a
        // customer with neither a confirmation nor a reminder.
        let guardsForRearm = seriesReminderGuards;
        if (seriesGuardSnapshotFailed) {
          guardsForRearm = { failed: true, guards: seriesReminderGuards };
        } else if (!remindersThisPass) {
          const retryGuards = ownedGuards(await captureReminderGuards(ownedOccurrences().map((occurrence) => occurrence.id)));
          guardsForRearm = Array.isArray(retryGuards) ? retryGuards : { failed: true, guards: [] };
        }
        const rearm = await rearmRescheduleReminderWindows(guardsForRearm, ownedOccurrences().map((occurrence) => ({
          scheduledServiceId: occurrence.id,
          appointmentTime: parseETDateTime(rescheduleReminderTime(occurrence.date, { start: occurrence.windowStart, end: occurrence.windowEnd })),
        })));
        // The terminal marker lands only AFTER the compensation, and only
        // when it actually landed: a pass that dies between the two, or a
        // failed re-arm write, leaves the row selectable for the reconciler
        // (re-arm is idempotent) — never covered windows under a concluded
        // non-send (codex r14 P1).
        if (definitiveNonSend && rearm?.ok !== false) await stampMarker('notified_at', { customer_notified: false });
        else if (definitiveNonSend) logger.warn(`[dispatch] series move ${seriesMoveId || serviceId}: reminder re-arm incomplete — notified_at left unstamped for retry`);
      }
    }
    return { notificationSent, notificationError, conflicts, seriesMoveId };
  } finally {
    await releaseLease();
  }
}

// Durable recovery for the post-commit effects: a pass that died after the
// series committed (process exit between the trx and the effects, a webhook
// worker restart) leaves a committed series_moves row with unstamped
// markers. The 15-minute cron calls this to finish exactly the incomplete
// effects of every such row from the operation's own recorded result —
// only for surfaces whose effects run through applySeriesMoveEffects (the
// customer web page and Quick Move keep their own effect paths).
const RECONCILE_SURFACES = ['dispatch_board', 'edit_modal', 'sms_reply', 'customer_web', 'quick_move', 'rain_out_batch', 'call_reschedule', 'call_makeup', 'intelligence_bar'];
// Surfaces whose series text is an authenticated staff action (quiet-hours
// exempt); every customer-driven surface stays inside the send window.
const STAFF_SERIES_SURFACES = new Set(['dispatch_board', 'edit_modal', 'quick_move', 'rain_out_batch']);
const STAFF_REPLY_CLEARING_SERIES_SURFACES = new Set(['dispatch_board', 'edit_modal']);
// Which series_moves rows a reconcile pass selects by surface and age. Default
// (gate off): every reconcile surface older than `olderThanMs`, exactly as
// before. `heldTexts` (GATE_SERIES_MOVE_TEXT_COALESCE) adds staff moves whose
// text still waits once its 3-minute hold has ended, whatever else is
// unfinished on the row (the effects pass retries that too): 'with' = those
// rows OR the normal rule (the quarter-hour tick), 'only' = just those rows
// (the ticks between), up to 5 minutes past the 30-minute cap (older rows
// belong to the normal rule) and retried at most every 2 minutes.
const HELD_TEXT_RETRY_MS = 2 * 60 * 1000;
const HELD_TEXT_CAP_GRACE_MS = 5 * 60 * 1000;
const HELD_TEXT_START_SQL = "COALESCE((result->>'textHoldStartedAt')::timestamptz, created_at)";
function scopeReconcileRows(q, { olderThanMs, heldTexts }) {
  const normal = (c) => c.whereIn('source_surface', RECONCILE_SURFACES)
    .where('created_at', '<', new Date(Date.now() - olderThanMs));
  if (!heldTexts) return normal(q);
  const held = (c) => c.whereIn('source_surface', SERIES_TEXT_COALESCE_SURFACES)
    .where({ status: 'committed', notify_requested: true })
    .whereNull('notified_at')
    // Aged from the post-commit hold start the resolver records, falling
    // back to created_at (transaction start) for a row not stamped yet.
    .whereRaw(`${HELD_TEXT_START_SQL} < ?`, [new Date(Date.now() - SERIES_TEXT_HOLD_MS)])
    // The window runs 5 minutes past the 30-minute cap so a text held by
    // the last pre-cap attempt gets its capped send from this sweep (next
    // retry is 2 minutes later) instead of waiting for the quarter hour.
    .whereRaw(`${HELD_TEXT_START_SQL} > ?`, [new Date(Date.now() - SERIES_TEXT_HELD_WINDOW_MS - HELD_TEXT_CAP_GRACE_MS)])
    .where((r) => r.whereNull('effects_attempted_at').orWhere('effects_attempted_at', '<', new Date(Date.now() - HELD_TEXT_RETRY_MS)));
  return q.where((c) => (heldTexts === 'only' ? held(c) : c.where(normal).orWhere(held)));
}
async function reconcileSeriesMoveEffects({ olderThanMs = 15 * 60 * 1000, limit = 25, heldTexts = null } = {}) {
  // Committed rows with any unfinished effect, plus SUPERSEDED rows that
  // still owe their conflict card (applySeriesMoveEffects runs card-only
  // for those). Ordered by the LAST ATTEMPT (effects_attempted_at, else
  // created_at) and stamped before running, so a class of rows that keeps
  // failing retryably (a destination Twilio keeps 5xx-ing) rotates to the
  // back and can never monopolize the fixed batch (codex r10 P2).
  const rows = await db('series_moves')
    .modify(scopeReconcileRows, { olderThanMs, heldTexts })
    .where((q) => q
      .where((c) => c.where({ status: 'committed' }).where((u) => u
        .whereNull('reminders_synced_at')
        .orWhere((q2) => q2.where('notify_requested', true).whereNull('notified_at'))
        .orWhere((q3) => q3.where('conflict_count', '>', 0).whereNull('conflict_card_at'))
        // Rewound rows whose tech pointer release never completed.
        .orWhere((q4) => q4.whereNull('cleanup_done_at').whereRaw("jsonb_array_length(COALESCE(result->'rewoundIds', '[]'::jsonb)) > 0"))
        // A Quick Move text claimed by a pass that died before sending.
        .orWhere((q5) => q5.where({ source_surface: 'quick_move', notify_requested: true, customer_notified: false })
          .where('notified_at', '<', new Date(Date.now() - SERIES_EFFECTS_LEASE_MS)))))
      .orWhere((s) => s.where({ status: 'superseded' }).where((d) => d
        .where((cc) => cc.where('conflict_count', '>', 0).whereNull('conflict_card_at'))
        // Cleanup debt survives supersession (codex r16 P1).
        .orWhere((cl) => cl.whereNull('cleanup_done_at').whereRaw("jsonb_array_length(COALESCE(result->'rewoundIds', '[]'::jsonb)) > 0")))))
    .orderByRaw('COALESCE(effects_attempted_at, created_at) asc')
    .limit(limit)
    .select('id', 'anchor_service_id', 'customer_id', 'new_date', 'result', 'rows', 'notify_requested', 'status', 'cleanup_done_at', 'conflict_count', 'conflict_card_at');
  if (rows.length) {
    try {
      await db('series_moves').whereIn('id', rows.map((r) => r.id)).update({ effects_attempted_at: db.fn.now() });
    } catch (err) {
      logger.warn(`[dispatch] series move effects attempt stamp failed: ${err.message}`);
    }
  }
  let finished = 0;
  for (const row of rows) {
    const stored = row.result && typeof row.result === 'object' ? row.result : null;
    if (!stored) continue;
    try {
      // A pass that died between the commit and the rebooker's post-commit
      // loop left rewound techs pinned / trackers stale — the same
      // idempotent cleanup an operation_key replay runs (codex r10 P1),
      // owed by committed AND superseded rows alike (codex r16 P1).
      if (!row.cleanup_done_at && Array.isArray(stored.rewoundIds) && stored.rewoundIds.length) {
        await require('../services/rebooker').replaySeriesMoveCleanup(row);
      }
      // A superseded row selected for cleanup debt alone owes no card pass.
      if (row.status === 'superseded' && !(Number(row.conflict_count) > 0 && !row.conflict_card_at)) { finished += 1; continue; }
      const out = await applySeriesMoveEffects({
        result: { ...stored, seriesMoveId: row.id },
        serviceId: row.anchor_service_id,
        newDate: row.new_date instanceof Date ? row.new_date.toISOString().slice(0, 10) : String(row.new_date).slice(0, 10),
        newWindow: null,
        notify: row.notify_requested === true,
        actorId: null,
        reasonText: null,
      });
      if (!out.inProgress) finished += 1;
    } catch (err) {
      logger.error(`[dispatch] series move effects reconcile failed for ${row.id}: ${err.message}`);
    }
  }
  return { candidates: rows.length, finished };
}

// GET /api/admin/dispatch/:serviceId/series-move-preview?newDate=YYYY-MM-DD
// The server contract a surface renders before a collective move ("Move
// visit + N future visits") — counts come from the rebooker's own sibling
// selection and projector, never from the client.
router.get('/:serviceId/series-move-preview', async (req, res, next) => {
  try {
    const newDate = validScheduleDate(req.query.newDate);
    if (!newDate) return res.status(400).json({ error: 'newDate must be a valid upcoming YYYY-MM-DD date' });
    const preview = await SmartRebooker.previewSeriesMove(req.params.serviceId, newDate);
    // A lawn rounds one-off (size rule) is a single move: nothing to disclose.
    res.json({ ...preview, enabled: collectiveMoveGateOn() && preview.oneOff !== true });
  } catch (err) {
    if (err?.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// POST /api/admin/dispatch/:serviceId/reschedule
// A reschedule to a date already in the past is always a mistake (a
// week-off click in the calendar UI) — and the customer notice would
// announce that impossible date verbatim (2026-08-13: a customer was
// texted "now set for Friday, August 7" six days after Aug 7). Fail
// closed via the canonical validScheduleDate (rejects malformed,
// impossible-calendar, and past-ET dates in one place — no divergent
// date mechanism, no raw PG cast 500 on 2099-99-99); same-day moves
// stay allowed. Returns an operator-facing error string, or null.
function pastRescheduleDateError(newDate) {
  if (validScheduleDate(newDate)) return null;
  const newDateStr = String(newDate || '').split('T')[0];
  return `That date (${newDateStr}) isn't a valid upcoming date — pick a current or future date.`;
}

// The staff single-visit move (everything POST /:serviceId/reschedule does
// outside scope 'series'): technician reassignment, window resolution and
// CAS pins, the shown-stop fence, the collective-move disclosure contract,
// the rebooker call, reminder sync, board broadcasts and the one customer
// notice. One function so a second staff surface runs the same move instead
// of a copy of it. Answers { status, body } for the caller to send; refusals
// the rebooker throws carry statusCode as before. Three stages, so a
// caller that must refuse before its own writes can plan first.
const moveReply = (status, body) => ({ status, body });
// Plan step: an explicit technicianId (admin only) is validated and rides the
// move. Answers a refusal, or null.
async function planMoveTechnician({ serviceId, body, actor, rescheduleOptions }) {
  if (!Object.prototype.hasOwnProperty.call(body || {}, 'technicianId')) return null;
  if (actor.techRole !== 'admin') return moveReply(403, { error: 'Admin access required' });
  const rawTechId = body.technicianId;
  if (rawTechId !== null && typeof rawTechId !== 'string') {
    return moveReply(400, { error: 'technicianId must be a UUID string or null' });
  }
  const newTechId = rawTechId || null;
  const job = await db('scheduled_services').where({ id: serviceId }).first();
  if (!job) return moveReply(404, { error: 'Service not found' });
  if (['completed', 'cancelled', 'skipped'].includes(job.status)) {
    return moveReply(409, { error: `Cannot reassign a ${job.status} job` });
  }
  if (newTechId) {
    const tech = await db('technicians').where({ id: newTechId }).first();
    if (!tech) return moveReply(400, { error: 'Unknown technician' });
    if (!tech.active) return moveReply(400, { error: 'Technician is inactive' });
  }
  rescheduleOptions.technicianId = newTechId;
  return null;
}

// Edit appointment's "move all of them together" names the stop the
// operator was shown ({ id, memberIds, liveCount } from the schedule
// payload's visit summary). The unit mover checks it against the locked
// membership, and visit_id rides the CAS, so a service that joined, left
// or was separated since is refused instead of changing what moves.
// Answers a refusal, or null.
function planShownStop(expectVisit, rescheduleOptions) {
  if (expectVisit == null) return null;
  const validExpectVisit = typeof expectVisit === 'object' && !Array.isArray(expectVisit)
    && typeof expectVisit.id === 'string' && expectVisit.id
    && Array.isArray(expectVisit.memberIds) && expectVisit.memberIds.length > 0
    && expectVisit.memberIds.every((id) => typeof id === 'string' && id)
    && (expectVisit.liveCount == null || Number.isInteger(expectVisit.liveCount))
    && (expectVisit.liveMemberIds == null || (Array.isArray(expectVisit.liveMemberIds)
      && expectVisit.liveMemberIds.every((id) => typeof id === 'string' && id)));
  if (!validExpectVisit) return moveReply(400, { error: 'expectVisit must be { id, memberIds, liveCount, liveMemberIds }' });
  rescheduleOptions.expect = { ...(rescheduleOptions.expect || {}), visit_id: expectVisit.id };
  rescheduleOptions.expectGroupedVisit = true;
  rescheduleOptions.expectVisitMembership = {
    id: expectVisit.id,
    memberIds: expectVisit.memberIds,
    liveCount: expectVisit.liveCount == null ? null : expectVisit.liveCount,
    ...(Array.isArray(expectVisit.liveMemberIds) ? { liveMemberIds: expectVisit.liveMemberIds } : {}),
  };
  return null;
}

// Plan step: an UNGROUPED recurring anchor whose date changes widens to its
// series under the collective gate, so the request must carry the operator's
// acknowledgement of the previewed occurrence set. Answers a refusal, or null.
async function requireSeriesMoveAck({ serviceId, newDate, body, actor, rescheduleOptions }) {
  const preview = await Promise.resolve().then(() => SmartRebooker.previewSeriesMove(serviceId, newDate)).catch(() => null);
  // Size rule (lawn_rounds_9 one-off): this move shifts nothing, so no acknowledgement is owed.
  if (preview?.oneOff) {
    // The rebooker judges the same decision on the row it moves and refuses (SCOPE_CHANGED) if the plan changed since.
    rescheduleOptions.expectScope = 'single';
    return null;
  }
  // A REAL series move is the office's, or a technician's while GATE_TECH_MOVE_SERIES is on. (A one-off above never reaches the series, so a technician's own
  // one-off takes the ordinary technician-authorized single path.)
  // Blast-radius: under this gate, a date-changing move on an
  // ungrouped recurring anchor widens to every future occurrence
  // exactly like an explicit scope='series' request — a technician
  // sending scope='this_only' must not reach that widening by
  // acknowledging the preview (codex-review P0: seriesAck/seriesAckIds
  // was the one path this route's admin-only series check missed).
  if (!techSeries.mayMoveSeries(actor)) {
    return moveReply(403, { error: 'Admin access required for this action', code: 'admin_required' });
  }
  // Bound to the previewed OCCURRENCE SET (seriesAckIds), never a count.
  const ids = Array.isArray(body.seriesAckIds) ? body.seriesAckIds.map(String) : null;
  const have = preview && Array.isArray(preview.occurrenceIds) ? new Set(preview.occurrenceIds.map(String)) : null;
  const acked = body.seriesAck === true && ids && have && ids.length === have.size && ids.every((id) => have.has(id));
  if (!acked) {
    const changed = body.seriesAck === true && ids && have;
    return moveReply(409, {
      error: changed
        ? `The recurring plan changed since the preview — it now moves ${Math.max((preview?.movableCount || 1) - 1, 0)} later visit(s) (a different set). Review the refreshed preview and confirm again.`
        : `This visit is part of a recurring plan — with collective moves on, its ${preview?.movableCount ? preview.movableCount - 1 : 'future'} later visit(s) move with it. Use Reschedule series, or confirm the series move.`,
      code: 'COLLECTIVE_MOVE_ACK_REQUIRED',
      preview,
    });
  }
  rescheduleOptions.expectOccurrenceIds = preview.occurrenceIds.map(String);
  Object.assign(rescheduleOptions, techSeries.seriesFence(actor, rescheduleOptions.expect));
  rescheduleOptions.expectScope = 'series';
  return null;
}

// Disclosure contract (PR2 wires it): the collective choke point would
// widen this singular move to the whole series. A surface that sent
// `scope: 'this_only'` without `seriesAck: true` has not shown the
// operator what moves — refuse with the preview counts so it can, and
// re-submit with the ack (or `scope: 'series'`, which is the explicit
// "Reschedule series" choice). Gate off: unchanged single-visit move.
// The ack is bound to the previewed set (`seriesAckCount` = the
// movableCount shown): a plan that changed since is refused with a
// refreshed preview, and the count is enforced again inside the series
// transaction (codex r18 P2).
// Answers a refusal, or null.
// A caller's own snapshot of the visit (`expect`, e.g. the re-service fold's lookup) joins the rebooker's write fence LAST,
// after every pin the planner set, so the caller's picture wins. No `expect`: nothing changes.
function mergeCallerExpect(rescheduleOptions, expect) {
  if (expect) rescheduleOptions.expect = { ...(rescheduleOptions.expect || {}), ...expect };
}

async function planCollectiveDisclosure({ serviceId, newDate, observedForMove, body, actor, rescheduleOptions, seriesPolicy }) {
  // `seriesPolicy: 'single'` is for a caller that governs its own scope (the re-service fold moves one plan visit and leaves
  // the plan alone, owner 2026-11-17): the rebooker never widens this move to the series, so no acknowledgement is owed.
  // Every other caller passes nothing and gets the contract below exactly as before.
  if (seriesPolicy === 'single') {
    rescheduleOptions.seriesPolicy = 'single';
    return null;
  }
  if (!collectiveMoveGateOn()) return null;
  // The observed anchor (read above, or by the resolution) answers the
  // recurrence + date questions — one read, one snapshot.
  const job = observedForMove.is_recurring !== undefined && observedForMove.visit_id !== undefined
    ? observedForMove
    : await db('scheduled_services').where({ id: serviceId }).first('is_recurring', 'scheduled_date', 'visit_id');
  const jobDate = job?.scheduled_date instanceof Date ? job.scheduled_date.toISOString().slice(0, 10) : String(job?.scheduled_date || '').slice(0, 10);
  // Grouped = at least two LIVE members (the unit mover's own rule —
  // local audit r30): a visit_id whose other member is terminal is an
  // ungrouped anchor and keeps the disclosure contract below. A member
  // joining after this count re-enters the unit mover without a series
  // policy and is refused there (VISIT_SERIES_MOVE_UNSUPPORTED); a
  // detach is caught by the visit_id pinned in the CAS.
  const groupedLive = job?.visit_id
    ? (await require('../services/visit-groups').openMembers(db, job.visit_id)).length >= 2
    : false;
  if (job?.is_recurring === true && jobDate !== String(newDate).split('T')[0] && groupedLive) {
    // A GROUPED recurring anchor is never widened to its series from
    // this surface (scope ruling, codex #3609 r3; local audit r26): the
    // unit mover refuses the widening (VISIT_SERIES_MOVE_UNSUPPORTED)
    // and points at "move this visit only" — this is that path. The
    // whole stop moves as one visit, the series stays where it is, so
    // no series acknowledgement is owed. "Reschedule series" (scope
    // 'series') keeps its own refusal for grouped anchors.
    rescheduleOptions.seriesPolicy = 'single';
    // The grouped assumption itself is fenced (local gate r44): if the
    // unit mover's locked plan finds the visit solo (a sibling went
    // terminal since this count), the rebooker surfaces CHANGED instead
    // of moving the occurrence single-row without the acknowledgement.
    rescheduleOptions.expectGroupedVisit = true;
    // The observed membership rides in the rebooker's CAS (codex r24 P1):
    // an anchor detached from its visit between this read and the move
    // would otherwise reach the rebooker ungrouped WITH seriesPolicy
    // 'single' and move alone without the acknowledgement this route
    // still requires for ungrouped anchors — it now misses the CAS
    // (409, re-submit) instead.
    rescheduleOptions.expect = { ...(rescheduleOptions.expect || {}), visit_id: job.visit_id };
  } else if (job?.is_recurring === true && jobDate !== String(newDate).split('T')[0]) {
    return requireSeriesMoveAck({ serviceId, newDate, body, actor, rescheduleOptions });
  }
  return null;
}

// Stage 1 — everything decided BEFORE the move: technician validation, the
// window the rebooker will persist with its CAS pins, the shown-stop fence
// and the collective-move disclosure contract. Nothing is written. Answers a
// refusal ({ status, body }) or the plan the move runs on.
// `keepSlot` (Edit appointment's technician-only change on a shared stop):
// the stop stays on its date and window and only changes technician, so the
// stored window is not re-validated against today's creation rules (an
// existing off-hour stop can still be reassigned, as a same-slot edit can)
// and every service keeps its status (a pending one is not confirmed by a
// reassignment). The reminder sync still runs, as for any silent move: it
// releases the unit mover's reminder hold and keeps a pending creation
// confirmation pending.
async function planVisitMoveForStaff({ serviceId, newDate, newWindow, notifyCustomer, operationKey, body, actor, sourceSurface = 'dispatch_board', keepSlot = false, seriesPolicy, allowLive, expect }) {
  // Staff-initiated reschedules may override live lifecycle states
  // (en_route / on_site) — rain starts mid-route, or the customer calls
  // to push the visit while the tech is already there. The rebooker
  // rewinds the tracker lifecycle and frees the tech. Terminal states
  // (completed / cancelled / skipped) still 409. The customer-SMS
  // self-serve path (reschedule-sms.js) does NOT get this override.
  // Shared by every quality refresh below (the rebooker's own move dates,
  // the primary job's board broadcast, and any grouped sibling) so one
  // flush covers the whole request instead of the rebooker running its
  // own repair/measurement pass and emitDispatchJobUpdate running another
  // right after it (codex #4295 r2 P2).
  const qualityDates = new Set();
  const rescheduleOptions = { allowLive: allowLive !== false, actorId: actor.technicianId || null, qualityDates };
  const technicianRefusal = await planMoveTechnician({ serviceId, body, actor, rescheduleOptions });
  if (technicianRefusal) return technicianRefusal;
  // The window the rebooker will persist, resolved against the CURRENT
  // row (date-only moves validate the stored window; a start-only window
  // gets its end derived from the row's own duration — which also covers
  // the RescheduleModal's deriveWindowFromCurrentVisit opt-in).
  const observedForMove = {};
  const effectiveWindow = keepSlot ? null : await resolveRescheduleWindow(serviceId, newWindow, observedForMove);
  await ensureObservedAnchor(serviceId, observedForMove);
  // Pin the fields that resolution derived from into the rebooker's CAS.
  const movePin = rescheduleExpectPredicate(observedForMove);
  if (movePin) rescheduleOptions.expect = { ...(rescheduleOptions.expect || {}), ...movePin };
  // codex-review P1: the ownership check above reads a snapshot; without
  // pinning it, a reassignment landing between that read and this write
  // has no effect on the write itself, so the FORMER technician's move
  // still commits (and still notifies the customer). Extend the rebooker's
  // OWN atomic write predicate (options.expect merges straight into the
  // UPDATE's WHERE) with the authenticated technician id — a concurrent
  // reassignment then makes the write miss and surfaces the existing
  // concurrent-change 409, the same fence every other CAS field here gets.
  // Admin requests stay unscoped (an admin's own /reschedule with
  // technicianId reassigns the row on purpose).
  if (actor.techRole !== 'admin') {
    rescheduleOptions.expect = { ...(rescheduleOptions.expect || {}), technician_id: actor.technicianId };
  }
  // Staff surface: occupancy clashes commit with a warning instead of
  // 409ing (owner ruling 2026-08-25 — see rebooker.overlapAdvisory).
  rescheduleOptions.overlapAdvisory = true;
  rescheduleOptions.adminWindowRules = !keepSlot;
  // Save road buy: an ADMIN's move buys the Google road times its check
  // and route number read, before the rebooker's transaction (the staff user
  // pays). A technician never buys: no spender, no purchase.
  if (actor.techRole === 'admin' && actor.technicianId) rescheduleOptions.roadSpender = actor.technicianId;
  // ...and a service already under way (en route / on site) is not rewound:
  // a move may override a live visit, a reassignment may not.
  if (keepSlot) Object.assign(rescheduleOptions, { keepStatus: true, allowLive: false });
  rescheduleOptions.sourceSurface = sourceSurface;
  // GATE_DAY_ONLY_PROMISE part B2/B3: the office's "customer asked for this time" (or day only) for the new slot. The rebooker writes it
  // in the same UPDATE that moves each visit (per member of a grouped stop), so it belongs to this move alone.
  Object.assign(rescheduleOptions, moveLockOptions(body, actor.techRole));
  rescheduleOptions.notifyRequested = notifyCustomer !== false;
  if (operationKey) rescheduleOptions.operationKey = operationKey;
  const expectVisit = body.expectVisit;
  const shownStopRefusal = planShownStop(expectVisit, rescheduleOptions);
  if (shownStopRefusal) return shownStopRefusal;
  const disclosureRefusal = await planCollectiveDisclosure({ serviceId, newDate, observedForMove, body, actor, rescheduleOptions, seriesPolicy });
  if (disclosureRefusal) return disclosureRefusal;
  mergeCallerExpect(rescheduleOptions, expect);
  return { plan: { rescheduleOptions, effectiveWindow, expectVisit, qualityDates, customerAskedTime: rescheduleOptions.customerAskedTime } };
}

// Effects: the collective choke point widened this move to the series.
async function applySeriesWidenedMoveEffects({ result, serviceId, newDate, effectiveWindow, notifyCustomer, reasonText, actor, qualityDates }) {
  // The collective choke point (GATE_ADMIN_COLLECTIVE_MOVE) turned this
  // date move into a series move regardless of the scope the client sent
  // — the server enforces the ruling; the client only describes it.
  // Series effects, not the single-visit notice.
  const effects = await applySeriesMoveEffects({
    result,
    serviceId: serviceId,
    newDate,
    newWindow: effectiveWindow,
    notify: notifyCustomer !== false,
    actorId: actor.technicianId,
    reasonText,
    qualityDates,
  });
  // Grouped siblings moved singly by moveVisitAsUnit are outside the
  // series effects' broadcast scope — other boards need them too
  // (codex #3609 r6). Same Set as the rebooker call and the series
  // effects above: this branch owns it, one flush covers the whole
  // collective move (codex #4295 r4 P2).
  for (const movedId of (result.visitMove?.moved || []).map(String).filter((id) => id !== String(serviceId))) {
    try {
      await emitDispatchJobUpdate({ jobId: movedId, actorId: actor.technicianId, qualityDates });
    } catch (err) {
      logger.error(`[dispatch] series reschedule board broadcast failed for grouped member ${movedId}: ${err.message}`);
    }
  }
  try {
    await flushDispatchQualityDates(qualityDates);
  } catch (err) {
    logger.error(`[dispatch] collective move route quality refresh failed: ${err.message}`);
  }
  const { rescheduledOccurrences, ...response } = result;
  return moveReply(200, {
    ...response,
    notificationSent: effects.notificationSent,
    notificationError: effects.notificationError,
    unassignedConflicts: effects.conflicts,
  });
}

// Effects: every open board sees the tapped row and each grouped sibling that
// landed, with one route-quality flush for all of them.
async function broadcastVisitMove({ result, serviceId, actor, qualityDates }) {
  try {
    // qualityDates: the same Set already passed to the rebooker above —
    // this just adds the primary job's before/after dates to it instead
    // of running its own refresh right after the rebooker's (codex #4295
    // r2 P2); the flush below (shared with the grouped-member loop) is
    // the one refresh for all of it.
    await emitDispatchJobUpdate({ jobId: serviceId, actorId: actor.technicianId, qualityDates });
  } catch (err) {
    logger.error(`[dispatch] reschedule board broadcast failed for ${serviceId}: ${err.message}`);
  }
  // A grouped stop moved as a unit: every sibling that landed is a
  // committed change other open boards must see too (codex #3609 r5).
  // Reuses the same qualityDates Set as the rebooker call and the primary
  // job's broadcast above — one flush below covers all three.
  for (const movedId of (result.visitMove?.moved || []).map(String).filter((id) => id !== String(serviceId))) {
    try {
      await emitDispatchJobUpdate({ jobId: movedId, actorId: actor.technicianId, qualityDates });
    } catch (err) {
      logger.error(`[dispatch] reschedule board broadcast failed for grouped member ${movedId}: ${err.message}`);
    }
  }
  try {
    await flushDispatchQualityDates(qualityDates);
  } catch (err) {
    logger.error(`[dispatch] grouped-member route quality refresh failed: ${err.message}`);
  }
}

// Effects: the answer for a grouped stop that moved only partly.
function partialVisitMoveReply(result, serviceId) {
  const stuck = (result.visitMove.failed || []).map((f) => f.id);
  logger.error(`[dispatch] grouped move of visit ${result.visitMove.visitId} for ${serviceId} is INCOMPLETE — ${stuck.length} member(s) still at the old stop (${stuck.join(', ')}); customer NOT notified`);
  return moveReply(200, {
    ...result,
    notificationSent: false,
    notificationError: 'grouped move incomplete — customer NOT notified',
    needsAttention: {
      code: 'VISIT_MOVE_INCOMPLETE',
      // Shared builder (codex r44): a member that MOVED but could not
      // be reassigned needs assignment guidance, never "still on the
      // old day/time" — following that would move it AGAIN.
      message: require('../services/visit-groups').incompleteMoveMessage(result.visitMove.failed || [], result.visitMove.parentRetargetFailed === true),
      memberIds: stuck,
    },
  });
}

// Effects: the one customer notice for a completed move.
async function sendVisitMoveNotice({ result, serviceId, newDate, effectiveWindow, plan }) {
  // Shared notice path (recipient routing incl. appointment_notify_primary
  // and service contacts, arrival-window copy, terminal/slot recheck at
  // the provider handoff, guarded reminder close/re-arm) — replaces this
  // route's former inline send, which texted customers.phone directly and
  // closed reminder windows unguarded. syncRescheduleReminder(willNotify)
  // above satisfies the helper's cover contract. Lazy require both ways —
  // admin-schedule lazily requires this module too; neither runs at load.
  const { sendRescheduleNoticeForVisit } = require('./admin-schedule');
  const win = parseRescheduleWindow(effectiveWindow);
  // A grouped stop moved as a unit: the one notice quotes the STOP's
  // landed arrival start (visitMove.visitStart — the earliest member),
  // not the tapped member's requested start (codex #3609 r25 P1).
  const noticeStart = result.visitMove?.visitStart || win.start;
  const notice = await sendRescheduleNoticeForVisit(
    serviceId,
    String(newDate).split('T')[0],
    noticeStart,
    // One notice for the WHOLE stop: recorded as stop-wide so the no-show
    // detector treats it as superseding every member's own promise rather
    // than only the tapped service's (codex P1, PR #4403 round 26).
    // previousDate / customerAskedTime: the day-only decision (GATE_DAY_ONLY_PROMISE part B2) judges the date change and
    // the office's "customer asked for this time".
    { stopWideFor: result.visitMove?.visitId || null, previousDate: result.originalDate, customerAskedTime: plan?.customerAskedTime },
  );
  return moveReply(200, { ...result, notificationSent: notice.sent, notificationError: notice.error });
}

// Effects: a request that names the stop it was shown (expectVisit, Edit
// appointment) and finds it already at the target moved nothing this time,
// so it sends no "your visit moved" text: the request that did move it owned
// that text. The answer says so, and the form tells staff to text the
// customer if they have not been told. Null = the ordinary notice applies.
function repeatedMoveNoticeVerdict({ result, expectVisit }) {
  const visitMove = result?.visitMove;
  if (expectVisit == null || visitMove?.alreadyAtTarget !== true || (visitMove.moved || []).length) return null;
  return { notificationSkipped: 'already_at_target' };
}

// Stage 3 — everything AFTER the rebooker committed: series effects when the
// collective choke point widened the move, reminder sync, board broadcasts,
// the partial-move answer and the one customer notice.
async function applyVisitMoveEffects({ result, plan, serviceId, newDate, notifyCustomer, reasonText, actor }) {
  const { effectiveWindow, expectVisit, qualityDates } = plan;
  if (result.seriesMoveId) {
    return applySeriesWidenedMoveEffects({ result, serviceId, newDate, effectiveWindow, notifyCustomer, reasonText, actor, qualityDates });
  }
  // A grouped stop that moved only PARTLY (owner ruling 2026-08-30): the
  // customer is NOT texted — a "your visit moved" notice would be wrong
  // for the sibling still at the old stop — and the response carries a
  // hard needsAttention so the board surfaces it for repair, not a
  // soft warning. Reminder sync runs with willNotify=false so the
  // stranded sweep owns the (corrected) text once the stop is whole.
  const partialVisitMove = (Array.isArray(result?.visitMove?.failed) && result.visitMove.failed.length > 0)
    || result?.visitMove?.parentRetargetFailed === true; // the parent still describes the old stop (codex r28 P1)
  const repeatNotice = notifyCustomer !== false && !partialVisitMove ? repeatedMoveNoticeVerdict({ result, expectVisit }) : null;
  const willNotify = notifyCustomer !== false && !partialVisitMove && !repeatNotice;
  await syncRescheduleReminder(serviceId, newDate, effectiveWindow, { willNotify, preserveMoveHold: partialVisitMove });
  await broadcastVisitMove({ result, serviceId, actor, qualityDates });
  if (partialVisitMove) return partialVisitMoveReply(result, serviceId);
  if (repeatNotice) return moveReply(200, { ...result, notificationSent: false, ...repeatNotice });
  if (notifyCustomer === false) return moveReply(200, result);
  return sendVisitMoveNotice({ result, serviceId, newDate, effectiveWindow, plan });
}

// The staff single-visit move: plan, move (stage 2, the rebooker's own
// atomic write), effects.
async function moveVisitForStaff({ serviceId, newDate, newWindow, reasonCode, reasonText, notifyCustomer, operationKey, body, actor }) {
  const planned = await planVisitMoveForStaff({ serviceId, newDate, newWindow, notifyCustomer, operationKey, body, actor });
  if (!planned.plan) return planned;
  return runPlannedVisitMove({ plan: planned.plan, serviceId, newDate, reasonCode, reasonText, notifyCustomer, actor });
}

// Stages 2 and 3 for a plan made earlier. The appointment save plans the
// move before its own writes (a refusal then saves nothing) and runs it
// after them.
async function runPlannedVisitMove({ plan, serviceId, newDate, reasonCode, reasonText, notifyCustomer, actor }) {
  // GATE_VISIT_HOLD: the office's own reschedule ends a hold; a technician's move of his held visit does not.
  const result = await SmartRebooker.reschedule(serviceId, newDate, plan.effectiveWindow, reasonCode || 'admin', 'admin', { ...plan.rescheduleOptions, ...(visitHold.visitHoldLive() && actor?.techRole === 'admin' ? { releaseHold: true } : {}) });
  return applyVisitMoveEffects({ result, plan, serviceId, newDate, notifyCustomer, reasonText, actor });
}

function parseRawWindowBounds(newWindow) {
  if (typeof newWindow === 'string') {
    const [start, end] = newWindow.split('-');
    return { windowStart: start ? start.trim() : null, windowEnd: end ? end.trim() : null };
  }
  return { windowStart: newWindow?.start || null, windowEnd: newWindow?.end || null };
}

async function recordBadPairOverrideIfNeeded({ req, serviceId, newDate, newWindow, technicianId }) {
  try {
    const { sharedArrivalWindowsLive } = require('../services/scheduling/shared-arrival-windows');
    const { windowStart, windowEnd } = parseRawWindowBounds(newWindow);
    if (!sharedArrivalWindowsLive() || !newDate || !windowStart) return;
    const { checkBadPairWarning } = require('../services/scheduling/bad-pair-warning');
    const warning = await checkBadPairWarning(db, {
      date: newDate, windowStart, windowEnd, serviceId, technicianId, excludeServiceIds: [serviceId],
    });
    if (!warning) return;
    const { auditScheduleBadPairOverride, ipFromReq, uaFromReq } = require('../services/audit-log');
    await auditScheduleBadPairOverride({
      actor_id: req?.technicianId || null,
      service_id: serviceId,
      date: newDate,
      window_start: windowStart,
      reason: warning.reason,
      stop_count: warning.stopCount ?? null,
      distance_miles: warning.distanceMiles ?? null,
      surface: 'dispatch_board',
      ip_address: ipFromReq(req),
      user_agent: uaFromReq(req),
    });
  } catch (err) {
    logger.warn(`[dispatch] bad-pair override audit skipped: ${err.message}`);
  }
}

async function applySeriesMoveEffectsWithAudit(args) {
  const effects = await applySeriesMoveEffects(args);
  await recordBadPairOverrideIfNeeded({
    req: args.req,
    serviceId: args.serviceId,
    newDate: args.newDate,
    newWindow: args.newWindow,
    technicianId: args.result?.technicianId,
  });
  return effects;
}

async function moveVisitForStaffWithAudit({ req, serviceId, newDate, newWindow, reasonCode, reasonText, notifyCustomer, operationKey, body, actor }) {
  const moved = await moveVisitForStaff({ serviceId, newDate, newWindow, reasonCode, reasonText, notifyCustomer, operationKey, body, actor });
  if (moved.status === 200) {
    await recordBadPairOverrideIfNeeded({ req, serviceId, newDate, newWindow, technicianId: body?.technicianId });
    await techSeries.tellOfficeOfSeriesMove(req, serviceId, moved.body.originalDate, [moved.body]);
  }
  return moved;
}

router.post('/:serviceId/reschedule', async (req, res, next) => {
  try {
    const { newWindow, reasonCode, reasonText, notifyCustomer, scope } = req.body;
    // The commit is the enforcer. First, so a refused
    // technician takes no row lock below.
    {
      const refusal = await techMoveRefusal(req);
      if (refusal) return res.status(refusal.status).json(refusal.payload);
    }
    // Ownership: this route found the anchor visit by bare id with no
    // ownership predicate — a technician token could move any customer's
    // (or a whole recurring plan's) visit (ADMIN-BUG-R35). Admin requests
    // stay unscoped and skip this extra lookup entirely — several existing
    // admin-path tests exercise pure window-format validation before
    // anything selects this row. lockOwnedLiveVisit's FOR UPDATE lock is
    // released as soon as this pre-check transaction commits (the atomic
    // write itself happens later, inside the rebooker's own transaction) —
    // it exists to apply the canonical technicianLiveVisitFilter predicate
    // (dead statuses, completed rows, the 7-day window) up front, same as
    // every other technician-reachable per-visit write in this file. The
    // ACTUAL race fence for the write is rescheduleOptions.expect below,
    // which pins technician_id into the rebooker's own atomic CAS.
    if (req.techRole !== 'admin') {
      try {
        await db.transaction((trx) => lockOwnedLiveVisit(trx, req, req.params.serviceId, ['id']));
      } catch (err) {
        if (err && err.status && err.code) return res.status(err.status).json({ error: err.message, code: err.code });
        throw err;
      }
    }
    // Blast-radius: scope='series' moves every future occurrence of the plan.
    if (scope === 'series' && !techSeries.mayMoveSeries(req)) {
      return res.status(403).json({ error: 'Admin access required for this action', code: 'admin_required' });
    }
    // Client-minted idempotency key for the series operation (see
    // rebooker.rescheduleSeries operationKey) — optional, string only.
    const operationKey = typeof req.body.operationKey === 'string' && req.body.operationKey.length <= 120
      ? req.body.operationKey
      : null;

    const pastDateError = pastRescheduleDateError(req.body.newDate);
    if (pastDateError) return res.status(400).json({ error: pastDateError });
    // The validator's normalized YYYY-MM-DD — downstream (rebooker, reminder
    // sync) must never see a raw suffix ('2026-08-14Tgarbage' passes the
    // guard's date-part check but would still hit the PG DATE cast, codex P1).
    const newDate = validScheduleDate(req.body.newDate);

    // Series scope shifts every future occurrence — skip the customer-confirm
    // SMS path (which only handles a single appt) and commit directly.
    // allowLive: the anchor may be en_route / on_site (rain mid-visit,
    // customer pushes the whole cadence) — the rebooker rewinds its
    // tracker lifecycle and frees the tech, same as the single path.
    if (scope === 'series') {
      // Anchor-level validation here (malformed / pre-8am / past day end);
      // the RAW window goes to the rebooker so a start-only move derives
      // EACH occurrence's end from its own duration, and adminWindowRules
      // validates every landing window inside the series trx (one failing
      // sibling aborts the whole move).
      const observedAnchor = {};
      await resolveRescheduleWindow(req.params.serviceId, newWindow, observedAnchor);
      await ensureObservedAnchor(req.params.serviceId, observedAnchor);
      // Shared with applySeriesMoveEffects below: the rebooker collects its
      // own before/after (+ shifted follow-up) dates into this Set instead
      // of running its own repair/measurement pass, and the effects call
      // flushes everything once (codex #4295 r2 P2).
      const qualityDates = new Set();
      const result = await SmartRebooker.rescheduleSeries(req.params.serviceId, newDate, newWindow, reasonCode || 'admin', 'admin', {
        allowLive: true, actorId: req.technicianId,
        ...(visitHold.visitHoldLive() && req.techRole === 'admin' ? { releaseHold: true } : {}),
        adminWindowRules: true,
        sourceSurface: 'dispatch_board',
        // GATE_DAY_ONLY_PROMISE: the office's "customer asked for this time" for the anchor's new slot, as the single move
        // passes it; the series writer records it on the anchor only.
        ...moveLockOptions(req.body, req.techRole),
        notifyRequested: notifyCustomer !== false,
        ...(operationKey ? { operationKey } : {}),
        // Staff surface: occupancy clashes commit with a warning instead of
        // 409ing (owner ruling 2026-08-25 — see rebooker.overlapAdvisory).
        overlapAdvisory: true,
        // Save road buy: the admin's anchor hour buys its road times
        // before the series transaction (a technician is refused above).
        ...(req.techRole === 'admin' && req.technicianId ? { roadSpender: req.technicianId } : {}),
        // Same staleness fence via the series writer's own expectAnchor
        // mechanism, on the FULL pin the resolution read (date, start, end,
        // duration — rescheduleExpectPredicate, the shape the non-series
        // branch already passes): a start-only/date-only move derived its
        // window from window_end / estimated_duration_minutes, so an edit
        // to either between the resolution and the series trx must fail the
        // fence, not commit the stale derived window over it (codex r9 P1).
        ...techSeries.seriesFence(req, rescheduleExpectPredicate(observedAnchor)),
        qualityDates,
      });
      const effects = await applySeriesMoveEffectsWithAudit({ req,
        result,
        serviceId: req.params.serviceId,
        newDate,
        newWindow,
        notify: notifyCustomer !== false,
        actorId: req.technicianId,
        reasonText,
        qualityDates,
      });
      // This branch owns the Set (rebooker + every occurrence's broadcast):
      // one refresh for the whole series move (codex #4295 r3 P2).
      try {
        await flushDispatchQualityDates(qualityDates);
      } catch (err) {
        logger.error(`[dispatch] series reschedule route quality refresh failed: ${err.message}`);
      }
      await techSeries.tellOfficeOfSeriesMove(req, req.params.serviceId, result.originalDate, [result]);
      const { rescheduledOccurrences, ...response } = result;
      return res.json({
        ...response,
        notificationSent: effects.notificationSent,
        notificationError: effects.notificationError,
        unassignedConflicts: effects.conflicts,
      });
    }

    const moved = await moveVisitForStaffWithAudit({
      req,
      serviceId: req.params.serviceId,
      newDate,
      newWindow,
      reasonCode,
      reasonText,
      notifyCustomer,
      operationKey,
      body: req.body,
      actor: { techRole: req.techRole, technicianId: req.technicianId },
    });
    return res.status(moved.status).json(moved.body);
  } catch (err) {
    if (err?.statusCode) return res.status(err.statusCode).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
    next(err);
  }
});

// The jobs linked with this visit that a move window may offer to move with it: { together } or { together: null }.
router.get('/:serviceId/move-together', async (req, res, next) => {
  try {
    if (await techMoveRefusal(req)) return res.json({ together: null });
    return res.json({ together: await require('../services/linked-visits-move').moveOffer(req, req.params.serviceId) });
  } catch (err) { return next(err); }
});
// "Move both": this visit and the jobs linked with it that day, all or none. Body: { stamp } from the GET, newDate, newWindow
// ({ start } or "HH:MM-HH:MM"), notifyCustomer, reasonCode, the lock choice and, from a drag onto another lane, technicianId for
// every job the opened one's technician has. 409 with the reason when nothing moved.
router.post('/:serviceId/move-together', async (req, res, next) => {
  try {
    const refusal = await techMoveRefusal(req);
    if (refusal) return res.status(refusal.status).json(refusal.payload);
    const newDate = validScheduleDate(req.body?.newDate);
    if (!newDate || pastRescheduleDateError(req.body.newDate)) return res.status(400).json({ error: 'Pick a current or future date.' });
    const { stamp, newWindow, notifyCustomer, reasonCode, technicianId, ...body } = req.body;
    const done = await require('../services/linked-visits-move').moveTogether(req, req.params.serviceId, {
      stamp, newDate, newWindow: { start: parseRawWindowBounds(newWindow).windowStart }, notifyCustomer, reasonCode, technicianId, body,
    });
    return res.json({ success: true, ...done });
  } catch (err) {
    if (err?.statusCode) return res.status(err.statusCode).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
    return next(err);
  }
});

// GET /api/admin/dispatch/weather/tomorrow
// Office only (audit A1 / P1-9): lists every visit booked tomorrow with
// customer name, phone, and tier — no technician screen calls it.
router.get('/weather/tomorrow', requireAdmin, async (req, res, next) => {
  try {
    const analysis = await ForecastAnalyzer.analyzeTomorrow();
    res.json(analysis);
  } catch (err) { next(err); }
});

// GET /api/admin/dispatch/reschedules/log
router.get('/reschedules/log', requireAdmin, async (req, res, next) => {
  try {
    const logs = await db('reschedule_log')
      .leftJoin('customers', 'reschedule_log.customer_id', 'customers.id')
      .leftJoin('scheduled_services', 'reschedule_log.scheduled_service_id', 'scheduled_services.id')
      .select('reschedule_log.*', 'customers.first_name', 'customers.last_name',
        'scheduled_services.service_type')
      .orderBy('reschedule_log.created_at', 'desc')
      .limit(50);

    // Stats
    const thirtyDaysAgo = new Date(Date.now() - 30 * 86400000).toISOString();
    const stats = await db('reschedule_log').where('created_at', '>=', thirtyDaysAgo)
      .select('reason_code').count('* as count').groupBy('reason_code');
    const avgResponse = await db('reschedule_log').where('created_at', '>=', thirtyDaysAgo)
      .whereNotNull('response_time_minutes')
      .avg('response_time_minutes as avg').first();
    const autoConfirmed = await db('reschedule_log').where('created_at', '>=', thirtyDaysAgo)
      .whereIn('customer_response', ['option_1', 'option_2']).count('* as count').first();
    const total30 = await db('reschedule_log').where('created_at', '>=', thirtyDaysAgo).count('* as count').first();

    res.json({
      logs: logs.map(l => ({
        id: l.id, customerName: l.first_name ? `${l.first_name} ${l.last_name}` : 'Unknown',
        serviceType: l.service_type, originalDate: l.original_date, newDate: l.new_date,
        reasonCode: l.reason_code, initiatedBy: l.initiated_by,
        customerResponse: l.customer_response, responseTime: l.response_time_minutes,
        escalated: l.escalated, createdAt: l.created_at,
      })),
      stats: {
        total: parseInt(total30?.count || 0),
        byReason: Object.fromEntries(stats.map(s => [s.reason_code, parseInt(s.count)])),
        avgResponseMinutes: Math.round(parseFloat(avgResponse?.avg || 0)),
        autoConfirmedRate: total30?.count > 0 ? Math.round((parseInt(autoConfirmed?.count || 0) / parseInt(total30.count)) * 100) : 0,
      },
    });
  } catch (err) { next(err); }
});

// GET /api/admin/dispatch/board — phase 2 dispatch board v1 hydration.
// Returns techs (left-pane roster) + today's jobs (map pins). Single
// payload to avoid a flash of stale state on the map. Real-time updates
// from there ride dispatch:tech_status broadcasts (PR #284); the client
// uses the `jobs` array as a lookup table for current_job_id → address.
//
// Filter rules (per phase 2 brief):
//   - techs[]:  technicians.role IN ('admin','technician') AND active=TRUE,
//               must have a tech_status row with location_updated_at >= NOW()-24h
//               (rolling window, not midnight ET — avoids the "tech pinged
//               at 11:50pm last night, card disappears at midnight" gap).
//   - jobs[]:   visible scheduled_services WHERE scheduled_date = today (ET),
//               excluding cancelled/rescheduled phantom rows but regardless
//               of assignment, so unassigned pins still show neutral.
//
// Address is normalized into a single string at this layer — clients
// don't see the schema's composable shape (address_line1/line2/city/
// state/zip). If the address representation changes later, only this
// endpoint touches it.
//
// Admin-only — requireAdmin (not requireTechOrAdmin) per the brief.
router.get('/board', requireAdmin, async (req, res, next) => {
  try {
    const today = etDateString();

    const techRows = await db.raw(
      `
      SELECT
        t.id,
        t.name,
        t.avatar_url,
        t.photo_s3_key,
        t.role,
        COALESCE(ts.status, 'idle')      AS status,
        CASE WHEN ts.location_updated_at >= NOW() - INTERVAL '24 hours' THEN ts.lat END AS lat,
        CASE WHEN ts.location_updated_at >= NOW() - INTERVAL '24 hours' THEN ts.lng END AS lng,
        ts.current_job_id,
        ts.updated_at,
        CASE WHEN ts.location_updated_at >= NOW() - INTERVAL '24 hours' THEN ts.location_updated_at END AS location_updated_at,
        COALESCE(today_agg.total, 0)     AS today_total,
        COALESCE(today_agg.completed, 0) AS today_completed,
        EXISTS (
          SELECT 1 FROM technician_absences a
          WHERE a.technician_id = t.id AND a.absence_date = ? AND a.cleared_at IS NULL
        ) AS out_today
      FROM technicians t
      LEFT JOIN tech_status ts ON ts.tech_id = t.id
      LEFT JOIN (
        SELECT
          technician_id,
          COUNT(*) AS total,
          COUNT(*) FILTER (WHERE status = 'completed') AS completed
        FROM scheduled_services
        WHERE scheduled_date = ?
          AND technician_id IS NOT NULL
          AND status NOT IN ('cancelled', 'rescheduled')${visitHold.heldSqlGuard('scheduled_services')}
        GROUP BY technician_id
      ) today_agg ON today_agg.technician_id = t.id
      WHERE t.role IN ('admin','technician')
        AND t.employment_status = 'active'
        -- Board columns are drop targets: only field-dispatchable staff
        -- (technician-eligibility.js). Prospective placeholders and
        -- office-only admins never get a column. LEFT JOIN tech_status keeps
        -- active field techs visible even without a fresh GPS ping (P1-11).
        AND t.field_dispatchable = TRUE
      ORDER BY t.name
      `,
      [today, today]
    );

    const jobRows = await db.raw(
      `
      SELECT
        s.id,
        s.technician_id,
        s.customer_id,
        COALESCE(s.lat, CASE WHEN NOT ${stampedDivergesSql('s', 'c')} THEN c.latitude END)  AS lat,
        COALESCE(s.lng, CASE WHEN NOT ${stampedDivergesSql('s', 'c')} THEN c.longitude END) AS lng,
        s.status,
        s.service_type,
        s.scheduled_date,
        s.window_start,
        s.window_end,
        c.first_name,
        c.last_name,
        COALESCE(s.service_address_line1, c.address_line1) AS address_line1,
        ${stampedLine2Sql('s', 'c')} AS address_line2,
        COALESCE(s.service_address_city, c.city) AS city,
        COALESCE(s.service_address_state, c.state) AS state,
        COALESCE(s.service_address_zip, c.zip) AS zip
      FROM scheduled_services s
      LEFT JOIN customers c ON c.id = s.customer_id
      WHERE s.scheduled_date = ?
        AND (s.customer_id IS NOT NULL OR s.reservation_expires_at IS NULL)
        AND s.status NOT IN ('cancelled', 'rescheduled')${visitHold.heldSqlGuard('s')}
      ORDER BY s.window_start NULLS LAST, c.last_name NULLS LAST
      `,
      [today]
    );

    // Avatar URL: presign the canonical photo_s3_key (set by
    // POST /api/admin/timetracking/technicians/:id/photo) at response
    // time inside this admin-only route. Falls back to the row's
    // avatar_url for techs whose avatar lives at an external host.
    // Same pattern as track-public.js — see services/tech-photo.js.
    // Admin auth is the trusted-context boundary that keeps the
    // presigned URL out of unauth hands.
    //
    // ETA: when the tech is en_route or driving toward an assigned
    // current_job, compute a haversine-based ETA in minutes (road
    // factor 1.4× at 30 mph avg). Haversine instead of Distance
    // Matrix because dispatch board hydration runs on every admin
    // refresh + every Bouncie ping — Distance Matrix would burn
    // quota for sub-percent accuracy gains. Internal tool, ±25%
    // is fine. Omitted for on_site/idle/break states.
    const jobsById = new Map();
    for (const j of (jobRows.rows || [])) {
      jobsById.set(j.id, { lat: j.lat, lng: j.lng });
    }
    const techs = await Promise.all((techRows.rows || []).map(async (r) => ({
      id: r.id,
      name: r.name,
      avatar_url: await resolveTechPhotoUrl(r.photo_s3_key, r.avatar_url),
      role: r.role,
      status: r.status,
      lat: r.lat == null ? null : Number(r.lat),
      lng: r.lng == null ? null : Number(r.lng),
      current_job_id: r.current_job_id || null,
      eta_minutes: computeTechEta(r, jobsById.get(r.current_job_id)),
      updated_at: r.updated_at,
      location_updated_at: r.location_updated_at,
      today_total: parseInt(r.today_total, 10) || 0,
      today_completed: parseInt(r.today_completed, 10) || 0,
      out_today: !!r.out_today,
    })));
    // Work days (GATE_TECH_WORK_DAYS): a technician who does not work today
    // shows "Off" on the board. Unlike out_today it is information only: the
    // card stays a valid drop target (an office placement warns, never blocks).
    // The key exists only with the gate on, so gate off is byte-identical.
    if (require('../config/feature-gates').techWorkDaysLive() && techs.length) {
      try {
        const { isOffDay } = require('../services/technician-eligibility');
        const workRows = await db('technicians').whereIn('id', techs.map((t) => t.id)).select('id', 'work_days');
        const workDaysById = new Map(workRows.map((w) => [String(w.id), w]));
        for (const t of techs) t.off_today = isOffDay(workDaysById.get(String(t.id)), today);
      } catch (err) {
        logger.warn(`[dispatch/board] work days lookup failed (no Off flag): ${err.message}`);
      }
    }

    const jobs = (jobRows.rows || []).map((r) => {
      // Address normalization at the API boundary. Clients render this
      // string directly; the schema's address_line1/line2/city/state/zip
      // shape stays internal.
      const line1 = r.address_line1 || '';
      const line2 = r.address_line2 ? ` ${r.address_line2}` : '';
      const cityState = r.city ? `, ${r.city}` : '';
      const stateZip = r.state ? `, ${r.state}${r.zip ? ` ${r.zip}` : ''}` : '';
      const address = `${line1}${line2}${cityState}${stateZip}`.trim();

      // Customer name: first name + last initial, e.g. "Sarah M."
      // Admin-channel safe (this is the dispatch board, not customer-
      // facing) but truncated keeps map pin tooltips readable. Last
      // name stays in detail-view fetches.
      const lastInitial = r.last_name ? r.last_name.trim().charAt(0).toUpperCase() : '';
      const customer_name = lastInitial
        ? `${r.first_name} ${lastInitial}.`
        : (r.first_name || '');

      return {
        id: r.id,
        technician_id: r.technician_id || null,
        customer_id: r.customer_id,
        customer_name,
        address,
        lat: r.lat == null ? null : Number(r.lat),
        lng: r.lng == null ? null : Number(r.lng),
        status: r.status,
        service_type: r.service_type || null,
        scheduled_date: r.scheduled_date,
        window_start: r.window_start || null,
        window_end: r.window_end || null,
      };
    });

    res.json({ techs, jobs });
  } catch (err) {
    logger.error(`[dispatch/board] hydration failed: ${err.message}`);
    next(err);
  }
});

// GET /api/admin/dispatch/arrivals: when each technician reaches the stops they still have today, in the order they drive them.
// { arrivals: { [technicianId]: [{ job_id, arrival_min, late, leave_by, left, rain, storms, wind, heat }] } }. Apart from /board, which stays fast.
router.get('/arrivals', requireAdmin, async (req, res, next) => {
  try {
    res.json({ arrivals: await require('../services/scheduling/live-arrivals').loadLiveArrivals() });
  } catch (err) {
    logger.error(`[dispatch/arrivals] lookup failed: ${err.message}`);
    next(err);
  }
});

// GET /api/admin/dispatch/storm-warnings: what the National Weather Service warns of now in our counties, for Board.
// { warnings: [{ id, event, ends, areas: [[{ lat, lng }]] }] }. Not known is a 503, never an empty list.
router.get('/storm-warnings', requireAdmin, async (req, res, next) => {
  try {
    const warnings = await require('../services/weather-forecast').getStormWarnings();
    return warnings ? res.json({ warnings }) : res.status(503).json({ error: 'The storm warnings did not load.' });
  } catch (err) {
    return next(err);
  }
});

// POST /api/admin/dispatch/roads: the roads for the lines on Board's map. A POST for its size only: it changes nothing but the count of
// paid Google requests. { routes: [{ id, from, stops }] } to { roads: { [id]: [{ lat, lng }] } }.
router.post('/roads', requireAdmin, async (req, res, next) => {
  const roads = require('../services/scheduling/roads');
  const routes = roads.readRoutes(req.body);
  if (!routes) return res.status(400).json({ error: 'routes is not a list of places' });
  try {
    return res.json({ roads: await roads.loadRoads(routes) });
  } catch (err) {
    logger.error(`[dispatch/roads] lookup failed: ${err.message}`);
    return next(err);
  }
});

// GET /api/admin/dispatch/jobs/:id — drawer hydration.
//
// Richer payload than dispatch:job_update (the broadcast event):
// includes the full customer last name + phone + email so the
// dispatcher can identify "whose house" at a glance and call them
// without leaving the drawer. Same admin-only scope as /board.
//
// Distinct from the broadcast event because:
//   - Broadcasts must stay narrow (re-render the roster + map without
//     a refetch); the drawer is on-demand and can carry richer data
//     that the user explicitly opened.
//   - Customer last name was redacted from dispatch:job_update because
//     a stale broadcast on a customer:* room could leak it; the drawer
//     fetches over an admin-authenticated GET so the same constraint
//     doesn't apply.
//
// Admin-only via requireAdmin (same as /board).
router.get('/jobs/:id', requireAdmin, async (req, res, next) => {
  try {
    const row = await db('scheduled_services as s')
      .leftJoin('technicians as t', 's.technician_id', 't.id')
      .leftJoin('customers as c', 's.customer_id', 'c.id')
      .where('s.id', req.params.id)
      .where((q) => q.whereNotNull('s.customer_id').orWhereNull('s.reservation_expires_at'))
      .first(
        's.id as job_id',
        's.customer_id',
        's.visit_id',
        's.technician_id as tech_id',
        's.status',
        's.service_type',
        's.scheduled_date',
        's.window_start',
        's.window_end',
        's.notes',
        's.internal_notes',
        's.lat as svc_lat',
        's.lng as svc_lng',
        's.updated_at',
        't.name as tech_full_name',
        'c.first_name as cust_first_name',
        'c.last_name as cust_last_name',
        'c.phone as cust_phone',
        'c.email as cust_email',
        db.raw('COALESCE(s.service_address_line1, c.address_line1) as address_line1'),
        db.raw(`${stampedLine2Sql('s', 'c')} as address_line2`),
        db.raw('COALESCE(s.service_address_city, c.city) as city'),
        db.raw('COALESCE(s.service_address_state, c.state) as state'),
        db.raw('COALESCE(s.service_address_zip, c.zip) as zip'),
        // A visit whose stamp DIVERGES from the primary must never fall back
        // to the customer's PRIMARY geocode — a null pin beats navigating to
        // the wrong (real) house (codex P1). Non-divergent stamps (ordinary
        // primary-address phone bookings) keep the fallback (round-4 P1).
        db.raw(`CASE WHEN NOT ${stampedDivergesSql('s', 'c')} THEN c.latitude END as cust_lat`),
        db.raw(`CASE WHEN NOT ${stampedDivergesSql('s', 'c')} THEN c.longitude END as cust_lng`)
      );

    if (!row) return res.status(404).json({ error: 'Job not found' });

    // Same address normalization as /board so client renders are
    // consistent across the two surfaces.
    const line1 = row.address_line1 || '';
    const line2 = row.address_line2 ? ` ${row.address_line2}` : '';
    const cityState = row.city ? `, ${row.city}` : '';
    const stateZip = row.state ? `, ${row.state}${row.zip ? ` ${row.zip}` : ''}` : '';
    const address = `${line1}${line2}${cityState}${stateZip}`.trim();

    const lat = row.svc_lat == null ? (row.cust_lat == null ? null : Number(row.cust_lat)) : Number(row.svc_lat);
    const lng = row.svc_lng == null ? (row.cust_lng == null ? null : Number(row.cust_lng)) : Number(row.svc_lng);

    return res.json({
      id: row.job_id,
      customer_id: row.customer_id,
      customer_first_name: row.cust_first_name,
      customer_last_name: row.cust_last_name,   // full last name OK on admin GET
      customer_phone: row.cust_phone || null,
      customer_email: row.cust_email || null,
      on_site_contact: await require('../services/onsite-contact').loadSingleOnSiteContactForRequest(db, { id: row.job_id, customer_id: row.customer_id }, req),
      address,
      lat,
      lng,
      tech_id: row.tech_id || null,
      tech_full_name: row.tech_full_name || null,
      status: row.status,
      service_type: row.service_type || null,
      scheduled_date: row.scheduled_date,
      window_start: row.window_start || null,
      window_end: row.window_end || null,
      notes: row.notes || null,
      internal_notes: row.internal_notes || null,
      updated_at: row.updated_at,
      visit_id: row.visit_id || null,
    });
  } catch (err) {
    logger.error(`[dispatch/jobs/:id] hydration failed: ${err.message}`);
    next(err);
  }
});

// GET /api/admin/dispatch/techs/:id — tech drawer hydration.
//
// Returns tech basics + current tech_status + today's route (one row
// per scheduled_services for tech_id today, ET) + roll-up counts
// (completed / total / open tech_late).
//
// Mirrors GET /jobs/:id in shape: richer than a broadcast, on-demand,
// admin-only via requireAdmin. Surfaces the dispatcher's "is this
// tech on track today" question without having to scan the map +
// roster + action queue.
//
// Address is normalized identically to /board and /jobs/:id so the
// drawer's route list looks the same as the rest of the dispatch
// surfaces. Customer last name is included (full, not initial) since
// this is an admin-authenticated GET — same scope decision as
// /jobs/:id.
router.get('/techs/:id', requireAdmin, async (req, res, next) => {
  try {
    const tech = await db('technicians as t')
      .leftJoin('tech_status as ts', 't.id', 'ts.tech_id')
      .where('t.id', req.params.id)
      .first(
        't.id', 't.name', 't.role', 't.phone', 't.email', 't.active',
        'ts.status', 'ts.lat', 'ts.lng', 'ts.current_job_id',
        'ts.updated_at as status_updated_at',
        'ts.location_updated_at'
      );
    if (!tech) return res.status(404).json({ error: 'Tech not found' });

    // Anchor the route to "today in ET" so a dispatcher in Bradenton
    // sees the same day boundary as the detector cron + /board.
    const today = (await db.raw(
      `SELECT (NOW() AT TIME ZONE 'America/New_York')::date AS d`
    )).rows[0].d;

    const routeRows = await db('scheduled_services as s')
      .leftJoin('customers as c', 's.customer_id', 'c.id')
      .where('s.technician_id', tech.id)
      .where('s.scheduled_date', today)
      .whereNotIn('s.status', ['cancelled', 'rescheduled'])
      .modify((q) => visitHold.excludeHeld(q, 's'))
      .orderByRaw('COALESCE(s.route_order, 999), s.window_start ASC NULLS LAST')
      .select(
        's.id as job_id',
        's.status',
        's.service_type',
        's.scheduled_date',
        's.window_start',
        's.window_end',
        'c.first_name as cust_first_name',
        'c.last_name as cust_last_name',
        db.raw('COALESCE(s.service_address_line1, c.address_line1) as address_line1'),
        db.raw(`${stampedLine2Sql('s', 'c')} as address_line2`),
        db.raw('COALESCE(s.service_address_city, c.city) as city'),
        db.raw('COALESCE(s.service_address_state, c.state) as state'),
        db.raw('COALESCE(s.service_address_zip, c.zip) as zip')
      );

    const completed = routeRows.filter((r) => r.status === 'completed').length;
    const total = routeRows.length;

    // Open tech_late alerts scoped to this tech today. Used as the
    // headline "N late" stat in the drawer header. Scoped to today's visits so
    // stale prior-day alerts never inflate today's count (P2).
    const lateRow = await db('dispatch_alerts as a')
      .leftJoin('scheduled_services as s', 'a.job_id', 's.id')
      .where({ 'a.type': 'tech_late', 'a.tech_id': tech.id })
      .whereNull('a.resolved_at')
      .where((q) => {
        q.where('s.scheduled_date', today)
          .orWhereRaw("(a.job_id IS NULL AND (a.created_at AT TIME ZONE 'America/New_York')::date = ?)", [today]);
      })
      .count({ count: '*' })
      .first();

    function normalizeAddress(r) {
      const line1 = r.address_line1 || '';
      const line2 = r.address_line2 ? ` ${r.address_line2}` : '';
      const cityState = r.city ? `, ${r.city}` : '';
      const stateZip = r.state ? `, ${r.state}${r.zip ? ` ${r.zip}` : ''}` : '';
      return `${line1}${line2}${cityState}${stateZip}`.trim();
    }

    return res.json({
      id: tech.id,
      name: tech.name,
      role: tech.role || 'technician',
      phone: tech.phone || null,
      email: tech.email || null,
      active: tech.active,
      status: tech.status || 'idle',
      current_job_id: tech.current_job_id || null,
      lat: tech.lat == null ? null : Number(tech.lat),
      lng: tech.lng == null ? null : Number(tech.lng),
      status_updated_at: tech.status_updated_at || null,
      location_updated_at: tech.location_updated_at || null,
      today: {
        scheduled_date: today,
        completed,
        total,
        late_count: Number(lateRow?.count) || 0,
      },
      route: routeRows.map((r) => ({
        job_id: r.job_id,
        customer_first_name: r.cust_first_name,
        customer_last_name: r.cust_last_name,
        address: normalizeAddress(r),
        service_type: r.service_type || null,
        scheduled_date: r.scheduled_date,
        window_start: r.window_start || null,
        window_end: r.window_end || null,
        status: r.status,
      })),
    });
  } catch (err) {
    logger.error(`[dispatch/techs/:id] hydration failed: ${err.message}`);
    next(err);
  }
});

// GET /api/admin/dispatch/alerts — action queue read endpoint.
//
// Returns dispatch_alerts rows enriched with tech_name + customer
// context + address so the right-pane can render cards without
// follow-up fetches per alert. Filtered by ?unresolved=true (default
// true; pass ?unresolved=false to include resolved alerts in audit
// views).
//
// Default ORDER BY created_at DESC (newest first) — that's the
// dispatch board's primary read pattern. ?limit caps the result;
// default 50, max 200 to keep payloads bounded if the table grows.
// ?offset reads the pages after it (Schedule's Follow-ups reads them all).
//
// A follow_up_needed or visit_incomplete row also says whether a visit is
// already booked for it, and the first kind when it is due
// (services/followup-due-alerts.js).
//
// Distinct from the dispatch:alert socket broadcast (PR #293):
// broadcast carries the bare row at insert time (cheap, narrow);
// this GET returns enriched rows (tech name, customer, address) for
// the right-pane's hydration. The action queue UI degrades
// gracefully when broadcast-only rows are missing the enriched
// fields.
//
// Admin-only (matches /board and /jobs/:id).
router.get('/alerts', requireAdmin, async (req, res, next) => {
  try {
    const unresolved = req.query.unresolved !== 'false';
    const requestedLimit = parseInt(req.query.limit, 10);
    const limit = Number.isFinite(requestedLimit)
      ? Math.min(Math.max(requestedLimit, 1), 200)
      : 50;
    const offset = Math.max(Number.parseInt(req.query.offset, 10) || 0, 0);

    const q = db('dispatch_alerts as a')
      .leftJoin('technicians as t', 'a.tech_id', 't.id')
      .leftJoin('scheduled_services as s', 'a.job_id', 's.id')
      .leftJoin('customers as c', 's.customer_id', 'c.id')
      .select(
        'a.id',
        'a.type',
        'a.severity',
        'a.tech_id',
        'a.job_id',
        'a.payload',
        'a.created_at',
        'a.resolved_at',
        'a.resolved_by',
        't.name as tech_name',
        'c.first_name as customer_first_name',
        'c.last_name as customer_last_name',
        db.raw('COALESCE(s.service_address_line1, c.address_line1) as address_line1'),
        db.raw(`${stampedLine2Sql('s', 'c')} as address_line2`),
        db.raw('COALESCE(s.service_address_city, c.city) as city'),
        db.raw('COALESCE(s.service_address_state, c.state) as state'),
        db.raw('COALESCE(s.service_address_zip, c.zip) as zip'),
        's.customer_id',
        's.property_id',
        's.status as job_status',
        's.service_type',
        's.scheduled_date',
        's.window_start',
        's.window_end'
      )
      // Critical severity and decision-only cards surface ahead of lower-priority
      // warnings/info so high-backlog info follow-ups never bury urgent work past LIMIT 50 (P1-17).
      .orderByRaw((() => {
        const { DECISION_ONLY_ALERT_TYPES } = require('../services/dispatch-alerts');
        const decisionTypes = (Array.isArray(DECISION_ONLY_ALERT_TYPES) && DECISION_ONLY_ALERT_TYPES.length
          ? DECISION_ONLY_ALERT_TYPES
          : ['visit_not_closed_out']).filter((t) => /^[a-z0-9_]+$/i.test(String(t)));
        const list = decisionTypes.map((t) => `'${t}'`).join(', ');
        return `CASE WHEN a.severity = 'critical' THEN 0 WHEN a.type IN (${list}) THEN 1 WHEN a.severity = 'warn' THEN 2 ELSE 3 END ASC, a.created_at DESC, NULLIF(a.payload->>'bump_order', '')::int ASC NULLS LAST, a.id ASC`;
      })())
      .limit(limit)
      .offset(offset);

    const countQ = db('dispatch_alerts as a');
    if (unresolved) {
      q.whereNull('a.resolved_at');
      countQ.whereNull('a.resolved_at');
    }

    const [rows, totalRow] = await Promise.all([
      q,
      countQ.count({ count: '*' }).first(),
    ]);

    const alerts = rows.map(({ address_line1: line1, address_line2, city, state, zip, ...alert }) => {
      // Address normalization, same shape as /board and /jobs/:id.
      // Null-safe — alerts can be tech-scoped or job-scoped or neither,
      // so customer/job fields may all be null.
      let address = null;
      if (line1) {
        const line2 = address_line2 ? ` ${address_line2}` : '';
        const cityState = city ? `, ${city}` : '';
        const stateZip = state ? `, ${state}${zip ? ` ${zip}` : ''}` : '';
        address = `${line1}${line2}${cityState}${stateZip}`.trim();
      }
      return { ...alert, address };
    });

    // Read together: each one adds its own fields, to its own kinds of alert.
    const [withAmounts, withFollowups] = await Promise.all([
      require('../services/not-closed-out').enrichUnbilledArrivedAlerts(alerts).catch((enrichErr) => {
        logger.warn(`[dispatch/alerts] unbilled arrived alert enrichment failed; returning base alerts: ${enrichErr.message}`);
        return alerts;
      }),
      require('../services/followup-due-alerts').withFollowupState(alerts),
    ]);
    res.json({ alerts: alerts.map((alert, i) => ({ ...withAmounts[i], ...withFollowups[i] })), total: Number(totalRow?.count ?? rows.length) });
  } catch (err) {
    logger.error(`[dispatch/alerts] hydration failed: ${err.message}`);
    next(err);
  }
});

// POST /api/admin/dispatch/not-closed-out/:logId/confirm-miss — "This was a miss".
// POST /api/admin/dispatch/not-closed-out/:logId/dismiss      — "Not a miss".
// POST /api/admin/dispatch/not-closed-out/:logId/done         — "Done" (a confirmed miss was dealt with).
//
// The person decisions on a "Visit not closed out" Action Queue card
// (services/not-closed-out.js; owner 2026-10-03). :logId is the reschedule_log
// row the card's payload carries. Rebooking and closing the visit out go through
// the existing job tools, which settle the row themselves. No customer contact.
const NOT_CLOSED_OUT_LOG_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
router.post('/not-closed-out/:logId/confirm-miss', requireAdmin, async (req, res, next) => {
  try {
    if (!NOT_CLOSED_OUT_LOG_ID_RE.test(String(req.params.logId || ''))) return res.status(404).json({ error: 'Not found' });
    const result = await require('../services/not-closed-out').confirmMiss({ logId: req.params.logId, confirmedBy: req.technicianId });
    if (!result.ok) return res.status(404).json({ error: 'This visit was already settled.' });
    res.json({ ok: true });
  } catch (err) {
    logger.error(`[dispatch/not-closed-out/confirm-miss] failed: ${err.message}`);
    next(err);
  }
});
router.post('/not-closed-out/:logId/dismiss', requireAdmin, async (req, res, next) => {
  try {
    if (!NOT_CLOSED_OUT_LOG_ID_RE.test(String(req.params.logId || ''))) return res.status(404).json({ error: 'Not found' });
    const note = typeof req.body?.note === 'string' ? req.body.note : null;
    const result = await require('../services/not-closed-out').dismiss({ logId: req.params.logId, dismissedBy: req.technicianId, note });
    if (!result.ok) return res.status(404).json({ error: 'This visit was already settled.' });
    res.json({ ok: true });
  } catch (err) {
    logger.error(`[dispatch/not-closed-out/dismiss] failed: ${err.message}`);
    next(err);
  }
});
router.post('/not-closed-out/:logId/done', requireAdmin, async (req, res, next) => {
  try {
    if (!NOT_CLOSED_OUT_LOG_ID_RE.test(String(req.params.logId || ''))) return res.status(404).json({ error: 'Not found' });
    const result = await require('../services/not-closed-out').markHandled({ logId: req.params.logId, handledBy: req.technicianId });
    if (!result.ok && result.reason === 'not_confirmed') {
      return res.status(409).json({ error: 'Say whether this was a miss first.', code: 'NOT_CONFIRMED' });
    }
    if (!result.ok) return res.status(404).json({ error: 'This visit was already settled.' });
    res.json({ ok: true });
  } catch (err) {
    logger.error(`[dispatch/not-closed-out/done] failed: ${err.message}`);
    next(err);
  }
});

// PATCH /api/admin/dispatch/alerts/:id/resolve — close an action queue card.
//
// Sets resolved_at + resolved_by on the row and broadcasts
// dispatch:alert_resolved to dispatch:admins so every connected
// dispatcher's right pane drops the card without a hydration round
// trip. The local PATCH caller also drops it client-side on success
// (their broadcast arrival becomes a no-op via the same id filter).
//
// Idempotent: the underlying UPDATE matches `WHERE resolved_at IS NULL`,
// so a second concurrent resolve from another dispatcher returns null
// from resolveAlert. We follow up with a SELECT to disambiguate:
//   - row exists and is resolved → 200 with the existing row, no
//     second broadcast (cards on other clients already removed)
//   - row missing                → 404
// GET /api/admin/dispatch/technicians — active-technician list for
// the JobDrawer assignment dropdown.
//
// Distinct from /board's tech list, which filters to "active in the
// last 24h" so unassigned techs don't clutter the map. For
// assignment we want EVERY active tech, including ones who haven't
// pinged today.
// ?date=YYYY-MM-DD (optional): also excludes a technician marked out
// (uncleared technician_absences) for that date — JobDrawer's assignment
// picker passes the job's own scheduled_date so the dropdown never OFFERS a
// tech the server's own commit-time check (assertAssignableTechnician with
// that date) would refuse anyway (tech-out audit P2: the server already
// refused it, the picker just didn't say so). Omitted, behavior is
// byte-identical to before this param existed — every other caller of this
// list is unaffected.
router.get('/technicians', requireAdmin, async (req, res, next) => {
  try {
    const date = req.query.date && validCalendarDate(req.query.date);
    // Assignment target list: assignable techs only (prospective placeholders
    // and office-only accounts never appear as drop targets).
    const techs = await applyAssignable(db('technicians'))
      .modify((q) => {
        if (!date) return;
        q.whereNotExists(function excludeAbsent() {
          this.select(1).from('technician_absences as ta')
            .whereRaw('ta.technician_id = technicians.id')
            .andWhere('ta.absence_date', date)
            .whereNull('ta.cleared_at');
        });
      })
      .select('technicians.id', 'technicians.name', 'technicians.role')
      .orderBy('name', 'asc');
    // Work days (GATE_TECH_WORK_DAYS, with ?date): a technician who does not
    // work that weekday stays in the list (office placements warn, never block)
    // and is flagged offDay so the picker can say so. Gate off: no key, no read.
    if (date && require('../config/feature-gates').techWorkDaysLive() && techs.length) {
      try {
        const { isOffDay } = require('../services/technician-eligibility');
        const workRows = await db('technicians').whereIn('id', techs.map((t) => t.id)).select('id', 'work_days');
        const workDaysById = new Map(workRows.map((w) => [String(w.id), w]));
        for (const t of techs) {
          if (isOffDay(workDaysById.get(String(t.id)), date)) t.offDay = true;
        }
      } catch (err) {
        logger.warn(`[dispatch/technicians] work days lookup failed (no Off flag): ${err.message}`);
      }
    }
    res.json({ technicians: techs });
  } catch (err) {
    logger.error(`[dispatch/technicians] list failed: ${err.message}`);
    next(err);
  }
});

// PUT /api/admin/dispatch/jobs/:id/assign — change a job's assigned
// technician. Body: { technicianId } where technicianId is either a
// technicians.id UUID or null (to unassign).
//
// Used by JobDrawer's assignment dropdown. Future drag-to-reassign
// (drag a job pin onto a tech card) will call the same endpoint.
//
// Validation:
//   - job exists
//   - job is not in a terminal state (completed/cancelled/skipped) —
//     reassigning a finished job is meaningless and would silently
//     no-op the operational signal
//   - technicianId, if non-null, references an ACTIVE technician
//
// Side effects on success:
//   - scheduled_services.technician_id updated
//   - if going from null → assigned tech, any open
//     unassigned_overdue alert for this job auto-resolves via
//     resolveAlert (broadcast suppressed if rollback). Same trx.
//   - dispatch:job_update broadcast to dispatch:admins so other
//     dispatchers' boards re-render the pin's color + roster
//     attribution. Customer-room broadcasts are NOT emitted (no
//     customer-visible state change).
router.put('/jobs/:id/assign', requireAdmin, async (req, res, next) => {
  try {
    const result = await assignDispatchJob({
      jobId: req.params.id,
      technicianId: req.body ? req.body.technicianId : undefined,
      actorId: req.technicianId,
      place: true, // the office board numbers the stop
    });
    res.json({ job: result.job, ...(result.warnings ? { warnings: result.warnings } : {}) });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    logger.error(`[dispatch/jobs/assign] failed for ${req.params.id}: ${err.message}`);
    next(err);
  }
});

router.patch('/alerts/:id/resolve', requireAdmin, async (req, res, next) => {
  try {
    // One shared function (services/dispatch-alerts.js): the Intelligence Bar's
    // resolve_dispatch_alert card runs the same resolve.
    const { resolveAlertAsDispatcher } = require('../services/dispatch-alerts');
    const result = await resolveAlertAsDispatcher({
      id: req.params.id,
      resolvedBy: req.technicianId,
    });
    if (result.outcome === 'decision_required') {
      return res.status(409).json({ error: 'This visit needs a decision: close it, or mark it Missed.', code: 'DECISION_REQUIRED' });
    }
    if (result.outcome === 'not_found') return res.status(404).json({ error: 'alert not found' });
    return res.json({ alert: result.alert });
  } catch (err) {
    logger.error(`[dispatch/alerts/resolve] failed for ${req.params.id}: ${err.message}`);
    next(err);
  }
});

// ── "Your Visit, in Motion" recap video (Pest Report V2 lane) ──────────────────
// Gated behind PEST_RECAP (server) + pest-recap-v1 (client). Tech/admin auth is
// already applied by router.use(adminAuthenticate, requireTechOrAdmin) above. Named
// `recap-video` to avoid colliding with the existing SMS `recap-preview` route.
const recapPipeline = require('../services/service-report/recap-pipeline');
const recapStorage = require('../services/service-report/recap-storage');
const recapMedia = require('../services/service-report/recap-media');

// :serviceId is the SCHEDULED service id (uuid) — the key the whole recap lane uses.
// Techs may only touch recaps for their OWN assigned visit; admins, any. Writes the
// 403 itself and returns false so the caller bails.
async function recapOwnerOk(req, res) {
  if (req.techRole === 'admin') return true;
  const svc = await db('scheduled_services').where({ id: req.params.serviceId }).first('technician_id', 'status', 'scheduled_date');
  if (svc && technicianVisitRowInScope(req, svc)) return true;
  res.status(403).json({ error: 'Not your visit' });
  return false;
}
const recapVideoActor = (req) => req.technician?.name || req.technicianId || null;

router.get('/:serviceId/recap-video', async (req, res, next) => {
  try {
    if (!(await recapOwnerOk(req, res))) return undefined;
    // Retired callback recap → the staff card reads exists:false and hides
    // (codex P1 #3631) — no approve/send buttons over a video the public
    // endpoints refuse to serve.
    if (await recapPipeline.callbackRecapRetired(req.params.serviceId)) {
      return res.json({ exists: false, status: 'retired' });
    }
    const recap = await recapPipeline.getRecap(req.params.serviceId);
    if (!recap) return res.json({ exists: false, status: 'none' });
    return res.json({
      exists: true,
      status: recap.status,
      ready: recap.status === 'ready' || recap.status === 'approved',
      approved: recap.status === 'approved',
      sent: Boolean(recap.sent_at),
      durationMs: recap.duration_ms || null,
      error: recap.last_error || null,
    });
  } catch (err) { return next(err); }
});

router.post('/:serviceId/recap-video/generate', async (req, res, next) => {
  try {
    if (process.env.PEST_RECAP !== 'true') return res.status(409).json({ error: 'recap rendering is disabled' });
    if (!(await recapOwnerOk(req, res))) return undefined;
    const result = await recapPipeline.enqueueRecap(req.params.serviceId, { force: Boolean(req.body?.force) });
    if (result.retired) return res.status(409).json({ error: 'Callback visits do not get a recap video while the re-service report is active.' });
    if (!result.ok) return res.status(503).json({ error: 'recap queue unavailable' });
    return res.json({ ok: true, status: result.recap?.status || 'pending' });
  } catch (err) { return next(err); }
});

router.post('/:serviceId/recap-video/approve', async (req, res, next) => {
  try {
    if (process.env.PEST_RECAP !== 'true') return res.status(409).json({ error: 'recap is disabled' });
    if (!(await recapOwnerOk(req, res))) return undefined;
    const result = await recapPipeline.approveRecap(req.params.serviceId, { approvedBy: recapVideoActor(req) });
    if (!result.ok) {
      const error = result.error === 'rerendering_greeting'
        ? 'This recap is being re-rendered with an updated greeting. Approve it again when it is ready.'
        : result.error;
      return res.status(409).json({ error, code: result.error });
    }
    // Approval sends the customer the watch-recap link (best-effort, idempotent).
    // sendRecap is idempotent + retryable, so a failed send leaves the recap
    // approved-but-unsent and the client surfaces a retry (sent:false).
    let sent = false;
    let sendError = null;
    try {
      const { sendRecap } = require('../services/service-report/recap-delivery');
      const send = await sendRecap(req.params.serviceId);
      sent = Boolean(send?.ok);
      if (!sent) sendError = send?.reason || 'send_failed';
    } catch (err) {
      sendError = err.message;
      logger.warn(`[dispatch] recap send failed for ${req.params.serviceId}: ${err.message}`);
    }
    return res.json({ ok: true, status: 'approved', sent, sendError });
  } catch (err) { return next(err); }
});

// Streams the rendered MP4 through this authed route (never a public S3 URL).
router.get('/:serviceId/recap-video/file', async (req, res, next) => {
  try {
    if (!(await recapOwnerOk(req, res))) return undefined;
    const recap = await recapPipeline.getRecap(req.params.serviceId);
    if (!recap?.s3_key) return res.status(404).end();
    const range = req.headers.range || null;
    const obj = await recapStorage.getRecapStream(recap.s3_key, range);
    if (!obj) return res.status(404).end();
    if (obj.rangeNotSatisfiable) return res.status(416).set('Accept-Ranges', 'bytes').end();
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', obj.contentType || 'video/mp4');
    res.setHeader('Cache-Control', 'no-store');
    if (range && obj.contentRange) {
      res.status(206).setHeader('Content-Range', obj.contentRange);
    }
    if (obj.size) res.setHeader('Content-Length', obj.size);
    obj.body.on('error', (streamErr) => {
      logger.warn(`[recap] video stream error: ${streamErr.message}`);
      if (!res.headersSent) res.status(502).end(); else res.destroy(streamErr);
    });
    return obj.body.pipe(res);
  } catch (err) { return next(err); }
});

// Tech-captured recap media — direct browser→S3 (presigned PUT). Same auth + gate.
router.post('/:serviceId/recap-media/presign', async (req, res, next) => {
  try {
    if (process.env.PEST_RECAP !== 'true') return res.status(409).json({ error: 'recap capture is disabled' });
    if (!(await recapOwnerOk(req, res))) return undefined;
    const { role, mediaType, contentType } = req.body || {};
    const result = await recapMedia.presignUpload({ scheduledServiceId: req.params.serviceId, role, mediaType, contentType, capturedBy: recapVideoActor(req) });
    return res.json(result);
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    return next(err);
  }
});

router.post('/:serviceId/recap-media/:mediaId/confirm', async (req, res, next) => {
  try {
    if (!(await recapOwnerOk(req, res))) return undefined;
    // Size/duration verified server-side (authoritative S3 size) in confirmUpload;
    // oversized/missing objects are dropped + rejected so they never hit the renderer.
    const result = await recapMedia.confirmUpload(req.params.mediaId, {
      scheduledServiceId: req.params.serviceId,
      durationMs: req.body?.durationMs,
    });
    if (!result.ok) {
      const failure = recapMedia.confirmFailure(result.reason);
      return res.status(failure.status).json({ error: failure.error });
    }
    return res.json({ ok: true, id: result.row.id, status: result.row.status });
  } catch (err) { return next(err); }
});

router.get('/:serviceId/recap-media', async (req, res, next) => {
  try {
    if (!(await recapOwnerOk(req, res))) return undefined;
    const items = await recapMedia.listMedia(req.params.serviceId);
    return res.json({ items });
  } catch (err) { return next(err); }
});

router.delete('/:serviceId/recap-media/:mediaId', async (req, res, next) => {
  try {
    if (!(await recapOwnerOk(req, res))) return undefined;
    const removed = await recapMedia.deleteMedia(req.params.mediaId, {
      scheduledServiceId: req.params.serviceId,
    });
    return res.json({ ok: Boolean(removed) });
  } catch (err) { return next(err); }
});

module.exports = router;
// Shared with admin-schedule's update-details opt-in reschedule notice, so
// its failed-send compensation is the same guarded re-arm this route uses
// (never a diverging local copy).
module.exports.captureReminderGuards = captureReminderGuards;
module.exports.mergeCardHoldPreviews = mergeCardHoldPreviews;
module.exports.cancelServiceFromBar = cancelServiceFromBar;
module.exports.applySeriesMoveEffects = applySeriesMoveEffects;
module.exports.syncRescheduleReminder = syncRescheduleReminder;
module.exports.broadcastVisitMove = broadcastVisitMove;
module.exports.recordBadPairOverrideIfNeeded = recordBadPairOverrideIfNeeded;
module.exports.reconcileSeriesMoveEffects = reconcileSeriesMoveEffects;
module.exports.rearmRescheduleReminderWindows = rearmRescheduleReminderWindows;
// Test surface for the reminder-time normalization (series-move incident).
module.exports.normalizeHHMM = normalizeHHMM;
module.exports.rescheduleReminderTime = rescheduleReminderTime;
module.exports.planVisitMoveForStaff = planVisitMoveForStaff;
module.exports.runPlannedVisitMove = runPlannedVisitMove;
module.exports.applyVisitMoveEffects = applyVisitMoveEffects;
module.exports.quickMoveReply = quickMoveReply;
module.exports._test = {
  pastRescheduleDateError,
  technicianPestRatingAllowedForService,
  customerHasPriorVisitOnLine,
  timeOnSiteEditPlan,
  reentryEditPlan,
  rearmRescheduleReminderWindows,
  captureReminderGuards,
  seriesNoticeDayOnly,
  renderSeriesDayBody,
  applyBatchRainOutSideEffects,
};
