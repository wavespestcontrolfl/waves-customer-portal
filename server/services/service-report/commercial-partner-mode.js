/**
 * Phase 3 — Commercial Partner Mode (server/services/service-report/commercial-partner-mode.js).
 *
 * Pure + narrow DB helpers for live commercial service reports and read-only
 * health-inspector share links. Strictly gated behind GATE_COMMERCIAL_REPORT_MODE
 * (`commercialReportModeLive()`) and strictly live-web-only (`mode === 'live'`),
 * keeping ServiceReportDocument (simple emailed PDF) and legal WDO / Pre-Slab
 * documents (`/report/project/:token`) 100% untouched.
 *
 * CAPA mode in Phase 3 is read-only (`capa read only`, Owner Queue row 60
 * provisional ruling): zero customer/inspector CAPA mutation routes exist.
 */

const crypto = require('crypto');
const { isCommercialProperty } = require('../pricing-engine/commercial-helpers');
const { validateCustomerCopy } = require('./customer-copy-forbidden');
const { customerCopyViolations } = require('./technician-report-copy');

const INSPECTOR_TOKEN_RE = /^[a-f0-9]{64}$/i;
const MAX_ACTIVE_INSPECTOR_LINKS_PER_RECORD = 5;
const FDACS_COMMERCIAL_LICENSE = 'JB351547';
const DEFAULT_BUSINESS_SAFE_FALLBACK = 'Follow label directions and keep staff and guests clear of treated areas until dry.';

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

function normalizePersistedCapaRow(row) {
  if (!row || !row.title) return null;
  const title = sanitizeBusinessCopy(row.title, { fallback: '' });
  const rawDetail = row.detail ? sanitizeBusinessCopy(row.detail, { fallback: '' }) : '';
  const detail = rawDetail || null;
  if (!title) return null;
  const status = row.status === 'verified_cleared' ? 'verified_cleared' : 'open';
  return {
    id: String(row.id),
    category: ['sanitation', 'structural', 'conducive'].includes(row.category)
      ? row.category
      : classifyCapaCategory(`${title} ${detail || ''}`),
    title,
    detail,
    status,
    statusLabel: status === 'verified_cleared' ? 'Verified Clear' : 'Open — Waves Verifies Next Visit',
    readOnly: true,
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

function deriveCapaFromVisit({ data = {} } = {}) {
  const items = [];
  const seen = new Set();

  const pushItem = ({ key, title, detail = null, status = 'open', category = null }) => {
    const cleanTitle = sanitizeBusinessCopy(title, { fallback: '' });
    if (!cleanTitle) return;
    const normKey = cleanTitle.toLowerCase();
    if (seen.has(normKey)) return;
    seen.add(normKey);
    const cleanDetail = detail ? sanitizeBusinessCopy(detail, { fallback: '' }) || null : null;
    items.push({
      id: key,
      category: category || classifyCapaCategory(`${cleanTitle} ${cleanDetail || ''}`),
      title: cleanTitle,
      detail: cleanDetail,
      status,
      statusLabel: status === 'verified_cleared' ? 'Verified Clear' : 'Open — Waves Verifies Next Visit',
      readOnly: true,
      verifiedAt: null,
    });
  };

  collectTypedCapaItems(data?.typedReport?.findings, pushItem);
  for (const companion of Array.isArray(data?.companionReports) ? data.companionReports : []) {
    if (companion && !companion.internalOnly) {
      collectTypedCapaItems(companion.findings, pushItem);
    }
  }
  collectRecommendationCapaItems(data?.recommendations, pushItem);
  collectFindingCapaItems(data?.findings, pushItem);
  return items.slice(0, 12);
}

/**
 * Build read-only CAPA summary + items list.
 */
function buildCommercialCapaItems({ persistedRows = [], data = {} } = {}) {
  const fromDb = (Array.isArray(persistedRows) ? persistedRows : [])
    .map(normalizePersistedCapaRow)
    .filter(Boolean);
  const items = fromDb.length ? fromDb : deriveCapaFromVisit({ data });
  const total = items.length;
  const cleared = items.filter((item) => item.status === 'verified_cleared').length;
  const open = total - cleared;
  const scorePct = total > 0 ? Math.round((cleared / total) * 100) : 100;

  return {
    readOnly: true,
    summary: {
      total,
      cleared,
      open,
      scorePct,
      statusLabel: total === 0
        ? 'No open structural or sanitation items logged'
        : (open === 0 ? 'All logged items verified clear' : `${open} open item${open === 1 ? '' : 's'} for facility follow-up`),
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
}) {
  const plural = networkTotal === 1 ? '' : 's';
  if (exceptionCount > 0) {
    return `${exceptionCount} facility station${exceptionCount === 1 ? '' : 's'} flagged first out of ${networkTotal} on site`;
  }
  if (setupCount > 0) {
    return setupCountVerified ? `${stationCount} trap${stationCount === 1 ? '' : 's'} placed this visit` : 'Traps placed this visit.';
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
  const isInitialSetup = stationMap.initialSetup === true && stationMap.program === 'trapping';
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
    initialSetup: isInitialSetup,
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
    }),
    stations,
  };
}

function buildAuditHeader({ data, service, customer, property, openCount }) {
  const businessName = firstNonEmpty(customer?.company_name, property?.label, data.customerName) || 'Commercial Partner';
  return {
    businessName,
    facilityAddress: data.serviceAddress || null,
    serviceDate: firstNonEmpty(data.serviceDate, service?.service_date),
    serviceTypeLabel: firstNonEmpty(data.serviceType, service?.service_type) || 'Commercial Service',
    fdacsLicense: FDACS_COMMERCIAL_LICENSE,
    applicatorName: data.technicianName || null,
    applicatorFdacsId: data.applicatorFdacsId || null,
    statusLabel: openCount > 0 ? 'Follow-Up Items Noted' : 'Audit Ready',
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
    mode: 'read_only_capa',
    interactiveCapable: false,
    auditHeader: buildAuditHeader({
      data,
      service,
      customer,
      property,
      openCount: capa.summary.open,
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
    capa: {
      ...commercialPartner.capa,
      readOnly: true,
    },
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
  buildCommercialCapaItems,
  buildFacilityStationOverview,
  buildCommercialPartnerPayload,
  hashInspectorToken,
  mintInspectorLink,
  resolveInspectorLink,
  buildInspectorReadOnlyPayload,
};
