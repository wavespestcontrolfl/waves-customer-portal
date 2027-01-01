/**
 * 1-tap Post-Rain Route Mover (GATE_RAINOUT_BATCH_MOVER, owner 2026-12-01).
 *
 * Previews and commits batch rain-out moves for TODAY or TOMORROW with zero
 * Google Maps preview spend and all six safety guards enforced in code:
 *   1. Hold early rain-out texts until 7:30 AM ET (no operatorInitiated bypass
 *      before 7:30 AM ET; queued in sms_log with scheduled_for = 07:30 ET).
 *   2. Pre-split loadReminderOffIds BEFORE any DB write — reminders-off
 *      customers go to the Office Call List and are never auto-moved.
 *   3. Strict non-overlap (overlapAdvisory: false) inside every move write.
 *   4. Separate day-before copy ("rain is expected tomorrow") when moving a
 *      future date, never false "today" wording.
 *   5. Per-stop Pick-Link eligibility checked via RainOut.customerPickOffer so
 *      ineligible one-time/grouped/tomorrow stops never fail or promise a link.
 *   6. Morning outdoor-only self-book hold (rain-outdoor-hold.js) + fenced-lease
 *      idempotent batchKey tracking so retries recover crashed work without
 *      double-moving or double-texting.
 */
const crypto = require('crypto');
const db = require('../models/db');
const logger = require('./logger');
const RainOut = require('./rain-out');
const SmartRebooker = require('./rebooker');
const rainPass = require('./auto-dispatch/rain-pass');
const { loadReminderOffIds } = require('./auto-dispatch/reminder-off');
const weatherForecast = require('./weather-forecast');
const { withCatalogKeys, rainFitFor, RAIN_AFTER_HOURS } = require('./scheduling/rain-fit');
const { loadSeriesRows } = require('./scheduling/rain-plan-moves');
const { getBlackoutDates } = require('./scheduling/blackout-dates');
const { datesMoveSeries } = require('./lawn-rounds');
const { DAY_OPEN, DAY_CLOSE } = require('./auto-dispatch/candidate-slots');
const { loadTechStartPoints, homeFromMap } = require('./scheduling/tech-start-point');
const { loadDayStopPoints, stopPoint } = require('./scheduling/day-stop-points');
const { addedDriveAtStart } = require('./auto-dispatch/route-model');
const { resolveDryHours } = require('./auto-dispatch/dry-time');
const { shiftBlockMinutes } = require('./scheduling/window-rules');
const mowingDays = require('./auto-dispatch/mowing-days');
const { normalizePreferences } = require('./auto-dispatch/preferences');
const {
  applyAssignable, assertAssignableTechnician, isOffDay, loadTechShifts, absentTechDays, shiftBounds,
} = require('./technician-eligibility');
const { capabilitiesForServices, assertCapabilitiesActive } = require('./technician-capabilities');
const { loadActiveOutdoorHolds, saveOutdoorHold } = require('./scheduling/rain-outdoor-hold');
const { techScopedConfirmActive } = require('./scheduling/occupancy');
const { buildRescheduleLink } = require('./reschedule-link');
const { sendCustomerMessage } = require('./messaging/send-customer-message');
const { isRealProviderSend } = require('./sms-auto-send');
const { last10 } = require('./messaging/deferred-recipient-identity');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const { promiseMetaOf } = require('./time-promise');
const { linkedVisitsTogetherLive } = require('../config/feature-gates');
const { createTeller, resumedText, heldBodyNow, closeOthers } = require('./rain-out-together');
const { etDateString, etParts, parseETDateTime } = require('../utils/datetime-et');
const { addDateOnlyDays, dateOnlyString, validDateOnly } = require('../utils/date-only');

const BATCH_STOP_KEY_PREFIX = 'schedule.rain_batch.stop:';
const DEFERRED_ENTRY_POINT = 'rain_out_batch_deferred';
const DEFAULT_CLAIM_LEASE_MS = 2 * 60 * 1000;

const WEATHER_REASONS = new Set([
  'weather_rain', 'weather_lightning', 'weather_flood', 'weather_tropical', 'weather_hurricane', 'weather_wind', 'weather_heat',
]);
const BATCH_TEXT_START_MIN = 7 * 60 + 30; // 07:30 ET
const BATCH_TEXT_END_MIN = 20 * 60; // 20:00 ET
const MORNING_BLOCK = Object.freeze({ startMin: 8 * 60, endMin: 13 * 60, key: 'morning' });
const FULL_DAY_BLOCK = Object.freeze({ startMin: DAY_OPEN, endMin: DAY_CLOSE, key: 'full_day' });
const MAX_LOOKAHEAD_DAYS = 7;
const MAX_TARGET_DATE_AHEAD_DAYS = 2;
const HIGH_DETOUR_MINUTES = 30;
const { DRY_PCT } = rainPass;

const pad2 = (n) => String(n).padStart(2, '0');
const minToHHMM = (min) => `${pad2(Math.floor(min / 60))}:${pad2(min % 60)}`;
const hhmmToMin = (hhmm) => {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
const overlaps = (a, b) => a.start < b.end && b.start < a.end;

function isInsideBatchTextWindow(now = new Date()) {
  const { hour, minute } = etParts(now);
  const mins = hour * 60 + minute;
  return mins >= BATCH_TEXT_START_MIN && mins < BATCH_TEXT_END_MIN;
}

function nextBatchTextReleaseET(now = new Date()) {
  const { hour, minute } = etParts(now);
  const mins = hour * 60 + minute;
  let targetYmd = etDateString(now);
  if (mins >= BATCH_TEXT_START_MIN) {
    targetYmd = addDateOnlyDays(targetYmd, 1);
  }
  return parseETDateTime(`${targetYmd}T07:30:00`);
}

function resolveBlock(block) {
  if (!block || block === 'morning') return { ...MORNING_BLOCK };
  if (block === 'full_day') return { ...FULL_DAY_BLOCK };
  if (typeof block === 'object') {
    const startMin = Number(block.startMin);
    const endMin = Number(block.endMin);
    if (Number.isFinite(startMin) && Number.isFinite(endMin) && endMin > startMin) {
      return { startMin: Math.max(DAY_OPEN, Math.round(startMin)), endMin: Math.min(DAY_CLOSE, Math.round(endMin)), key: 'custom' };
    }
  }
  return null;
}

function validatePreviewDate(date, todayStr) {
  if (!validDateOnly(String(date || ''))) return 'bad_date';
  const maxDate = addDateOnlyDays(todayStr, MAX_TARGET_DATE_AHEAD_DAYS);
  if (date < todayStr) return 'past_date';
  if (date > maxDate) return 'date_too_far';
  return null;
}

const STOP_SELECT_COLS = [
  'ss.*',
  'c.id as cust_id',
  'c.first_name', 'c.last_name', 'c.phone', 'c.zip',
  'c.address_line1 as customer_address_line1', 'c.city as customer_city', 'c.zip as customer_zip',
  'c.latitude as customer_latitude', 'c.longitude as customer_longitude',
  'c.active as customer_active', 'c.deleted_at as customer_deleted_at',
  'p.latitude as property_latitude', 'p.longitude as property_longitude',
];

async function loadDayStops(conn, date, technicianId) {
  let query = conn('scheduled_services as ss')
    .join('customers as c', 'c.id', 'ss.customer_id')
    .leftJoin('customer_properties as p', 'p.id', 'ss.property_id')
    .where('ss.scheduled_date', date)
    .whereIn('ss.status', RainOut.MOVABLE_STATUSES)
    .whereNotNull('ss.window_start')
    .whereNull('c.deleted_at')
    .select(...STOP_SELECT_COLS)
    .orderBy('ss.window_start', 'asc')
    .orderBy('ss.id', 'asc');
  if (technicianId && technicianId !== 'all') {
    query = query.where('ss.technician_id', technicianId);
  }
  return query;
}

async function defaultLoadStopById(conn, serviceId) {
  return conn('scheduled_services as ss')
    .join('customers as c', 'c.id', 'ss.customer_id')
    .leftJoin('customer_properties as p', 'p.id', 'ss.property_id')
    .where('ss.id', serviceId)
    .whereNull('c.deleted_at')
    .select(...STOP_SELECT_COLS)
    .first();
}

function memberEndMin(member, fallbackStartMin) {
  const blk = shiftBlockMinutes(member || {});
  if (blk.startMin != null && blk.endMin != null && blk.endMin > blk.startMin) return blk.endMin;
  const est = Number(member?.estimated_duration_minutes);
  return Number.isFinite(est) && est > 0 ? fallbackStartMin + Math.round(est) : fallbackStartMin;
}

function groupPhysicalStops(rows) {
  const byKey = new Map();
  for (const row of rows) {
    const key = row.visit_id ? `visit:${row.visit_id}` : `svc:${row.id}`;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(row);
  }
  const sortMin = (row) => {
    const m = hhmmToMin(row.window_start);
    return m == null ? Number.MAX_SAFE_INTEGER : m;
  };
  const stops = [];
  for (const members of byKey.values()) {
    const sorted = [...members].sort((a, b) => sortMin(a) - sortMin(b) || String(a.id).localeCompare(String(b.id)));
    const anchor = sorted[0];
    const startMin = hhmmToMin(anchor.window_start) ?? DAY_OPEN;
    const rawEndMin = Math.max(...sorted.map((m) => memberEndMin(m, startMin)));
    // Preserve exact service duration (no rounding to whole hours — ends may fall off-hour).
    const durationMin = Math.max(15, rawEndMin - startMin);
    stops.push({
      anchor,
      members: sorted,
      memberIds: sorted.map((m) => String(m.id)),
      startMin,
      endMin: startMin + durationMin,
      durationMin,
      point: stopPoint(anchor),
    });
  }
  return stops.sort((a, b) => a.startMin - b.startMin || String(a.anchor.id).localeCompare(String(b.anchor.id)));
}

function createForecastReader(readFn) {
  const cache = new Map();
  return async (point) => {
    if (!point) return null;
    const key = `${point.lat.toFixed(3)},${point.lng.toFixed(3)}`;
    if (!cache.has(key)) {
      cache.set(key, Promise.resolve().then(() => readFn(point.lat, point.lng)).catch(() => null));
    }
    return cache.get(key);
  };
}

function clashesTaken(taken, techId, date, start, end, techScoped = techScopedConfirmActive()) {
  if (!techScoped) {
    return taken.some((t) => t.date === date && overlaps(t, { start, end }));
  }
  const tech = techId == null || techId === '' ? null : String(techId);
  return taken.some((t) => t.date === date && (tech == null || t.tech == null || t.tech === tech) && overlaps(t, { start, end }));
}

// A grouped stop is one old shared record. Linked jobs looked at as one (`asOneStop`) are not: each still moves by itself.
const isGroupedStop = (stop) => !stop.linked && (stop.memberIds.length > 1 || Boolean(stop.anchor.visit_id));

function slotIsFree(stop, date, startMin, endMin, { occupancy, taken, rainOut, targetTechId = null }) {
  const techId = targetTechId !== null ? targetTechId : stop.anchor.technician_id;
  const origTechId = stop.anchor.technician_id ? String(stop.anchor.technician_id) : null;
  const isCrossTech = Boolean(techId != null && String(techId) !== origTechId);
  const isGrouped = isGroupedStop(stop);
  const techScoped = !(isGrouped && isCrossTech) && techScopedConfirmActive();
  if (clashesTaken(taken, techId, date, startMin, endMin, techScoped)) return false;
  const conflicts = rainOut.conflictsForTarget(
    occupancy,
    stop.anchor.id,
    date,
    { start: minToHHMM(startMin), end: minToHHMM(endMin) },
    { excludeServiceIds: stop.memberIds, technicianId: techScoped ? techId : null },
  );
  return conflicts.length === 0;
}

function spanRainVerdict(hourly, alerts, date, startMin, endMin, dryAfterHours = RAIN_AFTER_HOURS) {
  if (!Array.isArray(hourly) || !Array.isArray(alerts)) {
    return { dry: false, unknownForecast: true, peak: null, stormLabel: null };
  }
  const storm = rainPass.spanStorm(hourly, date, startMin, endMin, alerts, {
    thunderMinPct: rainPass.THUNDER_DRY_PCT,
    afterHours: dryAfterHours,
  });
  if (storm.wetByStorm || (storm.peak != null && storm.peak >= DRY_PCT)) {
    return { dry: false, unknownForecast: false, peak: storm.peak ?? null, stormLabel: storm.stormLabel || null };
  }
  if (!storm.complete) {
    return { dry: false, unknownForecast: true, peak: storm.peak ?? null, stormLabel: storm.stormLabel || null };
  }
  return { dry: true, unknownForecast: false, peak: storm.peak ?? null, stormLabel: null };
}

function techFirstName(tech) {
  const raw = String(tech?.name || '').trim();
  return raw ? raw.split(/\s+/)[0] : null;
}

function matchesTechId(rowTechId, targetTechId) {
  if (targetTechId == null) return rowTechId == null;
  return rowTechId != null && String(rowTechId) === String(targetTechId);
}

function addedDriveMinutesForSlot(stop, techId, candDate, startMin, { occupancyCoords, taken, vacatedIds, techHomes }) {
  if (!stop.point) return 0;
  const origin = homeFromMap(techHomes, techId);
  const memberSet = new Set(stop.memberIds.map(String));
  const seenVisits = new Set();
  const dayStops = [];
  const pushStop = (item) => {
    if (!item?.point) return;
    const vk = item.visitId ? String(item.visitId) : null;
    if (vk && seenVisits.has(vk)) return;
    if (vk) seenVisits.add(vk);
    dayStops.push(item);
  };
  for (const row of occupancyCoords || []) {
    if (row.date !== candDate) continue;
    if (memberSet.has(String(row.id)) || vacatedIds.has(String(row.id))) continue;
    if (matchesTechId(row.technicianId, techId)) pushStop(row);
  }
  for (const t of taken || []) {
    if (t.date === candDate && matchesTechId(t.tech, techId)) {
      pushStop({ id: t.id, visitId: t.visitId || null, startMin: t.start, point: t.point });
    }
  }
  return addedDriveAtStart(dayStops, { startMin, point: stop.point }, origin);
}

function groupedOriginBlockedOnDate(stop, tech, candDate, ctx) {
  const origId = normId(stop.anchor.technician_id);
  const isGrouped = isGroupedStop(stop);
  return Boolean(isGrouped && origId && normId(tech.id) !== origId && ctx.absentTechDays?.has(`${origId}:${candDate}`));
}

function techCanTakeStopOnDate({ tech, candDate, startMin, endMin, stop, ctx }) {
  if (groupedOriginBlockedOnDate(stop, tech, candDate, ctx)) return false;
  if (tech.id != null) {
    if (isOffDay(tech, candDate) || ctx.absentTechDays?.has(`${tech.id}:${candDate}`)) return false;
    const shift = typeof ctx.techShifts === 'function' ? ctx.techShifts(tech.id, candDate) : null;
    if (shift) {
      const bounds = shiftBounds(shift, startMin, endMin);
      if (bounds.openMin > startMin || bounds.closeMin < endMin) return false;
    }
    if (stop.blockedTechIds?.has(String(tech.id))) return false;
  }
  return !(stop.mowingRule && mowingDays.blocksDay(candDate, stop.mowingRule));
}

function eligibleTechsForStop(stop, ctx) {
  const origId = stop.anchor.technician_id ? String(stop.anchor.technician_id) : null;
  const pool = Array.isArray(ctx.assignableTechs) ? ctx.assignableTechs : [];
  if (!pool.length) return [];
  const ordered = [];
  const own = origId ? pool.find((t) => String(t.id) === origId) : null;
  if (own) ordered.push(own);
  const isGrouped = isGroupedStop(stop);
  const groupedOrigBlocked = isGrouped && origId && !own;
  if (ctx.allowCrossTech !== false && !groupedOrigBlocked) {
    for (const tech of pool) {
      if (!own || String(tech.id) !== String(own.id)) ordered.push(tech);
    }
  }
  return ordered;
}

function pickBestCandidate(candidates) {
  if (!candidates.length) return null;
  const lowDetour = candidates.filter((c) => c.addedDriveMinutes <= HIGH_DETOUR_MINUTES);
  const pool = lowDetour.length ? lowDetour : candidates;
  pool.sort((a, b) => (a.score - b.score)
    || (a.dayOffset - b.dayOffset)
    || (Number(a.isCrossTech) - Number(b.isCrossTech))
    || (a.startMin - b.startMin));
  return pool[0];
}

function findDryTargetForStop(stop, hourly, alerts, ctx) {
  const { date, block, todayStr, nowMin, lookaheadDates, occupancy, taken, rainOut, sourceDateClosed = false } = ctx;
  const dur = stop.durationMin;
  const origTechId = stop.anchor.technician_id ? String(stop.anchor.technician_id) : null;
  const techs = eligibleTechsForStop(stop, ctx);
  let sawUnknownForecast = false;

  const evalVerdict = (() => {
    const cache = new Map();
    return (candDate, start, end) => {
      const k = `${candDate}|${start}|${end}`;
      if (!cache.has(k)) cache.set(k, spanRainVerdict(hourly, alerts, candDate, start, end, stop.dryAfterHours));
      return cache.get(k);
    };
  })();

  const evalSlot = (tech, candDate, dayOffset, start, isSameDay) => {
    const end = start + dur;
    if (!techCanTakeStopOnDate({ tech, candDate, startMin: start, endMin: end, stop, ctx })) return null;
    if (!slotIsFree(stop, candDate, start, end, { occupancy, taken, rainOut, targetTechId: tech.id })) return null;
    const verdict = evalVerdict(candDate, start, end);
    if (!verdict.dry) {
      if (verdict.unknownForecast) sawUnknownForecast = true;
      return null;
    }
    const targetTechId = tech.id != null ? String(tech.id) : null;
    const isCrossTech = Boolean(targetTechId && targetTechId !== origTechId);
    const addedDriveMinutes = addedDriveMinutesForSlot(stop, targetTechId, candDate, start, ctx);
    const score = addedDriveMinutes + (dayOffset * 5) + (isCrossTech ? 4 : 0);
    return {
      date: candDate, startMin: start, endMin: end, rainChance: verdict.peak, isSameDay,
      technicianId: targetTechId, technicianName: techFirstName(tech), isCrossTech,
      addedDriveMinutes, highDetour: addedDriveMinutes > HIGH_DETOUR_MINUTES,
      dryAfterHours: stop.dryAfterHours, dayOffset, score,
    };
  };

  // Step A: later dry open hour on the SAME date (owner 2026-11-26: later same day first), route-optimized.
  if (block.key !== 'full_day' && !sourceDateClosed) {
    const earliestSameDay = Math.max(
      Math.ceil(block.endMin / 60) * 60,
      stop.startMin + 60,
      date === todayStr ? Math.ceil((nowMin + 60) / 60) * 60 : 0,
    );
    const sameDayCandidates = [];
    for (const tech of techs) {
      for (let start = earliestSameDay; start + dur <= DAY_CLOSE; start += 60) {
        const cand = evalSlot(tech, date, 0, start, true);
        if (cand) sameDayCandidates.push(cand);
      }
    }
    const bestSameDay = pickBestCandidate(sameDayCandidates);
    if (bestSameDay) return { target: bestSameDay, unknownForecast: false };
  }

  // Step B: route-optimized dry open slot across eligible tech work days (nearest dry days + cross-tech spillover).
  const futureCandidates = [];
  for (let i = 0; i < lookaheadDates.length; i += 1) {
    const candDate = lookaheadDates[i];
    const dayOffset = i + 1;
    for (const tech of techs) {
      for (let start = DAY_OPEN; start + dur <= DAY_CLOSE; start += 60) {
        const cand = evalSlot(tech, candDate, dayOffset, start, false);
        if (cand) futureCandidates.push(cand);
      }
    }
  }
  const bestFuture = pickBestCandidate(futureCandidates);
  if (bestFuture) return { target: bestFuture, unknownForecast: false };
  return { target: null, unknownForecast: sawUnknownForecast };
}

async function resolvePickEligibility(stop, { isFutureDate, now, rainOut, reasonCode }) {
  if (isFutureDate) {
    return { pickLinkEligible: false, pickLinkUnavailableReason: 'future_scheduled_date' };
  }
  if (stop.memberIds.length > 1 || stop.anchor.visit_id) {
    return { pickLinkEligible: false, pickLinkUnavailableReason: 'grouped_stop' };
  }
  const pickClock = isInsideBatchTextWindow(now) ? now : nextBatchTextReleaseET(now);
  const offer = await rainOut.customerPickOffer(stop.anchor, pickClock);
  if (offer?.available !== true) {
    return { pickLinkEligible: false, pickLinkUnavailableReason: offer?.unavailableReason || 'pick_unavailable' };
  }
  if (reasonCode && offer.previewByReason && !offer.previewByReason[reasonCode]) {
    return { pickLinkEligible: false, pickLinkUnavailableReason: 'pick_text_too_long' };
  }
  return { pickLinkEligible: true, pickLinkUnavailableReason: null };
}

function customerDisplayName(row) {
  return `${row.first_name || ''} ${row.last_name || ''}`.trim() || 'Customer';
}

function stopSummaryBase(stop) {
  return {
    serviceId: String(stop.anchor.id),
    memberIds: stop.memberIds,
    technicianId: stop.anchor.technician_id ? String(stop.anchor.technician_id) : null,
    customerId: String(stop.anchor.customer_id),
    customerName: customerDisplayName(stop.anchor),
    customerPhone: stop.anchor.phone || null,
    serviceType: stop.anchor.service_type,
    currentWindow: { start: minToHHMM(stop.startMin), end: minToHHMM(stop.endMin) },
    isRecurring: stop.anchor.is_recurring === true,
  };
}

async function defaultLoadStopAddons(conn, serviceIds) {
  if (!Array.isArray(serviceIds) || !serviceIds.length) return [];
  return conn('scheduled_service_addons')
    .whereIn('scheduled_service_id', serviceIds)
    .select('scheduled_service_id', 'service_name', 'service_key_snapshot');
}

async function expandPreviewGroupMembers(rows, { conn, loadGroupMembersFn }) {
  const list = Array.isArray(rows) ? rows : [];
  const visitIds = [...new Set(list.map((r) => r.visit_id).filter(Boolean))];
  if (!visitIds.length) return { rows: list, failed: false };
  try {
    const extra = await loadGroupMembersFn(conn, visitIds);
    const byId = new Map(list.map((r) => [String(r.id), r]));
    for (const m of extra || []) {
      const id = String(m.id);
      if (!byId.has(id)) byId.set(id, m);
    }
    return { rows: [...byId.values()], failed: false };
  } catch (err) {
    logger.warn(`[rain-out-batch] preview group-member lookup failed (treating grouped stops as outdoor): ${err.message}`);
    return { rows: list, failed: true };
  }
}

async function stopIsRainOk(stop, { addonsByServiceId, conn, withCatalogKeysFn }) {
  const items = [];
  for (const m of stop.members) {
    items.push({ name: m.service_type, serviceKey: m.service_key_snapshot || null });
    for (const a of addonsByServiceId.get(String(m.id)) || []) {
      items.push({ name: a.service_name, serviceKey: a.service_key_snapshot || null });
    }
  }
  const resolved = await withCatalogKeysFn(items, conn, { gate: null });
  return rainFitFor(resolved) === 'prefer';
}

async function classifyStops({
  stops, block, conn, withCatalogKeysFn, loadStopAddonsFn = defaultLoadStopAddons, groupMembersFailed = false, addonsUnreadable: callerAddonsFailed = false,
}) {
  const keptIndoor = [];
  const keptOutsideBlock = [];
  const outdoorInBlock = [];
  const allMemberIds = stops.flatMap((s) => s.memberIds);
  let addonsByServiceId = new Map();
  let addonsUnreadable = Boolean(callerAddonsFailed);
  if (allMemberIds.length) {
    try {
      const addonRows = await loadStopAddonsFn(conn, allMemberIds);
      for (const a of addonRows || []) {
        const sid = String(a.scheduled_service_id);
        if (!addonsByServiceId.has(sid)) addonsByServiceId.set(sid, []);
        addonsByServiceId.get(sid).push(a);
      }
    } catch (err) {
      // Fail closed to outdoor (same rule as rain-fit.js outdoorStopRows) so an
      // unreadable outdoor add-on never leaves a stop stranded in keptIndoor.
      logger.warn(`[rain-out-batch] stop add-on lookup failed (treating stops as outdoor): ${err.message}`);
      addonsUnreadable = true;
    }
  }
  for (const stop of stops) {
    const canClassifyIndoor = !addonsUnreadable && !(groupMembersFailed && stop.anchor.visit_id);
    if (canClassifyIndoor && await stopIsRainOk(stop, { addonsByServiceId, conn, withCatalogKeysFn })) {
      keptIndoor.push({ ...stopSummaryBase(stop), reason: 'indoor_rain_ok' });
      continue;
    }
    if (stop.startMin < block.startMin || stop.startMin >= block.endMin) {
      keptOutsideBlock.push({ ...stopSummaryBase(stop), reason: 'outside_block' });
      continue;
    }
    outdoorInBlock.push(stop);
  }
  return { keptIndoor, keptOutsideBlock, outdoorInBlock };
}

async function splitReminderOffStops(outdoorStops, { conn, loadReminderOffIdsFn, groupMembersFailed = false }) {
  const allRows = outdoorStops.flatMap((s) => s.members);
  let offIds = null;
  try {
    offIds = await loadReminderOffIdsFn(conn, allRows);
  } catch (err) {
    logger.warn(`[rain-out-batch] reminder-off lookup failed (fail closed to Call List): ${err.message}`);
    return {
      reminderOn: [],
      callList: outdoorStops.map((s) => ({ ...stopSummaryBase(s), reason: 'reminders_unreadable' })),
    };
  }
  const reminderOn = [];
  const callList = [];
  for (const stop of outdoorStops) {
    if (groupMembersFailed && stop.anchor.visit_id) {
      callList.push({ ...stopSummaryBase(stop), reason: 'reminders_unreadable' });
      continue;
    }
    const anyOff = stop.memberIds.some((id) => offIds.has(String(id)));
    if (anyOff) callList.push({ ...stopSummaryBase(stop), reason: 'reminders_off' });
    else reminderOn.push(stop);
  }
  return { reminderOn, callList };
}

async function defaultLoadAssignableTechs(conn) {
  return applyAssignable(conn('technicians')).select('id', 'name', 'work_days', 'employment_status', 'field_dispatchable');
}

async function defaultLoadMowingPrefs(conn, customerIds) {
  if (!Array.isArray(customerIds) || !customerIds.length) return [];
  return conn('property_preferences').whereIn('customer_id', customerIds).select('customer_id', 'preferred_day', 'mowing_days');
}

async function defaultLoadTechBlockedCategories(conn, technicianIds) {
  if (!Array.isArray(technicianIds) || !technicianIds.length) return new Map();
  try {
    const rows = await conn('technician_capabilities').whereIn('technician_id', technicianIds).where({ active: false }).select('technician_id', 'service_category');
    const out = new Map();
    for (const row of rows || []) {
      const tid = String(row.technician_id);
      if (!out.has(tid)) out.set(tid, new Set());
      if (row.service_category) out.get(tid).add(row.service_category);
    }
    return out;
  } catch (err) {
    logger.warn(`[rain-out-batch] tech capability lookup failed: ${err.message}`);
    return new Map();
  }
}

async function resolveStopDryHours(stop, { addonsByServiceId, conn, resolveDryHoursFn }) {
  let maxHours = null;
  for (const m of stop.members) {
    const items = [
      { name: m.service_type, serviceKey: m.service_key_snapshot || null },
      ...((addonsByServiceId.get(String(m.id)) || []).map((a) => ({ name: a.service_name, serviceKey: a.service_key_snapshot || null }))),
    ];
    for (const item of items) {
      try {
        const res = await resolveDryHoursFn(conn, { customerId: stop.anchor.customer_id, serviceType: item.name, serviceKey: item.serviceKey });
        const hrs = Number(res?.hours);
        if (Number.isFinite(hrs)) {
          const clamped = Math.max(0, hrs);
          maxHours = maxHours == null ? clamped : Math.max(maxHours, clamped);
        }
      } catch { /* fall back to RAIN_AFTER_HOURS */ }
    }
  }
  return maxHours == null ? RAIN_AFTER_HOURS : maxHours;
}

async function resolveBlockedTechIdsForStop(stop, { addonsByServiceId, conn, blockedByTech, categoriesForServicesFn }) {
  const blocked = new Set();
  if (!blockedByTech?.size) return blocked;
  try {
    const items = stop.members.flatMap((m) => [
      m,
      ...(addonsByServiceId?.get(String(m.id)) || []).map((a) => ({
        service_type: a.service_name,
        service_key_snapshot: a.service_key_snapshot || null,
      })),
    ]);
    const cats = ((await categoriesForServicesFn(conn, items)) || []).flat();
    for (const [tid, offSet] of blockedByTech.entries()) {
      if (cats.some((cat) => offSet.has(cat))) blocked.add(tid);
    }
  } catch { /* advisory capability check */ }
  return blocked;
}

function stopHasLawnCareWork(stop, addonsByServiceId) {
  if (stop.members.some((m) => mowingDays.isLawnCareService(m.service_type))) return true;
  return stop.members.some((m) => (addonsByServiceId.get(String(m.id)) || []).some((a) => mowingDays.isLawnCareService(a.service_name)));
}

async function enrichStopsForPacking(reminderOn, { conn, d, addonsByServiceId, blockedByTech }) {
  if (!reminderOn.length) return;
  const lawnCustIds = [...new Set(
    reminderOn.filter((s) => stopHasLawnCareWork(s, addonsByServiceId)).map((s) => s.anchor.customer_id).filter(Boolean),
  )];
  const prefRows = lawnCustIds.length ? await d.loadMowingPrefsFn(conn, lawnCustIds) : [];
  const prefByCust = new Map((prefRows || []).map((r) => [String(r.customer_id), r]));

  for (const stop of reminderOn) {
    if (stopHasLawnCareWork(stop, addonsByServiceId)) {
      const prefRow = prefByCust.get(String(stop.anchor.customer_id)) || null;
      const norm = normalizePreferences(prefRow, stop.anchor.service_type);
      stop.mowingRule = mowingDays.ruleFor(prefRow, norm.preferred_day_indexes);
    } else {
      stop.mowingRule = null;
    }
    stop.dryAfterHours = await resolveStopDryHours(stop, { addonsByServiceId, conn, resolveDryHoursFn: d.resolveDryHoursFn });
    stop.blockedTechIds = await resolveBlockedTechIdsForStop(stop, { addonsByServiceId, conn, blockedByTech, categoriesForServicesFn: d.categoriesForServicesFn });
  }
}

function resolveAlertsReader(deps) {
  if (deps.activeAlerts) return deps.activeAlerts;
  if (deps.hourlyRain) return async () => [];
  return (lat, lng) => weatherForecast.getNwsActiveAlerts(lat, lng, { fetchTimeoutMs: weatherForecast.NWS_PATIENT_WAIT_MS });
}

const FORECAST_CONCURRENCY = 4;
const FORECAST_DEADLINE_MS = 12000;

function pointCacheKey(point) {
  return point ? `${point.lat.toFixed(3)},${point.lng.toFixed(3)}` : null;
}

async function prefetchForecastsWithDeadline(stops, { readForecast, readAlerts, concurrency = FORECAST_CONCURRENCY, deadlineMs = FORECAST_DEADLINE_MS } = {}) {
  const out = new Map();
  const uniquePoints = new Map();
  for (const s of stops || []) {
    const key = pointCacheKey(s.point);
    if (key && !uniquePoints.has(key)) uniquePoints.set(key, s.point);
  }
  const entries = [...uniquePoints.entries()];
  if (!entries.length) return out;
  let idx = 0;
  let expired = false;
  const runWorker = async () => {
    while (!expired && idx < entries.length) {
      const [key, point] = entries[idx];
      idx += 1;
      const [hourly, alerts] = await Promise.all([
        readForecast(point).catch(() => null),
        readAlerts ? readAlerts(point).catch(() => null) : Promise.resolve([]),
      ]);
      if (!expired) out.set(key, { hourly, alerts });
    }
  };
  const workers = Promise.all(Array.from({ length: Math.min(concurrency, entries.length) }, runWorker));
  let timer = null;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => { expired = true; resolve(); }, Math.max(25, Number(deadlineMs) || FORECAST_DEADLINE_MS));
    if (typeof timer.unref === 'function') timer.unref();
  });
  await Promise.race([workers, deadline]);
  if (timer) clearTimeout(timer);
  return new Map(out);
}

function resolvePreviewDeps(conn, deps) {
  const hourlyReader = deps.hourlyRain || ((lat, lng) => weatherForecast.getNwsHourlyRainPatient(lat, lng, { read: deps.nwsHourlyRain, backup: null }));
  return {
    rainOut: deps.rainOut || RainOut,
    readForecast: createForecastReader(hourlyReader), readAlerts: createForecastReader(resolveAlertsReader(deps)),
    blackoutsFn: deps.blackoutDates || ((from, to) => getBlackoutDates(from, to, conn, { strict: false })),
    loadStopsFn: deps.loadDayStops || loadDayStops, loadGroupMembersFn: deps.loadGroupMembers || defaultLoadGroupMembers,
    loadStopAddonsFn: deps.loadStopAddons || defaultLoadStopAddons, loadReminderOffIdsFn: deps.loadReminderOffIds || loadReminderOffIds,
    withCatalogKeysFn: deps.withCatalogKeys || withCatalogKeys, loadSeriesFn: deps.loadSeries || loadSeriesRows,
    linkedIdsFn: deps.linkedVisitIds,
    loadHoldsFn: deps.loadActiveOutdoorHolds || loadActiveOutdoorHolds,
    loadAssignableTechsFn: deps.loadAssignableTechs || defaultLoadAssignableTechs, loadTechShiftsFn: deps.loadTechShifts || loadTechShifts,
    loadAbsentTechDaysFn: deps.loadAbsentTechDays || absentTechDays,
    loadTechBlockedCategoriesFn: deps.loadTechBlockedCategories || defaultLoadTechBlockedCategories,
    loadMowingPrefsFn: deps.loadMowingPrefs || defaultLoadMowingPrefs,
    loadOccupancyCoordsFn: deps.loadOccupancyCoords || loadDayStopPoints,
    loadTechStartPointsFn: deps.loadTechStartPoints || loadTechStartPoints,
    resolveDryHoursFn: deps.resolveDryHours || resolveDryHours, categoriesForServicesFn: deps.categoriesForServices || capabilitiesForServices,
  };
}

function willMoveWholePlan(job, targetDate, seriesRow = null) {
  if (process.env.GATE_COLLECTIVE_SERIES_ANCHOR !== 'true') return false;
  const row = seriesRow || job;
  if (!row || row.is_recurring !== true) return false;
  const fromDate = dateOnlyString(row.scheduled_date || job?.scheduled_date) || '';
  const toDate = dateOnlyString(targetDate) || '';
  return Boolean(fromDate && toDate && datesMoveSeries(row, fromDate, toDate));
}

/**
 * Linked jobs are one visit (owner 2026-12-30): gives each its `visit` and puts them next to each other in the list. Only
 * jobs this batch has to move, of one technician at one saved home; an unreadable link leaves every job on its own.
 */
async function linkStops(stops, date, conn, linkedIdsFn = require('./linked-day-jobs').linkedVisitIds) {
  if (!linkedVisitsTogetherLive()) return stops;
  const visitIds = await linkedIdsFn(conn, [date]).catch((err) => { logger.warn(`[rain-out-batch] linked jobs not read: ${err.message}`); return new Map(); });
  const visitOf = (stop) => {
    const visitId = isGroupedStop(stop) || !stop.anchor.property_id ? null : visitIds.get(String(stop.anchor.id));
    return visitId ? [visitId, stop.anchor.customer_id, stop.anchor.technician_id, stop.anchor.property_id].join('|') : null;
  };
  const ordered = [];
  for (const stop of stops) {
    if (ordered.includes(stop)) continue;
    const key = visitOf(stop);
    const visit = key ? stops.filter((other) => visitOf(other) === key) : [stop];
    if (visit.length > 1) stop.visit = visit;
    ordered.push(...visit);
  }
  return ordered;
}

// Linked jobs as one stop: each starts on the first whole hour after the one before it.
function asOneStop(visit) {
  const startsAfter = [];
  let length = 0;
  for (const stop of visit) {
    startsAfter.push(Math.ceil(length / 60) * 60);
    length = startsAfter[startsAfter.length - 1] + stop.durationMin;
  }
  const whole = {
    ...visit[0], linked: true, durationMin: length,
    memberIds: visit.flatMap((stop) => stop.memberIds),
    dryAfterHours: Math.max(...visit.map((stop) => stop.dryAfterHours)),
    mowingRule: visit.find((stop) => stop.mowingRule)?.mowingRule || null,
    blockedTechIds: new Set(visit.flatMap((stop) => [...(stop.blockedTechIds || [])])),
  };
  return { whole, startsAfter };
}

// Both when one dry opening holds both; otherwise each is looked at by itself, as before.
function findTogether(stop, placed, find) {
  if (stop.visit) {
    const { whole, startsAfter } = asOneStop(stop.visit);
    const { target } = find(whole);
    stop.visit.forEach((one, i) => {
      const startMin = target ? target.startMin + startsAfter[i] : null;
      if (target) placed.set(one, { target: { ...target, startMin, endMin: startMin + one.durationMin } });
    });
  }
  return placed.get(stop) || find(stop);
}

async function packMovableStops({
  reminderOn, date, resolvedBlock, todayStr, now, lookaheadDates, occupancy, occupancyCoords,
  assignableTechs, techShifts, absentTechDays: absentDays, techHomes, allowCrossTech,
  seriesMap, callList, readForecast, readAlerts, forecastDeadlineMs = FORECAST_DEADLINE_MS, rainOut, sourceDateClosed = false, reasonCode,
}) {
  const parts = etParts(now);
  const nowMin = parts.hour * 60 + parts.minute;
  const isTomorrow = date > todayStr;
  const prefetched = await prefetchForecastsWithDeadline(reminderOn, { readForecast, readAlerts, deadlineMs: forecastDeadlineMs });
  const taken = [];
  const vacatedIds = new Set();
  const movable = [];
  const placed = new Map();
  for (const stop of reminderOn) {
    const key = pointCacheKey(stop.point);
    const cached = key ? prefetched.get(key) : null;
    const hourly = cached ? cached.hourly : null;
    const alerts = cached ? cached.alerts : (readAlerts ? null : []);
    const search = findTogether(stop, placed, (one) => findDryTargetForStop(one, hourly, alerts, {
      date, block: resolvedBlock, todayStr, nowMin, lookaheadDates, occupancy, occupancyCoords,
      taken, vacatedIds, rainOut, sourceDateClosed, assignableTechs, techShifts, absentTechDays: absentDays, techHomes, allowCrossTech,
    }));
    const pick = await resolvePickEligibility(stop, { isFutureDate: isTomorrow, now, rainOut, reasonCode });
    if (!search.target) {
      callList.push({
        ...stopSummaryBase(stop),
        ...pick,
        reason: search.unknownForecast ? 'forecast_unknown' : 'no_dry_slot',
      });
      continue;
    }
    const { target } = search;
    for (const mid of stop.memberIds) vacatedIds.add(String(mid));
    taken.push({
      id: String(stop.anchor.id), visitId: stop.anchor.visit_id ? String(stop.anchor.visit_id) : null,
      tech: target.technicianId, date: target.date, start: target.startMin, end: target.endMin, point: stop.point,
    });
    const anchorSeries = seriesMap?.get(String(stop.anchor.id)) || stop.anchor;
    const planMoves = target.isCrossTech
      ? 'one_visit'
      : (willMoveWholePlan(stop.anchor, target.date, anchorSeries) ? 'whole_plan' : 'one_visit');
    movable.push({
      ...stopSummaryBase(stop),
      ...pick,
      planMoves,
      target: {
        date: target.date, window: { start: minToHHMM(target.startMin), end: minToHHMM(target.endMin) },
        rainChance: target.rainChance, isSameDay: target.isSameDay, technicianId: target.technicianId,
        technicianName: target.technicianName, isCrossTech: target.isCrossTech,
        sourceTechnicianId: stop.anchor.technician_id ? String(stop.anchor.technician_id) : null,
        approvedScope: planMoves,
        addedDriveMinutes: target.addedDriveMinutes, highDetour: target.highDetour, dryAfterHours: target.dryAfterHours,
      },
    });
  }
  return movable;
}

async function loadAddonsMapForStops(conn, stops, loadStopAddonsFn) {
  const addonsByServiceId = new Map();
  const allMemberIds = stops.flatMap((s) => s.memberIds);
  if (!allMemberIds.length) return { addonsByServiceId, addonsUnreadable: false };
  try {
    const addonRows = await loadStopAddonsFn(conn, allMemberIds);
    for (const a of addonRows || []) {
      const sid = String(a.scheduled_service_id);
      if (!addonsByServiceId.has(sid)) addonsByServiceId.set(sid, []);
      addonsByServiceId.get(sid).push(a);
    }
    return { addonsByServiceId, addonsUnreadable: false };
  } catch (err) {
    logger.warn(`[rain-out-batch] stop add-on lookup failed (treating stops as outdoor): ${err.message}`);
    return { addonsByServiceId, addonsUnreadable: true };
  }
}

async function loadTechPackingContext(conn, d, { date, scanEnd, now }) {
  const assignableTechs = await d.loadAssignableTechsFn(conn);
  const techIds = (assignableTechs || []).map((t) => String(t.id)).filter(Boolean);
  const [techShifts, absentDays, blockedByTech, occupancyCoords, techHomes] = await Promise.all([
    techIds.length ? d.loadTechShiftsFn(conn, { technicianIds: techIds, now }) : Promise.resolve(() => null),
    techIds.length ? d.loadAbsentTechDaysFn(conn, { dateFrom: date, dateTo: scanEnd, technicianIds: techIds, includeOffDays: false }) : Promise.resolve(new Set()),
    techIds.length ? d.loadTechBlockedCategoriesFn(conn, techIds) : Promise.resolve(new Map()),
    d.loadOccupancyCoordsFn(conn, { dateFrom: date, dateTo: scanEnd }),
    techIds.length ? d.loadTechStartPointsFn(conn, techIds) : Promise.resolve(new Map()),
  ]);
  return { assignableTechs, techShifts, absentDays, blockedByTech, occupancyCoords, techHomes };
}

/**
 * Preview a 1-tap Post-Rain Route Mover batch (ZERO Google Maps spend).
 */
async function previewBatchRainOut({
  date, technicianId = null, block = 'morning', reasonCode = 'weather_rain',
  allowCrossTech = true, now = new Date(), conn = db, deps = {},
} = {}) {
  const todayStr = etDateString(now);
  const dateErr = validatePreviewDate(date, todayStr);
  if (dateErr) return { ok: false, reason: dateErr };
  if (!WEATHER_REASONS.has(reasonCode)) return { ok: false, reason: 'bad_reason' };
  const resolvedBlock = resolveBlock(block);
  if (!resolvedBlock) return { ok: false, reason: 'bad_block' };

  const d = resolvePreviewDeps(conn, deps);
  // Held visits are off the route. Only the list skips them: the commit still loads one put on hold after the
  // preview, so it is refused as on hold, not reported as already moved.
  const { rowIsHeld } = require('./visit-hold');
  const loadedRows = (await d.loadStopsFn(conn, date, technicianId)).filter((row) => !rowIsHeld(row));
  const expanded = await expandPreviewGroupMembers(loadedRows, { conn, loadGroupMembersFn: d.loadGroupMembersFn });
  const stops = groupPhysicalStops(expanded.rows);
  const { addonsByServiceId, addonsUnreadable } = await loadAddonsMapForStops(conn, stops, d.loadStopAddonsFn);
  const { keptIndoor, keptOutsideBlock, outdoorInBlock } = await classifyStops({
    stops, block: resolvedBlock, conn, withCatalogKeysFn: d.withCatalogKeysFn,
    loadStopAddonsFn: async () => [...addonsByServiceId.values()].flat(),
    groupMembersFailed: expanded.failed,
    addonsUnreadable,
  });

  // Guard #2: pre-split reminders-off customers into the Office Call List BEFORE packing/writes.
  const { reminderOn, callList } = await splitReminderOffStops(outdoorInBlock, {
    conn, loadReminderOffIdsFn: d.loadReminderOffIdsFn, groupMembersFailed: expanded.failed,
  });
  const packable = [];
  if (addonsUnreadable) {
    for (const s of reminderOn) callList.push({ ...stopSummaryBase(s), reason: 'addons_unreadable' });
  } else {
    packable.push(...reminderOn);
  }

  const scanEnd = addDateOnlyDays(date, MAX_LOOKAHEAD_DAYS);
  const closed = await d.blackoutsFn(date, scanEnd);
  const sourceDateClosed = closed.has(date);
  const lookaheadDates = Array.from({ length: MAX_LOOKAHEAD_DAYS }, (_, i) => addDateOnlyDays(date, i + 1))
    .filter((day) => !closed.has(day));
  const occupancy = await d.rainOut.loadOccupancy({ dateFrom: date, dateTo: scanEnd, nameScope: { mode: 'all' } });
  const { assignableTechs, techShifts, absentDays, blockedByTech, occupancyCoords, techHomes } = await loadTechPackingContext(conn, d, { date, scanEnd, now });
  await enrichStopsForPacking(packable, { conn, d, addonsByServiceId, blockedByTech });

  const seriesMap = process.env.GATE_COLLECTIVE_SERIES_ANCHOR === 'true' && packable.length
    ? await d.loadSeriesFn(conn, packable.map((s) => s.anchor.id))
    : new Map();

  const movable = await packMovableStops({
    reminderOn: await linkStops(packable, date, conn, d.linkedIdsFn), date, resolvedBlock, todayStr, now, lookaheadDates, occupancy, occupancyCoords,
    assignableTechs, techShifts, absentTechDays: absentDays, techHomes, allowCrossTech,
    seriesMap, callList, readForecast: d.readForecast, readAlerts: d.readAlerts, forecastDeadlineMs: deps.forecastDeadlineMs,
    rainOut: d.rainOut, sourceDateClosed, reasonCode,
  });
  const immediateText = isInsideBatchTextWindow(now);
  const activeOutdoorHolds = (await d.loadHoldsFn({ conn, todayEt: todayStr })).filter((h) => h.date === date);
  const forecastUnknownCount = callList.filter((c) => c.reason === 'forecast_unknown').length;
  const crossTechCount = movable.filter((m) => m.target?.isCrossTech).length;

  return {
    ok: true,
    date,
    today: todayStr,
    isTomorrow: date > todayStr,
    reasonCode,
    block: resolvedBlock,
    textWindow: {
      immediate: immediateText,
      releaseAt: immediateText ? null : nextBatchTextReleaseET(now).toISOString(),
    },
    activeOutdoorHolds,
    movable,
    keptIndoor,
    keptOutsideBlock,
    callList,
    summary: {
      movableCount: movable.length,
      keptIndoorCount: keptIndoor.length,
      keptOutsideBlockCount: keptOutsideBlock.length,
      callListCount: callList.length,
      forecastUnknownCount,
      crossTechCount,
      pickLinkEligibleCount: movable.filter((m) => m.pickLinkEligible).length,
    },
  };
}

// ── Fenced-lease per-stop idempotency store (`system_settings`) ────────────

// system_settings.key is VARCHAR(100); hash (batchKey, serviceId) so the key is
// always 89 chars (25-char prefix + 64-char SHA-256 hex), while buildClaimJson
// retains the raw batchKey and serviceId in the value.
function stopClaimKey(batchKey, serviceId) {
  const digest = crypto.createHash('sha256').update(`${batchKey}\0${serviceId}`).digest('hex');
  return `${BATCH_STOP_KEY_PREFIX}${digest}`;
}

function parseStopClaim(raw) {
  if (!raw) return null;
  try {
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
}

function isClaimLeaseActive(record, now, claimLeaseMs) {
  const expMs = record?.leaseExpiresAt ? Date.parse(record.leaseExpiresAt) : NaN;
  if (Number.isFinite(expMs)) return expMs > now.getTime();
  const atMs = record?.at ? Date.parse(record.at) : NaN;
  return Number.isFinite(atMs) && (atMs + claimLeaseMs) > now.getTime();
}

function buildClaimJson(fields, { batchKey, serviceId, leaseToken, now, claimLeaseMs }) {
  return JSON.stringify({
    ...fields,
    batchKey,
    serviceId: String(serviceId),
    leaseToken,
    leaseExpiresAt: new Date(now.getTime() + claimLeaseMs).toISOString(),
    at: now.toISOString(),
  });
}

async function tryTakeoverClaim(conn, key, existingRaw, nextValue, now) {
  const updated = await conn('system_settings')
    .where({ key, value: existingRaw })
    .update({ value: nextValue, updated_at: now })
    .returning('key');
  return Array.isArray(updated) && updated.length > 0;
}

async function loadExistingClaimIds(conn, cleanBatchKey, requestedIds) {
  if (!requestedIds.length) return new Set();
  const keyToId = new Map(requestedIds.map((id) => [stopClaimKey(cleanBatchKey, id), id]));
  const keys = [...keyToId.keys()];
  const table = conn('system_settings');
  const rows = typeof table.whereIn === 'function'
    ? await table.whereIn('key', keys).select('key')
    : (await Promise.all(keys.map((key) => conn('system_settings').where({ key }).first('key')))).filter(Boolean);
  const found = new Set();
  for (const row of rows || []) {
    const id = keyToId.get(row.key);
    if (id) found.add(id);
  }
  return found;
}

async function takeoverExistingStopClaim(conn, key, existingRaw, existing, { batchKey, serviceId, leaseToken, now, claimLeaseMs, hasLiveOnSource, allowInsert, initialValue }) {
  if (!existing) {
    if (!allowInsert) return { status: 'missing', existing: null };
    const won = existingRaw != null && await tryTakeoverClaim(conn, key, existingRaw, initialValue, now);
    return won ? { status: 'claimed', leaseToken, raw: initialValue, priorState: null, existing: null } : { status: 'in_progress', existing: null };
  }
  if (existing.state === 'done') return { status: 'done', existing };
  if (existing.state === 'incomplete') {
    if (!hasLiveOnSource) return { status: 'incomplete', existing };
    const won = await tryTakeoverClaim(conn, key, existingRaw, initialValue, now);
    return won ? { status: 'claimed', leaseToken, raw: initialValue, priorState: 'incomplete', existing } : { status: 'in_progress', existing };
  }
  if (isClaimLeaseActive(existing, now, claimLeaseMs)) return { status: 'in_progress', existing };
  const takeoverValue = buildClaimJson({ ...existing, state: existing.state }, { batchKey, serviceId, leaseToken, now, claimLeaseMs });
  const won = await tryTakeoverClaim(conn, key, existingRaw, takeoverValue, now);
  return won ? { status: 'recovered', leaseToken, raw: takeoverValue, priorState: existing.state, existing } : { status: 'in_progress', existing };
}

async function claimBatchStop(conn, batchKey, serviceId, now, { claimLeaseMs = DEFAULT_CLAIM_LEASE_MS, hasLiveOnSource = false, allowInsert = true, plannedMembers = null } = {}) {
  const key = stopClaimKey(batchKey, serviceId);
  const leaseToken = crypto.randomUUID();
  const baseFields = { state: 'in_progress' };
  if (Array.isArray(plannedMembers) && plannedMembers.length) baseFields.plannedMembers = plannedMembers;
  const initialValue = buildClaimJson(baseFields, { batchKey, serviceId, leaseToken, now, claimLeaseMs });
  if (allowInsert) {
    const inserted = await conn('system_settings').insert({ key, value: initialValue, updated_at: now }).onConflict('key').ignore().returning('key');
    if (Array.isArray(inserted) && inserted.length > 0) {
      return { status: 'claimed', leaseToken, raw: initialValue, priorState: null, existing: null };
    }
  }
  const row = await conn('system_settings').where({ key }).first('value');
  const existingRaw = row?.value;
  return takeoverExistingStopClaim(conn, key, existingRaw, parseStopClaim(existingRaw), {
    batchKey, serviceId, leaseToken, now, claimLeaseMs, hasLiveOnSource, allowInsert, initialValue,
  });
}

async function updateBatchStopRecord(conn, batchKey, serviceId, record, { expectedRaw = null, leaseToken = null, now = new Date(), claimLeaseMs = DEFAULT_CLAIM_LEASE_MS } = {}) {
  const key = stopClaimKey(batchKey, serviceId);
  const value = record.state === 'done' || record.state === 'incomplete'
    ? JSON.stringify({ ...record, batchKey, serviceId: String(serviceId), at: now.toISOString() })
    : buildClaimJson(record, { batchKey, serviceId, leaseToken, now, claimLeaseMs });
  if (expectedRaw != null) {
    const updated = await conn('system_settings')
      .where({ key, value: expectedRaw })
      .update({ value, updated_at: now })
      .returning('key');
    return { updated: Array.isArray(updated) && updated.length > 0, raw: value };
  }
  await conn('system_settings')
    .insert({ key, value, updated_at: now })
    .onConflict('key')
    .merge({ value, updated_at: now });
  return { updated: true, raw: value };
}

async function releaseBatchStopClaim(conn, batchKey, serviceId, expectedRaw = null) {
  const key = stopClaimKey(batchKey, serviceId);
  try {
    const filter = expectedRaw != null ? { key, value: expectedRaw } : { key };
    await conn('system_settings').where(filter).delete();
  } catch (err) {
    logger.warn(`[rain-out-batch] claim release failed for ${key}: ${err.message}`);
  }
}

function jobNotifySnapshot(job) {
  return {
    id: String(job.id),
    customer_id: String(job.customer_id),
    phone: job.phone || null,
    first_name: job.first_name || '',
    last_name: job.last_name || '',
    zip: job.zip || job.customer_zip || null,
    customer_latitude: job.customer_latitude ?? null,
    customer_longitude: job.customer_longitude ?? null,
    service_type: job.service_type || null,
    scheduled_date: dateOnlyString(job.scheduled_date) || null,
    window_start: job.window_start || null,
    window_end: job.window_end || null,
  };
}

// ── Batch SMS identity, reconciliation & deferred queue (held until 07:30 ET) ─

const PRIOR_NOTICE_STATUSES = ['queued', 'accepted', 'sent', 'delivered', 'scheduled', 'sending'];

function batchNotificationEventKey(batchKey, serviceId, isPickLink = false) {
  const hash = stopClaimKey(batchKey, serviceId).slice(BATCH_STOP_KEY_PREFIX.length);
  return `rain_out_batch:${hash}:${isPickLink ? 'pick' : 'move'}`;
}

function advisoryLockPairForKey(key) {
  const buf = crypto.createHash('sha256').update(String(key)).digest();
  return [buf.readInt32BE(0), buf.readInt32BE(4)];
}

async function findExistingBatchNotice(conn, eventKey) {
  const table = conn('sms_log');
  if (!table || typeof table.whereRaw !== 'function') return null;
  const base = table
    .whereRaw("metadata->>'notificationEventKey' = ?", [eventKey])
    .whereIn('status', PRIOR_NOTICE_STATUSES);
  const query = typeof base.where === 'function' ? excludeUnresolvedSendReservations(base) : base;
  return query.first('id', 'status', 'scheduled_for');
}

async function reconcilePriorBatchNotice(conn, eventKey, noticeKey = null) {
  try {
    const existing = await findExistingBatchNotice(conn, eventKey) || (noticeKey && await findExistingBatchNotice(conn, noticeKey));
    if (!existing) return { outcome: 'none' };
    if (existing.status === 'scheduled') {
      return {
        outcome: 'already_deferred',
        sms: {
          smsSent: false,
          smsDeferred: true,
          smsQueuedFor: existing.scheduled_for ? new Date(existing.scheduled_for).toISOString() : null,
          smsReason: 'held_until_0730_et',
          deduplicatedNotice: true,
        },
      };
    }
    return {
      outcome: 'already_sent',
      sms: { smsSent: true, smsDeferred: false, smsReason: null, deduplicatedNotice: true },
    };
  } catch (err) {
    logger.warn(`[rain-out-batch] prior notice reconciliation failed for ${eventKey} (fail closed): ${err.message}`);
    return {
      outcome: 'reconcile_failed',
      sms: { smsSent: false, smsDeferred: false, smsReason: 'notice_reconcile_failed' },
    };
  }
}

function buildDeferredBatchSmsRow({
  customer, serviceId, body, scheduledFor, messageType, templateKey, reasonCode,
  chosenDate, chosenWindow, actorUserId, batchKey, approvedAt, isPickLink,
  dayPromise, dayMeta, promisedWindowUnknown, eventKey, sharedMeta,
}) {
  const TWILIO_NUMBERS = require('../config/twilio-numbers');
  return {
    customer_id: customer.id,
    direction: 'outbound',
    from_phone: TWILIO_NUMBERS.getOutboundNumber(),
    to_phone: customer.phone,
    message_body: body,
    status: 'scheduled',
    scheduled_for: scheduledFor,
    message_type: messageType,
    metadata: JSON.stringify({
      entry_point: DEFERRED_ENTRY_POINT,
      notificationEventKey: eventKey,
      scheduled_service_id: String(serviceId),
      customer_id: String(customer.id),
      to_phone: customer.phone,
      refresh_customer_phone: true,
      message_body: body,
      replay_purpose: 'appointment',
      original_message_type: messageType,
      template_key: templateKey,
      reason_code: reasonCode,
      batch_key: batchKey,
      is_pick_link: isPickLink,
      operator_approved_at: approvedAt.toISOString(),
      ...(actorUserId ? { admin_user_id: String(actorUserId) } : {}),
      slot_scheduled_date: String(chosenDate),
      ...(chosenWindow?.start ? { slot_window_start: String(chosenWindow.start).slice(0, 5) } : {}),
      ...dayPromise,
      ...(Number.isFinite(dayMeta?.move_notice_slot_ms) ? { move_notice_slot_ms: dayMeta.move_notice_slot_ms } : {}),
      ...(promisedWindowUnknown ? { promised_window_unknown: true } : {}),
      requires_registered_dispatch: true,
      ...sharedMeta,
    }),
  };
}

async function queueDeferredBatchSms({
  conn, customer, serviceId, body, scheduledFor, messageType, templateKey, reasonCode,
  chosenDate, chosenWindow, actorUserId, batchKey, approvedAt, isPickLink = false,
  dayRungSendArgs = null, dayMeta = null, claimCommit = null, sharedMeta = {},
}) {
  const dayPromise = promiseMetaOf(dayMeta);
  const promisedWindowUnknown = dayRungSendArgs?.promisedWindowUnknown === true || dayPromise.promise_level === 'day';
  const eventKey = batchNotificationEventKey(batchKey, serviceId, isPickLink);
  const row = buildDeferredBatchSmsRow({
    customer, serviceId, body, scheduledFor, messageType, templateKey, reasonCode,
    chosenDate, chosenWindow, actorUserId, batchKey, approvedAt, isPickLink,
    dayPromise, dayMeta, promisedWindowUnknown, eventKey, sharedMeta,
  });
  const runInTx = (fn) => (typeof conn.transaction === 'function' ? conn.transaction(fn) : fn(conn));
  return runInTx(async (trx) => {
    if (typeof trx.raw === 'function') {
      const [lockHi, lockLo] = advisoryLockPairForKey(eventKey);
      await trx.raw('SELECT pg_advisory_xact_lock(?, ?)', [lockHi, lockLo]);
    }
    if (claimCommit) {
      const saved = await updateBatchStopRecord(
        trx,
        claimCommit.batchKey,
        claimCommit.serviceId,
        claimCommit.doneFields,
        claimCommit.casOpts,
      );
      if (!saved.updated) {
        return { sent: false, deferred: false, leaseLost: true, reason: 'lease_lost' };
      }
    }
    const existing = await findExistingBatchNotice(trx, eventKey);
    if (existing) {
      return {
        sent: false,
        deferred: existing.status === 'scheduled',
        alreadyQueued: true,
        scheduledFor: existing.scheduled_for ? new Date(existing.scheduled_for).toISOString() : scheduledFor.toISOString(),
        claimDoneCommitted: Boolean(claimCommit),
      };
    }
    await trx('sms_log').insert(row);
    return {
      sent: false,
      deferred: true,
      scheduledFor: scheduledFor.toISOString(),
      claimDoneCommitted: Boolean(claimCommit),
    };
  });
}

function deferredRenderedSlotArg(meta) {
  if (meta.is_pick_link || !meta.slot_scheduled_date) return {};
  const hhmm = meta.slot_window_start ? String(meta.slot_window_start).slice(0, 5) : '08:00';
  const at = parseETDateTime(`${String(meta.slot_scheduled_date)}T${hhmm}`);
  return at && !Number.isNaN(at.getTime()) ? { renderedSlotMs: at.getTime() } : {};
}

async function defaultLookupLiveServiceSlot(conn, serviceId) {
  const row = await conn('scheduled_services')
    .where({ id: serviceId })
    .first('id', 'scheduled_date', 'window_start', 'status', 'reservation_service_mix', 'visit_id');
  if (!row) return null;
  let effectiveStart = row.window_start;
  if (row.reservation_service_mix) {
    try {
      const { arrivalStartForService } = require('./reservation-arrival');
      effectiveStart = (await arrivalStartForService(conn, row)) || row.window_start;
    } catch {
      effectiveStart = row.window_start;
    }
  }
  return { ...row, effective_window_start: effectiveStart };
}

async function resolveDeferredRenderedSlotArg(meta, { promisedWindowUnknown, conn, lookupServiceSlotFn = null }) {
  if (meta.is_pick_link || !meta.slot_scheduled_date) return { ok: true, arg: {} };
  if (!promisedWindowUnknown) return { ok: true, arg: deferredRenderedSlotArg(meta) };
  // Day-only notices quote only the date (never the hour). If the office
  // silently moved the visit to another hour on the SAME date overnight, pin
  // appointmentSendHeld to the live same-day hour rather than the stale queued
  // hour so MOVE_HOLD does not permanently block a still-valid date notice.
  const lookup = typeof lookupServiceSlotFn === 'function'
    ? (id) => lookupServiceSlotFn(id, conn)
    : (id) => defaultLookupLiveServiceSlot(conn, id);
  let live;
  try {
    live = await lookup(meta.scheduled_service_id);
  } catch (err) {
    logger.warn(`[rain-out-batch] deferred day-only slot lookup failed for ${meta.scheduled_service_id}: ${err.message}`);
    return { ok: false, result: { sent: false, blocked: true, code: 'SLOT_GUARD_LOOKUP_FAILED', retryable: true } };
  }
  const liveDate = dateOnlyString(live?.scheduled_date);
  const expectedDate = dateOnlyString(meta.slot_scheduled_date);
  if (!live || !RainOut.MOVABLE_STATUSES.includes(String(live.status || '')) || !liveDate || liveDate !== expectedDate) {
    return { ok: false, result: { sent: false, blocked: true, code: 'SLOT_CHANGED' } };
  }
  const liveStart = live.effective_window_start || live.window_start;
  const hhmm = liveStart ? String(liveStart).slice(0, 5) : '08:00';
  const at = parseETDateTime(`${liveDate}T${hhmm}`);
  return { ok: true, arg: at && !Number.isNaN(at.getTime()) ? { renderedSlotMs: at.getTime() } : {} };
}

function buildReplaySmsMetadata(meta, dayPromise) {
  const out = {
    original_message_type: meta.original_message_type || 'rain_out_moved_v2',
    templateKey: meta.template_key || meta.original_message_type || 'rain_out_moved_v2',
    reason_code: meta.reason_code || 'weather_rain',
    batch_key: meta.batch_key || null,
    ...dayPromise,
  };
  if (meta.scheduled_sms_log_id != null) out.scheduled_sms_log_id = String(meta.scheduled_sms_log_id);
  if (meta.notificationEventKey) out.notificationEventKey = meta.notificationEventKey;
  if (meta.admin_user_id) out.adminUserId = meta.admin_user_id;
  if (Number.isFinite(meta.move_notice_slot_ms)) out.move_notice_slot_ms = meta.move_notice_slot_ms;
  return out;
}

async function defaultLookupLiveCustomerPhone(conn, customerId) {
  const row = await conn('customers')
    .where({ id: customerId })
    .whereNull('deleted_at')
    .first('phone');
  return row ? String(row.phone || '').trim() : null;
}

async function verifyDeferredRecipientPhone({ conn, customerId, candidatePhone, refreshCustomerPhone = false, lookupCustomerPhoneFn = null }) {
  const lookup = typeof lookupCustomerPhoneFn === 'function'
    ? (id) => lookupCustomerPhoneFn(id, conn)
    : (id) => defaultLookupLiveCustomerPhone(conn, id);
  let livePhone;
  try {
    livePhone = String(await lookup(customerId) || '').trim();
  } catch (err) {
    logger.warn(`[rain-out-batch] deferred recipient lookup failed for customer ${customerId}: ${err.message}`);
    return { ok: false, result: { sent: false, blocked: true, code: 'RECIPIENT_LOOKUP_FAILED', retryable: true } };
  }
  const liveDigits = last10(livePhone);
  const candDigits = last10(candidatePhone);
  if (!livePhone || liveDigits.length < 10) {
    return { ok: false, result: { sent: false, blocked: true, code: 'RECIPIENT_NOT_AUTHORIZED' } };
  }
  if (candDigits !== liveDigits) {
    const retryable = refreshCustomerPhone === true;
    return {
      ok: false,
      result: {
        sent: false,
        blocked: true,
        code: retryable ? 'RECIPIENT_PHONE_CHANGED' : 'RECIPIENT_NOT_AUTHORIZED',
        ...(retryable ? { retryable: true } : {}),
      },
    };
  }
  return { ok: true, toPhone: livePhone };
}

function deferredCandidatePhone(meta) {
  return String(meta?.resolved_to_phone || meta?.to_phone || '').trim();
}

function hasRequiredDeferredMeta(meta, candidatePhone) {
  return Boolean(meta?.operator_approved_at && candidatePhone && meta?.message_body && meta?.customer_id);
}

/**
 * Deferred-replay executor hook (`deferred-replay-registry.js` -> `rain_out_batch_deferred`).
 * Delivers a held early-morning batch rain-out text once inside 07:30-20:00 ET,
 * honoring scheduler-resolved phone updates, revalidating customer phone authorization,
 * and preserving day-only promise markers and scheduled_sms_log_id lineage.
 */
async function replayDeferredBatchSms(meta, {
  now = new Date(),
  sendFn = sendCustomerMessage,
  conn = db,
  lookupCustomerPhoneFn = null,
  lookupServiceSlotFn = null,
} = {}) {
  if (!isInsideBatchTextWindow(now)) {
    return {
      sent: false,
      blocked: true,
      code: 'QUIET_HOURS_HOLD',
      deferred: true,
      retryable: true,
      nextAllowedAt: nextBatchTextReleaseET(now).toISOString(),
    };
  }
  const candidatePhone = deferredCandidatePhone(meta);
  if (!hasRequiredDeferredMeta(meta, candidatePhone)) {
    return { sent: false, blocked: true, code: 'INVALID_BATCH_DEFERRED_META' };
  }
  const verified = await verifyDeferredRecipientPhone({
    conn,
    customerId: meta.customer_id,
    candidatePhone,
    refreshCustomerPhone: meta.refresh_customer_phone === true,
    lookupCustomerPhoneFn,
  });
  if (!verified.ok) return verified.result;
  const dayPromise = promiseMetaOf(meta);
  const promisedWindowUnknown = meta.promised_window_unknown === true || dayPromise.promise_level === 'day';
  const slotGuard = await resolveDeferredRenderedSlotArg(meta, {
    promisedWindowUnknown, conn, lookupServiceSlotFn,
  });
  if (!slotGuard.ok) return slotGuard.result;
  const text = await heldBodyNow(meta, conn).catch(() => null);
  if (!text) return { sent: false, blocked: true, code: 'SLOT_GUARD_LOOKUP_FAILED', retryable: true };
  const sent = await sendFn({
    to: verified.toPhone,
    body: text.body,
    channel: 'sms',
    audience: 'customer',
    purpose: 'appointment',
    customerId: meta.customer_id,
    appointmentId: String(meta.scheduled_service_id),
    enforceMoveHold: true,
    ...slotGuard.arg,
    ...(promisedWindowUnknown ? { promisedWindowUnknown: true } : {}),
    identityTrustLevel: 'phone_matches_customer',
    operatorInitiated: true,
    metadata: { ...buildReplaySmsMetadata(meta, dayPromise), ...text.metadata },
  });
  await closeOthers(sent, text.others);
  return sent;
}

// ── Per-stop commit executors ──────────────────────────────────────────────

async function buildPickLinkBody({
  job, reasonCode, templateBody, now, pickBy, rainOut, buildLinkFn = buildRescheduleLink,
}) {
  if (!templateBody || !job?.phone) return null;
  const built = await buildLinkFn(job.id, { customerId: job.customer_id, reuseExisting: true });
  if (!built?.url) return null;
  return rainOut.fitPickBody(await rainOut.renderPickBody({
    service: job, reasonCode, url: built.url, templateBody, now, pickBy,
  }));
}

async function deliverDeferredOrImmediatePickText({
  job, reasonCode, templateBody, now, pickBy, dueDate, actorUserId, batchKey, conn, rainOut,
  sendFn = sendCustomerMessage, buildLinkFn = buildRescheduleLink, claimCommit = null,
}) {
  const insideWindow = isInsideBatchTextWindow(now);
  const releaseAt = insideWindow ? now : nextBatchTextReleaseET(now);
  const body = await buildPickLinkBody({ job, reasonCode, templateBody, now: releaseAt, pickBy, rainOut, buildLinkFn });
  if (!body) return { sent: false, deferred: false, reason: 'pick_text_unavailable' };
  if (insideWindow) {
    const res = await sendFn({
      to: job.phone,
      body,
      channel: 'sms',
      audience: 'customer',
      purpose: 'appointment',
      customerId: job.customer_id,
      appointmentId: String(job.id),
      enforceMoveHold: true,
      identityTrustLevel: 'phone_matches_customer',
      operatorInitiated: true,
      metadata: {
        original_message_type: rainOut.PICK_TEMPLATE_KEY,
        templateKey: rainOut.PICK_TEMPLATE_KEY,
        notificationEventKey: batchNotificationEventKey(batchKey, job.id, true),
        reason_code: reasonCode,
        batch_key: batchKey,
        ...(actorUserId ? { adminUserId: String(actorUserId) } : {}),
      },
    });
    if (res?.blocked || res?.sent === false) {
      return { sent: false, deferred: false, reason: res.code || res.reason || 'blocked' };
    }
    if (!isRealProviderSend(res)) {
      return { sent: false, deferred: false, reason: res?.providerMessageId || 'send_suppressed' };
    }
    return { sent: true, deferred: false, reason: null };
  }
  return queueDeferredBatchSms({
    conn,
    customer: { id: job.customer_id, phone: job.phone },
    serviceId: job.id,
    body,
    scheduledFor: releaseAt,
    messageType: rainOut.PICK_TEMPLATE_KEY,
    templateKey: rainOut.PICK_TEMPLATE_KEY,
    reasonCode,
    chosenDate: dueDate,
    chosenWindow: null,
    actorUserId,
    batchKey,
    approvedAt: now,
    isPickLink: true,
    claimCommit,
  });
}

function buildPickLinkNeedsAttention({ job, smsReason, rawAttention = null }) {
  const first = Array.isArray(rawAttention) && rawAttention.length ? rawAttention[0] : null;
  const who = job ? customerDisplayName(job) : null;
  const prefix = who && who !== 'Customer' ? `${who}: ` : '';
  const baseMsg = first?.message || 'Pick-Link hand-off committed, but customer was not texted — follow up manually.';
  const reason = first?.reason || smsReason || 'not_sent';
  return {
    code: first?.code || 'CUSTOMER_NOT_TEXTED',
    message: `${prefix}${baseMsg}${reason ? ` (${reason})` : ''}`,
    reason,
  };
}

function pickAttentionPatch({ job, smsSent, smsDeferred, leaseLost, keepRetryable, settled, smsReason, rawAttention = null }) {
  if (smsSent || smsDeferred || leaseLost || keepRetryable || settled) return {};
  return { needsAttention: buildPickLinkNeedsAttention({ job, smsReason, rawAttention }) };
}

function formatPickCommitOutcome(job, dueDate, sms, qualityDates) {
  const smsSent = sms.sent === true;
  const smsDeferred = sms.deferred === true;
  const smsReason = smsSent ? null : (smsDeferred ? 'held_until_0730_et' : sms.reason);
  return {
    ok: true,
    id: String(job.id),
    mode: 'pick_link',
    ...(sms.leaseLost ? { leaseLost: true } : {}),
    ...(sms.claimDoneCommitted ? { _claimDoneCommitted: true } : {}),
    newDate: dueDate,
    newWindow: null,
    smsSent,
    smsDeferred,
    smsQueuedFor: sms.scheduledFor || null,
    smsReason,
    ...pickAttentionPatch({ job, smsSent, smsDeferred, leaseLost: sms.leaseLost, smsReason }),
    qualityDates,
  };
}

function formatPickLeaseLost(jobId, dueDate, qualityDates) {
  return {
    ok: true, id: String(jobId), mode: 'pick_link', leaseLost: true, newDate: dueDate, newWindow: null,
    smsSent: false, smsDeferred: false, smsReason: 'lease_lost', qualityDates,
  };
}

async function safeDeliverPickText(args) {
  try {
    return await deliverDeferredOrImmediatePickText(args);
  } catch (err) {
    logger.warn(`[rain-out-batch] Pick-Link delivery failed after hand-off for ${args.job?.id}: ${err.message}`);
    return { sent: false, deferred: false, reason: 'pick_text_failed' };
  }
}

async function executeDurablePickLink({
  job, reasonCode, actorUserId, batchKey, deliveryNow, pickClock, readNow, conn, rainOut,
  onPickWritten, getClaimCommit, sendFn, buildLinkFn,
}) {
  // Start the 24-hour Pick-Link deadline from the planned text release time
  // (07:30 ET next morning for evening/early-morning commits) so the customer
  // always receives the full promised 24-hour window after their text arrives.
  const { dueDate, pickBy } = rainOut.pickDates(pickClock);
  const prepared = await rainOut.preparePickText({ service: job, reasonCode, now: pickClock, pickBy });
  if (!prepared?.ok) return { ok: false, id: String(job.id), reason: prepared?.reason || 'pick_prepare_failed' };
  const written = await rainOut.writeHandOff({
    service: job, dueDate, pickBy, initiatedBy: 'admin', reasonCode, requireAssignedTechnicianId: null, now: deliveryNow,
  });
  if (!written?.ok) return { ok: false, id: String(job.id), reason: written?.reason || 'state_changed' };
  await rainOut.afterHandOffCommit({ written, dueDate, actorUserId, initiatedBy: 'admin', reasonCode });
  const qualityDates = [dateOnlyString(job.scheduled_date), dueDate].filter(Boolean);
  // Always persist durable 'pick_moved' checkpoint BEFORE attempting delivery
  // (daytime or off-hours) so a crash before send recovers without losing the invite.
  if (onPickWritten && await onPickWritten({ dueDate, pickBy, templateBody: prepared.templateBody, qualityDates }) === false) {
    return formatPickLeaseLost(job.id, dueDate, qualityDates);
  }
  const sms = await safeDeliverPickText({
    job, reasonCode, templateBody: prepared.templateBody, now: readNow(), pickBy, dueDate, actorUserId, batchKey, conn, rainOut,
    sendFn, buildLinkFn,
    claimCommit: typeof getClaimCommit === 'function' ? getClaimCommit(dueDate) : null,
  });
  return formatPickCommitOutcome(job, dueDate, sms, qualityDates);
}

async function executePickLinkStop({
  job, reasonCode, actorUserId, batchKey, notifyCustomer = true, now, getNow = null, conn, rainOut,
  onPickWritten, getClaimCommit = null, sendFn = sendCustomerMessage, buildLinkFn = buildRescheduleLink,
}) {
  if (notifyCustomer === false) {
    return { ok: false, id: String(job.id), reason: 'pick_link_requires_notify' };
  }
  const readNow = typeof getNow === 'function' ? getNow : () => now;
  const deliveryNow = readNow();
  const pickClock = isInsideBatchTextWindow(deliveryNow) ? deliveryNow : nextBatchTextReleaseET(deliveryNow);
  const offer = await rainOut.customerPickOffer(job, pickClock);
  if (!offer?.available) {
    return { ok: false, id: String(job.id), reason: 'pick_link_ineligible', detail: offer?.unavailableReason || null };
  }
  return executeDurablePickLink({
    job, reasonCode, actorUserId, batchKey, deliveryNow, pickClock, readNow, conn, rainOut,
    onPickWritten, getClaimCommit, sendFn, buildLinkFn,
  });
}

async function runSeriesEffectsSafely({ seriesRes, jobId, targetDateStr, newWindow, actorUserId, qualityDates, applySeriesEffectsFn }) {
  try {
    const fn = applySeriesEffectsFn || require('../routes/admin-dispatch').applySeriesMoveEffects;
    await fn({
      result: { ...seriesRes, notifyRequested: false },
      serviceId: jobId,
      newDate: targetDateStr,
      newWindow,
      notify: false,
      actorId: actorUserId || null,
      reasonText: null,
      qualityDates,
    });
  } catch (err) {
    logger.error(`[rain-out-batch] series effects pass failed for ${jobId}: ${err.message} — reconciler finishes it`);
  }
}

function extractVisitMoveOutcome(moveRes, job) {
  const vm = moveRes?.visitMove;
  if (!vm) return { coveredIds: [], partial: null };
  const coveredIds = [...(vm.moved || []), ...(vm.unchanged || [])].map(String);
  const failedMembers = Array.isArray(vm.failed) ? vm.failed : [];
  const parentRetargetFailed = vm.parentRetargetFailed === true;
  if (!failedMembers.length && !parentRetargetFailed) return { coveredIds, partial: null };
  const memberIds = failedMembers.map((f) => String(f.id));
  return {
    coveredIds,
    partial: {
      code: 'VISIT_MOVE_INCOMPLETE',
      visitId: vm.visitId ? String(vm.visitId) : (job.visit_id ? String(job.visit_id) : null),
      memberIds,
      failedMembers,
      parentRetargetFailed,
      message: require('./visit-groups').incompleteMoveMessage(failedMembers, parentRetargetFailed),
    },
  };
}

function anchorTargetWindow(job, targetWindow) {
  const start = String(targetWindow.start).slice(0, 5);
  const fallbackEnd = String(targetWindow.end).slice(0, 5);
  if (!job?.visit_id) return { start, end: fallbackEnd };
  const targetStartMin = hhmmToMin(start);
  const anchorStartMin = hhmmToMin(job.window_start);
  if (targetStartMin == null || anchorStartMin == null) return { start, end: fallbackEnd };
  const anchorDur = Math.max(15, memberEndMin(job, anchorStartMin) - anchorStartMin);
  return { start, end: minToHHMM(targetStartMin + anchorDur) };
}

function normalizeMoveWarnings(res) {
  return Array.isArray(res?.warnings)
    ? res.warnings.map((w) => String(w || '').trim()).filter(Boolean)
    : [];
}

const STRICT_SERIES_STOP_CODES = new Set([
  'SLOT_TAKEN', 'SERIES_CHANGED', 'TECH_NOT_ASSIGNABLE',
  'RAIN_OUT_MOWING_DAY_BLOCKED', 'RAIN_OUT_CAPABILITY_BLOCKED',
]);

async function tryMoveSeriesStrict({ job, targetDateStr, newWindow, reasonCode, baseOpts, actorUserId, rebooker, conn, qualityDates, applySeriesEffectsFn }) {
  let preview = null;
  if (typeof rebooker?.previewSeriesMove === 'function') {
    try {
      preview = await rebooker.previewSeriesMove(job.id, targetDateStr, newWindow, { conn: conn || db });
    } catch (err) {
      return { ok: false, error: err.message || 'Series preview failed', code: err.code || 'SERIES_PREVIEW_FAILED' };
    }
  }
  try {
    const seriesRes = await rebooker.rescheduleSeries(job.id, targetDateStr, newWindow, reasonCode, 'admin', {
      ...baseOpts,
      sourceSurface: 'rain_out_batch',
      expectScope: 'series',
      notifyRequested: false,
      expectAnchor: { scheduled_date: job.scheduled_date, window_start: job.window_start },
      ...(Array.isArray(preview?.occurrences) ? { expectOccurrences: preview.occurrences } : {}),
    });
    if (!Array.isArray(seriesRes?.rescheduledOccurrences)) return null;
    await runSeriesEffectsSafely({ seriesRes, jobId: job.id, targetDateStr, newWindow, actorUserId, qualityDates, applySeriesEffectsFn });
    const warnings = normalizeMoveWarnings(seriesRes);
    return {
      ok: true, newDate: targetDateStr, newWindow, shiftedSeries: true, boardBroadcastBySeriesEffects: true,
      ...(warnings.length ? { warnings } : {}),
      ...extractVisitMoveOutcome(seriesRes, job),
    };
  } catch (err) {
    if (err.statusCode === 409 || err.statusCode === 422 || STRICT_SERIES_STOP_CODES.has(err.code)) {
      return { ok: false, error: err.message, code: err.code || (err.statusCode === 422 ? 'TECH_NOT_ASSIGNABLE' : 'SLOT_TAKEN') };
    }
    logger.warn(`[rain-out-batch] series shift failed for ${job.id} (${err.message}) — trying single strict move`);
    return null;
  }
}

function refuseBatchGuard(code, msg) {
  return Object.assign(new Error(msg), { statusCode: 409, status: 409, code, isOperational: true });
}

function guardBlockMinutes(newWindow, service) {
  const winStart = newWindow?.start ?? service?.window_start;
  if (!winStart) {
    const est = Number(service?.estimated_duration_minutes);
    return { startMin: DAY_OPEN, endMin: DAY_OPEN + (Number.isFinite(est) && est > 0 ? Math.round(est) : 60) };
  }
  const row = {
    window_start: winStart,
    window_end: newWindow?.end !== undefined ? newWindow.end : (newWindow?.start ? null : service?.window_end),
    estimated_duration_minutes: service?.estimated_duration_minutes,
  };
  const blk = shiftBlockMinutes(row);
  return blk.startMin != null && blk.endMin != null ? blk : { startMin: DAY_OPEN, endMin: DAY_OPEN + 60 };
}

async function assertMowingAllowedForRows(trx, rows, targetDateStr, preloadedAddons = null) {
  const rowIds = (rows || []).map((r) => r?.id).filter(Boolean);
  const addons = preloadedAddons || (rowIds.length ? await defaultLoadStopAddons(trx, rowIds) : []);
  const addonsBySvc = new Map();
  for (const a of addons || []) {
    const sid = String(a.scheduled_service_id);
    if (!addonsBySvc.has(sid)) addonsBySvc.set(sid, []);
    addonsBySvc.get(sid).push(a.service_name);
  }
  const byCustomer = new Map();
  for (const r of rows || []) {
    if (r?.customer_id && !byCustomer.has(String(r.customer_id))) byCustomer.set(String(r.customer_id), r);
  }
  const refuse = (rowId, why) => refuseBatchGuard('RAIN_OUT_MOWING_DAY_BLOCKED', `Cannot move stop ${rowId}: ${why}`);
  for (const row of byCustomer.values()) {
    const custRows = (rows || []).filter((x) => String(x?.customer_id || '') === String(row.customer_id));
    const custTypes = custRows.flatMap((x) => [x.service_type, ...(addonsBySvc.get(String(x.id)) || [])]);
    await mowingDays.assertDestinationClear(trx, row, targetDateStr, refuse, custTypes);
  }
}

async function assertCapabilitiesWithAddons(trx, techId, rows, addons) {
  if (!techId || !rows?.length) return [];
  const items = [
    ...rows,
    ...(addons || []).map((a) => ({ service_type: a.service_name, service_key_snapshot: a.service_key_snapshot || null })),
  ];
  await assertCapabilitiesActive(trx, techId, items, (rowId, why) => refuseBatchGuard('RAIN_OUT_CAPABILITY_BLOCKED', `Cannot move stop ${rowId}: ${why}`));
  return addons;
}

async function reloadServiceForGuard(trx, service) {
  if (!service?.id) return service;
  const live = await trx('scheduled_services').where({ id: service.id }).forShare().first(
    'id', 'visit_id', 'technician_id', 'is_recurring', 'recurring_parent_id', 'service_type', 'service_id', 'service_key_snapshot',
    'customer_id', 'window_start', 'window_end', 'estimated_duration_minutes',
  );
  return live || service;
}

async function assertExpectedSourceTechInTrx(trx, service, expectedSourceTechId, isAnchor) {
  const row = await reloadServiceForGuard(trx, service);
  if (expectedSourceTechId !== undefined && isAnchor && normId(row?.technician_id) !== expectedSourceTechId) {
    throw refuseBatchGuard('SLOT_TAKEN', 'Technician assignment changed since preview');
  }
  return row;
}

async function reloadFullMembersInTrx(trx, members) {
  const ids = (members || []).map((m) => m?.id).filter(Boolean);
  if (!ids.length) return [];
  const loaded = await trx('scheduled_services').whereIn('id', ids).forShare().select(
    'id', 'customer_id', 'service_type', 'service_id', 'service_key_snapshot', 'technician_id',
    'is_recurring', 'recurring_parent_id', 'window_start', 'window_end', 'estimated_duration_minutes',
  );
  return Array.isArray(loaded) && loaded.length ? loaded : members;
}

function memberTargetHours(m, targets) {
  const tg = (targets || []).find((t) => String(t.id) === String(m.id));
  if (!tg?.window && !m.window_start) return null;
  const win = typeof tg?.window === 'string' && tg.window.includes('-')
    ? { start: tg.window.split('-')[0], end: tg.window.split('-')[1] }
    : (tg?.window && typeof tg.window === 'object' ? tg.window : null);
  return guardBlockMinutes(win, m);
}

function guardMemberHours({ destination, service, anchorId, newWindow, nextVisit }) {
  const isAnchor = String(service?.id || '') === String(anchorId);
  if (nextVisit !== undefined && isAnchor) return guardBlockMinutes(newWindow, service);
  if (destination) {
    if (!destination.windowStart && !isAnchor && !service?.window_start) return null;
    const win = isAnchor
      ? newWindow
      : (destination.windowStart ? { start: destination.windowStart, end: null } : null);
    return guardBlockMinutes(win, service);
  }
  return service?.window_start ? guardBlockMinutes(null, service) : null;
}

async function resolveMoveGuardService({ trx, service, hasExpectedSourceTech, expectedSourceTechId, anchorId, isCrossTech, isAssignmentTx }) {
  const pinExpected = hasExpectedSourceTech && String(service?.id || '') === String(anchorId);
  if (!pinExpected && !(isCrossTech && isAssignmentTx) && !service?.window_start && service?.visit_id !== undefined) return service;
  return assertExpectedSourceTechInTrx(trx, service, pinExpected ? expectedSourceTechId : undefined, pinExpected);
}

function resolveGuardDestTech({ technicianId, fallbackTechId, isCrossTech, fallbackServiceTechId }) {
  if (isCrossTech && fallbackTechId) return fallbackTechId;
  return technicianId ?? fallbackTechId ?? fallbackServiceTechId ?? null;
}

function resolveSeriesOccDate(sib, nextVisit, deltaDays) {
  const nextId = nextVisit?.id ? String(nextVisit.id) : null;
  if (nextId && String(sib.id) === nextId) {
    return nextVisit.newDate === null ? null : dateOnlyString(nextVisit.newDate);
  }
  const rawDate = dateOnlyString(sib.scheduled_date);
  return rawDate && deltaDays ? addDateOnlyDays(rawDate, deltaDays) : rawDate;
}

async function assertOneSeriesOccurrenceInTrx({ trx, sib, occDate, occWindow = null }) {
  const addons = await defaultLoadStopAddons(trx, [sib.id]);
  const occTechId = sib.technician_id ?? null;
  if (occTechId) {
    const hours = occWindow !== null
      ? (occWindow.start ? guardBlockMinutes(occWindow, sib) : null)
      : (sib.window_start ? guardBlockMinutes(null, sib) : null);
    await assertAssignableTechnician(occTechId, {
      conn: trx,
      date: occDate,
      workDays: true,
      ...(hours ? { hours } : {}),
    });
    await assertCapabilitiesWithAddons(trx, occTechId, [sib], addons);
  }
  await assertMowingAllowedForRows(trx, [sib], occDate, addons);
}

const SERIES_OCCURRENCE_COLS = [
  'id', 'customer_id', 'visit_id', 'service_type', 'service_id', 'service_key_snapshot',
  'technician_id', 'scheduled_date', 'window_start', 'window_end', 'estimated_duration_minutes',
];

async function loadCarriedPartnersByVisit(trx, rows, seenIds) {
  const visitIds = [...new Set((rows || []).map((r) => r?.visit_id).filter(Boolean).map(String))];
  const byVisit = new Map();
  if (!visitIds.length) return byVisit;
  const partners = await trx('scheduled_services')
    .whereIn('visit_id', visitIds)
    .where((q) => q.whereNull('status').orWhereNotIn('status', ['completed', 'cancelled']))
    .forShare()
    .select(...SERIES_OCCURRENCE_COLS);
  for (const p of partners || []) {
    if (!p?.visit_id || seenIds.has(String(p.id))) continue;
    const vk = String(p.visit_id);
    if (!byVisit.has(vk)) byVisit.set(vk, []);
    byVisit.get(vk).push(p);
  }
  return byVisit;
}

function partnerShiftWindow(partner, anchor, newWindow) {
  if (!partner?.window_start) return { start: null, end: null };
  const origStart = hhmmToMin(anchor?.window_start);
  const newStart = hhmmToMin(newWindow?.start);
  const pStart = hhmmToMin(partner.window_start);
  if (origStart == null || newStart == null || pStart == null || origStart === newStart) return null;
  const delta = newStart - origStart;
  const shiftedStart = Math.max(0, Math.min(23 * 60 + 59, pStart + delta));
  const pEnd = hhmmToMin(partner.window_end);
  const shiftedEnd = pEnd != null && pEnd > pStart ? Math.min(24 * 60, shiftedStart + (pEnd - pStart)) : null;
  return { start: minToHHMM(shiftedStart), end: shiftedEnd != null ? minToHHMM(shiftedEnd) : null };
}

async function assertPreviewSeriesFollowersInTrx({ trx, service, targetDateStr, newWindow, rebooker }) {
  const preview = await rebooker.previewSeriesMove(service.id, targetDateStr, newWindow, { conn: trx });
  const occs = preview?.occurrences || [];
  const followerOccs = occs.filter((occ) => occ?.id && String(occ.id) !== String(service.id));
  const rows = followerOccs.length
    ? await trx('scheduled_services').whereIn('id', followerOccs.map((occ) => occ.id)).forShare().select(...SERIES_OCCURRENCE_COLS)
    : [];
  const byId = new Map((rows || []).map((r) => [String(r.id), r]));
  const seenIds = new Set([String(service.id), ...byId.keys()]);
  const partnersByVisit = await loadCarriedPartnersByVisit(trx, [service, ...(rows || [])], seenIds);
  for (const partner of (service.visit_id ? partnersByVisit.get(String(service.visit_id)) || [] : [])) {
    await assertOneSeriesOccurrenceInTrx({
      trx, sib: partner, occDate: targetDateStr, occWindow: partnerShiftWindow(partner, service, newWindow),
    });
  }
  for (const occ of followerOccs) {
    const sib = byId.get(String(occ.id));
    const occDate = dateOnlyString(occ.to_date);
    if (!sib || !occDate) continue;
    const occWindow = occ.to_start ? { start: occ.to_start, end: occ.to_end || null } : { start: null, end: null };
    await assertOneSeriesOccurrenceInTrx({ trx, sib, occDate, occWindow });
    for (const partner of (sib.visit_id ? partnersByVisit.get(String(sib.visit_id)) || [] : [])) {
      await assertOneSeriesOccurrenceInTrx({
        trx, sib: partner, occDate, occWindow: partnerShiftWindow(partner, sib, occWindow),
      });
    }
  }
}

async function assertLegacySeriesFollowersInTrx({ trx, service, origDateStr, targetDateStr, newWindow, nextVisit, fallbackTechId }) {
  const baseDate = dateOnlyString(origDateStr || service.scheduled_date);
  const fromMs = Date.parse(`${baseDate}T00:00:00Z`);
  const toMs = Date.parse(`${targetDateStr}T00:00:00Z`);
  const deltaDays = Number.isFinite(fromMs) && Number.isFinite(toMs) ? Math.round((toMs - fromMs) / 86400000) : 0;
  const parentId = service.recurring_parent_id || service.id;
  const siblings = await trx('scheduled_services')
    .whereRaw('(id = ? OR recurring_parent_id = ?)', [parentId, parentId])
    .whereNot({ id: service.id })
    .where('scheduled_date', '>=', baseDate || targetDateStr)
    .whereIn('status', RainOut.MOVABLE_STATUSES)
    .forShare()
    .select(...SERIES_OCCURRENCE_COLS);
  if (!siblings?.length && nextVisit?.newDate) {
    const addons = await defaultLoadStopAddons(trx, [service.id]);
    const ownTechId = service.technician_id ?? fallbackTechId ?? null;
    if (ownTechId) await assertAssignableTechnician(ownTechId, { conn: trx, date: nextVisit.newDate, workDays: true, hours: guardBlockMinutes(newWindow, service) });
    await assertMowingAllowedForRows(trx, [service], nextVisit.newDate, addons);
    return;
  }
  for (const sib of siblings || []) {
    const occDate = resolveSeriesOccDate(sib, nextVisit, deltaDays);
    if (occDate) await assertOneSeriesOccurrenceInTrx({ trx, sib, occDate });
  }
}

async function assertSeriesOccurrencesInTrx({ trx, service, origDateStr, targetDateStr, newWindow, nextVisit, fallbackTechId, rebooker }) {
  if (nextVisit === undefined || !service?.id) return;
  if (typeof rebooker?.previewSeriesMove === 'function') {
    await assertPreviewSeriesFollowersInTrx({ trx, service, targetDateStr, newWindow, rebooker });
    return;
  }
  await assertLegacySeriesFollowersInTrx({ trx, service, origDateStr, targetDateStr, newWindow, nextVisit, fallbackTechId });
}

function buildBatchMoveGuards({ anchorId, origDateStr, expectedSourceTechId, hasExpectedSourceTech, targetDateStr, newWindow, fallbackTechId, isCrossTech, isGrouped, rebooker }) {
  const { keepPlanTechnician } = require('./auto-dispatch/apply');
  return {
    moveGuard: async ({ trx, technicianId, service, destination, nextVisit }) => {
      const isAssignmentTx = !isGrouped || (fallbackTechId != null && normId(technicianId) === String(fallbackTechId));
      const srcCheck = await resolveMoveGuardService({
        trx, service, hasExpectedSourceTech, expectedSourceTechId, anchorId, isCrossTech, isAssignmentTx,
      });
      const destTechId = resolveGuardDestTech({
        technicianId, fallbackTechId, isCrossTech, fallbackServiceTechId: srcCheck?.technician_id,
      });
      const addons = srcCheck?.id ? await defaultLoadStopAddons(trx, [srcCheck.id]) : [];
      if (destTechId) {
        const hrs = guardMemberHours({ destination, service: srcCheck, anchorId, newWindow, nextVisit });
        await assertAssignableTechnician(destTechId, { conn: trx, date: targetDateStr, workDays: true, ...(hrs ? { hours: hrs } : {}) });
        await assertCapabilitiesWithAddons(trx, destTechId, [srcCheck], addons);
      }
      await assertMowingAllowedForRows(trx, [srcCheck], targetDateStr, addons);
      await assertSeriesOccurrencesInTrx({ trx, service: srcCheck, origDateStr, targetDateStr, newWindow, nextVisit, fallbackTechId: destTechId, rebooker });
      if (isCrossTech && isAssignmentTx) await keepPlanTechnician(trx, [srcCheck], destTechId);
    },
    memberGuard: async ({ trx, members, targets }) => {
      const fullMembers = await reloadFullMembersInTrx(trx, members);
      const ids = fullMembers.map((m) => m?.id).filter(Boolean);
      const addons = ids.length ? await defaultLoadStopAddons(trx, ids) : [];
      const destTechId = isCrossTech && fallbackTechId ? fallbackTechId : (fallbackTechId ?? fullMembers[0]?.technician_id ?? null);
      if (destTechId) {
        for (const m of fullMembers) {
          const hrs = memberTargetHours(m, targets);
          if (hrs) await assertAssignableTechnician(destTechId, { conn: trx, date: targetDateStr, workDays: true, hours: hrs });
        }
        await assertCapabilitiesWithAddons(trx, destTechId, fullMembers, addons);
      }
      await assertMowingAllowedForRows(trx, fullMembers, targetDateStr, addons);
    },
  };
}

const normId = (v) => (v != null && v !== '' ? String(v) : null);

function resolveStrictMovePlan(job, target, targetDateStr) {
  const targetTechId = normId(target?.technicianId);
  const origTechId = normId(job?.technician_id);
  const hasExpectedSourceTech = target?.sourceTechnicianId !== undefined;
  const expectedSourceTechId = hasExpectedSourceTech ? normId(target.sourceTechnicianId) : undefined;
  if (hasExpectedSourceTech && origTechId !== expectedSourceTechId) return { stale: true };
  const isCrossTech = Boolean(targetTechId && targetTechId !== origTechId);
  const forceSingle = target?.isCrossTech === true || target?.approvedScope === 'one_visit';
  return { stale: false, targetTechId, hasExpectedSourceTech, expectedSourceTechId, isCrossTech, wantsSeries: !isCrossTech && !forceSingle && willMoveWholePlan(job, targetDateStr) };
}

async function moveStopStrict({ job, target, reasonCode, actorUserId, rebooker, conn, qualityDates, applySeriesEffectsFn }) {
  const newWindow = anchorTargetWindow(job, target.window);
  const targetDateStr = dateOnlyString(target.date) || '';
  const plan = resolveStrictMovePlan(job, target, targetDateStr);
  if (plan.stale) {
    return { ok: false, error: 'Technician assignment changed since preview', code: 'SLOT_TAKEN' };
  }
  const { moveGuard, memberGuard } = buildBatchMoveGuards({
    anchorId: job.id, origDateStr: dateOnlyString(job.scheduled_date), expectedSourceTechId: plan.expectedSourceTechId,
    hasExpectedSourceTech: plan.hasExpectedSourceTech, targetDateStr, newWindow, fallbackTechId: plan.targetTechId,
    isCrossTech: plan.isCrossTech, isGrouped: Boolean(job?.visit_id), rebooker,
  });
  const baseOpts = {
    allowLive: true,
    overlapAdvisory: false, // Guard #3: strict non-overlap inside the save transaction!
    placeInRoute: true,
    qualityDates,
    moveGuard,
    memberGuard,
    ...(actorUserId ? { actorId: actorUserId } : {}),
  };
  if (plan.wantsSeries) {
    const seriesOutcome = await tryMoveSeriesStrict({
      job, targetDateStr, newWindow, reasonCode, baseOpts, actorUserId, rebooker, conn, qualityDates, applySeriesEffectsFn,
    });
    if (seriesOutcome) return seriesOutcome;
  }
  try {
    const moveRes = await rebooker.reschedule(job.id, targetDateStr, newWindow, reasonCode, 'admin', {
      ...baseOpts,
      excludeServiceIds: [job.id],
      seriesPolicy: 'single',
      ...(plan.isCrossTech ? { technicianId: plan.targetTechId } : {}),
      expect: { scheduled_date: job.scheduled_date, window_start: job.window_start },
    });
    const warnings = normalizeMoveWarnings(moveRes);
    return {
      ok: true, newDate: targetDateStr, newWindow, shiftedSeries: false,
      ...(plan.isCrossTech ? { technicianId: plan.targetTechId, isCrossTech: true } : {}),
      ...(warnings.length ? { warnings } : {}),
      ...extractVisitMoveOutcome(moveRes, job),
    };
  } catch (err) {
    return { ok: false, error: err.message, code: err.code || 'MOVE_FAILED' };
  }
}

function formatQueuedMovedSmsResult(queued) {
  if (queued.leaseLost) {
    return { smsSent: false, smsDeferred: false, leaseLost: true, smsReason: 'lease_lost' };
  }
  return {
    smsSent: false,
    smsDeferred: queued.deferred === true,
    smsQueuedFor: queued.scheduledFor,
    smsReason: 'held_until_0730_et',
    ...(queued.claimDoneCommitted ? { _claimDoneCommitted: true } : {}),
  };
}

async function queueDeferredMovedStopSms({
  conn, customer, job, chosen, sourceDate, reasonCode, actorUserId, batchKey, deliveryNow, rainOut, forecastHealth, claimCommit, together,
}) {
  const releaseAt = nextBatchTextReleaseET(deliveryNow);
  const render = (about = {}) => rainOut.sendMovedSms({
    job,
    customer,
    reasonCode,
    chosen,
    serviceId: job.id,
    actorUserId,
    forecastHealth,
    operatorInitiated: false,
    sourceDate,
    renderOnly: true,
    now: releaseAt,
    ...about,
  });
  const rendered = await render();
  if (!rendered?.rendered || !rendered.body) {
    return { smsSent: false, smsDeferred: false, smsReason: rendered?.reason || 'render_failed' };
  }
  const { body, meta, delayMs = 0 } = await (together ? together.heldText(render, rendered) : rendered);
  const queued = await queueDeferredBatchSms({
    conn,
    customer,
    serviceId: job.id,
    body,
    sharedMeta: meta,
    scheduledFor: new Date(releaseAt.getTime() + delayMs),
    messageType: rendered.renderedKey || 'rain_out_moved_v2',
    templateKey: rendered.templateKey || rendered.renderedKey || 'rain_out_moved_v2',
    reasonCode,
    chosenDate: chosen.date,
    chosenWindow: chosen.window,
    actorUserId,
    batchKey,
    approvedAt: deliveryNow,
    isPickLink: false,
    dayRungSendArgs: rendered.dayRungSendArgs || null,
    dayMeta: rendered.metadata || null,
    claimCommit,
  });
  return formatQueuedMovedSmsResult(queued);
}

async function notifyMovedBatchStop({
  job, target, sourceDate, reasonCode, actorUserId, batchKey, now, getNow = null, conn, rainOut, forecastHealth,
  claimCommit = null, together = null,
}) {
  const deliveryNow = typeof getNow === 'function' ? getNow() : now;
  const customer = {
    id: job.customer_id,
    phone: job.phone,
    first_name: job.first_name,
    zip: job.zip,
    latitude: job.customer_latitude,
    longitude: job.customer_longitude,
  };
  const chosen = {
    date: dateOnlyString(target.date) || '',
    window: { start: String(target.window.start).slice(0, 5), end: String(target.window.end).slice(0, 5) },
  };
  if (isInsideBatchTextWindow(deliveryNow)) {
    const sent = await rainOut.sendMovedSms({
      job,
      customer,
      reasonCode,
      chosen,
      serviceId: job.id,
      actorUserId,
      forecastHealth,
      operatorInitiated: true,
      sourceDate,
      now: deliveryNow,
      notificationEventKey: batchNotificationEventKey(batchKey, job.id, false),
      ...together?.send,
    });
    return { smsSent: sent?.sent === true, smsDeferred: false, smsReason: sent?.sent ? null : (sent?.reason || 'not_sent') };
  }
  return queueDeferredMovedStopSms({
    conn, customer, job, chosen, sourceDate, reasonCode, actorUserId, batchKey, deliveryNow, rainOut, forecastHealth, claimCommit, together,
  });
}

function validateCommitInput({ date, reasonCode, block, batchKey, notifyCustomer, sendPickLinkIds, todayStr }) {
  if (!validDateOnly(String(date || ''))) return { error: 'bad_date' };
  const maxDate = addDateOnlyDays(todayStr, MAX_TARGET_DATE_AHEAD_DAYS);
  if (date > maxDate) return { error: 'date_too_far' };
  if (!WEATHER_REASONS.has(reasonCode)) return { error: 'bad_reason' };
  const resolvedBlock = resolveBlock(block);
  if (!resolvedBlock) return { error: 'bad_block' };
  const cleanBatchKey = String(batchKey || '').trim();
  if (!cleanBatchKey || cleanBatchKey.length > 128) return { error: 'batch_key_required' };
  if (notifyCustomer === false && Array.isArray(sendPickLinkIds) && sendPickLinkIds.length > 0) {
    return { error: 'pick_link_requires_notify' };
  }
  return { resolvedBlock, cleanBatchKey, isPastSourceDate: date < todayStr };
}

async function loadCommitReminderOffState(candidateRows, { conn, loadReminderOffIdsFn }) {
  if (!candidateRows.length) return { offIds: new Set(), failed: false };
  try {
    return { offIds: await loadReminderOffIdsFn(conn, candidateRows), failed: false };
  } catch (err) {
    logger.error(`[rain-out-batch] commit reminder-off lookup failed (fail closed): ${err.message}`);
    return { offIds: null, failed: true };
  }
}

async function safeNotifyMovedStop(args) {
  if (args.notifyCustomer === false) return { smsSent: false, smsDeferred: false, smsReason: 'not_requested' };
  try {
    return await notifyMovedBatchStop(args);
  } catch (err) {
    logger.warn(`[rain-out-batch] notify failed after move for ${args.job.id}: ${err.message}`);
    return { smsSent: false, smsDeferred: false, smsReason: 'notify_failed' };
  }
}

function hasValidMoveTarget(reqMove) {
  if (!reqMove?.target?.date || !reqMove?.target?.window?.start || !reqMove?.target?.window?.end) return false;
  if (reqMove.target.technicianId != null && typeof reqMove.target.technicianId !== 'string') return false;
  return true;
}

function stopInResolvedBlock(job, resolvedBlock) {
  const startMin = hhmmToMin(job?.window_start);
  return startMin != null && startMin >= resolvedBlock.startMin && startMin < resolvedBlock.endMin;
}

function rowMatchesTarget(row, target, { matchTech = false } = {}) {
  if (!row || !target?.date || !target?.window?.start) return false;
  if (matchTech && target.technicianId && String(row.technician_id || '') !== String(target.technicianId)) return false;
  return dateOnlyString(row.scheduled_date) === dateOnlyString(target.date)
    && String(row.window_start || '').slice(0, 5) === String(target.window.start).slice(0, 5);
}

async function expandGroupedReminderRows(requestedIds, liveRows, { conn, loadGroupMembersFn }) {
  const liveById = new Map(liveRows.map((r) => [String(r.id), r]));
  const visitIds = [...new Set(requestedIds.map((id) => liveById.get(id)?.visit_id).filter(Boolean))];
  const allRowsById = new Map();
  for (const r of liveRows) allRowsById.set(String(r.id), r);
  if (visitIds.length) {
    const extra = await loadGroupMembersFn(conn, visitIds);
    for (const r of extra || []) allRowsById.set(String(r.id), r);
  }
  const byVisitId = new Map();
  for (const r of allRowsById.values()) {
    if (!r.visit_id) continue;
    const vk = String(r.visit_id);
    if (!byVisitId.has(vk)) byVisitId.set(vk, []);
    byVisitId.get(vk).push(r);
  }
  const memberIdsByAnchor = new Map();
  const expanded = new Map();
  for (const id of requestedIds) {
    const row = liveById.get(id);
    if (!row) continue;
    const members = row.visit_id ? (byVisitId.get(String(row.visit_id)) || [row]) : [row];
    memberIdsByAnchor.set(id, members.map((m) => String(m.id)));
    for (const m of members) expanded.set(String(m.id), m);
  }
  return { memberIdsByAnchor, expandedRows: [...expanded.values()] };
}

async function defaultLoadGroupMembers(conn, visitIds) {
  if (!visitIds.length) return [];
  const { JOIN_INELIGIBLE_STATUSES } = require('./visit-context/statuses');
  return conn('scheduled_services')
    .whereIn('visit_id', visitIds)
    .where((q) => q.whereNull('status').orWhereNotIn('status', JOIN_INELIGIBLE_STATUSES))
    .select(
      'id', 'customer_id', 'property_id', 'visit_id', 'technician_id', 'scheduled_date',
      'service_type', 'service_key_snapshot',
      'recurring_dispatch_due_date', 'window_start', 'window_end',
      'estimated_duration_minutes', 'status',
    );
}

function stopHasReminderOff(id, memberIdsByAnchor, reminderState) {
  if (reminderState.failed) return true;
  const members = memberIdsByAnchor.get(id) || [id];
  return members.some((mid) => reminderState.offIds?.has(mid));
}

const warningsPatch = (warnings) => (Array.isArray(warnings) && warnings.length ? { warnings } : {});
const carriedIdsPatch = (carriedIds) => (Array.isArray(carriedIds) && carriedIds.length ? { carriedIds } : {});

function formatIncompleteResult(id, { newDate, newWindow, shiftedSeries = false, boardBroadcastBySeriesEffects = false, needsAttention, warnings = [], carriedIds = [] }) {
  return {
    id,
    ok: true,
    mode: 'moved',
    incomplete: true,
    newDate,
    newWindow,
    shiftedSeries,
    ...(boardBroadcastBySeriesEffects ? { boardBroadcastBySeriesEffects: true } : {}),
    ...warningsPatch(warnings),
    ...carriedIdsPatch(carriedIds),
    smsSent: false,
    smsDeferred: false,
    smsReason: 'visit_move_incomplete',
    needsAttention,
  };
}

async function defaultSyncRescheduleReminder(serviceId, date, window, opts = {}) {
  try {
    const dispatch = require('../routes/admin-dispatch');
    if (typeof dispatch.syncRescheduleReminder === 'function') {
      return await dispatch.syncRescheduleReminder(serviceId, date, window, opts);
    }
    const AppointmentReminders = require('./appointment-reminders');
    const at = parseETDateTime(`${date}T${String(window?.start || '08:00').slice(0, 5)}`);
    const synced = await AppointmentReminders.handleReschedule(serviceId, at, {
      sendNotification: false,
      coverDueWindows: opts.willNotify === true,
      ...(opts.willNotify === true ? {} : { keepPendingConfirmation: true }),
      ...(opts.expectSchedule ? { expectSchedule: opts.expectSchedule } : {}),
    });
    if (synced && synced.skippedStale === true) return 'stale';
    return synced !== null;
  } catch (err) {
    logger.warn(`[rain-out-batch] pre-notify reminder sync failed for ${serviceId}: ${err.message}`);
    return false;
  }
}

function buildExpectSchedule(date, window) {
  const cleanDate = dateOnlyString(date);
  const start = window?.start ? String(window.start).slice(0, 5) : null;
  if (!cleanDate) return null;
  return { date: cleanDate, windowStart: start };
}

async function syncReminderBeforeNotify({ serviceId, date, window, willNotify = false, expectSchedule = null, syncReminderFn }) {
  if (!date || !window?.start || typeof syncReminderFn !== 'function') return 'failed';
  try {
    const synced = await syncReminderFn(serviceId, date, window, {
      willNotify,
      ...(expectSchedule ? { expectSchedule } : {}),
    });
    if (synced === 'stale' || (synced && synced.skippedStale === true)) return 'stale';
    return synced === false ? 'failed' : 'synced';
  } catch (err) {
    logger.warn(`[rain-out-batch] pre-notify reminder sync failed for ${serviceId}: ${err.message}`);
    return 'failed';
  }
}

async function defaultCaptureReminderGuards(serviceId) {
  try {
    const dispatch = require('../routes/admin-dispatch');
    if (typeof dispatch.captureReminderGuards === 'function') {
      return await dispatch.captureReminderGuards(serviceId);
    }
  } catch (err) {
    logger.warn(`[rain-out-batch] reminder guard snapshot failed for ${serviceId}: ${err.message}`);
  }
  return { failed: true, guards: [] };
}

async function defaultRearmReminderWindows(guards, fallback) {
  try {
    const dispatch = require('../routes/admin-dispatch');
    if (typeof dispatch.rearmRescheduleReminderWindows === 'function') {
      await dispatch.rearmRescheduleReminderWindows(guards, fallback);
    }
  } catch (err) {
    logger.warn(`[rain-out-batch] reminder re-arm failed: ${err.message}`);
  }
}

function reminderFallbackEntry(serviceId, date, window) {
  const start = String(window?.start || '08:00').slice(0, 5);
  return [{ scheduledServiceId: serviceId, appointmentTime: parseETDateTime(`${date}T${start}`) }];
}

function deferredMoveClaimCommit({ batchKey, id, moved, claim, now, claimLeaseMs }) {
  return {
    batchKey,
    serviceId: id,
    doneFields: {
      state: 'done',
      mode: 'moved',
      newDate: moved.newDate,
      newWindow: moved.newWindow,
      ...warningsPatch(moved.warnings),
      smsSent: false,
      smsDeferred: true,
    },
    casOpts: { expectedRaw: claim.raw, leaseToken: claim.leaseToken, now, claimLeaseMs },
  };
}

function publicSmsOutcome(sms) {
  const { _claimDoneCommitted, _keepRetryable, ...pub } = sms || {};
  return pub;
}

function validateLiveMovedRow(liveRow, target, { requirePhone = true } = {}) {
  if (!liveRow) return { outcome: 'stale', reason: 'service_missing' };
  if (!RainOut.MOVABLE_STATUSES.includes(String(liveRow.status || ''))) {
    return { outcome: 'stale', reason: 'status_changed' };
  }
  if (target?.date && target?.window?.start && !rowMatchesTarget(liveRow, target)) {
    return { outcome: 'stale', reason: 'slot_changed' };
  }
  const livePhone = String(liveRow.phone || '').trim();
  if (requirePhone && (!livePhone || last10(livePhone).length < 10)) {
    return { outcome: 'no_phone', reason: 'recipient_not_authorized', liveRow };
  }
  return { outcome: 'ready', liveRow: livePhone ? { ...liveRow, phone: livePhone } : liveRow };
}

async function revalidateMovedStopForNotice({ conn, serviceId, target, requirePhone = true, loadStopByIdFn, preloadedLiveRow = null }) {
  if (preloadedLiveRow) return validateLiveMovedRow(preloadedLiveRow, target, { requirePhone });
  try {
    const liveRow = await loadStopByIdFn(conn, serviceId);
    return validateLiveMovedRow(liveRow, target, { requirePhone });
  } catch (err) {
    logger.warn(`[rain-out-batch] live moved-stop lookup failed for ${serviceId} (fail closed): ${err.message}`);
    return { outcome: 'recheck_failed' };
  }
}

async function prepareRecoveredMovedStop({
  conn, id, notifyCustomer, eventKey, noticeKey = null, target, loadStopByIdFn, preloadedLiveRow = null,
}) {
  if (notifyCustomer !== false) {
    const prior = await reconcilePriorBatchNotice(conn, eventKey, noticeKey);
    if (prior.outcome === 'reconcile_failed') {
      return { action: 'short_circuit', sms: { ...prior.sms, _keepRetryable: true } };
    }
    if (prior.outcome !== 'none') {
      return { action: 'short_circuit', sms: prior.sms };
    }
  }
  const live = await revalidateMovedStopForNotice({
    conn, serviceId: id, target, requirePhone: notifyCustomer !== false, loadStopByIdFn, preloadedLiveRow,
  });
  if (live.outcome === 'recheck_failed') {
    return {
      action: 'short_circuit',
      sms: { smsSent: false, smsDeferred: false, smsReason: 'recipient_recheck_failed', _keepRetryable: true },
    };
  }
  if (live.outcome === 'stale') {
    return { action: 'short_circuit', sms: { smsSent: false, smsDeferred: false, smsReason: live.reason } };
  }
  if (live.outcome === 'no_phone') {
    return { action: 'sync_silent_no_sms', liveRow: live.liveRow, sms: { smsSent: false, smsDeferred: false, smsReason: live.reason } };
  }
  return { action: 'proceed', liveRow: live.liveRow };
}

function buildMovedNoticeNeedsAttention({ job, smsReason }) {
  const who = customerDisplayName(job);
  const namePrefix = who && who !== 'Customer' ? `${who}: ` : '';
  const reason = smsReason ? String(smsReason) : 'not_sent';
  return {
    code: 'CUSTOMER_NOT_TEXTED',
    message: `${namePrefix}Visit moved, but rain-out text did not send (${reason}) — notify customer manually.`,
    reason,
  };
}

function movedNoticeAttentionPatch({ job, notifyCustomer, sms, skipReminderEffects = false }) {
  if (notifyCustomer === false || skipReminderEffects || sms?.leaseLost || sms?._keepRetryable) return {};
  if (sms?.smsSent === true || sms?.smsDeferred === true || sms?.smsReason === 'MOVE_HOLD') return {};
  return { needsAttention: buildMovedNoticeNeedsAttention({ job, smsReason: sms?.smsReason }) };
}

async function finalizeMovedStopClaim({
  id, job, target, moved, claim, ctx, recovered, reminderSynced, sms, finishNow, skipReminderEffects = false,
}) {
  const { date, reasonCode, cleanBatchKey, notifyCustomer, conn, claimLeaseMs } = ctx;
  const skipEffectsPatch = skipReminderEffects || sms.leaseLost ? { skipReminderEffects: true } : {};
  const carriedPatch = carriedIdsPatch(moved.carriedIds);
  const attention = movedNoticeAttentionPatch({ job, notifyCustomer, sms, skipReminderEffects });
  if (sms._keepRetryable || (notifyCustomer !== false && sms.smsReason === 'MOVE_HOLD')) {
    // Keep the stop retryable (state 'moved' with expired lease) so a retry
    // finishes the notice once the hold or transient DB failure clears.
    await updateBatchStopRecord(
      conn, cleanBatchKey, id,
      {
        state: 'moved',
        mode: 'moved',
        newDate: moved.newDate,
        newWindow: moved.newWindow,
        shiftedSeries: moved.shiftedSeries === true,
        boardBroadcastBySeriesEffects: moved.boardBroadcastBySeriesEffects === true,
        ...warningsPatch(moved.warnings),
        ...carriedPatch,
        sourceDate: date,
        reasonCode,
        notifyCustomer,
        jobSnapshot: jobNotifySnapshot(job),
        target,
        noticeKey: claim.existing?.noticeKey, shared: claim.existing?.shared,
      },
      { expectedRaw: claim.raw, leaseToken: claim.leaseToken, now: finishNow, claimLeaseMs: 0 },
    );
    return {
      id,
      ok: true,
      mode: 'moved',
      ...(recovered ? { recovered: true } : {}),
      ...skipEffectsPatch,
      reminderSynced,
      moveHoldPending: true,
      newDate: moved.newDate,
      newWindow: moved.newWindow,
      shiftedSeries: moved.shiftedSeries === true,
      ...(moved.boardBroadcastBySeriesEffects ? { boardBroadcastBySeriesEffects: true } : {}),
      ...warningsPatch(moved.warnings),
      ...carriedPatch,
      ...publicSmsOutcome(sms),
    };
  }
  if (!sms._claimDoneCommitted && !sms.leaseLost) {
    await updateBatchStopRecord(
      conn, cleanBatchKey, id,
      {
        state: 'done',
        mode: 'moved',
        newDate: moved.newDate,
        newWindow: moved.newWindow,
        ...warningsPatch(moved.warnings),
        ...carriedPatch,
        ...attention,
        smsSent: sms.smsSent,
        smsDeferred: sms.smsDeferred,
      },
      { expectedRaw: claim.raw, leaseToken: claim.leaseToken, now: finishNow, claimLeaseMs },
    );
  }
  return {
    id,
    ok: true,
    mode: 'moved',
    ...(recovered ? { recovered: true } : {}),
    ...skipEffectsPatch,
    reminderSynced,
    newDate: moved.newDate,
    newWindow: moved.newWindow,
    shiftedSeries: moved.shiftedSeries === true,
    ...(moved.boardBroadcastBySeriesEffects ? { boardBroadcastBySeriesEffects: true } : {}),
    ...warningsPatch(moved.warnings),
    ...carriedPatch,
    ...attention,
    ...publicSmsOutcome(sms),
  };
}

function hasValidRecipientPhone(job) {
  return last10(String(job?.phone || '').trim()).length >= 10;
}

async function syncAndDeliverMovedNotice({
  id, activeJob, target, moved, claim, ctx, deliveryNow, skipNoticeSms, together = null, told = null,
}) {
  const {
    date, reasonCode, actorUserId, cleanBatchKey, notifyCustomer, conn, rainOut, forecastHealth, claimLeaseMs,
    syncReminderFn, captureReminderGuardsFn, rearmReminderWindowsFn,
  } = ctx;
  const willNotifyNow = !skipNoticeSms && notifyCustomer !== false && hasValidRecipientPhone(activeJob) && isInsideBatchTextWindow(deliveryNow);
  const expectSchedule = buildExpectSchedule(moved.newDate, moved.newWindow);
  // Finalize grouped-move reminder hold via handleReschedule BEFORE sending the
  // notice, guarded by expectSchedule so a concurrent reschedule cannot have
  // its reminder state modified or re-armed. Cover due windows only when an
  // immediate customer notice is actually going out, and re-arm if delivery fails.
  const syncStatus = await syncReminderBeforeNotify({
    serviceId: id, date: moved.newDate, window: moved.newWindow, willNotify: willNotifyNow, expectSchedule, syncReminderFn,
  });
  if (syncStatus === 'stale') {
    return {
      reminderSynced: false,
      skipReminderEffects: true,
      sms: { smsSent: false, smsDeferred: false, smsReason: 'slot_changed' },
    };
  }
  const reminderSynced = syncStatus === 'synced';
  if (skipNoticeSms) {
    return { reminderSynced, skipReminderEffects: false, sms: skipNoticeSms };
  }
  const reminderGuards = willNotifyNow && reminderSynced ? await captureReminderGuardsFn(id) : null;
  const claimCommit = deferredMoveClaimCommit({
    batchKey: cleanBatchKey, id, moved, claim, now: deliveryNow, claimLeaseMs,
  });
  const sms = told || await safeNotifyMovedStop({
    notifyCustomer, job: activeJob, target, sourceDate: date, reasonCode, actorUserId,
    batchKey: cleanBatchKey, now: deliveryNow, getNow: () => deliveryNow, conn, rainOut, forecastHealth, claimCommit, together,
  });
  if (willNotifyNow && reminderSynced && !sms.smsSent) {
    await rearmReminderWindowsFn(reminderGuards, reminderFallbackEntry(id, moved.newDate, moved.newWindow));
  }
  return { reminderSynced, skipReminderEffects: false, sms };
}

// `together`, `told`, `at`: rain-out-together.js, for jobs that share one text.
async function finishMovedStopNotification({ id, job, target, moved, claim, ctx, recovered = false, preloadedLiveRow = null, at = null, ...shared }) {
  const { cleanBatchKey, notifyCustomer, now, getNow, conn, qualityDates, loadStopByIdFn } = ctx;
  const readNow = typeof getNow === 'function' ? getNow : () => now;
  const deliveryNow = at || readNow();
  const eventKey = batchNotificationEventKey(cleanBatchKey, id, false);
  const expectedTarget = target?.date && target?.window?.start ? target : { date: moved.newDate, window: moved.newWindow };

  let activeJob = job;
  let skipNoticeSms = null;
  if (recovered) {
    const prep = await prepareRecoveredMovedStop({
      conn, id, notifyCustomer, eventKey, noticeKey: claim.existing?.noticeKey, target: expectedTarget, loadStopByIdFn, preloadedLiveRow,
    });
    if (prep.action === 'short_circuit') {
      return finalizeMovedStopClaim({
        id, job, target, moved, claim, ctx, recovered, reminderSynced: false,
        skipReminderEffects: true, sms: prep.sms, finishNow: readNow(),
      });
    }
    activeJob = prep.liveRow;
    if (prep.action === 'sync_silent_no_sms') skipNoticeSms = prep.sms;
  }

  qualityDates.add(moved.newDate);
  const { reminderSynced, skipReminderEffects, sms } = await syncAndDeliverMovedNotice({
    id, activeJob, target, moved, claim, ctx, deliveryNow, skipNoticeSms, ...shared,
  });
  return finalizeMovedStopClaim({
    id, job: activeJob, target, moved, claim, ctx, recovered, reminderSynced, skipReminderEffects, sms, finishNow: readNow(),
  });
}

async function tryCommitPickLinkStop(id, job, leaseState, ctx) {
  const {
    moveById, qualityDates, reasonCode, actorUserId, cleanBatchKey, notifyCustomer, now, getNow, conn, rainOut, claimLeaseMs,
    sendSmsFn, buildLinkFn,
  } = ctx;
  const readNow = typeof getNow === 'function' ? getNow : () => now;
  const pickRes = await executePickLinkStop({
    job, reasonCode, actorUserId, batchKey: cleanBatchKey, notifyCustomer, now: readNow(), getNow: readNow, conn, rainOut,
    sendFn: sendSmsFn, buildLinkFn,
    onPickWritten: async ({ dueDate, pickBy, templateBody, qualityDates: qDates }) => {
      const saved = await updateBatchStopRecord(conn, cleanBatchKey, id, {
        state: 'pick_moved', mode: 'pick_link', dueDate, pickBy, templateBody, qualityDates: qDates,
        reasonCode, jobSnapshot: jobNotifySnapshot(job),
      }, { expectedRaw: leaseState.raw, leaseToken: leaseState.leaseToken, now: readNow(), claimLeaseMs });
      if (!saved.updated) return false;
      leaseState.raw = saved.raw;
      return true;
    },
    getClaimCommit: (dueDate) => ({
      batchKey: cleanBatchKey,
      serviceId: id,
      doneFields: { state: 'done', mode: 'pick_link', newDate: dueDate, smsSent: false, smsDeferred: true },
      casOpts: { expectedRaw: leaseState.raw, leaseToken: leaseState.leaseToken, now: readNow(), claimLeaseMs },
    }),
  });
  if (pickRes.ok) {
    for (const qd of pickRes.qualityDates || []) qualityDates.add(qd);
    if (!pickRes.leaseLost && !pickRes._claimDoneCommitted) {
      await updateBatchStopRecord(conn, cleanBatchKey, id, {
        state: 'done',
        mode: 'pick_link',
        newDate: pickRes.newDate,
        smsSent: pickRes.smsSent,
        smsDeferred: pickRes.smsDeferred,
        ...(pickRes.needsAttention ? { needsAttention: pickRes.needsAttention } : {}),
      }, { expectedRaw: leaseState.raw, leaseToken: leaseState.leaseToken, now: readNow(), claimLeaseMs });
    }
    return { handled: true, result: publicSmsOutcome(pickRes) };
  }
  if (!moveById.get(id)?.target) {
    await releaseBatchStopClaim(conn, cleanBatchKey, id, leaseState.raw);
    return { handled: true, result: pickRes };
  }
  return { handled: false };
}

async function commitClaimedStop(id, job, claim, ctx) {
  const {
    pickSet, moveById, qualityDates, date, reasonCode, actorUserId, cleanBatchKey,
    notifyCustomer, now, getNow, conn, rebooker, applySeriesEffectsFn, claimLeaseMs, coveredIds, partialStragglers,
  } = ctx;
  const readNow = typeof getNow === 'function' ? getNow : () => now;
  const leaseState = { raw: claim.raw, leaseToken: claim.leaseToken };

  if (pickSet.has(id)) {
    const pickOutcome = await tryCommitPickLinkStop(id, job, leaseState, ctx);
    if (pickOutcome.handled) return pickOutcome.result;
  }

  const reqMove = moveById.get(id);
  if (!hasValidMoveTarget(reqMove)) {
    await releaseBatchStopClaim(conn, cleanBatchKey, id, leaseState.raw);
    return { id, ok: false, reason: 'bad_target' };
  }
  const moved = await moveStopStrict({ job, target: reqMove.target, reasonCode, actorUserId, rebooker, conn, qualityDates, applySeriesEffectsFn });
  if (!moved.ok) {
    await releaseBatchStopClaim(conn, cleanBatchKey, id, leaseState.raw);
    return { id, ok: false, error: moved.error, reason: moved.code || 'move_failed' };
  }
  const carriedIds = [];
  for (const cid of moved.coveredIds || []) {
    if (String(cid) !== String(id)) {
      coveredIds.add(cid);
      carriedIds.push(String(cid));
    }
  }
  moved.carriedIds = carriedIds;
  if (moved.partial) {
    for (const sid of moved.partial.memberIds || []) partialStragglers.add(String(sid));
    logger.error(
      `[rain-out-batch] grouped move of visit ${moved.partial.visitId} for ${id} is INCOMPLETE — customer NOT texted: ${moved.partial.message}`,
    );
    const needsAttention = {
      code: moved.partial.code,
      message: moved.partial.message,
      memberIds: moved.partial.memberIds,
      visitId: moved.partial.visitId,
      parentRetargetFailed: moved.partial.parentRetargetFailed,
    };
    await updateBatchStopRecord(conn, cleanBatchKey, id, {
      state: 'incomplete', mode: 'moved', newDate: moved.newDate, newWindow: moved.newWindow, needsAttention,
      ...warningsPatch(moved.warnings),
      ...carriedIdsPatch(carriedIds),
    }, { expectedRaw: leaseState.raw, leaseToken: leaseState.leaseToken, now: readNow(), claimLeaseMs });
    qualityDates.add(moved.newDate);
    return formatIncompleteResult(id, {
      newDate: moved.newDate,
      newWindow: moved.newWindow,
      shiftedSeries: moved.shiftedSeries,
      boardBroadcastBySeriesEffects: moved.boardBroadcastBySeriesEffects,
      needsAttention,
      warnings: moved.warnings,
      carriedIds,
    });
  }

  // Persist immediately after move commits using the live clock so any crash before
  // notify recovers WITHOUT re-moving. If the CAS fails, another worker took over
  // the lease — stop immediately so we never send a duplicate customer notice.
  const movedSaved = await updateBatchStopRecord(conn, cleanBatchKey, id, {
    state: 'moved',
    mode: 'moved',
    newDate: moved.newDate,
    newWindow: moved.newWindow,
    shiftedSeries: moved.shiftedSeries,
    boardBroadcastBySeriesEffects: moved.boardBroadcastBySeriesEffects === true,
    ...warningsPatch(moved.warnings),
    ...carriedIdsPatch(carriedIds),
    sourceDate: date,
    reasonCode,
    notifyCustomer,
    jobSnapshot: jobNotifySnapshot(job),
    target: reqMove.target,
  }, { expectedRaw: leaseState.raw, leaseToken: leaseState.leaseToken, now: readNow(), claimLeaseMs });
  if (!movedSaved.updated) {
    logger.warn(`[rain-out-batch] lost fenced claim ownership for ${id} after move — skipping duplicate notify`);
    qualityDates.add(moved.newDate);
    return {
      id,
      ok: true,
      mode: 'moved',
      leaseLost: true,
      skipReminderEffects: true,
      newDate: moved.newDate,
      newWindow: moved.newWindow,
      shiftedSeries: moved.shiftedSeries === true,
      ...(moved.boardBroadcastBySeriesEffects ? { boardBroadcastBySeriesEffects: true } : {}),
      ...warningsPatch(moved.warnings),
      ...carriedIdsPatch(carriedIds),
      smsSent: false,
      smsDeferred: false,
      smsReason: 'lease_lost',
    };
  }
  leaseState.raw = movedSaved.raw;

  return ctx.teller.tell({ id, job, target: reqMove.target, moved, claim: leaseState });
}

async function resumeMovedStop(id, claim, ex, ctx) {
  const { date, reasonCode, notifyCustomer, moveById } = ctx;
  const target = ex.target || moveById.get(id)?.target || { date: ex.newDate, window: ex.newWindow };
  const moved = {
    newDate: ex.newDate || dateOnlyString(target?.date),
    newWindow: ex.newWindow || target?.window,
    shiftedSeries: ex.shiftedSeries === true,
    boardBroadcastBySeriesEffects: ex.boardBroadcastBySeriesEffects === true,
    ...warningsPatch(ex.warnings),
    ...carriedIdsPatch(ex.carriedIds),
  };
  // Do NOT pass ex.jobSnapshot as preloadedLiveRow: finishMovedStopNotification
  // reloads the live row from loadStopByIdFn so corrected/cleared phones and
  // cancelled/re-moved visits are honored before delivering a recovered notice.
  return finishMovedStopNotification({
    id,
    job: ex.jobSnapshot || { id },
    target,
    moved,
    claim,
    ctx: { ...ctx, date: ex.sourceDate || date, reasonCode: ex.reasonCode || reasonCode, notifyCustomer: ex.notifyCustomer !== false && notifyCustomer },
    recovered: true,
    ...await resumedText(ex.shared, { id, conn: ctx.conn, sendsNow: isInsideBatchTextWindow(ctx.getNow()) }),
  });
}

async function loadPickTemplateBody(conn, rainOut) {
  try {
    if (typeof rainOut?.pickTemplateSnapshot === 'function') {
      return await rainOut.pickTemplateSnapshot();
    }
    const key = rainOut?.PICK_TEMPLATE_KEY || 'rain_out_pick_v1';
    const row = await conn('sms_templates').where({ template_key: key }).first('body', 'is_active');
    return row && row.is_active !== false && row.body ? String(row.body) : null;
  } catch {
    return null;
  }
}

async function revalidatePendingPickHandOff({ conn, serviceId, now, loadStopByIdFn }) {
  let liveRow;
  try {
    liveRow = await loadStopByIdFn(conn, serviceId);
  } catch (err) {
    logger.warn(`[rain-out-batch] live pick hand-off lookup failed for ${serviceId} (fail closed): ${err.message}`);
    return { outcome: 'recheck_failed' };
  }
  if (!liveRow) return { outcome: 'settled', reason: 'service_missing' };
  if (!RainOut.MOVABLE_STATUSES.includes(String(liveRow.status || ''))) {
    return { outcome: 'settled', reason: 'status_changed' };
  }
  if (liveRow.window_start != null || !liveRow.customer_pick_by) {
    return { outcome: 'settled', reason: 'pick_handoff_settled' };
  }
  const pickByMs = Date.parse(liveRow.customer_pick_by);
  if (!Number.isFinite(pickByMs) || pickByMs <= now.getTime()) {
    return { outcome: 'settled', reason: 'pick_handoff_expired' };
  }
  return { outcome: 'pending', liveRow };
}

async function dispatchOrReconcilePickNotice({
  conn, id, eventKey, ex, reasonCode, deliveryNow, actorUserId, cleanBatchKey, rainOut, claimCommit,
  loadStopByIdFn, sendSmsFn, buildLinkFn,
}) {
  const prior = await reconcilePriorBatchNotice(conn, eventKey);
  if (prior.outcome === 'reconcile_failed') {
    return { sent: false, deferred: false, reason: 'notice_reconcile_failed', keepRetryable: true };
  }
  if (prior.outcome !== 'none') {
    return {
      sent: prior.sms.smsSent,
      deferred: prior.sms.smsDeferred,
      scheduledFor: prior.sms.smsQueuedFor || null,
      reason: prior.sms.smsReason,
      deduplicatedNotice: true,
    };
  }
  const check = await revalidatePendingPickHandOff({ conn, serviceId: id, now: deliveryNow, loadStopByIdFn });
  if (check.outcome === 'recheck_failed') {
    return { sent: false, deferred: false, reason: 'pick_recheck_failed', keepRetryable: true };
  }
  if (check.outcome === 'settled') {
    return { sent: false, deferred: false, settled: true, reason: check.reason };
  }
  const liveJob = check.liveRow;
  const livePickBy = new Date(Date.parse(liveJob.customer_pick_by));
  const liveDueDate = dateOnlyString(liveJob.scheduled_date) || ex.dueDate;
  const templateBody = ex.templateBody || await loadPickTemplateBody(conn, rainOut);
  return safeDeliverPickText({
    job: liveJob, reasonCode: ex.reasonCode || reasonCode, templateBody, now: deliveryNow,
    pickBy: livePickBy, dueDate: liveDueDate, actorUserId, batchKey: cleanBatchKey, conn, rainOut, claimCommit,
    sendFn: sendSmsFn, buildLinkFn,
  });
}

async function resumePickMovedStop(id, claim, ex, ctx) {
  const {
    conn, cleanBatchKey, reasonCode, actorUserId, now, getNow, rainOut, claimLeaseMs, loadStopByIdFn, qualityDates,
    sendSmsFn, buildLinkFn,
  } = ctx;
  const readNow = typeof getNow === 'function' ? getNow : () => now;
  const deliveryNow = readNow();
  const claimCommit = {
    batchKey: cleanBatchKey,
    serviceId: id,
    doneFields: { state: 'done', mode: 'pick_link', newDate: ex.dueDate, smsSent: false, smsDeferred: true },
    casOpts: { expectedRaw: claim.raw, leaseToken: claim.leaseToken, now: deliveryNow, claimLeaseMs },
  };
  const sms = await dispatchOrReconcilePickNotice({
    conn, id, eventKey: batchNotificationEventKey(cleanBatchKey, id, true), ex, reasonCode, deliveryNow, actorUserId,
    cleanBatchKey, rainOut, claimCommit, loadStopByIdFn, sendSmsFn, buildLinkFn,
  });
  const smsSent = sms.sent === true;
  const smsDeferred = sms.deferred === true;
  const smsReason = smsSent ? null : (smsDeferred ? 'held_until_0730_et' : sms.reason);
  const attention = pickAttentionPatch({
    job: ex.jobSnapshot, smsSent, smsDeferred, leaseLost: sms.leaseLost, keepRetryable: sms.keepRetryable, settled: sms.settled, smsReason,
  });
  for (const qd of ex.qualityDates || []) qualityDates.add(qd);
  if (sms.keepRetryable) {
    await updateBatchStopRecord(conn, cleanBatchKey, id, {
      state: 'pick_moved', mode: 'pick_link', dueDate: ex.dueDate, pickBy: ex.pickBy, templateBody: ex.templateBody,
      qualityDates: ex.qualityDates, reasonCode: ex.reasonCode || reasonCode, jobSnapshot: ex.jobSnapshot,
    }, { expectedRaw: claim.raw, leaseToken: claim.leaseToken, now: readNow(), claimLeaseMs: 0 });
  } else if (!sms.claimDoneCommitted && !sms.leaseLost) {
    await updateBatchStopRecord(conn, cleanBatchKey, id, {
      state: 'done', mode: 'pick_link', newDate: ex.dueDate, smsSent, smsDeferred, ...attention,
    }, { expectedRaw: claim.raw, leaseToken: claim.leaseToken, now: readNow(), claimLeaseMs });
  }
  return {
    id, ok: true, mode: 'pick_link', recovered: true, newDate: ex.dueDate, newWindow: null,
    ...(sms.leaseLost ? { leaseLost: true } : {}),
    ...(sms.deduplicatedNotice ? { deduplicatedNotice: true } : {}),
    ...(sms.settled ? { pickHandoffSettled: true } : {}),
    ...attention,
    smsSent, smsDeferred, smsQueuedFor: sms.scheduledFor || null,
    smsReason,
  };
}

function isWindowlessPickHandOffRow(row, sourceDate, now) {
  if (!row || row.window_start != null || !row.customer_pick_by) return false;
  if (!RainOut.MOVABLE_STATUSES.includes(String(row.status || ''))) return false;
  const pickByMs = Date.parse(row.customer_pick_by);
  if (!Number.isFinite(pickByMs) || pickByMs <= now.getTime()) return false;
  const rowDate = dateOnlyString(row.scheduled_date);
  return Boolean(rowDate && rowDate >= sourceDate);
}

function buildPlannedMembersMap(requestedIds, liveById, memberIdsByAnchor, expandedRows) {
  const rowById = new Map((expandedRows || []).map((r) => [String(r.id), r]));
  const plannedByAnchor = new Map();
  for (const id of requestedIds) {
    const anchor = liveById.get(id);
    const mids = memberIdsByAnchor.get(id) || [];
    if (!anchor || (!anchor.visit_id && mids.length <= 1)) continue;
    const anchorStartMin = hhmmToMin(anchor.window_start);
    const list = [];
    for (const mid of mids) {
      const m = rowById.get(String(mid)) || (String(mid) === id ? anchor : null);
      if (!m) continue;
      const mStartMin = hhmmToMin(m.window_start);
      list.push({
        id: String(mid),
        offsetMin: mStartMin != null && anchorStartMin != null ? mStartMin - anchorStartMin : null,
      });
    }
    if (list.length) plannedByAnchor.set(id, list);
  }
  return plannedByAnchor;
}

async function loadRecoveryGroupById({ conn, currentRow, plannedMembers, loadGroupMembersFn, loadStopByIdFn }) {
  const members = currentRow?.visit_id ? await loadGroupMembersFn(conn, [currentRow.visit_id]) : [];
  const byId = new Map((members || []).map((m) => [String(m.id), m]));
  if (currentRow?.id && !byId.has(String(currentRow.id))) byId.set(String(currentRow.id), currentRow);
  for (const pm of plannedMembers || []) {
    if (!byId.has(String(pm.id))) {
      const row = await loadStopByIdFn(conn, pm.id);
      if (row) byId.set(String(pm.id), row);
    }
  }
  return byId;
}

function plannedMemberMatchesTarget(m, pm, { anchorId, target, targetDate, targetStartMin, targetTech }) {
  if (!m) return false;
  if (String(m.id) === String(anchorId)) return rowMatchesTarget(m, target, { matchTech: true });
  if (dateOnlyString(m.scheduled_date) !== targetDate) return false;
  if (targetTech && String(m.technician_id || '') !== targetTech) return false;
  const mStart = hhmmToMin(m.window_start);
  if (pm && pm.offsetMin !== undefined) {
    if (pm.offsetMin == null) return m.window_start == null;
    return targetStartMin == null || mStart === targetStartMin + pm.offsetMin;
  }
  return targetStartMin == null || mStart == null || mStart >= targetStartMin;
}

async function verifyGroupMembersRecovery({ conn, currentRow, target, plannedMembers, loadGroupMembersFn, loadStopByIdFn }) {
  const hasGroup = Boolean(currentRow?.visit_id) || (Array.isArray(plannedMembers) && plannedMembers.length > 1);
  if (!hasGroup) return { status: 'ok' };
  let byId;
  try {
    byId = await loadRecoveryGroupById({ conn, currentRow, plannedMembers, loadGroupMembersFn, loadStopByIdFn });
  } catch (err) {
    logger.warn(`[rain-out-batch] grouped recovery lookup failed for ${currentRow?.id} (keeping claim retryable): ${err.message}`);
    return { status: 'recheck_failed' };
  }
  const targetDate = dateOnlyString(target.date);
  const targetStartMin = hhmmToMin(target.window.start);
  const targetTech = target.technicianId ? String(target.technicianId) : null;
  const checks = Array.isArray(plannedMembers) && plannedMembers.length
    ? plannedMembers.map((pm) => ({ row: byId.get(String(pm.id)), pm }))
    : [...byId.values()].map((row) => ({ row, pm: null }));
  const ok = checks.length > 0 && checks.every(({ row, pm }) => (
    plannedMemberMatchesTarget(row, pm, { anchorId: currentRow.id, target, targetDate, targetStartMin, targetTech })
  ));
  return { status: ok ? 'ok' : 'incomplete' };
}

async function markRecoveryIncomplete(conn, cleanBatchKey, id, claim, target, now, claimLeaseMs, message) {
  const newDate = dateOnlyString(target.date) || '';
  const newWindow = target.window ? { start: String(target.window.start).slice(0, 5), end: String(target.window.end).slice(0, 5) } : null;
  await updateBatchStopRecord(conn, cleanBatchKey, id, {
    state: 'incomplete',
    mode: 'moved',
    newDate,
    newWindow,
    needsAttention: { code: 'VISIT_MOVE_INCOMPLETE', message },
    target,
  }, { expectedRaw: claim.raw, leaseToken: claim.leaseToken, now, claimLeaseMs });
}

async function resumeInProgressStop(id, claim, ctx) {
  const { conn, cleanBatchKey, date, reasonCode, liveById, moveById, pickSet, loadStopByIdFn, loadGroupMembersFn, now, getNow, claimLeaseMs } = ctx;
  const readNow = typeof getNow === 'function' ? getNow : () => now;
  const reqMove = moveById.get(id);
  const liveOnSource = liveById.get(id);
  const currentRow = liveOnSource || await loadStopByIdFn(conn, id).catch(() => null);
  // Check whether date/window already moved (and whether tech reassignment
  // + EVERY planned grouped sibling finished) BEFORE source-block checks.
  if (currentRow && reqMove?.target && rowMatchesTarget(currentRow, reqMove.target, { matchTech: false })) {
    if (!rowMatchesTarget(currentRow, reqMove.target, { matchTech: true })) {
      await markRecoveryIncomplete(
        conn, cleanBatchKey, id, claim, reqMove.target, readNow(), claimLeaseMs,
        'Move interrupted before technician reassignment finished — check Dispatch before texting.',
      );
      return { id, ok: false, incompleteGroupRecovery: true, reason: 'visit_move_incomplete' };
    }
    const groupCheck = await verifyGroupMembersRecovery({
      conn, currentRow, target: reqMove.target, plannedMembers: claim.existing?.plannedMembers,
      loadGroupMembersFn, loadStopByIdFn,
    });
    if (groupCheck.status === 'recheck_failed') {
      return { id, ok: false, retryable: true, reason: 'group_recheck_failed' };
    }
    if (groupCheck.status !== 'ok') {
      await markRecoveryIncomplete(
        conn, cleanBatchKey, id, claim, reqMove.target, readNow(), claimLeaseMs,
        'Only part of this grouped stop finished moving — check Dispatch before texting.',
      );
      return { id, ok: false, incompleteGroupRecovery: true, reason: 'visit_move_incomplete' };
    }
    const moved = {
      newDate: dateOnlyString(reqMove.target.date) || '',
      newWindow: { start: String(reqMove.target.window.start).slice(0, 5), end: String(reqMove.target.window.end).slice(0, 5) },
      shiftedSeries: false,
      boardBroadcastBySeriesEffects: false,
    };
    return finishMovedStopNotification({
      id, job: currentRow, target: reqMove.target, moved, claim, ctx, recovered: true, preloadedLiveRow: currentRow,
    });
  }
  if (!liveOnSource && pickSet.has(id) && isWindowlessPickHandOffRow(currentRow, date, readNow())) {
    const dueDate = dateOnlyString(currentRow.scheduled_date);
    return resumePickMovedStop(id, claim, {
      dueDate, pickBy: currentRow.customer_pick_by, templateBody: null, jobSnapshot: currentRow,
      qualityDates: [date, dueDate].filter(Boolean), reasonCode,
    }, ctx);
  }
  if (!ctx.recoveryOnly && liveOnSource) return runPreChecksAndCommit(id, liveOnSource, claim, ctx);
  await releaseBatchStopClaim(conn, cleanBatchKey, id, claim.raw);
  if (ctx.recoveryOnly) return { id, ok: false, reason: 'past_date' };
  return { id, ok: true, alreadyMoved: true, smsSent: false, smsReason: 'already_moved_off_date' };
}

async function resumeRecoveredStop(id, claim, ctx) {
  const ex = claim.existing || {};
  if (claim.priorState === 'moved') return resumeMovedStop(id, claim, ex, ctx);
  if (claim.priorState === 'pick_moved') return resumePickMovedStop(id, claim, ex, ctx);
  return resumeInProgressStop(id, claim, ctx);
}

async function runPreChecksAndCommit(id, job, claim, ctx) {
  const { memberIdsByAnchor, reminderState, resolvedBlock, callList, cleanBatchKey, conn } = ctx;
  if (!stopInResolvedBlock(job, resolvedBlock)) {
    await releaseBatchStopClaim(conn, cleanBatchKey, id, claim.raw);
    return { id, ok: false, reason: 'outside_block' };
  }
  if (stopHasReminderOff(id, memberIdsByAnchor, reminderState)) {
    await releaseBatchStopClaim(conn, cleanBatchKey, id, claim.raw);
    const reason = reminderState.failed ? 'reminders_unreadable' : 'reminders_off';
    callList.push({ serviceId: id, customerName: customerDisplayName(job), customerPhone: job.phone || null, serviceType: job.service_type, reason });
    return { id, ok: false, skippedCallList: true, reason };
  }
  return commitClaimedStop(id, job, claim, ctx);
}

function preClaimSkipResult(id, { partialStragglers, coveredIds, recoveryOnly, existingClaimIds }) {
  if (partialStragglers.has(id)) {
    return { id, ok: false, skippedPartialStraggler: true, reason: 'visit_move_incomplete' };
  }
  if (coveredIds.has(id)) {
    return { id, ok: true, coveredByVisit: true, smsSent: false, smsReason: 'covered_by_visit' };
  }
  if (recoveryOnly && !existingClaimIds?.has(id)) {
    return { id, ok: false, reason: 'past_date' };
  }
  return null;
}

function terminalClaimResult(id, claim) {
  if (claim.status === 'missing') return { id, ok: false, reason: 'past_date' };
  if (claim.status === 'done') return { id, ok: true, skippedIdempotent: true, ...(claim.existing || {}) };
  if (claim.status === 'in_progress') return { id, ok: false, inProgress: true, reason: 'stop_in_progress' };
  if (claim.status === 'incomplete') {
    return formatIncompleteResult(id, {
      newDate: claim.existing?.newDate || null,
      newWindow: claim.existing?.newWindow || null,
      needsAttention: claim.existing?.needsAttention || { code: 'VISIT_MOVE_INCOMPLETE', message: 'Incomplete grouped-stop move — check Dispatch.' },
      warnings: claim.existing?.warnings || [],
    });
  }
  return null;
}

async function commitOneStop(id, ctx) {
  const { liveById, plannedMembersByAnchor, cleanBatchKey, now, getNow, conn, claimLeaseMs, recoveryOnly } = ctx;
  const skipped = preClaimSkipResult(id, ctx);
  if (skipped) return skipped;
  const claimNow = typeof getNow === 'function' ? getNow() : now;
  const hasLiveOnSource = liveById.has(id);
  const claim = await claimBatchStop(conn, cleanBatchKey, id, claimNow, {
    claimLeaseMs, hasLiveOnSource, allowInsert: !recoveryOnly, plannedMembers: plannedMembersByAnchor?.get(id) || null,
  });
  const terminal = terminalClaimResult(id, claim);
  if (terminal) return terminal;
  if (claim.status === 'recovered') {
    return resumeRecoveredStop(id, claim, ctx);
  }
  const job = liveById.get(id);
  if (!job) {
    await releaseBatchStopClaim(conn, cleanBatchKey, id, claim.raw);
    return { id, ok: true, alreadyMoved: true, smsSent: false, smsReason: 'already_moved_off_date' };
  }
  return runPreChecksAndCommit(id, job, claim, ctx);
}

function summarizeBatchCommit({ cleanBatchKey, date, results, callList, outdoorHold, qualityDates }) {
  const movedRows = results.filter((r) => r.ok && r.mode === 'moved' && !r.coveredByVisit);
  const pickRows = results.filter((r) => r.ok && r.mode === 'pick_link');
  const skippedRows = results.filter((r) => r.skippedIdempotent || r.alreadyMoved);
  const failedRows = results.filter((r) => !r.ok && !r.skippedCallList);
  const needsAttention = results.filter((r) => Boolean(r.needsAttention));
  const warnings = [...new Set(results.flatMap((r) => (Array.isArray(r.warnings) ? r.warnings : [])))];
  return {
    ok: movedRows.length > 0 || pickRows.length > 0 || skippedRows.length > 0 || Boolean(outdoorHold),
    batchKey: cleanBatchKey,
    date,
    movedCount: movedRows.length,
    pickHandoffCount: pickRows.length,
    skippedIdempotentCount: skippedRows.length,
    sentSmsCount: results.filter((r) => r.smsSent === true && !r.toldWith).length,
    deferredSmsCount: results.filter((r) => r.smsDeferred === true && !r.toldWith).length,
    callListCount: callList.length,
    failedCount: failedRows.length,
    needsAttentionCount: needsAttention.length,
    needsAttention,
    warningCount: warnings.length,
    warnings,
    outdoorHoldActive: Boolean(outdoorHold),
    outdoorHold,
    qualityDates: [...qualityDates],
    results,
    callList,
  };
}

function resolveCommitDeps(deps) {
  return {
    rainOut: deps.rainOut || RainOut,
    rebooker: deps.rebooker || SmartRebooker,
    loadStopsFn: deps.loadDayStops || loadDayStops,
    loadStopByIdFn: deps.loadStopById || defaultLoadStopById,
    loadGroupMembersFn: deps.loadGroupMembers || defaultLoadGroupMembers,
    loadReminderOffIdsFn: deps.loadReminderOffIds || loadReminderOffIds,
    saveHoldFn: deps.saveOutdoorHold || saveOutdoorHold,
    applySeriesEffectsFn: deps.applySeriesMoveEffects || null,
    syncReminderFn: deps.syncRescheduleReminder || defaultSyncRescheduleReminder,
    captureReminderGuardsFn: deps.captureReminderGuards || defaultCaptureReminderGuards,
    rearmReminderWindowsFn: deps.rearmReminderWindows || defaultRearmReminderWindows,
    sendSmsFn: deps.sendSms || sendCustomerMessage,
    buildLinkFn: deps.buildRescheduleLink || buildRescheduleLink, openLinkedJobs: deps.openLinkedJobs, labelOf: deps.labelOf,
    claimLeaseMs: Number.isFinite(deps.claimLeaseMs) && deps.claimLeaseMs > 0 ? deps.claimLeaseMs : DEFAULT_CLAIM_LEASE_MS,
  };
}

function buildRequestedMaps(moves, sendPickLinkIds) {
  const safeMoves = Array.isArray(moves) ? moves : [];
  const safePicks = Array.isArray(sendPickLinkIds) ? sendPickLinkIds : [];
  return {
    requestedIds: [...new Set([...safeMoves.map((m) => String(m.serviceId)), ...safePicks.map(String)])],
    moveById: new Map(safeMoves.map((m) => [String(m.serviceId), m])),
    pickSet: new Set(safePicks.map(String)),
  };
}

async function saveOptionalOutdoorHold({ pauseOutdoorSelfBook, isPastSourceDate = false, date, resolvedBlock, technicianId, cleanBatchKey, actorUserId, conn, todayStr, saveHoldFn }) {
  if (pauseOutdoorSelfBook !== true || isPastSourceDate) return null;
  return saveHoldFn({
    date,
    startMin: resolvedBlock.startMin,
    endMin: resolvedBlock.endMin,
    technicianId: technicianId && technicianId !== 'all' ? technicianId : null,
    batchKey: cleanBatchKey,
    actorUserId,
    conn,
    todayEt: todayStr,
  });
}

function resolveClockFn(deps, now) {
  if (typeof deps.nowFn === 'function') return deps.nowFn;
  return now ? () => now : () => new Date();
}

async function prepareCommitStopContext({
  conn, d, date, technicianId, resolvedBlock, cleanBatchKey, isPastSourceDate, existingClaimIds,
  requestedIds, moveById, pickSet, reasonCode, actorUserId, notifyCustomer, startNow, getNow, callList, qualityDates,
}) {
  const liveRows = isPastSourceDate ? [] : await d.loadStopsFn(conn, date, technicianId);
  const liveById = new Map(liveRows.map((r) => [String(r.id), r]));
  const { memberIdsByAnchor, expandedRows } = await expandGroupedReminderRows(requestedIds, liveRows, {
    conn, loadGroupMembersFn: d.loadGroupMembersFn,
  });
  const plannedMembersByAnchor = buildPlannedMembersMap(requestedIds, liveById, memberIdsByAnchor, expandedRows);
  const reminderState = await loadCommitReminderOffState(expandedRows, { conn, loadReminderOffIdsFn: d.loadReminderOffIdsFn });
  return {
    liveById, memberIdsByAnchor, plannedMembersByAnchor, reminderState, resolvedBlock, pickSet, moveById, callList, qualityDates,
    date, reasonCode, actorUserId, cleanBatchKey, notifyCustomer, now: startNow, getNow, conn,
    rainOut: d.rainOut, rebooker: d.rebooker, loadStopByIdFn: d.loadStopByIdFn, loadGroupMembersFn: d.loadGroupMembersFn,
    applySeriesEffectsFn: d.applySeriesEffectsFn, syncReminderFn: d.syncReminderFn,
    captureReminderGuardsFn: d.captureReminderGuardsFn, rearmReminderWindowsFn: d.rearmReminderWindowsFn,
    sendSmsFn: d.sendSmsFn, buildLinkFn: d.buildLinkFn,
    claimLeaseMs: d.claimLeaseMs,
    recoveryOnly: isPastSourceDate,
    existingClaimIds,
    coveredIds: new Set(), partialStragglers: new Set(),
    forecastHealth: { degraded: false },
  };
}

// Linked jobs share one text (rain-out-together.js). `hold` renews a waiting job's claim and saves on it what a retry needs to know of that text.
function tellerFor(ctx, requestedIds, d) {
  const { cleanBatchKey, conn, claimLeaseMs, getNow: readNow } = ctx;
  const hold = async ({ id, claim }, text) => {
    const saved = await updateBatchStopRecord(conn, cleanBatchKey, id, { ...parseStopClaim(claim.raw), ...text }, {
      expectedRaw: claim.raw, leaseToken: claim.leaseToken, now: readNow(), claimLeaseMs,
    });
    if (saved.updated) claim.raw = saved.raw;
    return saved.updated;
  };
  return createTeller({
    requestedIds, liveById: ctx.liveById, notifyCustomer: ctx.notifyCustomer, conn, hold, readNow,
    finish: (entry) => finishMovedStopNotification({ ...entry, ctx }),
    lost: (entry) => finalizeMovedStopClaim({ ...entry, ctx, reminderSynced: false, finishNow: readNow(), sms: { smsSent: false, smsDeferred: false, leaseLost: true, smsReason: 'lease_lost' } }),
    keyOf: (id) => batchNotificationEventKey(cleanBatchKey, id, false),
    loadLinkedFn: d.openLinkedJobs, labelFn: d.labelOf,
  });
}

/**
 * Commit a 1-tap Post-Rain Route Mover batch.
 */
async function commitBatchRainOut({
  date, technicianId = null, block = 'morning', reasonCode = 'weather_rain',
  batchKey, moves = [], sendPickLinkIds = [], notifyCustomer = true,
  pauseOutdoorSelfBook = false, actorUserId = null,
  now = null, conn = db, deps = {},
} = {}) {
  const getNow = resolveClockFn(deps, now);
  const startNow = getNow();
  const todayStr = etDateString(startNow);
  const checked = validateCommitInput({ date, reasonCode, block, batchKey, notifyCustomer, sendPickLinkIds, todayStr });
  if (checked.error) return { ok: false, reason: checked.error };
  const { resolvedBlock, cleanBatchKey, isPastSourceDate } = checked;

  const d = resolveCommitDeps(deps);
  const { requestedIds, moveById, pickSet } = buildRequestedMaps(moves, sendPickLinkIds);
  const existingClaimIds = isPastSourceDate ? await loadExistingClaimIds(conn, cleanBatchKey, requestedIds) : null;
  if (isPastSourceDate && existingClaimIds.size === 0) {
    return { ok: false, reason: 'past_date' };
  }

  const results = [];
  const callList = [];
  const qualityDates = new Set(isPastSourceDate ? [] : [date]);
  const stopCtx = await prepareCommitStopContext({
    conn, d, date, technicianId, resolvedBlock, cleanBatchKey, isPastSourceDate, existingClaimIds,
    requestedIds, moveById, pickSet, reasonCode, actorUserId, notifyCustomer, startNow, getNow, callList, qualityDates,
  });
  // Persist the outdoor self-book hold BEFORE vacating stops off the washed-out
  // route so freed hours cannot be self-booked while the batch runs or if a
  // worker is interrupted mid-batch.
  const outdoorHold = await saveOptionalOutdoorHold({
    pauseOutdoorSelfBook, isPastSourceDate, date, resolvedBlock, technicianId, cleanBatchKey, actorUserId, conn, todayStr, saveHoldFn: d.saveHoldFn,
  });
  stopCtx.teller = tellerFor(stopCtx, requestedIds, d);
  for (const id of requestedIds) results.push(...await stopCtx.teller.after(id, await commitOneStop(id, stopCtx)));

  return summarizeBatchCommit({ cleanBatchKey, date, results, callList, outdoorHold, qualityDates });
}

module.exports = {
  DEFERRED_ENTRY_POINT,
  BATCH_STOP_KEY_PREFIX,
  DEFAULT_CLAIM_LEASE_MS,
  MORNING_BLOCK,
  FULL_DAY_BLOCK,
  stopClaimKey,
  batchNotificationEventKey,
  isInsideBatchTextWindow,
  nextBatchTextReleaseET,
  previewBatchRainOut,
  commitBatchRainOut,
  replayDeferredBatchSms,
  _test: { loadDayStops, groupPhysicalStops, STOP_SELECT_COLS },
};
