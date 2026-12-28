'use strict';

// On-site Waves Assessment -> Visit 1 ("Treat-Today Switch", owner ruling 2026-12-14 "build now").
// Strictly gated by GATE_ESTIMATE_CONVERT_ONSITE_ASSESSMENT (dark by default).
// Keeps the Oct 21 protection (isAssessmentVisit never adopted) 100% literal:
// instead of mutating the $0 assessment row, acceptance closes the free
// assessment quietly and creates a fresh paid Visit 1 already `on_site` via
// the canonical createScheduledService contract.
const logger = require('./logger');
const featureGates = require('../config/feature-gates');
const { etDateString, dateOnlyString } = require('../utils/datetime-et');
const { isAssessmentVisit, scopeToAssessmentBookings } = require('./assessment-booking');
const { createScheduledService } = require('./booking/create-scheduled-service');
const { isSameDayFeeLine, stampSameDayFee } = require('./same-day-fee');

const OFFER_TTL_MINUTES = 30;
const OFFER_TTL_MS = OFFER_TTL_MINUTES * 60 * 1000;
const OFFER_JSON_KEY = 'onsiteAssessmentOffer';
const CLOSEOUT_HOLD_CODE = 'onsite_treat_today_hold';
// Stay <= VARCHAR(30) for scheduled_services.source_action and booking_source.
const BOOKING_ATTRIBUTION = 'estimate_onsite_assess';
const PAYMENT_TIMING_NOTICE = 'If you choose today, payment follows the billing option you select below — same-day visits bill once today\u2019s service finishes, or at acceptance if immediate prepay applies. Or pick any later day below.';

function paymentTimingNoticeForEstimate() {
  return PAYMENT_TIMING_NOTICE;
}

function parseData(raw) {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try { return JSON.parse(raw) || {}; } catch { return {}; }
  }
  return typeof raw === 'object' ? raw : {};
}

function isGateLive() {
  return featureGates.estimateConvertOnsiteAssessmentLive?.() === true;
}

function uniqueServiceRows(rows = []) {
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    // Prefer specific catalog/add-on identity first so distinct area add-ons
    // sharing service='area_addon' never collapse into one service count.
    const key = String(
      row.catalogServiceKey || row.addOnKey || row.addonKey || row.serviceKey || row.service || row.name || row.label || '',
    ).trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}

function arrOf(v) {
  return Array.isArray(v) ? v : [];
}

function collectRecurringRows(estData = {}, result = {}) {
  return [
    ...arrOf(result.recurring?.services),
    ...arrOf(estData.recurring?.services),
    ...arrOf(result.results?.recurring?.services),
    ...arrOf(result.lineItems).filter((li) => li && Number(li.annual) > 0),
  ];
}

function collectOneTimeRows(result = {}) {
  const ot = result.oneTime || result.one_time || {};
  const nested = result.results?.oneTime || {};
  const lineItemOneTime = arrOf(result.lineItems).filter(
    (li) => li && !(Number(li.annual) > 0) && Number(li.price ?? li.oneTime ?? li.amount) > 0,
  );
  return [
    ...arrOf(ot.items),
    ...arrOf(ot.specItems),
    ...arrOf(nested.items),
    ...arrOf(nested.specItems),
    ...arrOf(result.specItems),
    ...lineItemOneTime,
  ].filter((item) => item && item.onProg !== true && item.includedOnProgram !== true && !isSameDayFeeLine(item));
}

// Mirrors acceptanceServiceLists buckets (recurring, nested recurring,
// lineItems, oneTime items & specItems, nested oneTime, top-level specItems)
// so mixed quotes never slip through as single-service.
function extractEstimateServiceLists(estData = {}) {
  const result = estData?.result && typeof estData.result === 'object' ? estData.result : (estData || {});
  return {
    rec: uniqueServiceRows(collectRecurringRows(estData, result)),
    oneTime: uniqueServiceRows(collectOneTimeRows(result)),
  };
}

function hasSpecialEstimateFlag(estData = {}) {
  const flags = [
    estData.proposal?.enabled,
    estData.commercial?.enabled,
    estData.isCommercial,
    estData.commercialEstimatedPricing,
    estData.rodentGuaranteeOnly,
  ];
  return Boolean(estData.move?.moveId) || flags.some((flag) => flag === true);
}

function hasCommercialRowMarker(estData = {}) {
  if (String(estData.customerType || '').toLowerCase() === 'commercial') return true;
  if (require('./estimate-converter').estimateHasCommercialOneTime(estData)) return true;
  const { rec, oneTime } = extractEstimateServiceLists(estData);
  return [...rec, ...oneTime].some((row) => row?.isCommercial === true
    || String(row?.service || row?.serviceKey || row?.catalogServiceKey || '').toLowerCase().startsWith('commercial_'));
}

function isCommercialOrSpecialEstimate(estimate = {}, estData = {}) {
  if (!estimate || estimate.estimate_group_id) return true;
  if (hasSpecialEstimateFlag(estData) || hasCommercialRowMarker(estData)) return true;
  return require('./estimate-commercial-identity').isCommercialAutoAcceptEstimate({ ...estimate, estimate_data: estData });
}

// v1 covers strictly single-service residential estimates only (never mixed
// recurring + one-time bundles or multi-service combos, so a customer cannot
// pick a treatment the truck lacks equipment for).
function isSingleServiceTreatTodayEstimate(estimate = {}, rawData = null) {
  const estData = rawData || parseData(estimate?.estimate_data);
  if (isCommercialOrSpecialEstimate(estimate, estData)) return false;
  const { rec, oneTime } = extractEstimateServiceLists(estData);
  return rec.length + oneTime.length === 1;
}

function primaryEstimateServiceLabel(estimate = {}, rawData = null) {
  const estData = rawData || parseData(estimate?.estimate_data);
  const { rec, oneTime } = extractEstimateServiceLists(estData);
  const first = rec[0] || oneTime[0] || {};
  const label = first.name || first.serviceName || first.service_name || estimate?.service_interest;
  return String(label || 'First service visit').trim() || 'First service visit';
}

function currentEtHHMM(now = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false,
    }).formatToParts(now);
    const h = parts.find((p) => p.type === 'hour')?.value || '12';
    const m = parts.find((p) => p.type === 'minute')?.value || '00';
    return `${h === '24' ? '00' : h}:${m}`;
  } catch {
    return '12:00';
  }
}

function activeServiceListForPolicy(estData, treatAsOneTime) {
  const { rec, oneTime } = extractEstimateServiceLists(estData);
  if (treatAsOneTime) return oneTime.length ? oneTime : [{ service: 'one_time_pest', name: 'One-Time Pest Control' }];
  return rec.length ? rec : oneTime;
}

function policyKeysAndLabels(activeList, catalogRow) {
  // Supply one canonical identity per selected service (never prepend the
  // resolved catalog key onto the raw estimate key, which would double the
  // count and trip PACKAGE_COMBO_UNSUPPORTED on single-service quotes).
  if (catalogRow?.service_key) {
    return {
      serviceKeys: [catalogRow.service_key],
      serviceLabels: [catalogRow.name || activeList[0]?.name || activeList[0]?.label].filter(Boolean),
    };
  }
  const serviceKeys = activeList.map((r) => r.service || r.serviceKey || r.catalogServiceKey).filter(Boolean);
  const serviceLabels = activeList.map((r) => r.name || r.label).filter(Boolean);
  return { serviceKeys, serviceLabels };
}

function violatesTreatTodayBookingPolicy(estimate, estData, { now = new Date(), catalogRow = null, treatAsOneTime = false } = {}) {
  const today = etDateString(now);
  const planOffer = require('./plan-offer-estimate').planOfferOf(estData);
  const floorDate = dateOnlyString(planOffer?.firstVisitFrom);
  if (floorDate && today < floorDate) {
    return 'plan_offer_date_floor';
  }
  const activeList = activeServiceListForPolicy(estData, treatAsOneTime);
  const { serviceKeys, serviceLabels } = policyKeysAndLabels(activeList, catalogRow);
  const verdict = require('./scheduling/service-booking-policy').evaluateBookingSlotPolicy({
    serviceKeys,
    serviceLabels,
    date: today,
    startTime: currentEtHHMM(now),
    durationMinutes: Number(catalogRow?.default_duration_minutes) || 60,
    enforceDurationCutoff: true,
    enforceFunnelCombo: true,
    // The two-day prep notice is for online booking; a technician already in the home can treat roaches now, as before.
    enforcePrepLead: catalogRow?.service_key !== 'cockroach_control',
  });
  return verdict?.ok === false ? (verdict.code || 'booking_policy_refused') : null;
}

async function resolveAssessmentAddressKey(conn, scopeKeys, estimate, assessment) {
  let candKey = scopeKeys.candidateKey(
    assessment.service_address_line1, assessment.service_address_line2,
    assessment.service_address_city, assessment.service_address_zip,
  );
  if (candKey) return candKey;
  // When the assessment names a property_id, read ONLY that property's address
  // (never substitute the customer's primary address for a secondary property).
  if (assessment.property_id) {
    const prop = await conn('customer_properties')
      .where({ id: assessment.property_id })
      .first('address_line1', 'address_line2', 'city', 'zip')
      .catch(() => null);
    return prop ? scopeKeys.candidateKey(prop.address_line1, prop.address_line2, prop.city, prop.zip) : '';
  }
  if (!estimate.customer_id) return '';
  // Reject primary-address fallback if the customer has multiple properties on file.
  const propRows = await conn('customer_properties')
    .where({ customer_id: estimate.customer_id })
    .limit(2)
    .select('id')
    .catch(() => []);
  if (propRows.length > 1) return '';
  const cust = await conn('customers').where({ id: estimate.customer_id })
    .first('address_line1', 'address_line2', 'city', 'zip').catch(() => null);
  return cust ? scopeKeys.primaryKey(cust.address_line1, cust.address_line2, cust.city, cust.zip) : '';
}

async function assessmentMatchesEstimateProperty(conn, estimate, assessment) {
  if (!estimate || !assessment) return false;
  if (estimate.property_id && assessment.property_id) {
    return String(estimate.property_id) === String(assessment.property_id);
  }
  const {
    makeEstimateScopeKeys, sameScopeKey, scopeKeyLacksLocality, scopeKeysShareLocality,
  } = require('./estimate-property-linkage');
  const scopeKeys = makeEstimateScopeKeys(estimate.address);
  // Fail closed when neither property_id nor a parseable service address proves
  // the assessment and estimate are for the same premises (multi-property safety).
  if (!scopeKeys?.estimateKey) return false;
  const candKey = await resolveAssessmentAddressKey(conn, scopeKeys, estimate, assessment);
  if (!candKey || scopeKeyLacksLocality(candKey)) return false;
  if (scopeKeyLacksLocality(scopeKeys.estimateKey)) return sameScopeKey(candKey, scopeKeys.estimateKey);
  return sameScopeKey(candKey, scopeKeys.estimateKey) && scopeKeysShareLocality(candKey, scopeKeys.estimateKey);
}

// Durable check: did this technician start driving to or arrive at another
// stop after the offer was armed? Ends the 30-min offer immediately with zero
// hooks required in admin-schedule.js.
async function techStartedAnotherStopSince(conn, { technicianId, assessmentId, sinceIso, today }) {
  if (!technicianId || !sinceIso) return false;
  const sinceDate = new Date(sinceIso);
  if (Number.isNaN(sinceDate.getTime())) return false;
  const other = await conn('scheduled_services')
    .where({ technician_id: technicianId, scheduled_date: today || etDateString() })
    .whereNot({ id: assessmentId })
    .andWhere((q) => {
      q.where('en_route_at', '>', sinceDate)
        .orWhere('arrived_at', '>', sinceDate);
    })
    .first('id');
  return Boolean(other);
}

function assessmentCarriesCharge(row) {
  if (!row) return true;
  const price = row.estimated_price != null ? Number(row.estimated_price) : Number(row.primary_line_price);
  return price > 0 || Number(row.prepaid_amount) > 0;
}

function assessmentConversionKey(assessmentId) {
  return `onsite-assess-v1:${assessmentId}`;
}

async function assessmentAlreadyConsumed(conn, assessmentId) {
  if (!assessmentId) return false;
  const existing = await conn('scheduled_services')
    .where({ idempotency_key: assessmentConversionKey(assessmentId) })
    .first('id');
  return Boolean(existing);
}

async function assessmentHasLinkedInvoice(conn, assessmentId) {
  if (!assessmentId) return true;
  const inv = await conn('invoices')
    .where({ scheduled_service_id: assessmentId })
    .whereNotIn('status', ['void', 'cancelled'])
    .first('id');
  return Boolean(inv);
}

function isLiveOnsiteAssessmentRow(row, { customerId, today }) {
  if (!row) return false;
  if (String(row.status || '') !== 'on_site' || !row.arrived_at) return false;
  if (dateOnlyString(row.scheduled_date) !== today) return false;
  if (row.source_estimate_id != null || row.is_callback === true) return false;
  if (customerId && String(row.customer_id || '') !== String(customerId)) return false;
  if (assessmentCarriesCharge(row)) return false;
  return isAssessmentVisit(row);
}

async function matchesEligibleAssessmentCandidate(conn, { row, estimate, today, expectedVisitId }) {
  if (expectedVisitId && String(row.id) !== String(expectedVisitId)) return false;
  if (!isLiveOnsiteAssessmentRow(row, { customerId: estimate.customer_id, today })) return false;
  if (await assessmentHasLinkedInvoice(conn, row.id)) return false;
  if (await assessmentAlreadyConsumed(conn, row.id)) return false;
  if (!(await assessmentMatchesEstimateProperty(conn, estimate, row))) return false;
  // Block arming/rearming if the assigned technician already started driving
  // to or arrived at another stop after arriving at this assessment.
  const departed = await techStartedAnotherStopSince(conn, {
    technicianId: row.technician_id || null,
    assessmentId: row.id,
    sinceIso: row.arrived_at,
    today,
  });
  return !departed;
}

async function findEligibleOnsiteAssessment(conn, estimate, rawData = null, { now = new Date(), expectedVisitId = null } = {}) {
  if (!isGateLive() || !estimate?.customer_id) return null;
  const estData = rawData || parseData(estimate.estimate_data);
  if (!isSingleServiceTreatTodayEstimate(estimate, estData)) return null;
  const today = etDateString(now);
  const candidates = await scopeToAssessmentBookings(
    conn('scheduled_services')
      .leftJoin('services', 'services.id', 'scheduled_services.service_id')
      .where('scheduled_services.customer_id', estimate.customer_id)
      .where('scheduled_services.status', 'on_site')
      .whereNotNull('scheduled_services.arrived_at')
      .where('scheduled_services.scheduled_date', today)
      .whereNull('scheduled_services.source_estimate_id')
      .whereRaw('scheduled_services.is_callback IS NOT TRUE'),
  )
    .select('scheduled_services.*', 'services.service_key as catalog_service_key', 'services.name as catalog_service_name')
    .orderBy('scheduled_services.arrived_at', 'desc')
    .limit(5);

  for (const row of candidates) {
    if (await matchesEligibleAssessmentCandidate(conn, { row, estimate, today, expectedVisitId })) return row;
  }
  return null;
}

function readOfferRecord(estData = {}) {
  const offer = estData?.[OFFER_JSON_KEY];
  if (!offer || typeof offer !== 'object' || !offer.visitId || !offer.armedAt || !offer.expiresAt) return null;
  return offer;
}

async function loadAssessmentRow(conn, visitId, forUpdate = false) {
  const query = conn('scheduled_services')
    .leftJoin('services', 'services.id', 'scheduled_services.service_id')
    .where('scheduled_services.id', visitId)
    .select('scheduled_services.*', 'services.service_key as catalog_service_key', 'services.name as catalog_service_name');
  if (forUpdate && typeof query.forUpdate === 'function') query.forUpdate('scheduled_services');
  return query.first();
}

function offerExpiryMs(offer, now) {
  const expiresMs = new Date(offer.expiresAt).getTime();
  return Number.isFinite(expiresMs) && now.getTime() <= expiresMs ? expiresMs : null;
}

async function validateOfferAssessmentLive(conn, { estimate, assessment, offer, today }) {
  if (!isLiveOnsiteAssessmentRow(assessment, { customerId: estimate.customer_id, today })) {
    return 'assessment_not_onsite';
  }
  if (offer.technicianId && String(assessment.technician_id || '') !== String(offer.technicianId)) {
    return 'assessment_reassigned';
  }
  if (await assessmentHasLinkedInvoice(conn, assessment.id)) {
    return 'assessment_has_invoice';
  }
  if (await assessmentAlreadyConsumed(conn, assessment.id)) {
    return 'assessment_already_converted';
  }
  if (!(await assessmentMatchesEstimateProperty(conn, estimate, assessment))) {
    return 'property_mismatch';
  }
  // Check departure from the earlier of assessment.arrived_at and offer.armedAt
  // so rearming after the tech started another stop can never revive the offer.
  const sinceIso = assessment.arrived_at || offer.armedAt;
  const techMoved = await techStartedAnotherStopSince(conn, {
    technicianId: assessment.technician_id || offer.technicianId || null,
    assessmentId: assessment.id,
    sinceIso,
    today,
  });
  return techMoved ? 'tech_left_for_next_stop' : null;
}

async function resolveLiveOnsiteAssessmentOffer(conn, estimate, rawData = null, { now = new Date(), forUpdateAssessment = false } = {}) {
  if (!isGateLive()) return { live: false, reason: 'gate_off' };
  const estData = rawData || parseData(estimate?.estimate_data);
  const offer = readOfferRecord(estData);
  if (!offer) return { live: false, reason: 'not_armed' };
  const expiresMs = offerExpiryMs(offer, now);
  if (!expiresMs) return { live: false, reason: 'expired' };
  if (!isSingleServiceTreatTodayEstimate(estimate, estData)) return { live: false, reason: 'not_single_service' };
  const policyRefusal = violatesTreatTodayBookingPolicy(estimate, estData, { now });
  if (policyRefusal) return { live: false, reason: policyRefusal };

  const today = etDateString(now);
  const assessment = await loadAssessmentRow(conn, offer.visitId, forUpdateAssessment);
  const refusal = await validateOfferAssessmentLive(conn, { estimate, assessment, offer, today });
  if (refusal) return { live: false, reason: refusal };

  // Public shape strictly strips armedBy / internal audit fields.
  return {
    live: true,
    assessment,
    offer,
    publicOffer: {
      visitId: String(assessment.id),
      scheduledDate: today,
      serviceLabel: primaryEstimateServiceLabel(estimate, estData),
      paymentNote: paymentTimingNoticeForEstimate(),
      expiresAt: new Date(expiresMs).toISOString(),
    },
  };
}

function isVisitHoldCandidate(visit, today) {
  if (!visit?.id || !visit?.customer_id) return false;
  if (String(visit.status || '') !== 'on_site' || !visit.arrived_at) return false;
  return dateOnlyString(visit.scheduled_date) === today;
}

// Used by assessment-estimate-closeout.js (both in closeOne and under row lock
// in recheckLockedAssessment) so the 10-minute sweep never closes an assessment
// while a live 30-minute Treat-Today offer is active.
async function hasActiveTreatTodayHold(conn, visit, { now = new Date() } = {}) {
  const today = etDateString(now);
  if (!isGateLive() || !isVisitHoldCandidate(visit, today)) return false;
  if (await assessmentAlreadyConsumed(conn, visit.id)) return false;
  const rows = await conn('estimates')
    .where({ customer_id: visit.customer_id })
    .whereNotIn('status', ['accepted', 'declined', 'expired'])
    .whereNull('archived_at')
    .whereRaw("estimate_data->'onsiteAssessmentOffer'->>'visitId' = ?", [String(visit.id)])
    .select('id', 'estimate_data');

  for (const row of rows) {
    const offer = readOfferRecord(parseData(row.estimate_data));
    if (!offer || !offerExpiryMs(offer, now)) continue;
    const techMoved = await techStartedAnotherStopSince(conn, {
      technicianId: visit.technician_id || offer.technicianId || null,
      assessmentId: visit.id,
      sinceIso: visit.arrived_at || offer.armedAt,
      today,
    });
    if (!techMoved) return true;
  }
  return false;
}

async function buildSendPreviewOffer(conn, estimate, { now = new Date() } = {}) {
  if (!isGateLive() || !estimate?.customer_id) return null;
  const estData = parseData(estimate.estimate_data);
  if (!isSingleServiceTreatTodayEstimate(estimate, estData)) return null;
  const assessment = await findEligibleOnsiteAssessment(conn, estimate, estData, { now });
  if (!assessment) return null;
  const existing = await resolveLiveOnsiteAssessmentOffer(conn, estimate, estData, { now });
  return {
    eligible: true,
    active: existing.live && String(existing.assessment?.id) === String(assessment.id),
    visitId: String(assessment.id),
    expiresAt: existing.live ? existing.publicOffer.expiresAt : null,
    serviceLabel: primaryEstimateServiceLabel(estimate, estData),
    ttlMinutes: OFFER_TTL_MINUTES,
  };
}

async function disableOnsiteOfferForEstimate(conn, { estimate, estData, expectedVisitId }) {
  const existing = readOfferRecord(estData);
  if (expectedVisitId && existing && String(existing.visitId) !== String(expectedVisitId)) {
    return {
      ok: false,
      status: 403,
      code: 'OFFER_BELONGS_TO_OTHER_VISIT',
      error: 'This Treat today offer belongs to another visit.',
    };
  }
  const q = conn('estimates').where({ id: estimate.id });
  if (expectedVisitId) {
    q.whereRaw(
      "(estimate_data->'onsiteAssessmentOffer'->>'visitId' IS NULL OR estimate_data->'onsiteAssessmentOffer'->>'visitId' = ?)",
      [String(expectedVisitId)],
    );
  }
  const updated = await q.update({
    estimate_data: conn.raw("COALESCE(estimate_data, '{}'::jsonb) - ?", [OFFER_JSON_KEY]),
    updated_at: conn.fn.now(),
  });
  if (expectedVisitId && updated === 0) {
    return {
      ok: false,
      status: 409,
      code: 'OFFER_BELONGS_TO_OTHER_VISIT',
      error: 'This Treat today offer changed to another visit.',
    };
  }
  return { ok: true, active: false, visitId: null, expiresAt: null };
}

async function setOnsiteAssessmentOffer(conn, { estimate, enabled, armedBy = null, expectedVisitId = null, now = new Date() }) {
  if (!isGateLive()) return { ok: false, status: 404, code: 'FEATURE_DISABLED', error: 'On-site assessment conversion is turned off.' };
  if (!estimate?.id) return { ok: false, status: 404, code: 'NOT_FOUND', error: 'Estimate not found.' };
  const estData = parseData(estimate.estimate_data);
  if (!enabled) {
    return disableOnsiteOfferForEstimate(conn, { estimate, estData, expectedVisitId });
  }
  const policyRefusal = violatesTreatTodayBookingPolicy(estimate, estData, { now });
  if (policyRefusal) {
    return {
      ok: false,
      status: 409,
      code: 'ONSITE_ASSESSMENT_NOT_ELIGIBLE',
      error: 'This service cannot be booked for same-day treatment today.',
    };
  }
  const assessment = await findEligibleOnsiteAssessment(conn, estimate, estData, { now, expectedVisitId });
  if (!assessment) {
    return {
      ok: false,
      status: 409,
      code: 'ONSITE_ASSESSMENT_NOT_ELIGIBLE',
      error: 'No active On Site Waves Assessment at this property today for a single-service quote.',
    };
  }
  const armedAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + OFFER_TTL_MS).toISOString();
  const payload = {
    visitId: String(assessment.id),
    armedAt,
    expiresAt,
    armedBy: armedBy ? String(armedBy) : null,
    technicianId: assessment.technician_id ? String(assessment.technician_id) : null,
  };
  await conn('estimates').where({ id: estimate.id }).update({
    estimate_data: conn.raw("COALESCE(estimate_data, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ [OFFER_JSON_KEY]: payload })]),
    updated_at: conn.fn.now(),
  });
  return { ok: true, active: true, visitId: payload.visitId, expiresAt };
}

function addMinutesToWindowStart(windowStart, minutes) {
  const m = String(windowStart || '').match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const total = Math.min(23 * 60 + 59, Number(m[1]) * 60 + Number(m[2]) + Math.max(15, Number(minutes) || 60));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}:00`;
}

function isNonAssessmentCatalogRow(row) {
  return Boolean(row) && !isAssessmentVisit({ catalog_service_key: row.service_key, catalog_service_name: row.name });
}

function candidateCatalogKeyForLine(line, selectedFrequency, treatAsOneTime) {
  if (treatAsOneTime) {
    // Only synthesize one_time_pest when a recurring pest quote had no stored
    // one-time row (show_one_time_option toggle) or explicitly named pest_control.
    if (!line) return 'one_time_pest';
    const rawKey = String(line.catalogServiceKey || line.serviceKey || line.service || '').trim().toLowerCase();
    if (!rawKey) return null;
    return rawKey === 'pest_control' ? 'one_time_pest' : rawKey;
  }
  if (!line) return null;
  const converter = require('./estimate-converter');
  return converter.remainingUnitCatalogKey(line, selectedFrequency);
}

async function resolveTargetCatalogForVisit1(trx, { estimate, estData, selectedFrequency, treatAsOneTime }) {
  const { rec, oneTime } = extractEstimateServiceLists(estData);
  // Never fall back to a recurring quarterly row when customer selected one-time mode.
  const line = treatAsOneTime ? (oneTime[0] || null) : (rec[0] || oneTime[0] || null);
  const candidateKey = candidateCatalogKeyForLine(line, selectedFrequency, treatAsOneTime);
  if (candidateKey) {
    const byKey = await trx('services').where({ service_key: candidateKey, is_active: true }).whereRaw('is_archived IS NOT TRUE')
      .first('id', 'name', 'service_key', 'category', 'default_duration_minutes');
    if (isNonAssessmentCatalogRow(byKey)) return byKey;
  }
  const label = treatAsOneTime && !oneTime.length ? 'One-Time Pest Control' : primaryEstimateServiceLabel(estimate, estData);
  const byName = await trx('services').whereRaw('LOWER(name) = LOWER(?)', [label]).where({ is_active: true }).whereRaw('is_archived IS NOT TRUE')
    .first('id', 'name', 'service_key', 'category', 'default_duration_minutes');
  return isNonAssessmentCatalogRow(byName) ? byName : null;
}

const ASSESSMENT_ADDRESS_COLS = [
  'service_address_line1',
  'service_address_line2',
  'service_address_city',
  'service_address_state',
  'service_address_zip',
  'service_lat',
  'service_lng',
];

function assignPresent(row, pairs) {
  for (const [key, value] of pairs) {
    if (value != null && value !== '') row[key] = value;
  }
}

function assignOptionalVisitFields(row, { assessment, estimate, catalogRow, cols, now, windowStart, windowEnd }) {
  assignPresent(row, [
    ['property_id', cols.property_id ? (assessment.property_id || estimate.property_id) : null],
    ['technician_id', assessment.technician_id],
    ['window_start', windowStart],
    ['window_end', windowEnd],
    ['zone', assessment.zone],
    ['service_id', catalogRow?.id],
    ['service_key_snapshot', cols.service_key_snapshot ? catalogRow?.service_key : null],
    ['service_category_snapshot', cols.service_category_snapshot ? catalogRow?.category : null],
    ['arrived_at', cols.arrived_at ? now : null],
    ['actual_start_time', cols.actual_start_time ? now : null],
    // Mark canonical tracker state & stamp en-route/arrival SMS guards so
    // starting the technician timer on Visit 1 never fires a second arrival text.
    ['track_state', cols.track_state ? 'on_property' : null],
    ['track_sms_sent_at', cols.track_sms_sent_at ? now : null],
    ['arrival_sms_sent_at', cols.arrival_sms_sent_at ? now : null],
  ]);
  assignPresent(row, ASSESSMENT_ADDRESS_COLS.map((key) => [key, cols[key] ? assessment[key] : null]));
}

function buildFreshVisit1InsertData({
  assessment, estimate, customerId, catalogRow, serviceLabel, today, now,
  visitEstimatedPrice, paymentMethodPreference, cols,
}) {
  const duration = Number(catalogRow?.default_duration_minutes) || 60;
  const windowStart = assessment.window_start || null;
  const windowEnd = addMinutesToWindowStart(windowStart, duration) || assessment.window_end || null;
  const finitePrice = visitEstimatedPrice != null && Number.isFinite(Number(visitEstimatedPrice))
    ? Number(visitEstimatedPrice)
    : null;
  const row = {
    customer_id: customerId,
    scheduled_date: today,
    service_type: catalogRow?.name || serviceLabel,
    status: 'on_site',
    estimated_duration_minutes: duration,
    estimated_price: finitePrice,
    source_estimate_id: estimate.id,
    payment_method_preference: paymentMethodPreference || 'pay_at_visit',
    notes: `Started on site right after Waves Assessment (estimate #${estimate.id}).`,
  };
  assignOptionalVisitFields(row, { assessment, estimate, catalogRow, cols, now, windowStart, windowEnd });
  if (finitePrice != null) {
    require('./member-free-wasp-usage').stampCommittedVisitPrice(row, finitePrice, estimate);
  }
  return row;
}

async function estimateAlreadyHasActiveBookedVisit(trx, estimateId, idempotencyKey) {
  const existing = await trx('scheduled_services')
    .where({ source_estimate_id: estimateId })
    .whereNotIn('status', ['cancelled', 'no_show', 'skipped', 'rescheduled'])
    .first('id', 'idempotency_key');
  if (!existing) return false;
  return !idempotencyKey || String(existing.idempotency_key || '') !== String(idempotencyKey);
}

async function resolveCreatedVisit1(trx, { created, idempotencyKey, estimateId }) {
  if (created || !idempotencyKey) return created;
  const existing = await trx('scheduled_services').where({ idempotency_key: idempotencyKey }).first();
  if (!existing || String(existing.source_estimate_id || '') !== String(estimateId)) {
    const err = new Error('Your tech has left — please pick a day below.');
    err.status = 409;
    err.code = 'ONSITE_ASSESSMENT_UNAVAILABLE';
    throw err;
  }
  return existing;
}

async function createOnsiteVisit1FromAssessment(trx, {
  assessment, estimate, estData, customerId, selectedFrequency, treatAsOneTime,
  paymentMethodPreference, visitEstimatedPrice, now = new Date(),
}) {
  const today = etDateString(now);
  const cols = await trx('scheduled_services').columnInfo();
  const idempotencyKey = cols.idempotency_key ? assessmentConversionKey(assessment.id) : undefined;
  if (await estimateAlreadyHasActiveBookedVisit(trx, estimate.id, idempotencyKey)) {
    const err = new Error('This estimate already has a scheduled visit — please refresh the page.');
    err.status = 409;
    err.code = 'ONSITE_ASSESSMENT_UNAVAILABLE';
    throw err;
  }
  const catalogRow = await resolveTargetCatalogForVisit1(trx, { estimate, estData, selectedFrequency, treatAsOneTime });
  const { oneTime } = extractEstimateServiceLists(estData);
  if (treatAsOneTime && oneTime.length > 0 && !catalogRow) {
    const err = new Error('Your tech has left — please pick a day below.');
    err.status = 409;
    err.code = 'ONSITE_ASSESSMENT_UNAVAILABLE';
    throw err;
  }
  const policyRefusal = violatesTreatTodayBookingPolicy(estimate, estData, { now, catalogRow, treatAsOneTime });
  if (policyRefusal) {
    const err = new Error('Your tech has left — please pick a day below.');
    err.status = 409;
    err.code = 'ONSITE_ASSESSMENT_UNAVAILABLE';
    throw err;
  }
  const serviceLabel = treatAsOneTime && !oneTime.length
    ? 'One-Time Pest Control'
    : primaryEstimateServiceLabel(estimate, estData);
  const insertData = buildFreshVisit1InsertData({
    assessment, estimate, customerId, catalogRow, serviceLabel, today, now,
    visitEstimatedPrice, treatAsOneTime, paymentMethodPreference, cols,
  });
  let created = await createScheduledService({
    trx,
    insertData: stampSameDayFee(insertData, { estimate, serviceMode: treatAsOneTime ? 'one_time' : 'recurring', visitDate: today }),
    cols,
    source: { sourceAction: BOOKING_ATTRIBUTION, bookingSource: BOOKING_ATTRIBUTION },
    idempotencyKey,
  });
  created = await resolveCreatedVisit1(trx, { created, idempotencyKey, estimateId: estimate.id });
  // Clear offer atomically so it can never re-trigger.
  await trx('estimates').where({ id: estimate.id }).update({
    estimate_data: trx.raw("COALESCE(estimate_data, '{}'::jsonb) - ?", [OFFER_JSON_KEY]),
  });
  try {
    await require('./package-followup-booking').ensurePackageFollowUpVisit({ trx, primary: created });
  } catch { /* savepoint-isolated; never blocks Visit 1 */ }
  try {
    // Same job, new visit row: the on-site contact and the "Before you go" lines come along. No automatic texts are copied.
    await trx.transaction((sp) => require('./visit-call-notes').copyForReplacement(sp, { fromVisitId: assessment.id, toVisitId: created.id }));
  } catch { /* savepoint-isolated; never blocks Visit 1 */ }
  try {
    await require('./inspection-credit').markBookingForInspectionCredit(trx, {
      customerId, scheduledServiceId: created.id, source: 'estimate_accept', restamp: true,
    });
  } catch { /* never blocks conversion */ }
  return created;
}

function formatCustomerShortName(raw) {
  const trimmed = String(raw || 'Customer').trim();
  const parts = trimmed.split(/\s+/);
  return parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1][0]}.` : trimmed;
}

async function alertOpenAssessmentFallback({ assessment, freshVisit1, estimate, customerId, schedDate, shortName, reason }) {
  try {
    const action = `close open assessment for ${shortName}`.slice(0, 48).trim();
    await require('./admin-alert-compose').raiseAdminAlert(
      'schedule',
      {
        area: 'Schedule',
        action,
        why: 'Visit 1 started on site but the original free assessment stayed open and needs manual closeout.',
        severity: 'needs-you',
        who: 'person',
        subject: { type: 'visit', id: String(assessment.id) },
        doneWhen: 'visit_completed',
        link: `/admin/schedule?date=${schedDate}`,
      },
      {
        bell: true,
        dedupeKey: `onsite-assess-open:${assessment.id}`,
        metadata: { customerId, estimateId: estimate?.id, assessmentId: assessment.id, visitId: freshVisit1.id, closeoutReason: reason },
      },
    );
  } catch (err) {
    logger.warn(`[onsite-assessment-treat-today] open-assessment alert failed for ${assessment.id}: ${err.message}`);
  }
}

async function attemptQuietAssessmentClose(assessment, now) {
  try {
    const outcome = await require('./assessment-estimate-closeout').closeAssessment(assessment, { today: etDateString(now), now });
    if (outcome?.closed === true) return null;
    const reason = outcome?.code || `status_${outcome?.status || 'refused'}`;
    logger.warn(`[onsite-assessment-treat-today] assessment ${assessment.id} stayed open (${reason})`);
    return reason;
  } catch (err) {
    logger.warn(`[onsite-assessment-treat-today] quiet close of assessment ${assessment.id} failed: ${err.message}`);
    return 'error';
  }
}

async function notifyAssignedTechVisit1({ techId, shortName, freshVisit1, assessment, estimate, customerId, schedDate, closeoutReason }) {
  if (!techId) return;
  const svcName = freshVisit1.service_type || 'Visit 1';
  const noteSuffix = closeoutReason ? ' Office was alerted to close the free assessment.' : ' Free assessment closed quietly.';
  const { sendTechNotification, pushFieldTechnician } = require('./tech-notify');
  const written = await sendTechNotification(techId, {
    type: 'onsite_assessment_visit1',
    message: `${shortName} approved Treat today (${svcName}) — refresh your route to complete Visit 1.${noteSuffix}`,
    payload: {
      customerId,
      estimateId: estimate?.id || null,
      assessmentId: assessment.id,
      visit_id: freshVisit1.id,
      scheduled_date: schedDate,
      service_type: svcName,
      customer_name: shortName,
      assessmentClosed: !closeoutReason,
    },
  });
  if (written && !require('./tech-alerts').techAlertsOn()) {
    // The free visit that stayed open already rang the office.
    if (!closeoutReason) await require('./tech-alerts').tellOffice({
      technicianId: techId, customer: shortName, customerId, key: `treat-today:${freshVisit1.id}`, subject: { type: 'visit', id: String(freshVisit1.id) }, banner: false,
      say: (who) => `${who} approved Treat today`, why: (tech) => `${svcName} is on ${tech}'s route now, while the truck is there`,
      link: `/admin/dispatch?tab=schedule&date=${schedDate}&appointment=${freshVisit1.id}`,
    });
  } else if (written) {
    await pushFieldTechnician(techId, { title: `${shortName} approved Treat today`, body: svcName, techAlert: 'tech_treat_today', tag: `treat-today-${freshVisit1.id}` });
  }
}

// Post-commit, fail-soft: close the original free Waves Assessment quietly
// (zero customer comms/invoice/report), deliver a tech-visible notification
// directly to the assigned technician's Tech PWA, and raise an actionable
// office alert if the free assessment could not be closed automatically.
async function finalizeOnsiteAssessmentAfterAccept({ assessment, freshVisit1, estimate, customerId, now = new Date() }) {
  if (!assessment?.id || !freshVisit1?.id) return;
  const schedDate = dateOnlyString(freshVisit1.scheduled_date) || etDateString(now);
  const shortName = formatCustomerShortName(estimate?.customer_name);
  const closeoutReason = await attemptQuietAssessmentClose(assessment, now);
  if (closeoutReason) {
    await alertOpenAssessmentFallback({ assessment, freshVisit1, estimate, customerId, schedDate, shortName, reason: closeoutReason });
  }
  const techId = freshVisit1.technician_id || assessment.technician_id || null;
  await notifyAssignedTechVisit1({ techId, shortName, freshVisit1, assessment, estimate, customerId, schedDate, closeoutReason });
}

function escapeHtmlBasic(str) {
  return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function renderPublicTreatTodayHtml(publicOffer) {
  if (!publicOffer?.visitId) return '';
  const svc = escapeHtmlBasic(publicOffer.serviceLabel || 'Visit 1');
  const note = escapeHtmlBasic(publicOffer.paymentNote || paymentTimingNoticeForEstimate());
  return `
      <div class="onsite-treat-today-card" id="onsite-treat-today-card" style="border:1.5px solid #0f6b5b;background:#f2faf8;border-radius:12px;padding:14px 16px;margin-bottom:14px;">
        <div style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:#0f6b5b;margin-bottom:4px;">Your tech is on site now</div>
        <div style="font-size:16px;font-weight:700;margin-bottom:4px;">Want us to do Visit 1 (${svc}) today?</div>
        <p class="card-sub" style="margin:0 0 10px;font-size:13.5px;">${note}</p>
        <div id="treat-today-selected-banner" style="display:none;background:#e6f4f1;border:1px solid #0f6b5b;color:#0b4f43;border-radius:8px;padding:9px 12px;font-size:13.5px;font-weight:600;margin-bottom:10px;">Selected: Treating today while your tech is here. Choose payment below to finish.</div>
        <div style="display:flex;flex-wrap:wrap;gap:8px;">
          <button type="button" class="pay-pref-btn primary" id="treat-today-select-btn" style="flex:1 1 200px;"><span class="pay-pref-title">Treat today while tech is here</span></button>
          <button type="button" class="pay-pref-btn" id="treat-today-other-day-btn" style="display:none;flex:1 1 160px;"><span class="pay-pref-title">Pick a different day</span></button>
        </div>
      </div>`;
}

// Early pre-validation for PUT /:token/accept BEFORE relaxing any annual-prepay,
// plan_start, deposit, or card-hold appointment guard. Rejects conflicting
// scheduling params and unsupported accept modes (invoice-mode, commercial,
// termite sign-before-pay, multi-service bundles, gate OFF).
function validateTreatTodayAcceptRequest({
  treatTodayAssessmentId, slotId, existingAppointmentId, estimate, estData,
  billByInvoice, isCommercialAccept, paymentMethodPreference,
}) {
  if (!treatTodayAssessmentId) return { active: false, refuse: false };
  if (slotId || existingAppointmentId) {
    return {
      active: false,
      refuse: true,
      status: 400,
      body: { error: 'Cannot combine Treat today with another appointment or time slot.' },
    };
  }
  const termiteSignBeforePay = require('./estimate-converter')
    .isTermiteAnnualSignBeforePayAccept(estimate, estData, paymentMethodPreference);
  const blockedMode = !isGateLive() || billByInvoice || isCommercialAccept || termiteSignBeforePay
    || !isSingleServiceTreatTodayEstimate(estimate, estData);
  if (blockedMode) {
    return {
      active: false,
      refuse: true,
      status: 409,
      body: { error: 'Your tech has left — please pick a day below.', code: 'ONSITE_ASSESSMENT_UNAVAILABLE' },
    };
  }
  return { active: true, refuse: false };
}

// Accept-path transaction helper: callers acquire acquireScheduledInvoiceMintLock
// at Rung 5 (before any customer/estimate row locks to avoid ABBA deadlocks;
// the call below is a reentrant no-op when pre-acquired, and guarantees safety
// for standalone unit callers). Enforces lockCatalogIdentity -> FOR UPDATE,
// re-validates the 30-min live offer & booking policy under lock, and creates
// the fresh paid Visit 1 already on_site.
async function acceptOnsiteAssessmentVisit1(trx, {
  treatTodayAssessmentId, estimate, estData, customerId, selectedFrequency,
  treatAsOneTime, paymentMethodPreference, visitEstimatedPrice, mintLockPreAcquired = false, now = new Date(),
}) {
  await require('./scheduling/catalog-lock').lockCatalogIdentity(trx);
  if (!mintLockPreAcquired) {
    await require('./scheduled-invoice-mint').acquireScheduledInvoiceMintLock(trx, treatTodayAssessmentId);
  }
  const check = await resolveLiveOnsiteAssessmentOffer(
    trx, { ...estimate, customer_id: customerId }, estData, { now, forUpdateAssessment: true },
  );
  if (!check.live || String(check.assessment?.id) !== String(treatTodayAssessmentId)) {
    const err = new Error('Your tech has left — please pick a day below.');
    err.status = 409;
    err.code = 'ONSITE_ASSESSMENT_UNAVAILABLE';
    throw err;
  }
  const freshVisit1 = await createOnsiteVisit1FromAssessment(trx, {
    assessment: check.assessment,
    estimate,
    estData,
    customerId,
    selectedFrequency,
    treatAsOneTime,
    paymentMethodPreference,
    visitEstimatedPrice,
    now,
  });
  return { assessment: check.assessment, freshVisit1 };
}

function isDataPayloadEligible({ eligible = false, adminDraftPreview = false, isPdfRenderPass = false, acceptance = null, acceptActive = false } = {}) {
  if (eligible) return true;
  return !adminDraftPreview && !isPdfRenderPass && acceptance?.mode === 'standard_slot_pick' && acceptActive;
}

async function dataPayloadBlock(conn, estimate, estData, opts = {}) {
  if (!isDataPayloadEligible(opts) || !isGateLive()) return {};
  try {
    const res = await resolveLiveOnsiteAssessmentOffer(conn, estimate, estData);
    return res.live && res.publicOffer ? { onsiteAssessmentOffer: res.publicOffer } : {};
  } catch {
    return {};
  }
}

function offerSendBinding(body) {
  return body?.offerTreatToday === true ? [{ offerTreatToday: true }] : [];
}

async function legacyViewProp(conn, { estimate, estData, linkedAppointment }) {
  if (linkedAppointment || !isGateLive()) return {};
  try {
    const res = await resolveLiveOnsiteAssessmentOffer(conn, estimate, estData);
    return res.live && res.publicOffer ? { onsiteAssessmentOffer: res.publicOffer } : {};
  } catch {
    return {};
  }
}

async function assertSendOfferEligible(conn, { offerTreatToday, scheduledAt, estimate, estData }) {
  if (!offerTreatToday) return null;
  if (!isGateLive()) return { status: 403, body: { error: 'On-site assessment conversion is turned off.', code: 'ONSITE_ASSESSMENT_DISABLED' } };
  if (scheduledAt) return { status: 400, body: { error: 'Cannot offer same-day treatment on a scheduled future send.', code: 'ONSITE_ASSESSMENT_SCHEDULED_SEND' } };
  const eligibleAssessment = await findEligibleOnsiteAssessment(conn, estimate, estData);
  if (!eligibleAssessment || violatesTreatTodayBookingPolicy(estimate, estData)) {
    return { status: 409, body: { error: 'No eligible active On Site Waves Assessment at this property today for a single-service quote.', code: 'ONSITE_ASSESSMENT_NOT_ELIGIBLE' } };
  }
  return null;
}

async function applyPostSendOffer(conn, { offerTreatToday, estimate, armedBy }) {
  if (!offerTreatToday) return {};
  const outcome = await setOnsiteAssessmentOffer(conn, { estimate, enabled: true, armedBy });
  if (outcome?.ok) return { onsiteAssessmentOffer: outcome };
  return { onsiteAssessmentOfferWarning: outcome?.error || 'Estimate sent, but could not arm Treat today offer.' };
}

async function maybeAcquireMintLock(trx, treatTodayAssessmentId) {
  if (!treatTodayAssessmentId) return;
  await require('./scheduled-invoice-mint').acquireScheduledInvoiceMintLock(trx, treatTodayAssessmentId);
}

async function maybeAcceptVisit1(trx, opts) {
  if (!opts.treatTodayAssessmentId || !opts.customerId || opts.isTermiteAnnualSignBeforePay) {
    return { assessment: null, freshVisit1: null, committed: false };
  }
  const out = await acceptOnsiteAssessmentVisit1(trx, { ...opts, mintLockPreAcquired: true });
  return { assessment: out.assessment, freshVisit1: out.freshVisit1, committed: true };
}

async function maybeFinalizeAfterAccept(opts) {
  if (!opts.freshVisit1 || !opts.assessment) return;
  await finalizeOnsiteAssessmentAfterAccept(opts);
}

function legacyOfferId(est) {
  return est?.onsiteAssessmentOffer?.visitId || null;
}

function extractAcceptId(body) {
  return body && typeof body.treatTodayAssessmentId === 'string' ? body.treatTodayAssessmentId.trim() : '';
}

function renderLegacyAcceptPatchScript() {
  return `
  const _wavesOrigPickPaymentPref = typeof pickPaymentPref === 'function' ? pickPaymentPref : null;
  if (_wavesOrigPickPaymentPref) {
    pickPaymentPref = (pref) => (selectedTreatTodayId ? pickExistingAppointmentPref(pref) : _wavesOrigPickPaymentPref(pref));
  }
  function applyTreatTodayToPayload(payload) {
    if (!EXISTING_APPOINTMENT_ID && selectedTreatTodayId) { payload.treatTodayAssessmentId = selectedTreatTodayId; delete payload.slotId; }
  }
  function handleTreatTodayAccept409(r, data, btn) {
    if (r.status !== 409 || data.code !== 'ONSITE_ASSESSMENT_UNAVAILABLE') return false;
    toast(data.error || 'Your tech has left — please pick a day below.');
    exitTreatTodayMode(true);
    if (btn) btn.disabled = false;
    setBookingChoiceControlsDisabled(false);
    return true;
  }`;
}

function renderPublicTreatTodayScript() {
  return `
  const treatTodaySelectBtn = document.getElementById('treat-today-select-btn');
  const treatTodayOtherDayBtn = document.getElementById('treat-today-other-day-btn');
  const treatTodaySelectedBanner = document.getElementById('treat-today-selected-banner');
  function enterTreatTodayMode() {
    if (!ONSITE_TREAT_TODAY_ID) return;
    if (typeof bookingState === 'object' && bookingState.reservation && typeof cancelReservation === 'function') {
      cancelReservation();
    }
    selectedTreatTodayId = ONSITE_TREAT_TODAY_ID;
    const df = document.getElementById('date-finder'); if (df) df.style.display = 'none';
    const sa = document.getElementById('slot-area'); if (sa) sa.style.display = 'none';
    const pa = document.getElementById('pay-pref-area'); if (pa) pa.style.display = '';
    if (treatTodaySelectedBanner) treatTodaySelectedBanner.style.display = '';
    if (treatTodaySelectBtn) treatTodaySelectBtn.style.display = 'none';
    if (treatTodayOtherDayBtn) treatTodayOtherDayBtn.style.display = '';
  }
  function exitTreatTodayMode(hideCard) {
    selectedTreatTodayId = null;
    if (hideCard) { const c = document.getElementById('onsite-treat-today-card'); if (c) c.style.display = 'none'; }
    const df = document.getElementById('date-finder'); if (df) df.style.display = '';
    const sa = document.getElementById('slot-area'); if (sa) sa.style.display = '';
    const pa = document.getElementById('pay-pref-area'); if (pa) pa.style.display = 'none';
    const ra = document.getElementById('review-area'); if (ra) ra.style.display = 'none';
    if (treatTodaySelectedBanner) treatTodaySelectedBanner.style.display = 'none';
    if (treatTodaySelectBtn) treatTodaySelectBtn.style.display = '';
    if (treatTodayOtherDayBtn) treatTodayOtherDayBtn.style.display = 'none';
  }
  if (treatTodaySelectBtn) treatTodaySelectBtn.addEventListener('click', enterTreatTodayMode);
  if (treatTodayOtherDayBtn) treatTodayOtherDayBtn.addEventListener('click', () => exitTreatTodayMode(false));${renderLegacyAcceptPatchScript()}`;
}

async function resolveOfferForScheduleVisit(conn, visit, estimates, now) {
  if (await assessmentHasLinkedInvoice(conn, visit.id)) return null;
  // Prioritize any published quote already armed for this visit before newest sent quote.
  const ordered = [...estimates].sort((a, b) => {
    const aMatch = String(parseData(a.estimate_data)?.[OFFER_JSON_KEY]?.visitId || '') === String(visit.id) ? 0 : 1;
    const bMatch = String(parseData(b.estimate_data)?.[OFFER_JSON_KEY]?.visitId || '') === String(visit.id) ? 0 : 1;
    return aMatch - bMatch;
  });
  for (const est of ordered) {
    const estData = parseData(est.estimate_data);
    if (!isSingleServiceTreatTodayEstimate(est, estData)) continue;
    if (!(await assessmentMatchesEstimateProperty(conn, est, visit))) continue;
    const liveCheck = await resolveLiveOnsiteAssessmentOffer(conn, est, estData, { now });
    return {
      estimateId: String(est.id),
      active: liveCheck.live && String(liveCheck.assessment?.id) === String(visit.id),
      expiresAt: liveCheck.live ? liveCheck.publicOffer.expiresAt : null,
      serviceLabel: primaryEstimateServiceLabel(est, estData),
    };
  }
  return null;
}

async function loadOnsiteTreatTodayOffersForSchedule(conn, services = [], { now = new Date() } = {}) {
  const result = new Map();
  if (!isGateLive() || !Array.isArray(services) || !services.length) return result;
  const today = etDateString(now);
  const eligible = services.filter((row) => isLiveOnsiteAssessmentRow(row, { today }));
  const customerIds = [...new Set(eligible.map((r) => r.customer_id).filter(Boolean))];
  if (!customerIds.length) return result;
  // Published, customer-acceptable quotes only (never unpublished drafts).
  const estimates = await conn('estimates')
    .whereIn('customer_id', customerIds)
    .whereIn('status', ['sent', 'viewed'])
    .whereNull('archived_at')
    .orderBy('updated_at', 'desc')
    .select('id', 'customer_id', 'property_id', 'address', 'service_interest', 'estimate_group_id', 'estimate_data');

  for (const visit of eligible) {
    const custEsts = estimates.filter((e) => String(e.customer_id) === String(visit.customer_id));
    const entry = await resolveOfferForScheduleVisit(conn, visit, custEsts, now);
    if (entry) result.set(String(visit.id), entry);
  }
  return result;
}

module.exports = {
  OFFER_TTL_MINUTES,
  OFFER_TTL_MS,
  OFFER_JSON_KEY,
  CLOSEOUT_HOLD_CODE,
  BOOKING_ATTRIBUTION,
  PAYMENT_TIMING_NOTICE,
  paymentTimingNoticeForEstimate,
  violatesTreatTodayBookingPolicy,
  isGateLive,
  isSingleServiceTreatTodayEstimate,
  primaryEstimateServiceLabel,
  techStartedAnotherStopSince,
  findEligibleOnsiteAssessment,
  resolveLiveOnsiteAssessmentOffer,
  dataPayloadBlock,
  legacyViewProp,
  legacyOfferId,
  extractAcceptId,
  offerSendBinding,
  assertSendOfferEligible,
  applyPostSendOffer,
  maybeAcquireMintLock,
  maybeAcceptVisit1,
  maybeFinalizeAfterAccept,
  hasActiveTreatTodayHold,
  buildSendPreviewOffer,
  loadOnsiteTreatTodayOffersForSchedule,
  setOnsiteAssessmentOffer,
  validateTreatTodayAcceptRequest,
  createOnsiteVisit1FromAssessment,
  acceptOnsiteAssessmentVisit1,
  finalizeOnsiteAssessmentAfterAccept,
  renderPublicTreatTodayHtml,
  renderPublicTreatTodayScript,
};
