// server/services/closeout-handoff.js
//
// Phase 1B Part 1 helpers:
// 1. loadLastTechHandoff: loads a safe, 1-line summary of the previous completed
//    visit note on the same customer/property/service line (access codes redacted).
// 2. flagShortDwellIfNeeded: posts a quiet owner-only Activity/digest row when a
//    live treatment closeout finishes in under 8 minutes from arrival.
const db = require('../models/db');
const logger = require('./logger');
const { redactAccessCodes } = require('./context-aggregator');
const { raiseAdminAlert, breaksAlertRules, cutAtWord } = require('./admin-alert-compose');
const { detectServiceLine } = require('./service-report/service-line-configs');
const { dateOnlyString } = require('../utils/date-only');

const HANDOFF_MAX_CHARS = 140;
const SHORT_DWELL_MINUTES = 8;
const NON_TREATMENT_KEY_RE = /(assessment|consult|estimate|callback|re_service|reservice)/i;

function formatShortDate(dateValue) {
  const ymd = dateOnlyString(dateValue);
  if (!ymd) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return '';
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12))
    .toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function summarizeHandoffNote(rawNote) {
  const cleaned = redactAccessCodes(String(rawNote || ''))
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cutAtWord(cleaned, HANDOFF_MAX_CHARS);
}

/**
 * Load a single-line handoff summary from the prior completed visit on the
 * matching customer/property/service line. Fails soft to null so a closeout
 * sheet never blocks on a history read.
 */
async function loadLastTechHandoff({
  knex = db,
  customerId,
  propertyId = null,
  serviceLine,
  excludeServiceId = null,
  beforeDate = null,
} = {}) {
  if (!customerId || !serviceLine) return null;
  try {
    const query = knex('service_records as sr')
      .join('scheduled_services as ss', 'ss.id', 'sr.scheduled_service_id')
      .leftJoin('technicians as t', 't.id', 'ss.technician_id')
      .where('sr.customer_id', customerId)
      .where('sr.status', 'completed')
      .where('sr.service_line', serviceLine);
    if (excludeServiceId) query.whereNot('sr.scheduled_service_id', excludeServiceId);
    if (propertyId) query.where('ss.property_id', propertyId);
    else query.whereNull('ss.property_id');
    const beforeYmd = dateOnlyString(beforeDate);
    if (beforeYmd) query.where('sr.service_date', '<=', beforeYmd);

    const row = await query
      .orderBy('sr.service_date', 'desc')
      .orderBy('sr.created_at', 'desc')
      .orderBy('sr.id', 'desc')
      .first('sr.service_date', 'sr.technician_notes', 't.name as tech_name');
    if (!row) return null;

    const summary = summarizeHandoffNote(row.technician_notes);
    if (!summary) return null;

    const date = formatShortDate(row.service_date);
    const techName = String(row.tech_name || '').trim() || null;
    return { date, techName, summary };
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
  const serviceKey = String(completionProfile?.serviceKey || svc.service_key || '').trim();
  if (NON_TREATMENT_KEY_RE.test(serviceKey)) return false;
  if (NON_TREATMENT_KEY_RE.test(String(svc.service_type || ''))) return false;
  return true;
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

const ARRIVAL_FIELDS = ['actual_start_time', 'check_in_time', 'arrived_at', 'on_site_at'];
const meetsDwellThreshold = (minutes) => minutes != null && Number(minutes) >= SHORT_DWELL_MINUTES;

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

/**
 * Record a quiet, owner-only digest/Activity item when a live treatment stop
 * is completed in under 8 minutes from arrival. Never rings the phone bell
 * and never throws or blocks the completion.
 */
async function flagShortDwellIfNeeded({
  svc,
  record = null,
  completionEndedAt = new Date(),
  effectiveTimeOnSite = null,
  isBackfill = false,
  isIncomplete = false,
  completionProfile = null,
  raiseAlert = raiseAdminAlert,
} = {}) {
  try {
    const verdict = evaluateShortDwell({ svc, completionEndedAt, effectiveTimeOnSite, isBackfill, isIncomplete, completionProfile });
    if (!verdict.eligible) return { flagged: false, reason: verdict.reason };

    const { elapsedMinutes } = verdict;
    await raiseAlert(
      'service',
      {
        area: 'Schedule',
        action: 'Short stop under 8 min',
        why: buildShortDwellWhy({ svc, elapsedMinutes }),
        severity: 'fyi',
        who: 'person',
        link: '/admin/dispatch',
        subject: { type: 'visit', id: String(svc.id) },
        doneWhen: 'short_stop_reviewed',
      },
      {
        fyiRow: true,
        bell: false,
        dedupeKey: `short-dwell:${svc.id}`,
        metadata: {
          ownerOnly: true,
          feed: 'activity',
          serviceId: String(svc.id),
          serviceRecordId: record?.id ? String(record.id) : null,
          elapsedMinutes,
          technicianId: svc.technician_id || null,
        },
      },
    );
    return { flagged: true, elapsedMinutes };
  } catch (err) {
    logger.warn(`[closeout-handoff] short-dwell flag failed for ${svc?.id}: ${err?.message || err}`);
    return { flagged: false, reason: 'error' };
  }
}

/**
 * Shared context-endpoint spread helper used by pest, lawn, and T&S fast context
 * routes. Returns `{ lastTechHandoff }` when an eligible visit has a prior note,
 * or `{}` when absent/ineligible.
 */
async function handoffContextField(knex, contextOrService, explicitServiceLine = null) {
  const isContextWrapper = contextOrService && Object.prototype.hasOwnProperty.call(contextOrService, 'eligible');
  if (isContextWrapper && contextOrService.eligible !== true) return {};
  const service = isContextWrapper ? contextOrService.service : contextOrService;
  if (!service?.customerId) return {};
  const serviceLine = explicitServiceLine || detectServiceLine(service.serviceType || '');
  const handoff = await loadLastTechHandoff({
    knex,
    customerId: service.customerId,
    propertyId: service.propertyId || null,
    serviceLine,
    excludeServiceId: service.id || null,
    beforeDate: service.scheduledDate || null,
  });
  return handoff ? { lastTechHandoff: handoff } : {};
}

module.exports = {
  HANDOFF_MAX_CHARS,
  SHORT_DWELL_MINUTES,
  detectServiceLine,
  loadLastTechHandoff,
  handoffContextField,
  flagShortDwellIfNeeded,
  computeDwellMinutes,
  summarizeHandoffNote,
};
