'use strict';

// Smarter Service Reports — SWFL seasonal context & same-property past-visit
// continuity (owner 2026-12-04 "build core", $0/mo, 0 migrations, 0 gates,
// live web report only — simple emailed PDF stays untouched).

const { etCalendarDayOf } = require('../../utils/datetime-et');
const { dateOnlyString, formatDateOnly, validDateOnly } = require('../../utils/date-only');
const { detectServiceLine } = require('./service-line-configs');
const { resolveVisitPropertyScope, sameResolvedProperty } = require('./visit-property-scope');
const { PROPERTY_SCOPE_COLUMNS } = require('./same-line-visit');
const { parseJsonObject, serviceRecordSuppressesCustomerArtifacts } = require('../visit-history/history-filter');
const { isPerformedVisitOutcome } = require('../visit-history/performed-visits');
const { provenFindingRows } = require('./finding-provenance');
const { CLEAN_VISIT_FINDINGS } = require('./no-activity-finding');
const { customerCopyViolations, heldAccessCode } = require('./technician-report-copy');
const { checkWaterMowDeny, checkReentryPattern, checkSubDayDuration, checkBannedCopy, checkOverpromise, checkSafetyClaim } = require('./lawn-copy-guards');
const { isSupportProduct } = require('./treatment-summary');
const { classifyProduct } = require('./lawn-report-v2');
const { storedVisitMemoryFor } = require('./lawn-visit-memory');
const { isCockroachTypedReportType } = require('./pest-report-v2');
const { watchListForMonth } = require('../../config/tree-shrub-watch-list');
const { scorePests } = require('../pest-forecast/pests');

const REPORT_RELEVANCE_VERSION = 1;
const HISTORY_PAGE_SIZE = 25;
const MAX_HISTORY_PAGES = 8;
const EXCLUDED_LINES = new Set(['wdo_inspection', 'termite_slab_pretreat', 'waves_assessment']);
const EXCLUDED_TYPED = new Set(['wdo_inspection', 'termite_slab_pretreat']);
const MONTHS = Object.freeze(['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']);
const MONTH_SET = new Set(MONTHS);
const PRIOR_DATE_LABEL_RE = /^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(?:[1-9]|[12]\d|3[01])$/;
const NEGATION_RE = /\b(?:no|none|zero|without|not|absent|clear|negative|possible|possibly|suspected|potential|potentially|prior|previous|past|old|historical|reported)\b/i;
const OBSERVED_ACTIVITY_RE = /\b(?:activity|observed|noted|found|seen|active|trail(?:ing)?|nest|infest\w*|webbing|droppings|swarm\w*|mounds?|live|present|spotted)\b/i;
const ADVISORY_ONLY_RE = /^\s*(?:monitor|watch|check|inspect|keep|seal|trim|reduce|remove|prevent)\b/i;
const FAST_ACTIVITY_RE = /^Activity noted:\s+([a-z][a-z ,]*?)(?:\s+at\s+([a-z][a-z ,/]*?))?\.$/i;
const FAST_PEST_MAP = Object.freeze({ ants: 'ants', 'fire ants': 'fire ants', roaches: 'roaches', wasps: 'wasps', spiders: 'spiders', silverfish: 'silverfish' });
const FAST_ZONE_MAP = Object.freeze({ 'lanai / patio': 'the lanai and patio', lanai: 'the lanai', patio: 'the patio', foundation: 'the foundation perimeter', 'front entry': 'the front entry', garage: 'the garage', 'eaves / soffits': 'the eaves and soffits', eaves: 'the eaves', soffits: 'the soffits', kitchen: 'the kitchen' });
const PEST_TOKENS = Object.freeze([['fire ants', /\bfire\s+ants?\b/i], ['ants', /(?<!\bfire\s)\bants?\b/i], ['roaches', /\b(?:cock)?roach(?:es)?\b/i], ['wasps', /\bwasps?\b/i], ['spiders', /\bspiders?\b/i], ['silverfish', /\bsilverfish\b/i]]);
const ZONE_TOKENS = Object.freeze([['the lanai', /\blanai\b/i], ['the patio', /\bpatio\b/i], ['the foundation perimeter', /\bfoundation\b/i], ['the front entry', /\b(?:front\s+entry|front\s+door|entryway)\b/i], ['the garage', /\bgarage\b/i], ['the eaves', /\beaves?\b/i], ['the soffits', /\bsoffits?\b/i], ['the kitchen', /\bkitchen\b/i]]);
const SAFE_TS_LABELS = Object.freeze({ scale: 'scale', whitefly: 'whitefly', aphids: 'aphids', spider_mites: 'spider mites', caterpillars: 'caterpillars', sooty_mold: 'sooty mold', bed_weeds: 'bed weeds', cold_freeze_damage: 'cold-stress signs', chlorosis: 'leaf yellowing', leaf_spot: 'leaf-spot signs', heat_stress: 'heat stress', heat_drought_decline: 'dry-stress signs' });
const LAWN_APPLIED_NOUN = Object.freeze({ herbicide: 'weed control', pre_emergent: 'weed prevention', fungicide: 'fungus protection', insecticide: 'insect control', fertilizer: 'fertilizer', supplement: 'color support' });
const PEST_METHOD_LABEL = Object.freeze({ perimeter_spray: 'exterior perimeter treatment', crack_and_crevice: 'targeted crack-and-crevice treatment', spot_treatment: 'targeted spot treatment', bait_placement: 'targeted bait placement', dust_application: 'void treatment', granular_broadcast: 'exterior granular barrier treatment' });
const RODENT_CONSUMPTION_LABEL = Object.freeze({ none: 'no exterior bait consumption', light: 'light exterior bait consumption', moderate: 'moderate exterior bait consumption', heavy: 'heavy exterior bait consumption', empty: 'empty stations from exterior feeding' });
const LAWN_GUARDS = Object.freeze([checkWaterMowDeny, checkReentryPattern, checkSubDayDuration, checkBannedCopy, checkOverpromise, checkSafetyClaim]);

const joinNatural = (items) => (!items?.length ? '' : items.length === 1 ? items[0] : items.length === 2 ? `${items[0]} and ${items[1]}` : `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`);
const isSafeCustomerLine = (text) => { const s = String(text || '').replace(/\s+/g, ' ').trim(); return Boolean(s) && customerCopyViolations(s).length === 0 && !heldAccessCode(s); };
const isSafeLawnLine = (text) => isSafeCustomerLine(text) && LAWN_GUARDS.every((fn) => fn(String(text).trim()).length === 0);
const shortDateLabel = (d) => { const iso = dateOnlyString(d); return iso ? (formatDateOnly(iso, { month: 'short', day: 'numeric', year: undefined, timeZone: 'UTC' }) || null) : null; };
const SEASON_OF = (m) => (m === 12 || m <= 2 ? 'winter' : m <= 5 ? 'spring' : m <= 9 ? 'summer' : 'fall');

function resolveEtMonth(serviceDate) {
  if (!serviceDate) return null;
  let iso = dateOnlyString(serviceDate);
  if (!iso) { try { iso = etCalendarDayOf(serviceDate); } catch { iso = null; } }
  const m = validDateOnly(iso) ? Number(iso.slice(5, 7)) : 0;
  return m >= 1 && m <= 12 ? m : null;
}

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
  ? 'Spring is peak subterranean termite swarm season in Southwest Florida on warm, humid evenings. Watching for winged swarmers or mud tubes around the foundation helps catch activity early.'
  : 'Subterranean termites remain active underground year-round in Southwest Florida soil, even outside the spring swarm window. Periodic foundation checks help spot early signs between seasons.');

function treeShrubSeasonalBody(month) {
  const watchLabels = watchListForMonth(month)
    .filter((e) => e && !e.referOnly && Object.prototype.hasOwnProperty.call(SAFE_TS_LABELS, e.key))
    .map((e) => SAFE_TS_LABELS[e.key]).slice(0, 3);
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
  return body && (spec.isLawn ? isSafeLawnLine(body) : isSafeCustomerLine(body)) ? { title: spec.title, monthLabel: MONTHS[month - 1], body } : null;
}

const tokensIn = (text, table) => table.filter(([, re]) => re.test(String(text || ''))).map(([label]) => label);
const isNegatedActivity = (s) => s?.activityFound === false || s?.activityFound === 'no' || s?.pestActivity === 'none' || s?.pestActivityRating === 0;

// Strict closed-grammar parser for Fast Complete's buildFindingSentence() rows
// stored in service_findings ("Activity noted: Ants at lanai / patio."). Any
// unknown token fails closed so free-text technician notes never egress.
function parseFastActivitySentence(title) {
  const m = FAST_ACTIVITY_RE.exec(String(title || '').trim());
  if (!m) return [];
  const rawPests = m[1].split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const pests = rawPests.map((p) => FAST_PEST_MAP[p]);
  if (!rawPests.length || pests.some((p) => !p)) return [];
  const rawZones = m[2] ? m[2].split(',').map((s) => s.trim().toLowerCase()).filter(Boolean) : [];
  const zones = rawZones.map((z) => FAST_ZONE_MAP[z]);
  if (rawZones.length && zones.some((z) => !z)) return [];
  const zone = zones.length ? joinNatural([...new Set(zones)].slice(0, 2)) : null;
  return [...new Set(pests)].map((pest) => ({ pest, zone }));
}

function pushPestPairs(pairs, incoming) {
  for (const item of incoming) {
    if (pairs.length >= 2) break;
    if (!pairs.some((p) => p.pest === item.pest)) pairs.push(item);
  }
}

function provenFindingPairs(f) {
  if (!f || f.category === 'no_activity' || f.category === 'conducive_condition') return [];
  const title = String(f.title || '').trim();
  if (!title || NEGATION_RE.test(title) || ADVISORY_ONLY_RE.test(title) || !OBSERVED_ACTIVITY_RE.test(title)) return [];
  const fPests = tokensIn(title, PEST_TOKENS);
  if (fPests.length !== 1) return [];
  const fZones = tokensIn(title, ZONE_TOKENS);
  return [{ pest: fPests[0], zone: fZones.length === 1 ? fZones[0] : null }];
}

function collectPestPairs(rawFindings, provenFindings) {
  const pairs = [];
  for (const f of Array.isArray(provenFindings) ? provenFindings : []) {
    if (pairs.length >= 2) break;
    pushPestPairs(pairs, provenFindingPairs(f));
  }
  for (const f of Array.isArray(rawFindings) ? rawFindings : []) {
    if (pairs.length >= 2 || !f || f.category === 'no_activity') continue;
    pushPestPairs(pairs, parseFastActivitySentence(f.title));
  }
  return pairs;
}

function formatPestPairs(pairs) {
  if (!pairs.length) return null;
  const pests = pairs.map((p) => p.pest);
  const allSameZone = pairs.every((p) => p.zone === pairs[0].zone);
  if (allSameZone && pairs[0].zone) return `${joinNatural(pests)} activity was noted around ${pairs[0].zone}`;
  if (allSameZone) return `${joinNatural(pests)} activity was noted`;
  return `${pairs.map((p) => (p.zone ? `${p.pest} around ${p.zone}` : p.pest)).join(' and ')} were noted`;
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

const CANONICAL_PEST_CLEAR_TITLE = CLEAN_VISIT_FINDINGS.pest.title.toLowerCase();

function isWholeVisitAllClear(structured, rawFindings, provenFindings) {
  const raw = Array.isArray(rawFindings) ? rawFindings : [];
  const proven = Array.isArray(provenFindings) ? provenFindings : [];
  if (raw.some((f) => f && f.category !== 'no_activity') || proven.some((f) => f && f.category !== 'no_activity')) return false;
  return isNegatedActivity(structured)
    || proven.some((f) => f?.category === 'no_activity' && String(f.title || '').trim().toLowerCase() === CANONICAL_PEST_CLEAR_TITLE);
}

function buildPestContinuity({ priorDateLabel, priorRawFindings, priorProvenFindings, priorProducts, currentStructured, currentRawFindings, currentProvenFindings, currentFindingsUnavailable = false }) {
  const priorPairs = collectPestPairs(priorRawFindings, priorProvenFindings);
  const currentPairs = currentFindingsUnavailable ? [] : collectPestPairs(currentRawFindings, currentProvenFindings);
  const methods = summarizePestMethods(priorProducts);
  const priorActivity = formatPestPairs(priorPairs);
  const priorSentence = priorActivity
    ? `Last visit (${priorDateLabel}), ${priorActivity}.`
    : (methods.length ? `Last visit (${priorDateLabel}), we completed ${joinNatural(methods)}.` : null);
  if (!priorSentence) return null;

  const hasNoActivity = !currentFindingsUnavailable && !currentPairs.length && isWholeVisitAllClear(currentStructured, currentRawFindings, currentProvenFindings);
  const repeated = currentFindingsUnavailable ? null : priorPairs.find((p) => currentPairs.some((c) => c.pest === p.pest));
  const todaySentence = repeated
    ? `Today we noted ${repeated.pest} activity again during your service.`
    : (hasNoActivity && priorPairs.length ? "Today's visit recorded no active pest activity." : null);
  const lines = [priorSentence, todaySentence].filter(Boolean).filter(isSafeCustomerLine);
  return lines.length ? { title: `Since Your Last Visit (${priorDateLabel})`, priorDateLabel, lines } : null;
}

const intOrNull = (v) => (v === null || v === undefined || v === '' ? null : (Number.isInteger(Number(v)) && Number(v) >= 0 ? Number(v) : null));
function readStationVisit(snapshot) {
  const values = snapshot?.values;
  const checked = intOrNull(values?.stations_checked);
  const label = RODENT_CONSUMPTION_LABEL[String(values?.bait_consumption || '').trim().toLowerCase()];
  if (!(checked > 0 && label)) return null;
  // The visit that put them in from a plan checked none (services/station-plan.js).
  return snapshot.installed ? `${checked} exterior stations installed` : `${checked} exterior stations checked, ${label}`;
}
function readTrappingVisit(values) {
  const checked = intOrNull(values?.traps_checked);
  if (!(checked > 0)) return null;
  const trapWord = checked === 1 ? 'trap' : 'traps';
  if (/^initial/i.test(String(values?.trap_visit_type || '').trim())) return { isInitial: true, label: `${checked} ${trapWord} set (initial setup)` };
  const captures = intOrNull(values?.captures);
  return captures == null ? null : { isInitial: false, label: `${checked} ${trapWord} checked, ${captures} ${captures === 1 ? 'capture' : 'captures'}` };
}

function buildRodentContinuity({ priorDateLabel, priorSnapshot, currentSnapshot }) {
  const [pv, cv] = [priorSnapshot?.values || {}, currentSnapshot?.values || {}];
  const [pSt, cSt] = [readStationVisit(priorSnapshot), readStationVisit(currentSnapshot)];
  if (pSt && cSt) {
    const lines = [
      `Last visit (${priorDateLabel}): ${pSt}.`,
      `Today: ${cSt}.`,
    ].filter(isSafeCustomerLine);
    if (lines.length) return { title: 'Visit-to-Visit Progress', priorDateLabel, lines };
  }
  const [pTr, cTr] = [readTrappingVisit(pv), readTrappingVisit(cv)];
  if (pTr && cTr && !cTr.isInitial) {
    const lines = [`Last visit (${priorDateLabel}): ${pTr.label}.`, `Today: ${cTr.label}.`].filter(isSafeCustomerLine);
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
      if (!isSupportProduct({ name: row?.product_name || row?.name, activeIngredient: row?.active_ingredient, kind: cls.kind })) add(cls.kind);
    }
  }
  return nouns.slice(0, 3);
}

function buildNonAssessmentLawnContinuity({ priorDateLabel, priorStructured, priorProducts }) {
  const nouns = extractLawnAppliedNouns(priorStructured, priorProducts);
  if (!nouns.length) return null;
  const line = `Last lawn visit (${priorDateLabel}): applied ${joinNatural(nouns)}.`;
  const footnote = 'Shown from your prior visit record.';
  return isSafeLawnLine(line) && isSafeCustomerLine(footnote) ? { title: 'Prior Lawn Treatment', priorDateLabel, lines: [line], footnote } : null;
}

function continuityLineFor(serviceLine, hasLawnAssessment, currentTypedSnapshot) {
  const line = String(serviceLine || '').toLowerCase();
  const typed = String(currentTypedSnapshot?.type || '').toLowerCase();
  if (line === 'pest' && !currentTypedSnapshot) return 'pest';
  if (line === 'rodent' || typed.startsWith('rodent_')) return 'rodent';
  return line === 'lawn' && !hasLawnAssessment ? 'lawn' : null;
}

function buildVisitContinuity(opts = {}) {
  const { serviceLine, hasLawnAssessment = false, priorVisit, currentStructured = {}, currentRawFindings = [], currentProvenFindings = [], currentFindingsUnavailable = false, currentTypedSnapshot = null } = opts;
  const cLine = continuityLineFor(serviceLine, hasLawnAssessment, currentTypedSnapshot);
  const priorDateLabel = cLine && priorVisit ? shortDateLabel(priorVisit.serviceDate) : null;
  if (!priorDateLabel) return null;
  if (cLine === 'pest') {
    return buildPestContinuity({
      priorDateLabel, priorRawFindings: priorVisit.rawFindings, priorProvenFindings: priorVisit.provenFindings,
      priorProducts: priorVisit.products, currentStructured, currentRawFindings, currentProvenFindings, currentFindingsUnavailable,
    });
  }
  if (cLine === 'rodent') return buildRodentContinuity({ priorDateLabel, priorSnapshot: priorVisit.typedSnapshot, currentSnapshot: currentTypedSnapshot });
  return buildNonAssessmentLawnContinuity({ priorDateLabel, priorStructured: priorVisit.structuredNotes, priorProducts: priorVisit.products });
}

function priorTypedSnapshotIfCustomerVisible(structuredNotes, serviceData) {
  const mode = parseJsonObject(structuredNotes).typedReportDelivery || null;
  return mode && mode !== 'auto_send' ? null : (parseJsonObject(serviceData).typedReportSnapshot || null);
}

function isEligiblePriorCandidate(row, serviceLine) {
  if (!row || row.is_callback === true || serviceRecordSuppressesCustomerArtifacts(row)) return false;
  if ((row.service_line || detectServiceLine(row.service_type)) !== serviceLine) return false;
  const notes = parseJsonObject(row.structured_notes);
  return notes.internalOnlyCompletion !== true && isPerformedVisitOutcome(notes.visitOutcome);
}

function fetchHistoryPage({ knex, service, currentDate, page }) {
  return knex('service_records as sr')
    .leftJoin('scheduled_services as ss', 'ss.id', 'sr.scheduled_service_id')
    .where('sr.customer_id', service.customer_id)
    .whereRaw("COALESCE(sr.status, 'completed') = 'completed'")
    .whereRaw('COALESCE(sr.is_callback, false) = false')
    .where('sr.service_date', '<=', currentDate)
    .modify((q) => { if (service.id) q.whereNot('sr.id', service.id); })
    .orderBy('sr.service_date', 'desc').orderBy('sr.started_at', 'desc').orderBy('sr.id', 'desc')
    .limit(HISTORY_PAGE_SIZE).offset(page * HISTORY_PAGE_SIZE)
    .select('sr.id', 'sr.customer_id', 'sr.service_date', 'sr.started_at', 'sr.service_line', 'sr.service_type', 'sr.is_callback', 'sr.status', 'sr.structured_notes', ...PROPERTY_SCOPE_COLUMNS.map((c) => `ss.${c}`));
}

function sameDayOrder(row, service) {
  const curTs = Date.parse(service?.started_at || '');
  const rowTs = Date.parse(row?.started_at || '');
  if (!Number.isFinite(curTs) || !Number.isFinite(rowTs) || rowTs === curTs) return 'uncertain';
  return rowTs < curTs ? 'earlier' : 'later';
}

async function scanPriorHistoryPages({ knex, service, currentDate, serviceLine, currentScopeKey, caches }) {
  for (let page = 0; page < MAX_HISTORY_PAGES; page += 1) {
    const rows = await fetchHistoryPage({ knex, service, currentDate, page });
    const list = Array.isArray(rows) ? rows : [];
    for (const row of list) {
      if (!isEligiblePriorCandidate(row, serviceLine)) continue;
      if (dateOnlyString(row.service_date) === currentDate) {
        const order = sameDayOrder(row, service);
        if (order === 'later') continue;
        if (order === 'uncertain') return null;
      }
      const rowScope = await resolveVisitPropertyScope(row, knex, caches);
      if (!rowScope?.key) return null;
      if (sameResolvedProperty(currentScopeKey, rowScope.key)) return row;
    }
    if (list.length < HISTORY_PAGE_SIZE) return null;
  }
  return null;
}

async function frozenAddressMatchesScope(serviceData, currentScopeKey, knex, caches) {
  const addr = serviceData.reportIdentitySnapshot?.address;
  if (!addr?.line1) return true;
  const fScope = await resolveVisitPropertyScope({
    service_address_line1: addr.line1, service_address_line2: addr.line2,
    service_address_city: addr.city, service_address_zip: addr.zip,
  }, knex, caches);
  return sameResolvedProperty(currentScopeKey, fScope?.key);
}

async function loadPriorSamePropertyVisit({ knex, service, scheduledService = null, serviceLine }) {
  const currentDate = knex && service?.customer_id ? dateOnlyString(service.service_date) : null;
  if (!currentDate) return null;
  const caches = { propertyById: new Map(), estimateById: new Map() };
  const currentScope = await resolveVisitPropertyScope({ ...(scheduledService || {}), customer_id: service.customer_id }, knex, caches);
  if (!currentScope?.key) return null;
  const match = await scanPriorHistoryPages({ knex, service, currentDate, serviceLine, currentScopeKey: currentScope.key, caches });
  if (!match) return null;
  const [findingRows, productRows, dataRow] = await Promise.all([
    serviceLine === 'pest' ? knex('service_findings').where({ service_record_id: match.id }).select('id', 'title', 'detail', 'recommendation', 'category').catch(() => []) : [],
    serviceLine === 'pest' || serviceLine === 'lawn' ? knex('service_products').where({ service_record_id: match.id }).select('product_name', 'application_method', 'product_category', 'active_ingredient').catch(() => []) : [],
    knex('service_records').where({ id: match.id }).first('service_data').catch(() => null),
  ]);
  const serviceData = parseJsonObject(dataRow?.service_data ?? match.service_data);
  if (!(await frozenAddressMatchesScope(serviceData, currentScope.key, knex, caches))) return null;
  const rawFindings = Array.isArray(findingRows) ? findingRows : [];
  return {
    id: match.id, serviceDate: match.service_date, structuredNotes: parseJsonObject(match.structured_notes),
    rawFindings, provenFindings: provenFindingRows(rawFindings, match.structured_notes),
    products: Array.isArray(productRows) ? productRows : [],
    typedSnapshot: serviceLine === 'rodent' ? priorTypedSnapshotIfCustomerVisible(match.structured_notes, serviceData) : null,
  };
}

function validateSeasonalSection(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return null;
  const [title, body] = [String(s.title || '').trim(), typeof s.body === 'string' ? s.body.trim() : ''];
  const monthLabel = s.monthLabel == null ? null : String(s.monthLabel).trim();
  if (!title || !body || !isSafeCustomerLine(title) || !isSafeCustomerLine(body) || (monthLabel && !MONTH_SET.has(monthLabel))) return null;
  return { title, ...(monthLabel ? { monthLabel } : {}), body };
}

function validateContinuitySection(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s) || !Array.isArray(s.lines)) return null;
  const title = String(s.title || '').trim();
  const lines = s.lines.map((l) => String(l || '').trim()).filter(Boolean);
  const footnote = s.footnote ? String(s.footnote).trim() : null;
  const priorDateLabel = s.priorDateLabel == null ? null : String(s.priorDateLabel).trim();
  if (!title || !lines.length || (priorDateLabel && !PRIOR_DATE_LABEL_RE.test(priorDateLabel)) || !isSafeCustomerLine(title) || !lines.every(isSafeCustomerLine) || (footnote && !isSafeCustomerLine(footnote))) return null;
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
  const seasonal = buildSeasonalContext({ serviceLine: data?.serviceLine, serviceDate: service?.service_date, typedReportType: data?.typedReport?.type || null, hasLawnAssessment: false });
  return seasonal ? { v: REPORT_RELEVANCE_VERSION, seasonal } : null;
}

function canFreezeRelevance(service, currentStructured) {
  if (!service?.id || currentStructured.reportRelevance || currentStructured.internalOnlyCompletion === true) return false;
  return isPerformedVisitOutcome(currentStructured.visitOutcome) && !serviceRecordSuppressesCustomerArtifacts({ ...service, structured_notes: currentStructured });
}

function buildFreezeRelevanceUpdateQuery(knex, serviceId, payload) {
  return knex('service_records').where({ id: serviceId })
    .whereRaw("(COALESCE(structured_notes::jsonb, '{}'::jsonb) -> 'reportRelevance') IS NULL")
    .update({ structured_notes: knex.raw("COALESCE(structured_notes::jsonb, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ reportRelevance: payload })]) });
}

function isSafeWateringInstruction(inst) {
  if (!inst?.state || !Array.isArray(inst.lines)) return false;
  if (inst.later?.lines !== undefined && !Array.isArray(inst.later.lines)) return false;
  const all = [...inst.lines, ...(inst.later?.lines || []), ...(inst.mowHold?.line ? [inst.mowHold.line] : []), ...(inst.forecast?.line ? [inst.forecast.line] : [])];
  return all.every((s) => typeof s === 'string' && isSafeCustomerLine(s));
}

function assembleRelevancePayload(seasonal, continuity, watering) {
  const payload = { v: REPORT_RELEVANCE_VERSION };
  if (seasonal) payload.seasonal = seasonal;
  if (continuity) payload.continuity = continuity;
  if (watering && isSafeWateringInstruction(watering)) payload.wateringInstruction = watering;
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
  const cLine = continuityLineFor(serviceLine, hasLawnAssessment, currentTypedSnapshot);
  let continuity = null;
  if (cLine) {
    const [priorVisit, currentFindings] = await Promise.all([
      loadPriorSamePropertyVisit({ knex, service, scheduledService, serviceLine: cLine }).catch(() => null),
      cLine === 'pest' ? knex('service_findings').where({ service_record_id: service.id }).select('id', 'title', 'detail', 'recommendation', 'category').catch(() => null) : [],
    ]);
    const findingsUnavailable = cLine === 'pest' && !Array.isArray(currentFindings);
    const safeFindings = Array.isArray(currentFindings) ? currentFindings : [];
    continuity = buildVisitContinuity({
      serviceLine, hasLawnAssessment, priorVisit, currentStructured,
      currentRawFindings: safeFindings, currentProvenFindings: provenFindingRows(safeFindings, currentStructured),
      currentFindingsUnavailable: findingsUnavailable, currentTypedSnapshot,
    });
  }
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
  REPORT_RELEVANCE_VERSION, HISTORY_PAGE_SIZE, MAX_HISTORY_PAGES,
  buildSeasonalContext, buildVisitContinuity, loadPriorSamePropertyVisit,
  readFrozenReportRelevance, resolveLiveReportRelevance, buildFreezeRelevanceUpdateQuery,
  freezeReportRelevanceForRecord, foldFrozenReportRelevance,
};
