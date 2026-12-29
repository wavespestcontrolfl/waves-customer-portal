'use strict';

/**
 * Deterministic $0 Pre-Spray Rule Brief for lawn visits (owner ruling 2026-12-15).
 *
 * Read-only, zero LLM calls, warn-only (never blocks product selection or job
 * completion per owner 2026-11-26). Surfaced in VisitBriefPanel before the tech
 * mixes or sprays so rotation limits, annual caps, irrigation pressure, and
 * unlogged recent re-services are caught curb-side.
 */

const db = require('../models/db');
const logger = require('./logger');
const { noteMiss } = require('./read-misses');
const { etCalendarDayOf, etDateString } = require('../utils/datetime-et');
const { validDateOnly, addDateOnlyDays } = require('../utils/date-only');
const { savepointRead } = require('../utils/savepoint-read');
const { worstPropertyCount } = require('../utils/property-counts');
const { isLawnTreatmentServiceType } = require('./lawn-treatment-visit');
const { detectServiceLine } = require('./service-report/service-line-configs');
const { isReclaimedService } = require('./lawn-reclaimed-water');
const { sodHolds } = require('./lawn-sod-holds');
const { scheduleUnconfirmedAfterMove } = require('./irrigation-schedule-confirmation');
const { liveRateTable } = require('./irrigation-rates');
const { readEffectivePreferences } = require('./property-preferences-store');
const approvalEngine = require('./waveguard-approval-engine');

const GROUP11_WINDOW_DAYS = 120;
const CELSIUS_ROLLING_DAYS = 365;
const CELSIUS_ANNUAL_CAP = 2;
const RECENT_BLIND_SPOT_DAYS = 45;
const OVERWATERING_MIN_DAYS = 3;

const RESERVICE_TYPE_RE = /\b(re-?service|callback|follow-?up\s+spray)\b/i;
const FUNGICIDE_TERM_RE = /\b(fungicide|artavia|heritage|velista|headway|strobe\s*pro|propiconazole|azoxystrobin|pillar|insignia|disease\s*ex|scott'?s?\s*disease)\b/i;
const FUNGICIDE_NEGATED_RE = /\b(no|not|didn'?t|did\s+not|without|skip(?:ped)?|hold(?:ing)?|held|avoid(?:ed)?|none)\b[^.!?\n;,]{0,30}\b(fungicide|artavia|heritage|velista|headway|strobe\s*pro|propiconazole|azoxystrobin|pillar|insignia|disease\s*ex|scott'?s?\s*disease)\b/i;
const FUNGICIDE_NOT_NEEDED_RE = /\b(fungicide|artavia|heritage|velista|headway|strobe\s*pro)\b[^.!?\n;,]{0,20}\b(not\s+needed|not\s+applied|not\s+sprayed|skipped|held)\b/i;
const GROUP_SPLIT_RE = /[+,/&]|\band\b/i;

function calendarDayOf(value) {
  if (!value) return null;
  if (typeof value === 'string' && validDateOnly(value.trim())) return value.trim();
  try {
    return etCalendarDayOf(value) || null;
  } catch {
    return null;
  }
}

function shiftCalendarDay(day, deltaDays) {
  return addDateOnlyDays(day, deltaDays) || day;
}

function isLawnReservice(svc) {
  if (!svc) return false;
  return svc.is_callback === true || RESERVICE_TYPE_RE.test(String(svc.service_type || ''));
}

function bareGroup(token) {
  const m = String(token || '').trim().toUpperCase().match(/\b(\d+[A-Z]?)\b/);
  return m ? m[1] : '';
}

function rowGroups(row) {
  return [row?.catalog_group, row?.catalog_moa_group, row?.moa_group]
    .flatMap((value) => String(value ?? '').split(GROUP_SPLIT_RE))
    .map(bareGroup)
    .filter(Boolean);
}

function isLawnHistoryRow(row) {
  const line = String(row?.service_line || '').trim().toLowerCase();
  if (line) return line === 'lawn' || line === 'lawn_care';
  return detectServiceLine(row?.service_type) === 'lawn';
}

function groupApplicationsByRecord(rows) {
  const byKey = new Map();
  for (const row of rows || []) {
    const day = calendarDayOf(row?.service_date);
    if (!day) continue;
    const key = row.service_record_id != null ? `record:${row.service_record_id}` : `day:${day}`;
    const recordedAt = row.recorded_at instanceof Date ? row.recorded_at.toISOString() : String(row.recorded_at || '');
    if (!byKey.has(key)) byKey.set(key, { day, recordedAt, rows: [] });
    byKey.get(key).rows.push(row);
  }
  return [...byKey.values()].sort((a, b) => b.day.localeCompare(a.day) || b.recordedAt.localeCompare(a.recordedAt));
}

function consecutiveGroup11Dates(rows, { propertyId = null, visitDay }) {
  const cutoffDay = shiftCalendarDay(visitDay, -GROUP11_WINDOW_DAYS);
  const here = (row) => Boolean(propertyId) && String(row.treated_property_id ?? '') === String(propertyId) && isLawnHistoryRow(row);
  const run = [];
  for (const app of groupApplicationsByRecord(rows)) {
    if (app.day < cutoffDay) break;
    const hasGroup11 = app.rows.some((row) => isLawnHistoryRow(row) && rowGroups(row).includes('11'));
    if (hasGroup11) {
      run.push(app.day);
      continue;
    }
    const rotatedHere = app.rows.some((row) => here(row) && rowGroups(row).some((g) => g !== '11'));
    if (rotatedHere) break;
  }
  return run;
}

function parseWateringDays(raw) {
  let list = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    try {
      list = JSON.parse(trimmed);
    } catch {
      list = trimmed.split(/[,/]+/);
    }
  }
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const days = [];
  for (const item of list) {
    const clean = String(item || '').trim().slice(0, 12);
    const key = clean.toLowerCase();
    if (!clean || seen.has(key)) continue;
    seen.add(key);
    days.push(clean);
  }
  return days;
}

function hasUnnegatedFungicideMention(text) {
  const raw = String(text || '').trim();
  if (!raw || !FUNGICIDE_TERM_RE.test(raw)) return false;
  const clauses = raw.split(/[.!?\n;,]+/);
  return clauses.some((clause) => (
    FUNGICIDE_TERM_RE.test(clause)
    && !FUNGICIDE_NEGATED_RE.test(clause)
    && !FUNGICIDE_NOT_NEEDED_RE.test(clause)
  ));
}

function formatBaseMixSummary(guidance) {
  if (!guidance || guidance.available !== true) return { summary: null, holdAlerts: [] };
  const names = [...new Set((guidance.products || []).map((p) => String(p?.name || '').trim()).filter(Boolean))];
  const held = (guidance.held_products || []).filter((h) => h && (h.name || h.message));
  const title = String(guidance.window?.title || guidance.window?.month || '').trim();
  const heldNames = [...new Set(held.map((h) => String(h.name || '').trim()).filter(Boolean))];
  let summary = null;
  if (names.length) {
    summary = `${title ? `Base mix (${title})` : 'Base mix'}: ${names.join(', ')}`;
    if (heldNames.length) summary += ` · Held: ${heldNames.join(', ')}`;
  } else if (heldNames.length) {
    summary = `${title ? `Base mix (${title})` : 'Base mix'}: Held (${heldNames.join(', ')})`;
  }
  const holdAlerts = held
    .map((h) => String(h.message || '').trim())
    .filter(Boolean)
    .slice(0, 1)
    .map((text) => ({ code: 'base_mix_hold', severity: 'info', text }));
  return { summary, holdAlerts };
}

function formatGroup11Alert(group11Run) {
  if (group11Run.length < 2) return null;
  const dates = group11Run.slice(0, 2).reverse().join(', ');
  return {
    code: 'group11_rotation',
    severity: 'warn',
    text: `Group 11 fungicide (Artavia/Heritage/Headway) was used on the last ${group11Run.length} lawn treatments (${dates}). Rotate to Velista (Group 7) if active fungus is confirmed.`,
  };
}

function formatSuccessiveAlert(entry) {
  const dates = [...(entry.dates || [])].reverse().join(', ');
  const label = entry.limit?.group === '7' ? 'Velista (Group 7)' : `FRAC Group ${entry.limit?.group || ''} fungicide`;
  return {
    code: 'successive_fungicide_rotation',
    severity: 'warn',
    text: `${label} was used on the last ${entry.limit?.max || 2} fungicide treatments (${dates}). Rotate to a different FRAC group if active fungus is confirmed.`,
  };
}

async function loadFungicideAlerts(knex, svc, visitDay) {
  try {
    const { reached, rowsByCategory, propertyId } = await approvalEngine.successiveLimitsReached(knex, {
      customerId: svc.customer_id,
      propertyId: svc.property_id || null,
      visit: svc,
      serviceDate: visitDay,
      serviceId: svc.id || null,
      strict: false,
    });
    const fungicideRows = rowsByCategory?.get('fungicide') || [];
    const group11Alert = formatGroup11Alert(consecutiveGroup11Dates(fungicideRows, { propertyId, visitDay }));
    const alerts = [group11Alert, ...(reached || []).map(formatSuccessiveAlert)].filter(Boolean);
    return { alerts, propertyId: propertyId || null };
  } catch (err) {
    noteMiss();
    logger.warn?.(`[lawn-prespray-brief] fungicide check skipped for ${svc?.id}: ${err?.code || err?.name || 'Error'}`);
    return { alerts: [], propertyId: svc.property_id || null };
  }
}

async function loadCelsiusCapAlert(knex, svc, { propertyId, visitDay }) {
  const windowStart = shiftCalendarDay(visitDay, -(CELSIUS_ROLLING_DAYS - 1));
  try {
    const rows = await savepointRead(knex, (k) => k('property_application_history as pah')
      .leftJoin('products_catalog as pc', 'pc.id', 'pah.product_id')
      .leftJoin('service_products as sp', 'sp.id', 'pah.service_product_id')
      .leftJoin('service_records as sr', 'sr.id', 'pah.service_record_id')
      .leftJoin('scheduled_services as ss', 'ss.id', 'sr.scheduled_service_id')
      .where('pah.customer_id', svc.customer_id)
      .where('pah.application_date', '>=', windowStart)
      .where('pah.application_date', '<=', visitDay)
      .whereNull('pah.retracted_at')
      .modify((q) => { if (svc.id) q.whereRaw('(sr.scheduled_service_id IS NULL OR sr.scheduled_service_id <> ?)', [svc.id]); })
      .where((q) => q.whereRaw("pc.name ilike '%celsius%'").orWhereRaw("sp.product_name ilike '%celsius%'"))
      .select('pah.property_id', 'ss.property_id as visit_property_id'));
    const placed = (rows || []).map((row) => ({ treated_property_id: row.property_id || row.visit_property_id || null }));
    const count = propertyId
      ? placed.filter((row) => !row.treated_property_id || String(row.treated_property_id) === String(propertyId)).length
      : worstPropertyCount(placed);
    if (count < CELSIUS_ANNUAL_CAP) return null;
    const visitMonth = Number(String(visitDay).slice(5, 7));
    const coolSeason = visitMonth >= 11 || visitMonth <= 3;
    const guidance = coolSeason
      ? 'Use Blindside or another labeled Nov–Mar option for broadleaf/sedge spots.'
      : 'Apr–Oct protocol holds weed spraying after the Celsius cap is reached — do not substitute Blindside.';
    return {
      code: 'celsius_annual_cap',
      severity: 'warn',
      text: `Celsius WG is at ${count}/${CELSIUS_ANNUAL_CAP} applications in the last 365 days. ${guidance}`,
    };
  } catch (err) {
    noteMiss();
    logger.warn?.(`[lawn-prespray-brief] Celsius cap check skipped for ${svc?.id}: ${err?.code || err?.name || 'Error'}`);
    return null;
  }
}

function sodStillEstablishing(prefs, visitDay) {
  if (!prefs?.sod_laid_on || !String(prefs.sod_laid_on).trim()) return false;
  const holds = sodHolds({
    sodLaidOn: prefs.sod_laid_on,
    sodCovers: prefs.sod_covers,
    sodArea: prefs.sod_area,
    sodRootedOn: prefs.sod_rooted_on,
    visitDate: visitDay,
  });
  return !holds || holds.weedKiller.held !== false;
}

function buildWateringAlert(prefs, visitDay) {
  if (!prefs || prefs.irrigation_system === false) return null;
  if (sodStillEstablishing(prefs, visitDay)) return null;
  if (scheduleUnconfirmedAfterMove(prefs, liveRateTable())) return null;
  const days = parseWateringDays(prefs.watering_days);
  if (days.length < OVERWATERING_MIN_DAYS) return null;
  return {
    code: 'overwatering',
    severity: 'warn',
    text: `Irrigation on file runs ${days.length} days/wk (${days.join('/')}). Cut back to 1–2 days/wk early morning to reduce fungus pressure.`,
  };
}

async function loadReclaimedAlert(knex, svc) {
  const reclaimed = await isReclaimedService(knex, svc, { strict: false });
  if (!reclaimed) return null;
  return {
    code: 'reclaimed_water',
    severity: 'info',
    text: 'Reclaimed water (purple pipe) on file — nitrogen stays cut in half; watch for extra moisture and fungal pressure.',
  };
}

function summarizeRecordProducts(productRows) {
  const byRecord = new Map();
  for (const row of productRows || []) {
    const key = String(row.service_record_id);
    if (!byRecord.has(key)) byRecord.set(key, { count: 0, hasFungicide: false });
    const entry = byRecord.get(key);
    entry.count += 1;
    const cat = String(row.product_category || row.catalog_category || '').toLowerCase();
    if (cat === 'fungicide' || FUNGICIDE_TERM_RE.test(String(row.product_name || ''))) {
      entry.hasFungicide = true;
    }
  }
  return byRecord;
}

function groupRecentVisitsById(rows) {
  const byId = new Map();
  for (const row of rows || []) {
    const id = String(row.visit_id || '');
    if (!id) continue;
    if (!byId.has(id)) {
      byId.set(id, {
        visit_id: row.visit_id,
        service_type: row.service_type,
        scheduled_date: row.scheduled_date,
        is_callback: row.is_callback === true,
        notes: [row.visit_notes].filter(Boolean),
        recordIds: [],
      });
    }
    const entry = byId.get(id);
    if (row.service_record_id && !entry.recordIds.includes(row.service_record_id)) {
      entry.recordIds.push(row.service_record_id);
    }
    if (row.technician_notes) entry.notes.push(row.technician_notes);
  }
  return [...byId.values()];
}

function statsForVisit(recordIds, productsByRecord) {
  let count = 0;
  let hasFungicide = false;
  for (const id of recordIds) {
    const entry = productsByRecord.get(String(id));
    if (!entry) continue;
    count += entry.count;
    if (entry.hasFungicide) hasFungicide = true;
  }
  return { count, hasFungicide };
}

function unloggedReserviceAlert(visit, stats, day) {
  const reservice = visit.is_callback || RESERVICE_TYPE_RE.test(String(visit.service_type || ''));
  if (!reservice || (visit.recordIds.length > 0 && stats.count > 0)) return null;
  const label = String(visit.service_type || 'Lawn Care Re-Service').trim();
  return {
    code: 'unlogged_recent_reservice',
    severity: 'warn',
    text: `Recent ${label} on ${day} has no logged products on file. Check what was sprayed before applying fungicide or herbicide.`,
  };
}

function unloggedFungicideNoteAlert(visit, stats, day) {
  if (stats.hasFungicide || !hasUnnegatedFungicideMention(visit.notes.join('. '))) return null;
  return {
    code: 'unlogged_fungicide_note',
    severity: 'warn',
    text: `Recent visit note on ${day} mentions fungicide, but no fungicide product was logged. Verify FRAC rotation before spraying.`,
  };
}

function buildBlindSpotAlerts(recentVisits, productsByRecord) {
  let reserviceAlert = null;
  let fungicideNoteAlert = null;
  for (const visit of groupRecentVisitsById(recentVisits)) {
    if (!isLawnTreatmentServiceType(visit.service_type)) continue;
    const day = calendarDayOf(visit.scheduled_date);
    if (!day) continue;
    const stats = statsForVisit(visit.recordIds, productsByRecord);
    if (!reserviceAlert) reserviceAlert = unloggedReserviceAlert(visit, stats, day);
    if (!fungicideNoteAlert) fungicideNoteAlert = unloggedFungicideNoteAlert(visit, stats, day);
    if (reserviceAlert && fungicideNoteAlert) break;
  }
  return [reserviceAlert, fungicideNoteAlert].filter(Boolean);
}

async function loadRecentBlindSpotAlerts(knex, svc, { propertyId, visitDay }) {
  const sinceDay = shiftCalendarDay(visitDay, -RECENT_BLIND_SPOT_DAYS);
  try {
    const visits = await savepointRead(knex, (k) => k('scheduled_services as ss')
      .leftJoin('service_records as sr', function () {
        this.on('sr.scheduled_service_id', '=', 'ss.id').andOnIn('sr.status', ['completed', 'incomplete']);
      })
      .where('ss.customer_id', svc.customer_id)
      .where('ss.status', 'completed')
      .where('ss.scheduled_date', '>=', sinceDay)
      .where('ss.scheduled_date', '<', visitDay)
      .modify((q) => { if (svc.id) q.where('ss.id', '<>', svc.id); })
      .modify((q) => {
        if (propertyId) q.where((w) => w.where('ss.property_id', propertyId).orWhereNull('ss.property_id'));
      })
      .orderBy('ss.scheduled_date', 'desc')
      .limit(15)
      .select('ss.id as visit_id', 'ss.service_type', 'ss.scheduled_date', 'ss.notes as visit_notes', 'ss.is_callback', 'sr.id as service_record_id', 'sr.technician_notes'));
    const lawnVisits = (visits || []).filter((row) => isLawnTreatmentServiceType(row.service_type));
    if (!lawnVisits.length) return [];
    const recordIds = [...new Set(lawnVisits.map((r) => r.service_record_id).filter(Boolean))];
    let productRows = [];
    if (recordIds.length) {
      productRows = await savepointRead(knex, (k) => k('service_products as sp')
        .leftJoin('products_catalog as pc', function () { this.on('sp.product_name', '=', 'pc.name'); })
        .whereIn('sp.service_record_id', recordIds)
        .select('sp.service_record_id', 'sp.product_name', 'sp.product_category', 'pc.category as catalog_category'));
    }
    return buildBlindSpotAlerts(lawnVisits, summarizeRecordProducts(productRows));
  } catch (err) {
    noteMiss();
    logger.warn?.(`[lawn-prespray-brief] blind-spot check skipped for ${svc?.id}: ${err?.code || err?.name || 'Error'}`);
    return [];
  }
}

async function loadOptionalBaseMix(svc, knex, loadWindowGuidance) {
  if (typeof loadWindowGuidance !== 'function' || isLawnReservice(svc)) return { summary: null, holdAlerts: [] };
  try {
    const guidance = await loadWindowGuidance(knex, svc);
    return formatBaseMixSummary(guidance);
  } catch {
    noteMiss();
    return { summary: null, holdAlerts: [] };
  }
}

function parseJsonField(value, fallback) {
  if (value == null) return fallback;
  if (typeof value === 'object') return value;
  if (typeof value !== 'string') return fallback;
  try { const parsed = JSON.parse(value); return parsed && typeof parsed === 'object' ? parsed : fallback; } catch { return fallback; }
}

const ACTIVE_SEVERITIES = new Set(['minor', 'moderate', 'severe']);
const STRONG_DROUGHT_SEVERITIES = new Set(['moderate', 'severe']);
const EMPTY_HAND_CHECK_RE = /^(?:none|n\/a|na|no check(?: needed)?|none needed)\.?$/i;

function buildPreSpraySignals(severities) {
  if (!severities || typeof severities !== 'object') return [];
  const out = [];
  const add = (code, severity, label, ev) => out.push({ code, severity, label, evidence: String(ev || '').trim().slice(0, 180) });
  if (ACTIVE_SEVERITIES.has(severities.fungal_activity?.level)) add('fungal', 'warn', `Fungal activity (${severities.fungal_activity.level})`, severities.fungal_activity.evidence);
  if (ACTIVE_SEVERITIES.has(severities.insect_damage?.level)) add('insect', 'warn', `Insect stress suspected (${severities.insect_damage.level})`, severities.insect_damage.evidence);
  if (severities.overwatering_signal?.level === 'yes') add('overwatering', 'warn', 'Excess moisture / reclaimed clue', severities.overwatering_signal.evidence);
  if (ACTIVE_SEVERITIES.has(severities.mechanical_damage?.level)) add('mechanical', 'info', `Mower / mechanical damage (${severities.mechanical_damage.level})`, severities.mechanical_damage.evidence);
  if (STRONG_DROUGHT_SEVERITIES.has(severities.drought_stress?.level)) add('drought', 'info', `Drought stress (${severities.drought_stress.level})`, severities.drought_stress.evidence);
  return out;
}

function normalizeBriefFindings(rawFindings) {
  if (!Array.isArray(rawFindings)) return [];
  return rawFindings.filter((f) => f && (f.name || f.label)).slice(0, 4).map((f) => ({
    name: String(f.name || f.label).trim(),
    label: String(f.label || f.name).trim(),
    confidence: String(f.confidence || 'unknown'),
    severity: String(f.severity || 'mild'),
    confirmationStep: String(f.confirmation_step || '').trim().slice(0, 220),
  }));
}

function extractHandChecks(findings) {
  const seen = new Set();
  const checks = [];
  for (const f of findings) {
    if (!f.confirmationStep || EMPTY_HAND_CHECK_RE.test(f.confirmationStep)) continue;
    const key = f.confirmationStep.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    checks.push(f.confirmationStep);
    if (checks.length >= 3) break;
  }
  return checks;
}

function briefNeedsCloseup(photoQuality, rawFindings) {
  const list = Array.isArray(photoQuality) ? photoQuality : [];
  const noAdequate = list.length > 0 && !list.some((q) => q?.quality === 'adequate');
  const asksCloseup = Array.isArray(rawFindings) && rawFindings.some((f) => f?.can_determine === false || /close-?up/i.test(String(f?.confirmation_step || '')));
  return noAdequate || asksCloseup;
}

function priorComparisonFields(run) {
  const vc = parseJsonField(run?.vision_context, null);
  return vc?.priorPhotoDate
    ? { comparedToPriorDate: vc.priorPhotoDate, priorPhotosLightMatched: Boolean(vc.priorPhotosLightMatched) }
    : {};
}

function buildPreSprayPhotoBrief(run, assessment = null) {
  if (!run || !run.status || run.status === 'tech_scored') return null;
  const assessmentId = assessment?.id || run.assessment_id || null;
  const photoQuality = parseJsonField(run.photo_quality, []);
  const photoIds = parseJsonField(run.photo_ids, []);
  const photoCount = Array.isArray(photoQuality) && photoQuality.length ? photoQuality.length : (Array.isArray(photoIds) ? photoIds.length : 0);
  if (run.status === 'unavailable') {
    return {
      assessmentId, status: 'unavailable', model: null, fallbackUsed: false, photoCount, needsCloseup: false,
      summary: 'Photo AI was unavailable — inspect the turf by hand before mixing.', findings: [], signals: [], handChecks: [],
    };
  }
  if (run.status !== 'complete') return null;
  const rawFindings = parseJsonField(run.findings, []);
  const findings = normalizeBriefFindings(rawFindings);
  return {
    assessmentId, status: 'complete', model: run.requested_model || null, fallbackUsed: Boolean(run.fallback_used), photoCount,
    needsCloseup: briefNeedsCloseup(photoQuality, rawFindings),
    ...priorComparisonFields(run),
    summary: String(run.observations || '').trim().slice(0, 320),
    findings, signals: buildPreSpraySignals(parseJsonField(run.severities, null)), handChecks: extractHandChecks(findings),
  };
}

async function loadVisitPhotoBrief(knex, svc) {
  if (!svc?.id) return null;
  try {
    const assessment = await savepointRead(knex, (k) => k('lawn_assessments').where({ service_id: svc.id }).orderBy('created_at', 'desc').orderBy('updated_at', 'desc').first('id'));
    if (!assessment?.id) return null;
    const run = await savepointRead(knex, (k) => k('lawn_assessment_runs').where({ assessment_id: assessment.id }).orderBy('created_at', 'desc').first());
    return buildPreSprayPhotoBrief(run, assessment);
  } catch { noteMiss(); return null; }
}

function assemblePreSprayBrief(summary, alerts, photoBrief = null) {
  if (!summary && !alerts.length && !photoBrief) return null;
  return {
    heading: 'Pre-spray checks',
    ...(summary ? { summary } : {}),
    alerts,
    ...(photoBrief ? { photoBrief } : {}),
  };
}

async function loadEffectivePrefs(knex, customerId, propertyId, fallbackPrefs) {
  if (!propertyId) return fallbackPrefs;
  try {
    const res = await savepointRead(knex, (k) => readEffectivePreferences(k, customerId, propertyId));
    return res && !res.error && res.prefs ? res.prefs : fallbackPrefs;
  } catch {
    noteMiss();
    return fallbackPrefs;
  }
}

async function lawnPreSprayBriefForVisit(svc, opts) {
  if (!svc || !svc.customer_id || !isLawnTreatmentServiceType(svc.service_type)) return null;
  const knex = opts?.knex || db;
  const prefs = opts?.prefs || null;
  const loadWindowGuidance = opts?.loadWindowGuidance || null;
  try {
    const visitDay = calendarDayOf(svc.scheduled_date) || etDateString(new Date());
    const { alerts: fungicideAlerts, propertyId } = await loadFungicideAlerts(knex, svc, visitDay);
    const baseMix = await loadOptionalBaseMix(svc, knex, loadWindowGuidance);
    const celsiusAlert = await loadCelsiusCapAlert(knex, svc, { propertyId, visitDay });
    const reclaimedAlert = await loadReclaimedAlert(knex, svc);
    const blindSpotAlerts = await loadRecentBlindSpotAlerts(knex, svc, { propertyId, visitDay });
    const effectivePrefs = await loadEffectivePrefs(knex, svc.customer_id, propertyId, prefs);
    const photoBrief = await loadVisitPhotoBrief(knex, svc);
    const alerts = [
      ...fungicideAlerts,
      celsiusAlert,
      ...blindSpotAlerts,
      buildWateringAlert(effectivePrefs, visitDay),
      reclaimedAlert,
      ...baseMix.holdAlerts,
    ].filter(Boolean);
    return assemblePreSprayBrief(baseMix.summary, alerts, photoBrief);
  } catch (err) {
    noteMiss();
    logger.warn?.(`[lawn-prespray-brief] brief skipped for ${svc.id}: ${err?.code || 'Error'}`);
    return null;
  }
}

async function lawnPreSprayBriefFactField(svc, opts) {
  const brief = await lawnPreSprayBriefForVisit(svc, opts);
  return brief ? { lawnPreSprayBrief: brief } : {};
}

module.exports = {
  lawnPreSprayBriefForVisit,
  lawnPreSprayBriefFactField,
  buildPreSprayPhotoBrief,
  consecutiveGroup11Dates,
  parseWateringDays,
  hasUnnegatedFungicideMention,
  formatBaseMixSummary,
  buildBlindSpotAlerts,
};
