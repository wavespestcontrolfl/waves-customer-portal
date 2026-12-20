'use strict';

/**
 * Specialty Household Pests Action Inbox alerts (owner 2026-12-02 `all rec`, $0 spend, no gate, zero customer comms):
 *   1. specialty_unsent_drafts_4h (unsent drafts 4h–14d old)
 *   2. specialty_viewed_unaccepted_24h (viewed unaccepted quotes 24h–14d old)
 */

const db = require('../models/db');
const logger = require('./logger');
const { INTERNAL_TEST_CUSTOMERS, isInternalTestCustomerId } = require('./internal-test-customers');
const { whereNotUndeliveredSelfServe } = require('./self-serve-estimates');
const { sameProperty } = require('./estimate-draft-retire');
const { storedEstimateContainer } = require('./estimate-result-container');
const { phoneIdentityKey } = require('../utils/phone');

const DRAFT_MIN_AGE_MS = 4 * 60 * 60 * 1000, VIEWED_MIN_AGE_MS = 24 * 60 * 60 * 1000, LOOKBACK_MS = 14 * 24 * 60 * 60 * 1000;
const FAMILY_BY_SERVICE = Object.freeze({ bed_bug: 'bed_bug', flea: 'flea', flea_package: 'flea', stinging_insect: 'stinging', stinging_insect_v2: 'stinging' });
const FAMILY_BY_TOKEN = Object.freeze({ BEDBUG: 'bed_bug', BED_BUG: 'bed_bug', FLEA: 'flea', STING: 'stinging', STINGING: 'stinging', WASP: 'stinging' });
const FAMILY_TEXT_PATTERNS = Object.freeze([
  ['bed_bug', /\bbed[\s-]?bugs?\b/i], ['flea', /\bfleas?\b/i],
  ['stinging', /\b(wasps?|hornets?|yellow[\s-]?jackets?|mud[\s-]?daubers?|honey\s?bees?|stinging\s+insects?|bee\s*\/?\s*wasp)\b/i],
]);

const parseJsonObject = (raw) => {
  if (raw && typeof raw === 'object') return raw;
  try { const p = typeof raw === 'string' ? JSON.parse(raw) : null; return p && typeof p === 'object' ? p : null; } catch { return null; }
};
const asMs = (v) => { const ms = v ? new Date(v).getTime() : NaN; return Number.isFinite(ms) ? ms : NaN; };

function inputCarrierFamilies(c) {
  const fams = new Set();
  if (!c || typeof c !== 'object') return { hasStructured: false, fams };
  const svc = c.services && typeof c.services === 'object' ? c.services : null;
  if (c.svcBedbug || c.svcBedBug || svc?.bedBug || svc?.bed_bug) fams.add('bed_bug');
  if (c.svcFlea || svc?.flea) fams.add('flea');
  if (c.svcSting || c.svcWasp || svc?.stinging) fams.add('stinging');
  return { hasStructured: fams.size > 0 || Boolean(svc && Object.values(svc).some(Boolean)), fams };
}

function resultRowFamilies(root) {
  const fams = new Set();
  if (!root || typeof root !== 'object') return { hasStructured: false, fams };
  const n = root.results?.oneTime;
  const rows = [].concat(
    root.lineItems || [], root.specItems || [], root.oneTime?.items || [], root.oneTime?.specItems || [],
    Array.isArray(n) ? n : [].concat(n?.items || [], n?.specItems || []), root.recurring?.services || [],
  ).filter((x) => x && typeof x === 'object');
  for (const r of rows) { const fam = FAMILY_BY_SERVICE[String(r.service || '').toLowerCase()]; if (fam) fams.add(fam); }
  return { hasStructured: rows.length > 0, fams };
}

function structuredDataFamilies(data, fams) {
  if (!data) return false;
  // Prefer the authoritative current result container so stale engineResult rows never bleed into revised quotes.
  const currentRes = resultRowFamilies(storedEstimateContainer(data) || data);
  if (currentRes.hasStructured) { for (const f of currentRes.fams) fams.add(f); return true; }
  const sel = Array.isArray(data.engineRequest?.selectedServices) ? data.engineRequest.selectedServices : [];
  for (const k of sel) { const f = FAMILY_BY_TOKEN[String(k || '').toUpperCase()]; if (f) fams.add(f); }
  let hasInput = sel.length > 0;
  for (const c of [data.engineInputs, data.inputs, data.engineInput, data.engineRequest?.inputs]) {
    const res = inputCarrierFamilies(c);
    if (res.hasStructured) hasInput = true;
    for (const f of res.fams) fams.add(f);
  }
  return hasInput;
}

function specialtyFamiliesOf(row) {
  const fams = new Set();
  if (!row || typeof row !== 'object') return fams;
  if (!structuredDataFamilies(parseJsonObject(row.estimate_data), fams)) {
    const text = String(row.service_interest || '');
    for (const [fam, re] of FAMILY_TEXT_PATTERNS) if (re.test(text)) fams.add(fam);
  }
  return fams;
}

const isSpecialtyHouseholdEstimate = (row) => specialtyFamiliesOf(row).size > 0;
const isInternalTestEstimateRow = (row) => {
  if (!row || isInternalTestCustomerId(row.customer_id)) return true;
  return [String(row.customer_name || ''), `${row.cust_first_name || ''} ${row.cust_last_name || ''}`]
    .map((s) => s.trim().toLowerCase()).filter(Boolean).some((n) => INTERNAL_TEST_CUSTOMERS.includes(n));
};
const ownerKeys = (row) => {
  const out = [];
  if (row?.customer_id) out.push(`c:${row.customer_id}`);
  const p = phoneIdentityKey(row?.customer_phone); if (p) out.push(`p:${p}`);
  const e = String(row?.customer_email || '').trim().toLowerCase(); if (e) out.push(`e:${e}`);
  return out;
};

function buildSupersedingMap(rows, tsOf) {
  const map = new Map();
  for (const r of rows || []) {
    if (!r || r.archived_at) continue;
    const atMs = asMs(tsOf(r)), createdMs = asMs(r.created_at);
    if (!Number.isFinite(atMs) || !Number.isFinite(createdMs)) continue;
    const entry = {
      id: r.id ? String(r.id) : null, atMs, createdMs, property_id: r.property_id || null, address: r.address || '',
      families: specialtyFamiliesOf(r), estimate_group_id: r.estimate_group_id ? String(r.estimate_group_id) : null,
    };
    for (const k of ownerKeys(r)) map.set(k, [...(map.get(k) || []), entry]);
  }
  return map;
}

function supersedesCandidate(cand, candFamilies, anchorMs, other) {
  const cid = cand.id ? String(cand.id) : null;
  if ((cid && other.id && cid === other.id) || !(other.atMs > anchorMs)) return false;
  const sameGroup = Boolean(cand.estimate_group_id && other.estimate_group_id && String(cand.estimate_group_id) === other.estimate_group_id);
  // Grouped alternatives may be created together before the view; their handoff/acceptance timestamp alone supersedes.
  if (!sameGroup && (!(other.createdMs > anchorMs) || ![...candFamilies].some((fam) => other.families.has(fam)))) return false;
  return sameProperty({ draft_property_id: cand.property_id || null, draft_address: cand.address || '', sent_property_id: other.property_id || null, sent_address: other.address || '' });
}

const isSuperseded = (cand, candFamilies, anchorMs, map) => ownerKeys(cand).some((k) => (map.get(k) || []).some((o) => supersedesCandidate(cand, candFamilies, anchorMs, o)));
const estimateAtStake = (row) => {
  const combined = (Number(row?.monthly_total || 0) * 12) + Number(row?.onetime_total || 0);
  if (Number.isFinite(combined) && combined > 0) return combined;
  const ann = Number(row?.annual_total || 0);
  return Number.isFinite(ann) && ann > 0 ? ann : 0;
};

function filterAgedSpecialtyRows(rows, laterRows, { status, anchorField, nullGuard, minAgeMs, tsOf, now }) {
  const nowMs = now.getTime(), supMap = buildSupersedingMap(laterRows, tsOf);
  return (rows || []).filter((r) => {
    const ms = asMs(r?.[anchorField]), fams = specialtyFamiliesOf(r);
    return r && !r.archived_at && !r[nullGuard] && String(r.status || '').toLowerCase() === status && fams.size > 0
      && (!r.expires_at || asMs(r.expires_at) > nowMs) && !isInternalTestEstimateRow(r)
      && Number.isFinite(ms) && ms >= nowMs - LOOKBACK_MS && ms <= nowMs - minAgeMs && !isSuperseded(r, fams, ms, supMap);
  });
}

const filterSpecialtyUnsentDrafts = (draftRows, laterSentRows = [], { now = new Date() } = {}) => {
  const { latestHandoffAt } = require('./call-commitments');
  return filterAgedSpecialtyRows(draftRows, laterSentRows, {
    status: 'draft', anchorField: 'created_at', nullGuard: 'sent_at', minAgeMs: DRAFT_MIN_AGE_MS, tsOf: (r) => latestHandoffAt(r) || r.sent_at || r.accepted_at, now,
  });
};
const filterSpecialtyViewedUnaccepted = (viewedRows, laterAcceptedRows = [], { now = new Date() } = {}) => filterAgedSpecialtyRows(viewedRows, laterAcceptedRows, {
  status: 'viewed', anchorField: 'viewed_at', nullGuard: 'accepted_at', minAgeMs: VIEWED_MIN_AGE_MS,
  tsOf: (r) => (String(r.status || '').toLowerCase() === 'scheduled' ? r.accepted_at : (r.accepted_at || r.updated_at || r.created_at)), now,
});

const BASE_EST_COLS = [
  'e.id', 'e.customer_id', 'e.customer_name', 'e.customer_phone', 'e.customer_email', 'e.estimate_group_id', 'e.property_id', 'e.address', 'e.service_interest',
  'e.status', 'e.estimate_data', 'e.annual_total', 'e.onetime_total', 'e.monthly_total', 'e.sent_at', 'e.viewed_at', 'e.accepted_at', 'e.archived_at', 'e.expires_at',
  'e.created_at', 'c.first_name as cust_first_name', 'c.last_name as cust_last_name',
];
const SUP_COLS = (p = '') => ['id', 'customer_id', 'customer_phone', 'customer_email', 'estimate_group_id', 'property_id', 'address', 'service_interest', 'estimate_data', 'archived_at', 'created_at'].map((c) => `${p}${c}`);

async function loadSpecialtyUnsentDrafts4h(conn = db, now = new Date()) {
  const since = new Date(now.getTime() - LOOKBACK_MS), cutoff = new Date(now.getTime() - DRAFT_MIN_AGE_MS);
  const { handedOffWithin, HANDOFF_COLS } = require('./call-commitments');
  const [drafts, laterSent] = await Promise.all([
    conn('estimates as e').leftJoin('customers as c', 'e.customer_id', 'c.id').whereNull('e.archived_at').whereNull('e.sent_at').where('e.status', 'draft')
      .where('e.created_at', '>=', since).where('e.created_at', '<=', cutoff).whereRaw('(e.expires_at IS NULL OR e.expires_at > NOW())').orderBy('e.created_at', 'asc').select(...BASE_EST_COLS),
    handedOffWithin(conn('estimates').whereNull('archived_at').whereIn('status', ['sent', 'viewed', 'accepted', 'scheduled']), since)
      .select(...SUP_COLS('estimates.'), 'estimates.sent_at', 'estimates.accepted_at', ...HANDOFF_COLS(conn)),
  ]);
  return filterSpecialtyUnsentDrafts(drafts, laterSent, { now });
}

async function loadSpecialtyViewedUnaccepted24h(conn = db, now = new Date()) {
  const since = new Date(now.getTime() - LOOKBACK_MS), cutoff = new Date(now.getTime() - VIEWED_MIN_AGE_MS);
  const [viewed, laterAccepted] = await Promise.all([
    conn('estimates as e').leftJoin('customers as c', 'e.customer_id', 'c.id').whereNull('e.archived_at').whereNull('e.accepted_at').where('e.status', 'viewed').whereNotNull('e.viewed_at')
      .where('e.viewed_at', '>=', since).where('e.viewed_at', '<=', cutoff).whereRaw('(e.expires_at IS NULL OR e.expires_at > NOW())').where(whereNotUndeliveredSelfServe('e'))
      .orderBy('e.viewed_at', 'asc').select(...BASE_EST_COLS),
    conn('estimates').whereNull('archived_at').where(function acceptedOrBooked() {
      this.where('status', 'accepted').orWhere(function bookedScheduled() { this.where('status', 'scheduled').whereNotNull('accepted_at'); });
    }).whereRaw('COALESCE(accepted_at, updated_at, created_at) > ?', [since]).select(...SUP_COLS(), 'status', 'accepted_at', 'updated_at'),
  ]);
  return filterSpecialtyViewedUnaccepted(viewed, laterAccepted, { now });
}

async function appendSpecialtyQuoteAlerts(alerts, failures, { conn = db, now = new Date(), queueMembers = (ids) => [...new Set((ids || []).map(String))].sort() } = {}) {
  const specs = [
    { id: 'specialty_unsent_drafts_4h', load: () => loadSpecialtyUnsentDrafts4h(conn, now), label: (n) => `${n} specialty draft${n === 1 ? '' : 's'} unsent 4+ hours`, multiHref: '/admin/estimates?filter=drafts' },
    { id: 'specialty_viewed_unaccepted_24h', load: () => loadSpecialtyViewedUnaccepted24h(conn, now), label: (n) => `${n} viewed specialty quote${n === 1 ? '' : 's'} unaccepted 24+ hours`, multiHref: '/admin/estimates' },
  ];
  for (const s of specs) {
    try {
      const rows = await s.load();
      if (!rows.length) continue;
      alerts.push({
        id: s.id, kind: 'action', severity: 'warn', count: rows.length, amount: rows.reduce((sum, r) => sum + estimateAtStake(r), 0),
        members: queueMembers(rows.map((r) => r.id)), label: s.label(rows.length),
        href: rows.length === 1 ? `/admin/pipeline?tab=estimates&selectedQuote=${encodeURIComponent(rows[0].id)}` : s.multiHref,
      });
    } catch (err) { failures.push({ id: s.id }); logger.error(`[dashboard-alerts] ${s.id}: ${err.message}`); }
  }
}

module.exports = {
  specialtyFamiliesOf, isSpecialtyHouseholdEstimate, filterSpecialtyUnsentDrafts, filterSpecialtyViewedUnaccepted,
  loadSpecialtyUnsentDrafts4h, loadSpecialtyViewedUnaccepted24h, appendSpecialtyQuoteAlerts,
};
