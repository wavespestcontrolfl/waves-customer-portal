'use strict';
// Filters unsent quote drafts (>24h) for the Morning Ops email using canonical
// property + full-service coverage so unrelated visits/assessments/bundles stay visible.
const { propertyMatches, matchServiceLine } = require('./completion-pricing');
const { normalizedEstimatePropertyKey, samePropertyKey } = require('./estimate-property-linkage');

const CONSULT_RE = /\b(consult|consultation|inspection|estimate|walkthrough|walk-through|assessment|quote)\b/i;
const HOUR_MS = 3600 * 1000;
const WEEK_MS = 7 * 24 * HOUR_MS;
const normPhone10 = (raw) => { const d = String(raw || '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : null; };
const normEmail = (raw) => String(raw || '').trim().toLowerCase() || null;
const tsMs = (raw) => { const ms = raw instanceof Date ? raw.getTime() : Date.parse(String(raw || '')); return Number.isFinite(ms) ? ms : null; };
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

function linkedVisitIdFromDraft(draft) {
  const raw = draft?.estimate_data;
  const data = typeof raw === 'string' ? (() => { try { return JSON.parse(raw); } catch { return {}; } })() : (raw || {});
  const id = data?.scheduled_service_id || data?.scheduledServiceId || null;
  return id && /^[0-9a-f-]{36}$/i.test(String(id)) ? String(id) : null;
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

function matchesLinkedVisit(draft, visit, todayEt) {
  const draftVisitId = linkedVisitIdFromDraft(draft);
  const linked = (visit.source_estimate_id && String(visit.source_estimate_id) === String(draft.id))
    || (draftVisitId && String(visit.id) === draftVisitId);
  if (!linked) return false;
  return visit.status === 'completed' || Boolean(visit.is_upcoming_consultation && String(visit.scheduled_date || '').slice(0, 10) >= todayEt);
}

function consultationCoversDraft(draft, draftKeys, visit) {
  if (!visit.is_upcoming_consultation || !CONSULT_RE.test(String(visit.service_type || ''))) return false;
  const cFam = serviceFamily(`${visit.service_key_snapshot || ''} ${visit.service_key || ''} ${visit.service_type || ''}`, visit.service_key_snapshot || visit.service_key);
  return Boolean(cFam && draftKeys.size && [...draftKeys].every((k) => serviceFamily(k, k) === cFam));
}

function allDraftLinesMapped(draftLines) {
  return draftLines.length > 0 && draftLines.every((l) => Boolean(String(l.serviceKey || '').trim()));
}

function visitsCoverDraft(draft, draftLines, draftKeys, visits, todayEt) {
  if (visits.some((v) => matchesLinkedVisit(draft, v, todayEt))) return true;
  const dMs = draft.customer_id ? tsMs(draft.created_at) : null;
  if (dMs == null || !allDraftLinesMapped(draftLines)) return false;
  const propVisits = visits.filter((v) => String(v.customer_id) === String(draft.customer_id) && draftMatchesVisitProperty(draft, v));
  if (propVisits.some((v) => (tsMs(v.created_at) ?? -Infinity) >= dMs - WEEK_MS && consultationCoversDraft(draft, draftKeys, v))) return true;
  const completed = propVisits
    .filter((v) => v.status === 'completed' && v.is_recurring !== true && (tsMs(v.created_at) ?? -Infinity) >= dMs - HOUR_MS)
    .map((v) => ({ ...v, service_key_snapshot: v.service_key_snapshot || v.service_key || null }));
  return completed.length > 0 && draftLines.every((line) => completed.some((v) => matchServiceLine(v, [line]).status === 'matched'));
}

function isSiblingSuppressingDraft(draft, draftLines, draftKeys, sib, sibKeys) {
  if (!allDraftLinesMapped(draftLines) || String(sib.id) === String(draft.id) || !sameContact(draft, sib)) return false;
  const dMs = tsMs(draft.created_at);
  const sMs = tsMs(sib.created_at);
  if (dMs == null || sMs == null || sMs < dMs - HOUR_MS) return false;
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
  const [catRes, visitRes, sibRes] = await Promise.all([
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
    conn.raw(`
      SELECT id, customer_id, property_id, address, customer_phone, customer_email, created_at, estimate_data
      FROM estimates
      WHERE archived_at IS NULL AND status IN ('sent', 'viewed', 'accepted') AND created_at >= ?::timestamptz - INTERVAL '1 hour'
        AND (customer_id = ANY(?::uuid[])
          OR (length(regexp_replace(COALESCE(customer_phone, ''), '\\D', '', 'g')) >= 10 AND right(regexp_replace(COALESCE(customer_phone, ''), '\\D', '', 'g'), 10) = ANY(?::text[]))
          OR LOWER(TRIM(COALESCE(customer_email, ''))) = ANY(?::text[]))
    `, [minCreated.toISOString(), custIds, phones, emails]),
  ]);
  return filterActionableDraftRows({ drafts, visits: visitRes?.rows || [], siblings: sibRes?.rows || [], serviceCatalog: catRes?.rows || [], todayEt });
}

module.exports = { loadActionableUnsentDrafts, filterActionableDraftRows };
