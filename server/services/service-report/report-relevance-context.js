'use strict';

// Smarter Service Reports — SWFL seasonal context & same-property past-visit
// continuity (owner 2026-12-04 "build core", $0/mo, 0 migrations, 0 gates,
// live web report only — simple emailed PDF stays untouched).

const { etCalendarDayOf } = require('../../utils/datetime-et');
const { dateOnlyString, formatDateOnly } = require('../../utils/date-only');
const { detectServiceLine } = require('./service-line-configs');
const { resolveVisitPropertyScope, sameResolvedProperty } = require('./visit-property-scope');
const { PROPERTY_SCOPE_COLUMNS } = require('./same-line-visit');
const { parseJsonObject, serviceRecordSuppressesCustomerArtifacts } = require('../pest-pressure/history-filter');
const { isPerformedVisitOutcome } = require('../pest-pressure/first-visit');
const { provenFindingRows } = require('./finding-provenance');
const { customerCopyViolations, heldAccessCode } = require('./technician-report-copy');
const { checkWaterMowDeny, checkReentryPattern, checkSubDayDuration, checkBannedCopy, checkOverpromise, checkSafetyClaim } = require('./lawn-copy-guards');
const { isSupportProduct } = require('./treatment-summary');
const { classifyProduct } = require('./lawn-report-v2');
const { storedVisitMemoryFor } = require('./lawn-visit-memory');
const { isCockroachTypedReportType } = require('./pest-report-v2');
const { watchListForMonth } = require('../../config/tree-shrub-watch-list');
const { scorePests } = require('../pest-forecast/pests');

const REPORT_RELEVANCE_VERSION = 1;
const EXCLUDED_LINES = new Set(['wdo_inspection', 'termite_slab_pretreat', 'waves_assessment']);
const EXCLUDED_TYPED = new Set(['wdo_inspection', 'termite_slab_pretreat']);
const MONTHS = Object.freeze(['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']);
const MONTH_SET = new Set(MONTHS);
const PRIOR_DATE_LABEL_RE = /^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(?:[1-9]|[12]\d|3[01])$/;
const NEGATION_RE = /\b(?:no|none|zero|without|not|absent|clear|negative)\b/i;
const PEST_TOKENS = Object.freeze([['fire ants', /\bfire\s+ants?\b/i], ['ants', /\bants?\b/i], ['roaches', /\b(?:cock)?roach(?:es)?\b/i], ['wasps', /\bwasps?\b/i], ['spiders', /\bspiders?\b/i], ['silverfish', /\bsilverfish\b/i]]);
const ZONE_TOKENS = Object.freeze([['the lanai', /\blanai\b/i], ['the patio', /\bpatio\b/i], ['the foundation perimeter', /\bfoundation\b/i], ['the front entry', /\b(?:front\s+entry|front\s+door|entryway)\b/i], ['the garage', /\bgarage\b/i], ['the eaves', /\beaves?\b/i], ['the soffits', /\bsoffits?\b/i], ['the kitchen', /\bkitchen\b/i]]);
const SAFE_TS_LABELS = Object.freeze({ scale: 'scale', whitefly: 'whitefly', aphids: 'aphids', spider_mites: 'spider mites', caterpillars: 'caterpillars', sooty_mold: 'sooty mold', bed_weeds: 'bed weeds', cold_freeze_damage: 'cold-stress signs', chlorosis: 'leaf yellowing', leaf_spot: 'leaf-spot signs', heat_stress: 'heat stress', heat_drought_decline: 'dry-stress signs' });
const LAWN_APPLIED_NOUN = Object.freeze({ herbicide: 'weed control', pre_emergent: 'weed prevention', fungicide: 'fungus protection', insecticide: 'insect control', fertilizer: 'fertilizer', supplement: 'color support' });
const PEST_METHOD_LABEL = Object.freeze({ perimeter_spray: 'exterior perimeter treatment', crack_and_crevice: 'targeted crack-and-crevice treatment', spot_treatment: 'targeted spot treatment', bait_placement: 'targeted bait placement', dust_application: 'void treatment', granular_broadcast: 'exterior granular barrier treatment' });
const RODENT_CONSUMPTION_LABEL = Object.freeze({ none: 'no exterior bait consumption', light: 'light exterior bait consumption', moderate: 'moderate exterior bait consumption', heavy: 'heavy exterior bait consumption', empty: 'empty stations from exterior feeding' });

const joinNatural = (items) => (!items?.length ? '' : items.length === 1 ? items[0] : items.length === 2 ? `${items[0]} and ${items[1]}` : `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`);
const isSafeCustomerLine = (text) => { const s = String(text || '').replace(/\s+/g, ' ').trim(); return Boolean(s) && customerCopyViolations(s).length === 0 && !heldAccessCode(s); };
const isSafeLawnLine = (text) => isSafeCustomerLine(text) && [checkWaterMowDeny, checkReentryPattern, checkSubDayDuration, checkBannedCopy, checkOverpromise, checkSafetyClaim].every((fn) => fn(String(text).trim()).length === 0);

function resolveEtMonth(serviceDate) {
  if (!serviceDate) return null;
  let iso = dateOnlyString(serviceDate);
  if (!iso) { try { iso = etCalendarDayOf(serviceDate); } catch { iso = null; } }
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const m = Number(iso.slice(5, 7));
  return Number.isInteger(m) && m >= 1 && m <= 12 ? m : null;
}

const shortDateLabel = (d) => { const iso = dateOnlyString(d); return iso ? (formatDateOnly(iso, { month: 'short', day: 'numeric', year: undefined, timeZone: 'UTC' }) || null) : null; };
const SEASON_OF = (m) => (m === 12 || m <= 2 ? 'winter' : m <= 5 ? 'spring' : m <= 9 ? 'summer' : 'fall');

const LAWN_SEASONAL = Object.freeze({
  winter: 'Cooler Southwest Florida temperatures and shorter daylight slow turf growth. Winter broadleaf weeds often sprout while grass grows slowly, and cool spells can trigger large patch.',
  spring: 'Warmer spring soil and longer daylight bring active turf green-up across Southwest Florida. Crabgrass, sedges, and chinch bugs also become more active in sunny turf as temperatures climb.',
  summer: 'Summer heat and humidity push turf growth hard across Southwest Florida while increasing pressure from chinch bugs, turf caterpillars, leaf spot, and summer weeds.',
  fall: 'Cooler fall nights and shorter daylight begin slowing Southwest Florida turf growth ahead of winter. Winter weeds start germinating as soil cools, and large patch fungus can appear in St. Augustine and zoysia turf.',
});
const TS_SEASONAL_LEAD = Object.freeze({
  winter: 'Cooler, drier Southwest Florida weather naturally slows new shrub growth.',
  spring: 'Warmer spring temperatures trigger tender new growth on Southwest Florida shrubs and hedges.',
  summer: 'Warm, humid Southwest Florida summer rains increase foliage disease and insect pressure on ornamentals.',
  fall: 'Fall brings cooler nights and shifting moisture across Southwest Florida landscapes.',
});
const PEST_SEASONAL = Object.freeze({
  winter: 'Cooler, drier Southwest Florida fronts slow outdoor foraging and push ants, spiders, and palmetto bugs toward warm foundations and door sweeps. Keeping the exterior barrier fresh helps block that winter move indoors.',
  spring: 'Warmer spring days ramp up ant trailing, spider webbing, and outdoor insect breeding across Southwest Florida yards. Routine perimeter care keeps rising pressure outside the structure.',
  summer: 'Summer heat and heavy Southwest Florida afternoon rains flush ants and outdoor roaches out of saturated soil toward drier foundations and entries. Maintaining the exterior barrier helps hold off rainy-season pressure.',
  fall: 'Early fall brings cooler nights and shifting rain patterns in Southwest Florida, pushing outdoor pests to look for steady shelter near entryways and eaves.',
});
const RODENT_SEASONAL = Object.freeze({
  winter: 'November through February is peak shelter-seeking season for roof rats and mice in Southwest Florida as cooler nights push them toward warm attics, garages, and rooflines.',
  spring: 'Spring brings active nesting and movement around rooflines, fruit trees, and dense foliage in Southwest Florida. Regular station and entry checks help catch new activity early.',
  warm: 'During warm Southwest Florida months, rodents forage actively around exterior landscaping, citrus, and outdoor structures. Keeping exterior stations checked and entry points monitored helps prevent indoor nesting.',
});

function pestSeasonalBody(month) {
  if (month === 11 || month === 12 || month <= 2) return PEST_SEASONAL.winter;
  if (month <= 5) return PEST_SEASONAL.spring;
  const topIndoorPush = scorePests(month, { hasWeather: false }).some((p) => p.key === 'ants' && p.baseline >= 6);
  return month <= 9 && topIndoorPush ? PEST_SEASONAL.summer : PEST_SEASONAL.fall;
}
const rodentSeasonalBody = (m) => (m === 11 || m === 12 || m <= 2 ? RODENT_SEASONAL.winter : m <= 5 ? RODENT_SEASONAL.spring : RODENT_SEASONAL.warm);
const termiteSeasonalBody = (m) => (m >= 3 && m <= 5
  ? 'Spring is peak subterranean termite swarm season in Southwest Florida on warm, humid evenings. Continuous station monitoring and inspections stay focused on early activity around the foundation.'
  : 'Subterranean termites forage underground year-round in Southwest Florida soil, even outside the spring swarm window. Ongoing monitoring keeps protection active between seasons.');

function treeShrubSeasonalBody(month) {
  const watchLabels = watchListForMonth(month)
    .filter((entry) => entry && !entry.referOnly && Object.prototype.hasOwnProperty.call(SAFE_TS_LABELS, entry.key))
    .map((entry) => SAFE_TS_LABELS[entry.key])
    .slice(0, 3);
  const focus = watchLabels.length
    ? `This month our checks focus on ${joinNatural(watchLabels)} across landscape beds and hedges.`
    : 'This month our checks track foliage health and seasonal insect pressure across landscape beds and hedges.';
  return `${TS_SEASONAL_LEAD[SEASON_OF(month)]} ${focus}`;
}

const SEASONAL_BUILDERS = Object.freeze({
  lawn: { title: 'This Time of Year', body: (m) => LAWN_SEASONAL[SEASON_OF(m)], isLawn: true },
  tree_shrub: { title: 'This Season for Your Landscape', body: treeShrubSeasonalBody },
  rodent: { title: 'This Season in Southwest Florida', body: rodentSeasonalBody },
  termite: { title: 'This Season in Southwest Florida', body: termiteSeasonalBody },
  pest: { title: 'This Season in Southwest Florida', body: pestSeasonalBody },
});

function seasonalKeyFor(line, typed, hasLawnAssessment) {
  if (!line || line === 'mosquito' || EXCLUDED_LINES.has(line) || EXCLUDED_TYPED.has(typed) || isCockroachTypedReportType(typed)) return null;
  if (line === 'lawn') return hasLawnAssessment ? null : 'lawn';
  if (line === 'rodent' || typed.startsWith('rodent_')) return 'rodent';
  if (line === 'termite' || typed.startsWith('termite_')) return 'termite';
  if (line === 'pest' && typed && typed !== 'one_time_pest') return null;
  return Object.prototype.hasOwnProperty.call(SEASONAL_BUILDERS, line) ? line : null;
}

function buildSeasonalContext({ serviceLine = null, serviceDate = null, typedReportType = null, hasLawnAssessment = false } = {}) {
  const key = seasonalKeyFor(String(serviceLine || '').toLowerCase(), String(typedReportType || '').toLowerCase(), hasLawnAssessment);
  const month = key ? resolveEtMonth(serviceDate) : null;
  if (!month) return null;
  const spec = SEASONAL_BUILDERS[key];
  const body = spec.body(month);
  const safe = spec.isLawn ? isSafeLawnLine(body) : isSafeCustomerLine(body);
  return body && safe ? { title: spec.title, monthLabel: MONTHS[month - 1], body } : null;
}

const tokensIn = (text, table) => table.filter(([, re]) => re.test(String(text || ''))).map(([label]) => label);
const isNegatedActivity = (structured) => structured?.activityFound === false || structured?.activityFound === 'no' || structured?.pestActivity === 'none';

// Only collect affirmative observations; never invert negated prose ("no ants in
// the kitchen") or cross-pair a pest from one finding with a zone from another.
function collectPestSignals(structured, provenFindings) {
  const pests = [];
  const zones = [];
  const addUniq = (dst, src) => { for (const x of src) if (!dst.includes(x) && dst.length < 2) dst.push(x); };
  if (!isNegatedActivity(structured)) {
    const sPests = tokensIn((Array.isArray(structured?.foundPests) ? structured.foundPests : []).join(' . '), PEST_TOKENS);
    const sZones = tokensIn((Array.isArray(structured?.foundZones) ? structured.foundZones : []).join(' . '), ZONE_TOKENS);
    addUniq(pests, sPests);
    if (sPests.length) addUniq(zones, sZones);
  }
  for (const f of Array.isArray(provenFindings) ? provenFindings : []) {
    if (!f || f.category === 'no_activity') continue;
    const text = `${f.title || ''} ${f.detail || ''}`.trim();
    if (!text || NEGATION_RE.test(text)) continue;
    const fPests = tokensIn(text, PEST_TOKENS);
    if (!fPests.length) continue;
    addUniq(pests, fPests);
    addUniq(zones, tokensIn(text, ZONE_TOKENS));
  }
  return { pests, zones };
}

function summarizePestMethods(products) {
  const labels = [];
  for (const row of Array.isArray(products) ? products : []) {
    const label = PEST_METHOD_LABEL[String(row?.application_method || row?.method || '').toLowerCase()];
    if (label && !labels.includes(label)) labels.push(label);
    if (labels.length >= 2) break;
  }
  return labels;
}

function buildPestContinuity({ priorDateLabel, priorStructured, priorProvenFindings, priorProducts, currentStructured, currentProvenFindings }) {
  const prior = collectPestSignals(priorStructured, priorProvenFindings);
  const current = collectPestSignals(currentStructured, currentProvenFindings);
  const methods = summarizePestMethods(priorProducts);
  let priorSentence = null;
  if (prior.pests.length && prior.zones.length) priorSentence = `Last visit (${priorDateLabel}), ${joinNatural(prior.pests)} activity was noted around ${joinNatural(prior.zones)}.`;
  else if (prior.pests.length) priorSentence = `Last visit (${priorDateLabel}), ${joinNatural(prior.pests)} activity was noted.`;
  else if (methods.length) priorSentence = `Last visit (${priorDateLabel}), we completed ${joinNatural(methods)}.`;
  if (!priorSentence) return null;

  const noActivityToday = isNegatedActivity(currentStructured)
    || (Array.isArray(currentProvenFindings) && currentProvenFindings.some((f) => f?.category === 'no_activity'));
  const repeatedPest = prior.pests.find((p) => current.pests.includes(p));
  const todaySentence = repeatedPest
    ? `Today we noted ${repeatedPest} activity again during your service.`
    : (noActivityToday && prior.pests.length ? "Today's visit recorded no active pest activity." : null);

  const lines = [priorSentence, todaySentence].filter(Boolean).filter(isSafeCustomerLine);
  return lines.length ? { title: `Since Your Last Visit (${priorDateLabel})`, priorDateLabel, lines } : null;
}

const intOrNull = (v) => (v === null || v === undefined || v === '' ? null : (Number.isInteger(Number(v)) && Number(v) >= 0 ? Number(v) : null));
function readStationVisit(values) {
  const checked = intOrNull(values?.stations_checked);
  const label = RODENT_CONSUMPTION_LABEL[String(values?.bait_consumption || '').trim().toLowerCase()];
  return checked != null && checked > 0 && label ? { checked, label } : null;
}
function readTrappingVisit(values) {
  const checked = intOrNull(values?.traps_checked);
  if (checked == null || checked <= 0) return null;
  const isInitial = /^initial/i.test(String(values?.trap_visit_type || '').trim());
  const trapWord = checked === 1 ? 'trap' : 'traps';
  if (isInitial) return { checked, isInitial: true, label: `${checked} ${trapWord} set (initial setup)` };
  const captures = intOrNull(values?.captures);
  if (captures == null) return null;
  return { checked, isInitial: false, label: `${checked} ${trapWord} checked, ${captures} ${captures === 1 ? 'capture' : 'captures'}` };
}

function buildRodentContinuity({ priorDateLabel, priorSnapshot, currentSnapshot }) {
  const pv = priorSnapshot?.values || {};
  const cv = currentSnapshot?.values || {};
  const pStations = readStationVisit(pv);
  const cStations = readStationVisit(cv);
  if (pStations && cStations) {
    const lines = [
      `Last visit (${priorDateLabel}): ${pStations.checked} exterior stations checked, ${pStations.label}.`,
      `Today: ${cStations.checked} exterior stations checked, ${cStations.label}.`,
    ].filter(isSafeCustomerLine);
    if (lines.length) return { title: 'Visit-to-Visit Progress', priorDateLabel, lines };
  }
  const pTraps = readTrappingVisit(pv);
  const cTraps = readTrappingVisit(cv);
  if (pTraps && cTraps && !cTraps.isInitial) {
    const lines = [`Last visit (${priorDateLabel}): ${pTraps.label}.`, `Today: ${cTraps.label}.`].filter(isSafeCustomerLine);
    if (lines.length) return { title: 'Visit-to-Visit Progress', priorDateLabel, lines };
  }
  return null;
}

function extractLawnAppliedNouns(priorStructured, priorProducts) {
  const nouns = [];
  const add = (kind) => { const n = LAWN_APPLIED_NOUN[kind]; if (n && !nouns.includes(n)) nouns.push(n); };
  const authoritative = storedVisitMemoryFor(priorStructured, priorStructured?.lawnAssessmentId);
  for (const item of Array.isArray(authoritative?.applied) ? authoritative.applied : []) add(item?.kind);
  if (!nouns.length) {
    for (const row of Array.isArray(priorProducts) ? priorProducts : []) {
      const cls = classifyProduct(row);
      const support = isSupportProduct({ name: row?.product_name || row?.name, activeIngredient: row?.active_ingredient, kind: cls.kind });
      if (!support) add(cls.kind);
    }
  }
  return nouns.slice(0, 3);
}

function buildNonAssessmentLawnContinuity({ priorDateLabel, priorStructured, priorProducts }) {
  const nouns = extractLawnAppliedNouns(priorStructured, priorProducts);
  if (!nouns.length) return null;
  const line = `Last lawn visit (${priorDateLabel}): applied ${joinNatural(nouns)}.`;
  const footnote = 'Shown from your prior visit record. Turf scores appear only on visits with a scored assessment.';
  return isSafeLawnLine(line) && isSafeCustomerLine(footnote) ? { title: 'Prior Lawn Treatment', priorDateLabel, lines: [line], footnote } : null;
}

function buildVisitContinuity(opts = {}) {
  const { serviceLine, hasLawnAssessment = false, priorVisit, currentStructured = {}, currentProvenFindings = [], currentTypedSnapshot = null } = opts;
  const line = String(serviceLine || '').toLowerCase();
  const priorDateLabel = priorVisit && !EXCLUDED_LINES.has(line) ? shortDateLabel(priorVisit.serviceDate) : null;
  if (!priorDateLabel) return null;
  const typedType = String(currentTypedSnapshot?.type || '');
  if (line === 'pest' && !currentTypedSnapshot) {
    return buildPestContinuity({
      priorDateLabel, priorStructured: priorVisit.structuredNotes, priorProvenFindings: priorVisit.provenFindings,
      priorProducts: priorVisit.products, currentStructured, currentProvenFindings,
    });
  }
  if (line === 'rodent' || typedType.startsWith('rodent_')) {
    return buildRodentContinuity({ priorDateLabel, priorSnapshot: priorVisit.typedSnapshot, currentSnapshot: currentTypedSnapshot });
  }
  if (line === 'lawn' && !hasLawnAssessment) {
    return buildNonAssessmentLawnContinuity({ priorDateLabel, priorStructured: priorVisit.structuredNotes, priorProducts: priorVisit.products });
  }
  return null;
}

function priorTypedSnapshotIfCustomerVisible(row) {
  const mode = parseJsonObject(row?.structured_notes).typedReportDelivery || null;
  return mode && mode !== 'auto_send' ? null : (parseJsonObject(row?.service_data).typedReportSnapshot || null);
}

function isEligiblePriorCandidate(row, serviceLine) {
  if (!row || row.is_callback === true || serviceRecordSuppressesCustomerArtifacts(row)) return false;
  if ((row.service_line || detectServiceLine(row.service_type)) !== serviceLine) return false;
  const notes = parseJsonObject(row.structured_notes);
  return notes.internalOnlyCompletion !== true && isPerformedVisitOutcome(notes.visitOutcome);
}

async function pickPriorMatchByDay({ candidates, serviceLine, currentScopeKey, knex, caches }) {
  const eligible = (Array.isArray(candidates) ? candidates : []).filter((row) => isEligiblePriorCandidate(row, serviceLine));
  for (let idx = 0; idx < eligible.length;) {
    const day = dateOnlyString(eligible[idx].service_date);
    const group = [eligible[idx++]];
    while (day && idx < eligible.length && dateOnlyString(eligible[idx].service_date) === day) group.push(eligible[idx++]);
    let unplaceable = false;
    for (const row of group) {
      const rowScope = await resolveVisitPropertyScope(row, knex, caches);
      if (!rowScope?.key) { unplaceable = true; continue; }
      if (sameResolvedProperty(currentScopeKey, rowScope.key)) return row;
    }
    if (unplaceable) return null;
  }
  return null;
}

async function loadPriorSamePropertyVisit({ knex, service, scheduledService = null, serviceLine }) {
  const currentDate = knex && service?.customer_id ? dateOnlyString(service.service_date) : null;
  if (!currentDate) return null;
  const caches = { propertyById: new Map(), estimateById: new Map() };
  const currentScope = await resolveVisitPropertyScope({ ...(scheduledService || {}), customer_id: service.customer_id }, knex, caches);
  if (!currentScope?.key) return null;

  const candidates = await knex('service_records as sr')
    .leftJoin('scheduled_services as ss', 'ss.id', 'sr.scheduled_service_id')
    .where('sr.customer_id', service.customer_id)
    .whereRaw("COALESCE(sr.status, 'completed') = 'completed'")
    .whereRaw('COALESCE(sr.is_callback, false) = false')
    .where('sr.service_date', '<', currentDate)
    .modify((q) => { if (service.id) q.whereNot('sr.id', service.id); })
    .orderBy('sr.service_date', 'desc').orderBy('sr.started_at', 'desc').orderBy('sr.id', 'desc')
    .select('sr.id', 'sr.customer_id', 'sr.service_date', 'sr.service_line', 'sr.service_type', 'sr.is_callback', 'sr.status', 'sr.structured_notes', 'sr.service_data', ...PROPERTY_SCOPE_COLUMNS.map((c) => `ss.${c}`));

  const match = await pickPriorMatchByDay({ candidates, serviceLine, currentScopeKey: currentScope.key, knex, caches });
  if (!match) return null;

  const [findingRows, productRows] = await Promise.all([
    knex('service_findings').where({ service_record_id: match.id }).select('id', 'title', 'detail', 'category').catch(() => []),
    knex('service_products').where({ service_record_id: match.id }).select('product_name', 'application_method', 'product_category', 'active_ingredient').catch(() => []),
  ]);
  return {
    id: match.id, serviceDate: match.service_date, structuredNotes: parseJsonObject(match.structured_notes),
    provenFindings: provenFindingRows(findingRows, match.structured_notes),
    products: Array.isArray(productRows) ? productRows : [], typedSnapshot: priorTypedSnapshotIfCustomerVisible(match),
  };
}

function validateSeasonalSection(section) {
  if (!section || typeof section !== 'object' || Array.isArray(section)) return null;
  const title = String(section.title || '').trim();
  const body = typeof section.body === 'string' ? section.body.trim() : '';
  if (!title || !body || !isSafeCustomerLine(title) || !isSafeCustomerLine(body)) return null;
  const monthLabel = section.monthLabel == null ? null : String(section.monthLabel).trim();
  if (monthLabel && !MONTH_SET.has(monthLabel)) return null;
  return { title, ...(monthLabel ? { monthLabel } : {}), body };
}

function validateContinuitySection(section) {
  if (!section || typeof section !== 'object' || Array.isArray(section) || !Array.isArray(section.lines)) return null;
  const title = String(section.title || '').trim();
  const lines = section.lines.map((l) => String(l || '').trim()).filter(Boolean);
  const footnote = section.footnote ? String(section.footnote).trim() : null;
  const priorDateLabel = section.priorDateLabel == null ? null : String(section.priorDateLabel).trim();
  if (priorDateLabel && !PRIOR_DATE_LABEL_RE.test(priorDateLabel)) return null;
  if (!title || !lines.length || !isSafeCustomerLine(title) || !lines.every(isSafeCustomerLine) || (footnote && !isSafeCustomerLine(footnote))) return null;
  return { title, ...(priorDateLabel ? { priorDateLabel } : {}), lines, ...(footnote ? { footnote } : {}) };
}

function readFrozenReportRelevance(structuredNotes) {
  const frozen = parseJsonObject(structuredNotes).reportRelevance;
  if (!frozen || typeof frozen !== 'object' || Array.isArray(frozen) || frozen.v !== REPORT_RELEVANCE_VERSION) return null;
  const seasonal = validateSeasonalSection(frozen.seasonal);
  const continuity = validateContinuitySection(frozen.continuity);
  return seasonal || continuity ? { v: REPORT_RELEVANCE_VERSION, ...(seasonal ? { seasonal } : {}), ...(continuity ? { continuity } : {}) } : null;
}

function resolveLiveReportRelevance({ mode, preview, data, service, commercialPartner } = {}) {
  if (mode !== 'live' || commercialPartner?.enabled || (data?.serviceLine === 'lawn' && Boolean(data?.lawnAssessment?.scores))) return null;
  if (!preview) return readFrozenReportRelevance(service?.structured_notes);
  const seasonal = buildSeasonalContext({
    serviceLine: data?.serviceLine, serviceDate: service?.service_date,
    typedReportType: data?.typedReport?.type || null, hasLawnAssessment: false,
  });
  return seasonal ? { v: REPORT_RELEVANCE_VERSION, seasonal } : null;
}

function canFreezeRelevance(service, currentStructured) {
  if (!service?.id || currentStructured.reportRelevance || currentStructured.internalOnlyCompletion === true) return false;
  return isPerformedVisitOutcome(currentStructured.visitOutcome) && !serviceRecordSuppressesCustomerArtifacts({ ...service, structured_notes: currentStructured });
}

function buildFreezeRelevanceUpdateQuery(knex, serviceId, payload) {
  return knex('service_records')
    .where({ id: serviceId })
    .whereRaw("(COALESCE(structured_notes::jsonb, '{}'::jsonb) -> 'reportRelevance') IS NULL")
    .update({
      structured_notes: knex.raw("COALESCE(structured_notes::jsonb, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ reportRelevance: payload })]),
    });
}

function assembleRelevancePayload(seasonal, continuity, watering) {
  const payload = { v: REPORT_RELEVANCE_VERSION };
  if (seasonal) payload.seasonal = seasonal;
  if (continuity) payload.continuity = continuity;
  if (watering) payload.wateringInstruction = watering;
  return Object.keys(payload).length > 1 ? payload : null;
}

async function freezeReportRelevanceForRecord(args = {}) {
  const { service, scheduledService, structuredNotes, fallbackWateringInstruction, knex } = args;
  if (!knex) return null;
  const currentStructured = parseJsonObject(structuredNotes ?? service?.structured_notes);
  if (!canFreezeRelevance(service, currentStructured)) return null;

  const serviceLine = service.service_line || detectServiceLine(service.service_type);
  const currentTypedSnapshot = parseJsonObject(service.service_data).typedReportSnapshot || null;
  const hasLawnAssessment = Boolean(currentStructured.lawnAssessmentId);
  const seasonal = buildSeasonalContext({ serviceLine, serviceDate: service.service_date, typedReportType: currentTypedSnapshot?.type, hasLawnAssessment });
  const [priorVisit, currentFindings] = await Promise.all([
    loadPriorSamePropertyVisit({ knex, service, scheduledService, serviceLine }).catch(() => null),
    knex('service_findings').where({ service_record_id: service.id }).select('id', 'title', 'detail', 'category').catch(() => []),
  ]);
  const continuity = buildVisitContinuity({
    serviceLine, hasLawnAssessment, priorVisit, currentStructured,
    currentProvenFindings: provenFindingRows(currentFindings, currentStructured), currentTypedSnapshot,
  });
  const watering = serviceLine === 'lawn' && !hasLawnAssessment && fallbackWateringInstruction?.state ? fallbackWateringInstruction : null;
  const payload = assembleRelevancePayload(seasonal, continuity, watering);
  if (!payload) return null;
  const updated = await buildFreezeRelevanceUpdateQuery(knex, service.id, payload);
  return updated > 0 ? payload : null;
}

async function foldFrozenReportRelevance(args = {}) {
  try {
    const frozen = await freezeReportRelevanceForRecord(args);
    if (frozen && args.structuredNotes && typeof args.structuredNotes === 'object') args.structuredNotes.reportRelevance = frozen;
    return frozen;
  } catch { return null; }
}

module.exports = {
  REPORT_RELEVANCE_VERSION, buildSeasonalContext, buildVisitContinuity, loadPriorSamePropertyVisit,
  readFrozenReportRelevance, resolveLiveReportRelevance, buildFreezeRelevanceUpdateQuery,
  freezeReportRelevanceForRecord, foldFrozenReportRelevance,
};
