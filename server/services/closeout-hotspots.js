// Phase 2 Per-Home Hotspot Memory & Verbatim Customer Request Proof ($0/mo).
const { redactAccessCodes } = require('./context-aggregator');
const { cutAtWord } = require('./admin-alert-compose');
const { formatDateOnly, dateOnlyString } = require('../utils/date-only');
const { selfBookedNoteText } = require('./reservice-asks');
const { officeOnlyReason } = require('./reservice-office-only');
const { pestLabels } = require('./reservice-request');
const { _test: { moneyFree } } = require('./visit-customer-asked');
const { PROPERTY_SCOPE_COLUMNS } = require('./service-report/same-line-visit');
const { resolveVisitPropertyScope, sameResolvedProperty } = require('./service-report/visit-property-scope');

const HOTSPOT_MAX_VISITS = 6, HOTSPOT_WINDOW_DAYS = 365, HOTSPOT_MIN_COUNT = 2, HOTSPOT_MAX_ITEMS = 3, MAX_CANDIDATE_SCAN = 1000;
const PEST_PATTERNS = [['Fire ants', /\bfire\s+ants?\b/gi], ['Ants', /\bants?\b/gi], ['Roaches', /\b(?:cock)?roach(?:es)?\b/gi], ['Wasps', /\bwasps?\b/gi], ['Spiders', /\bspiders?\b/gi], ['Silverfish', /\bsilverfish\b/gi]];
const ZONE_PATTERNS = [['Lanai / patio', /\b(?:lanai|patio)\b/i], ['Foundation', /\bfoundation\b/i], ['Front entry', /\b(?:front\s+entry|front\s+door|entryway)\b/i], ['Garage', /\bgarage\b/i], ['Eaves / soffits', /\b(?:eaves?|soffits?)\b/i], ['Kitchen', /\bkitchen\b/i]];
const BOILERPLATE_RE = /no\s+visible\s+pest\s+activity[^.\n]*|swept\s+accessible\s+eaves\.?|no\s+(?:fire\s+ants?|ants?|(?:cock)?roach(?:es)?|wasps?|spiders?|silverfish)\b[^.\n]*/gi;
const FINDING_RE = /\b(activity|active|infest\w*|trail|nest|web|mound|droppings|damage|sighting|heavy)\b/i, INSPECT_RE = /\b(?:checked|checking|inspected|inspecting|looked|monitored|monitoring|walked|evaluated)\b/i;
const POSITIVE_RE = /\b(?:activity|active|infest\w*|trail|nest|web|mound|droppings|damage|sighting|heavy|found|saw|observed|noted|spotted|treated|baited|sprayed|removed|knocked\s+down|eliminated)\b/i, NEGATIVE_RE = /\b(?:none\s+(?:found|seen|observed|present|detected)|no\s+(?:signs?|evidence|activity|issues?)|all\s+clear|clear\s+of|nothing\s+found)\b/i;
const QUOTED_SOURCES = new Set(['picker', 'text']), hotspotCutoffYmd = (beforeDate) => new Date(Date.parse(`${dateOnlyString(beforeDate) || new Date().toISOString().slice(0, 10)}T12:00:00Z`) - HOTSPOT_WINDOW_DAYS * 86400000).toISOString().slice(0, 10);

function observationsForRecord(row) {
  let sn = row?.structured_notes;
  if (typeof sn === 'string') { try { sn = JSON.parse(sn); } catch { sn = {}; } }
  return [row?.technician_notes || '', ...(Array.isArray(sn?.observations) ? sn.observations : [])]
    .flatMap((s) => String(s || '').split(/[.\n;]+/))
    .map((s) => redactAccessCodes(s).replace(BOILERPLATE_RE, ' ').replace(/\s+/g, ' ').trim()).filter((s) => s && !NEGATIVE_RE.test(s));
}
function absorbClauseTokens(clause, seen, allowSplit = true) {
  let work = clause; const pests = [];
  for (const [label, re] of PEST_PATTERNS) { re.lastIndex = 0; if (re.test(work)) { pests.push(label); work = work.replace(re, ' '); } }
  const zones = ZONE_PATTERNS.filter(([, re]) => re.test(clause)).map(([label]) => label);
  if (allowSplit && zones.length > 1 && (pests.length > 1 || INSPECT_RE.test(clause))) {
    const parts = clause.split(pests.length > 1 ? /,|\b(?:and|plus|with|also)\b|&/i : /\b(?:and|plus|with|also)\b|&/i).map((s) => s.trim()).filter(Boolean);
    if (parts.length > 1) { for (const p of parts) absorbClauseTokens(p, seen, false); return; }
  }
  if (INSPECT_RE.test(clause) && !POSITIVE_RE.test(clause)) return;
  const canPair = pests.length === 1 || zones.length <= 1;
  for (const p of pests) { seen.set(`p:${p}`, { key: `p:${p}`, label: p, pest: p, zone: null, isPair: false }); if (canPair) for (const z of zones) seen.set(`pz:${p}|${z}`, { key: `pz:${p}|${z}`, label: `${p} · ${z}`, pest: p, zone: z, isPair: true }); }
  if (!pests.length && FINDING_RE.test(clause)) for (const z of zones) seen.set(`z:${z}`, { key: `z:${z}`, label: z, pest: null, zone: z, isPair: false });
}
function tokensForRecord(row) { const seen = new Map(); for (const clause of observationsForRecord(row)) absorbClauseTokens(clause, seen); return [...seen.values()]; }
function extractHotspotMemory(records, { beforeDate = null } = {}) {
  const cutoff = hotspotCutoffYmd(beforeDate);
  const eligible = (Array.isArray(records) ? records : []).filter((r) => { const d = dateOnlyString(r?.service_date); return !d || d >= cutoff; }).slice(0, HOTSPOT_MAX_VISITS);
  if (eligible.length < HOTSPOT_MIN_COUNT) return [];
  const stats = new Map();
  for (const row of eligible) {
    const ymd = dateOnlyString(row?.service_date) || '';
    for (const h of tokensForRecord(row)) {
      const cur = stats.get(h.key) || { ...h, count: 0, lastYmd: '' };
      cur.count += 1; if (ymd && ymd > cur.lastYmd) cur.lastYmd = ymd; stats.set(h.key, cur);
    }
  }
  const repeated = [...stats.values()].filter((e) => e.count >= HOTSPOT_MIN_COUNT), pairMax = new Map();
  for (const e of repeated) if (e.isPair) { pairMax.set(`p:${e.pest}`, Math.max(pairMax.get(`p:${e.pest}`) || 0, e.count)); pairMax.set(`z:${e.zone}`, Math.max(pairMax.get(`z:${e.zone}`) || 0, e.count)); }
  return repeated.filter((e) => e.isPair || e.count > (pairMax.get(e.key) || 0))
    .sort((a, b) => (b.count - a.count) || b.lastYmd.localeCompare(a.lastYmd) || (Number(b.isPair) - Number(a.isPair)) || a.label.localeCompare(b.label))
    .slice(0, HOTSPOT_MAX_ITEMS)
    .map((e) => ({ label: e.label, count: e.count, scannedVisits: eligible.length, lastDate: e.lastYmd ? formatDateOnly(e.lastYmd, { month: 'short', day: 'numeric', year: undefined, timeZone: 'UTC' }) : null }));
}
const parseReqPests = (raw, line) => { let a = raw; if (typeof a === 'string') { try { a = JSON.parse(a); } catch { a = []; } } return pestLabels(Array.isArray(a) ? a : [], line === 'lawn' ? 'lawn' : 'pest'); };
function provenSelfBookedNote(visitRow, bookingRow) {
  if (visitRow.customer_request != null || !visitRow.self_booking_id || !String(bookingRow?.source || '').trim()) return '';
  const raw = selfBookedNoteText(visitRow.notes, bookingRow.customer_notes);
  return raw && !officeOnlyReason(raw) ? raw : '';
}
const sanitizeRequestText = (raw) => { const c = redactAccessCodes(raw).replace(/\s+/g, ' ').trim(); return c && moneyFree(c) ? cutAtWord(c, 200) : ''; };
function buildTechCustomerRequest(visitRow, serviceLine = 'pest', { bookingRow = null } = {}) {
  if (!visitRow || typeof visitRow !== 'object') return null;
  const source = String(visitRow.customer_request_source || '').trim().toLowerCase();
  if (source === 'call') return null;
  const req = String(visitRow.customer_request || '').trim();
  const quotedSource = QUOTED_SOURCES.has(source);
  const direct = req && (quotedSource || source === 'office') ? req : '';
  const selfNote = direct ? '' : provenSelfBookedNote(visitRow, bookingRow);
  const text = sanitizeRequestText(direct || selfNote);
  const pests = parseReqPests(visitRow.customer_request_pests, serviceLine);
  return text || pests.length ? { text: text || null, pests, quoted: Boolean(text && (quotedSource || selfNote)) } : null;
}
async function loadProvenBookingRow(knex, visitRow, fallbackCustomerId) {
  if (!visitRow || visitRow.customer_request != null || !visitRow.self_booking_id) return null;
  const customerId = visitRow.customer_id || fallbackCustomerId;
  if (!customerId || (visitRow.customer_id && fallbackCustomerId && String(visitRow.customer_id) !== String(fallbackCustomerId))) return null;
  const row = await knex('self_booked_appointments').where({ id: visitRow.self_booking_id, customer_id: customerId }).first('customer_notes', 'source').catch(() => null);
  return row && String(row.source || '').trim() ? row : null;
}
async function absorbMatchingRows(rows, { knex, scope, caches, serviceLine, serviceType, cutoff, helpers, acc }) {
  for (const row of rows) {
    if (!helpers.matchesLine(row, { serviceLine, serviceType })) continue;
    const rowScope = await resolveVisitPropertyScope(row, knex, caches);
    if (!rowScope?.key || !sameResolvedProperty(scope.key, rowScope.key)) continue;
    const d = dateOnlyString(row.service_date);
    if (acc.matching.length < HOTSPOT_MAX_VISITS && (!d || d >= cutoff)) acc.matching.push(row);
    if (!acc.handoff) { const summary = helpers.summarize(row.technician_notes); if (summary) acc.handoff = { date: helpers.shortDate(row.service_date), techName: String(row.tech_name || '').trim() || null, summary }; }
    if (acc.handoff && acc.matching.length >= HOTSPOT_MAX_VISITS) return true;
  }
  return false;
}
async function scanScopePages({ knex, service, serviceLine, scope, caches, cutoff, helpers }) {
  const ssColumns = PROPERTY_SCOPE_COLUMNS.map((c) => `ss.${c}`), acc = { handoff: null, matching: [] };
  for (let offset = 0; offset < MAX_CANDIDATE_SCAN; offset += 25) {
    const rows = await helpers.loadPage({ knex, customerId: service.customerId, serviceLine, excludeServiceId: service.id || null, beforeYmd: dateOnlyString(service.scheduledDate), ssColumns, offset });
    if (!Array.isArray(rows) || !rows.length) break;
    if (await absorbMatchingRows(rows, { knex, scope, caches, serviceLine, serviceType: service.serviceType || null, cutoff, helpers, acc })) break;
    const oldest = dateOnlyString(rows[rows.length - 1]?.service_date);
    if (rows.length < 25 || (acc.handoff && oldest && oldest < cutoff)) break;
  }
  return acc;
}
async function loadPhase2VisitContext(knex, service, serviceLine, helpers) {
  const caches = { propertyById: new Map(), estimateById: new Map() };
  const visitRow = service.id ? await knex('scheduled_services').where({ id: service.id }).first(...PROPERTY_SCOPE_COLUMNS, 'customer_id', 'self_booking_id', 'customer_request', 'customer_request_source', 'customer_request_pests', 'notes').catch(() => null) : (service.propertyId ? { property_id: service.propertyId } : null);
  const bookingRow = await loadProvenBookingRow(knex, visitRow, service.customerId);
  const customerRequest = buildTechCustomerRequest(visitRow, serviceLine, { bookingRow });
  const scope = visitRow ? await resolveVisitPropertyScope(visitRow, knex, caches) : null;
  if (!scope?.key) return customerRequest ? { customerRequest } : {};
  const acc = await scanScopePages({ knex, service, serviceLine, scope, caches, cutoff: hotspotCutoffYmd(service.scheduledDate), helpers });
  const hotspotMemory = extractHotspotMemory(acc.matching, { beforeDate: service.scheduledDate });
  return { ...(acc.handoff ? { lastTechHandoff: acc.handoff } : {}), ...(hotspotMemory.length ? { hotspotMemory } : {}), ...(customerRequest ? { customerRequest } : {}) };
}
module.exports = { HOTSPOT_MAX_VISITS, HOTSPOT_WINDOW_DAYS, HOTSPOT_MIN_COUNT, HOTSPOT_MAX_ITEMS, MAX_CANDIDATE_SCAN, hotspotCutoffYmd, extractHotspotMemory, buildTechCustomerRequest, loadPhase2VisitContext };
