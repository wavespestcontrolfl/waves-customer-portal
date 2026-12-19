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
const { zipToCity, ZIP_TO_CITY } = require('../utils/zip-to-city');
const { CITY_TO_LOCATION } = require('../config/locations');
const { applyAssignable, absentTechDays, loadTechShifts } = require('./technician-eligibility');
const { techWorkDaysLive } = require('../config/feature-gates');
const { getBlackoutDates } = require('./scheduling/blackout-dates');
const { normalizeRampMinutes } = require('./scheduling/tech-ramp');
const { ASSESSMENT_SERVICE_KEY, isAssessmentServiceType, isAssessmentVisit } = require('./assessment-booking');
const { isExcludedLocality, isExcludedZip, sharedZipNeedsCity, normalizeLocality } = require('./excluded-localities');
const { applyOpenLeadPredicate } = require('./lead-statuses');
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
  'call_booking_link', 'call_route_slot_offer', 'call_price_link', 'call_address_clarify',
  'call_missed_instant_sms', 'missed_call_text_back', 'voicemail_lead_sms', 'lead_auto_reply',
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
  for (const dateStr of dates) {
    if (blackoutDates.has(dateStr) || absentDays.has(`${tech.id}:${dateStr}`)) continue;
    if (!workDays.has(parseETDateTime(`${dateStr}T12:00:00`).getDay())) continue;
    const { startMin, endMin } = resolveDayShiftBounds(tech, dateStr, opts.shiftOf);
    const fullShiftStops = Math.max(1, Math.floor((endMin - startMin) / minutesPerStop));
    dailyStops = fullShiftStops;
    workingDays += 1;
    plannedStops += shiftStopsForDay(dateStr, { todayET, nowMinET, startMin, endMin, minutesPerStop, fullShiftStops });
  }
  return { workingDays, dailyStops, plannedStops, rampExtraMinutes: rampExtra };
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

// Collapse grouped same-visit co-visits (same visit_id) into one physical stop.
// If any row in the physical stop is paid, the physical stop counts as paid (never double-counted).
function collapsePhysicalStops(visits) {
  const byStop = new Map();
  for (const v of visits) {
    const key = v.visit_id ? `v:${v.visit_id}` : `id:${v.id}`;
    const isAssess = isAssessmentService(v.service_type, v.service_key_snapshot, v.catalog_service_key || v.catalog_service_name ? v : null);
    const prev = byStop.get(key);
    if (!prev) {
      byStop.set(key, { ...v, _isAssessment: isAssess });
    } else if (!isAssess) {
      prev._isAssessment = false;
    }
  }
  return [...byStop.values()];
}

function recordTechVisitCount(visitsByTech, v, todayET) {
  if (!v.technician_id) return;
  const key = String(v.technician_id);
  const cur = visitsByTech.get(key) || { paid: 0, assessments: 0, remainingBooked: 0 };
  if (v._isAssessment) cur.assessments += 1;
  else cur.paid += 1;
  const completedToday = v.status === 'completed' && todayET && String(v.scheduled_date || '').slice(0, 10) === todayET;
  if (!completedToday) cur.remainingBooked += 1;
  visitsByTech.set(key, cur);
}

function summarizeBookedVisits(visits, towns, todayET) {
  const physicalStops = collapsePhysicalStops(visits);
  const visitsByTech = new Map();
  let totalPaidStops = 0;
  let totalAssessmentStops = 0;

  for (const v of physicalStops) {
    if (v._isAssessment) totalAssessmentStops += 1;
    else totalPaidStops += 1;
    recordTechVisitCount(visitsByTech, v, todayET);
    const townName = normalizeAreaTown(v.service_address_city || v.customer_city, v.service_address_zip || v.customer_zip);
    if (!townName) continue;
    const entry = getOrCreateTown(towns, townName);
    if (v._isAssessment) entry.bookedAssessments += 1;
    else entry.bookedPaid += 1;
  }
  return { visitsByTech, totalPaidStops, totalAssessmentStops, totalBookedStops: totalPaidStops + totalAssessmentStops };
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

function buildAreaCapacityReport(input) {
  const opts = input || {};
  const techs = opts.techs || [];
  const visits = opts.visits || [];
  const openLeads = opts.openLeads || [];
  const dates = opts.dates || [];
  const towns = new Map();
  const todayET = opts.now ? etDateString(opts.now) : null;
  const { visitsByTech, totalPaidStops, totalAssessmentStops, totalBookedStops } = summarizeBookedVisits(visits, towns, todayET);

  let totalPlannedStops = 0;
  let totalOpenStops = 0;
  const techSummaries = techs.map((tech) => {
    const cap = countTechCapacityStops(tech, dates, opts);
    const booked = visitsByTech.get(String(tech.id)) || { paid: 0, assessments: 0, remainingBooked: 0 };
    const openStops = Math.max(0, cap.plannedStops - booked.remainingBooked);
    totalPlannedStops += cap.plannedStops;
    totalOpenStops += openStops;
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

function fastestResponseMs(call, { visitsByCall, unlinkedVisitsByCustomer, estimatesByCustomer, estimatesByPhone, smsByPhone }) {
  const startMs = new Date(call.started_at || call.created_at).getTime();
  if (Number.isNaN(startMs)) return null;
  const deadlineMs = startMs + PROMISE_WINDOW_MS;
  const phoneKey = String(call.phone_key || '');
  const custKey = call.customer_id ? String(call.customer_id) : null;

  const hits = [];
  const check = (list, channel, minMs) => {
    for (const stamp of (list || [])) {
      const t = new Date(stamp).getTime();
      if (!Number.isNaN(t) && t >= minMs && t <= deadlineMs) {
        hits.push({ channel, deltaMs: Math.max(0, t - startMs) });
      }
    }
  };
  // Direct attribution allows 2m slack for in-call live bookings; customer fallback requires unlinked visit AFTER call start.
  check(visitsByCall.get(String(call.id)), 'booked', startMs - IN_CALL_BOOK_SLACK_MS);
  if (custKey) check(unlinkedVisitsByCustomer.get(custKey), 'booked', startMs);
  if (custKey) check(estimatesByCustomer.get(custKey), 'quote', startMs);
  if (phoneKey) check(estimatesByPhone.get(phoneKey), 'quote', startMs);
  if (phoneKey) check(smsByPhone.get(phoneKey), 'offer_sms', startMs);

  if (!hits.length) return null;
  hits.sort((a, b) => a.deltaMs - b.deltaMs);
  return hits[0];
}

function deduplicateCallers(calls) {
  const byCaller = new Map();
  for (const call of calls) {
    const key = call.caller_key || (call.caller_id_disclaimed ? String(call.id) : (String(call.phone_key || '') || String(call.id)));
    const prev = byCaller.get(key);
    if (!prev || new Date(call.started_at || call.created_at) < new Date(prev.started_at || prev.created_at)) {
      byCaller.set(key, call);
    }
  }
  return [...byCaller.values()];
}

function buildResponseIndexes(visits, estimates, outboundSms) {
  const visitsByCall = new Map();
  const unlinkedVisitsByCustomer = new Map();
  const estimatesByCustomer = new Map();
  const estimatesByPhone = new Map();
  const smsByPhone = new Map();
  const push = (map, key, val) => {
    if (!key || !val) return;
    const k = String(key);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(val);
  };
  for (const v of visits) {
    if (v.source_call_log_id) push(visitsByCall, v.source_call_log_id, v.created_at);
    else push(unlinkedVisitsByCustomer, v.customer_id, v.created_at);
  }
  for (const e of estimates) {
    push(estimatesByCustomer, e.customer_id, e.sent_at);
    push(estimatesByPhone, e.phone_key, e.sent_at);
  }
  for (const s of outboundSms) push(smsByPhone, s.phone_key, s.created_at);
  return { visitsByCall, unlinkedVisitsByCustomer, estimatesByCustomer, estimatesByPhone, smsByPhone };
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

  const [visits, openLeads, absentDays, blackoutDates, shiftOf] = await Promise.all([
    db('scheduled_services as ss')
      .leftJoin('customers as c', 'c.id', 'ss.customer_id')
      .leftJoin('services as s', 's.id', 'ss.service_id')
      .where('ss.scheduled_date', '>=', startDate)
      .where('ss.scheduled_date', '<=', endDate)
      .whereIn('ss.status', OCCUPIED_VISIT_STATUSES)
      .select(
        'ss.id', 'ss.visit_id', 'ss.status', 'ss.scheduled_date',
        'ss.technician_id', 'ss.service_type', 'ss.service_key_snapshot',
        's.service_key as catalog_service_key', 's.name as catalog_service_name',
        'ss.service_address_city', 'ss.service_address_zip',
        'c.city as customer_city', 'c.zip as customer_zip',
      ),
    applyOpenLeadPredicate(db('leads as l'))
      .whereNull('l.deleted_at')
      .whereRaw('l.is_qualified IS NOT FALSE')
      .where('l.created_at', '>=', leadCutoff)
      .whereRaw(`NOT EXISTS (
        SELECT 1 FROM scheduled_services ss
        WHERE ss.customer_id = l.customer_id AND l.customer_id IS NOT NULL
          AND ss.status IN ('pending', 'confirmed', 'en_route', 'on_site')
      )`)
      .select('l.id', 'l.city', 'l.zip', 'l.service_interest', 'l.service_key'),
    techIds.length ? absentTechDays(db, { dateFrom: startDate, dateTo: endDate, technicianIds: techIds }) : Promise.resolve(new Set()),
    getBlackoutDates(startDate, endDate, db, { strict: false }),
    techIds.length ? loadTechShifts(db, { technicianIds: techIds, now }) : Promise.resolve(() => null),
  ]);
  return { techs, visits, openLeads, dates, absentDays, blackoutDates, shiftOf, workDaysGated: true, workDaysLive: techWorkDaysLive(), now };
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

  const calls = await whereNotSandboxCall(db('call_log as cl'), 'cl.source')
    .whereRaw("cl.direction LIKE 'inbound%'")
    .whereRaw(
      `(cl.disposition IN (${ph(STAFF_NEW_LEAD_TAGS)}) OR (cl.v2_extraction_status = 'valid' AND cl.ai_extraction_enriched->>'call_nature' = 'new_lead' AND ${noSpamSql} AND (cl.disposition IS NULL OR cl.disposition IN (${ph(PROSPECT_OUTCOMES)}))))`,
      [...STAFF_NEW_LEAD_TAGS, ...PROSPECT_OUTCOMES],
    )
    .where('cl.created_at', '>=', from)
    .whereRaw(`${startedSql} >= ?`, [from])
    .whereRaw(`${startedSql} <= ?`, [to])
    .select(
      'cl.id', 'cl.customer_id', 'cl.created_at',
      db.raw(`${startedSql} AS started_at`),
      db.raw(`${phoneIdentitySql('cl.from_phone')} AS phone_key`),
      db.raw(`${callerKeySql} AS caller_key`),
    );

  if (!calls.length) return { calls: [], visits: [], estimates: [], outboundSms: [], fromDate, toDate, now };

  const callIds = calls.map((c) => c.id);
  const custIds = [...new Set(calls.map((c) => c.customer_id).filter(Boolean))];
  const phones = [...new Set(calls.map((c) => c.phone_key).filter(Boolean))];
  const windowEnd = new Date(to.getTime() + PROMISE_WINDOW_MS);

  const [visits, estimates, outboundSms] = await Promise.all([
    db('scheduled_services')
      .where('created_at', '>=', new Date(from.getTime() - IN_CALL_BOOK_SLACK_MS))
      .where('created_at', '<=', windowEnd)
      .where((q) => {
        q.whereIn('source_call_log_id', callIds);
        if (custIds.length) q.orWhere((u) => u.whereNull('source_call_log_id').whereIn('customer_id', custIds));
      })
      .select('source_call_log_id', 'customer_id', 'created_at'),
    db('estimates')
      .whereNotNull('sent_at')
      .where('sent_at', '>=', from)
      .where('sent_at', '<=', windowEnd)
      .where((q) => {
        if (custIds.length) q.whereIn('customer_id', custIds);
        if (phones.length) q.orWhereRaw(`${phoneIdentitySql('customer_phone')} = ANY(?)`, [phones]);
      })
      .select('customer_id', 'sent_at', db.raw(`${phoneIdentitySql('customer_phone')} AS phone_key`)),
    phones.length
      ? deliveredTexts(db)
        .where({ direction: 'outbound' })
        .whereIn('message_type', OFFER_SMS_MESSAGE_TYPES)
        .where('created_at', '>=', from)
        .where('created_at', '<=', windowEnd)
        .whereRaw(`${phoneIdentitySql('to_phone')} = ANY(?)`, [phones])
        .select('created_at', db.raw(`${phoneIdentitySql('to_phone')} AS phone_key`))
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
  isAssessmentService,
  normalizeAreaTown,
  classifyTownPriority,
  countTechCapacityStops,
  collapsePhysicalStops,
  buildAreaCapacityReport,
  computeWeeklyPromiseLedger,
  loadCallCapacityPromiseLedger,
};
