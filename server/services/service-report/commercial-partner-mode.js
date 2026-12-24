/**
 * Phase 3 — Commercial Partner Mode (server/services/service-report/commercial-partner-mode.js).
 *
 * Pure + narrow DB helpers for live commercial service reports and read-only
 * health-inspector share links. Strictly gated behind GATE_COMMERCIAL_REPORT_MODE
 * (`commercialReportModeLive()`) and strictly live-web-only (`mode === 'live'`),
 * keeping ServiceReportDocument (simple emailed PDF) and legal WDO / Pre-Slab
 * documents (`/report/project/:token`) 100% untouched.
 *
 * CAPA mode supports authenticated manager sign-off (`capa interactive`, owner
 * ruling 2026-12-02); anonymous viewers and inspector links stay read-only.
 */

const crypto = require('crypto');
const { isCommercialProperty } = require('../pricing-engine/commercial-helpers');
const { validateCustomerCopy } = require('./customer-copy-forbidden');
const { customerCopyViolations } = require('./technician-report-copy');

const INSPECTOR_TOKEN_RE = /^[a-f0-9]{64}$/i;
const MAX_ACTIVE_INSPECTOR_LINKS_PER_RECORD = 5;
const FDACS_COMMERCIAL_LICENSE = 'JB351547';
const DEFAULT_BUSINESS_SAFE_FALLBACK = 'Follow label directions and keep staff and guests clear of treated areas until dry.';
const MAX_CAPA_TITLE_LENGTH = 200;
const MAX_MANAGER_NAME_LENGTH = 120;
const MAX_MANAGER_ROLE_LENGTH = 80;
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]+/g;
const CAPA_STATUS_LABELS = { open: 'Open — Waves Verifies Next Visit', manager_marked_fixed: 'Marked Fixed — Pending Waves Verification', verified_cleared: 'Verified Clear' };
const ROLE_LABELS = { property_manager: 'Property Manager', facility_manager: 'Facility Manager', general_manager: 'General Manager', manager: 'Manager', owner: 'Owner', landlord: 'Owner / Landlord', service_contact: 'Facility Contact' };

const STATION_PRIORITY = {
  activity: 0,
  inaccessible: 1,
  not_checked: 2,
  serviced: 3,
  setup: 4,
  ok: 5,
};

/**
 * Determine whether a service record belongs to a commercial partner account.
 * Checks canonical property_type signals plus explicit "commercial" service types.
 */
function isCommercialServiceReport({ service = null, customer = null, property = null } = {}) {
  if (isCommercialProperty({
    propertyType: property?.property_type || customer?.property_type || service?.property_type,
    customer,
    property,
  })) {
    return true;
  }
  const serviceType = String(service?.service_type || '');
  return /\bcommercial\b/i.test(serviceType);
}

/**
 * Strip residential/pet/homeowner phrasing from commercial report copy while
 * keeping meaning accurate and passing validateCustomerCopy().
 */
function sanitizeBusinessCopy(text, { fallback = DEFAULT_BUSINESS_SAFE_FALLBACK } = {}) {
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  let out = raw
    .replace(/\bkeep\s+people\s+and\s+pets\b/gi, 'keep staff and guests')
    .replace(/\bkeep\s+pets\s+and\s+people\b/gi, 'keep staff and guests')
    .replace(/\bfamily\s+and\s+pets\b/gi, 'staff and guests')
    .replace(/\bpets\s+and\s+kids\b/gi, 'staff and guests')
    .replace(/\bpets\s*&\s*kids\b/gi, 'Staff & Guests')
    .replace(/\bpets\s+or\s+children\b/gi, 'staff or guests')
    .replace(/\bchildren\s+and\s+pets\b/gi, 'staff and guests')
    .replace(/\bpets\b/gi, 'staff and guests')
    .replace(/\bhomeowners?\b/gi, 'facility team')
    .replace(/\byour\s+home\b/gi, 'your facility')
    .replace(/\baround\s+the\s+home\b/gi, 'around the facility')
    .replace(/\bwhole[-\s]+home\b/gi, 'full-facility');

  out = out.replace(/\s+/g, ' ').trim();
  if (customerCopyViolations(out).length > 0 || !validateCustomerCopy(out)) {
    return fallback;
  }
  return out;
}

/**
 * Validate external Label/SDS URLs strictly to https:// (never javascript:, data:, http:).
 */
function safeHttpsUrl(rawUrl) {
  const raw = String(rawUrl || '').trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function formatEpaRegDisplay(rawEpa) {
  const epa = String(rawEpa || '').trim();
  if (!epa || /^(n\/?a|none)$/i.test(epa)) return 'Not EPA-registered';
  return epa;
}

function firstNonEmpty(...values) {
  for (const v of values) {
    const text = String(v == null ? '' : v).trim();
    if (text) return text;
  }
  return null;
}

function sanitizeApplicationArea(rawArea) {
  const cleaned = rawArea ? sanitizeBusinessCopy(rawArea, { fallback: '' }) : '';
  return cleaned || null;
}

function buildEpaSdsRow(app, catalogById) {
  const product = (app && app.product) || {};
  const productId = firstNonEmpty(product.catalogId, product.id, app && app.product_id);
  const catalog = (productId && catalogById.get(String(productId))) || {};
  const name = firstNonEmpty(product.name, catalog.name);
  if (!name) return null;

  return {
    key: productId ? `id:${productId}` : `name:${name.toLowerCase()}`,
    name,
    activeIngredient: firstNonEmpty(product.active_ingredient, product.activeIngredient, catalog.active_ingredient),
    epaReg: formatEpaRegDisplay(firstNonEmpty(product.epa_reg, product.epa_reg_number, catalog.epa_reg_number)),
    signalWord: firstNonEmpty(product.signal_word, catalog.signal_word),
    labelUrl: safeHttpsUrl(firstNonEmpty(product.label_url, catalog.label_url)),
    sdsUrl: safeHttpsUrl(firstNonEmpty(product.sds_url, catalog.sds_url)),
    applicationArea: sanitizeApplicationArea(app && app.applicationArea),
  };
}

/**
 * Build the EPA & Safety Data Sheet (SDS) web packet from applied products
 * and existing `products_catalog` metadata ($0/mo).
 */
function buildEpaSdsPacket({ applications = [], catalogById = new Map() } = {}) {
  const rows = [];
  const seen = new Set();

  for (const app of Array.isArray(applications) ? applications : []) {
    const row = buildEpaSdsRow(app, catalogById);
    if (!row || seen.has(row.key)) continue;
    seen.add(row.key);
    rows.push(row);
  }

  return rows;
}

function classifyCapaCategory(text) {
  const value = String(text || '').toLowerCase();
  if (/\b(door\s*sweep|gap|seal|crack|hole|screen|weather\s*strip|structural|penetration|vent|roof)\b/.test(value)) {
    return 'structural';
  }
  if (/\b(sanitation|drain|grease|trash|dumpster|debris|food|clutter|cardboard|spill|clean)\b/.test(value)) {
    return 'sanitation';
  }
  return 'conducive';
}

function normalizeCapaTitleKey(title) { return String(title || '').replace(/\s+/g, ' ').trim().slice(0, MAX_CAPA_TITLE_LENGTH).toLowerCase(); }
function derivedCapaId(title) { return `derived:${crypto.createHash('sha256').update(normalizeCapaTitleKey(title)).digest('hex').slice(0, 16)}`; }
function cleanManagerText(raw) { return typeof raw === 'string' ? raw.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim() : ''; }
function isUnsafeManagerText(text) { return customerCopyViolations(text).length > 0 || !validateCustomerCopy(text); }
function sanitizeManagerText(raw, maxLen) { const c = cleanManagerText(raw).slice(0, maxLen).trim(); return c && !isUnsafeManagerText(c) ? c : null; }

function validateManagerField(raw, maxLen, label) {
  const val = cleanManagerText(raw);
  if (!val || val.length > maxLen) return { error: `${label} is required (1–${maxLen} characters).` };
  return isUnsafeManagerText(val) ? { error: `${label} contains disallowed text or codes.` } : { val };
}
function validateCapaMutationInput(body) {
  const src = body && typeof body === 'object' ? body : {};
  const itemId = typeof src.itemId === 'string' ? src.itemId.replace(CONTROL_CHARS_RE, '').trim() : '';
  const action = typeof src.action === 'string' ? src.action.trim() : '';
  if (!itemId || itemId.length > 120) return { ok: false, error: 'Valid itemId is required.' };
  if (action === 'undo') {
    const expectedMarkedAt = typeof src.expectedMarkedAt === 'string' ? src.expectedMarkedAt.trim() : '';
    if (expectedMarkedAt && Number.isNaN(Date.parse(expectedMarkedAt))) return { ok: false, error: 'Valid expectedMarkedAt timestamp is required.' };
    return { ok: true, itemId, action, managerName: null, managerRole: null, expectedMarkedAt: expectedMarkedAt || null };
  }
  if (action !== 'mark_fixed') return { ok: false, error: "Action must be 'mark_fixed' or 'undo'." };
  const name = validateManagerField(src.managerName, MAX_MANAGER_NAME_LENGTH, 'Manager name');
  if (name.error) return { ok: false, error: name.error };
  const role = validateManagerField(src.managerRole, MAX_MANAGER_ROLE_LENGTH, 'Manager role');
  if (role.error) return { ok: false, error: role.error };
  return { ok: true, itemId, action, managerName: name.val, managerRole: role.val, expectedMarkedAt: null };
}

function buildCapaViewerDefaults(customer) {
  if (!customer) return null;
  const roleKey = String(customer.contact_role || '').trim().toLowerCase();
  const managerRole = ROLE_LABELS[roleKey]
    || sanitizeManagerText(roleKey.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()), MAX_MANAGER_ROLE_LENGTH)
    || 'Facility Manager';
  return { managerName: sanitizeManagerText(`${customer.first_name || ''} ${customer.last_name || ''}`, MAX_MANAGER_NAME_LENGTH) || '', managerRole };
}

function normalizePersistedCapaRow(row) {
  if (!row || !row.title) return null;
  const title = sanitizeBusinessCopy(row.title, { fallback: '' }).slice(0, MAX_CAPA_TITLE_LENGTH).trim();
  const rawDetail = row.detail ? sanitizeBusinessCopy(row.detail, { fallback: '' }) : '';
  const detail = rawDetail || null;
  if (!title) return null;
  const status = row.status === 'verified_cleared'
    ? 'verified_cleared'
    : (row.status === 'manager_marked_fixed' ? 'manager_marked_fixed' : 'open');
  const showManager = status === 'manager_marked_fixed' || status === 'verified_cleared';
  return {
    id: String(row.id),
    category: ['sanitation', 'structural', 'conducive'].includes(row.category)
      ? row.category
      : classifyCapaCategory(`${title} ${detail || ''}`),
    title,
    detail,
    status,
    statusLabel: CAPA_STATUS_LABELS[status],
    readOnly: true,
    managerName: showManager ? sanitizeManagerText(row.manager_name, MAX_MANAGER_NAME_LENGTH) : null,
    managerRole: showManager ? sanitizeManagerText(row.manager_role, MAX_MANAGER_ROLE_LENGTH) : null,
    managerMarkedAt: showManager ? (row.manager_marked_at || null) : null,
    verifiedAt: row.verified_at || null,
  };
}

const CAPA_FIELD_KEY_RE = /(sanitation|conducive|structural|damage|entry|drain|gap|remaining_concerns)/i;
const NON_CAPA_COMPLETED_FIELD_RE = /(?:_areas?|_work_completed|_completed|_serviced|_treated|_addressed|_sealed|_resolved|_cleaned|_closed|_fixed|_products?|areas_serviced|work_completed|areas_treated|entry_points_addressed)$/i;
const CAPA_CLEAR_VALUE_RE = /^(none|none observed|none noted|none found|no|no concerns|no issues|no limitations|no remaining concerns(?: observed)?|no sanitation concerns(?: noted(?: today)?)?|no obvious entry points(?: observed(?: today)?)?|clear|good|intact|n\/?a)$/i;
const CAPA_KEYWORD_RE = /(sanitation|structural|door|sweep|gap|drain|trash|dumpster|seal|clean|conducive|moisture|clutter)/i;

function extractCanonicalFindingValues(finding) {
  if (Array.isArray(finding?.value)) {
    return finding.value.map((v) => String(v == null ? '' : v).trim()).filter(Boolean);
  }
  const single = String(finding?.value == null ? '' : finding.value).trim();
  return single ? [single] : [];
}

function isClearTypedFinding(finding, parts) {
  const canonical = extractCanonicalFindingValues(finding);
  if (canonical.length > 0 && canonical.every((v) => CAPA_CLEAR_VALUE_RE.test(v))) {
    return true;
  }
  return parts.length === 1 && CAPA_CLEAR_VALUE_RE.test(parts[0]);
}

function extractTypedFindingParts(finding) {
  const parts = Array.isArray(finding?.customerValueParts) && finding.customerValueParts.length
    ? finding.customerValueParts.map((p) => String(p || '').trim()).filter(Boolean)
    : [];
  if (parts.length) return parts;
  const fallback = firstNonEmpty(finding?.customerValueLabel, finding?.value);
  return fallback ? [fallback] : [];
}

function collectTypedCapaItems(typedFindings, pushItem) {
  for (const f of Array.isArray(typedFindings) ? typedFindings : []) {
    const fKey = String(f?.fieldKey || '');
    if (!CAPA_FIELD_KEY_RE.test(fKey) || NON_CAPA_COMPLETED_FIELD_RE.test(fKey)) continue;
    const parts = extractTypedFindingParts(f);
    if (!parts.length) continue;
    if (isClearTypedFinding(f, parts)) {
      pushItem({
        key: `typed:${fKey}`,
        title: f.customerLabel || 'Facility sanitation check',
        detail: parts[0],
        status: 'verified_cleared',
      });
      continue;
    }
    parts.forEach((part, idx) => {
      if (CAPA_CLEAR_VALUE_RE.test(part)) return;
      pushItem({
        key: `typed:${fKey}:${idx}`,
        title: part,
        detail: f.customerLabel ? `Logged under ${f.customerLabel}` : null,
        status: 'open',
      });
    });
  }
}

function collectRecommendationCapaItems(recommendations, pushItem) {
  for (const [idx, rec] of (Array.isArray(recommendations) ? recommendations : []).entries()) {
    const text = typeof rec === 'string' ? rec : firstNonEmpty(rec?.text, rec?.title, rec?.recommendation);
    if (!text || !CAPA_KEYWORD_RE.test(text)) continue;
    pushItem({
      key: `rec:${idx}`,
      title: text,
      detail: typeof rec === 'object' ? (rec?.detail || null) : null,
      status: 'open',
    });
  }
}

function collectFindingCapaItems(findings, pushItem) {
  for (const [idx, finding] of (Array.isArray(findings) ? findings : []).entries()) {
    const title = firstNonEmpty(finding?.title, finding?.description);
    const detail = firstNonEmpty(finding?.recommendation, finding?.detail);
    if (!title || !CAPA_KEYWORD_RE.test(`${title} ${detail || ''}`)) continue;
    const severity = String(finding?.severity || '').toLowerCase();
    const isClear = severity === 'none' || severity === 'clear';
    pushItem({
      key: `finding:${idx}`,
      title,
      detail,
      status: isClear ? 'verified_cleared' : 'open',
    });
  }
}

function deriveCapaFromVisit({ data = {}, limit = 12 } = {}) {
  const items = [];
  const byKey = new Map();

  const pushItem = ({ title, detail = null, status = 'open', category = null }) => {
    const cleanTitle = sanitizeBusinessCopy(title, { fallback: '' }).slice(0, MAX_CAPA_TITLE_LENGTH).trim();
    if (!cleanTitle) return;
    const normKey = normalizeCapaTitleKey(cleanTitle);
    if (byKey.has(normKey)) {
      if (status === 'verified_cleared') Object.assign(byKey.get(normKey), { status, statusLabel: CAPA_STATUS_LABELS.verified_cleared });
      return;
    }
    const cleanDetail = detail ? sanitizeBusinessCopy(detail, { fallback: '' }) || null : null;
    const entry = {
      id: derivedCapaId(cleanTitle),
      category: category || classifyCapaCategory(`${cleanTitle} ${cleanDetail || ''}`),
      title: cleanTitle,
      detail: cleanDetail,
      status,
      statusLabel: CAPA_STATUS_LABELS[status] || CAPA_STATUS_LABELS.open,
      readOnly: true,
      managerName: null, managerRole: null, managerMarkedAt: null,
      verifiedAt: null,
    };
    byKey.set(normKey, entry);
    items.push(entry);
  };

  collectTypedCapaItems(data?.typedReport?.findings, pushItem);
  for (const companion of Array.isArray(data?.companionReports) ? data.companionReports : []) {
    if (companion && !companion.internalOnly) {
      collectTypedCapaItems(companion.findings, pushItem);
    }
  }
  collectRecommendationCapaItems(data?.recommendations, pushItem);
  collectFindingCapaItems(data?.findings, pushItem);
  return Number.isFinite(limit) ? items.slice(0, limit) : items;
}
const clearedCapaTitleKeys = (data = {}) => new Set(deriveCapaFromVisit({ data, limit: Infinity }).filter((d) => d.status === 'verified_cleared').map((d) => normalizeCapaTitleKey(d.title)));

function capaSummaryStatusLabel({ total, open, managerMarkedFixed }) {
  if (total === 0) return 'No open structural or sanitation items logged';
  if (open === 0 && managerMarkedFixed === 0) return 'All logged items verified clear';
  if (open === 0) return `${managerMarkedFixed} item${managerMarkedFixed === 1 ? '' : 's'} marked fixed — pending Waves verification`;
  if (managerMarkedFixed > 0) return `${open} open item${open === 1 ? '' : 's'} (${managerMarkedFixed} marked fixed, pending Waves verification)`;
  return `${open} open item${open === 1 ? '' : 's'} for facility follow-up`;
}

function applyCapaViewerPermissions(capa, { canManage = false, viewerDefaults = null } = {}) {
  if (!capa) return capa;
  const allow = Boolean(canManage);
  const items = (Array.isArray(capa.items) ? capa.items : []).map((i) => ({ ...i, readOnly: allow ? i.status === 'verified_cleared' : true }));
  return { ...capa, readOnly: !allow, canManage: allow, ...(allow && viewerDefaults ? { viewerDefaults } : {}), items };
}

function selectVisibleMissingDerived(existingCount, existingTitleKeys, derivedItems) {
  const cap = Math.max(12, existingCount);
  const seen = new Set(existingTitleKeys);
  const added = [];
  for (const item of Array.isArray(derivedItems) ? derivedItems : []) {
    if (existingCount + added.length >= cap) break;
    const key = normalizeCapaTitleKey(item.title);
    if (!seen.has(key)) { seen.add(key); added.push(item); }
  }
  return added;
}

/** Build CAPA summary + items, merging persisted rows with unpersisted derived items by normalized title (technician clear wins over stale persisted status). */
function buildCommercialCapaItems({ persistedRows = [], data = {} } = {}) {
  const allDerived = deriveCapaFromVisit({ data, limit: Infinity });
  const derived = allDerived.slice(0, 12);
  const clearedDerived = new Set(allDerived.filter((d) => d.status === 'verified_cleared').map((d) => normalizeCapaTitleKey(d.title)));
  const fromDb = (Array.isArray(persistedRows) ? persistedRows : []).map(normalizePersistedCapaRow).filter(Boolean).map((row) => (
    row.status !== 'verified_cleared' && clearedDerived.has(normalizeCapaTitleKey(row.title))
      ? { ...row, status: 'verified_cleared', statusLabel: CAPA_STATUS_LABELS.verified_cleared, readOnly: true, managerName: null, managerRole: null, managerMarkedAt: null }
      : row
  ));
  const items = [...fromDb, ...selectVisibleMissingDerived(fromDb.length, fromDb.map((i) => normalizeCapaTitleKey(i.title)), derived)];
  const total = items.length;
  const cleared = items.filter((i) => i.status === 'verified_cleared').length;
  const managerMarkedFixed = items.filter((i) => i.status === 'manager_marked_fixed').length;
  const open = items.filter((i) => i.status === 'open').length;
  return {
    readOnly: true,
    canManage: false,
    summary: {
      total, cleared, managerMarkedFixed, open,
      scorePct: total > 0 ? Math.round((cleared / total) * 100) : 100,
      statusLabel: capaSummaryStatusLabel({ total, open, managerMarkedFixed }),
    },
    items,
  };
}

const STATION_STATUS_LABELS = {
  activity: 'Activity Logged',
  inaccessible: 'Not Accessible',
  not_checked: 'Not Checked This Visit',
  serviced: 'Serviced',
  setup: 'Set This Visit',
  ok: 'Clear',
};

function normalizeStationStatus(rawStatus, isInitialSetup = false) {
  const value = String(rawStatus == null ? '' : rawStatus).trim().toLowerCase();
  if (!value || value === 'unknown' || value === 'unchecked' || value === 'not_checked') return 'not_checked';
  if (isInitialSetup && value === 'ok') return 'setup';
  if (Object.prototype.hasOwnProperty.call(STATION_STATUS_LABELS, value)) return value;
  return 'not_checked';
}

function stationSummaryCopy({
  networkTotal,
  checkedCount,
  exceptionCount,
  uncheckedCount,
  setupCount,
  setupCountVerified,
  stationCount,
  setupWords = 'trap',
}) {
  const plural = networkTotal === 1 ? '' : 's';
  if (exceptionCount > 0) {
    return `${exceptionCount} facility station${exceptionCount === 1 ? '' : 's'} flagged first out of ${networkTotal} on site`;
  }
  if (setupCount > 0) {
    return setupCountVerified ? `${stationCount} ${setupWords}${stationCount === 1 ? '' : 's'} placed this visit` : 'Traps placed this visit.';
  }
  if (uncheckedCount > 0) {
    return checkedCount > 0
      ? `${checkedCount} of ${networkTotal} facility station${plural} checked (${uncheckedCount} without a check recorded this visit)`
      : `${networkTotal} facility station${plural} on file (no checks recorded this visit)`;
  }
  return `${networkTotal} facility station${plural} monitored — all clear`;
}

function sanitizeStationLabel(station) {
  const fallback = station?.number != null
    ? `Station #${station.number}`
    : (station?.id != null ? `Station #${station.id}` : 'Monitoring station');
  const cleaned = station?.label ? sanitizeBusinessCopy(station.label, { fallback: '' }) : '';
  return cleaned || fallback;
}

/**
 * Sort facility bait stations exceptions-first (activity -> inaccessible -> not_checked -> serviced -> setup -> ok).
 */
function buildFacilityStationOverview(stationMap) {
  if (!stationMap || !Array.isArray(stationMap.stations) || !stationMap.stations.length) return null;
  const isInitialSetup = stationMap.summary?.installed || (stationMap.initialSetup === true && stationMap.program === 'trapping');
  const setupCountVerified = stationMap.setupCountVerified !== false;
  const stations = stationMap.stations
    .map((s) => {
      const status = normalizeStationStatus(s.status, isInitialSetup);
      const label = sanitizeStationLabel(s);
      const numberLabel = s.number != null ? `S-${String(s.number).padStart(2, '0')}` : label;
      const cleanNotes = s.notes ? sanitizeBusinessCopy(s.notes, { fallback: '' }) : '';
      return {
        id: String(s.id ?? s.number ?? label),
        code: numberLabel,
        label,
        status,
        statusLabel: STATION_STATUS_LABELS[status] || STATION_STATUS_LABELS.not_checked,
        notes: cleanNotes || null,
      };
    })
    .sort((a, b) => (STATION_PRIORITY[a.status] ?? 9) - (STATION_PRIORITY[b.status] ?? 9));

  const networkTotal = Math.max(stations.length, Number(stationMap.summary?.total) || 0);
  const exceptionCount = stations.filter((s) => s.status === 'activity' || s.status === 'inaccessible').length;
  const notCheckedCount = stations.filter((s) => s.status === 'not_checked').length;
  const setupCount = stations.filter((s) => s.status === 'setup').length;
  const uncheckedCount = setupCount > 0
    ? notCheckedCount
    : notCheckedCount + Math.max(0, networkTotal - stations.length);
  const checkedCount = Math.max(0, networkTotal - uncheckedCount);

  return {
    program: stationMap.program || 'rodent',
    initialSetup: !!isInitialSetup,
    setupCountVerified,
    total: networkTotal,
    checkedCount,
    exceptionCount,
    notCheckedCount: uncheckedCount,
    setupCount,
    summaryLine: stationSummaryCopy({
      networkTotal,
      checkedCount,
      exceptionCount,
      uncheckedCount,
      setupCount,
      setupCountVerified,
      stationCount: stations.length,
      setupWords: { termite: 'bait station', rodent: 'bait station' }[stationMap.program],
    }),
    stations,
  };
}

function buildAuditHeader({ data, service, customer, property, openCount, managerMarkedFixedCount = 0 }) {
  const businessName = firstNonEmpty(customer?.company_name, property?.label, data.customerName) || 'Commercial Partner';
  const statusLabel = openCount > 0
    ? 'Follow-Up Items Noted'
    : (managerMarkedFixedCount > 0 ? 'Pending Waves Verification' : 'Audit Ready');
  return {
    businessName,
    facilityAddress: data.serviceAddress || null,
    serviceDate: firstNonEmpty(data.serviceDate, service?.service_date),
    serviceTypeLabel: firstNonEmpty(data.serviceType, service?.service_type) || 'Commercial Service',
    fdacsLicense: FDACS_COMMERCIAL_LICENSE,
    applicatorName: data.technicianName || null,
    applicatorFdacsId: data.applicatorFdacsId || null,
    statusLabel,
  };
}

function buildCommercialPartnerPayload({
  data = {},
  service = null,
  customer = null,
  property = null,
  catalogRows = [],
  persistedCapaRows = [],
  mode = 'live',
  preview = false,
  gateLive = false,
} = {}) {
  if (!gateLive || mode !== 'live' || !isCommercialServiceReport({ service, customer, property })) {
    return null;
  }

  const catalogById = new Map((Array.isArray(catalogRows) ? catalogRows : []).map((r) => [String(r.id), r]));
  const capa = buildCommercialCapaItems({ persistedRows: persistedCapaRows, data });
  const rawAdvisory = data.advisory?.pet_advisory || 'Keep staff and guests clear of treated areas until sprays have dried.';

  return {
    enabled: true,
    mode: preview ? 'read_only_capa' : 'interactive_capa',
    interactiveCapable: !preview,
    auditHeader: buildAuditHeader({
      data,
      service,
      customer,
      property,
      openCount: capa.summary.open,
      managerMarkedFixedCount: capa.summary.managerMarkedFixed,
    }),
    businessAdvisory: sanitizeBusinessCopy(rawAdvisory),
    epaSdsPacket: buildEpaSdsPacket({ applications: data.applications, catalogById }),
    capa,
    facilityStations: buildFacilityStationOverview(data.stationMap),
    inspectorShare: {
      canCreateLink: !preview && Boolean(service?.id),
    },
  };
}

async function resolveOrMaterializeCapaTarget(trx, { service, itemId, action, derivedItems, clearedTitleKeys = null }) {
  const derived = Array.isArray(derivedItems) ? derivedItems : [];
  const clearedKeys = new Set([...(clearedTitleKeys || []), ...derived.filter((d) => d.status === 'verified_cleared').map((d) => normalizeCapaTitleKey(d.title))]);
  const reconcile = (row) => (row && row.status !== 'verified_cleared' && clearedKeys.has(normalizeCapaTitleKey(row.title)) ? { ...row, status: 'verified_cleared' } : row);
  let rows = await trx('commercial_capa_items').where({ service_record_id: service.id }).orderBy('created_at', 'asc');
  const direct = rows.find((r) => String(r.id) === itemId);
  if (direct) return { target: reconcile(direct), rows };
  const derivedMatch = derived.find((d) => d.id === itemId);
  if (!derivedMatch) return { target: null, rows };
  const targetKey = normalizeCapaTitleKey(derivedMatch.title);
  const existingByTitle = rows.find((r) => normalizeCapaTitleKey(r.title) === targetKey);
  if (existingByTitle) return { target: reconcile(existingByTitle), rows };
  const visibleRows = rows.map(normalizePersistedCapaRow).filter(Boolean);
  const visibleMissing = selectVisibleMissingDerived(visibleRows.length, visibleRows.map((r) => normalizeCapaTitleKey(r.title)), derived);
  if (!visibleMissing.some((d) => normalizeCapaTitleKey(d.title) === targetKey)) return { target: null, rows };
  if (derivedMatch.status === 'verified_cleared') return { target: { ...derivedMatch, status: 'verified_cleared' }, rows };
  if (action === 'undo') return { target: { ...derivedMatch, status: 'open' }, rows };
  await trx('commercial_capa_items').insert({
    service_record_id: service.id, customer_id: service.customer_id || null, category: derivedMatch.category,
    title: String(derivedMatch.title || '').slice(0, MAX_CAPA_TITLE_LENGTH), detail: derivedMatch.detail || null,
    status: 'open', source: 'derived',
  });
  rows = await trx('commercial_capa_items').where({ service_record_id: service.id }).orderBy('created_at', 'asc');
  return { target: rows.find((r) => normalizeCapaTitleKey(r.title) === targetKey) || null, rows };
}

function undoTimestampMatches(target, expectedMarkedAt) {
  if (!target.manager_marked_at) return true;
  const exp = expectedMarkedAt ? Date.parse(expectedMarkedAt) : Number.NaN;
  const act = new Date(target.manager_marked_at).getTime();
  return !Number.isNaN(exp) && !Number.isNaN(act) && exp === act;
}
async function applyCapaStatusMutation(trx, { serviceId, target, currentRows, action, managerName, managerRole, expectedMarkedAt }) {
  if (!target || !normalizePersistedCapaRow(target)) return { status: 404, error: 'CAPA item not found' };
  if (target.status === 'verified_cleared') return { status: 409, error: 'This item has already been verified clear by Waves and cannot be modified.' };
  if (action === 'undo' && target.status === 'open') return { status: 200, rows: currentRows };
  if (action === 'undo' && !undoTimestampMatches(target, expectedMarkedAt)) return { status: 409, error: 'This sign-off was updated by another manager. Refresh to view the latest sign-off.' };
  if (action === 'mark_fixed' && target.status === 'manager_marked_fixed') {
    const same = normalizeCapaTitleKey(target.manager_name) === normalizeCapaTitleKey(managerName) && normalizeCapaTitleKey(target.manager_role) === normalizeCapaTitleKey(managerRole);
    return same ? { status: 200, rows: currentRows } : { status: 409, error: 'This item was already marked fixed. Refresh to view the current sign-off.' };
  }
  const now = new Date();
  const patch = action === 'mark_fixed'
    ? { status: 'manager_marked_fixed', manager_name: managerName, manager_role: managerRole, manager_marked_at: now, updated_at: now }
    : { status: 'open', manager_name: null, manager_role: null, manager_marked_at: null, updated_at: now };
  const where = action === 'mark_fixed' ? { id: target.id, service_record_id: serviceId, status: 'open' } : { id: target.id, service_record_id: serviceId, status: 'manager_marked_fixed', ...(target.manager_marked_at ? { manager_marked_at: target.manager_marked_at } : {}) };
  if (!(await trx('commercial_capa_items').where(where).update(patch))) return { status: 409, error: 'This item status changed. Refresh to view the latest status.' };
  return { status: 200, rows: await trx('commercial_capa_items').where({ service_record_id: serviceId }).orderBy('created_at', 'asc') };
}
async function mutateCommercialCapaItem(knex, { service, itemId, action, managerName = null, managerRole = null, expectedMarkedAt = null, viewerCustomerId = null, derivedItems = [], clearedTitleKeys = null, verifyLocked = null }) {
  return knex.transaction(async (trx) => {
    for (const cid of [...new Set([viewerCustomerId, service.customer_id].filter(Boolean))].sort()) await trx('customers').where({ id: cid }).forShare().first('id');
    if (service.scheduled_service_id) await trx('scheduled_services').where({ id: service.scheduled_service_id }).forShare().first('id');
    const locked = await trx('service_records').where({ id: service.id }).forUpdate().first('id', 'customer_id', 'scheduled_service_id', 'service_type', 'report_template_version', 'structured_notes', 'service_data', 'technician_notes', 'updated_at');
    if (!locked || locked.report_template_version !== 'service_report_v1' || String(locked.customer_id) !== String(service.customer_id)) return { status: 404, error: 'Report not found' };
    const lockVerdict = typeof verifyLocked === 'function' ? await verifyLocked(trx, locked) : { ok: true };
    if (lockVerdict && lockVerdict.ok === false) return { status: lockVerdict.status || 404, error: lockVerdict.error || 'Report not found' };
    const { target, rows: currentRows } = await resolveOrMaterializeCapaTarget(trx, { service, itemId, action, derivedItems, clearedTitleKeys });
    return applyCapaStatusMutation(trx, { serviceId: service.id, target, currentRows, action, managerName, managerRole, expectedMarkedAt });
  });
}

function hashInspectorToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken || '')).digest('hex');
}

async function mintInspectorLink(knex, serviceRecordId, { createdByRole = 'customer_report' } = {}) {
  return knex.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`sr-inspector-links:${serviceRecordId}`]);
    const existing = await trx('service_report_inspector_links')
      .where({ service_record_id: serviceRecordId })
      .whereNull('revoked_at')
      .orderBy('created_at', 'asc')
      .select('id');

    if (existing.length >= MAX_ACTIVE_INSPECTOR_LINKS_PER_RECORD) {
      const toRevoke = existing.slice(0, existing.length - MAX_ACTIVE_INSPECTOR_LINKS_PER_RECORD + 1).map((r) => r.id);
      if (toRevoke.length) {
        await trx('service_report_inspector_links')
          .whereIn('id', toRevoke)
          .update({ revoked_at: knex.fn.now() });
      }
    }

    const inspectorToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashInspectorToken(inspectorToken);
    await trx('service_report_inspector_links').insert({
      service_record_id: serviceRecordId,
      token_hash: tokenHash,
      created_by_role: createdByRole,
    });

    return {
      inspectorToken,
      inspectorPath: `/report/inspector/${inspectorToken}`,
    };
  });
}

async function resolveInspectorLink(knex, rawToken) {
  if (!INSPECTOR_TOKEN_RE.test(String(rawToken || ''))) return null;
  const tokenHash = hashInspectorToken(rawToken);
  return knex('service_report_inspector_links')
    .where({ token_hash: tokenHash })
    .whereNull('revoked_at')
    .first('id', 'service_record_id', 'created_at');
}

function sanitizeInspectorStationMap(stationMap) {
  if (!stationMap?.available) return null;
  return {
    available: true,
    program: stationMap.program,
    summary: stationMap.summary,
    ...(stationMap.initialSetup === true ? { initialSetup: true } : {}),
    ...(stationMap.setupCountVerified === false ? { setupCountVerified: false } : {}),
    stations: Array.isArray(stationMap.stations)
      ? stationMap.stations.map((s) => ({
        ...s,
        label: sanitizeStationLabel(s),
        notes: s.notes ? sanitizeBusinessCopy(s.notes, { fallback: '' }) || null : null,
      }))
      : [],
    image: stationMap.image,
  };
}

/**
 * Strict allowlist DTO for read-only health/food-safety inspector view.
 * Explicitly omits customer email, phone, billing/prices, upsells, and tokens.
 */
function buildInspectorReadOnlyPayload({ data = {}, commercialPartner = null } = {}) {
  if (!commercialPartner) return null;
  const applications = (Array.isArray(data.applications) ? data.applications : []).map((app) => ({
    name: app?.product?.name || null,
    activeIngredient: app?.product?.active_ingredient || null,
    epaReg: formatEpaRegDisplay(app?.product?.epa_reg || app?.product?.epa_reg_number),
    method: app?.method || null,
    applicationArea: sanitizeApplicationArea(app?.applicationArea),
    targets: (Array.isArray(app?.targets) ? app.targets : [])
      .map((t) => sanitizeBusinessCopy(t, { fallback: '' }))
      .filter(Boolean),
  })).filter((app) => app.name);

  return {
    inspectorMode: true,
    readOnly: true,
    auditHeader: commercialPartner.auditHeader,
    businessAdvisory: commercialPartner.businessAdvisory,
    epaSdsPacket: commercialPartner.epaSdsPacket,
    capa: applyCapaViewerPermissions(
      { summary: commercialPartner.capa?.summary || { total: 0, cleared: 0, managerMarkedFixed: 0, open: 0, scorePct: 100 }, items: commercialPartner.capa?.items || [] },
      { canManage: false },
    ),
    facilityStations: commercialPartner.facilityStations,
    stationMap: sanitizeInspectorStationMap(data.stationMap),
    visitSummary: data.summary
      ? sanitizeBusinessCopy(data.summary, { fallback: 'Commercial service completed and documented for audit readiness.' })
      : null,
    serviceDate: data.serviceDate || null,
    serviceType: data.serviceType || null,
    applications,
  };
}

module.exports = {
  INSPECTOR_TOKEN_RE,
  FDACS_COMMERCIAL_LICENSE,
  isCommercialServiceReport,
  sanitizeBusinessCopy,
  safeHttpsUrl,
  buildEpaSdsPacket,
  deriveCapaFromVisit,
  clearedCapaTitleKeys,
  buildCommercialCapaItems,
  applyCapaViewerPermissions,
  validateCapaMutationInput,
  buildCapaViewerDefaults,
  mutateCommercialCapaItem,
  buildFacilityStationOverview,
  buildCommercialPartnerPayload,
  hashInspectorToken,
  mintInspectorLink,
  resolveInspectorLink,
  buildInspectorReadOnlyPayload,
};
