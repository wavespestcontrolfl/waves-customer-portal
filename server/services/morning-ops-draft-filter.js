'use strict';
// Filters unsent quote drafts (>24h) for the Morning Ops email using canonical
// property, verified-delivery, and full-service coverage rules.
const { propertyMatches, matchServiceLine } = require('./completion-pricing');
const { normalizedEstimatePropertyKey, samePropertyKey } = require('./estimate-property-linkage');
const { firstDeliveryEvidenceMs, firstDeliveryEvidenceSql } = require('./self-serve-estimates');
const { HANDOFF_COLS, handedOffWithin, latestHandoffAt } = require('./call-commitments');

const CONSULT_RE = /\b(consult|consultation|inspection|estimate|walkthrough|walk-through|assessment|quote)\b/i;
const HOUR_MS = 3600 * 1000;
const WEEK_MS = 7 * 24 * HOUR_MS;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const normPhone10 = (raw) => { const d = String(raw || '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : null; };
const normEmail = (raw) => String(raw || '').trim().toLowerCase() || null;
const tsMs = (raw) => { const ms = raw instanceof Date ? raw.getTime() : Date.parse(String(raw || '')); return Number.isFinite(ms) ? ms : null; };
const parseObj = (raw) => (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : (() => { try { const p = JSON.parse(String(raw || '')); return p && typeof p === 'object' && !Array.isArray(p) ? p : {}; } catch { return {}; } })());
const serviceKeySet = (lines = []) => new Set(lines.map((l) => String(l.serviceKey || '').trim().toLowerCase()).filter(Boolean));

function serviceFamily(hint, serviceKey = '') {
  const key = String(serviceKey || '').trim().toLowerCase();
  const s = String(hint || '').toLowerCase();
  if (key === 'lawn_inspection' || /\bwaves assessment\b/.test(s)) return null;
  if (/termite|wdo|boracare|borate|preslab|pre_slab|foam/.test(s)) return 'termite';
  if (/rodent|rat|mice|exclusion/.test(s)) return 'rodent';
  if (/lawn|turf|sod|shrub|tree|palm|ornamental/.test(s)) return 'lawn';
  if (/mosquito/.test(s)) return 'mosquito';
  return /pest|roach|ant|flea|bed_bug/.test(s) ? 'pest' : null;
}

function isAssessmentVisit(visit) {
  const key = String(visit.service_key_snapshot || visit.service_key || '').trim().toLowerCase();
  return key === 'lawn_inspection' || /_inspection$/.test(key) || CONSULT_RE.test(String(visit.service_type || ''));
}

function linkedVisitIdFromDraft(draft) {
  const data = parseObj(draft?.estimate_data);
  const id = data.scheduled_service_id || data.scheduledServiceId || data.assessment_exception?.scheduled_service_id || null;
  return id && UUID_RE.test(String(id)) ? String(id) : null;
}

function lineLooksUnresolvedQuote(item) {
  if (!item || typeof item !== 'object' || item.onProg === true || item.includedOnProgram === true) return false;
  if (item.quoteRequired === true || item.requiresQuote === true || item.customQuote === true || item.needsQuote === true || item.status === 'quote_required') return true;
  const priced = [item.price, item.amount, item.total, item.perTreatment, item.perApp, item.perVisit, item.annual, item.annualAfterDiscount, item.monthly, item.priceAfterDiscount].some((v) => Number(v) > 0);
  return !priced;
}

function hasUnresolvedQuoteLines(draft) {
  const data = parseObj(draft?.estimate_data);
  const res = data.result && typeof data.result === 'object' ? data.result : data;
  const ot = res.oneTime && typeof res.oneTime === 'object' ? res.oneTime : {};
  const rec = res.recurring && typeof res.recurring === 'object' ? res.recurring : {};
  const lists = [ot.items, ot.specItems, res.specItems, rec.services, res.lineItems, res.quoteRequired, data.quoteRequired, data.customServices];
  return lists.some((arr) => Array.isArray(arr) && arr.some(lineLooksUnresolvedQuote));
}

function customerAddrFromVisit(v) {
  if (!v?.cust_address_line1 && !v?.cust_city && !v?.cust_zip) return null;
  return { address_line1: v.cust_address_line1 || null, address_line2: v.cust_address_line2 || null, city: v.cust_city || null, zip: v.cust_zip || null };
}

function draftMatchesVisitProperty(draft, visit) {
  if (draft.property_id && visit.property_id) return String(draft.property_id) === String(visit.property_id);
  return Boolean(normalizedEstimatePropertyKey(draft.address)?.street && propertyMatches(visit, draft, customerAddrFromVisit(visit)));
}

function draftMatchesSiblingProperty(draft, sib) {
  if (draft.property_id && sib.property_id) return String(draft.property_id) === String(sib.property_id);
  const dk = normalizedEstimatePropertyKey(draft.address);
  const sk = normalizedEstimatePropertyKey(sib.address);
  return Boolean(dk?.street && sk?.street && samePropertyKey(dk, sk));
}

function sameContact(draft, sib) {
  if (draft.customer_id && sib.customer_id && String(draft.customer_id) === String(sib.customer_id)) return true;
  const dp = normPhone10(draft.customer_phone);
  if (dp && dp === normPhone10(sib.customer_phone)) return true;
  const de = normEmail(draft.customer_email);
  return Boolean(de && de === normEmail(sib.customer_email));
}

function verifiedDeliveryMs(sib) {
  const handoffMs = tsMs(latestHandoffAt(sib));
  const acceptWitness = sib.accept_witness_at !== undefined ? sib.accept_witness_at : (sib.price_locked_by === 'manual_accept' ? null : sib.accepted_at);
  const evMs = firstDeliveryEvidenceMs({ ...sib, accepted_at: acceptWitness || null });
  const cands = [handoffMs, evMs].filter((v) => Number.isFinite(v));
  return cands.length ? Math.max(...cands) : null;
}

function matchesLinkedVisit(draft, visit, todayEt) {
  const draftVisitId = linkedVisitIdFromDraft(draft);
  const linked = (visit.source_estimate_id && String(visit.source_estimate_id) === String(draft.id)) || (draftVisitId && String(visit.id) === draftVisitId);
  if (!linked) return false;
  if (isAssessmentVisit(visit)) return Boolean(visit.is_upcoming_consultation && String(visit.scheduled_date || '').slice(0, 10) >= todayEt);
  return visit.status === 'completed';
}

function consultationCoversDraft(draftKeys, visit) {
  if (!visit.is_upcoming_consultation || !CONSULT_RE.test(String(visit.service_type || ''))) return false;
  const cFam = serviceFamily(`${visit.service_key_snapshot || ''} ${visit.service_key || ''} ${visit.service_type || ''}`, visit.service_key_snapshot || visit.service_key);
  return Boolean(cFam && draftKeys.size && [...draftKeys].every((k) => serviceFamily(k, k) === cFam));
}

const allDraftLinesMapped = (lines) => lines.length > 0 && lines.every((l) => Boolean(String(l.serviceKey || '').trim()));

function visitsCoverDraft(draft, draftLines, draftKeys, visits, todayEt) {
  if (visits.some((v) => matchesLinkedVisit(draft, v, todayEt))) return true;
  const dMs = draft.customer_id ? tsMs(draft.created_at) : null;
  if (dMs == null || !allDraftLinesMapped(draftLines) || hasUnresolvedQuoteLines(draft)) return false;
  const propVisits = visits.filter((v) => String(v.customer_id) === String(draft.customer_id) && draftMatchesVisitProperty(draft, v));
  if (propVisits.some((v) => (tsMs(v.created_at) ?? -Infinity) >= dMs - WEEK_MS && consultationCoversDraft(draftKeys, v))) return true;
  const completed = propVisits
    .filter((v) => v.status === 'completed' && v.is_recurring !== true && !isAssessmentVisit(v) && (tsMs(v.created_at) ?? -Infinity) >= dMs - HOUR_MS)
    .map((v) => ({ ...v, service_key_snapshot: v.service_key_snapshot || v.service_key || null }));
  return completed.length > 0 && draftLines.every((line) => completed.some((v) => matchServiceLine(v, [line]).status === 'matched'));
}

function isSiblingSuppressingDraft(draft, draftLines, draftKeys, sib, sibKeys) {
  if (!allDraftLinesMapped(draftLines) || hasUnresolvedQuoteLines(draft) || String(sib.id) === String(draft.id) || !sameContact(draft, sib)) return false;
  const dMs = tsMs(draft.created_at);
  const sMs = tsMs(sib.created_at);
  const delMs = verifiedDeliveryMs(sib);
  if (dMs == null || sMs == null || delMs == null || sMs <= dMs || delMs <= dMs) return false;
  return Boolean(draftMatchesSiblingProperty(draft, sib) && draftKeys.size && sibKeys.size && [...draftKeys].every((k) => sibKeys.has(k)));
}

function filterActionableDraftRows({ drafts = [], visits = [], siblings = [], serviceCatalog = [], todayEt }) {
  if (!drafts.length) return [];
  const { indexServicesForSchedule, scheduleLinesFromEstimate } = require('../routes/admin-customers')._private;
  const serviceIndex = indexServicesForSchedule(serviceCatalog);
  const sibEntries = siblings.map((sib) => ({ sib, keys: serviceKeySet(scheduleLinesFromEstimate(sib, serviceIndex, { includeSourceLines: false })) }));
  return drafts.filter((draft) => {
    const draftLines = scheduleLinesFromEstimate(draft, serviceIndex, { includeSourceLines: false });
    const draftKeys = serviceKeySet(draftLines);
    return !visitsCoverDraft(draft, draftLines, draftKeys, visits, todayEt)
      && !sibEntries.some(({ sib, keys }) => isSiblingSuppressingDraft(draft, draftLines, draftKeys, sib, keys));
  });
}

async function loadDeliveredSiblings(conn, { minCreated, custIds, phones, emails }) {
  const deliverySql = firstDeliveryEvidenceSql('estimates');
  if (typeof conn === 'function') {
    return conn('estimates')
      .whereNull('archived_at')
      .whereIn('status', ['sent', 'viewed', 'accepted'])
      .where('created_at', '>', minCreated)
      .where((qb) => { handedOffWithin(qb, minCreated); qb.orWhereRaw(`${deliverySql} > ?`, [minCreated]); })
      .where((qb) => {
        if (custIds.length) qb.orWhereIn('customer_id', custIds);
        if (phones.length) qb.orWhereRaw("length(regexp_replace(COALESCE(customer_phone, ''), '\\D', '', 'g')) >= 10 AND right(regexp_replace(COALESCE(customer_phone, ''), '\\D', '', 'g'), 10) = ANY(?::text[])", [phones]);
        if (emails.length) qb.orWhereRaw("LOWER(TRIM(COALESCE(customer_email, ''))) = ANY(?::text[])", [emails]);
      })
      .select('estimates.customer_id', 'estimates.property_id', 'estimates.address', 'estimates.customer_phone', 'estimates.customer_email', 'estimates.created_at', 'estimates.viewed_at', 'estimates.source', 'estimates.price_locked_by', 'estimates.estimate_data', ...HANDOFF_COLS(conn));
  }
  const sibRes = await conn.raw(`
    SELECT id, customer_id, property_id, address, customer_phone, customer_email, created_at, sent_at, viewed_at, accepted_at, source, price_locked_by, estimate_data
    FROM estimates
    WHERE archived_at IS NULL AND status IN ('sent', 'viewed', 'accepted') AND created_at > ?::timestamptz AND ${deliverySql} > ?::timestamptz
      AND (customer_id = ANY(?::uuid[]) OR (length(regexp_replace(COALESCE(customer_phone, ''), '\\D', '', 'g')) >= 10 AND right(regexp_replace(COALESCE(customer_phone, ''), '\\D', '', 'g'), 10) = ANY(?::text[])) OR LOWER(TRIM(COALESCE(customer_email, ''))) = ANY(?::text[]))
  `, [minCreated.toISOString(), minCreated.toISOString(), custIds, phones, emails]);
  return sibRes?.rows || [];
}

async function loadActionableUnsentDrafts(conn, { cutoff24h, todayEt, consultRegex }) {
  const draftRes = await conn.raw(`
    SELECT e.id, e.customer_id, e.property_id, e.address, e.customer_phone, e.customer_email, e.created_at, e.estimate_data,
           COALESCE(NULLIF(e.onetime_total, 0), NULLIF(e.annual_total, 0), NULLIF(e.monthly_total, 0), 0)::numeric AS total
    FROM estimates e
    WHERE e.status = 'draft' AND e.archived_at IS NULL AND e.created_at <= ? AND e.created_at >= NOW() - INTERVAL '30 days'
      AND COALESCE(NULLIF(e.onetime_total, 0), NULLIF(e.annual_total, 0), NULLIF(e.monthly_total, 0), 0) > 0
    ORDER BY e.id`, [cutoff24h]);
  const drafts = draftRes?.rows || [];
  if (!drafts.length) return [];
  const custIds = [...new Set(drafts.map((d) => d.customer_id).filter(Boolean))];
  const draftIds = drafts.map((d) => d.id);
  const linkedVisitIds = [...new Set(drafts.map((d) => linkedVisitIdFromDraft(d)).filter(Boolean))];
  const phones = [...new Set(drafts.map((d) => normPhone10(d.customer_phone)).filter(Boolean))];
  const emails = [...new Set(drafts.map((d) => normEmail(d.customer_email)).filter(Boolean))];
  const minCreated = new Date(Math.min(...drafts.map((d) => tsMs(d.created_at) ?? Date.now())));
  const [catRes, visitRes, siblings] = await Promise.all([
    conn.raw(`SELECT id, service_key, name, short_name, category, billing_type, frequency, visits_per_year FROM services`),
    conn.raw(`
      SELECT ss.id, ss.customer_id, ss.property_id, ss.source_estimate_id, ss.service_id, ss.service_key_snapshot,
             svc.service_key, ss.service_type, ss.is_recurring, ss.recurring_pattern, ss.status, ss.scheduled_date, ss.created_at,
             ss.service_address_line1, ss.service_address_line2, ss.service_address_city, ss.service_address_zip,
             c.address_line1 AS cust_address_line1, c.address_line2 AS cust_address_line2, c.city AS cust_city, c.zip AS cust_zip,
             (ss.scheduled_date >= ?::date AND COALESCE(ss.status, 'pending') NOT IN ('cancelled','canceled','completed','skipped','no_show','rescheduled') AND COALESCE(ss.service_type, '') ~* ?) AS is_upcoming_consultation
      FROM scheduled_services ss LEFT JOIN services svc ON svc.id = ss.service_id LEFT JOIN customers c ON c.id = ss.customer_id
      WHERE (ss.id = ANY(?::uuid[]) OR ss.source_estimate_id = ANY(?::uuid[]) OR ss.customer_id = ANY(?::uuid[]))
        AND (ss.status = 'completed' OR (ss.scheduled_date >= ?::date AND COALESCE(ss.status, 'pending') NOT IN ('cancelled','canceled','completed','skipped','no_show','rescheduled') AND COALESCE(ss.service_type, '') ~* ?))
    `, [todayEt, consultRegex, linkedVisitIds, draftIds, custIds, todayEt, consultRegex]),
    loadDeliveredSiblings(conn, { minCreated, custIds, phones, emails }),
  ]);
  return filterActionableDraftRows({ drafts, visits: visitRes?.rows || [], siblings: siblings || [], serviceCatalog: catRes?.rows || [], todayEt });
}

module.exports = { loadActionableUnsentDrafts, filterActionableDraftRows };
