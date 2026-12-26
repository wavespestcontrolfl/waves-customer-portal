'use strict';

/**
 * Cancellation autofill campaign & candidate engine (owner 2026-12-18 "autofill",
 * GATE_CANCEL_AUTOFILL_SMS — off | shadow | live, dark by default).
 * PII: never logs phone numbers, customer names, or SMS bodies.
 */
const db = require('../models/db');
const logger = require('./logger');
const featureGates = require('../config/feature-gates');
const { etDateString, dateOnlyString, parseETDateTime } = require('../utils/datetime-et');
const { phoneIdentityKey } = require('../utils/phone');
const { KNOWN_CALLER_PHONE_COLS } = require('../utils/known-caller-phone');
const { arrivalWindowRange, formatSmsTimeRange } = require('../utils/sms-time-format');
const { parseHHMM, occupancyBlockFor } = require('./scheduling/window-rules');
const { baseWorkDuration } = require('./route-reorder-window-fit');
const { analyzeGapCandidate } = require('./scheduling/gap-candidates');
const { getCustomerSchedulingPreferences } = require('./auto-dispatch/preferences');
const { shiftDateStr } = require('./auto-dispatch/dates');
const mowingDays = require('./auto-dispatch/mowing-days');
const { LAWN_ROUNDS_9, roundsRowMoveIsOneOff } = require('./lawn-rounds');
const { clampDateToSeason } = require('./recurring-appointment-seeder');
const { countRestorations } = require('./cancel-generation-fence');
const { NOT_A_ROUTE_STOP_STATUSES } = require('./stops-ahead');
const { getBlackoutDates } = require('./scheduling/blackout-dates');
const { applyAssignable, absentTechDays, shiftExcluding, loadTechShifts } = require('./technician-eligibility');
const { loadTechStartPoints, homeFromMap } = require('./scheduling/tech-start-point');
const { loadTechRampMap, rampFromMap, annotateRowRamps } = require('./scheduling/tech-ramp');
const { dayDepartureMinutes } = require('./scheduling/departure-time');
const { loadSuppressionState } = require('./messaging/validators/suppression');
const { disclaimedNumberBlocksSend } = require('./disclaimed-number-holds');
const { acquireOccupancyLock, findConflictingVisits } = require('./scheduling/occupancy');
const { lockTechDays } = require('./scheduling/tech-day-lock');
const { dayStopsQuery } = require('./scheduling/day-stops');
const { QUALITY_EXCLUDED_STATUSES, dayStopSelect } = require('./scheduling/day-quality');
const { bookedVisitOrLiveHold } = require('./scheduling/reservation-occupancy');
const { loadDayBlocks } = require('./scheduling/day-blocks');
const { DISPATCH_DAY_END } = require('./day-replan/route-check');
const { rowIsHeld, heldColumn } = require('./visit-hold');
const { getAppointmentContacts } = require('./customer-contact');
const { propertyTextsEnforced, loadVisitProperties, overlayPropertyPrefs } = require('./property-notification-prefs');
const { DISPATCH_OWNED_PENDING_SOURCE_ACTIONS, OFFICE_REVIEW_PENDING_SOURCE_ACTIONS } = require('./call-booking-source-actions');

const MAX_OFFERS_PER_CAMPAIGN = 3;
const MAX_CAMPAIGNS_PER_TECH_DAY = 2;
const MAX_AUTOFILL_SMS_PER_DAY = 9;
const MAX_ADDED_DRIVE_MIN = 15;
const COOLDOWN_DAYS = 14;
const SHORT_CADENCE_MAX_MOVE_UP_DAYS = 3;
const LONG_CADENCE_MAX_MOVE_UP_DAYS = 7;
const LEAD_TIME_BEFORE_LOCK_HOURS = 25;
const MIN_OPEN_CAMPAIGN_MINUTES = 60;
const MASS_CANCEL_WINDOW_MINUTES = 5;
const SHORT_CADENCE_PATTERNS = new Set(['weekly', 'biweekly', 'bi_weekly', 'monthly', 'monthly_nth_weekday', 'seasonal_feb_oct', 'lawn_rounds_9', 'every_6_weeks']);
const SHORT_CADENCE_PREFIX_RE = /^(weekly|biweekly|bi_weekly|monthly|seasonal_|every_[1-6]_weeks)/;
const SHORT_CADENCE_NAME_RE = /\b(lawn|turf|ornamental|mosquito|weekly|bi-?weekly|seasonal)\b|(?<!bi[-\s]?)\bmonthly\b/i;
const ROUTE_OCCUPYING_FROM_STATUSES = new Set(['pending', 'confirmed', 'en_route', 'on_site']);
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const errorCode = (err) => String(err?.code || err?.name || 'error').slice(0, 40);
const dayDiff = (fromDay, toDay) => Math.round((Date.parse(`${toDay}T12:00:00Z`) - Date.parse(`${fromDay}T12:00:00Z`)) / 86400000);
const yieldToLoop = () => new Promise((resolve) => { setImmediate(resolve); });
const minsToHHMM = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const campaignExpiresAt = (slotDate, slotStart) => new Date(parseETDateTime(`${slotDate}T${slotStart}`).getTime() - LEAD_TIME_BEFORE_LOCK_HOURS * 3600000);
function hhmm(value) {
  if (value == null) return null;
  const m = String(value).match(/^(\d{1,2}):(\d{2})/);
  return m ? `${String(Number(m[1])).padStart(2, '0')}:${m[2]}` : null;
}
function phoneLast10(value) {
  const key = phoneIdentityKey(String(value || ''));
  return key && !key.startsWith('+') ? key : null;
}
function shortDayLabel(isoDate) {
  const d = new Date(`${isoDate}T12:00:00Z`);
  return `${WEEKDAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}
function maxMoveUpDaysForVisit(service) {
  const pattern = String(service?.recurring_pattern || '').trim().toLowerCase();
  const interval = Number(service?.recurring_interval_days);
  const name = `${service?.service_type || ''} ${service?.service_key_snapshot || ''}`;
  if (SHORT_CADENCE_PATTERNS.has(pattern) || SHORT_CADENCE_PREFIX_RE.test(pattern) || SHORT_CADENCE_NAME_RE.test(name)) return SHORT_CADENCE_MAX_MOVE_UP_DAYS;
  if (Number.isFinite(interval) && interval > 0 && interval <= 45) return SHORT_CADENCE_MAX_MOVE_UP_DAYS;
  return LONG_CADENCE_MAX_MOVE_UP_DAYS;
}
function buildVisitSnapshot(service) {
  return {
    date: dateOnlyString(service.scheduled_date), start: hhmm(service.window_start), end: hhmm(service.window_end),
    status: service.status || null, customer_id: service.customer_id ? String(service.customer_id) : null,
    visit_id: service.visit_id ? String(service.visit_id) : null, service_type: service.service_type || null,
    recurring_pattern: service.recurring_pattern || null,
  };
}
function buildOfferMessage({ firstName, serviceType, slotDate, slotStart, fromDate }) {
  const who = String(firstName || '').trim().split(/\s+/)[0] || 'there';
  const svc = String(serviceType || 'visit').trim().replace(/\s+Service$/i, '');
  const range = arrivalWindowRange(slotStart);
  const windowLabel = formatSmsTimeRange(range || `${slotStart}-${slotStart}`);
  return `Hi ${who}, this is Waves. An opening freed up near you ${shortDayLabel(slotDate)} (${windowLabel}) to move your ${svc} up from ${shortDayLabel(fromDate)}. Reply MOVE to take it.`;
}
function resolveSlotBounds(visit) {
  const slotDate = dateOnlyString(visit?.scheduled_date);
  const block = occupancyBlockFor(visit);
  if (!slotDate || !block || !/^\d{2}:00$/.test(block.start)) return null;
  const startMin = parseHHMM(block.start);
  const endMin = parseHHMM(block.end);
  return startMin != null && endMin != null && endMin > startMin
    ? { slotDate, slotStart: block.start, slotEnd: block.end, startMin, endMin, durationMin: endMin - startMin } : null;
}
async function lockAutofillKeys(trx, keys) {
  if (typeof trx.raw !== 'function') return;
  for (const key of [...new Set(keys)].sort()) await trx.raw("SELECT pg_advisory_xact_lock(hashtext('cancel_autofill:' || ?))", [key]);
}
async function findRecentBurstCancelIds(conn, visit, now) {
  if (!visit.customer_id && !visit.technician_id) return [];
  const since = new Date(now.getTime() - MASS_CANCEL_WINDOW_MINUTES * 60000);
  return conn('job_status_history as h').join('scheduled_services as s', 's.id', 'h.job_id')
    .where('h.to_status', 'cancelled').whereIn('h.from_status', [...ROUTE_OCCUPYING_FROM_STATUSES]).where('h.transitioned_at', '>=', since)
    .where((q) => {
      if (visit.customer_id) q.where('s.customer_id', visit.customer_id);
      if (visit.technician_id) q[visit.customer_id ? 'orWhere' : 'where']((sub) => sub.where('s.technician_id', visit.technician_id).where('s.scheduled_date', visit.scheduled_date));
    }).distinct('h.job_id').pluck('h.job_id');
}

async function cancelBurstCampaigns(conn, visit, recentJobIds, now, { expectedGeneration = null, deps = {} } = {}) {
  const keys = [visit.customer_id ? `cust:${visit.customer_id}` : null, visit.technician_id ? `tech:${visit.technician_id}:${dateOnlyString(visit.scheduled_date)}` : null].filter(Boolean);
  const run = async (trx) => {
    await lockAutofillKeys(trx, keys);
    if (expectedGeneration != null && (await (deps.countRestorations || countRestorations)(trx, visit.id)) !== expectedGeneration) return false;
    const invalidated = await trx('cancel_autofill_campaigns').whereIn('cancelled_service_id', recentJobIds).where('status', 'open')
      .update({ status: 'cancelled', skip_reason: 'mass_or_series_cancel', updated_at: now }).returning('id');
    const ids = invalidated.map((r) => r.id).filter(Boolean);
    if (ids.length) {
      await trx('cancel_autofill_offers').whereIn('campaign_id', ids).whereIn('status', ['shadow', 'pending_send', 'sending', 'sent'])
        .update({ status: 'cancelled', closed_at: now, closed_reason: 'mass_or_series_cancel', updated_at: now });
    }
    return true;
  };
  return typeof conn.transaction === 'function' ? conn.transaction(run) : run(conn);
}

async function isMassOrSeriesCancel(conn, visit, now, opts = {}) {
  const recent = await findRecentBurstCancelIds(conn, visit, now);
  if (recent.length < 2) return false;
  await cancelBurstCampaigns(conn, visit, recent, now, opts);
  return true;
}

function loadDayRouteContext(conn, slotDate, techId, now = new Date()) {
  const select = dayStopSelect(conn);
  return dayStopsQuery(conn, { dateStr: slotDate, excludeStatuses: QUALITY_EXCLUDED_STATUSES, select }).where(bookedVisitOrLiveHold)
    .then(async (rows) => {
      await annotateRowRamps(conn, rows);
      await require('./property-sizing-sync').attachAddOnVisits(conn, rows);
      const stops = rows.map((row) => (row.customer_id != null && row.reservation_expires_at != null ? { ...row, reservation_expires_at: null } : row));
      const allBlocks = await loadDayBlocks(conn, { date: slotDate, includeScheduleBlocks: true, includeReminders: true });
      const scheduleBlocks = allBlocks.filter((b) => b.technician_id == null || String(b.technician_id) === String(techId));
      const [homes, rampMap, departure, shiftOf] = await Promise.all([
        loadTechStartPoints(conn, [techId]), loadTechRampMap(conn, [techId]), dayDepartureMinutes(conn), loadTechShifts(conn, { technicianIds: [techId], now }),
      ]);
      const shift = shiftOf ? shiftOf(techId, slotDate) : null;
      return { stops, scheduleBlocks, departure, targetReturnMinutes: shift?.endMin ? Math.min(DISPATCH_DAY_END, shift.endMin) : DISPATCH_DAY_END, home: homeFromMap(homes, techId), rampExtraMinutes: rampFromMap(rampMap, techId) };
    });
}

function slotCollidesWithRoute(ctx, { technicianId, startMin, endMin }) {
  const collidesVisit = ctx.stops.some((v) => {
    if (v.technician_id != null && String(v.technician_id) !== String(technicianId)) return false;
    const s = parseHHMM(v.window_start);
    if (s == null) return false;
    const e = parseHHMM(v.window_end) || (s + (Number(v.estimated_duration_minutes) || 60));
    return s < endMin && e > startMin;
  });
  if (collidesVisit) return 'slot_already_occupied';
  const collidesBlock = ctx.scheduleBlocks.some((b) => {
    const s = Number.isFinite(b.startMin) ? b.startMin : parseHHMM(b.start_time);
    const e = Number.isFinite(b.endMin) ? b.endMin : parseHHMM(b.end_time);
    return s != null && e != null && s < endMin && e > startMin;
  });
  return collidesBlock ? 'tech_schedule_blocked' : null;
}

async function isSlotWorkableAndOpen(conn, { technicianId, slotDate, startMin, endMin, now = new Date(), deps = {} }) {
  if ((await getBlackoutDates(slotDate, slotDate, conn, { strict: true })).has(slotDate)) return { ok: false, reason: 'blackout_day' };
  if (!(await applyAssignable(conn('technicians').where('technicians.id', technicianId)).first('technicians.id'))) return { ok: false, reason: 'tech_not_assignable' };
  if ((await absentTechDays(conn, { dateFrom: slotDate, dateTo: slotDate, technicianIds: [String(technicianId)] })).has(`${technicianId}:${slotDate}`)) return { ok: false, reason: 'tech_absent' };
  if (await shiftExcluding(conn, technicianId, slotDate, { startMin, endMin })) return { ok: false, reason: 'outside_tech_shift' };
  const conflicts = await (deps.findConflictingVisits || findConflictingVisits)({
    db: conn, date: slotDate, windowStart: minsToHHMM(startMin), windowEnd: minsToHHMM(endMin), includeHolds: true, includeInterviews: true, technicianId,
  });
  if (conflicts.length) return { ok: false, reason: 'slot_already_occupied' };
  const ctx = await (deps.loadDayRouteContext || loadDayRouteContext)(conn, slotDate, String(technicianId), now);
  const collision = slotCollidesWithRoute(ctx, { technicianId, startMin, endMin });
  return collision ? { ok: false, reason: collision } : { ok: true, ctx };
}

async function loadActiveOfferBlocks(conn, phones, customerIds, now, { shadowMode = true } = {}) {
  const blockedPhones = new Set();
  const blockedCustomers = new Set();
  if (!phones.length && !customerIds.length) return { blockedPhones, blockedCustomers };
  const cooldownCutoff = new Date(now.getTime() - COOLDOWN_DAYS * 86400000);
  const cooldownStatuses = shadowMode
    ? ['accepted', 'slot_taken', 'declined', 'uncertain', 'shadow']
    : ['accepted', 'slot_taken', 'declined', 'uncertain'];
  const recentOffers = await conn('cancel_autofill_offers')
    .where((q) => q.whereIn('phone_last10', phones).orWhereIn('customer_id', customerIds))
    .where((q) => q.whereIn('status', ['pending_send', 'sending', 'sent'])
      .orWhere('sent_at', '>=', cooldownCutoff)
      .orWhere((s) => s.whereIn('status', cooldownStatuses).where('created_at', '>=', cooldownCutoff)))
    .select('phone_last10', 'customer_id');
  for (const row of recentOffers) {
    if (row.phone_last10) blockedPhones.add(row.phone_last10);
    if (row.customer_id) blockedCustomers.add(String(row.customer_id));
  }
  if (phones.length) {
    for (const p of await conn('sms_offers').whereIn('phone_last10', phones).where('status', 'open').where('expires_at', '>', now).pluck('phone_last10')) blockedPhones.add(p);
  }
  return { blockedPhones, blockedCustomers };
}

async function addCancellingCustomerPhones(conn, cancelledCustomerId, blockedPhones) {
  if (!cancelledCustomerId) return;
  const cancelCust = await conn('customers').where({ id: cancelledCustomerId }).first(...KNOWN_CALLER_PHONE_COLS);
  for (const col of KNOWN_CALLER_PHONE_COLS) {
    const p = phoneLast10(cancelCust?.[col]);
    if (p) blockedPhones.add(p);
  }
}

async function loadBlockedPhonesAndPrefs(conn, phones, customerIds, now, { shadowMode = true, cancelledCustomerId = null } = {}) {
  const { blockedPhones, blockedCustomers } = await loadActiveOfferBlocks(conn, phones, customerIds, now, { shadowMode });
  const prefsByCustomer = new Map();
  if (!phones.length) return { blockedPhones, blockedCustomers, prefsByCustomer };
  await addCancellingCustomerPhones(conn, cancelledCustomerId, blockedPhones);
  const prefRows = await conn('notification_prefs').whereIn('customer_id', customerIds).select('customer_id', 'sms_enabled', 'appointment_notify_primary', 'service_reminder_24h');
  for (const row of prefRows) {
    prefsByCustomer.set(String(row.customer_id), row);
    if (row.sms_enabled === false) blockedCustomers.add(String(row.customer_id));
  }
  return { blockedPhones, blockedCustomers, prefsByCustomer };
}

function primaryQualifiesForVisit(item, prefsByCustomer, visitProps) {
  const custPrefs = prefsByCustomer.get(String(item.row.customer_id)) || {};
  const propBundle = visitProps.get(item.row.id);
  const effectivePrefs = propBundle ? overlayPropertyPrefs(propBundle.property, propBundle.row, custPrefs) : custPrefs;
  if (effectivePrefs.sms_enabled === false || effectivePrefs.service_reminder_24h === false) return false;
  const contacts = getAppointmentContacts({ phone: item.row.phone, first_name: item.row.first_name, last_name: item.row.last_name }, effectivePrefs);
  return contacts.some((c) => c.role === 'primary');
}

function fitForCancelledSlot(candidate, ctx, { slotDate, slotStart, techId, block, now, today, fitInsideFn }) {
  const duration = baseWorkDuration({ ...candidate.service, planning_exempt: true });
  if (duration > block.min || (candidate.dayOpen && !candidate.dayOpen(slotDate))) return null;
  const { routeFits = [] } = analyzeGapCandidate(candidate, ctx.stops, {
    date: slotDate, technicianId: techId, now, today, closed: false, home: ctx.home, modeledDepartureMinutes: ctx.departure,
    targetReturnMinutes: ctx.targetReturnMinutes ?? DISPATCH_DAY_END, blocks: ctx.scheduleBlocks, rampExtraMinutes: ctx.rampExtraMinutes, allowToday: false,
  });
  const fitInside = fitInsideFn || require('./day-replan/fill-list')._internals.fitInside;
  const inside = fitInside(block, routeFits, (f) => f.windowStart === slotStart && f.addedDriveMin <= MAX_ADDED_DRIVE_MIN);
  if (!inside) return null;
  const startM = parseHHMM(inside.windowStart);
  return { addedDriveMin: inside.addedDriveMin, windowStart: inside.windowStart, windowEnd: startM != null ? minsToHHMM(startM + (inside.length > 0 ? inside.length : duration)) : null };
}

function pickTopDistinctByPhone(matched, maxOffers) {
  matched.sort((a, b) => a.addedDriveMin - b.addedDriveMin || a.fromDate.localeCompare(b.fromDate));
  const picked = [];
  const seenPhones = new Set();
  for (const cand of matched) {
    if (seenPhones.has(cand.phoneLast10)) continue;
    seenPhones.add(cand.phoneLast10);
    picked.push(cand);
    if (picked.length >= maxOffers) break;
  }
  return picked;
}

async function applyPropertySchedulingPrefs(conn, candidate, propertyId, { addOns = null, deps = {} } = {}) {
  if (!propertyId || !candidate?.service) return candidate;
  const svc = candidate.service;
  const loadPrefs = deps.getCustomerSchedulingPreferences || getCustomerSchedulingPreferences;
  const propPrefs = await loadPrefs(svc.customer_id, svc.service_type, conn, {
    serviceId: svc.service_id, serviceKey: svc.service_key_snapshot, propertyId,
  });
  const extraRows = addOns != null
    ? addOns.filter((a) => String(a.scheduled_service_id) === String(svc.id))
    : await conn('scheduled_service_addons').where('scheduled_service_id', svc.id).select('scheduled_service_id', 'service_id', 'service_name', 'service_key_snapshot');
  const extra = extraRows.map((a) => ({ service_type: a.service_name, service_id: a.service_id, service_key_snapshot: a.service_key_snapshot }));
  const mowing = mowingDays.unitRule(propPrefs, [svc, ...extra]);
  const day = dateOnlyString(svc.scheduled_date);
  const pattern = svc.recurring_pattern;
  const dayOpen = day
    ? (date) => date >= shiftDateStr(day, -LONG_CADENCE_MAX_MOVE_UP_DAYS) && date < day
      && (pattern !== LAWN_ROUNDS_9 || roundsRowMoveIsOneOff(svc, date))
      && clampDateToSeason(pattern, date) === date
      && !mowingDays.blocksDay(date, mowing)
    : (date) => (!candidate.dayOpen || candidate.dayOpen(date)) && !mowingDays.blocksDay(date, mowing);
  return { ...candidate, preferences: propPrefs, dayOpen };
}

async function scoreCandidateForSlot(conn, item, { blockedPhones, blockedCustomers, prefsByCustomer, visitProps, ctx, slot, techId, block, now, today, deps }) {
  if (blockedPhones.has(item.phoneLast10) || blockedCustomers.has(String(item.row.customer_id))) return null;
  if (!primaryQualifiesForVisit(item, prefsByCustomer, visitProps)) return null;
  await yieldToLoop();
  const candidate = await applyPropertySchedulingPrefs(conn, item.candidate, item.row.property_id, { deps });
  const fit = fitForCancelledSlot(candidate, ctx, {
    slotDate: slot.slotDate, slotStart: slot.slotStart, techId, block, now, today, fitInsideFn: deps.fillList?.fitInside,
  });
  if (!fit) return null;
  const to = `+1${item.phoneLast10}`;
  const suppression = await (deps.loadSuppressionState || loadSuppressionState)({ to }, {}, conn);
  if (suppression.suppressionLoaded !== true || suppression.suppression) return null;
  if (await (deps.disclaimedNumberBlocksSend || disclaimedNumberBlocksSend)({ to, conn })) return null;
  return {
    customerId: String(item.row.customer_id), scheduledServiceId: String(item.row.id), phoneLast10: item.phoneLast10,
    fromDate: item.day, fromStart: hhmm(item.row.window_start), offeredEnd: fit.windowEnd || slot.slotEnd,
    addedDriveMin: fit.addedDriveMin, visitSnapshot: buildVisitSnapshot(item.candidate.service),
    candidate, row: item.row,
  };
}

async function findCancellationFillCandidates(conn, cancelledVisit, slot, opts = {}) {
  const now = opts.now ?? new Date();
  const maxOffers = opts.maxOffers ?? MAX_OFFERS_PER_CAMPAIGN;
  const shadowMode = opts.shadowMode ?? true;
  const { fillList, loadVisitProperties: loadProps, loadDayRouteContext: loadCtx } = { loadVisitProperties, loadDayRouteContext, ...opts.deps };
  const fillListMod = fillList ?? require('./day-replan/fill-list')._internals;
  const techId = String(cancelledVisit.technician_id);
  const block = { day: slot.slotDate, techId, start: slot.startMin, min: slot.durationMin };
  const { visits = [] } = await fillListMod.movableVisits(conn, [block]);
  const preliminary = visits
    .map((v) => ({ ...v, phoneLast10: phoneLast10(v.row?.phone), daysUp: dayDiff(slot.slotDate, v.day) }))
    .filter((v) => v.phoneLast10 && String(v.row.customer_id) !== String(cancelledVisit.customer_id)
      && String(v.candidate.service?.technician_id || '') === techId
      && rowEligibleForMove(v.candidate.service)
      && v.daysUp >= 1 && v.daysUp <= maxMoveUpDaysForVisit(v.candidate.service));
  if (!preliminary.length) return [];

  const phones = [...new Set(preliminary.map((v) => v.phoneLast10))];
  const customerIds = [...new Set(preliminary.map((v) => String(v.row.customer_id)))];
  const { blockedPhones, blockedCustomers, prefsByCustomer } = await loadBlockedPhonesAndPrefs(
    conn, phones, customerIds, now, { shadowMode, cancelledCustomerId: cancelledVisit.customer_id },
  );
  const visitProps = propertyTextsEnforced()
    ? await loadProps(conn, preliminary.map((v) => ({ id: v.row.id, customer_id: v.row.customer_id, property_id: v.row.property_id })))
    : new Map();
  const ctx = opts.ctx ?? await loadCtx(conn, slot.slotDate, techId, now);
  const today = etDateString(now);
  const matched = [];
  for (const item of preliminary) {
    const scored = await scoreCandidateForSlot(conn, item, {
      blockedPhones, blockedCustomers, prefsByCustomer, visitProps, ctx, slot, techId, block, now, today, deps: opts.deps || {},
    });
    if (scored) matched.push(scored);
  }
  return pickTopDistinctByPhone(matched, maxOffers);
}

async function acquireCampaignWriteLocks(trx, { visit, slot, phones, customerIds }) {
  if (typeof trx.raw !== 'function') return;
  await acquireOccupancyLock(trx, slot.slotDate);
  await lockTechDays(trx, [{ techId: visit.technician_id, date: slot.slotDate }, { techId: null, date: slot.slotDate }]);
  for (const p of [...new Set(phones)].sort()) await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['sms_offers', p]);
  await lockAutofillKeys(trx, [`tech:${visit.technician_id}:${slot.slotDate}`, visit.customer_id ? `cust:${visit.customer_id}` : null, ...phones.map((p) => `p:${p}`), ...customerIds.map((c) => `c:${c}`)].filter(Boolean));
}

function rowEligibleForMove(row) {
  if (!row || row.customer_deleted_at || row.customer_active === false || rowIsHeld(row)) return false;
  if (row.auto_dispatch_locked || row.auto_dispatch_excluded) return false;
  if (OFFICE_REVIEW_PENDING_SOURCE_ACTIONS.includes(row.source_action) && row.customer_confirmed !== true) return false;
  return !(DISPATCH_OWNED_PENDING_SOURCE_ACTIONS.includes(row.source_action) && row.status === 'pending');
}

function visitMatchesOfferSnapshot(row, snap, customerId) {
  if (!row || !snap || rowIsHeld(row)) return false;
  const s = typeof snap === 'string' ? JSON.parse(snap) : snap;
  const norm = (v) => (v == null ? '' : String(v));
  const expected = [s.date, s.start, s.end, norm(s.status), norm(customerId), norm(s.visit_id), norm(s.service_type), norm(s.recurring_pattern)].join('|');
  const actual = [
    dateOnlyString(row.scheduled_date), hhmm(row.window_start), hhmm(row.window_end),
    norm(row.status), norm(row.customer_id), norm(row.visit_id), norm(row.service_type), norm(row.recurring_pattern),
  ].join('|');
  return actual === expected;
}

function rowMatchesSnapshot(row, snap, phoneKey, technicianId = null) {
  if (!rowEligibleForMove(row) || row.is_recurring !== true || row.is_callback) return false;
  if (technicianId && String(row.technician_id || '') !== String(technicianId)) return false;
  return phoneLast10(row.phone) === phoneKey && visitMatchesOfferSnapshot(row, snap, snap.customer_id);
}

function refitReloadedCandidate(reloaded, cand, { ctx, slot, block, now, today, deps }) {
  if (!reloaded || reloaded.unavailable || !reloaded.service) return null;
  const fromDay = dateOnlyString(reloaded.service.scheduled_date);
  const daysUp = dayDiff(slot.slotDate, fromDay);
  if (daysUp < 1 || daysUp > maxMoveUpDaysForVisit(reloaded.service)) return null;
  const fit = fitForCancelledSlot({ ...reloaded, prospective: true }, ctx, {
    slotDate: slot.slotDate, slotStart: slot.slotStart, techId: block.techId, block, now, today, fitInsideFn: deps.fillList?.fitInside,
  });
  return fit ? { ...cand, addedDriveMin: fit.addedDriveMin, offeredEnd: fit.windowEnd || slot.slotEnd } : null;
}

async function revalidateCandidateRow(trx, cand, { freshRow, coVisitCustomers, prefsByCustomer, visitProps, addOns, ctx, slot, block, now, today, deps }) {
  if (!rowMatchesSnapshot(freshRow, cand.visitSnapshot, cand.phoneLast10, block.techId)) return null;
  if (coVisitCustomers.has(`${cand.customerId}:${cand.visitSnapshot.date}`)) return null;
  if (!primaryQualifiesForVisit({ row: freshRow }, prefsByCustomer, visitProps)) return null;
  const to = `+1${cand.phoneLast10}`;
  const { loadSuppressionState: loadSupp, disclaimedNumberBlocksSend: checkDisc } = { loadSuppressionState, disclaimedNumberBlocksSend, ...deps };
  const supp = await loadSupp({ to }, {}, trx);
  if (supp.suppressionLoaded !== true || supp.suppression || await checkDisc({ to, conn: trx })) return null;
  if (!ctx) return cand;
  const planVisit = deps.fillList?.planVisitCandidate || require('./day-replan/fill-list')._internals.planVisitCandidate;
  const planned = await planVisit(trx, freshRow, cand.visitSnapshot.date, addOns || []);
  if (!planned) return null;
  const scoped = await applyPropertySchedulingPrefs(trx, planned, freshRow.property_id, { addOns: addOns || [], deps });
  return refitReloadedCandidate(scoped, cand, { ctx, slot, block, now, today, deps });
}

async function revalidateCandidatesUnderLock(trx, candidates, { visit, slot, ctx, now, deps }) {
  if (!candidates.length) return [];
  const svcIds = candidates.map((c) => c.scheduledServiceId);
  const custIds = [...new Set(candidates.map((c) => c.customerId))];
  const rows = await trx('scheduled_services as s').join('customers as c', 'c.id', 's.customer_id').whereIn('s.id', svcIds).forUpdate('s')
    .select('s.id', 's.customer_id', 's.property_id', 's.technician_id', 's.scheduled_date', 's.window_start', 's.window_end', 's.status', 's.visit_id', 's.service_type',
      's.recurring_pattern', 's.is_recurring', 's.is_callback', 's.estimated_duration_minutes', 's.auto_dispatch_locked', 's.auto_dispatch_excluded', 's.source_action', 's.customer_confirmed',
      'c.phone', 'c.first_name', 'c.last_name', 'c.active as customer_active', 'c.deleted_at as customer_deleted_at', ...heldColumn('s.'));
  const byId = new Map(rows.map((r) => [String(r.id), r]));
  const coVisits = await trx('scheduled_services').whereIn('customer_id', custIds).whereNotIn('id', svcIds)
    .whereIn('scheduled_date', [...new Set(candidates.map((c) => c.visitSnapshot.date))])
    .where((q) => q.whereNull('status').orWhereNotIn('status', NOT_A_ROUTE_STOP_STATUSES))
    .where(bookedVisitOrLiveHold).select('customer_id', 'scheduled_date');
  const coVisitCustomers = new Set(coVisits.map((r) => `${r.customer_id}:${dateOnlyString(r.scheduled_date)}`));
  const prefRows = await trx('notification_prefs').whereIn('customer_id', custIds).select('customer_id', 'sms_enabled', 'appointment_notify_primary', 'service_reminder_24h');
  const prefsByCustomer = new Map(prefRows.map((r) => [String(r.customer_id), r]));
  const visitProps = propertyTextsEnforced() ? await (deps.loadVisitProperties || loadVisitProperties)(trx, rows.map((r) => ({ id: r.id, customer_id: r.customer_id, property_id: r.property_id }))) : new Map();
  const addOns = ctx ? await trx('scheduled_service_addons').whereIn('scheduled_service_id', svcIds).select('scheduled_service_id', 'service_id', 'service_name', 'service_key_snapshot') : [];
  const block = { day: slot.slotDate, techId: String(visit.technician_id), start: slot.startMin, min: slot.durationMin };
  const today = etDateString(now);
  const out = [];
  for (const cand of candidates) {
    const valid = await revalidateCandidateRow(trx, cand, { freshRow: byId.get(String(cand.scheduledServiceId)), coVisitCustomers, prefsByCustomer, visitProps, addOns, ctx, slot, block, now, today, deps });
    if (valid) out.push(valid);
  }
  return out;
}

async function cancelledVisitUnchangedUnderLock(trx, visit, slot) {
  const row = await trx('scheduled_services').where({ id: visit.id }).forUpdate().first('status', 'technician_id', 'scheduled_date', 'window_start');
  return Boolean(row && row.status === 'cancelled' && String(row.technician_id) === String(visit.technician_id)
    && dateOnlyString(row.scheduled_date) === slot.slotDate && hhmm(row.window_start) === slot.slotStart);
}

async function invalidateRestoredVisitCampaign(jobId, { conn = db, now = new Date(), beforeGeneration = null } = {}) {
  const run = async (trx) => {
    const q = trx('cancel_autofill_campaigns').where({ cancelled_service_id: jobId, status: 'open' });
    if (beforeGeneration != null) q.where('cancel_generation', '<', beforeGeneration);
    const invalidated = await q.update({ status: 'cancelled', skip_reason: 'cancelled_visit_restored', updated_at: now }).returning('id');
    const ids = invalidated.map((r) => r.id).filter(Boolean);
    if (!ids.length) return 0;
    await trx('cancel_autofill_offers').whereIn('campaign_id', ids).whereIn('status', ['shadow', 'pending_send', 'sending', 'sent'])
      .update({ status: 'cancelled', closed_at: now, closed_reason: 'cancelled_visit_restored', updated_at: now });
    return ids.length;
  };
  return typeof conn.transaction === 'function' ? conn.transaction(run) : run(conn);
}

async function isTechDayAtCampaignCap(conn, technicianId, slotDate) {
  const row = await conn('cancel_autofill_campaigns').where({ technician_id: technicianId, slot_date: slotDate })
    .whereIn('status', ['open', 'claimed']).count('id as cnt').first();
  return Number(row?.cnt) >= MAX_CAMPAIGNS_PER_TECH_DAY;
}

function resolveEligibleSlotWindow(visit, now) {
  if (!visit.technician_id) return { skip: 'not_eligible_cancelled_visit' };
  if (rowIsHeld(visit)) return { skip: 'visit_was_held' };
  const slot = resolveSlotBounds(visit);
  if (!slot) return { skip: 'invalid_or_off_hour_slot' };
  const expiresAt = campaignExpiresAt(slot.slotDate, slot.slotStart);
  if (expiresAt.getTime() <= now.getTime() + MIN_OPEN_CAMPAIGN_MINUTES * 60000) return { skip: 'inside_24h_cutoff' };
  if (dayDiff(etDateString(now), slot.slotDate) > LONG_CADENCE_MAX_MOVE_UP_DAYS) return { skip: 'beyond_horizon' };
  return { slot, expiresAt };
}

async function persistCampaign(conn, { visit, slot, expiresAt, candidates, mode = 'shadow', expectedGeneration = null, now = new Date(), deps = {} }) {
  const isLive = mode === 'live';
  const offerStatus = isLive ? 'pending_send' : 'shadow';
  return conn.transaction(async (trx) => {
    const phones = candidates.map((c) => c.phoneLast10);
    const customerIds = candidates.map((c) => c.customerId);
    await acquireCampaignWriteLocks(trx, { visit, slot, phones, customerIds });
    if (!(await cancelledVisitUnchangedUnderLock(trx, visit, slot))) return { created: false, skipped: 'cancelled_visit_restored', campaignId: null, offerCount: 0, offers: [] };
    if ((await findRecentBurstCancelIds(trx, visit, now)).length >= 2) return { created: false, skipped: 'mass_or_series_cancel', campaignId: null, offerCount: 0, offers: [] };
    const cancelGeneration = await (deps.countRestorations || countRestorations)(trx, visit.id);
    if (expectedGeneration != null && cancelGeneration !== expectedGeneration) return { created: false, skipped: 'stale_cancel_generation', campaignId: null, offerCount: 0, offers: [] };
    if (await isTechDayAtCampaignCap(trx, visit.technician_id, slot.slotDate)) return { created: false, skipped: 'tech_day_cap', campaignId: null, offerCount: 0, offers: [] };
    const { isSlotWorkableAndOpen: checkWorkable } = { isSlotWorkableAndOpen, ...deps };
    const workable = await checkWorkable(trx, { technicianId: visit.technician_id, slotDate: slot.slotDate, startMin: slot.startMin, endMin: slot.endMin, now, deps });
    if (!workable.ok) return { created: false, skipped: workable.reason, campaignId: null, offerCount: 0, offers: [] };
    const { blockedPhones, blockedCustomers } = await loadActiveOfferBlocks(trx, phones, customerIds, now, { shadowMode: !isLive });
    await addCancellingCustomerPhones(trx, visit.customer_id, blockedPhones);
    const unblocked = candidates.filter((c) => !blockedPhones.has(c.phoneLast10) && !blockedCustomers.has(c.customerId));
    const eligible = await revalidateCandidatesUnderLock(trx, unblocked, { visit, slot, ctx: workable.ctx, now, deps });
    const [campaign] = await trx('cancel_autofill_campaigns').insert({
      cancelled_service_id: visit.id, cancel_generation: cancelGeneration, technician_id: visit.technician_id, slot_date: slot.slotDate,
      slot_start: slot.slotStart, slot_end: slot.slotEnd, slot_duration_min: slot.durationMin,
      mode: isLive ? 'live' : 'shadow', status: eligible.length ? 'open' : 'skipped', expires_at: expiresAt,
      skip_reason: eligible.length ? null : 'no_eligible_candidates',
    }).onConflict(['cancelled_service_id', 'cancel_generation']).ignore().returning('*');
    if (!campaign) return { created: false, campaignId: null, offerCount: 0, offers: [] };
    const offers = [];
    for (const cand of eligible) {
      const payload = {
        campaign_id: campaign.id, customer_id: cand.customerId, scheduled_service_id: cand.scheduledServiceId,
        phone_last10: cand.phoneLast10, offered_date: slot.slotDate, offered_start: slot.slotStart, offered_end: cand.offeredEnd || slot.slotEnd,
        from_date: cand.fromDate, from_start: cand.fromStart, added_drive_min: cand.addedDriveMin,
        visit_snapshot: JSON.stringify(cand.visitSnapshot), status: offerStatus,
      };
      const [inserted] = await trx('cancel_autofill_offers').insert(payload).returning('*');
      offers.push(inserted || payload);
    }
    return { created: true, campaign, campaignId: campaign.id, offerCount: eligible.length, offers };
  });
}

async function evaluateCancellationEligibility(conn, jobId, now, deps, suppressNewCampaign = false, expectedGeneration = null) {
  const cols = ['id', 'customer_id', 'technician_id', 'scheduled_date', 'window_start', 'window_end', 'estimated_duration_minutes', 'status', ...heldColumn()];
  const visit = await conn('scheduled_services').where({ id: jobId }).first(...cols);
  if (!visit || visit.status !== 'cancelled') return { skip: 'not_eligible_cancelled_visit' };
  if (expectedGeneration != null && (await (deps.countRestorations || countRestorations)(conn, visit.id)) !== expectedGeneration) return { skip: 'stale_cancel_generation' };
  if (await isMassOrSeriesCancel(conn, visit, now, { expectedGeneration, deps })) return { skip: 'mass_or_series_cancel' };
  if (suppressNewCampaign) return { skip: 'suppressed' };
  const timing = resolveEligibleSlotWindow(visit, now);
  if (timing.skip) return timing;
  if (await isTechDayAtCampaignCap(conn, visit.technician_id, timing.slot.slotDate)) return { skip: 'tech_day_cap' };
  const { isSlotWorkableAndOpen: checkWorkable } = { isSlotWorkableAndOpen, ...deps };
  const workable = await checkWorkable(conn, { technicianId: visit.technician_id, slotDate: timing.slot.slotDate, startMin: timing.slot.startMin, endMin: timing.slot.endMin, now, deps });
  if (!workable.ok) return { skip: workable.reason };
  return { visit, slot: timing.slot, expiresAt: timing.expiresAt, ctx: workable.ctx };
}

async function onVisitCancelledForAutofill(jobId, opts = {}) {
  const mode = featureGates.cancelAutofillSmsMode();
  if (mode === 'off') return { skipped: 'gate_off' };
  const { conn = db, now = new Date(), deps = {}, suppressNewCampaign = false, expectedGeneration = null } = opts;
  try {
    const check = await evaluateCancellationEligibility(conn, jobId, now, deps, Boolean(suppressNewCampaign), expectedGeneration);
    if (check.skip) return { skipped: check.skip };
    const finder = deps.findCandidates || findCancellationFillCandidates;
    const candidates = await finder(conn, check.visit, check.slot, { now, shadowMode: mode !== 'live', ctx: check.ctx, deps });
    const persisted = await persistCampaign(conn, { ...check, candidates, mode, expectedGeneration, now, deps });
    if (!persisted.created) return { skipped: persisted.skipped || 'duplicate_campaign' };
    logger.info(`[cancel-autofill] recorded ${mode} campaign ${persisted.campaignId} for slot ${check.slot.slotDate} ${check.slot.slotStart} (${persisted.offerCount} candidate(s))`);
    return { mode, campaignId: persisted.campaignId, offerCount: persisted.offerCount };
  } catch (err) {
    logger.warn(`[cancel-autofill] hook failed for ${jobId}: ${errorCode(err)}`);
    return { skipped: 'error', code: errorCode(err) };
  }
}

module.exports = {
  MAX_OFFERS_PER_CAMPAIGN, MAX_CAMPAIGNS_PER_TECH_DAY, MAX_AUTOFILL_SMS_PER_DAY, MAX_ADDED_DRIVE_MIN,
  COOLDOWN_DAYS, SHORT_CADENCE_MAX_MOVE_UP_DAYS, LONG_CADENCE_MAX_MOVE_UP_DAYS, LEAD_TIME_BEFORE_LOCK_HOURS,
  MASS_CANCEL_WINDOW_MINUTES, ROUTE_OCCUPYING_FROM_STATUSES, errorCode, hhmm, phoneLast10, shortDayLabel,
  lockAutofillKeys, rowEligibleForMove, visitMatchesOfferSnapshot, isMassOrSeriesCancel,
  maxMoveUpDaysForVisit, campaignExpiresAt, buildVisitSnapshot, buildOfferMessage,
  resolveSlotBounds, slotCollidesWithRoute, isSlotWorkableAndOpen, findCancellationFillCandidates,
  onVisitCancelledForAutofill, invalidateRestoredVisitCampaign,
};
