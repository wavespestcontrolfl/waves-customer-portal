'use strict';

/**
 * Phase 2b: Matt's Area-Capacity View + Weekly 15-Minute Promise Ledger
 * (owner 2026-12-18 "go all", $0/mo, read-only admin-only reporting).
 *
 * Zero customer PII in returned payloads: aggregate town counts, technician
 * stop capacity (ramp-aware), and weekly 15-minute promise response percentages.
 */

const defaultDb = require('../models/db');
const { etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');
const { zipToCity } = require('../utils/zip-to-city');
const { applyAssignable } = require('./technician-eligibility');
const { normalizeRampMinutes } = require('./scheduling/tech-ramp');
const { isExcludedLocality, isExcludedZip } = require('./excluded-localities');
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
const DEFAULT_SHIFT_MINUTES = 8 * 60; // 8 stops/day baseline -> 48 stops/6-day week
const LIVE_VISIT_STATUSES = ['pending', 'confirmed', 'en_route', 'on_site'];
const ASSESSMENT_RE = /\b(?:assessment|inspection|consultation|waves\s+assessment|free\s+estimate)\b/i;
const DEFAULT_WORK_DAYS = [1, 2, 3, 4, 5, 6]; // Mon-Sat baseline; Sundays count when in work_days or booked
const DAY_NAME_TO_INDEX = Object.freeze({
  sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tuesday: 2, wed: 3, wednesday: 3,
  thu: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6,
});

function isAssessmentService(serviceType, serviceKey = null, serviceCategory = null) {
  const key = String(serviceKey || '').toLowerCase();
  const cat = String(serviceCategory || '').toLowerCase();
  if (key.includes('assessment') || key.includes('inspection') || cat === 'inspection') return true;
  return ASSESSMENT_RE.test(String(serviceType || ''));
}

function normalizeAreaTown(city, zip) {
  const cleanZip = String(zip || '').trim().slice(0, 5);
  const rawCity = String(city || '').trim();
  const inferred = !rawCity && cleanZip ? zipToCity(cleanZip) : null;
  const candidate = rawCity || inferred || '';
  if (!candidate && !cleanZip) return null;
  if ((candidate && isExcludedLocality(candidate)) || (cleanZip && isExcludedZip(cleanZip))) {
    return null;
  }
  if (!candidate) return null;
  return candidate
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function parseShiftMinutes(shiftStart, shiftEnd) {
  const toMin = (hhmm) => {
    const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm || '').trim());
    return m ? (Number(m[1]) * 60 + Number(m[2])) : null;
  };
  const s = toMin(shiftStart);
  const e = toMin(shiftEnd);
  if (s == null || e == null || e <= s) return DEFAULT_SHIFT_MINUTES;
  return Math.min(12 * 60, Math.max(2 * 60, e - s));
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

function countTechCapacityStops(tech, dates) {
  const workDays = parseWorkDays(tech.work_days);
  const shiftMin = parseShiftMinutes(tech.shift_start, tech.shift_end);
  const rampExtra = normalizeRampMinutes(tech.ramp_extra_minutes);
  const minutesPerStop = BASE_MINUTES_PER_STOP + rampExtra;
  const dailyStops = Math.max(1, Math.floor(shiftMin / minutesPerStop));
  let workingDays = 0;
  for (const dateStr of dates) {
    const dow = parseETDateTime(`${dateStr}T12:00:00`).getDay();
    if (workDays.has(dow)) workingDays += 1;
  }
  return { workingDays, dailyStops, plannedStops: workingDays * dailyStops, rampExtraMinutes: rampExtra };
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

function summarizeBookedVisits(visits, towns) {
  const visitsByTech = new Map();
  let totalPaidStops = 0;
  let totalAssessmentStops = 0;
  for (const v of visits) {
    const isAssess = isAssessmentService(v.service_type, v.service_key_snapshot, v.service_category_snapshot);
    if (isAssess) totalAssessmentStops += 1;
    else totalPaidStops += 1;

    if (v.technician_id) {
      const key = String(v.technician_id);
      const cur = visitsByTech.get(key) || { paid: 0, assessments: 0 };
      if (isAssess) cur.assessments += 1;
      else cur.paid += 1;
      visitsByTech.set(key, cur);
    }

    const townName = normalizeAreaTown(v.service_address_city || v.customer_city, v.service_address_zip || v.customer_zip);
    if (townName) {
      const entry = getOrCreateTown(towns, townName);
      if (isAssess) entry.bookedAssessments += 1;
      else entry.bookedPaid += 1;
    }
  }
  return { visitsByTech, totalPaidStops, totalAssessmentStops, totalBookedStops: totalPaidStops + totalAssessmentStops };
}

function buildAreaCapacityReport({ techs = [], visits = [], openLeads = [], dates = [] }) {
  const towns = new Map();
  const { visitsByTech, totalPaidStops, totalAssessmentStops, totalBookedStops } = summarizeBookedVisits(visits, towns);

  let totalPlannedStops = 0;
  const techSummaries = techs.map((tech) => {
    const cap = countTechCapacityStops(tech, dates);
    const booked = visitsByTech.get(String(tech.id)) || { paid: 0, assessments: 0 };
    totalPlannedStops += cap.plannedStops;
    return {
      id: tech.id,
      name: tech.name,
      rampExtraMinutes: cap.rampExtraMinutes,
      workingDays: cap.workingDays,
      plannedStops: cap.plannedStops,
      bookedPaidStops: booked.paid,
      bookedAssessmentStops: booked.assessments,
      openStops: Math.max(0, cap.plannedStops - (booked.paid + booked.assessments)),
    };
  });

  for (const lead of openLeads) {
    const townName = normalizeAreaTown(lead.city, lead.zip);
    if (!townName) continue;
    const entry = getOrCreateTown(towns, townName);
    if (isAssessmentService(lead.service_interest, lead.service_key)) entry.assessmentLeads += 1;
    else entry.paidLeads += 1;
  }

  const totalOpenStops = Math.max(0, totalPlannedStops - totalBookedStops);
  const areas = [...towns.values()]
    .map((a) => ({
      ...a,
      totalUnbookedLeads: a.paidLeads + a.assessmentLeads,
      priority: classifyTownPriority({ paidLeads: a.paidLeads, assessmentLeads: a.assessmentLeads, totalOpenStops }),
    }))
    .sort((a, b) => (b.paidLeads - a.paidLeads)
      || (b.assessmentLeads - a.assessmentLeads)
      || ((b.bookedPaid + b.bookedAssessments) - (a.bookedPaid + a.bookedAssessments))
      || a.town.localeCompare(b.town));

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

function fastestResponseMs(call, { visitsByCall, visitsByCustomer, estimatesByCustomer, estimatesByPhone, smsByPhone }) {
  const startMs = new Date(call.started_at || call.created_at).getTime();
  if (Number.isNaN(startMs)) return null;
  const minBookMs = startMs - IN_CALL_BOOK_SLACK_MS;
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
  check(visitsByCall.get(String(call.id)), 'booked', minBookMs);
  if (custKey) check(visitsByCustomer.get(custKey), 'booked', minBookMs);
  if (custKey) check(estimatesByCustomer.get(custKey), 'quote', startMs);
  if (phoneKey) check(estimatesByPhone.get(phoneKey), 'quote', startMs);
  if (phoneKey) check(smsByPhone.get(phoneKey), 'offer_sms', startMs);

  if (!hits.length) return null;
  hits.sort((a, b) => a.deltaMs - b.deltaMs);
  return hits[0];
}

function computeWeeklyPromiseLedger({ calls = [], visits = [], estimates = [], outboundSms = [], fromDate, toDate }) {
  const visitsByCall = new Map();
  const visitsByCustomer = new Map();
  const push = (map, key, val) => {
    if (!key || !val) return;
    const k = String(key);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(val);
  };
  for (const v of visits) {
    push(visitsByCall, v.source_call_log_id, v.created_at);
    push(visitsByCustomer, v.customer_id, v.created_at);
  }
  const estimatesByCustomer = new Map();
  const estimatesByPhone = new Map();
  for (const e of estimates) {
    push(estimatesByCustomer, e.customer_id, e.sent_at);
    push(estimatesByPhone, e.phone_key, e.sent_at);
  }
  const smsByPhone = new Map();
  for (const s of outboundSms) push(smsByPhone, s.phone_key, s.created_at);

  const indexes = { visitsByCall, visitsByCustomer, estimatesByCustomer, estimatesByPhone, smsByPhone };
  let bookedWithin15m = 0;
  let quoteSentWithin15m = 0;
  let offerSmsWithin15m = 0;
  const responseMinutes = [];

  for (const call of calls) {
    const hit = fastestResponseMs(call, indexes);
    if (!hit) continue;
    responseMinutes.push(hit.deltaMs / 60000);
    if (hit.channel === 'booked') bookedWithin15m += 1;
    else if (hit.channel === 'quote') quoteSentWithin15m += 1;
    else offerSmsWithin15m += 1;
  }

  const totalQualifiedLeads = calls.length;
  const promisedWithin15m = bookedWithin15m + quoteSentWithin15m + offerSmsWithin15m;
  const missedPromise = Math.max(0, totalQualifiedLeads - promisedWithin15m);
  responseMinutes.sort((a, b) => a - b);
  const mid = Math.floor(responseMinutes.length / 2);
  const medianMinutes = responseMinutes.length
    ? Math.round((responseMinutes.length % 2 ? responseMinutes[mid] : (responseMinutes[mid - 1] + responseMinutes[mid]) / 2) * 10) / 10
    : null;

  return {
    fromDate,
    toDate,
    totalQualifiedLeads,
    promisedWithin15m,
    promisePct: totalQualifiedLeads > 0 ? Math.round((promisedWithin15m / totalQualifiedLeads) * 100) : null,
    bookedWithin15m,
    quoteSentWithin15m,
    offerSmsWithin15m,
    missedPromise,
    medianMinutes,
  };
}

async function loadAreaCapacityInputs(db, now, days) {
  const dates = Array.from({ length: days }, (_, i) => etDateString(addETDays(now, i)));
  const startDate = dates[0];
  const endDate = dates[dates.length - 1];
  const leadCutoff = new Date(now.getTime() - UNBOOKED_LEAD_LOOKBACK_DAYS * 86400 * 1000);

  const [techs, visits, openLeads] = await Promise.all([
    applyAssignable(db('technicians'))
      .orderBy('name', 'asc')
      .select('id', 'name', 'work_days', 'shift_start', 'shift_end', 'ramp_extra_minutes'),
    db('scheduled_services as ss')
      .leftJoin('customers as c', 'c.id', 'ss.customer_id')
      .where('ss.scheduled_date', '>=', startDate)
      .where('ss.scheduled_date', '<=', endDate)
      .whereIn('ss.status', LIVE_VISIT_STATUSES)
      .select(
        'ss.id', 'ss.technician_id', 'ss.service_type', 'ss.service_key_snapshot', 'ss.service_category_snapshot',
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
  ]);
  return { techs, visits, openLeads, dates };
}

async function loadPromiseLedgerInputs(db, now, days) {
  const toDate = etDateString(now);
  const fromDate = etDateString(addETDays(now, -days));
  const from = parseETDateTime(`${fromDate}T00:00:00`);
  const to = now;
  const startedSql = callStartedAtSql('cl');
  const ph = (list) => list.map(() => '?').join(', ');
  const noSpamSql = "cl.processing_status IS DISTINCT FROM 'spam' AND cl.metadata #> '{callback_verdict,spam}' IS DISTINCT FROM 'true'::jsonb";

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
    );

  if (!calls.length) return { calls: [], visits: [], estimates: [], outboundSms: [], fromDate, toDate };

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
        if (custIds.length) q.orWhereIn('customer_id', custIds);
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
        .where('created_at', '>=', from)
        .where('created_at', '<=', windowEnd)
        .whereRaw(`${phoneIdentitySql('to_phone')} = ANY(?)`, [phones])
        .select('created_at', db.raw(`${phoneIdentitySql('to_phone')} AS phone_key`))
      : Promise.resolve([]),
  ]);

  return { calls, visits, estimates, outboundSms, fromDate, toDate };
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
  isAssessmentService,
  normalizeAreaTown,
  classifyTownPriority,
  countTechCapacityStops,
  buildAreaCapacityReport,
  computeWeeklyPromiseLedger,
  loadCallCapacityPromiseLedger,
};
