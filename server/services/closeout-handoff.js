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

/**
 * Shared context-endpoint spread helper used by pest, lawn, and T&S fast context
 * routes. Returns `{ lastTechHandoff }` when GATE_FAST_COMPLETE_PHASE1 is live
 * and an eligible visit has a prior note, or `{}` when off/absent/ineligible.
 */
async function handoffContextField(knex, contextOrService, explicitServiceLine = null) {
  if (featureGates.fastCompletePhase1Live?.() !== true) return {};
  const isContextWrapper = contextOrService && Object.prototype.hasOwnProperty.call(contextOrService, 'eligible');
  if (isContextWrapper && contextOrService.eligible !== true) return {};
  const service = isContextWrapper ? contextOrService.service : contextOrService;
  if (!service?.customerId) return {};
  const serviceLine = explicitServiceLine || detectServiceLine(service.serviceType || '');
  try {
    return await loadPhase2VisitContext(knex, service, serviceLine, {
      loadPage: loadHandoffCandidatePage,
      matchesLine: matchesHandoffServiceLine,
      summarize: summarizeHandoffNote,
      shortDate: formatShortDate,
      loadHandoff: loadLastTechHandoff,
    });
  } catch (err) {
    logger.warn(`[closeout-handoff] unavailable for customer ${service.customerId}: ${err?.code || 'Error'}`);
    return {};
  }
}

module.exports = {
  HANDOFF_MAX_CHARS,
  SHORT_DWELL_MINUTES,
  detectServiceLine,
  loadLastTechHandoff,
  phase1ContextField,
  handoffContextField,
  flagShortDwellIfNeeded,
  computeDwellMinutes,
  summarizeHandoffNote,
};
