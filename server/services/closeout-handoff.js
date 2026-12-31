// server/services/closeout-handoff.js
//
// Phase 1B Part 1 helpers:
// 1. loadLastTechHandoff: loads a safe, 1-line summary of the previous completed
//    visit note on the same customer/property/service line (access codes redacted).
// 2. flagShortDwellIfNeeded: posts a quiet owner-only Activity digest row when a
//    live treatment closeout finishes in under 8 minutes from arrival.
const db = require('../models/db');
const featureGates = require('../config/feature-gates');
const logger = require('./logger');
const { redactAccessCodes } = require('./context-aggregator');
const { breaksAlertRules, cutAtWord } = require('./admin-alert-compose');
const { deliverOpsDigest } = require('./ops-digest');
const { detectServiceLine } = require('./service-report/service-line-configs');
const { PROPERTY_SCOPE_COLUMNS } = require('./service-report/same-line-visit');
const { resolveVisitPropertyScope, sameResolvedProperty } = require('./service-report/visit-property-scope');
const { dateOnlyString, formatDateOnly } = require('../utils/date-only');
const { loadPhase2VisitContext } = require('./closeout-hotspots');

const HANDOFF_MAX_CHARS = 140;
const SHORT_DWELL_MINUTES = 8;
const CANDIDATE_PAGE_SIZE = 25;
const MAX_CANDIDATE_PAGES = 40;
const NON_TREATMENT_KEY_RE = /(assessment|consult|estimate|inspection|inspect|\bwdo\b|callback|re_service|reservice|monitor|audit|sample|certificate)/i;
const ARRIVAL_FIELDS = ['actual_start_time', 'check_in_time', 'arrived_at', 'on_site_at'];
const meetsDwellThreshold = (minutes) => minutes != null && Number(minutes) >= SHORT_DWELL_MINUTES;

function formatShortDate(dateValue) {
  return formatDateOnly(dateValue, { month: 'short', day: 'numeric', year: undefined, timeZone: 'UTC' });
}

function summarizeHandoffNote(rawNote) {
  const cleaned = redactAccessCodes(String(rawNote || ''))
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cutAtWord(cleaned, HANDOFF_MAX_CHARS);
}

function matchesHandoffServiceLine(row, { serviceLine, serviceType }) {
  if (row.service_line) return row.service_line === serviceLine;
  if (detectServiceLine(row.service_type) === serviceLine) return true;
  if (!serviceType) return false;
  return String(row.service_type || '').trim().toLowerCase() === String(serviceType).trim().toLowerCase();
}

async function resolveCurrentVisitRow(knex, { currentVisit, excludeServiceId, propertyId }) {
  if (currentVisit) return currentVisit;
  if (excludeServiceId) {
    const visitRow = await knex('scheduled_services')
      .where({ id: excludeServiceId })
      .first(...PROPERTY_SCOPE_COLUMNS)
      .catch(() => null);
    if (visitRow) return visitRow;
  }
  return propertyId ? { property_id: propertyId } : null;
}

async function findMatchingHandoffRow(rows, { knex, currentScope, caches, serviceLine, serviceType }) {
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!matchesHandoffServiceLine(row, { serviceLine, serviceType })) continue;
    const rowScope = await resolveVisitPropertyScope(row, knex, caches);
    if (!rowScope?.key || !sameResolvedProperty(currentScope.key, rowScope.key)) continue;
    const summary = summarizeHandoffNote(row.technician_notes);
    if (!summary) continue;
    return {
      date: formatShortDate(row.service_date),
      techName: String(row.tech_name || '').trim() || null,
      summary,
    };
  }
  return null;
}

async function loadHandoffCandidatePage({ knex, customerId, serviceLine, excludeServiceId, beforeYmd, ssColumns, offset }) {
  const query = knex('service_records as sr')
    .join('scheduled_services as ss', 'ss.id', 'sr.scheduled_service_id')
    .leftJoin('technicians as t', 't.id', 'ss.technician_id')
    .where('sr.customer_id', customerId)
    .where('sr.status', 'completed')
    .where((q) => q.where('sr.service_line', serviceLine).orWhereNull('sr.service_line'));
  if (excludeServiceId) query.whereNot('sr.scheduled_service_id', excludeServiceId);
  if (beforeYmd) query.where('sr.service_date', '<=', beforeYmd);

  const ordered = query
    .orderBy('sr.service_date', 'desc')
    .orderBy('sr.created_at', 'desc')
    .orderBy('sr.id', 'desc');
  if (offset > 0 && typeof ordered.offset === 'function') ordered.offset(offset);
  if (typeof ordered.limit === 'function') ordered.limit(CANDIDATE_PAGE_SIZE);
  return ordered.select('sr.id', 'sr.service_date', 'sr.technician_notes', 'sr.structured_notes', 'sr.service_type', 'sr.service_line', 't.name as tech_name', ...ssColumns);
}

async function scanHandoffPages({ knex, currentScope, caches, customerId, serviceLine, serviceType, excludeServiceId, beforeDate }) {
  const ssColumns = PROPERTY_SCOPE_COLUMNS.map((col) => `ss.${col}`);
  const beforeYmd = dateOnlyString(beforeDate);
  let offset = 0;

  for (let page = 0; page < MAX_CANDIDATE_PAGES; page += 1) {
    const rows = await loadHandoffCandidatePage({
      knex, customerId, serviceLine, excludeServiceId, beforeYmd, ssColumns, offset,
    });
    if (!Array.isArray(rows) || !rows.length) return null;

    const match = await findMatchingHandoffRow(rows, { knex, currentScope, caches, serviceLine, serviceType });
    if (match) return match;
    if (rows.length < CANDIDATE_PAGE_SIZE) return null;
    offset += CANDIDATE_PAGE_SIZE;
  }
  return null;
}

/**
 * Load a single-line handoff summary from the prior completed visit on the
 * matching customer/property/service line. Uses the shared visit-property
 * resolver so ambiguous missing-property accounts omit the strip, mirrors
 * legacy null service_line fallback via service_type, and pages past non-matching
 * properties until a match or exhaustion. Fails soft to null.
 */
async function loadLastTechHandoff({
  knex = db,
  customerId,
  propertyId = null,
  serviceLine,
  serviceType = null,
  excludeServiceId = null,
  beforeDate = null,
  currentVisit = null,
} = {}) {
  if (!customerId || !serviceLine) return null;
  try {
    const caches = { propertyById: new Map(), estimateById: new Map() };
    const visitRow = await resolveCurrentVisitRow(knex, { currentVisit, excludeServiceId, propertyId });
    const currentScope = visitRow ? await resolveVisitPropertyScope(visitRow, knex, caches) : null;
    if (!currentScope?.key) return null;

    return await scanHandoffPages({
      knex, currentScope, caches, customerId, serviceLine, serviceType, excludeServiceId, beforeDate,
    });
  } catch (err) {
    logger.warn(`[closeout-handoff] unavailable for customer ${customerId}: ${err?.code || err?.name || 'Error'}`);
    return null;
  }
}

function sanitizeAlertSegment(text, fallback) {
  const cleaned = String(text || '')
    .replace(/[[\]!]/g, '')
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, '')
    .replace(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g, ' ')
    .replace(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g, ' ')
    .replace(/\.\s+(?=[A-Z])/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || breaksAlertRules(cleaned)) return fallback;
  return cleaned;
}

function isShortDwellTreatmentStop({ svc, isBackfill, isIncomplete, completionProfile }) {
  if (!svc?.id || isBackfill || isIncomplete || svc.is_callback === true) return false;
  if (!completionProfile || completionProfile.completionMode !== 'service_report') return false;
  if (completionProfile.projectBacked || completionProfile.specialProject || completionProfile.requiresProject) return false;
  if (completionProfile.createsServiceRecord === false || completionProfile.category === 'inspection') return false;
  const descriptors = [
    completionProfile.serviceKey,
    completionProfile.findingsType,
    completionProfile.projectType,
    completionProfile.category,
    svc.service_key,
    svc.service_type,
  ];
  return !descriptors.some((value) => NON_TREATMENT_KEY_RE.test(String(value || '').trim()));
}

function computeDwellMinutes(onSiteAt, completionEndedAt) {
  if (!onSiteAt || !completionEndedAt) return null;
  const startMs = onSiteAt instanceof Date ? onSiteAt.getTime() : Date.parse(onSiteAt);
  const endMs = completionEndedAt instanceof Date ? completionEndedAt.getTime() : Date.parse(completionEndedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return null;
  return Math.floor((endMs - startMs) / 60000);
}

function buildShortDwellWhy({ svc, elapsedMinutes }) {
  const rawTech = String(svc.tech_name || '').trim().split(/\s+/)[0] || 'Technician';
  const rawCustomer = [svc.first_name, svc.last_name].filter(Boolean).join(' ').trim() || 'Customer';
  const rawService = String(svc.service_type || 'treatment').trim();
  const tech = cutAtWord(sanitizeAlertSegment(rawTech, 'Technician'), 24);
  const customer = cutAtWord(sanitizeAlertSegment(rawCustomer, 'a customer'), 32);
  const service = cutAtWord(sanitizeAlertSegment(rawService, 'treatment'), 30);
  const candidate = cutAtWord(`${tech} closed ${customer} (${service}) in ${elapsedMinutes} min.`, 110);
  return breaksAlertRules(candidate)
    ? `Tech closed a treatment stop in ${elapsedMinutes} min.`
    : candidate;
}

function evaluateShortDwell({ svc, completionEndedAt, effectiveTimeOnSite, isBackfill, isIncomplete, completionProfile }) {
  if (!isShortDwellTreatmentStop({ svc, isBackfill, isIncomplete, completionProfile })) {
    return { eligible: false, reason: 'not_eligible' };
  }
  if (meetsDwellThreshold(svc.time_on_site_adjusted_minutes)) {
    return { eligible: false, reason: 'adjusted_above_threshold' };
  }
  if (meetsDwellThreshold(effectiveTimeOnSite)) {
    return { eligible: false, reason: 'duration_ok_or_missing' };
  }
  const arrivalField = ARRIVAL_FIELDS.find((key) => Boolean(svc[key]));
  const elapsedMinutes = computeDwellMinutes(arrivalField ? svc[arrivalField] : null, completionEndedAt);
  if (elapsedMinutes == null || elapsedMinutes >= SHORT_DWELL_MINUTES) {
    return { eligible: false, reason: 'duration_ok_or_missing' };
  }
  return { eligible: true, elapsedMinutes };
}

function buildShortDwellDigestInput({ svc, record, elapsedMinutes }) {
  const headline = 'Schedule — Short stop under 8 min';
  const summary = buildShortDwellWhy({ svc, elapsedMinutes });
  return {
    key: 'short-stop',
    subject: 'FYI: Short stop under 8 min',
    headline,
    summary,
    text: `${headline}\n${summary}`,
    audience: 'fyi',
    link: '/admin/dispatch',
    dedupeKey: `short-dwell:${svc.id}`,
    metadata: {
      ownerOnly: true,
      severity: 'fyi',
      serviceId: String(svc.id),
      serviceRecordId: record?.id ? String(record.id) : null,
      elapsedMinutes,
      technicianId: svc.technician_id || null,
    },
    sendEmail: async () => ({ ok: false, error: 'in_app_only' }),
  };
}

function isInAppDigestDelivered(delivery) {
  if (!delivery || delivery.ok !== true) return false;
  if (delivery.channel && delivery.channel !== 'in_app') return false;
  if (Object.prototype.hasOwnProperty.call(delivery, 'id') && !delivery.id) return false;
  return true;
}

/**
 * Record a quiet, owner-only Activity digest item via deliverOpsDigest when a
 * live treatment stop completes in under 8 minutes from arrival. Never rings
 * the phone bell, never sends email, and never throws or blocks closeout.
 */
async function flagShortDwellIfNeeded({
  svc,
  record = null,
  completionEndedAt = new Date(),
  effectiveTimeOnSite = null,
  isBackfill = false,
  isIncomplete = false,
  completionProfile = null,
  sendDigest = deliverOpsDigest,
} = {}) {
  if (featureGates.fastCompletePhase1Live?.() !== true) {
    return { flagged: false, reason: 'gate_off' };
  }
  try {
    const verdict = evaluateShortDwell({ svc, completionEndedAt, effectiveTimeOnSite, isBackfill, isIncomplete, completionProfile });
    if (!verdict.eligible) return { flagged: false, reason: verdict.reason };

    const { elapsedMinutes } = verdict;
    const delivery = await sendDigest(buildShortDwellDigestInput({ svc, record, elapsedMinutes }));
    if (!isInAppDigestDelivered(delivery)) return { flagged: false, reason: 'not_delivered' };
    return { flagged: true, elapsedMinutes };
  } catch (err) {
    logger.warn(`[closeout-handoff] short-dwell flag failed for ${svc?.id}: ${err?.message || err}`);
    return { flagged: false, reason: 'error' };
  }
}

/**
 * Shared context-endpoint spread helper telling Fast Complete sheets whether
 * GATE_FAST_COMPLETE_PHASE1 is live. Omitted while dark so off responses match
 * pre-Phase-1 payloads byte-for-byte.
 */
function phase1ContextField() {
  return featureGates.fastCompletePhase1Live?.() === true ? { fastCompletePhase1: true } : {};
}

const RECENT_COMMS_MAX_ITEMS = 3;
const RECENT_COMMS_MAX_CHARS = 180;
// The words behind a tap on the sheet: long enough for a whole text.
const MESSAGE_MAX_CHARS = 1000;
const CALL_PROVENANCE_RE = /\s*\((?:the customer called|Waves called the customer|caller unknown);\s*[^)]*\)/i;
const RECENT_COMM_NON_SMS_RE = /^(Call|Customer email)\s+(\d{4}-\d{2}-\d{2}):\s+(.+)$/;

const recentCallsAllowed = () => featureGates.reportWriterRulesLive?.() === true && featureGates.techReportCallCommsLive?.() === true;
const techVisitTextsAllowed = () => featureGates.techVisitTextsLive?.() === true;

const COMM_SOURCES = { Call: 'Call', 'Customer email': 'Email', 'Customer text': 'Text' };
const recentCommEntry = (label, day, ts, body) => ({
  day,
  ts,
  source: COMM_SOURCES[label],
  text: cutAtWord(body, MESSAGE_MAX_CHARS),
  line: cutAtWord(`${label} ${day}: ${body}`, RECENT_COMMS_MAX_CHARS),
});

function screenNonSmsCommLine(rawLine, codes, screenBody) {
  const cleaned = String(rawLine || '').replace(CALL_PROVENANCE_RE, '').replace(/\s+/g, ' ').trim();
  const match = cleaned.match(RECENT_COMM_NON_SMS_RE);
  if (!match) return null;
  const [, label, day, body] = match;
  if (screenBody(body, { codes }) !== 'ok') return null;
  const safeBody = redactAccessCodes(body).replace(/\s+/g, ' ').trim();
  return safeBody ? recentCommEntry(label, day, Date.parse(`${day}T12:00:00Z`) || 0, safeBody) : null;
}

async function loadGatedRecentSmsEntries(knex, service, visitTexts) {
  if (!techVisitTextsAllowed() || !service?.scheduledDate) return { unavailable: false, entries: [] };
  const { etDateString } = require('../utils/datetime-et');
  const res = await visitTexts(knex, {
    id: service.id || null,
    customer_id: service.customerId,
    scheduled_date: service.scheduledDate,
    service_type: service.serviceType || null,
  });
  if (res?.unavailable) return { unavailable: true, entries: [] };
  const entries = (res?.texts || [])
    .filter((t) => t?.direction === 'inbound' && String(t?.body || '').trim())
    .map((t) => {
      const atDate = t.at instanceof Date ? t.at : new Date(t.at);
      const ts = atDate.getTime();
      const day = Number.isNaN(ts) ? '' : (etDateString(atDate) || '');
      const safeBody = redactAccessCodes(String(t.body || '')).replace(/\s+/g, ' ').trim();
      return day && safeBody ? recentCommEntry('Customer text', day, ts, safeBody) : null;
    })
    .filter(Boolean);
  return { unavailable: false, entries };
}

async function loadRecentCustomerCommsField(knex, service, opts) {
  if (!opts?.includeRecentComms || !service?.customerId) return {};
  try {
    const { lastServiceDay, readStoredCodes, screenBodyForTechnician, visitTexts } = require('./tech-visit-texts');
    const codes = await readStoredCodes(knex, service.customerId);
    if (codes === false) return {};
    const { buildCustomerWordsContext } = require('./completion-comms-context');
    const [lastDay, smsRes, wordsOut] = await Promise.all([
      lastServiceDay(knex, { customer_id: service.customerId, scheduled_date: service.scheduledDate }),
      loadGatedRecentSmsEntries(knex, service, visitTexts),
      buildCustomerWordsContext({
        customerId: service.customerId,
        scheduledServiceId: service.id || null,
        originDate: service.scheduledDate || null,
        knex,
        excludeCalls: !recentCallsAllowed(),
        structuredCallsOnly: true,
      }),
    ]);
    if (smsRes.unavailable) return {};
    const nonSmsEntries = String(wordsOut?.text || '')
      .split('\n')
      .map((line) => screenNonSmsCommLine(line, codes, screenBodyForTechnician))
      .filter(Boolean);
    // Only what came in since the last completed service of any type (owner 2026-12-23).
    const entries = [...smsRes.entries, ...nonSmsEntries]
      .filter((entry) => !lastDay || entry.day >= lastDay)
      .sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : b.ts - a.ts));
    const customerMessages = require('./customer-messages').customerMessagesFrom(entries);
    // `recentCustomerComms`: the one-line form the termite pretreatment sheet keeps (owner 2026-12-21).
    return entries.length
      ? { recentCustomerComms: entries.slice(0, RECENT_COMMS_MAX_ITEMS).map((entry) => entry.line), customerMessages }
      : {};
  } catch (err) {
    logger.warn(`[closeout-handoff] recent customer comms unavailable for customer ${service.customerId}: ${err?.code || 'Error'}`);
    return {};
  }
}

// The customer's messages alone, for a sheet with no context read of its own (the assessment sheet and the full form).
async function customerMessagesForVisit(knex, visit) {
  if (featureGates.fastCompletePhase1Live?.() !== true) return {};
  const { customerMessages } = await loadRecentCustomerCommsField(knex, visit, { includeRecentComms: true });
  return customerMessages ? { customerMessages } : {};
}

function recognizesGrassType(raw) {
  if (!raw) return false;
  const { normalizeGrassType } = require('./lawn-grass-context');
  const { isBahiaGrass } = require('./lawn-program');
  return Boolean(normalizeGrassType(raw) || isBahiaGrass(raw));
}

async function hasVisitGrassType(knex, { customerId, propertyId, customer, isPrimary }) {
  if (propertyId) {
    const prop = await knex('customer_properties').where({ id: propertyId, customer_id: customerId }).first('lawn_type').catch(() => null);
    if (recognizesGrassType(prop?.lawn_type)) return true;
  }
  if (!isPrimary) return false;
  const turf = await knex('customer_turf_profiles').where({ customer_id: customerId, active: true }).first('grass_type', 'track_key').catch(() => null);
  return recognizesGrassType(turf?.grass_type || turf?.track_key || customer?.lawn_type);
}

async function resolveVisitScope(knex, customer, visitRow) {
  const { resolveVisitPropertyScope, sameResolvedProperty } = require('./service-report/visit-property-scope');
  const { normalizedStampedStreet } = require('./estimate-property-linkage');
  const primary = customer?.address_line1 ? normalizedStampedStreet(customer.address_line1, customer.address_line2, customer.city, customer.zip) : null;
  const resolved = visitRow ? await resolveVisitPropertyScope(visitRow, knex, { propertyById: new Map(), estimateById: new Map() }).catch(() => ({ key: null })) : { key: null };
  return {
    streetScope: resolved.key ? { estimateStreet: resolved.key, customerPrimaryStreet: primary } : null,
    isPrimary: !resolved.key || !primary || sameResolvedProperty(resolved.key, primary),
  };
}

async function loadFieldFindingContext(knex, service, opts = {}) {
  if (!knex || !service?.customerId) return {};
  try {
    const { loadOwnedRecurringServiceKeys } = require('./waveguard-existing-services');
    let ownedLookupOk = true;
    const [customer, visitRow] = await Promise.all([
      knex('customers').where({ id: service.customerId }).whereNull('deleted_at').first('id', 'address_line1', 'address_line2', 'city', 'zip', 'lawn_type').catch(() => { ownedLookupOk = false; return null; }),
      service.id ? knex('scheduled_services').where({ id: service.id }).first('property_id', 'source_estimate_id', 'service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_zip').catch(() => { ownedLookupOk = false; return null; }) : null,
    ]);
    const { streetScope, isPrimary } = await resolveVisitScope(knex, customer, visitRow);
    const [owned, hasGrassType] = await Promise.all([
      loadOwnedRecurringServiceKeys(knex, service.customerId, { streetScope }).catch(() => { ownedLookupOk = false; return []; }),
      hasVisitGrassType(knex, { customerId: service.customerId, propertyId: visitRow?.property_id, customer, isPrimary }),
    ]);
    const barEnabled = opts?.techRole ? featureGates.fieldFindingBarAllowedForRole?.(opts.techRole) === true : true;
    return { fieldFindingContext: { ownedServiceKeys: Array.isArray(owned) ? [...new Set(owned)] : [], ownedLookupOk, hasGrassType, barEnabled } };
  } catch (err) {
    logger.warn(`[closeout-handoff] field finding context unavailable for customer ${service.customerId}: ${err?.code || 'Error'}`);
    return {};
  }
}

/**
 * Shared context-endpoint spread helper used by pest, lawn, and T&S fast context
 * routes. Returns `{ lastTechHandoff, hotspotMemory, customerRequest, recentCustomerComms, customerMessages, fieldFindingContext }`
 * when GATE_FAST_COMPLETE_PHASE1 is live, or `{}` when off/absent/ineligible.
 */
async function handoffContextField(knex, contextOrService, explicitServiceLine = null, opts) {
  if (featureGates.fastCompletePhase1Live?.() !== true) return {};
  const isContextWrapper = contextOrService && Object.prototype.hasOwnProperty.call(contextOrService, 'eligible');
  if (isContextWrapper && contextOrService.eligible !== true) return {};
  const service = isContextWrapper ? contextOrService.service : contextOrService;
  if (!service?.customerId) return {};
  const serviceLine = explicitServiceLine || detectServiceLine(service.serviceType || '');
  try {
    const [phase2, recentComms, fieldFinding] = await Promise.all([
      loadPhase2VisitContext(knex, service, serviceLine, {
        loadPage: loadHandoffCandidatePage,
        matchesLine: matchesHandoffServiceLine,
        summarize: summarizeHandoffNote,
        shortDate: formatShortDate,
        loadHandoff: loadLastTechHandoff,
      }),
      loadRecentCustomerCommsField(knex, service, opts),
      loadFieldFindingContext(knex, service, opts),
    ]);
    return { ...phase2, ...recentComms, ...fieldFinding };
  } catch (err) {
    logger.warn(`[closeout-handoff] unavailable for customer ${service.customerId}: ${err?.code || 'Error'}`);
    return {};
  }
}

const { isNonTreatmentOneTimeAddonKey } = require('./recurring-template-overrides');
const { closeoutNests, offTheBill } = require('./nest-addon');
const NON_TREATMENT_ADDON_RE = /(termite_bond|\bbond\b|waveguard_membership|waveguard_initial_setup|waveguard\s+(?:membership|initial\s+setup|plan|tier|enrollment|fee)|membership|setup_fee|setup fee|enrollment|onboarding|annual_prepay|^area_addon_|wdo_inspection|assessment|consultation)/i;

function isTreatmentAddon(row) {
  const key = String(row?.service_key_snapshot || row?.serviceKey || '').trim();
  const name = String(row?.service_name || row?.serviceName || '').trim();
  return Boolean(key || name)
    && !isNonTreatmentOneTimeAddonKey(key)
    && !NON_TREATMENT_ADDON_RE.test(key)
    && !NON_TREATMENT_ADDON_RE.test(name);
}

async function treatmentAddonsContextField(knex, serviceId) {
  if (!knex || !serviceId) return {};
  try {
    const rows = await knex('scheduled_service_addons').where({ scheduled_service_id: serviceId }).orderBy('id', 'asc')
      .select('id', 'service_id', 'service_name', 'service_key_snapshot', 'estimated_price');
    const treatmentAddons = (Array.isArray(rows) ? rows : []).filter(isTreatmentAddon).map((r) => ({
      id: r.id, serviceId: r.service_id || null, serviceKey: r.service_key_snapshot || null,
      serviceName: String(r.service_name || '').trim() || 'Additional treatment',
      ...closeoutNests(r, serviceId),
    }));
    return treatmentAddons.length > 0 ? { treatmentAddons } : {};
  } catch (err) {
    logger.warn(`[closeout-handoff] treatment add-on lookup failed for ${serviceId}: ${err?.message || err}`);
    return { treatmentAddonsUnavailable: true };
  }
}

function localDateOnly(val) {
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    return `${val.getFullYear()}-${String(val.getMonth() + 1).padStart(2, '0')}-${String(val.getDate()).padStart(2, '0')}`;
  }
  return dateOnlyString(val) || '';
}

function normalizeSubmittedEntry(item, { forcedStatus = null } = {}) {
  if (!item || typeof item !== 'object') return null;
  const id = item.id != null ? String(item.id).trim() : '';
  if (!id) return null;
  const note = typeof item.note === 'string' ? item.note.trim() : '';
  const reason = typeof item.reason === 'string' ? item.reason.trim() : '';
  if (forcedStatus) {
    if (item.status && item.status !== forcedStatus) return { id, status: 'conflict', note: '', reason: '' };
    return { id, status: forcedStatus, note, reason };
  }
  const status = item.status === 'done' || item.status === 'not_done' ? item.status : null;
  return status ? { id, status, note, reason } : null;
}

const hasTreatmentAddonCheckSignal = (body) => Boolean(
  body && (body.treatmentAddonCheckEnforced === true || body.treatmentAddonOutcomes !== undefined || body.notDoneTreatmentAddons !== undefined),
);

function treatmentAddonOutcomesNotesField(body) {
  const outcomes = Array.isArray(body?.treatmentAddonOutcomes) ? body.treatmentAddonOutcomes : [];
  const notDone = Array.isArray(body?.notDoneTreatmentAddons) ? body.notDoneTreatmentAddons : [];
  return {
    ...(body?.treatmentAddonCheckEnforced === true ? { treatmentAddonCheckEnforced: true } : {}),
    ...(outcomes.length ? { treatmentAddonOutcomes: outcomes.slice(0, 50) } : {}),
    ...(notDone.length ? { notDoneTreatmentAddons: notDone.slice(0, 50) } : {}),
  };
}

function indexSubmittedAddonOutcomes(body) {
  const byId = new Map();
  const recordEntry = (item, opts) => {
    const norm = normalizeSubmittedEntry(item, opts);
    if (!norm) return;
    const prev = byId.get(norm.id);
    if (norm.status === 'conflict' || (prev && (prev.status !== norm.status || prev.note !== norm.note || prev.reason !== norm.reason))) {
      byId.set(norm.id, { status: 'conflict', reason: '', note: '' });
      return;
    }
    byId.set(norm.id, { status: norm.status, reason: norm.reason, note: norm.note });
  };
  for (const item of Array.isArray(body?.treatmentAddonOutcomes) ? body.treatmentAddonOutcomes : []) recordEntry(item);
  for (const item of Array.isArray(body?.notDoneTreatmentAddons) ? body.notDoneTreatmentAddons : []) recordEntry(item, { forcedStatus: 'not_done' });
  return byId;
}

function formatVerifiedAddonLabel(row, reason = '') {
  const safeName = sanitizeAlertSegment(row?.service_name, 'Additional treatment');
  const safeReason = sanitizeAlertSegment(reason, '');
  return safeReason ? `${safeName} (${safeReason.slice(0, 140)})` : safeName;
}

function partitionTreatmentAddonOutcomes(treatmentRows, body) {
  const byId = indexSubmittedAddonOutcomes(body);
  const skippedRows = [];
  const missingRows = [];
  for (const row of treatmentRows) {
    const rowId = row.id != null ? String(row.id) : null;
    const match = rowId ? byId.get(rowId) : null;
    if (!match || match.status === 'conflict' || (match.status === 'done' && !match.note)) {
      missingRows.push({ id: rowId, serviceName: row.service_name, label: formatVerifiedAddonLabel(row) });
    } else if (match.status === 'not_done') {
      skippedRows.push({ id: rowId, serviceName: row.service_name, reason: match.reason, label: formatVerifiedAddonLabel(row, match.reason), ...offTheBill(row) });
    }
  }
  return { skippedRows, missingRows };
}

function resolvedOutcomeBody(completionInput, record) {
  const body = completionInput?.body;
  if (hasTreatmentAddonCheckSignal(body)) return body;
  let notes = record?.structured_notes;
  if (typeof notes === 'string') { try { notes = JSON.parse(notes); } catch { notes = null; } }
  return notes && typeof notes === 'object' ? notes : body;
}

async function evaluateAddOnBillingReview({
  lawnWarningFindings = [], savedFindings = [], applicationRequiredCode, knex = db, serviceId, completionInput = null, record = null, skipTreatmentCheck = false,
} = {}) {
  const findings = lawnWarningFindings.length ? lawnWarningFindings : savedFindings;
  const chemicalHold = Boolean(Array.isArray(findings) && findings.some((f) => f && f.code === applicationRequiredCode));
  const empty = { hold: chemicalHold, chemicalHold, treatmentAddonHold: false, lookupFailed: false, skippedRows: [], missingRows: [] };
  const outcomeBody = resolvedOutcomeBody(completionInput, record);
  if (!serviceId || skipTreatmentCheck || !hasTreatmentAddonCheckSignal(outcomeBody)) return empty;
  let rows;
  try {
    rows = await knex('scheduled_service_addons').where({ scheduled_service_id: serviceId }).select('id', 'service_name', 'service_key_snapshot', 'estimated_price');
  } catch (err) {
    logger.warn(`[closeout-handoff] treatment add-on billing-hold check failed for ${serviceId} (failing closed): ${err?.message || err}`);
    return { ...empty, hold: true, treatmentAddonHold: true, lookupFailed: true };
  }
  const treatmentRows = (Array.isArray(rows) ? rows : []).filter(isTreatmentAddon);
  if (!treatmentRows.length) return empty;
  const { skippedRows, missingRows } = partitionTreatmentAddonOutcomes(treatmentRows, outcomeBody);
  // Nests the technician set to 0 are already off the price: the office is told, and the rest of the visit still bills.
  const treatmentAddonHold = skippedRows.some((row) => !row.offTheBill) || missingRows.length > 0;
  return { ...empty, hold: chemicalHold || treatmentAddonHold, treatmentAddonHold, skippedRows, missingRows };
}

function buildChemicalHoldAlertInput({ svc, baseMeta, unpaidExistingOnChemicalHold, applicationRequiredCode }) {
  return {
    spec: {
      area: 'Billing', action: 'review held invoice for unverified chemical add-on', severity: 'needs-you', who: 'person',
      why: unpaidExistingOnChemicalHold
        ? 'A chemical area add-on had no recorded application, so collection on the open invoice was held.'
        : 'A chemical area add-on was completed without a recorded product application, so automatic invoicing was held.',
      link: `/admin/customers?customerId=${svc.customer_id}`, subject: { type: 'visit', id: String(svc.id) }, doneWhen: 'invoice_reviewed',
    },
    options: {
      bell: true, dedupeKey: `unrecorded_chemical_addon_billing:${svc.id}`,
      detail: `Visit ${svc.id} (${svc.service_type || 'service'}) completed with a chemical add-on warning (no product application recorded). Confirm with the technician whether the add-on was applied before issuing or collecting the invoice.`,
      metadata: { ...baseMeta, reason: applicationRequiredCode },
    },
  };
}

function treatmentHoldCopy(review, unpaidExistingOnChemicalHold) {
  const skippedLabels = (review?.skippedRows || []).map((r) => r.label);
  const missingLabels = (review?.missingRows || []).map((r) => r.label);
  const hasSkipped = skippedLabels.length > 0;
  const verb = unpaidExistingOnChemicalHold ? 'collection on the open invoice was held' : 'automatic invoicing was held';
  if (review?.lookupFailed) {
    return {
      skippedLabels, missingLabels, reasonCode: 'treatment_addon_lookup_failed',
      action: 'review held invoice for unconfirmed add-on',
      why: `Could not verify scheduled add-on treatments at closeout, so ${verb}.`,
    };
  }
  return {
    skippedLabels, missingLabels,
    reasonCode: hasSkipped ? 'treatment_addon_not_done' : 'treatment_addon_unconfirmed',
    action: hasSkipped ? 'review held invoice for skipped add-on' : 'review held invoice for unconfirmed add-on',
    why: hasSkipped ? `A scheduled add-on treatment was marked not done, so ${verb}.` : `A scheduled add-on treatment was not confirmed at closeout, so ${verb}.`,
  };
}

function buildAddOnBillingHoldAlertInput({
  svc, record, review, unpaidExistingOnChemicalHold, heldInvoiceId = null, applicationRequiredCode,
}) {
  const baseMeta = { scheduledServiceId: svc.id, serviceRecordId: record?.id || null, customerId: svc.customer_id, heldInvoiceId };
  if (review?.chemicalHold && !review?.treatmentAddonHold) {
    return buildChemicalHoldAlertInput({ svc, baseMeta, unpaidExistingOnChemicalHold, applicationRequiredCode });
  }
  const { skippedLabels, missingLabels, reasonCode, action, why } = treatmentHoldCopy(review, unpaidExistingOnChemicalHold);
  const detailParts = [
    skippedLabels.length ? `Not done: ${skippedLabels.join('; ')}.` : null,
    missingLabels.length ? `Unconfirmed: ${missingLabels.join('; ')}.` : null,
    review?.chemicalHold ? 'Chemical area add-on also had no recorded product application.' : null,
  ].filter(Boolean).join(' ');
  return {
    spec: {
      area: 'Billing', action, severity: 'needs-you', who: 'person', why,
      link: `/admin/customers?customerId=${svc.customer_id}`, subject: { type: 'visit', id: String(svc.id) }, doneWhen: 'invoice_reviewed',
    },
    options: {
      bell: true, dedupeKey: `treatment_addon_billing_hold:${svc.id}`,
      detail: `Visit ${svc.id} (${svc.service_type || 'service'}) held for billing review. ${detailParts || 'Verify add-on completion before billing.'}`,
      metadata: { ...baseMeta, reason: reasonCode, skippedAddons: skippedLabels, unconfirmedAddons: missingLabels, chemicalHold: Boolean(review?.chemicalHold) },
    },
  };
}

function addonOutcomeBillingLine({ billingHeld, confirmedCovered }) {
  if (billingHeld) return 'Automatic invoicing was held for office review.';
  if (confirmedCovered) return 'Visit was already paid or covered; follow up to reschedule or adjust billing if needed.';
  return 'Follow up to reschedule and verify whether billing adjustment is needed.';
}

function buildAddonFollowupCopy(review, { techName, customerName }) {
  const skippedLabels = (review?.skippedRows || []).map((r) => r.label);
  const missingLabels = (review?.missingRows || []).map((r) => r.label);
  const hasSkipped = skippedLabels.length > 0;
  const action = hasSkipped ? 'follow up on skipped add-on treatment' : 'verify unconfirmed add-on treatment';
  const rawWhy = hasSkipped
    ? cutAtWord(`${techName} skipped ${skippedLabels.length} add-on treatment${skippedLabels.length > 1 ? 's' : ''} for ${customerName}`, 110)
    : cutAtWord(`${customerName} closed with unconfirmed add-on treatment${missingLabels.length > 1 ? 's' : ''}`, 110);
  const detailItems = [
    skippedLabels.length ? `Not done: ${skippedLabels.join('; ')}.` : null,
    missingLabels.length ? `Unconfirmed: ${missingLabels.join('; ')}.` : null,
    review?.lookupFailed ? 'Scheduled add-on check could not be verified at closeout.' : null,
  ].filter(Boolean).join(' ');
  return { skippedLabels, missingLabels, action, why: breaksAlertRules(rawWhy) ? 'Follow up on an unconfirmed or skipped add-on treatment.' : rawWhy, detailItems };
}

function buildNotDoneAddonAlertParts(svc, review, actor, { billingHeld = false, confirmedCovered = false } = {}) {
  const schedDay = localDateOnly(svc.scheduled_date) || 'undated';
  const windowTag = String(svc.window_start || '').trim().slice(0, 5) || 'any';
  const customerName = sanitizeAlertSegment([svc.customer_first_name, svc.customer_last_name].filter(Boolean).join(' ') || svc.customer_name, 'Customer');
  const techName = sanitizeAlertSegment(actor?.technician?.name || svc.tech_name, 'Technician');
  const serviceLabel = sanitizeAlertSegment(svc.service_type, 'service');
  const datePart = schedDay !== 'undated' ? `&date=${encodeURIComponent(schedDay)}` : '';
  const { skippedLabels, missingLabels, action, why, detailItems } = buildAddonFollowupCopy(review, { techName, customerName });
  return {
    facts: {
      area: 'Schedule', action, severity: 'needs-you', why,
      link: `/admin/dispatch?tab=schedule${datePart}&appointment=${encodeURIComponent(svc.id)}`,
      subject: { type: 'visit', id: String(svc.id) }, doneWhen: 'visit_rescheduled_or_resolved', who: 'person',
    },
    options: {
      bell: true, dedupeKey: `tech_not_done_addon:${svc.id}:${schedDay}:${windowTag}`,
      detail: `${techName} completed ${serviceLabel} for ${customerName}. ${detailItems} ${addonOutcomeBillingLine({ billingHeld, confirmedCovered })}`,
      metadata: { serviceId: svc.id, customerId: svc.customer_id || null, technicianId: svc.technician_id || null, items: skippedLabels, unconfirmedItems: missingLabels, lookupFailed: Boolean(review?.lookupFailed), billingHeld, confirmedCovered },
    },
  };
}

function needsAddonFollowupAlert(review, billingAlertSent) {
  const hasSkipped = Array.isArray(review?.skippedRows) && review.skippedRows.length > 0;
  const hasUnconfirmed = Boolean(review?.lookupFailed || (Array.isArray(review?.missingRows) && review.missingRows.length > 0));
  return hasSkipped || (!billingAlertSent && hasUnconfirmed);
}

async function alertNotDoneTreatmentAddonsIfNeeded({
  svc, review = null, actor = null, billingHeld = false, confirmedCovered = false, billingAlertSent = false, completionInput = null, raiseAlert = null,
} = {}) {
  if (!svc?.id || !needsAddonFollowupAlert(review, billingAlertSent)) return { flagged: false, required: false };
  try {
    const raise = raiseAlert || require('./admin-alert-compose').raiseAdminAlert;
    const { facts, options } = buildNotDoneAddonAlertParts(svc, review, actor || completionInput?.actor, { billingHeld, confirmedCovered });
    const result = await raise('schedule', facts, options);
    return { flagged: Boolean(result), required: true };
  } catch (err) {
    logger.warn(`[closeout-handoff] not-done add-on alert failed for ${svc?.id}: ${err?.message || err}`);
    return { flagged: false, required: true, error: err };
  }
}

function skippedAddonAlertFailureResponse(record, released, staleMs = 300000) {
  const retryMin = Math.ceil(staleMs / 60000);
  const error = released
    ? 'The office follow-up alert for the skipped add-on treatment could not be saved — the closeout is saved but NOT finalized. Retry the closeout in a moment.'
    : `The office follow-up alert for the skipped add-on treatment could not be saved — the closeout is saved but NOT finalized. Retry in about ${retryMin} minutes.`;
  return { status: 503, body: { error, code: 'skipped_addon_alert_failed', ...(released ? {} : { retryAfterMs: staleMs }), serviceRecordId: record?.id || null } };
}

async function ensureSkippedAddonFollowupAlert({
  svc, record, review, billingHeld = false, confirmedCovered = false, billingAlertSent = false, completionInput = null, completionAttempt = null, CompletionAttempts = null, raiseAlert = null,
} = {}) {
  const res = await alertNotDoneTreatmentAddonsIfNeeded({ svc, review, billingHeld, confirmedCovered, billingAlertSent, completionInput, raiseAlert });
  if (!res.required || res.flagged) return null;
  const err = res.error || new Error('skipped_addon_alert_not_recorded');
  logger.error(`[closeout-handoff] skipped_addon_alert_failed for visit ${svc?.id} — closeout NOT finalized: ${err.message}`);
  const released = completionAttempt && CompletionAttempts ? await CompletionAttempts.releaseCompletionAttemptForResume(completionAttempt, err) : false;
  return skippedAddonAlertFailureResponse(record, released, CompletionAttempts?.STALE_SIDE_EFFECTS_MS || 300000);
}

module.exports = {
  customerMessagesForVisit,
  HANDOFF_MAX_CHARS,
  SHORT_DWELL_MINUTES,
  detectServiceLine,
  loadLastTechHandoff,
  phase1ContextField,
  handoffContextField,
  flagShortDwellIfNeeded,
  computeDwellMinutes,
  summarizeHandoffNote,
  isTreatmentAddon, treatmentAddonsContextField, treatmentAddonOutcomesNotesField,
  evaluateAddOnBillingReview, buildAddOnBillingHoldAlertInput, alertNotDoneTreatmentAddonsIfNeeded, ensureSkippedAddonFollowupAlert,
};
