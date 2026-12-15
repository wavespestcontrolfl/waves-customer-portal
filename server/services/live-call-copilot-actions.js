'use strict';

/**
 * Live Call Co-Pilot 2.0 Inline Actions (GATE_CALL_LIVE_COPILOT_ACTIONS, owner 2026-12-02 "go moonshot 2").
 *
 * Bridges live call panel actions (exact route slot booking, flexible-time range auto-dispatch booking,
 * and draft estimate send preview/delivery) directly to canonical portal handlers without tab switching:
 *   - Booking -> `createScheduleBooking` (`server/routes/admin-schedule.js`)
 *   - Flex slot lookup -> `selectAutoDispatchSlotForFlexCall` (`server/services/call-flex-time-booking.js`)
 *   - Estimate preview/send -> `estimateSendPreviewForBar` / `sendEstimateFromBar` (`server/routes/admin-estimates.js`)
 */

const defaultDb = require('../models/db');
const { callLiveCopilotActionsLive } = require('../config/feature-gates');
const { dateOnlyString, diffDateOnlyDays, validDateOnly } = require('../utils/date-only');
const { etDateString, parseETDateTime } = require('../utils/datetime-et');
const { findOnlyVoiceKnownCallerCustomer } = require('../utils/known-caller-phone');
const { TERMINAL_CALL_STATUSES } = require('../utils/call-timeline');
const { QUARANTINE_WHERE_SQL } = require('./live-call-transcription');
const { normalizePropertyType } = require('./pricing-engine/commercial-helpers');
const { selectAutoDispatchSlotForFlexCall, timeOfDayBounds, buildFlexTimeNote } = require('./call-flex-time-booking');
const { loadBookableCallServices } = require('./call-booking-catalog');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WHOLE_HOUR_RE = /^([01]\d|2[0-3]):00$/;
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{1,120}$/;
const MAX_FLEX_RANGE_DAYS = 7;
const LIVE_CALL_WINDOW_MS = 2 * 60 * 60 * 1000;
const TERMINAL_STATUS_SET = new Set(TERMINAL_CALL_STATUSES);

function phoneLast10(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) return digits.slice(1);
  return digits.length >= 10 ? digits.slice(-10) : null;
}

function isActionsEnabled(deps) {
  if (typeof deps?.actionsEnabledFn === 'function') return Boolean(deps.actionsEnabledFn());
  return callLiveCopilotActionsLive();
}

function deriveEndTime(windowStart, rawEnd, durationMinutes) {
  if (HHMM_RE.test(String(rawEnd || '').trim())) return String(rawEnd).trim();
  const [hh, mm] = windowStart.split(':').map(Number);
  const mins = Number(durationMinutes) > 0 ? Number(durationMinutes) : 60;
  const total = hh * 60 + mm + mins;
  const capped = Math.min(23 * 60 + 59, total);
  return `${String(Math.floor(capped / 60)).padStart(2, '0')}:${String(capped % 60).padStart(2, '0')}`;
}

function callPeerPhone(call) {
  if (!call) return null;
  return call.direction === 'outbound' ? (call.to_phone || call.from_phone || null) : (call.from_phone || call.to_phone || null);
}

async function speechIndicatesOtherProperty(call, targetProp, conn) {
  if (!call || !targetProp) return false;
  let meta = call.metadata || {};
  if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch { meta = {}; } }
  const assistFacts = meta?.live_transcription?.assist?.facts || null;
  if (assistFacts?.place_withdrawn) return true;
  const { _test: { statesDifferentProperty, spokenLocationDiffers } } = require('./live-call-copilot');
  if (statesDifferentProperty(targetProp, assistFacts)) return true;
  if (!call.twilio_call_sid) return false;
  const utterances = await conn('call_live_utterances')
    .where({ call_sid: call.twilio_call_sid })
    .whereNot('speaker', 'staff')
    .orderBy('spoken_at', 'desc')
    .limit(30)
    .select('text');
  const speech = (Array.isArray(utterances) ? utterances : []).map((u) => u?.text || '').join('\n');
  return spokenLocationDiffers(targetProp, speech);
}

function parseCallMeta(raw) {
  if (raw && typeof raw === 'object') return raw;
  try { return JSON.parse(String(raw || '')) || {}; } catch { return {}; }
}

function isCallActiveLiveWindow(call, now) {
  if (!call) return false;
  const meta = parseCallMeta(call.metadata);
  const lt = meta.live_transcription || {};
  const tm = parseCallMeta(call.transcription_metadata);
  const panDetected = tm.pan_detected === true || String(tm.pan_detected || '').toLowerCase() === 'true';
  if (!lt.live_at || lt.stopped_at || lt.quarantined || lt.quarantined_at || panDetected) return false;
  const status = String(call.status || '').toLowerCase();
  if (status && TERMINAL_STATUS_SET.has(status)) return false;
  if (call.created_at != null) {
    const createdMs = new Date(call.created_at).getTime();
    if (!Number.isFinite(createdMs) || createdMs < now.getTime() - LIVE_CALL_WINDOW_MS) return false;
  }
  return true;
}

function isCommercialAccount(customer, serviceKey = null, property = null) {
  if (!customer) return false;
  if (normalizePropertyType(customer.property_type) === 'commercial') return true;
  if (normalizePropertyType(customer.waveguard_tier) === 'commercial') return true;
  if (normalizePropertyType(property?.property_type) === 'commercial') return true;
  return /^commercial_/.test(String(serviceKey || ''));
}

async function resolveLiveCallCustomerContext(callId, conn, deps) {
  const now = deps?.now ? new Date(deps.now) : new Date();
  const call = await conn('call_log')
    .where({ id: callId })
    .whereRaw(`NOT ${QUARANTINE_WHERE_SQL}`)
    .first('id', 'twilio_call_sid', 'customer_id', 'from_phone', 'to_phone', 'direction', 'status', 'metadata', 'transcription_metadata', 'created_at');
  if (!call) return { error: { status: 404, json: { error: 'Live call not found.' } } };
  if (!isCallActiveLiveWindow(call, now)) {
    return { error: { status: 409, json: { error: 'Call is no longer live; finish booking or sending in Dispatch/Estimates.' } } };
  }

  let resolvedCustomerId = call.customer_id || null;
  if (!resolvedCustomerId) {
    const findKnown = deps?.findKnownCallerFn || findOnlyVoiceKnownCallerCustomer;
    const known = await findKnown(conn, callPeerPhone(call), ['id']);
    if (known?.id) resolvedCustomerId = known.id;
  }

  const customer = resolvedCustomerId
    ? await conn('customers')
      .where({ id: resolvedCustomerId })
      .whereNull('deleted_at')
      .first('id', 'first_name', 'last_name', 'phone', 'email', 'property_type', 'waveguard_tier', 'address_line1', 'city', 'zip', 'latitude', 'longitude')
    : null;
  if (!customer) {
    return { call, customer: null, properties: [], singleProperty: null, propertyAmbiguous: false, isCommercial: false };
  }

  const properties = await conn('customer_properties')
    .where({ customer_id: customer.id, active: true })
    .limit(2)
    .select('id', 'property_type', 'address_line1', 'city', 'zip', 'latitude', 'longitude');
  const safeProps = Array.isArray(properties) ? properties : [];
  const singleProperty = safeProps.length === 1 ? safeProps[0] : null;
  let propertyAmbiguous = safeProps.length > 1;
  if (!propertyAmbiguous && !deps?.skipSpeechAddressFence) {
    propertyAmbiguous = await speechIndicatesOtherProperty(call, singleProperty || customer, conn);
  }
  const isCommercial = isCommercialAccount(customer, null, singleProperty);
  return { call, customer, properties: safeProps, singleProperty, propertyAmbiguous, isCommercial };
}

async function resolveCatalogServiceRow(body, conn, deps) {
  const loader = deps?.loadCatalogFn || loadBookableCallServices;
  const catalogRows = await loader(conn);
  const rows = Array.isArray(catalogRows) ? catalogRows : [];
  if (body.serviceId != null && String(body.serviceId).trim() !== '') {
    const byId = rows.find((r) => String(r.id) === String(body.serviceId));
    if (byId) return byId;
  }
  const needle = String(body.serviceType || '').trim().toLowerCase();
  if (!needle) return null;
  return rows.find((r) => [r.name, r.short_name, r.service_key]
    .filter(Boolean)
    .some((candidate) => String(candidate).trim().toLowerCase() === needle)) || null;
}

function isAssessmentCatalogRow(row) {
  return Boolean(row && (row.service_key === 'lawn_inspection' || /\bassessment\b/i.test(String(row.name || ''))));
}

function resolveFlexCoords(customer, singleProperty) {
  const src = singleProperty || customer;
  if (src?.latitude == null || src?.longitude == null) return null;
  const lat = Number(src.latitude);
  const lng = Number(src.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) return null;
  return { lat, lng, zip: src.zip || customer?.zip || null };
}

async function resolveFlexSlot({ body, ctx, catalogRow, durationMinutes, todayET, now, conn, deps }) {
  const dateFrom = dateOnlyString(body.dateFrom);
  const dateTo = dateOnlyString(body.dateTo || body.dateFrom);
  const diff = validDateOnly(dateFrom) && validDateOnly(dateTo) ? diffDateOnlyDays(dateFrom, dateTo) : null;
  if (diff == null || diff < 0 || diff > MAX_FLEX_RANGE_DAYS) {
    return { error: { status: 400, json: { error: 'Valid dateFrom..dateTo (max 7 days) is required.' } } };
  }
  if (dateTo < todayET) {
    return { error: { status: 400, json: { error: 'Selected date range is in the past.' } } };
  }
  const bounds = timeOfDayBounds(body.preferredTimeOfDay);
  if (!bounds) {
    return { error: { status: 400, json: { error: 'preferredTimeOfDay must be morning, afternoon, or any.' } } };
  }
  const coords = resolveFlexCoords(ctx.customer, ctx.singleProperty);
  if (!coords) {
    return { error: { status: 409, json: { error: 'Missing geocoded property coordinates; book via Dispatch instead.' } } };
  }
  const flexPicker = deps?.selectFlexSlotFn || selectAutoDispatchSlotForFlexCall;
  const picked = await flexPicker({
    conn,
    lat: coords.lat,
    lng: coords.lng,
    zip: coords.zip,
    customerId: ctx.customer.id,
    durationMinutes,
    serviceType: catalogRow.name,
    catalogRow,
    dateFrom,
    dateTo,
    preferredTimeOfDay: bounds.label,
    respectCommitOccupancy: true,
    ...(deps?.findConflictingVisitsFn ? { findConflictingVisitsFn: deps.findConflictingVisitsFn } : {}),
    now,
  });
  if (!picked?.slot) {
    return { error: { status: 409, json: { error: 'No eligible route slot found in that window.' } } };
  }
  const slot = picked.slot;
  return {
    scheduledDate: slot.date,
    windowStart: slot.windowStart,
    windowEnd: deriveEndTime(slot.windowStart, slot.windowEnd, durationMinutes),
    technicianId: slot.technicianId || null,
    customerAskedTime: isAssessmentCatalogRow(catalogRow),
    flexNote: buildFlexTimeNote(slot),
  };
}

async function resolveBookingSlot({ body, ctx, catalogRow, conn, deps }) {
  const now = deps?.now ? new Date(deps.now) : new Date();
  const todayET = etDateString(now);
  const rawDur = Number(catalogRow.default_duration_minutes);
  const durationMinutes = rawDur > 0 ? rawDur : 60;
  if (body.flexMode === true) {
    return resolveFlexSlot({ body, ctx, catalogRow, durationMinutes, todayET, now, conn, deps });
  }
  const scheduledDate = dateOnlyString(body.date);
  if (!validDateOnly(scheduledDate) || scheduledDate < todayET) {
    return { error: { status: 400, json: { error: 'Valid today-or-future YYYY-MM-DD date is required.' } } };
  }
  const windowStart = String(body.windowStart || '').trim();
  if (!WHOLE_HOUR_RE.test(windowStart)) {
    return { error: { status: 400, json: { error: 'Whole-hour HH:00 windowStart is required.' } } };
  }
  const slotStart = parseETDateTime(`${scheduledDate}T${windowStart}`);
  if (!slotStart || !Number.isFinite(slotStart.getTime()) || slotStart.getTime() <= now.getTime()) {
    return { error: { status: 400, json: { error: 'That time slot has already passed; choose a later time.' } } };
  }
  const rawTechId = body.technicianId ? String(body.technicianId).trim() : null;
  if (rawTechId && !UUID_RE.test(rawTechId)) {
    return { error: { status: 400, json: { error: 'technicianId must be a valid UUID.' } } };
  }
  return {
    scheduledDate,
    windowStart,
    windowEnd: deriveEndTime(windowStart, null, durationMinutes),
    technicianId: rawTechId,
    customerAskedTime: true,
    flexNote: null,
  };
}

function validateBookingCustomerEligibility(ctx) {
  if (ctx.error) return ctx.error;
  if (!ctx.customer) {
    return { status: 400, json: { error: 'Link or create the customer before inline booking.' } };
  }
  if (ctx.isCommercial) {
    return { status: 400, json: { error: 'Commercial accounts must be scheduled through Dispatch.' } };
  }
  if (ctx.propertyAmbiguous) {
    return { status: 409, json: { error: 'Multiple active properties found; select the property in Dispatch.' } };
  }
  return null;
}

function validateExpectedBookingTarget(body, ctx) {
  const expCust = String(body.expectedCustomerId || '').trim();
  if (!UUID_RE.test(expCust)) {
    return { status: 400, json: { error: 'expectedCustomerId must be a valid UUID.' } };
  }
  if (body.expectedPropertyId === undefined) {
    return { status: 400, json: { error: 'expectedPropertyId is required (UUID or null).' } };
  }
  const expProp = body.expectedPropertyId == null || body.expectedPropertyId === ''
    ? null
    : String(body.expectedPropertyId).trim();
  if (expProp && !UUID_RE.test(expProp)) {
    return { status: 400, json: { error: 'expectedPropertyId must be a valid UUID or null.' } };
  }
  if (expCust !== String(ctx.customer.id)) {
    return { status: 409, json: { error: 'Call customer changed; reload the Live Call panel before booking.' } };
  }
  const actualProp = ctx.singleProperty?.id ? String(ctx.singleProperty.id) : null;
  if (expProp !== actualProp) {
    return { status: 409, json: { error: 'Customer property changed; reload the Live Call panel before booking.' } };
  }
  return null;
}

function resolveBookingAttemptKey(rawKey) {
  const key = String(rawKey || '').trim();
  if (!key) {
    return { error: { status: 400, json: { error: 'Booking idempotencyKey is required.' } } };
  }
  if (!IDEMPOTENCY_KEY_RE.test(key)) {
    return { error: { status: 400, json: { error: 'Invalid booking idempotencyKey.' } } };
  }
  return { key };
}

async function findExistingBookingByAttemptKey(conn, customerId, attemptKey) {
  if (!attemptKey) return null;
  const marker = `[live-call-ref:${attemptKey}]`;
  const existing = await conn('scheduled_services')
    .where({ customer_id: customerId })
    .whereNot('status', 'cancelled')
    .whereRaw("POSITION(? IN COALESCE(internal_notes, '')) > 0", [marker])
    .orderBy('created_at', 'desc')
    .first('id', 'scheduled_date', 'window_start', 'window_end', 'technician_id');
  if (!existing) return null;
  const date = dateOnlyString(existing.scheduled_date);
  return {
    status: 200,
    json: {
      id: existing.id,
      replayed: true,
      appointments: [{ id: existing.id, date, confirmation: false }],
      booked_slot: {
        date,
        window_start: existing.window_start || '',
        window_end: existing.window_end || '',
        technician_id: existing.technician_id || null,
      },
    },
  };
}

function buildScheduleBookingPayload({ ctx, catalogRow, slot, body, attemptMarker }) {
  const combinedNotes = [slot.flexNote, String(body.notes || '').trim()].filter(Boolean).join('\n') || undefined;
  const sendConfirm = body.sendConfirmation === true || body.sendConfirmationSms === true;
  return {
    customerId: ctx.customer.id,
    ...(ctx.singleProperty?.id ? { propertyId: ctx.singleProperty.id } : {}),
    serviceId: catalogRow.id,
    serviceType: catalogRow.name,
    scheduledDate: slot.scheduledDate,
    windowStart: slot.windowStart,
    windowEnd: slot.windowEnd,
    ...(slot.technicianId ? { technicianId: slot.technicianId } : {}),
    customerAskedTime: slot.customerAskedTime,
    sendConfirmation: sendConfirm,
    sendConfirmationSms: sendConfirm,
    ...(combinedNotes ? { notes: combinedNotes } : {}),
    ...(attemptMarker ? { internalNotes: attemptMarker } : {}),
  };
}

async function resolveEligibleCatalogRow(customer, body, conn, deps) {
  const catalogRow = await resolveCatalogServiceRow(body, conn, deps);
  if (!catalogRow) {
    return { error: { status: 400, json: { error: 'Select a recognized active catalog service before booking.' } } };
  }
  if (String(catalogRow.billing_type || '').toLowerCase() === 'recurring') {
    return { error: { status: 400, json: { error: 'Recurring service plans must be booked through Dispatch.' } } };
  }
  if (isCommercialAccount(customer, catalogRow.service_key)) {
    return { error: { status: 400, json: { error: 'Commercial services must be scheduled through Dispatch.' } } };
  }
  return { catalogRow };
}

function withBookedSlotResponse(result, slot) {
  if (!result || result.status < 200 || result.status >= 300) return result;
  return {
    status: result.status,
    json: {
      ...result.json,
      booked_slot: {
        date: slot.scheduledDate,
        window_start: slot.windowStart,
        window_end: slot.windowEnd,
        technician_id: slot.technicianId || null,
      },
    },
  };
}

async function handleBookingCreateResult(result, conn, customerId, attemptKey, slot) {
  if (result?.status === 409 && result?.json?.code === 'DUPLICATE_BOOKING_ATTEMPT') {
    const existing = await findExistingBookingByAttemptKey(conn, customerId, attemptKey);
    if (existing) return existing;
  }
  return withBookedSlotResponse(result, slot);
}

/**
 * Book an exact route slot or best flex-window auto-dispatch slot directly from Live Call Co-Pilot.
 * Returns `{ status, json }`.
 */
async function bookLiveCallSlot({ callId, body = {}, actor = {}, conn = defaultDb, deps = {} }) {
  if (!isActionsEnabled(deps)) {
    return { status: 409, json: { error: 'Live call co-pilot actions are not enabled.' } };
  }
  if (!UUID_RE.test(String(callId || ''))) {
    return { status: 400, json: { error: 'Call id must be a UUID.' } };
  }
  const attemptKey = resolveBookingAttemptKey(body.idempotencyKey);
  if (attemptKey.error) return attemptKey.error;
  const ctx = await resolveLiveCallCustomerContext(callId, conn, deps);
  const eligibilityErr = validateBookingCustomerEligibility(ctx);
  if (eligibilityErr) return eligibilityErr;
  const targetErr = validateExpectedBookingTarget(body, ctx);
  if (targetErr) return targetErr;

  const { catalogRow, error: catalogErr } = await resolveEligibleCatalogRow(ctx.customer, body, conn, deps);
  if (catalogErr) return catalogErr;

  const replayed = await findExistingBookingByAttemptKey(conn, ctx.customer.id, attemptKey.key);
  if (replayed) return replayed;
  const slot = await resolveBookingSlot({ body, ctx, catalogRow, conn, deps });
  if (slot.error) return slot.error;

  const createBooking = deps.createScheduleBookingFn || require('../routes/admin-schedule').createScheduleBooking;
  const attemptMarker = `[live-call-ref:${attemptKey.key}]`;
  const result = await createBooking({
    actor: {
      technicianId: actor.technicianId || null,
      technicianName: actor.technicianName || 'Office',
    },
    body: buildScheduleBookingPayload({ ctx, catalogRow, slot, body, attemptMarker }),
    rejectOnConflict: true,
    attemptIdempotencyMarker: attemptMarker,
    sourceCallLogId: callId,
  });
  return handleBookingCreateResult(result, conn, ctx.customer.id, attemptKey.key, slot);
}

function estimateMatchesLiveCall(estimate, ctx) {
  if (estimate.customer_id) {
    return Boolean(ctx.customer?.id && String(estimate.customer_id) === String(ctx.customer.id));
  }
  const estPhone = phoneLast10(estimate.customer_phone);
  if (!estPhone) return false;
  const peerDigits = phoneLast10(callPeerPhone(ctx.call));
  const custDigits = phoneLast10(ctx.customer?.phone);
  return estPhone === peerDigits || (Boolean(custDigits) && estPhone === custDigits);
}

async function verifyEstimateBelongsToCall(callId, estimateId, conn, deps) {
  if (!isActionsEnabled(deps)) {
    return { error: { status: 409, json: { error: 'Live call co-pilot actions are not enabled.' } } };
  }
  if (!UUID_RE.test(String(callId || '')) || !UUID_RE.test(String(estimateId || ''))) {
    return { error: { status: 400, json: { error: 'Call id and estimate id must be UUIDs.' } } };
  }
  const [ctx, estimate] = await Promise.all([
    resolveLiveCallCustomerContext(callId, conn, deps),
    conn('estimates').where({ id: estimateId }).whereNull('archived_at').first('id', 'customer_id', 'customer_phone', 'status'),
  ]);
  if (ctx.error) return { error: ctx.error };
  if (!estimate) return { error: { status: 404, json: { error: 'Estimate not found.' } } };
  if (!estimateMatchesLiveCall(estimate, ctx)) {
    return { error: { status: 403, json: { error: 'Estimate does not belong to this live call customer.' } } };
  }
  if (String(estimate.status || '').toLowerCase() !== 'draft') {
    return { error: { status: 409, json: { error: 'Only draft quotes can be sent from Live Call Co-Pilot; open Estimates to resend.' } } };
  }
  return { ctx, estimate };
}

async function previewLiveCallEstimate({ callId, estimateId, conn = defaultDb, deps = {} }) {
  const checked = await verifyEstimateBelongsToCall(callId, estimateId, conn, deps);
  if (checked.error) return checked.error;
  const previewFn = deps.estimateSendPreviewFn || require('../routes/admin-estimates').estimateSendPreviewForBar;
  return previewFn({ estimateId });
}

function resolveRequestedSendMethod(body = {}) {
  const explicit = String(body.sendMethod || '').trim().toLowerCase();
  if (explicit === 'sms' || explicit === 'email' || explicit === 'both') return explicit;
  const wantEmail = body.sendEmail === true;
  const wantSms = body.sendSms === true;
  if (wantEmail && wantSms) return 'both';
  if (wantEmail) return 'email';
  if (wantSms) return 'sms';
  return null;
}

async function sendLiveCallEstimate({ callId, estimateId, body = {}, conn = defaultDb, deps = {} }) {
  const checked = await verifyEstimateBelongsToCall(callId, estimateId, conn, deps);
  if (checked.error) return checked.error;
  const sendMethod = resolveRequestedSendMethod(body);
  if (!sendMethod) {
    return { status: 400, json: { error: 'Choose email, SMS, or both before sending.' } };
  }
  const hasEditVer = body.expectedEditVersion != null && String(body.expectedEditVersion).trim() !== '';
  const hasMsgVer = body.messageVersion != null && String(body.messageVersion).trim() !== '';
  if (!hasEditVer || !hasMsgVer) {
    return { status: 400, json: { error: 'Preview the draft quote before sending.' } };
  }
  const sendFn = deps.sendEstimateFn || require('../routes/admin-estimates').sendEstimateFromBar;
  const payload = { sendMethod };
  if (body.idempotencyKey) payload.idempotencyKey = body.idempotencyKey;
  payload.expectedEditVersion = body.expectedEditVersion;
  payload.messageVersion = body.messageVersion;
  if (body.groupVersions != null) payload.groupVersions = body.groupVersions;
  return sendFn({ estimateId, body: payload });
}

module.exports = {
  bookLiveCallSlot,
  previewLiveCallEstimate,
  sendLiveCallEstimate,
  _test: {
    resolveLiveCallCustomerContext,
    verifyEstimateBelongsToCall,
    deriveEndTime,
    phoneLast10,
  },
};
