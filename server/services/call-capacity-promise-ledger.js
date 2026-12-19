'use strict';

/**
 * Phase 2b: Matt's Area-Capacity View + Weekly 15-Minute Promise Ledger
 * (owner 2026-12-18 "go all", $0/mo, read-only admin-only reporting).
 *
 * Zero customer PII in returned payloads: aggregate town counts, technician
 * stop capacity (ramp-, absence-, blackout-, and co-visit-aware), and weekly
 * 15-minute promise response percentages.
 */

const defaultDb = require('../models/db');
const { etDateString, etParts, addETDays, parseETDateTime } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { zipToCity, ZIP_TO_CITY } = require('../utils/zip-to-city');
const { CITY_TO_LOCATION } = require('../config/locations');
const { applyAssignable, absentTechDays, loadTechShifts } = require('./technician-eligibility');
const { techWorkDaysLive } = require('../config/feature-gates');
const { getBlackoutDates } = require('./scheduling/blackout-dates');
const { normalizeRampMinutes } = require('./scheduling/tech-ramp');
const { ASSESSMENT_SERVICE_KEY, isAssessmentServiceType, isAssessmentVisit } = require('./assessment-booking');
const { isAlwaysFreeServiceType } = require('./no-cost-visit-types');
const { RE_SERVICE_SERVICE_KEYS } = require('./re-service');
const { excludeHeld, heldSqlGuard } = require('./visit-hold');
const { isExcludedLocality, isExcludedZip, sharedZipNeedsCity, normalizeLocality } = require('./excluded-localities');
const { applyOpenLeadPredicate } = require('./lead-statuses');
const { leadContactCompleteness } = require('../utils/lead-contact-completeness');
const { firstDeliveryEvidenceSql } = require('./self-serve-estimates');
const { DISPATCH_OWNED_PENDING_SOURCE_ACTIONS, isUnreviewedDispatchOwned } = require('./call-booking-source-actions');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
const { deliveredTexts } = require('./messaging/auto-text-holds');
const { phoneIdentitySql } = require('./sms-response-policy');
const { callStartedAtSql } = require('./sms-pending-conversations');
const { PROSPECT_OUTCOMES, STAFF_NEW_LEAD_TAGS } = require('./csr/weekly-call-outcomes');

const PROMISE_WINDOW_MS = 15 * 60 * 1000;
const IN_CALL_BOOK_SLACK_MS = 2 * 60 * 1000;
const UNBOOKED_LEAD_LOOKBACK_DAYS = 14;
const BASE_MINUTES_PER_STOP = 60;
const DEFAULT_SHIFT_START_MIN = 8 * 60;
const DEFAULT_SHIFT_END_MIN = 16 * 60; // 8 stops/day baseline -> 48 stops/6-day week
const OCCUPIED_VISIT_STATUSES = ['pending', 'confirmed', 'en_route', 'on_site', 'completed'];
const OFFER_SMS_MESSAGE_TYPES = [
  'call_booking_link_text', 'voicemail_quote_link',
  'call_route_slot_offer', 'call_price_link', 'call_address_clarify',
  'estimate_sent', 'estimate_followup',
];
const LEAD_ASSESSMENT_RE = /\bwaves\s+assessment\b|\bfree\s+(?:property\s+)?(?:assessment|consultation)\b/i;
const PAID_WDO_RE = /\bwdo\b|wood[\s-]?destroying/i;
const DEFAULT_WORK_DAYS = [1, 2, 3, 4, 5, 6];
const DAY_NAME_TO_INDEX = Object.freeze({
  sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tuesday: 2, wed: 3, wednesday: 3,
  thu: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6,
});

const SERVED_TOWN_SET = new Set(
  [...Object.values(ZIP_TO_CITY || {}), ...Object.keys(CITY_TO_LOCATION || {})]
    .map((c) => normalizeLocality(c))
    .filter((c) => c && !isExcludedLocality(c)),
);

function isAssessmentService(serviceType, serviceKey = null, catalogRow = null) {
  if (catalogRow) return isAssessmentVisit(catalogRow);
  const key = String(serviceKey || '').trim().toLowerCase();
  if (key === ASSESSMENT_SERVICE_KEY) return true;
  const text = String(serviceType || '').trim();
  if (!text || PAID_WDO_RE.test(text)) return false;
  return isAssessmentServiceType(text) || LEAD_ASSESSMENT_RE.test(text);
}

function normalizeAreaTown(city, zip) {
  const cleanZip = String(zip || '').trim().slice(0, 5);
  const rawCity = String(city || '').trim();
  if ((rawCity && isExcludedLocality(rawCity)) || (cleanZip && isExcludedZip(cleanZip))) {
    return null;
  }
  if (cleanZip && sharedZipNeedsCity(rawCity, cleanZip, { trustInferred: false })) {
    return null;
  }
  const candidate = rawCity || (cleanZip ? zipToCity(cleanZip) : '');
  if (!candidate) return null;
  const norm = normalizeLocality(candidate);
  if (isExcludedLocality(norm) || !SERVED_TOWN_SET.has(norm)) return null;
  return candidate.toLowerCase().replace(/\s+/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function parseShiftBoundsMinutes(shiftStart, shiftEnd) {
  const toMin = (hhmm) => {
    const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm || '').trim());
    return m ? (Number(m[1]) * 60 + Number(m[2])) : null;
  };
  const s = toMin(shiftStart);
  const e = toMin(shiftEnd);
  if (s == null || e == null || e <= s) return { startMin: DEFAULT_SHIFT_START_MIN, endMin: DEFAULT_SHIFT_END_MIN };
  return { startMin: s, endMin: Math.min(s + 12 * 60, Math.max(s + 2 * 60, e)) };
}

function parseWorkDays(raw) {
  if (!raw) return new Set(DEFAULT_WORK_DAYS);
  const arr = Array.isArray(raw) ? raw : (() => { try { return JSON.parse(raw); } catch { return null; } })();
  if (!Array.isArray(arr) || !arr.length) return new Set(DEFAULT_WORK_DAYS);
  const out = new Set();
  for (const item of arr) {
    if (typeof item === 'number' && item >= 0 && item <= 6) out.add(item);
    else {
      const idx = DAY_NAME_TO_INDEX[String(item || '').trim().toLowerCase()];
      if (idx !== undefined) out.add(idx);
    }
  }
  return out.size ? out : new Set(DEFAULT_WORK_DAYS);
}

function shiftStopsForDay(dateStr, { todayET, nowMinET, startMin, endMin, minutesPerStop, fullShiftStops }) {
  if (todayET && dateStr === todayET && nowMinET != null && nowMinET > startMin) {
    return Math.min(fullShiftStops, Math.floor(Math.max(0, endMin - nowMinET) / minutesPerStop));
  }
  return fullShiftStops;
}

function resolveDayShiftBounds(tech, dateStr, shiftOf) {
  if (typeof shiftOf === 'function') {
    const shift = shiftOf(tech.id, dateStr);
    if (shift && Number.isFinite(shift.startMin) && Number.isFinite(shift.endMin) && shift.endMin > shift.startMin) {
      return { startMin: shift.startMin, endMin: shift.endMin };
    }
    return { startMin: DEFAULT_SHIFT_START_MIN, endMin: DEFAULT_SHIFT_END_MIN };
  }
  return parseShiftBoundsMinutes(tech.shift_start, tech.shift_end);
}

function effectiveWorkDays(tech, opts) {
  if (opts.workDaysGated && !opts.workDaysLive) return new Set(DEFAULT_WORK_DAYS);
  return parseWorkDays(tech.work_days);
}

function nowEtContext(now) {
  if (!now) return { todayET: null, nowMinET: null };
  const parts = etParts(now);
  return { todayET: etDateString(now), nowMinET: parts.hour * 60 + parts.minute };
}

function countTechCapacityStops(tech, dates, options) {
  const opts = options || {};
  const absentDays = opts.absentDays || new Set();
  const blackoutDates = opts.blackoutDates || new Set();
  const workDays = effectiveWorkDays(tech, opts);
  const rampExtra = normalizeRampMinutes(tech.ramp_extra_minutes);
  const minutesPerStop = BASE_MINUTES_PER_STOP + rampExtra;
  const { todayET, nowMinET } = nowEtContext(opts.now);

  let workingDays = 0;
  let plannedStops = 0;
  let dailyStops = Math.max(1, Math.floor((DEFAULT_SHIFT_END_MIN - DEFAULT_SHIFT_START_MIN) / minutesPerStop));
  const dayCaps = [];
  for (const dateStr of dates) {
    if (blackoutDates.has(dateStr) || absentDays.has(`${tech.id}:${dateStr}`)) continue;
    if (!workDays.has(parseETDateTime(`${dateStr}T12:00:00`).getDay())) continue;
    const { startMin, endMin } = resolveDayShiftBounds(tech, dateStr, opts.shiftOf);
    const fullShiftStops = Math.max(1, Math.floor((endMin - startMin) / minutesPerStop));
    const planned = shiftStopsForDay(dateStr, { todayET, nowMinET, startMin, endMin, minutesPerStop, fullShiftStops });
    dailyStops = fullShiftStops;
    workingDays += 1;
    plannedStops += planned;
    dayCaps.push({ dateStr, planned });
  }
  return { workingDays, dailyStops, plannedStops, dayCaps, rampExtraMinutes: rampExtra };
}

function classifyTownPriority({ paidLeads, assessmentLeads, totalOpenStops }) {
  if (paidLeads > 0) return 'fill_paid_first';
  if (assessmentLeads > 0 && totalOpenStops > 0) return 'open_for_assessments';
  return 'route_covered';
}

function getOrCreateTown(towns, name) {
  if (!towns.has(name)) {
    towns.set(name, { town: name, bookedPaid: 0, bookedAssessments: 0, paidLeads: 0, assessmentLeads: 0 });
  }
  return towns.get(name);
}

const STOP_KIND_RANK = Object.freeze({ free: 0, assessment: 1, paid: 2 });

function isFreeNonAssessmentVisit(v) {
  if (v.is_callback === true || v.followup_included === true) return true;
  if (isAlwaysFreeServiceType(v.service_type)) return true;
  return RE_SERVICE_SERVICE_KEYS.has(v.catalog_service_key)
    || RE_SERVICE_SERVICE_KEYS.has(v.service_key_snapshot)
    || /\bre-?service\b/i.test(`${v.catalog_service_name || ''} ${v.service_type || ''}`);
}

function classifyVisitStopKind(v) {
  const catalogRow = v.catalog_service_key || v.catalog_service_name ? v : null;
  if (isAssessmentService(v.service_type, v.service_key_snapshot, catalogRow)) return 'assessment';
  if (isFreeNonAssessmentVisit(v)) return 'free';
  return 'paid';
}

// Collapse grouped same-visit co-visits (same visit_id) into one physical stop.
// Paid outranks assessment, which outranks free callbacks/re-services (never double-counted).
function collapsePhysicalStops(visits) {
  const byStop = new Map();
  for (const v of visits) {
    const key = v.visit_id ? `v:${v.visit_id}:${v.technician_id || 'u'}:${dateOnlyString(v.scheduled_date) || ''}` : `id:${v.id}`;
    const kind = classifyVisitStopKind(v);
    const prev = byStop.get(key);
    if (!prev) {
      byStop.set(key, { ...v, _stopKind: kind });
    } else if (STOP_KIND_RANK[kind] > STOP_KIND_RANK[prev._stopKind]) {
      prev._stopKind = kind;
    }
  }
  return [...byStop.values()];
}

function isCompletedToday(v, todayET) {
  return Boolean(v.status === 'completed' && todayET && dateOnlyString(v.scheduled_date) === todayET);
}

function incrementMapCount(map, key) {
  if (!key) return;
  map.set(key, (map.get(key) || 0) + 1);
}

function recordTechVisitCount(visitsByTech, remainingByTechDay, v, completedToday) {
  if (!v.technician_id) return;
  const key = String(v.technician_id);
  const cur = visitsByTech.get(key) || { paid: 0, assessments: 0 };
  if (v._stopKind === 'assessment') cur.assessments += 1;
  else if (v._stopKind === 'paid') cur.paid += 1;
  visitsByTech.set(key, cur);
  const dayKey = !completedToday ? dateOnlyString(v.scheduled_date) : null;
  if (dayKey) incrementMapCount(remainingByTechDay, `${key}:${dayKey}`);
}

function summarizeBookedVisits(visits, towns, todayET) {
  const physicalStops = collapsePhysicalStops(visits);
  const visitsByTech = new Map();
  const remainingByTechDay = new Map();
  const unassignedByDay = new Map();
  let totalPaidStops = 0;
  let totalAssessmentStops = 0;

  for (const v of physicalStops) {
    const completedToday = isCompletedToday(v, todayET);
    if (v._stopKind === 'assessment') totalAssessmentStops += 1;
    else if (v._stopKind === 'paid') totalPaidStops += 1;
    if (v.technician_id) recordTechVisitCount(visitsByTech, remainingByTechDay, v, completedToday);
    else if (!completedToday) incrementMapCount(unassignedByDay, dateOnlyString(v.scheduled_date));
    const townName = normalizeAreaTown(v.service_address_city || v.customer_city, v.service_address_zip || v.customer_zip);
    if (!townName) continue;
    const entry = getOrCreateTown(towns, townName);
    if (v._stopKind === 'assessment') entry.bookedAssessments += 1;
    else if (v._stopKind === 'paid') entry.bookedPaid += 1;
  }
  return {
    visitsByTech,
    remainingByTechDay,
    unassignedByDay,
    totalPaidStops,
    totalAssessmentStops,
    totalBookedStops: physicalStops.length,
  };
}

function tallyOpenLeadsByTown(openLeads, towns) {
  for (const lead of openLeads) {
    const townName = normalizeAreaTown(lead.city, lead.zip);
    if (!townName) continue;
    const entry = getOrCreateTown(towns, townName);
    if (isAssessmentService(lead.service_interest, lead.service_key)) entry.assessmentLeads += 1;
    else entry.paidLeads += 1;
  }
}

function sortAreaRows(towns, totalOpenStops) {
  return [...towns.values()]
    .map((a) => ({
      ...a,
      totalUnbookedLeads: a.paidLeads + a.assessmentLeads,
      priority: classifyTownPriority({ paidLeads: a.paidLeads, assessmentLeads: a.assessmentLeads, totalOpenStops }),
    }))
    .sort((a, b) => (b.paidLeads - a.paidLeads)
      || (b.assessmentLeads - a.assessmentLeads)
      || ((b.bookedPaid + b.bookedAssessments) - (a.bookedPaid + a.bookedAssessments))
      || a.town.localeCompare(b.town));
}

function sumTechDayOpenStops(techId, dayCaps, remainingByTechDay, fleetOpenByDay) {
  let openStops = 0;
  for (const { dateStr, planned } of dayCaps) {
    const dayOpen = Math.max(0, planned - (remainingByTechDay.get(`${techId}:${dateStr}`) || 0));
    openStops += dayOpen;
    fleetOpenByDay.set(dateStr, (fleetOpenByDay.get(dateStr) || 0) + dayOpen);
  }
  return openStops;
}

function buildAreaCapacityReport(input) {
  const opts = input || {};
  const techs = opts.techs || [];
  const visits = opts.visits || [];
  const openLeads = opts.openLeads || [];
  const dates = opts.dates || [];
  const towns = new Map();
  const todayET = opts.now ? etDateString(opts.now) : null;
  const {
    visitsByTech, remainingByTechDay, unassignedByDay,
    totalPaidStops, totalAssessmentStops, totalBookedStops,
  } = summarizeBookedVisits(visits, towns, todayET);

  let totalPlannedStops = 0;
  const fleetOpenByDay = new Map();
  const techSummaries = techs.map((tech) => {
    const cap = countTechCapacityStops(tech, dates, opts);
    const booked = visitsByTech.get(String(tech.id)) || { paid: 0, assessments: 0 };
    const openStops = sumTechDayOpenStops(tech.id, cap.dayCaps, remainingByTechDay, fleetOpenByDay);
    totalPlannedStops += cap.plannedStops;
    return {
      id: tech.id,
      name: tech.name,
      rampExtraMinutes: cap.rampExtraMinutes,
      workingDays: cap.workingDays,
      plannedStops: cap.plannedStops,
      bookedPaidStops: booked.paid,
      bookedAssessmentStops: booked.assessments,
      openStops,
    };
  });
  let totalOpenStops = 0;
  for (const dateStr of dates) {
    totalOpenStops += Math.max(0, (fleetOpenByDay.get(dateStr) || 0) - (unassignedByDay.get(dateStr) || 0));
  }

  tallyOpenLeadsByTown(openLeads, towns);
  const areas = sortAreaRows(towns, totalOpenStops);

  return {
    windowStartDate: dates[0] || null,
    windowEndDate: dates[dates.length - 1] || null,
    totalPlannedStops,
    totalBookedStops,
    totalPaidStops,
    totalAssessmentStops,
    totalOpenStops,
    technicians: techSummaries,
    areas,
  };
}

function collectHits(list, channel, minMs, startMs, deadlineMs, hits) {
  for (const stamp of (list || [])) {
    const t = new Date(stamp).getTime();
    if (!Number.isNaN(t) && t >= minMs && t <= deadlineMs) {
      hits.push({ channel, deltaMs: Math.max(0, t - startMs) });
    }
  }
}

function fastestResponseMs(group, { visitsByCall, unlinkedVisitsByCustomer, estimatesByCustomer, estimatesByPhone, smsByCall, smsByPhone }) {
  const startMs = new Date(group.started_at || group.created_at).getTime();
  if (Number.isNaN(startMs)) return null;
  const deadlineMs = startMs + PROMISE_WINDOW_MS;
  const phoneKey = group.caller_id_disclaimed ? '' : String(group.phone_key || '');
  const callIds = group.callIds || [group.id];
  const custIds = group.customerIds || (group.customer_id ? [group.customer_id] : []);

  const hits = [];
  for (const cid of callIds) {
    collectHits(visitsByCall.get(String(cid)), 'booked', startMs - IN_CALL_BOOK_SLACK_MS, startMs, deadlineMs, hits);
    collectHits(smsByCall?.get(String(cid)), 'offer_sms', startMs, startMs, deadlineMs, hits);
  }
  for (const custId of custIds) {
    collectHits(unlinkedVisitsByCustomer.get(String(custId)), 'booked', startMs, startMs, deadlineMs, hits);
    collectHits(estimatesByCustomer.get(String(custId)), 'quote', startMs, startMs, deadlineMs, hits);
  }
  if (phoneKey) {
    collectHits(estimatesByPhone.get(phoneKey), 'quote', startMs, startMs, deadlineMs, hits);
    collectHits(smsByPhone.get(phoneKey), 'offer_sms', startMs, startMs, deadlineMs, hits);
  }

  if (!hits.length) return null;
  hits.sort((a, b) => a.deltaMs - b.deltaMs);
  return hits[0];
}

function deduplicateCallers(calls) {
  const byCaller = new Map();
  for (const call of calls) {
    const key = call.caller_key || (call.caller_id_disclaimed ? String(call.id) : (String(call.phone_key || '') || String(call.id)));
    const prev = byCaller.get(key);
    const callTs = new Date(call.started_at || call.created_at).getTime();
    if (!prev) {
      byCaller.set(key, {
        ...call,
        _earliestTs: callTs,
        callIds: [call.id],
        customerIds: call.customer_id ? [call.customer_id] : [],
      });
      continue;
    }
    prev.callIds.push(call.id);
    if (call.customer_id && !prev.customerIds.includes(call.customer_id)) prev.customerIds.push(call.customer_id);
    if (!Number.isNaN(callTs) && (Number.isNaN(prev._earliestTs) || callTs < prev._earliestTs)) {
      prev._earliestTs = callTs;
      prev.started_at = call.started_at || call.created_at;
      prev.created_at = call.created_at;
    }
  }
  return [...byCaller.values()];
}

function isUnapprovedAiBooking(v) {
  if (!v || !DISPATCH_OWNED_PENDING_SOURCE_ACTIONS.includes(v.source_action)) return false;
  if (isUnreviewedDispatchOwned(v)) return true;
  return ['cancelled', 'skipped'].includes(String(v.status || '').toLowerCase()) && !v.customer_confirmed;
}

function buildResponseIndexes(visits, estimates, outboundSms) {
  const visitsByCall = new Map();
  const unlinkedVisitsByCustomer = new Map();
  const estimatesByCustomer = new Map();
  const estimatesByPhone = new Map();
  const smsByCall = new Map();
  const smsByPhone = new Map();
  const push = (map, key, val) => {
    if (!key || !val) return;
    const k = String(key);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(val);
  };
  for (const v of visits) {
    if (isUnapprovedAiBooking(v)) continue;
    const bookedAt = v.booked_at || v.created_at;
    if (v.source_call_log_id) push(visitsByCall, v.source_call_log_id, bookedAt);
    else push(unlinkedVisitsByCustomer, v.customer_id, bookedAt);
  }
  for (const e of estimates) {
    const deliveredAt = e.delivered_at || e.sent_at;
    push(estimatesByCustomer, e.customer_id, deliveredAt);
    push(estimatesByPhone, e.phone_key, deliveredAt);
  }
  for (const s of outboundSms) {
    if (s.call_log_id) push(smsByCall, s.call_log_id, s.created_at);
    push(smsByPhone, s.phone_key, s.created_at);
  }
  return { visitsByCall, unlinkedVisitsByCustomer, estimatesByCustomer, estimatesByPhone, smsByCall, smsByPhone };
}

function medianRounded(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const raw = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Math.round(raw * 10) / 10;
}

function computeWeeklyPromiseLedger({ calls = [], visits = [], estimates = [], outboundSms = [], fromDate, toDate, now = null }) {
  const indexes = buildResponseIndexes(visits, estimates, outboundSms);
  const uniqueCallers = deduplicateCallers(calls);
  const nowMs = now ? new Date(now).getTime() : null;
  const counts = { booked: 0, quote: 0, offer_sms: 0, pending: 0 };
  const responseMinutes = [];

  for (const call of uniqueCallers) {
    const hit = fastestResponseMs(call, indexes);
    if (hit) {
      responseMinutes.push(hit.deltaMs / 60000);
      counts[hit.channel] += 1;
    } else if (nowMs != null) {
      const startMs = new Date(call.started_at || call.created_at).getTime();
      if (!Number.isNaN(startMs) && (nowMs - startMs) < PROMISE_WINDOW_MS) counts.pending += 1;
    }
  }

  const totalQualifiedLeads = uniqueCallers.length;
  const settledLeads = Math.max(0, totalQualifiedLeads - counts.pending);
  const promisedWithin15m = counts.booked + counts.quote + counts.offer_sms;
  return {
    fromDate,
    toDate,
    totalQualifiedLeads,
    pendingWithin15m: counts.pending,
    promisedWithin15m,
    promisePct: settledLeads > 0 ? Math.round((promisedWithin15m / settledLeads) * 100) : null,
    bookedWithin15m: counts.booked,
    quoteSentWithin15m: counts.quote,
    offerSmsWithin15m: counts.offer_sms,
    missedPromise: Math.max(0, settledLeads - promisedWithin15m),
    medianMinutes: medianRounded(responseMinutes),
  };
}

async function loadAreaCapacityInputs(db, now, days) {
  const dates = Array.from({ length: days }, (_, i) => etDateString(addETDays(now, i)));
  const startDate = dates[0];
  const endDate = dates[dates.length - 1];
  const leadCutoff = new Date(now.getTime() - UNBOOKED_LEAD_LOOKBACK_DAYS * 86400 * 1000);

  const techs = await applyAssignable(db('technicians'))
    .orderBy('name', 'asc')
    .select('id', 'name', 'work_days', 'shift_start', 'shift_end', 'ramp_extra_minutes');
  const techIds = techs.map((t) => t.id);

  const [visits, rawOpenLeads, absentDays, blackoutDates, shiftOf] = await Promise.all([
    excludeHeld(db('scheduled_services as ss'), 'ss')
      .leftJoin('customers as c', 'c.id', 'ss.customer_id')
      .leftJoin('services as s', 's.id', 'ss.service_id')
      .where('ss.scheduled_date', '>=', startDate)
      .where('ss.scheduled_date', '<=', endDate)
      .whereIn('ss.status', OCCUPIED_VISIT_STATUSES)
      .where((q) => q.whereNotNull('ss.customer_id').orWhereNull('ss.reservation_expires_at').orWhereRaw('ss.reservation_expires_at > NOW()'))
      .select(
        'ss.id', 'ss.visit_id', 'ss.status', 'ss.scheduled_date',
        'ss.technician_id', 'ss.service_type', 'ss.service_key_snapshot',
        'ss.is_callback', 'ss.followup_included',
        's.service_key as catalog_service_key', 's.name as catalog_service_name',
        'ss.service_address_city', 'ss.service_address_zip',
        'c.city as customer_city', 'c.zip as customer_zip',
      ),
    applyOpenLeadPredicate(db('leads as l'))
      .whereNull('l.deleted_at')
      .where('l.is_qualified', true)
      .where('l.created_at', '>=', leadCutoff)
      .whereRaw(`NOT EXISTS (
        SELECT 1 FROM scheduled_services ss
        WHERE ss.customer_id = l.customer_id AND l.customer_id IS NOT NULL
          AND ss.status IN ('pending', 'confirmed', 'en_route', 'on_site')
          AND (ss.customer_id IS NOT NULL OR ss.reservation_expires_at IS NULL OR ss.reservation_expires_at > NOW())
          ${heldSqlGuard('ss')}
      )`)
      .select(
        'l.id', 'l.city', 'l.zip', 'l.service_interest', 'l.service_key',
        'l.is_qualified', 'l.disqualification_reason', 'l.first_name', 'l.last_name',
        'l.address', 'l.email', 'l.deleted_at',
      ),
    techIds.length ? absentTechDays(db, { dateFrom: startDate, dateTo: endDate, technicianIds: techIds }) : Promise.resolve(new Set()),
    getBlackoutDates(startDate, endDate, db, { strict: false }),
    techIds.length ? loadTechShifts(db, { technicianIds: techIds, now }) : Promise.resolve(() => null),
  ]);
  const openLeads = (rawOpenLeads || []).filter(isQualifiedLeadRow);
  return { techs, visits, openLeads, dates, absentDays, blackoutDates, shiftOf, workDaysGated: true, workDaysLive: techWorkDaysLive(), now };
}

function isQualifiedLeadRow(lead) {
  if (!lead || lead.deleted_at || lead.is_qualified !== true) return false;
  if (String(lead.disqualification_reason || '').trim()) return false;
  return leadContactCompleteness({
    first_name: lead.first_name,
    last_name: lead.last_name,
    service_address: lead.address,
    email: lead.email,
  }).complete;
}

function filterQualifiedLeadCalls(calls, leads) {
  const allById = new Map();
  const allBySid = new Map();
  const qualified = [];
  for (const lead of (leads || [])) {
    if (lead && lead.id) allById.set(String(lead.id), lead);
    if (lead && lead.twilio_call_sid) allBySid.set(String(lead.twilio_call_sid), lead);
    if (isQualifiedLeadRow(lead)) qualified.push(lead);
  }
  const byCust = new Set(qualified.map((l) => l.customer_id && String(l.customer_id)).filter(Boolean));
  const byPhone = new Set(qualified.map((l) => l.phone_key).filter(Boolean));
  return calls.filter((c) => {
    if (c.stamped_lead_id && allById.has(String(c.stamped_lead_id))) {
      return isQualifiedLeadRow(allById.get(String(c.stamped_lead_id)));
    }
    if (c.twilio_call_sid && allBySid.has(String(c.twilio_call_sid))) {
      return isQualifiedLeadRow(allBySid.get(String(c.twilio_call_sid)));
    }
    return Boolean(
      (c.customer_id && byCust.has(String(c.customer_id)))
      || (!c.caller_id_disclaimed && c.phone_key && byPhone.has(String(c.phone_key))),
    );
  });
}

async function loadQualifiedLeadCandidates(db, candidateCalls) {
  if (!candidateCalls.length) return [];
  const leadIds = [...new Set(candidateCalls.map((c) => c.stamped_lead_id).filter(Boolean))];
  const callSids = [...new Set(candidateCalls.map((c) => c.twilio_call_sid).filter(Boolean))];
  const custIds = [...new Set(candidateCalls.map((c) => c.customer_id).filter(Boolean))];
  const phones = [...new Set(candidateCalls.map((c) => (!c.caller_id_disclaimed ? c.phone_key : null)).filter(Boolean))];
  if (!leadIds.length && !callSids.length && !custIds.length && !phones.length) return [];

  const leads = await db('leads')
    .whereNull('deleted_at')
    .where((q) => {
      if (leadIds.length) q.orWhereIn('id', leadIds);
      if (callSids.length) q.orWhereIn('twilio_call_sid', callSids);
      if (custIds.length) q.orWhereIn('customer_id', custIds);
      if (phones.length) q.orWhereRaw(`${phoneIdentitySql('phone')} = ANY(?)`, [phones]);
    })
    .select(
      'id', 'twilio_call_sid', 'customer_id', 'is_qualified', 'disqualification_reason',
      'first_name', 'last_name', 'address', 'email', 'deleted_at',
      db.raw(`${phoneIdentitySql('phone')} AS phone_key`),
    );
  return filterQualifiedLeadCalls(candidateCalls, leads);
}

async function loadPromiseLedgerInputs(db, now, days) {
  const toDate = etDateString(now);
  const fromDate = etDateString(addETDays(now, 1 - days));
  const from = parseETDateTime(`${fromDate}T00:00:00`);
  const to = now;
  const startedSql = callStartedAtSql('cl');
  const ph = (list) => list.map(() => '?').join(', ');
  const noSpamSql = "cl.processing_status IS DISTINCT FROM 'spam' AND cl.metadata #> '{callback_verdict,spam}' IS DISTINCT FROM 'true'::jsonb";
  const disclaimedSql = "cl.v2_extraction_status = 'valid' AND cl.ai_extraction_enriched #> '{caller,caller_id_disclaimed}' = 'true'::jsonb";
  const callerKeySql = `CASE WHEN ${disclaimedSql} THEN cl.id::text ELSE COALESCE(NULLIF(${phoneIdentitySql('cl.from_phone')}, ''), cl.id::text) END`;

  const rawCalls = await whereNotSandboxCall(db('call_log as cl'), 'cl.source')
    .whereRaw("cl.direction LIKE 'inbound%'")
    .whereRaw(
      `(cl.disposition IN (${ph(STAFF_NEW_LEAD_TAGS)}) OR (cl.v2_extraction_status = 'valid' AND cl.ai_extraction_enriched->>'call_nature' = 'new_lead' AND ${noSpamSql} AND (cl.disposition IS NULL OR cl.disposition IN (${ph(PROSPECT_OUTCOMES)}))))`,
      [...STAFF_NEW_LEAD_TAGS, ...PROSPECT_OUTCOMES],
    )
    .where('cl.created_at', '>=', from)
    .whereRaw(`${startedSql} >= ?`, [from])
    .whereRaw(`${startedSql} <= ?`, [to])
    .select(
      'cl.id', 'cl.twilio_call_sid', 'cl.customer_id', 'cl.created_at',
      db.raw("cl.metadata->>'lead_id' AS stamped_lead_id"),
      db.raw(`${startedSql} AS started_at`),
      db.raw(`CASE WHEN ${disclaimedSql} THEN NULL ELSE ${phoneIdentitySql('cl.from_phone')} END AS phone_key`),
      db.raw(`(${disclaimedSql}) AS caller_id_disclaimed`),
      db.raw(`${callerKeySql} AS caller_key`),
    );

  const calls = await loadQualifiedLeadCandidates(db, rawCalls);
  if (!calls.length) return { calls: [], visits: [], estimates: [], outboundSms: [], fromDate, toDate, now };

  const callIds = calls.map((c) => c.id);
  const custIds = [...new Set(calls.map((c) => c.customer_id).filter(Boolean))];
  const phones = [...new Set(calls.map((c) => c.phone_key).filter(Boolean))];
  const windowEnd = new Date(to.getTime() + PROMISE_WINDOW_MS);

  const quoteDeliveredSql = firstDeliveryEvidenceSql('e');
  const dispatchOwnedListSql = DISPATCH_OWNED_PENDING_SOURCE_ACTIONS.map((a) => `'${a}'`).join(', ');
  const bookedAtSql = `CASE
    WHEN ss.source_action IN (${dispatchOwnedListSql}) THEN COALESCE(ss.confirmed_at, ss.field_confirmed_at, ss.created_at)
    WHEN ss.source_estimate_id IS NOT NULL AND se.accepted_at IS NOT NULL THEN se.accepted_at
    ELSE ss.created_at
  END`;
  const smsCallIdSql = "COALESCE(metadata->>'call_log_id', metadata->>'callLogId')";
  const callIdTexts = callIds.map(String);

  const [visits, estimates, outboundSms] = await Promise.all([
    db('scheduled_services as ss')
      .leftJoin('estimates as se', 'se.id', 'ss.source_estimate_id')
      .whereNotNull('ss.customer_id')
      .whereNull('ss.reservation_expires_at')
      .whereRaw(`${bookedAtSql} >= ? AND ${bookedAtSql} <= ?`, [new Date(from.getTime() - IN_CALL_BOOK_SLACK_MS), windowEnd])
      .where((q) => {
        q.whereIn('ss.source_call_log_id', callIds);
        if (custIds.length) q.orWhere((u) => u.whereNull('ss.source_call_log_id').whereIn('ss.customer_id', custIds));
      })
      .select('ss.source_call_log_id', 'ss.customer_id', 'ss.created_at', 'ss.source_action', 'ss.status', 'ss.customer_confirmed', db.raw(`${bookedAtSql} AS booked_at`)),
    db('estimates as e')
      .whereRaw(`${quoteDeliveredSql} >= ? AND ${quoteDeliveredSql} <= ?`, [from, windowEnd])
      .where((q) => {
        if (custIds.length) q.whereIn('e.customer_id', custIds);
        if (phones.length) q.orWhereRaw(`${phoneIdentitySql('e.customer_phone')} = ANY(?)`, [phones]);
      })
      .select('e.customer_id', 'e.sent_at', db.raw(`${quoteDeliveredSql} AS delivered_at`), db.raw(`${phoneIdentitySql('e.customer_phone')} AS phone_key`)),
    (phones.length || callIdTexts.length)
      ? deliveredTexts(db)
        .where({ direction: 'outbound' })
        .whereIn('message_type', OFFER_SMS_MESSAGE_TYPES)
        .where('created_at', '>=', from)
        .where('created_at', '<=', windowEnd)
        .where((q) => { q.whereRaw(`${smsCallIdSql} = ANY(?)`, [callIdTexts]); if (phones.length) q.orWhereRaw(`${phoneIdentitySql('to_phone')} = ANY(?)`, [phones]); })
        .select('created_at', db.raw(`${smsCallIdSql} AS call_log_id`), db.raw(`${phoneIdentitySql('to_phone')} AS phone_key`))
      : Promise.resolve([]),
  ]);

  return { calls, visits, estimates, outboundSms, fromDate, toDate, now };
}

async function loadCallCapacityPromiseLedger({ db = defaultDb, now = new Date(), days = 7 } = {}) {
  const safeDays = Math.min(14, Math.max(1, Math.floor(Number(days) || 7)));
  const [capInputs, ledgerInputs] = await Promise.all([
    loadAreaCapacityInputs(db, now, safeDays),
    loadPromiseLedgerInputs(db, now, safeDays),
  ]);
  return {
    generatedAt: now.toISOString(),
    days: safeDays,
    areaCapacity: buildAreaCapacityReport(capInputs),
    promiseLedger: computeWeeklyPromiseLedger(ledgerInputs),
  };
}

module.exports = {
  PROMISE_WINDOW_MS,
  OFFER_SMS_MESSAGE_TYPES,
  isQualifiedLeadRow,
  filterQualifiedLeadCalls,
  isAssessmentService,
  normalizeAreaTown,
  classifyTownPriority,
  countTechCapacityStops,
  collapsePhysicalStops,
  buildAreaCapacityReport,
  computeWeeklyPromiseLedger,
  loadCallCapacityPromiseLedger,
};
