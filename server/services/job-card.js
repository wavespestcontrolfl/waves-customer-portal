/**
 * Job card — the Service Protocol drawer's cliff-notes tab (GATE_JOB_CARD).
 *
 * One read assembles what a tech needs in the driveway:
 *   strip      name / program line / phone, plus the access codes the strip
 *              renders tap-to-reveal (raw codes live ONLY here — never in
 *              the paragraph)
 *   paragraph  1–3 plain sentences, the deterministic template of portal
 *              facts (the model rewrite was removed 2026-10-03: its
 *              grounding validator rejected every attempt)
 *   sprayCheck per-product verdict against NWS hourly at the property
 *   products   the visit's protocol products as cards (verdict, short,
 *              planned amount, precautions, label/SDS, rotation, order)
 *   tank       the visit's carrier for the 110 / 1 gal mix helper, plus every
 *              active rig (equipment_systems) with its tank volume for a
 *              full-tank dose on that rig
 *
 * Read-only. No comms of any kind.
 */

const db = require('../models/db');
const logger = require('./logger');
const { gateEnvValue } = require('../config/feature-gates');
const { labelRainRuleFor } = require('../config/label-rain-rules');
const {
  isHeadwayLiquidProduct,
  isStrobeProLiquidProduct,
  AZOXY_PROP_HANDHELD_MIN_CARRIER_GAL,
  STROBE_PRO_HANDHELD_MAX_FL_OZ_PER_GAL,
} = require('../config/lawn-fungicide-equivalents');
const RESCHEDULE_RULES = require('../config/reschedule-rules');
const { treeShrubFieldGuide } = require('./tree-shrub-field-guide');
const { planHasBedBarrier } = require('./tree-shrub-completion-defaults');
const { asInstruction } = require('../config/protocol-step-instructions');
const { resolveCatalogProductForName } = require('./completion-product-defaults');
const { reviewedWeather, checkReviewedWeatherSources } = require('./product-label-weather');
const { stopReference } = require('./stop-reference');
const { labelSections } = require('./protocol-product-documents');
const { getHourlyRainOutlookForScreen } = require('./weather-forecast');
const { hourWords, rainWords, dryWords, sentence } = require('./weather-words');
const { heatSafetyFromRows } = require('./heat-index');
// The classifier that stamps service_records.service_line — a callback
// visit is 'pest' there, so the history filter must agree.
const { detectServiceLine } = require('./service-report/service-line-configs');
const { SEVERITY_RANK } = require('./service-report/premium-experience');
const { addETDays, etDateString, etCalendarDayOf, parseETDateTime, formatETTime } = require('../utils/datetime-et');
const contextAggregator = require('./context-aggregator');
const { awayWatchCardLines } = require('./away-watch');

const { redactAccessCodes } = contextAggregator;
const { matchServiceProtocol, followupVisitMatch, monthVisit } = require('./protocol-matcher');
const { CARD_COLUMNS } = require('./reservice-pest-card');
const { bookedCard, bookedCardKey } = require('./mosquito-rotation');
const PLAN_PROBLEMS = require('../../shared/lawn-plan-problem-codes.json');
const { isLaterPackageVisit } = require('./protocol-package-stage');
const { stripPriceTokensFromText } = require('./protocol-reader');
const { isMistingDesignConsultation, isMistingSystemServiceUnconfigured } = require('../utils/mosquito-misting-system');
const {
  buildPlanForService, matchCatalogProduct, buildProductInventorySnapshot, summarizeCalibration, getActiveCalibrations,
  itemHasNitrogen, itemHasPhosphorus, parseProtocolLines,
} = require('./waveguard-plan-engine');
const { stampedDivergesSql } = require('./stamped-address');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const { isSmsReaction } = require('./sms-intent');
const { excludeRecruitingSmsLog } = require('../utils/recruiting-thread-scope');
const { convertInventoryQuantity, normalizeInventoryUnit } = require('./inventory-units');
const { buildOrderSize, parsePackIntoUnit } = require('./inventory-order-sizes');
const { lowReason } = require('./procurement/stock-outlook');
const { isServingProtocol } = require('./lawn-program');
const { getAreaRainfall } = require('./lawn-water-area');
const { latestComparableGroupApplication, evaluateWaveGuardManagerApprovals } = require('./waveguard-approval-engine');
const { fertilizerSafetyRules } = require('./lawn-fertilizer-safety');
const { EVERY_VISIT_SAFETY } = require('../config/every-visit-safety');
const { resolveProductIn, noProductSentence, governedRateFor, addOnKeyOfVisit } = require('./area-addon-governed-rate');
const { coveredByBackup, planOnHand } = require('../utils/protocol-backup-product');
const { labelUseRate, labelRateCarrier, labelRateHoldText, perGallonRate, normalizeEpa } = require('../utils/protocol-label-rate');
const { previewText } = require('../utils/visit-notes');
const { onceFor } = require('../utils/read-once');
const { isConsultation } = require('./truck-kit');
const { ACTIVE_SPRAYER_PRESETS } = require('./product-use-rates');
const { loadLawnGrass, visitGrassProfile } = require('./job-card-lawn-grass');
const spreaderSettings = require('./spreader-settings');
const { lawnDoseForCard } = require('./lawn-dose-plan');
const { attachProductFacts } = require('./product-card-facts');
const { loadPrefsForVisit } = require('./call-notes-by-house');
const { bandMixRow, bandForRows, bandOfRows, bandWarning } = require('./pest-band-sprayer');
const { oneTimeLawnVisit, treatmentPick, treatmentIssue } = require('./one-time-lawn-visit');
const { isPickable: roachIsPickable, roachPick } = require('./roach-kind');
const { treatmentLines, treatmentSheet } = require('./one-time-lawn-products');

// Office fallback when a property has no coordinates — the same point the
// day feed's current-conditions call uses (routes/admin-schedule.js).
const SPRAY_WINDOW_HOURS = 4;
// Spray rain rules (owner 2026-10-26, D1 = A): one odds table for every rain number, the weather
// rebooker's own. Owner 2026-10-29 ("i just want to warn techs"): no weather
// reading withholds a dose; a reading past the hold tier is a caution that names it, and rain past it is
// the stronger Warning level (plan page "Spray Weather Warnings", step 2).
const RAIN_CAUTION_ABOVE_PCT = RESCHEDULE_RULES.weather.rain.caution_if_rain_prob_above;
const RAIN_HOLD_ABOVE_PCT = RESCHEDULE_RULES.weather.rain.reschedule_if_rain_prob_above;
const MAX_PARAGRAPH_WORDS = 60;

function jobCardEnabled() {
  return gateEnvValue('GATE_JOB_CARD');
}

// How the booked reason was taken down. A call is an AI summary, never the
// customer's exact words, so the card never quotes it.
const CUSTOMER_REQUEST_SOURCES = new Set(['picker', 'text', 'call', 'office']);
function customerRequestNote(svc) {
  let pests = svc.customer_request_pests;
  if (typeof pests === 'string') pests = parseJson(pests);
  const pestWords = (Array.isArray(pests) ? pests : [])
    .map((p) => clean(String(p || '').replace(/[_-]+/g, ' '), 40))
    .filter(Boolean)
    .slice(0, 8);
  const text = clean(svc.customer_request, 1000);
  if (!text && !pestWords.length) return null;
  return {
    text: text || null,
    source: CUSTOMER_REQUEST_SOURCES.has(svc.customer_request_source) ? svc.customer_request_source : null,
    pests: pestWords,
  };
}

// ── Facts ───────────────────────────────────────────────────────────────────

const OPEN_REQUEST_TERMINAL = ['resolved', 'closed', 'cancelled'];

function parseJson(value) {
  if (value == null) return null;
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return null; }
}

function clean(value, max = 240) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  // The same redactor the customer-assistant grounding uses: a code typed
  // into a free-text note must not ride into the paragraph. Truncate at a
  // word boundary so summaries never cut mid-word ("over the estima").
  const redacted = redactAccessCodes(text);
  if (redacted.length <= max) return redacted;
  return previewText(redacted, max) || redacted.slice(0, max);
}
/**
 * Strip the property's KNOWN code values from every string in the
 * model-safe facts: the keyword redactor cannot catch a bare "4545#" pasted
 * into a note, but the loader knows the exact values it must never ground.
 */
// The known codes as one pattern: every non-empty stored value (the property
// API sets no minimum length) plus its bare alphanumeric form, so "4545#"
// on file also catches a note's "Try 4545 first". A short or bare form is
// matched as a whole token so "12" does not eat dates ("-12", "08.12").
// Case-insensitive: a code stored as BLUE pasted as blue is still the code.
function knownCodePattern(codes, flags = 'i') {
  const esc = (c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const bounded = (c) => `(?<![A-Za-z0-9.-])${esc(c)}(?![A-Za-z0-9.-])`;
  // Literal forms before bare forms: "1234+" must be eaten whole, not as
  // another code's bare "1234" leaving the "+".
  const literals = [];
  const bares = [];
  for (const code of codes.map((c) => String(c.code || '').trim()).filter(Boolean)) {
    literals.push(code.length < 4 ? bounded(code) : esc(code));
    const bare = code.replace(/[^A-Za-z0-9]/g, '');
    if (bare && bare !== code) bares.push(bounded(bare));
  }
  const parts = [...literals, ...bares];
  return parts.length ? new RegExp(parts.join('|'), flags) : null;
}
function scrubKnownCodes(value, codes) {
  const re = knownCodePattern(codes, 'gi');
  if (!re) return value;
  const walk = (v) => {
    if (typeof v === 'string') return v.replace(re, '[code]');
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value);
}
function cleanRaw(value, max = 240) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, max) : '';
}

function petLine(prefs) {
  if (!prefs) return '';
  const structured = parseJson(prefs.pets_structured);
  if (Array.isArray(structured) && structured.length) {
    const names = structured
      .map((p) => clean(p?.type || p?.species || p?.name, 30))
      .filter(Boolean);
    if (names.length) return names.join(', ');
  }
  const count = Number(prefs.pet_count || 0);
  const details = clean(prefs.pet_details, 120);
  if (details) return details;
  if (count > 0) return `${count} pet${count === 1 ? '' : 's'}`;
  return '';
}

function accessCodes(prefs) {
  if (!prefs) return [];
  return [
    ['Neighborhood gate', prefs.neighborhood_gate_code],
    ['Property gate', prefs.property_gate_code],
    ['Garage', prefs.garage_code],
    ['Lockbox', prefs.lockbox_code],
  ]
    .filter(([, code]) => cleanRaw(code, 40))
    .map(([label, code]) => ({ label, code: cleanRaw(code, 40) }));
}

// Away mode is a fact only while it is current (ET): a lapsed date is not
// "customer away".
function awayUntil(prefs, now = new Date()) {
  if (!prefs?.away_mode_until) return null;
  const until = etCalendarDayOf(prefs.away_mode_until);
  return until && until >= etDateString(now) ? until : null;
}

function wateringLine(prefs) {
  if (!prefs || prefs.irrigation_system === false) return '';
  const days = parseJson(prefs.watering_days);
  const dayText = Array.isArray(days) && days.length ? days.map((d) => clean(d, 12)).filter(Boolean).join('/') : '';
  const minutes = Number(prefs.irrigation_run_minutes || 0);
  const inches = Number(prefs.irrigation_inches_per_week || 0);
  const parts = [];
  if (dayText) parts.push(dayText);
  if (minutes > 0) parts.push(`${minutes} min`);
  if (inches > 0) parts.push(`${inches}"/wk`);
  return parts.join(', ');
}

// Present AND in range, checked before any numeric coercion (Number(null)
// and Number('') are 0, which would send the NWS lookup to the Gulf of
// Guinea instead of the office fallback).
// The booked property's pin, one source per pair: the visit's own lat/lng
// when BOTH are stored; else the customer's primary pair, only when the
// stamped address does not diverge from it (dispatch's rule) — else no
// pin, no forecast. Never one coordinate from each source (the arrival
// detector's rule): a hybrid point is a wrong location with a real verdict.
function visitPinSql(visitCol, customerCol) {
  return `CASE WHEN ss.lat IS NOT NULL AND ss.lng IS NOT NULL THEN ss.${visitCol} WHEN NOT ${stampedDivergesSql('ss', 'c')} THEN c.${customerCol} END`;
}
function propertyCoords(latRaw, lngRaw) {
  if (latRaw == null || latRaw === '' || lngRaw == null || lngRaw === '') return null;
  const lat = Number(latRaw);
  const lng = Number(lngRaw);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return null;
  return { lat, lng };
}

// The 7 days ending on the viewed visit's date (today at the latest): a
// historical card's grounding is that week's rain, not this week's.
async function loadRain7d(dbh, customer, serviceDate = null, deps = {}) {
  if (!customer?.lawn_water_area_id) return null;
  const today = etDateString(new Date());
  const until = serviceDate && serviceDate < today ? serviceDate : today;
  const since = etDateString(addETDays(parseETDateTime(`${until}T12:00`), -6));
  // The canonical reader: null unless every day of the window is on file,
  // so a missed sync day never reads as a dry week.
  return (deps.getAreaRainfall || getAreaRainfall)(customer.lawn_water_area_id, since, until, dbh);
}

async function loadLastVisit(dbh, customerId, serviceLine, beforeDate = null) {
  const record = await dbh('service_records as sr')
    .where({ 'sr.customer_id': customerId, 'sr.status': 'completed' })
    // History means BEFORE this visit — never the visit's own record or a
    // later one when an older appointment's card is opened.
    .modify((qb) => { if (beforeDate) qb.where('sr.service_date', '<', beforeDate); })
    .modify((qb) => { if (serviceLine) qb.where('sr.service_line', serviceLine); })
    .orderBy('sr.service_date', 'desc')
    .orderBy('sr.started_at', 'desc')
    .select('sr.id', 'sr.service_date', 'sr.started_at', 'sr.service_type', 'sr.technician_notes', 'sr.is_callback')
    .first()
    .catch(() => ({ unavailable: true }));
  // A failed lookup is not "no history" — the template says so instead
  // of claiming a first visit.
  if (record?.unavailable) return { unavailable: true };
  if (!record) return null;
  // severity is text: rank it (critical > high > medium > low > info)
  // with the report's own ranking, never alphabetically.
  // A failed findings read is not "no findings": the headline finding is
  // the visit's most important fact, so the history reads as unavailable.
  const findings = await dbh('service_findings')
    .where({ service_record_id: record.id })
    .select('title', 'severity')
    .catch(() => ({ unavailable: true }));
  if (findings?.unavailable) return { unavailable: true };
  const rank = (f) => SEVERITY_RANK[String(f?.severity || '').toLowerCase()] || 0;
  const finding = (Array.isArray(findings) ? findings : []).filter((f) => f?.title).sort((a, b) => rank(b) - rank(a))[0] || null;
  return {
    date: etCalendarDayOf(record.service_date),
    serviceType: clean(record.service_type, 60),
    summary: clean(finding?.title || record.technician_notes, 120),
    callback: Boolean(record.is_callback),
    // The instant "since the last visit" is measured from: the visit's
    // start when recorded, else ET midnight of its day. Stripped from the
    // model-safe facts by the loader.
    startedAt: record.started_at ? new Date(record.started_at) : parseETDateTime(`${etCalendarDayOf(record.service_date)}T00:00`),
  };
}

/**
 * Open service requests plus the last 90 days of complaints. Both reads fail
 * closed (503, like preferences): an URGENT open request is a safety-critical
 * fact the paragraph must carry, so a failed read must never render as
 * "nothing open". customer_interactions has no resolution state, so a
 * complaint is recent history — reported with its date, never as open.
 */
async function loadOpenIssues(dbh, customerId) {
  const [requests, complaints] = await Promise.all([
    dbh('service_requests')
      .where({ customer_id: customerId })
      .whereNotIn('status', OPEN_REQUEST_TERMINAL)
      // Urgent first: three newer routine requests must never push an
      // older urgent one past the cutoff.
      .orderByRaw("CASE WHEN urgency = 'urgent' THEN 0 ELSE 1 END")
      .orderBy('created_at', 'desc')
      .select('subject', 'category', 'urgency', 'created_at')
      .limit(3)
      .catch((err) => { throw unavailable('Open requests unavailable', err); }),
    dbh('customer_interactions')
      .where({ customer_id: customerId, interaction_type: 'complaint' })
      .where('created_at', '>', new Date(Date.now() - 90 * 86400000))
      .orderBy('created_at', 'desc')
      .select('subject', 'body', 'created_at')
      .limit(2)
      .catch((err) => { throw unavailable('Complaint history unavailable', err); }),
  ]);
  return {
    issues: requests.map((r) => ({ text: clean(r.subject || r.category, 80), urgent: r.urgency === 'urgent' })).filter((i) => i.text),
    recentComplaints: complaints.map((c) => ({ date: etDateString(c.created_at), text: clean(c.subject || c.body, 80) })).filter((c) => c.text),
  };
}

/**
 * Calls since the last visit, through the canonical reader
 * (context-aggregator.getRecentCalls): sandbox, spam, wrong-number, robocall
 * and vendor calls are excluded on every signal the processor persists
 * (source, processing_status, legacy extraction, validated V2 call_nature)
 * and summaries arrive code-redacted — a test call must never be rewritten
 * into the briefing. Its 60-day / 4-call window bounds the read. Null when
 * the lookup failed: the template says so instead of "no calls".
 */
// Calls between the previous visit and THIS visit's start: a historical
// card must not show later conversations as its pre-visit context.
// The texts window (owner ruling 2026-10-03: "last 14 days"): the 14 ET
// days up to and including the visit's day, never past now. Deliberately
// independent of last-visit and arrival records — "since the last visit"
// had a corner for every lifecycle state (Codex #5685 r2–r8).
const TEXTS_WINDOW_DAYS = 14;
function textsWindow(scheduledDate, now = new Date()) {
  const day = etCalendarDayOf(scheduledDate) || etDateString(now);
  const dayStart = parseETDateTime(`${day}T00:00`);
  const dayEnd = parseETDateTime(`${etDateString(addETDays(parseETDateTime(`${day}T12:00`), 1))}T00:00`);
  const since = parseETDateTime(`${etDateString(addETDays(parseETDateTime(`${day}T12:00`), -(TEXTS_WINDOW_DAYS - 1)))}T00:00`);
  return { since: since < dayStart ? since : dayStart, until: dayEnd < now ? dayEnd : now };
}

// The customer's own recent texts inside textsWindow. Inbound only; a
// tapback quotes a Waves text and is never their words; an unresolved
// review-ask reservation is not a delivered message; recruiting rows are
// owner-only. null = unreadable (the card says so), never an empty history.
const TEXTS_MAX = 3;
const TEXTS_PAGE = 25;
async function loadTextsSince(dbh, customerId, scheduledDate, now = new Date()) {
  const { since: windowSince, until } = textsWindow(scheduledDate, now);
  try {
    // Nothing from before the last completed service (owner 2026-12-23).
    const lastDay = await require('./tech-visit-texts').lastServiceDay(dbh, { customer_id: customerId, scheduled_date: scheduledDate });
    const lastStart = lastDay ? parseETDateTime(`${lastDay}T00:00`) : windowSince;
    const since = lastStart > windowSince ? lastStart : windowSince;
    // Typed reactions are dropped in SQL; a tapback that only its body
    // gives away is dropped here, so pages are read until three real texts
    // are kept or the window itself runs out — no run of reactions hides
    // the text before it. Pages step by position over a total order
    // (created_at, then the unique id), so rows sharing a timestamp at a
    // page edge are never skipped; a text landing mid-read can only repeat
    // a row, which the id check drops.
    const kept = [];
    const seen = new Set();
    for (let offset = 0; ; offset += TEXTS_PAGE) {
      // The customer timeline's own exclusions: recruiting rows (an applicant
      // who is also a customer; owner-only) and unresolved send reservations.
      const rows = await excludeUnresolvedSendReservations(excludeRecruitingSmsLog(dbh('sms_log').where({ customer_id: customerId })))
        .where('direction', 'inbound')
        .whereRaw("COALESCE(sms_log.message_type, '') <> 'sms_reaction'")
        .where('created_at', '>=', since)
        .where('created_at', '<', until)
        .select('id', 'created_at', 'message_body', 'message_type')
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(TEXTS_PAGE)
        .offset(offset);
      for (const r of rows) {
        if (seen.has(r.id)) continue;
        seen.add(r.id);
        if (r.message_type === 'sms_reaction' || isSmsReaction(r.message_body)) continue;
        const text = clean(r.message_body, 300);
        if (text) kept.push({ date: etDateString(new Date(r.created_at)), text });
        if (kept.length >= TEXTS_MAX) return kept;
      }
      if (rows.length < TEXTS_PAGE) return kept;
    }
  } catch (err) {
    logger.warn(`[job-card] texts unavailable for ${customerId}: ${err.code || err.name || 'error'}`);
    return null;
  }
}

// Photos the customer sent before the visit (GATE_VISIT_PREP_PHOTOS's own
// hardened reader — the Visit Brief's "Customer flagged"): topic, where,
// their note and how many photos. The thumbnails come from
// GET /admin/schedule/:id/visit-prep-photos, which owns the signing and
// the reassignment recheck. Gate off or unreadable = no key.
async function loadPrepPhotos(dbh, svc) {
  if (!require('../config/feature-gates').visitPrepPhotosLive()) return undefined;
  try {
    const flagged = await require('./visit-prep').customerFlaggedFacts(svc, dbh);
    if (!flagged?.length) return null;
    return flagged.map((f) => ({
      sentAt: f.sentAt,
      topic: f.topic,
      locationOnProperty: f.locationOnProperty,
      note: clean(f.note, 500) || null,
      photoIds: f.photoIds,
    }));
  } catch (err) {
    logger.warn(`[job-card] prep photos unavailable for ${svc.id}: ${err.code || err.name || 'error'}`);
    return undefined;
  }
}

async function loadCallsSince(customerId, sinceInstant, deps = {}, untilInstant = null) {
  const read = deps.getRecentCalls || ((id, opts) => contextAggregator.getRecentCalls(id, opts));
  const rows = await read(customerId, { sentinelOnError: true });
  if (!Array.isArray(rows)) return null;
  const since = sinceInstant ? new Date(sinceInstant).getTime() : 0;
  const until = untilInstant ? new Date(untilInstant).getTime() : Infinity;
  return rows
    .filter((r) => { const t = new Date(r.created_at).getTime(); return t > since && t < until; })
    .slice(0, 3)
    .map((r) => ({ summary: clean(r.call_summary, 140), direction: r.direction || null, date: etDateString(r.created_at) }));
}

/**
 * The visit's add-on lines (dispatch stores them per appointment). Fails
 * closed: a silently missing line would drop its products and precautions.
 */
// The sold scope of an area add-on, as the booking stored it (scheduled_services /
// scheduled_service_addons `area_addon_scope`, written by area-addon-visit-rows.js):
// { areaSqFt, tierSqFt, grassType }. Null for any other row or a value that is not an object.
function soldScopeOf(value) {
  let scope = value;
  if (typeof scope === 'string') { try { scope = JSON.parse(scope); } catch { return null; } }
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return null;
  return scope;
}

async function loadAddons(dbh, serviceId) {
  const rows = await dbh('scheduled_service_addons as a')
    .leftJoin('services as s', 'a.service_id', 's.id')
    .where({ 'a.scheduled_service_id': serviceId })
    .orderBy('a.created_at', 'asc')
    .orderBy('a.id', 'asc')
    // Identity, not the display name: the category snapshot taken at booking,
    // else the live catalog row's category. No identity → no protocol. The
    // service key (same rule) fixes the protocol visit where a matcher rule
    // claims it.
    .select('a.service_name', 'a.area_addon_scope', dbh.raw('COALESCE(a.service_category_snapshot, s.category) as category'), dbh.raw('COALESCE(a.service_key_snapshot, s.service_key) as service_key'))
    .catch((err) => { throw unavailable('Add-on lines unavailable', err); });
  return rows.map((r) => ({ name: clean(r.service_name, 80), category: r.category || null, serviceKey: r.service_key || null, ...(soldScopeOf(r.area_addon_scope) ? { areaAddOnScope: soldScopeOf(r.area_addon_scope) } : {}) })).filter((a) => a.name);
}

// Catalog category → the treatment programs it may resolve to (the
// matcher's pick is honoured only inside `any`, else the category's
// `fallback`), so "Initial German Roach Knockdown" under pest_control
// resolves the cockroach program and "Quarterly Pest + Termite Bait
// Station" the termite-bait protocol (the matcher's deliberate composite
// pick — the tech needs the station steps), while "Pest Inspection
// Service" — inspection by identity, pest by name — resolves nothing. Specialty is a
// grab-bag (tick, wildlife, bee/wasp, the general appointment …) with no
// category default: its treatments are admitted by catalog identity
// (`keys`: fire ant, flea, tick → the pest program's matcher visit; the
// bed-bug treatment → its own program) or, for the bed-bug rows booked
// before the catalog link, by name. Inspection / other and an unknown
// category resolve no products. `nonChemical` service keys — the mechanical
// lawn services (core aeration, dethatching, plugging, top dressing) and
// the rodent rows whose catalog scope has no bait or rodenticide (trapping
// and its follow-ups, the trap-only retainers, exclusion / wire mesh / bird
// box, the trapping + exclusion + sanitation bundles, the paid inspection,
// the guarantee, sanitation) — are work without a chemical program: the
// catalog classifies them lawn_care / rodent, so the category alone would
// hand them the program's lines (rodent visit 2 mixes trap setup with
// Contrac Blox bait stations) and let the tank search dose any pesticide
// on them. The bait-station services keep the program.
const ADDON_PROGRAMS = Object.freeze({
  // Area add-ons (migration 20261008200000): the category's recurring program
  // lines (the lawn visit's products, the pest visit's steps) are NOT their
  // work. The web sweep applies no product (nonChemical); the five chemical
  // add-ons route to the `area_addon` protocol program by key, whatever
  // their category (lawn_care `keys` below; protocols.json area_addon).
  pest_control: { any: ['pest', 'cockroach', 'flea', 'bed_bug', 'bee_wasp', 'termite'], fallback: 'pest', nonChemical: ['area_addon_web_sweep'] },
  lawn_care: {
    any: ['lawn'],
    fallback: 'lawn',
    // lawn_soil_test (20261102070000): a soil sample for the lab, no product.
    nonChemical: ['lawn_aeration', 'dethatching', 'plugging', 'top_dressing', 'lawn_soil_test'],
    keys: {
      area_addon_bed_pre_emergent: 'area_addon',
      area_addon_lawn_insect_spot: 'area_addon',
      area_addon_fire_ant_yard: 'area_addon',
      area_addon_lawn_insect_preventive: 'area_addon',
      area_addon_hardscape_weed: 'area_addon',
      bed_weed_control: 'bed_weeds',
    },
  },
  // mosquito_misting_system (the misting SYSTEM's design-visit identity) is
  // suppressed by the shared isMistingDesignConsultation predicate in
  // addonProgramKey below — key-first, name only for a keyless row — so it
  // no longer needs its own nonChemical entry here.
  // The converted misting system (misting PR 2a): matchServiceProtocol routes its catalog keys (and the keyless plan phrase) to the
  // mosquito_misting program, which must be allowed here or the barrier fallback would hand the visit the barrier spray steps.
  mosquito: { any: ['mosquito', 'mosquito_misting'], fallback: 'mosquito' },
  // Beetle heat and vendor work applies no product.
  termite: { any: ['termite'], fallback: 'termite', nonChemical: ['powderpost_beetle', 'powderpost_beetle_furniture'] },
  rodent: {
    any: ['rodent'],
    fallback: 'rodent',
    nonChemical: [
      'rodent_sanitation_light', 'rodent_sanitation_medium', 'rodent_sanitation_standard', 'rodent_sanitation_heavy',
      'rodent_trapping', 'rodent_trapping_followup', 'rodent_trapping_followup_3pack', 'rodent_trap_check_additional',
      'trap_only_retainer_standard', 'trap_only_retainer_plus', 'trap_only_retainer_monthly',
      // rodent_exclusion is the combined "Rodent Exclusion & Trapping Service": seal and trap, no bait.
      'rodent_exclusion', 'rodent_exclusion_only', 'rodent_wire_mesh', 'rodent_bird_box',
      'rodent_trapping_exclusion', 'rodent_trapping_sanitation', 'rodent_trapping_exclusion_sanitation',
      'rodent_inspection', 'rodent_guarantee', 'rodent_dead_animal_removal', 'rodent_dead_animal_sanitation', 'rodent_general_one_time',
    ],
  },
  tree_shrub: { any: ['tree_shrub', 'palm_injection'], fallback: 'tree_shrub' },
  // flea_tick is the flea service ("Flea Control Service"): its own program since 2026-11-25. Ticks stay on the pest tick card.
  // bee_wasp_removal routes to bee_wasp (owner pick D14, 2026-11-25).
  specialty: {
    any: ['bed_bug', 'flea', 'bee_wasp'],
    fallback: null,
    nonChemical: ['mud_dauber_removal', 'wildlife_trapping', 'waveguard_membership'],
    keys: { fire_ant: 'pest', flea_tick: 'flea', tick_control: 'pest', bed_bug_treatment: 'bed_bug', bed_bug_heat_treatment: 'bed_bug', bee_wasp_removal: 'bee_wasp', honey_bee_removal: 'bee_wasp' },
  },
});
// Rodent trap, check, exclusion, sanitation, dead-animal, and bird-box work stays nonChemical above (no rodenticide lines or tank
// dosing), while surfacing its card's steps and biohazard/safety rules. Guarantee stays billing-only (no field card).
const RODENT_PROCEDURE_ONLY_KEYS = new Set([
  'rodent_trapping', 'rodent_trapping_followup', 'rodent_trapping_followup_3pack', 'rodent_trap_check_additional',
  'trap_only_retainer_standard', 'trap_only_retainer_plus', 'trap_only_retainer_monthly',
  'rodent_inspection', 'rodent_general_one_time', 'rodent_exclusion', 'rodent_exclusion_only', 'rodent_wire_mesh', 'rodent_bird_box',
  'rodent_trapping_exclusion', 'rodent_sanitation_light', 'rodent_sanitation_medium', 'rodent_sanitation_standard',
  'rodent_sanitation_heavy', 'rodent_dead_animal_removal', 'rodent_dead_animal_sanitation', 'rodent_trapping_sanitation', 'rodent_trapping_exclusion_sanitation',
]);
const NONCHEMICAL_FIELD_KEYS = new Set(['mud_dauber_removal', 'area_addon_web_sweep', 'wildlife_trapping']);
const LAWN_JOB_KEYS = new Set(['plugging', 'lawn_soil_test']);
const BILLING_ONLY_KEYS = new Set(['waveguard_membership', 'rodent_guarantee']);
const BILLING_ONLY_NOTE = 'Plan or warranty item — no field protocol';
const noProtocolNote = (category, serviceKey) => (
  BILLING_ONLY_KEYS.has(serviceKey) ? BILLING_ONLY_NOTE : `No treatment protocol for this service (${category})`
);
const PROCEDURE_ONLY_NOTE = 'Trap and exclusion work: steps only, no products on this card';
const ASSESSMENT_NOTE = 'Assessment: steps only, no products on this card';
const INSPECTION_PROCEDURE_ONLY = Object.freeze({
  lawn_inspection: ['assessment', ASSESSMENT_NOTE],
  wdo_inspection: ['termite', 'WDO inspection: steps only, no products on this card'],
  termite_inspection: ['termite', 'Termite inspection: steps only, no products on this card'],
  rodent_inspection: ['rodent', PROCEDURE_ONLY_NOTE],
});
const NONCHEMICAL_FIELD_NOTE = 'Field procedure: steps only, no products on this card';
function procedureOnlySpec(category, serviceKey) {
  if (category === 'inspection' && INSPECTION_PROCEDURE_ONLY[serviceKey]) return INSPECTION_PROCEDURE_ONLY[serviceKey];
  if (category === 'rodent' && RODENT_PROCEDURE_ONLY_KEYS.has(serviceKey)) return ['rodent', PROCEDURE_ONLY_NOTE];
  if (LAWN_JOB_KEYS.has(serviceKey)) return ['lawn_jobs', NONCHEMICAL_FIELD_NOTE];
  if (NONCHEMICAL_FIELD_KEYS.has(serviceKey)) return ['field_nonchemical', NONCHEMICAL_FIELD_NOTE];
  return [];
}
function procedureOnlyResolve({ category, name, serviceKey, scheduledDate, isFollowup }, protocols) {
  const [programKey, note] = procedureOnlySpec(category, serviceKey);
  if (!programKey || !protocols?.[programKey]) return null;
  const resolved = resolveProtocolLines(name, scheduledDate, protocols, [], { programKey, serviceKey, isFollowup: isFollowup === true });
  return resolved.visit && resolved.procedure ? { visit: resolved.visit, procedure: resolved.procedure, note } : null;
}

function addonProgramKey(category, name, protocols, serviceKey = null) {
  const rule = ADDON_PROGRAMS[category];
  if (!rule) return null;
  // The misting SYSTEM's design-visit identity is a consultation, not a
  // treatment — checked key-first (the shared predicate), so a name-only
  // appointment with no serviceKey attached is suppressed the same as a
  // keyed one, instead of falling through to `rule.fallback` below
  // (matchServiceProtocol already returns a null programKey for this
  // identity, but `rule.any.includes(null)` is false, so the fallback would
  // otherwise still hand it the category's chemical program). A keyless row
  // naming a different, not-yet-built phase (install/maintenance/refill)
  // also gets no protocol here — there is no live program for it either,
  // and it must not fall through to the barrier program's `fallback`.
  if (isMistingDesignConsultation({ serviceKey, name }) || isMistingSystemServiceUnconfigured({ serviceKey, name })) return null;
  if (serviceKey && rule.nonChemical?.includes(serviceKey)) return null;
  if (serviceKey && rule.keys?.[serviceKey]) return rule.keys[serviceKey];
  const match = matchServiceProtocol(protocols, name, { serviceKey });
  // A pest control row whose name and key no rule claims has no card (the matcher's no_protocol, owner pick D18): the general
  // pest card is not its default. Another category's fallback stays: its names need not say the line (a lawn row named "Fertilization").
  if (match?.reason === 'no_protocol' && rule.fallback === 'pest') return null;
  return rule.any.includes(match?.programKey) ? match.programKey : rule.fallback;
}

/**
 * Everything the card needs about the visit, customer and property. Raw
 * access codes are returned under `access.codes` only.
 */
function unavailable(message, cause) {
  const err = new Error(message);
  err.statusCode = 503;
  err.isOperational = true;
  err.cause = cause;
  return err;
}

function programLine(svc, oneTimeLawn) {
  const name = oneTimeLawn?.name || svc.service_type;
  return clean(svc.waveguard_tier ? `${name} · WaveGuard ${svc.waveguard_tier}` : name, 80);
}

// What only the full card shows: preferences, codes on file, history, open requests, calls, rain, texts and prep photos.
async function loadDisplayContext(dbh, svc, serviceLine, deps) {
  const visitDay = etCalendarDayOf(svc.scheduled_date);
  const [prefsBundle, lastVisit, { issues, recentComplaints }] = await Promise.all([
    // A failed preferences read is NOT an empty safety profile: the card
    // fails (503) rather than render without sensitivities, pet plan, codes.
    loadVisitPrefs(dbh, svc).catch((err) => { throw unavailable('Property preferences unavailable', err); }),
    loadLastVisit(dbh, svc.customer_id, serviceLine, visitDay),
    loadOpenIssues(dbh, svc.customer_id),
  ]);
  const visitStart = svc.scheduled_date ? serviceStartInstant(visitDay, svc.window_start) : null;
  const [calls, rain7d, texts, prepPhotos] = await Promise.all([
    loadCallsSince(svc.customer_id, lastVisit?.startedAt || null, deps, visitStart),
    serviceLine === 'lawn' ? loadRain7d(dbh, svc, visitDay, deps) : null,
    loadTextsSince(dbh, svc.customer_id, svc.scheduled_date),
    loadPrepPhotos(dbh, svc),
  ]);
  return { ...prefsBundle, lastVisit, issues, recentComplaints, calls, rain7d, texts, prepPhotos };
}

// The dispatch board's readiness poll (every visit, every minute) and the SOP lookup never read any of it.
const NO_DISPLAY_CONTEXT = Object.freeze({ prefs: null, effective: null, allCodeSources: [], lastVisit: null, issues: [], recentComplaints: [], calls: [], rain7d: null });

async function loadVisitPrefs(dbh, svc) {
  const PropertyPrefsStore = require('./property-preferences-store');
  const allCodeSourcesPromise = PropertyPrefsStore.readAllCustomerAccessCodeSources(dbh, svc.customer_id);
  if (!svc.property_id) {
    const [primary, allCodeSources] = await Promise.all([
      dbh('property_preferences').where({ customer_id: svc.customer_id }).first(),
      allCodeSourcesPromise,
    ]);
    return { prefs: await loadPrefsForVisit(dbh, primary || null), effective: null, allCodeSources };
  }
  const [effective, allCodeSources] = await Promise.all([
    PropertyPrefsStore.readEffectivePreferences(dbh, svc.customer_id, svc.property_id),
    allCodeSourcesPromise,
  ]);
  return { prefs: await loadPrefsForVisit(dbh, effective && !effective.error ? effective.prefs : null), effective, allCodeSources };
}

async function loadJobCardFacts(serviceId, dbh = db, deps = {}, { displayContext = true } = {}) {
  const svc = await dbh('scheduled_services as ss')
    .join('customers as c', 'ss.customer_id', 'c.id')
    .leftJoin('services as s', 'ss.service_id', 's.id')
    .where('ss.id', serviceId)
    .select(
      'ss.id', 'ss.customer_id', 'ss.property_id', 'ss.scheduled_date', 'ss.service_type', 'ss.status', 'ss.notes', 'ss.technician_id', 'ss.followup_source_service_id',
      // A later visit of a package booked up front is linked only by these (protocol-package-stage.js).
      'ss.recurring_parent_id', 'ss.recurring_ongoing',
      // The primary line's catalog identity (booking snapshot, else the live
      // row); null on legacy rows booked before the catalog link existed.
      dbh.raw('COALESCE(ss.service_category_snapshot, s.category) as service_category'),
      dbh.raw('COALESCE(ss.service_key_snapshot, s.service_key) as service_key'),
      'ss.assigned_equipment_system_id', 'ss.assigned_calibration_id', 'ss.window_start',
      'c.first_name', 'c.last_name', 'c.phone', 'c.lawn_water_area_id',
      dbh.raw(`${visitPinSql('lat', 'latitude')} as latitude`),
      dbh.raw(`${visitPinSql('lng', 'longitude')} as longitude`),
      // The same predicate gates every property-bound preference below:
      // property_preferences is the primary home's row, so a visit stamped
      // elsewhere must not show that home's codes, entry, parking or
      // irrigation.
      dbh.raw(`(${stampedDivergesSql('ss', 'c')}) as address_diverges`),
      'c.waveguard_tier',
      'ss.customer_request', 'ss.customer_request_source', 'ss.customer_request_pests', 'ss.area_addon_scope', 'ss.is_callback', 'ss.roach_kind',
    )
    .first();
  if (!svc) return null;

  const serviceLine = detectServiceLine(svc.service_type);
  const [display, addons, oneTimeLawn] = await Promise.all([
    displayContext ? loadDisplayContext(dbh, svc, serviceLine, deps) : NO_DISPLAY_CONTEXT,
    loadAddons(dbh, svc.id), oneTimeLawnVisit(svc, dbh),
  ]);
  const { prefs, effective: effectivePrefs, allCodeSources, lastVisit, issues, recentComplaints, calls, rain7d, texts, prepPhotos } = display;

  const alternateAddress = Boolean(svc.address_diverges);
  const hasSecondaryOverrides = Boolean(effectivePrefs?.isSecondary && effectivePrefs?.explicitOverrides);
  const propertyPrefs = hasSecondaryOverrides ? effectivePrefs.explicitOverrides : (alternateAddress ? null : prefs);
  // Every code on file across all homes is scrubbed from the facts even when none is shown:
  // a primary-home code pasted into a visit note must not surface on an
  // alternate-address card.
  const knownCodes = [...new Set(allCodeSources.flatMap((src) => accessCodes(src)))];
  const codes = hasSecondaryOverrides
    ? accessCodes(effectivePrefs.explicitOverrides)
    : (alternateAddress ? [] : accessCodes(prefs));
  const lastVisitFact = lastVisit ? (({ startedAt, ...rest }) => rest)(lastVisit) : null;
  const name = clean(`${svc.first_name || ''} ${svc.last_name || ''}`, 80);
  const program = programLine(svc, oneTimeLawn);
  const coords = propertyCoords(svc.latitude, svc.longitude);

  return {
    serviceId: svc.id,
    customerId: svc.customer_id,
    technicianId: svc.technician_id || null,
    scheduledDate: etCalendarDayOf(svc.scheduled_date),
    serviceType: svc.service_type,
    serviceCategory: svc.service_category || null,
    serviceKey: svc.service_key || null, ...await bookedCard(dbh, svc, svc.service_key), roachPickable: roachIsPickable(svc),
    // Booked as a follow-up of a finished visit, or a later visit of a package booked up front: the card is the program's
    // follow-up card, not the first visit's.
    isFollowup: svc.followup_source_service_id != null || await isLaterPackageVisit(dbh, svc, { protocols: deps.protocols }),
    // What the estimate sold for an area add-on that IS this visit (null for any other visit).
    areaAddOnScope: soldScopeOf(svc.area_addon_scope),
    serviceLine,
    isLawn: serviceLine === 'lawn', oneTimeLawn,
    addons,
    strip: { name, program, phone: clean(svc.phone, 24) || null },
    rig: rigAssignment(svc),
    windowStart: svc.window_start || null,
    access: { codes },
    // Display copies of the notes, complete and code-scrubbed: the facts
    // below are bounded for the paragraph and may lose a restriction stated
    // later in the text.
    notes: {
      ...scrubKnownCodes({
        instructions: clean(propertyPrefs?.special_instructions, 2000) || null,
        visitNotes: clean(svc.notes, 2000) || null,
        chemicalSensitivity: propertyPrefs?.chemical_sensitivities ? (clean(propertyPrefs.chemical_sensitivity_details, 2000) || 'yes') : null,
        pets: petLine(propertyPrefs), petsSecured: clean(propertyPrefs?.pets_secured_plan, 2000) || null,
        ...(displayContext ? { customerRequest: customerRequestNote(svc) } : {}),
      }, knownCodes),
      // Texts and photos carry dates and photo ids; only their words are
      // scrubbed, so a code that happens to be digits never mangles an id.
      ...(displayContext ? {
        customerTexts: texts && texts.map((t) => ({ ...t, text: scrubKnownCodes(t.text, knownCodes) })),
        ...(prepPhotos !== undefined ? { prepPhotos: prepPhotos && prepPhotos.map((p) => ({ ...p, note: scrubKnownCodes(p.note, knownCodes) })) } : {}),
      } : {}),
    },
    knownCodes,
    // No pin (none stored, or the stamped address diverges from the primary
    // one) → no forecast at all: an office forecast would judge a property
    // elsewhere in the service area, and a verdict is acted on.
    coords: coords ? { ...coords, source: 'property' } : { lat: null, lng: null, source: 'none' },
    // The paragraph's facts. Nothing below carries a code or a phone number:
    // keyword redaction in clean(), then the known code values themselves.
    facts: scrubKnownCodes({
      // Pets are the primary home's too: unknown at an alternate address.
      pets: petLine(propertyPrefs),
      petsSecured: clean(propertyPrefs?.pets_secured_plan, 80),
      gates: codes.map((c) => c.label),
      entry: clean(propertyPrefs?.access_notes || propertyPrefs?.side_gate_access, 120),
      parking: clean(propertyPrefs?.parking_notes, 80),
      alternateAddress,
      instructions: clean(propertyPrefs?.special_instructions, 120),
      contactPreference: prefs?.contact_preference || null,
      // The sensitivity is the primary home's household's too (Codex r15):
      // unknown at an alternate address, said so in the paragraph.
      chemicalSensitivity: propertyPrefs?.chemical_sensitivities ? clean(propertyPrefs.chemical_sensitivity_details, 80) || 'yes' : '',
      awayUntil: awayUntil(propertyPrefs),
      visitNotes: clean(svc.notes, 140),
      lastVisit: lastVisitFact,
      issues,
      recentComplaints,
      calls,
      irrigation: serviceLine === 'lawn' ? wateringLine(propertyPrefs) : null,
      rain7d: alternateAddress ? null : rain7d,
    }, knownCodes),
  };
}

// ── Paragraph ───────────────────────────────────────────────────────────────

/**
 * Deterministic 1–3 sentences from the facts, bounded to MAX_PARAGRAPH_WORDS:
 * when populated records run long, the lowest-value parts go first (drop rank, highest first; a part
 * with an `alt` shrinks to it before it goes). Pets, the pet plan, codes on
 * file, chemical sensitivity, away mode, urgent requests, the visit-history
 * line and the lawn irrigation line are never dropped — if those alone
 * exceed the limit the paragraph runs long rather than lose one.
 */
function buildTemplateParagraph(facts, { isLawn = false } = {}) {
  const parts = [];
  const add = (s, text, drop = null, alt = null) => { if (text) parts.push({ s, text, drop, alt }); };

  if (facts.pets) add(1, `Pets: ${facts.pets}${facts.petsSecured ? ` (${facts.petsSecured})` : ''}`);
  else if (facts.petsSecured) add(1, `Pets secured: ${facts.petsSecured}`);
  if (facts.gates.length) add(1, `${facts.gates.join(' and ').toLowerCase()} code on file, tap to show`);
  if (facts.alternateAddress) add(1, 'visit at a non-primary address — the home\'s pets, sensitivities and access details are not shown');
  add(1, facts.entry, 4);
  add(1, facts.parking, 9);
  if (facts.chemicalSensitivity) add(1, `chemical sensitivity${facts.chemicalSensitivity !== 'yes' ? `: ${facts.chemicalSensitivity}` : ''}`);
  if (facts.awayUntil) add(1, `customer away until ${facts.awayUntil}`);
  if (facts.contactPreference && facts.contactPreference !== 'text') add(1, `prefers ${facts.contactPreference}`);

  if (facts.lastVisit?.unavailable) {
    add(2, 'Visit history unavailable right now');
  } else if (facts.lastVisit) {
    const bare = `Last visit ${facts.lastVisit.date}${facts.lastVisit.callback ? ' (callback)' : ''}`;
    if (facts.lastVisit.summary) add(2, `Last visit ${facts.lastVisit.date}: ${facts.lastVisit.summary}${facts.lastVisit.callback ? ' (callback)' : ''}`, 5, bare);
    else add(2, bare);
  } else {
    add(2, 'First visit on record');
  }
  const issueText = (list) => `open: ${list.map((i) => `${i.urgent ? 'URGENT ' : ''}${i.text}`).join('; ')}`;
  const urgent = facts.issues.filter((i) => i.urgent);
  if (urgent.length === facts.issues.length) add(2, facts.issues.length ? issueText(facts.issues) : '');
  else add(2, issueText(facts.issues), 2, urgent.length ? issueText(urgent) : null);
  const complaints = facts.recentComplaints || [];
  if (complaints.length) add(2, `recent complaints: ${complaints.map((c) => `${c.date} ${c.text}`).join('; ')}`, 7);
  if (facts.calls === null) add(2, 'call history unavailable right now');
  else if (facts.calls.length) add(2, `called ${facts.calls[0].date}: ${facts.calls[0].summary}`, 8);
  if (facts.visitNotes) add(2, `note: ${facts.visitNotes}`, 6);
  add(2, facts.instructions, 3);

  if (isLawn) {
    add(3, facts.irrigation ? `Irrigation ${facts.irrigation}` : 'No irrigation on file — ask the customer');
    if (facts.rain7d != null) add(3, `${facts.rain7d}" rain in the last 7 days`, 1);
  }

  const sentence = (n) => {
    const texts = parts.filter((p) => p.s === n).map((p) => p.text);
    return texts.length ? `${texts.join(', ').replace(/^./, (c) => c.toUpperCase())}.` : '';
  };
  const render = () => [1, 2, 3].map(sentence).filter(Boolean).join(' ');
  let text = render();
  while (wordCount(text) > MAX_PARAGRAPH_WORDS) {
    const droppable = parts.filter((p) => p.drop != null);
    if (!droppable.length) break;
    const victim = droppable.reduce((a, b) => (b.drop > a.drop ? b : a));
    if (victim.alt) Object.assign(victim, { text: victim.alt, alt: null, drop: null });
    else parts.splice(parts.indexOf(victim), 1);
    text = render();
  }
  return text;
}

// Whitespace tokens of the trimmed text.
function wordCount(text) {
  const body = String(text || '').trim();
  return body ? body.split(/\s+/).length : 0;
}

// The card's paragraph: the template, built fresh on every read. Nothing is
// stored — scheduled_services.job_card (the old model-paragraph cache) is
// no longer read or written.
function paragraphForVisit(facts) {
  // JobCardTab renders `notes.visitNotes` verbatim right below the paragraph, so skip
  // repeating `note: ...` inside the paragraph when that line is present.
  const paragraphFacts = facts.notes?.visitNotes ? { ...facts.facts, visitNotes: '' } : facts.facts;
  const text = buildTemplateParagraph(paragraphFacts, { isLawn: facts.isLawn }).replace(/…\./g, '…');
  return { text, source: 'template' };
}

// ── Spray check ─────────────────────────────────────────────────────────────

// Work the wind and rain cautions do not apply to (owner 2026-12-24: "wind caution doesn't apply to inside work"): the
// services rain-fit.js classes rain-OK (cockroach, flea, bed bug, rodent, inspections ...). Any other service, one with
// no known work included, keeps its cautions.
const weatherExempt = (service) => require('./scheduling/rain-fit').rainClassOf(service) === 'ok';
// Outside work where rain matters and wind does not (owner 2026-12-24): termite bait stations, and trench-and-rod termite
// work, which goes into the soil. A slab pre-treat sprays open ground, so it keeps its label's wind line.
const WIND_FREE_KEYS = new Set([
  'termite_bait', 'termite_installation_setup', 'termite_active_annual', 'termite_active_bait_quarterly', 'termite_monitoring',
  'termite_cartridge_replacement', 'termite_liquid', 'termite_trenching',
]);
const windExempt = (service) => WIND_FREE_KEYS.has(service?.serviceKey) || weatherExempt(service);

// The Waves rain rule of a product (owner 2026-10-26, D2 = A), for a tank spray whose label
// has no rain rule: the weather rebooker's own classifier and table (reschedule-rules.js serviceSensitivity), the
// strictest among the services whose lines name the product on the visit (a Tree & Shrub add-on's product on a pest
// visit takes the add-on's 3 h, not the visit's 2 h). A service is a name or { name, serviceKey }; one the booking
// ranker classes rain-OK (rain-fit.js: Bora-Care, termite foam, palm injection, rodent checks ...) needs no dry hours,
// so it adds no rule (owner 2026-11-01). Null when none needs rain-free time (granular lawn, interior pest).
function wavesRainRule(serviceTypes) {
  let strictest = null;
  for (const service of serviceTypes) {
    if (weatherExempt(service)) continue;
    const key = require('./service-sensitivity').classifyServiceSensitivity(service?.name ?? service, service?.serviceKey);
    const sensitivity = RESCHEDULE_RULES.serviceSensitivity[key];
    if (sensitivity?.needs_rain_free && sensitivity.rain_free_hours > (strictest?.hours ?? 0)) strictest = { key, hours: sensitivity.rain_free_hours };
  }
  return strictest;
}

// The service a card line belongs to, with its catalog key: the visit's own, or the add-on the line's source names.
// A source that matches neither stays a bare name.
function lineService(line, facts) {
  if (!line.source) return { name: facts.serviceType, serviceKey: facts.serviceKey || null };
  const addon = (facts.addons || []).find((a) => a.name === line.source);
  return addon ? { name: addon.name, serviceKey: addon.serviceKey || null } : line.source;
}

// The rain rules' inputs, on the card and in the tank search alike: each product's Waves rule and the services whose
// lines name it (a label line for one kind of job, Cyper TC's termite wind line, reads the same services, by name).
// exempt: the checks dropped because every one of those services is exempt from them, so one outdoor service using the
// product keeps its cautions. A temperature limit is always judged.
function rainRulesFor(products, servicesOf) {
  return {
    waves: Object.fromEntries(products.map((p) => [p.id, wavesRainRule(servicesOf(p))])),
    services: Object.fromEntries(products.map((p) => [p.id, servicesOf(p).map((s) => s?.name ?? s)])),
    exempt: Object.fromEntries(products.map((p) => {
      const every = (test) => servicesOf(p).length > 0 && servicesOf(p).every(test);
      return [p.id, { wind: every(windExempt), rain: every(weatherExempt) }];
    })),
  };
}

function productLimits(product) {
  const num = (v) => (v == null || v === '' ? null : Number(v));
  return {
    minTempF: num(product.min_temp_f),
    maxTempF: num(product.max_temp_f),
    maxWindMph: num(product.max_wind_mph),
    // rainfast_minutes is the canonical label interval (rain_free_hours is
    // the legacy column some rows still carry alone).
    rainFreeHours: num(product.rainfast_minutes) > 0 ? num(product.rainfast_minutes) / 60 : (num(product.rain_free_hours) > 0 ? num(product.rain_free_hours) : null),
  };
}

// The dry hours a label asks for. dryWarnOnly is the same line for a warning only (auto-dispatch never reads it).
const labelDry = (rule) => (rule?.dryBeforeRain || rule?.dryWarnOnly)?.hours;
// The most dry hours a rule asks for, the label's or the 24 Waves asks of a sprayed weed killer (`wavesDry`).
const mostDry = (rule) => Math.max(...[labelDry(rule), rule?.wavesDry?.hours].map((hours) => hours || 0));

// The Waves rule gives a dry time to a tank spray whose label gives none (plan step 2: a label's "no spraying during
// rain" line covers the start hour only), unless the label waters it in or the catalog states an interval. A dust, a
// tablet (mosquito dunks) or an adjuvant (the surfactant follows the product it is mixed with) is not a spray of its own
// (label audit 2026-10-30).
function wavesDryRule(product, rule, limits, rainRules) {
  const notSpray = /\b(dust|tablets?|briquets?)\b/i.test([product.application_method, product.formulation, product.name].join(' '))
    || /\badjuvant\b/i.test(String(product.category));
  return !labelDry(rule) && !rule?.waterIn && limits.rainFreeHours == null && isTankMixable(product) && !notSpray ? rainRules.waves[product.id] : null;
}

// The limits the spray check judges a product by: a reviewed label's, else the catalog's once its label is verified.
function judgedLimits(product, review) {
  return review?.limits || (review || product.label_verified_at ? productLimits(product) : {});
}

/**
 * The longest dry time among a visit's products, for the storm alert: { hours, product } or null. Read by the spray
 * check's own rules (label line, verified catalog limit, Waves rule), so the phone and the card ask for the same hours.
 */
function longestDryNeed(products, { labelSources = {}, rainRules }) {
  return products.reduce((longest, product) => {
    if (rainRules.exempt?.[product.id]?.rain) return longest;
    const rule = labelRainRuleFor(product);
    const review = reviewedWeather(product, labelSources[product.id]);
    if (review && !review.verified) return longest;
    const limits = judgedLimits(product, review);
    const hours = Math.max(mostDry(rule), limits.rainFreeHours || 0, wavesDryRule(product, rule, limits, rainRules)?.hours || 0);
    return hours > (longest?.hours || 0) ? { hours, product: product.name } : longest;
  }, null);
}

/**
 * Verdict per product over the next SPRAY_WINDOW_HOURS of NWS hourly
 * periods. `hold` when any hour in the window breaks a label limit;
 * `unknown` when the product carries no limits; `ok` otherwise. A missing
 * forecast makes every product `unknown` with reason `no_forecast`.
 */
// Null when nothing was measured — never a reassuring 0.
function maxOrNull(values) {
  const known = values.filter((v) => v != null && Number.isFinite(Number(v))).map(Number);
  return known.length ? Math.max(...known) : null;
}

// Temperature and wind, judged over the spray window against the label limits: any known hour past one holds.
const LIMIT_CHECKS = [
  { limit: 'minTempF', key: 'temperatureF', kind: 'temperature', breaks: (v, l) => v < l, reason: (l) => `under ${l}°F` },
  { limit: 'maxTempF', key: 'temperatureF', kind: 'temperature', breaks: (v, l) => v > l, reason: (l) => `over ${l}°F` },
  { limit: 'maxWindMph', key: 'windMph', kind: 'wind', breaks: (v, l) => v > l, reason: (l) => `wind over ${l} mph` },
];
const CONDITIONAL_REVIEW = 'Conditional label restrictions need review';
// Spray rain rules (owner 2026-10-29, plan step 2): wind and temperature are judged where the tech stands, at
// the start hour and the next one, and the caution names the reading and its hour.
const SITE_HOURS = 2;
// "from the E" (owner 2026-10-31): the compass label of the hour that gave the wind; nothing when the forecast has none.
const windFrom = (dir) => (dir ? ` from the ${dir}` : '');
const SITE_TEXT = {
  minTempF: (v, at, l) => `${v}°F at ${at}. No spraying below ${l}°F.`,
  maxTempF: (v, at, l) => `${v}°F at ${at}. No spraying above ${l}°F.`,
  maxWindMph: (v, at, l, dir) => `${v} mph wind${windFrom(dir)} at ${at}. No spraying above ${l} mph.`,
};
// A label's heavy-rain line (owner 2026-10-30): the forecast gives no rain amount, so heavy rain is the start hour's
// own words. NWS writes "Showers And Thunderstorms Likely"; the Open-Meteo backup gives no words and is not judged.
const HEAVY_RAIN_WORDS = /\b(heavy rain|thunderstorms?|t-storms?)\b/i;
const hourLabel = (row) => hourWords(row.startTime);
// The worst reading past a limit among the rows, with its hour (the lowest for a minimum, else the highest).
function worstBreach(rows, key, breaks, low = false) {
  const past = rows.filter((h) => h[key] != null && breaks(Number(h[key])));
  if (!past.length) return null;
  const row = past.reduce((a, b) => ((low ? Number(b[key]) < Number(a[key]) : Number(b[key]) > Number(a[key])) ? b : a));
  return { value: Number(row[key]), at: hourLabel(row), dir: row.windDirection || null };
}
// The forecast period the work starts in, and it plus the next one: the hours the tech stands in (plan step 2).
function startRowAt(hourly, start) {
  return (Array.isArray(hourly) ? hourly : []).find((h) => {
    const t = Date.parse(h.startTime);
    return Number.isFinite(t) && t <= start && start < t + 3600000;
  });
}
function siteRowsFrom(hourly, startRow) {
  const from = startRow ? Date.parse(startRow.startTime) : null;
  if (from == null) return [];
  return (Array.isArray(hourly) ? hourly : []).filter((h) => {
    const t = Date.parse(h.startTime);
    return Number.isFinite(t) && t >= from && t < from + SITE_HOURS * 3600000;
  });
}
// Every hour we have of the visit's day, for a label that names the day's high (Halo). Complete = no hour missing from the
// start through the 5 pm ET row (the afternoon high), or the visit's own hour when it starts later.
// Hours before the start are gone from the forecast: an earlier peak is the tech's to know.
function dayHighRows(hourly, startRow) {
  if (!startRow) return { rows: [], complete: false };
  const from = Date.parse(startRow.startTime);
  const day = etDateString(new Date(from));
  const rows = hourly.filter((h) => Number.isFinite(Date.parse(h.startTime)) && etDateString(new Date(h.startTime)) === day);
  const have = new Set(rows.map((h) => Date.parse(h.startTime)));
  const through = Math.max(parseETDateTime(`${day}T17:00`).getTime(), from);
  const needed = Math.floor((through - from) / 3600000) + 1;
  return { rows, complete: Array.from({ length: needed }, (_, i) => from + i * 3600000).every((t) => have.has(t)) };
}
// A rule's temperature lines: the label's heat line, the Waves one (atrazine and Dismiss under 85°F) and the label's cold line.
function temperatureLines({ heat, wavesHeat, cold } = {}, hourly, startRow) {
  const line = (source, value, breaks, text, rest) => ({ ...rest, key: 'temperatureF', kind: 'temperature', source, value, breaks, text: (v, at) => `${v}°F at ${at}. ${sentence(text)}` });
  return [
    heat && line('label', heat.aboveF, (v, l) => v > l, heat.text, { ...(heat.dayHigh ? dayHighRows(hourly, startRow) : {}), action: heat.action }),
    wavesHeat && line('Waves rule', wavesHeat.underF, (v, l) => v >= l, `only under ${wavesHeat.underF}°F`),
    cold && line('label', cold.belowF, (v, l) => v < l, cold.text, { low: true }),
  ].filter(Boolean);
}
// Tech heat line (owner 2026-10-31): today's visits only, the same two hours. A warning beside the spray check; it
// feeds no verdict, hold, readiness chip or dose.
function heatSafetyAt({ hourly, now, isToday }) {
  if (!isToday) return null;
  return heatSafetyFromRows(siteRowsFrom(hourly, startRowAt(hourly, now.getTime())), hourLabel);
}
// One action per caution, from its main check (plan step 2): the label's own words where it has them, else
// spray it first, or at the Warning level skip it and note why, or plan a re-treat.
function cautionAction(check, level) {
  if (check.action) return check.action;
  if (check.kind === 'wind') return 'Check the wind at the nozzle. Do not spray if it drifts onto beds.';
  if (check.kind === 'temperature') return 'Check the temperature on site before you spray.';
  if (check.source === 'label') return 'Spray before the rain starts, or after it stops.';
  // Rain inside the dry time: spraying sooner does not dry it either.
  return level === 'warning' ? 'Skip it today and note why, or plan a re-treat.' : 'Spray after the rain, or skip it today and note why.';
}

const needs = (hours) => `Needs ${dryWords(hours)}.`;
// What a label asks of its bark sprays (`barkDry`), said after the leaf-spray hours or alone.
const barkNeeds = (rule) => (rule?.barkDry ? ` Bark sprays need ${dryWords(rule.barkDry.hours)}.` : '');

function buildSprayCheck({ products = [], hourly = null, now = new Date(), labelSources = {}, rainRules = { waves: {}, services: {} } } = {}) {
  const start = now.getTime();
  const window = Array.isArray(hourly)
    ? hourly.filter((h) => {
      const t = Date.parse(h.startTime);
      return Number.isFinite(t) && t + 3600000 > start && t < start + SPRAY_WINDOW_HOURS * 3600000;
    })
    : [];
  const summary = window.length
    ? {
      tempF: [Math.min(...window.map((h) => h.temperatureF ?? Infinity)), Math.max(...window.map((h) => h.temperatureF ?? -Infinity))].map((v) => (Number.isFinite(v) ? v : null)),
      windMph: maxOrNull(window.map((h) => h.windMph)),
      rainPct: maxOrNull(window.map((h) => h.rainChance)),
      shortForecast: window[0].shortForecast || null,
    }
    : null;

  // Hours covering [now, now + hours) from the FULL hourly input — a
  // product's rain-free interval can run past the 4 h spray window.
  const hoursAhead = (hours) => (Array.isArray(hourly) ? hourly : []).filter((h) => {
    const t = Date.parse(h.startTime);
    return Number.isFinite(t) && t + 3600000 > start && t < start + hours * 3600000;
  });
  // Continuous coverage from now through now + hours: each period must start
  // no later than the previous one ended (a 09:30 start needs the 13:00 row
  // for a 4 h window; an interior gap never passes).
  const covers = (rows, hours) => {
    const end = start + hours * 3600000;
    let cursor = start;
    const starts = rows.map((h) => Date.parse(h.startTime)).filter(Number.isFinite).sort((a, b) => a - b);
    for (const t of starts) {
      if (t > cursor) return false;
      cursor = Math.max(cursor, t + 3600000);
      if (cursor >= end) return true;
    }
    return cursor >= end;
  };

  // A check reads one forecast value over its rows and tiers the readings it has. A known reading past a hold
  // tier holds even when another hour is missing; a caution or a pass needs every hour (`complete`, each row
  // read), except label advice, whose gap is not "unknown".
  // Rain tiers the highest chance it reads: above holdAbove holds, above cautionAbove is a caution.
  const rainCheck = ({ hours, rows = hoursAhead(hours), complete = covers(rows, hours), label = `rain ${hours} h`, holdAbove = RAIN_HOLD_ABOVE_PCT, cautionAbove = RAIN_CAUTION_ABOVE_PCT, text, ...rest }) => ({
    ...rest, rows, complete, label, key: 'rainChance', kind: 'rain',
    tier: (known) => {
      const pct = maxOrNull(known);
      if (pct > holdAbove) return 'hold';
      return pct > cautionAbove ? 'caution' : null;
    },
    // The likeliest hour, so the line says when.
    reason: (known) => {
      const pct = maxOrNull(known);
      return `${rainWords(pct, hourWords(rows.find((h) => Number(h.rainChance) === pct).startTime, start))}. ${text}`;
    },
  });

  // The rain rules (rainRules = { waves: { [productId]: rule }, services: { [productId]: [serviceType] } }): the verified limits, the product's label rain rule (config/label-rain-rules.js), else the
  // Waves rule of its service for a tank spray, all rain on one odds table (D1 = A). Every tier is a caution that
  // keeps the dose (owner 2026-10-29).
  const startRow = startRowAt(hourly, start);
  const startAt = startRow ? hourLabel(startRow) : null;
  const startRows = startRow ? [startRow] : [];
  // Wind and temperature (step 2): the forecast period the work starts in and the next one, from that period's
  // start, not a span from the minute (a 2:01 pm start reads 2 pm and 3 pm, never 4 pm). Both periods are needed.
  const siteFrom = startRow ? Date.parse(startRow.startTime) : null;
  const siteRows = siteRowsFrom(hourly, startRow);
  const siteComplete = siteFrom != null && Array.from({ length: SITE_HOURS }, (_, i) => siteFrom + i * 3600000)
    .every((t) => siteRows.some((h) => Date.parse(h.startTime) === t));
  // One table: a label heat line (Celsius: no adjuvant above 90°F) and a label wind line first, then the catalog
  // limits. When two rows of a kind fire, the caution keeps the first, so the label's words show. A wind line for
  // one kind of job (Cyper TC: on-grade termite sprays) needs a service on the visit that names it; a label with a line
  // for each use (LESCO Crosscheck Plus: 10 mph on-grade termite, 15 mph else) lists them stricter first.
  const siteLimitChecks = (limits, rule, productId) => {
    const services = rainRules.services?.[productId] || [];
    const wind = [].concat(rule?.wind || []).find((line) => !line.services || services.some((s) => line.services.test(s))) || null;
    return [
      ...temperatureLines(rule || {}, hourly, startRow),
      ...(wind ? [{ key: 'windMph', kind: 'wind', source: 'label', value: wind.mph, breaks: wind.orMore ? (v, l) => v >= l : (v, l) => v > l, text: (v, at, dir) => `${v} mph wind${windFrom(dir)} at ${at}. ${sentence(wind.text || `no spraying above ${wind.mph} mph`)}` }] : []),
      ...LIMIT_CHECKS.filter((c) => limits[c.limit] != null).map((c) => ({
        ...c, source: 'product limit', value: limits[c.limit], low: c.limit === 'minTempF', text: (v, at, dir) => SITE_TEXT[c.limit](v, at, limits[c.limit], dir),
      })),
    ].map((c) => ({
      rows: siteRows, complete: siteComplete, ...(c.rows ? { rows: c.rows, complete: c.complete } : {}), key: c.key, label: c.kind, kind: c.kind, source: c.source, action: c.action,
      tier: (known) => (known.some((v) => c.breaks(v, c.value)) ? 'hold' : null),
      // Called only once the tier fired, so a reading past the limit is always there to name.
      reason: (known, rows) => {
        const worst = worstBreach(rows, c.key, (v) => c.breaks(v, c.value), c.low);
        return c.text(worst.value, worst.at, worst.dir);
      },
    }));
  };
  // A label's heavy-rain line judges the start hour only when its forecast words say so (no row or no words: no storm);
  // its gap is not "unknown".
  const startStorm = HEAVY_RAIN_WORDS.test(String(startRow?.shortForecast));
  const rainRuleChecks = (product, limits) => {
    const rule = labelRainRuleFor(product);
    const dry = labelDry(rule);
    const waves = wavesDryRule(product, rule, limits, rainRules);
    return [
      ...siteLimitChecks(limits, rule, product.id),
      // "Do not make applications during rain": the hour the work starts (now, once the window opened).
      rule?.duringRain && rainCheck({ rows: startRows, complete: Boolean(startRow), label: 'rain', source: 'label', at: startAt, text: sentence(rule.duringRain.text || 'no spraying during rain') }),
      rule?.heavyRain && startStorm && rainCheck({
        rows: startRows, complete: true, gapIsUnknown: false, label: 'rain', source: 'label', at: startAt, action: 'Apply it after the storm passes, or on another day.',
        text: 'Do not apply before heavy rain.',
      }),
      // The 24 hours Waves asks of a sprayed weed killer (owner 2026-10-09) come first, so they are the ones said. The shorter
      // check below still says when the near hours have no forecast.
      rule?.wavesDry && rainCheck({ hours: rule.wavesDry.hours, source: 'Waves rule', gapIsUnknown: false, text: needs(rule.wavesDry.hours) }),
      // A label's own dry time reaches the Warning level above 80%, like every other rain rule (owner page 2026-10-29;
      // label audit 2026-10-30: it was capped at a caution while the Waves rule could warn).
      dry && rainCheck({ hours: dry, source: 'label advice', gapIsUnknown: false, text: needs(dry) }),
      limits.rainFreeHours != null && rainCheck({ hours: limits.rainFreeHours, source: 'product limit', text: needs(limits.rainFreeHours) + barkNeeds(rule) }),
      waves && rainCheck({ hours: waves.hours, source: 'Waves rule', text: needs(waves.hours) + barkNeeds(rule) }),
      // After the leaf-spray lines, which say it too, and never the Warning level: a leaf spray can still go on.
      rule?.barkDry && rainCheck({ hours: rule.barkDry.hours, source: 'label advice', gapIsUnknown: false, holdAbove: 100, text: barkNeeds(rule).trim(), action: 'A leaf spray is fine. Do a bark spray on a drier day.' }),
    ].filter((c) => c && !rainRules.exempt?.[product.id]?.[c.kind]);
  };

  const judge = (productId, checks, review) => {
    const tiers = { hold: [], caution: [] };
    const missing = [];
    for (const check of checks) {
      const known = check.rows.map((h) => h[check.key]).filter((v) => v != null);
      const tier = check.tier(known);
      if (tier) tiers[tier].push({ ...check, reason: check.reason(known, check.rows) });
      const gap = !check.complete || known.length < check.rows.length;
      if (tier !== 'hold' && gap && check.gapIsUnknown !== false && !missing.includes(check.label)) missing.push(check.label);
    }
    // The rain rules name the check that fired, its level and one action.
    const fired = (verdict, list, level = null) => {
      // One line per kind: two rain checks about the same rain say it once (the first, strongest).
      const shown = list.filter((c, i) => list.findIndex((d) => d.kind === c.kind) === i);
      return {
        productId, verdict, reason: shown.map((c) => c.reason).join(' '),
        kind: shown[0].kind, source: shown[0].source, at: shown[0].at || null, ...(level ? { level } : {}), action: cautionAction(shown[0], level),
      };
    };
    // Owner 2026-10-29: the rain rules warn and never withhold, so a reading past a hold tier is a caution; rain
    // past it is the Warning level and leads the line. It still outranks a missing hour, as the hold did: a known
    // breach is worth saying.
    if (tiers.hold.length) {
      const strong = [...tiers.hold].sort((a, b) => Number(b.kind === 'rain') - Number(a.kind === 'rain'));
      return fired('caution', [...strong, ...tiers.caution], strong[0].kind === 'rain' ? 'warning' : null);
    }
    // forecastGap: only the forecast is missing, nothing about the label (the Tree & Shrub guide still shows its mix).
    if (missing.length) return { productId, verdict: 'unknown', reason: `No ${missing.join(' / ')} forecast`, forecastGap: true };
    if (review?.unresolved) return { productId, verdict: 'unknown', reason: CONDITIONAL_REVIEW };
    return tiers.caution.length ? fired('caution', tiers.caution) : { productId, verdict: 'ok', reason: null };
  };

  const verdicts = products.map((product) => {
    const review = reviewedWeather(product, labelSources[product.id]);
    if (review && !review.verified) return { productId: product.id, verdict: 'unknown', reason: review.reason };
    // The catalog contract: unverified label values are not judged against; the rain rules skip the values and
    // let the label or Waves rule judge rain in their place.
    const checks = rainRuleChecks(product, judgedLimits(product, review));
    if (!checks.length) {
      // Nothing to judge. A water-in product, a non-spray or a service with no rain rule reads as ok.
      if (review?.unresolved) return { productId: product.id, verdict: 'unknown', reason: CONDITIONAL_REVIEW };
      return { productId: product.id, verdict: 'ok', reason: null };
    }
    if (!window.length) return { productId: product.id, verdict: 'unknown', reason: 'No forecast', forecastGap: true };
    return judge(product.id, checks, review);
  });

  return {
    windowHours: SPRAY_WINDOW_HOURS,
    forecast: summary,
    hold: verdicts.some((v) => v.verdict === 'hold'),
    rainRules: true,
    verdicts,
  };
}

// ── Products ────────────────────────────────────────────────────────────────

const PRODUCT_COLUMNS = [
  'id', 'name', 'category', 'active_ingredient', 'moa_group', 'frac_group', 'irac_group', 'hrac_group',
  'analysis_n', 'analysis_p', 'analysis_k',
  'default_rate_per_1000', 'rate_unit', 'default_rate', 'default_unit', 'application_method',
  'cost_per_unit', 'cost_unit', 'container_size', 'unit_size_oz',
  'mixing_order_category', 'mixing_instructions', 'rainfast_minutes', 'rei_hours',
  'labeled_turf_species', 'excluded_turf_species', 'requires_surfactant', 'allows_surfactant',
  'label_url', 'sds_url', 'epa_reg_number', 'manufacturer', 'formulation', 'label_weather_review',
  'min_temp_f', 'max_temp_f', 'max_wind_mph', 'rain_free_hours', 'signal_word', 'ppe_text', 'ppe_required', 'reentry_text',
  'customer_safety_summary', 'pet_kid_guidance_text', 'service_report_summary',
  'inventory_on_hand', 'inventory_unit', 'low_stock_threshold',
  'best_price_amount_cached', 'best_price_updated_at', 'label_verified_at',
];

// A failed catalog read is an outage (503), never an empty protocol: "no
// products matched" would hide every precaution and spray verdict.
async function loadCatalog(dbh = db) {
  const products = await dbh('products_catalog')
    .where(function activeOrUnknown() { this.where({ active: true }).orWhereNull('active'); })
    .where(function selectableOrUnknown() { this.where('tech_selectable', true).orWhereNull('tech_selectable'); })
    .select(PRODUCT_COLUMNS)
    .catch((err) => { throw unavailable('Product catalog unavailable', err); });
  if (!products.length) return [];
  // Alias-only protocol lines (EDDHA iron, organic acidifier …) resolve
  // through this table, so its outage is the catalog's outage.
  const aliases = await dbh('product_aliases')
    .whereIn('product_id', products.map((p) => p.id))
    .select('product_id', 'alias_name')
    .catch((err) => { throw unavailable('Product catalog unavailable', err); });
  const byProduct = aliases.reduce((acc, row) => {
    (acc[row.product_id] = acc[row.product_id] || []).push(row.alias_name);
    return acc;
  }, {});
  return products.map((p) => ({ ...p, aliases: byProduct[p.id] || [] }));
}

// The canonical pack per product: the active, verified mapping with the
// highest confidence, its pack_size (the package contents, "2.5 gal" —
// case_quantity is units per case, not contents). Null when the read failed
// (ordering is withheld — a 1-unit fallback would under-order a multi-unit
// pack); {} when nothing verified is mapped.
async function loadPackSizes(dbh, productIds) {
  if (!productIds.length) return {};
  const rows = await dbh('distributor_product_map')
    .whereIn('product_id', productIds)
    .where({ active: true, mapping_status: 'verified' })
    .whereNotNull('pack_size')
    .orderBy('mapping_confidence', 'desc')
    .orderBy('updated_at', 'desc')
    .select('product_id', 'pack_size')
    .catch(() => null);
  if (!rows) return null;
  return rows.reduce((acc, r) => { if (!acc[r.product_id] && r.pack_size) acc[r.product_id] = r.pack_size; return acc; }, {});
}

// The appointment's rig assignment (the Lawn plan's equipment pick).
function rigAssignment(svc) {
  return { equipmentSystemId: svc?.assigned_equipment_system_id || null, calibrationId: svc?.assigned_calibration_id || null };
}

// Every active rig calibration, once: `rigRows` narrows the set the
// carrier resolves from. A failed read is an empty list: the carrier then
// falls back to the protocol default exactly as "no rig on file" does.
async function loadRigCalibrations(dbh) {
  try {
    const rows = await getActiveCalibrations(dbh, {}, { strict: true });
    return Array.isArray(rows) ? rows : [];
  } catch (err) {
    logger.warn(`[job-card] calibration read failed: ${err.message}`);
    return [];
  }
}

// Every active rig (equipment_systems) — the Tank section's list source.
// A rig's identity and tank volume live here, independent of whether a
// calibration is on file (Codex #4134 r1 P2): a rig whose calibration is
// deactivated still fills, on the protocol carrier. A failed read is an
// empty list unless `strict`.
async function loadRigSystems(dbh, { strict = false } = {}) {
  try {
    const rows = await dbh('equipment_systems').where({ active: true }).select('id', 'name', 'system_type', 'tank_capacity_gal');
    return Array.isArray(rows) ? rows : [];
  } catch (err) {
    if (strict) throw unavailable('Rig list unavailable', err);
    logger.warn(`[job-card] rig read failed: ${err.message}`);
    return [];
  }
}

// The calibration rows a rig reference names — the visit's assignment or
// the Tank section's pick — or every active one when it names none.
function rigRows(rows, rig) {
  const systemId = rig?.equipmentSystemId || null;
  const calibrationId = rig?.calibrationId || null;
  if (!systemId && !calibrationId) return rows;
  return rows.filter((row) => (!systemId || row.equipment_system_id === systemId) && (!calibrationId || row.id === calibrationId));
}

// The calibration rows a viewer may dose on. A calibration is technician-
// specific (walking pace and arm motion set the carrier rate), so a
// technician's pick rides only a shared calibration or their own — never
// another technician's backpack (Codex #4134 r1 P1). An admin (no
// technicianId) sees every row.
function viewerRows(rows, technicianId) {
  if (!technicianId) return rows;
  return rows.filter((row) => !row.technician_id || row.technician_id === technicianId);
}

const TANK_TWO_RE = /tank\s*#\s*2\b/i;
const isTankTwo = (name) => TANK_TWO_RE.test(String(name || ''));

// Tree & Shrub never uses a 110 gal tank (owner 2026-12-26: "no tank"): its leaf sprays go in FlowZone #2 or #3. #1 is the weed killer's.
// A palm visit is on the same protocol.
const onShrubProtocol = (serviceLine) => serviceLine === 'tree_shrub' || serviceLine === 'palm';
const isShrubBackpack = (type, name) => type === 'backpack' && !/#\s*1\b/.test(String(name || ''));
// Leaves are sprayed to wet, 4 gal per 1,000 sq ft, whatever is on the tech's back. A backpack's estimate on file (2 gal) is for walking
// a lawn: a product rated per 1,000 sq ft would be mixed twice as strong on it. A backpack with a real test keeps it.
const SHRUB_SPRAY_GAL_PER_1000 = 4;
const onShrubs = (row) => (row.system_type === 'backpack' && /estimate/.test(String(row.calibration_status || ''))
  ? { ...row, carrier_gal_per_1000: SHRUB_SPRAY_GAL_PER_1000 } : row);

function rigMatchesServiceLine(row, serviceLine, assignedSystemId = null, { allowCrossLineTanks = false } = {}) {
  if (!serviceLine) return true;
  if (assignedSystemId && String(row.id) === String(assignedSystemId)) return true;
  if (row.system_type === 'mist_blower') return serviceLine === 'mosquito';
  if (allowCrossLineTanks) return true;
  if (serviceLine === 'lawn') return !(row.system_type === 'tank' && isTankTwo(row.name));
  if (onShrubProtocol(serviceLine)) return isShrubBackpack(row.system_type, row.name);
  return row.system_type !== 'tank';
}

// The Tank section's rig list — every active rig with a tank capacity on
// file, tanks before backpacks, scoped by service line when provided so
// only lawn stops show a 110-gal truck tank, and tree & shrub shows its
// own backpacks (#2 and #3).
function rigOptions(systems, { serviceLine = null, assignedSystemId = null, allowCrossLineTanks = false } = {}) {
  return systems
    .filter((row) => Number(row.tank_capacity_gal) > 0 && rigMatchesServiceLine(row, serviceLine, assignedSystemId, { allowCrossLineTanks }))
    .sort((a, b) => (a.system_type === 'tank' ? 0 : 1) - (b.system_type === 'tank' ? 0 : 1))
    .map((row) => ({ equipmentSystemId: row.id, name: row.name || null, tankCapacityGal: Number(row.tank_capacity_gal) }));
}

function scopeCalibrationsForServiceLine(rows, serviceLine) {
  if (!serviceLine) return rows;
  if (serviceLine === 'lawn') {
    return rows.filter((row) => row.system_type !== 'mist_blower' && !(row.system_type === 'tank' && isTankTwo(row.system_name)));
  }
  const nonTank = onShrubProtocol(serviceLine)
    ? rows.filter((row) => isShrubBackpack(row.system_type, row.system_name)).sort((a, b) => String(a.system_name).localeCompare(String(b.system_name)))
    : rows.filter((row) => row.system_type !== 'tank' && (serviceLine === 'mosquito' || row.system_type !== 'mist_blower'));
  if (nonTank.length <= 1) return nonTank;
  const carriers = new Set(nonTank.map((row) => Number(row.carrier_gal_per_1000 || 0)));
  if (carriers.size !== 1) return nonTank;
  return [nonTank.find((row) => row.calibration_status === 'field_verified') || nonTank[0]];
}

// Consultations, assessments, inspections, and non-chemical mechanical/trapping stops
// with no chemical products attached never need the Tank mix helper or Spray check box.
function isNonSprayVisit(facts, products) {
  if (Array.isArray(products) && products.length > 0) return false;
  if (isConsultation(facts.serviceType, facts.serviceKey)) return true;
  if (facts.serviceCategory === 'inspection') return true;
  if (isMistingDesignConsultation({ serviceKey: facts.serviceKey, name: facts.serviceType })) return true;
  const rule = facts.serviceCategory ? ADDON_PROGRAMS[facts.serviceCategory] : null;
  return Boolean(facts.serviceKey && rule?.nonChemical?.includes(facts.serviceKey));
}

// The instant a calibration must still be valid at: the later of now and
// the appointment start — window_start on the service day, noon ET when no
// window is booked. The spray check is judged from it: a 3 pm stop opened
// at 8 am is checked against the 3 pm hours.
function serviceStartInstant(serviceDate, windowStart = null) {
  const wall = /^\d{2}:\d{2}/.exec(String(windowStart || ''));
  return serviceDate ? parseETDateTime(`${serviceDate}T${wall ? wall[0] : '12:00'}`) : null;
}
function serviceDayInstant(serviceDate, now = new Date(), windowStart = null) {
  const start = serviceStartInstant(serviceDate, windowStart);
  return start && start.getTime() > now.getTime() ? start : now;
}

// The rig is a convenience for tank-fill math, never a gate (owner ruling
// 2026-09-07, after #3935 retired expiry / field verification): the assigned
// rig or a lone active rig supplies the carrier; none or several falls back
// to the lawn plan's protocol-default carrier. `calibrated` = a carrier
// resolved from either source.
function tankFromCalibrations(rows, fallbackCarrierGalPer1000 = null) {
  const { selected: cal } = summarizeCalibration({ calibrations: Array.isArray(rows) ? rows : [] });
  const rigCarrier = Number(cal?.carrier_gal_per_1000 || 0);
  const fallback = Number(fallbackCarrierGalPer1000 || 0);
  const carrier = rigCarrier > 0 ? rigCarrier : fallback;
  return {
    calibrated: carrier > 0,
    source: rigCarrier > 0 ? 'rig' : (carrier > 0 ? 'protocol_default' : null),
    reason: carrier > 0 ? null : 'No carrier rate on file',
    carrierGalPer1000: carrier > 0 ? carrier : null,
    tankCapacityGal: rigCarrier > 0 && cal?.tank_capacity_gal != null ? Number(cal.tank_capacity_gal) : null,
    expiresAt: rigCarrier > 0 ? (cal?.expires_at || null) : null,
    systemName: rigCarrier > 0 ? (cal?.system_name || null) : null,
  };
}

/**
 * Amount of product for `gallons` of water: the label rate per 1,000 sq ft
 * divided by the carrier gallons per 1,000 sq ft (rig calibration or the
 * protocol default). Null with a reason when either number is missing.
 */
function buildMixAmount({ ratePer1000, rateUnit, carrierGalPer1000, gallons }) {
  const gal = Number(gallons);
  if (!Number.isFinite(gal) || gal <= 0) return { amount: null, unit: rateUnit || null, reason: 'Pick a tank volume' };
  const rate = Number(ratePer1000);
  const carrier = Number(carrierGalPer1000);
  if (!Number.isFinite(rate) || rate <= 0) return { amount: null, unit: rateUnit || null, reason: 'No verified rate on file' };
  if (!Number.isFinite(carrier) || carrier <= 0) return { amount: null, unit: rateUnit || null, reason: 'No carrier rate on file' };
  const amount = (rate / carrier) * gal;
  // Four decimals: a 1-gal dose of a 0.113 oz/1,000 product at 2 gal/1,000
  // is 0.0565 oz, which two decimals would inflate by 6 %.
  return { amount: Math.round(amount * 10000) / 10000, unit: rateUnit || null, gallons: gal, coversSqft: Math.round((gal / carrier) * 1000), reason: null };
}

/**
 * Only a product that goes in the spray tank gets a tank amount. Mirrors the
 * dispatch closeout's method inference (admin-dispatch.js): an explicit
 * granular / bait / station / injection method, a granular category or name,
 * or a dry-weight rate unit means "apply as labeled", not "mix in water".
 */
function isTankMixable(product = {}) {
  const method = String(product.application_method || '').toLowerCase();
  if (/granul|bait|gel|glue|station|trunk|inject/.test(method)) return false;
  const text = `${product.category || ''} ${product.name || ''}`.toLowerCase();
  if (/granul/.test(text) || /\bg\b$/.test(String(product.name || '').trim().toLowerCase())) return false;
  if (/\blbs?\b/.test(String(product.rate_unit || '').toLowerCase())) return false;
  return true;
}

// The LESCO spreader number for a granular line (spreader-settings.js), at the rate the card applies: the plan's (its mix, else
// a spot row's staged rate), else a sold
// add-on's governed rate (when the card shows it), else the line's own lb rate, else the catalog rate when the line states none
// (a ranged line takes no catalog rate). Every lawn granular spread by spreader (a product rated in lb, not applied as a gel, glue
// board, station or injection), and another service's granular only when a row names its product. The card never withholds a
// dose (owner 2026-11-26: every reason is a warning beside the amount), so the number shows with it; only a line the plan marks
// unavailable gets none.
const NOT_SPREAD = /gel|glue|station|trunk|inject/i;
function cardRate(line, product, governed, substituted) {
  const planned = [line.planMix, line.planSpot].find((entry) => entry?.ratePer1000 > 0);
  if (planned) return { rate: planned.ratePer1000, rateUnit: planned.rateUnit };
  if (line.governed) return governed?.rate ? { rate: line.governed.ratePer1000, rateUnit: line.governed.rateUnit } : null;
  if (substituted || !spreaderSettings.lineLbRate(line.raw)) return { rate: product.default_rate_per_1000, rateUnit: product.rate_unit };
  return {};
}
function spreaderForCard(facts, line, product, { governed }) {
  if (line.planUnavailable || isTankMixable(product)) return null;
  if (NOT_SPREAD.test(String(product.application_method || ''))) return null;
  const substituted = Boolean(line.substitutedFor);
  const rate = cardRate(line, product, governed, substituted);
  // The unit of the rate the card applies: the plan's or the governed row's, else lb when the line itself states an lb rate
  // (a catalog row with no unit still gets its number), else the catalog's.
  const unit = rate?.rateUnit || (spreaderSettings.lineLbRate(line.raw) ? 'lb' : product.rate_unit);
  if (!/^lb/i.test(String(unit || ''))) return null;
  const names = substituted ? [product.name] : [product.name, String(line.raw || '').split(' \u2014 ')[0]];
  if (!facts.isLawn && !spreaderSettings.rowsFor(names).length) return null;
  return rate && spreaderSettings.spreaderForLine({ productName: product.name, raw: line.raw, substituted, ...rate });
}

function precautionText(product) {
  // The product-specific pet / child guidance carries the actionable detail
  // (bait stations, keep pets off treated turf) the generic summary omits.
  const parts = [clean(product.customer_safety_summary, 160), clean(product.pet_kid_guidance_text, 160), clean(product.reentry_text, 100)].filter(Boolean);
  // Label-derived PPE (ppe_text, the tech-tools reader's source) first; the
  // legacy ppe_required list only when no verified text exists.
  const ppe = parseJson(product.ppe_required);
  const ppeText = clean(product.ppe_text, 120) || (Array.isArray(ppe) ? ppe.map((p) => clean(p, 30)).filter(Boolean).join(', ') : clean(ppe, 80));
  if (ppeText) parts.push(`PPE: ${ppeText}`);
  return parts.join(' ') || null;
}

/**
 * The visit's protocol product lines resolved to catalog rows. Lawn visits
 * reuse the appointment's resolved plan (buildPlanForService: turf profile,
 * soil P branch, tier, stress flags, saved substitutions with their rate
 * overrides, assigned calibration) so the card never disagrees with the
 * plan; other lines come from the matched protocol visit's catalog hints.
 */
const PLAN_UNAVAILABLE = { code: 'plan_unavailable', message: 'Lawn plan unavailable right now.' };
const APPROVALS_UNAVAILABLE = { code: 'approvals_unavailable', message: 'Approval checks unavailable right now.' };

// A Use tick only adds an "if needed" line. An id that picks a May fertilizer branch bag instead (the engine's
// explicit_branch_selection: possibly the bag the soil test did not choose) is no box the Job tab offers, so the plan is
// read again without the branch bags' ids and the soil test picks the bag. Null when no id overrode the branch.
const BRANCH_REASONS = new Set(['explicit_branch_selection', 'mutually_exclusive_branch_not_selected']);
function branchOverrideIds(plan) {
  const items = [...(plan?.protocol?.base || []), ...(plan?.protocol?.conditional || [])];
  if (!items.some((item) => item.selectionReason === 'explicit_branch_selection')) return null;
  return new Set(items.filter((item) => BRANCH_REASONS.has(item.selectionReason))
    .flatMap((item) => [item.product?.id, item.substitution?.originalProductId]).filter(Boolean).map(String));
}

// With two trucks a short product's block names no amount: the plan counts the company's stock.
async function planOnTruck(plan, dbh) {
  const gate = plan?.propertyGate;
  if (!gate?.blocks?.some(({ code }) => code === 'inventory_insufficient_stock') || !await require('./truck-split').splitTrucks(dbh)) return plan;
  return { ...plan, propertyGate: { ...gate, blocks: require('./truck-limits').withoutAmounts(gate.blocks) } };
}

/** { plan } or { plan: null, error } — a failed build is its own block. */
async function loadLawnPlan(serviceId, { dbh = db, deps = {}, now = new Date(), selectedConditionalProductIds = [] } = {}) {
  // strict: the plan engine's own catalog read throws instead of reading
  // as an empty catalog, so an outage is a visible plan block, never
  // "no products matched". The "Use" ticks on "if needed" lines ride in as
  // selectedConditionalProductIds, as on the plan route; none = the base plan.
  const build = (ids) => (deps.buildPlan || buildPlanForService)(serviceId, { db: dbh, now, strict: true, once: deps.once, readWidth: deps.readWidth, ...(ids.length ? { selectedConditionalProductIds: ids } : {}) });
  try {
    const plan = await build(selectedConditionalProductIds);
    const branchIds = selectedConditionalProductIds.length ? branchOverrideIds(plan) : null;
    return { plan: await planOnTruck(branchIds ? await build(selectedConditionalProductIds.filter((id) => !branchIds.has(String(id)))) : plan, dbh) };
  } catch (err) {
    logger.warn(`[job-card] plan unavailable for ${serviceId}: ${err.message}`);
    return { plan: null, error: err };
  }
}

// A planned product's required conditions: the gate notes the plan also lists as warnings (water setback, storm hold,
// the Bermuda spot's growth, morning and test-patch rules). The old Plan panel showed them beside its mixing order; the
// Job tab shows each once, with the products it names, under the order of its own mix.
function requiredNotes(items) {
  const byText = new Map();
  for (const item of items) {
    const name = item.product?.name;
    for (const note of name ? item.gateNotes || [] : []) {
      if (note?.severity !== 'required' || typeof note.text !== 'string') continue;
      if (!byText.has(note.text)) byText.set(note.text, { text: note.text, products: [] });
      const { products } = byText.get(note.text);
      if (!products.includes(name)) products.push(name);
    }
  }
  return [...byText.values()];
}

function planBlocksOf({ plan, blocks }) {
  if (blocks) return blocks;
  if (!plan) return [PLAN_UNAVAILABLE];
  return (plan.propertyGate?.blocks || []).map((b) => ({ code: b.code || null, message: clean(b.message, 200), ...(b.productId ? { productId: b.productId } : {}) })).filter((b) => b.message);
}

/**
 * The ordinance guard applied to ONE searched product: the property's
 * active N / P blackout windows with the plan engine's own predicates.
 * (Off-protocol, conditional, PGR, max-rate and rotation are the manager-
 * approval engine's — see mixForProduct.)
 */
function productBlocksUnderPlan({ plan }, product) {
  if (!plan) return [];
  const item = { product, raw: product.name || '' };
  const gate = plan.propertyGate || {};
  const blocks = [];
  for (const w of gate.activeOrdinanceWindows || []) {
    const where = w.jurisdictionName ? ` (${clean(w.jurisdictionName, 60)})` : '';
    if (w.restrictedNitrogen && itemHasNitrogen(item)) blocks.push({ code: 'nitrogen_blackout', message: `Nitrogen blackout is active${where} — this product carries nitrogen.` });
    if (w.restrictedPhosphorus && itemHasPhosphorus(item)) blocks.push({ code: 'phosphorus_blackout', message: `Phosphorus blackout is active${where} — this product carries phosphorus.` });
  }
  return blocks;
}

// The lawn plan is built from the customer's singleton turf profile — the
// primary home's grass, area, assessments and nutrient history. A lawn
// visit stamped elsewhere gets no plan and no amounts.
const ALTERNATE_ADDRESS_BLOCK = { code: 'alternate_address', message: 'Visit is at a non-primary address — the lawn plan on file is the primary home\'s, so its amounts may not fit this address' };

// A lawn plan line the engine selects by a Use tick: an "if needed" (conditional-role) line or a primary line written "if …"
// (protocols.json November St. Augustine: Atrazine "IF <85°F", Three-Way "if too warm"), while the tick alone decides it:
// the engine's reasons for "not ticked" and "ticked" (a bermuda removal step's other lines are ticked with it). A line the
// engine picks or holds by its own rule (soil-P branch, premium, Tetrino scouting, mixed turf, North Port, the rounds
// catch-up) gets no box, since a tick there changes nothing; the Plan tab shows the engine's hold reason.
const TICK_SELECTION_REASONS = new Set(['conditional_not_selected', 'base_or_explicit_selection', 'bermuda_step_selected_together']);
const takesUseTick = (item) => item.conditional === true && TICK_SELECTION_REASONS.has(item.selectionReason);

function procedureIdentity(programKey, match, visitNumber, visitMonth) {
  const month = visitMonth && visitMonth !== 'Any' ? visitMonth : null;
  return { programKey: programKey || match?.programKey || null, visitNumber: visitNumber ?? null, visitMonth: month };
}

// The key the card is matched by: a re-service's own card for the pest it was booked for, else the service key.
const cardKeyOf = (facts) => facts.cardKey || facts.serviceKey || null;
async function resolveVisitProducts({ facts, protocols, catalog, dbh = db, deps = {}, now = new Date(), selectedConditionalProductIds = [] }) {
  // Identity gates the primary line before any branch — a catalog
  // inspection or assessment resolves no treatment products even when its
  // name reads as lawn or pest. A legacy row without identity keeps the
  // name-based classification.
  const identityKey = facts.serviceCategory ? addonProgramKey(facts.serviceCategory, facts.serviceType, protocols, cardKeyOf(facts)) : undefined;
  if (identityKey === null) {
    const stepsOnly = procedureOnlyResolve({ category: facts.serviceCategory, name: facts.serviceType, serviceKey: facts.serviceKey, scheduledDate: facts.scheduledDate, isFollowup: facts.isFollowup }, protocols);
    return { visit: null, note: noProtocolNote(facts.serviceCategory, facts.serviceKey), ...stepsOnly, lines: [], blocks: [] };
  }
  const isLawn = identityKey === undefined ? facts.isLawn : identityKey === 'lawn';
  if (isLawn) {
    if (facts.facts?.alternateAddress) return { visit: null, lines: [], blocks: [ALTERNATE_ADDRESS_BLOCK] };
    const loaded = await loadLawnPlan(facts.serviceId, { dbh, deps, now, selectedConditionalProductIds });
    const plan = loaded.plan;
    if (!plan) return { visit: null, lines: [], blocks: planBlocksOf(loaded) };
    const planned = plan.mixCalculator?.items || [];
    const items = [
      ...planned, ...(plan.mixCalculator?.conditionalOptions || []),
      // Unticked, a primary "if" line sits in protocol.base only: the engine lists conditional-role lines alone as options.
      ...(plan.protocol?.base || []).filter((item) => item.selected === false && takesUseTick(item)),
    ];
    const lines = [];
    for (const item of items) {
      const product = item.product ? catalog.find((p) => p.id === item.product.id) : null;
      if (!product) continue;
      lines.push({
        raw: item.raw,
        role: item.role,
        selected: item.selected,
        product,
        planMix: item.mix || null,
        substitutedFor: item.substitution?.originalProductName || null,
        // The plan's own per-line state: a v13 line it marks unavailable (no linked row) gets no spreader number.
        planUnavailable: Boolean(item.unavailable), unavailable: item.unavailable, gateNotes: item.gateNotes,
        // A spot row's own staged rate (the plan gives it no mix): the spreader number reads it before any fallback.
        planSpot: item.spot,
        // Only the primary lawn plan's lines take the "Use" tick: the ids ride to the plan engine, never to an add-on's protocol.
        ...(takesUseTick(item) ? { planOption: true } : {}), fieldHold: item.fieldHold,
        // The id the engine matches a Use tick against: the original product's when an approved substitution swaps it.
        selectionId: item.substitution?.originalProductId || item.product.id,
        ...(item.bermudaStep ? { bermudaStep: true } : {}),
      });
    }
    const gate = plan?.propertyGate || {};
    // The plan's blocking conditions (ordinance blackout, calibration,
    // inventory, missing profile / area, PGR on stressed turf) ride along:
    // a blocked plan shows its products but no amounts.
    const blocks = planBlocksOf(loaded);
    const structured = plan.protocol?.structured;
    const procedure = isServingProtocol(structured) && structured.grassTrack === gate.trackKey && structured.window ? {
      name: structured.name,
      ...procedureIdentity(gate.trackKey, null, gate.visit, gate.month),
      source: `Published protocol · version ${structured.version}`,
      title: structured.window.title,
      objective: structured.window.goal || null,
      visitNotes: stepNotes(plan.protocol, gate),
      steps: (structured.window.requiredTasks || []).map(task => String(task).replace(/_/g, ' ')),
      conditional: [],
      notes: structured.operatingSentence ? [structured.operatingSentence] : [],
    } : null;
    return {
      visit: gate.month ? { month: gate.month, visit: gate.visit || null } : null, lines, blocks, procedure, structured,
      lawnGrass: await loadLawnGrass({ customerId: facts.customerId, serviceId: facts.serviceId, lawnSqft: gate.propertyLawnSqft }, dbh),
      carrierGalPer1000: planProtocolDefaultCarrier(plan),
      mixingOrder: plan.mixingOrder || [], bermudaMixingOrder: plan.bermudaMixingOrder || [],
      mixRequired: requiredNotes(planned.filter((item) => !item.bermudaStep)),
      bermudaRequired: requiredNotes(planned.filter((item) => item.bermudaStep)),
    };
  }
  return { ...resolveProtocolLines(facts.serviceType, facts.scheduledDate, protocols, catalog, { programKey: identityKey || null, serviceKey: cardKeyOf(facts), isFollowup: facts.isFollowup === true, cardNote: facts.cardNote }), blocks: [] };
}

/**
 * One protocol service line (non-lawn) → its matched visit and product
 * lines. programKey (add-ons): the program is fixed by the add-on's catalog
 * identity; the matcher's rule-picked visit is used only when it agrees on
 * the program, so a display name can never swap the protocol. serviceKey:
 * the booking's catalog service key — a matcher rule that claims it fixes
 * the visit regardless of the display name.
 */
// The safety rules of the misting, mosquito, flea and bed bug programs as a procedure field ({ safety: [...] }), or {} for any other
// program (they keep their procedure). Flea and bed bug are indoor sprays: people and pets out until dry, fish tanks covered, nothing
// fogged. Mosquito: the wind limit, the strips from water and storm drains, and no fogger (owner 2026-11-25, D7). Rodent: gloves, the
// bleach spray before bagging, the P100 fit test, no glue boards, bats before sealing (D9). Palm injection: PPE, no food palms, disinfect the bit between palms (D8).
const SAFETY_ON_CARD_PROGRAMS = ['mosquito_misting', 'mosquito', 'flea', 'bed_bug', 'bee_wasp', 'rodent', 'palm_injection', 'cockroach', 'termite', 'pest', 'area_addon', 'bed_weeds', 'field_nonchemical'];
// A visit's own note (mosquito-rotation.js: what went down here too recently) comes first, and by itself as `rotationNote`: the visit
// screens leave it out while product warnings are off (client ProductWarnings.jsx).
// `rules`: a visit's own safety lines, in place of the program's.
function mistingSafetyField(program, effectiveProgramKey, note, rules = program?.safety_rules) {
  if (!SAFETY_ON_CARD_PROGRAMS.includes(effectiveProgramKey) || !rules?.length) return {};
  return { safety: [note, ...rules].filter(Boolean).map(String), ...(note && { rotationNote: String(note) }) };
}

function matchMixRateProduct(row, catalog) {
  if (row?.labelRateMissing) return null;
  const rawName = String(row?.product || '').trim();
  if (!rawName || !Array.isArray(catalog) || !catalog.length) return null;
  const name = rawName.startsWith('TriTek') ? 'TriTek Spray Oil Emulsion (OMRI)' : rawName;
  const epa = normalizeEpa(row?.epa);
  const pool = epa
    ? catalog.filter((p) => normalizeEpa(p?.epa_reg_number) === epa)
    : catalog;
  return resolveCatalogProductForName(name, pool) || fieldGuideLineProduct(name, pool) || (epa && soleBrandMatch(name, pool)) || null;
}

// The one product under the row's own EPA number, when it is the same brand: "Zylam Liquid" is the catalog's "Zylam Insecticide".
function soleBrandMatch(name, pool) {
  const brand = (text) => String(text || '').toLowerCase().split(/[^a-z0-9]+/)[0];
  return pool.length === 1 && brand(pool[0].name) === brand(name) ? pool[0] : null;
}

const MASS_IN_G = { g: 1, gram: 1, grams: 1, oz: 28.349523125, ounce: 28.349523125, ounces: 28.349523125, dry_oz: 28.349523125, lb: 453.59237, lbs: 453.59237, pound: 453.59237, pounds: 453.59237 };
const VOLUME_IN_FL_OZ = { fl_oz: 1, floz: 1, fluid_oz: 1, fluid_ounce: 1, fluid_ounces: 1, ml: 1 / 29.5735295625, milliliter: 1 / 29.5735295625, milliliters: 1 / 29.5735295625, tsp: 1 / 6, teaspoon: 1 / 6, teaspoons: 1 / 6, tbsp: 0.5, tablespoon: 0.5, tablespoons: 0.5, pt: 16, pint: 16, pints: 16, qt: 32, quart: 32, quarts: 32, gal: 128, gallon: 128, gallons: 128 };
const normRateUnit = (u) => String(u || '').trim().toLowerCase().replace(/[\s.]+/g, '_');

function convertRateUnit(amount, fromUnit, toUnit) {
  const from = normRateUnit(fromUnit);
  const to = normRateUnit(toUnit);
  if (!from || !to) return null;
  if (from === to) return amount;
  if (MASS_IN_G[from] && MASS_IN_G[to]) return (amount * MASS_IN_G[from]) / MASS_IN_G[to];
  if (VOLUME_IN_FL_OZ[from] && VOLUME_IN_FL_OZ[to]) return (amount * VOLUME_IN_FL_OZ[from]) / VOLUME_IN_FL_OZ[to];
  return null;
}

function hasDeclaredLabelUse(lines, productId, { lo, hi, unit }) {
  const pid = String(productId);
  return Array.isArray(lines) && lines.some((l) => (
    String(l.product?.id) === pid
    && l.labelUseRate
    && l.declaredRate?.lo === lo
    && l.declaredRate?.hi === hi
    && normRateUnit(l.declaredRate?.unit) === unit
  ));
}

function compareDilutionToCatalog({ lo, hi, unit }, catalogLabel) {
  const convLo = convertRateUnit(lo, unit, catalogLabel.unit);
  const convHi = convertRateUnit(hi, unit, catalogLabel.unit);
  if (convLo == null || convHi == null) return 'Protocol and catalog rates use different units — verify against container label.';
  if (convHi > catalogLabel.hi + 1e-6) return 'Protocol dilution exceeds verified catalog label rate — confirm label before mixing.';
  if (convLo < catalogLabel.lo - 1e-6) return 'Protocol dilution is below verified catalog label rate — confirm label before mixing.';
  return null;
}

function mixRowLabelWarning(row, matched, lines) {
  if (!matched || !(row?.perGallon || row?.dose)) return null;
  if (!matched.label_verified_at) return 'Label rate not yet verified';
  if (!row.perGallon?.amount || !row.perGallon?.unit) return null;
  const catalogLabel = perGallonRate(matched);
  if (!catalogLabel) return 'Protocol rate only — verify against container label.';
  const lo = Number(row.perGallon.amount);
  const hi = Number(row.perGallon.amountMax > lo ? row.perGallon.amountMax : lo);
  const unit = normRateUnit(row.perGallon.unit);
  if (hasDeclaredLabelUse(lines, matched.id, { lo, hi, unit })) return null;
  return compareDilutionToCatalog({ lo, hi, unit }, catalogLabel);
}

function enrichMixRates(rows, catalog, lines) {
  return rows.map((row) => {
    const matched = matchMixRateProduct(row, catalog);
    const labelWarning = mixRowLabelWarning(row, matched, lines);
    const spreader = spreaderSettings.spreaderForMixRow(row);
    return {
      ...row,
      productId: matched ? matched.id : null,
      ...(labelWarning ? { labelWarning } : {}),
      ...(spreader ? { spreader } : {}),
    };
  });
}

function procedureMixRatesField(visit, catalog, lines) {
  if (!Array.isArray(visit.mixRates) || !visit.mixRates.length) return {};
  return { mixRates: enrichMixRates(visit.mixRates, catalog, lines) };
}

function buildProcedureFieldGuide(visit, catalog, lines) {
  const guide = treeShrubFieldGuide(visit);
  if (!guide || !Array.isArray(guide.mixRates)) return guide;
  return { ...guide, mixRates: enrichMixRates(guide.mixRates, catalog, lines) };
}

// isFollowup: the visit was booked as a follow-up of a finished visit (it carries that visit's name), so it gets the program's follow-up card.
// Every product one protocol visit names.
function protocolVisitLines(visit, catalog) {
  const lines = linesFromLineMeta(visit, catalog);
  // Protocol visits without lineMeta (tree & shrub, termite …) name their
  // products in the text itself — the same parse + catalog match the plan
  // engine runs on lawn lines. Secondary lines are the visit's "if needed".
  for (const line of linesFromProtocolText(visit, catalog)) {
    if (!lines.some((l) => l.product.id === line.product.id)) lines.push(line);
  }
  return lines;
}

// Product ids one protocol visit names, in its lines or only in its mix table.
function protocolVisitProductIds(visit, catalog) {
  const lines = protocolVisitLines(visit, catalog);
  const guide = buildProcedureFieldGuide(visit, catalog, lines);
  const rows = entryMixRateRows(guide ? { fieldGuide: guide } : procedureMixRatesField(visit, catalog, lines));
  return new Set([...lines.map((line) => line.product.id), ...rows.map((row) => row.productId)].filter(Boolean).map(String));
}

/**
 * What one booked visit takes from the shelf, for the buy list (procurement/weekly-buy-list.js), by the card's own lines and
 * amounts. A lawn service is left to the lawn forecast; `hostPlanned` leaves the visit's own service out too (the pest house
 * mix is planned there), so only its add-ons are read. { items: [{ productId, need, unit }], open }: `open` when something it
 * may use has no set amount, so nothing reads as complete.
 */
function plannedVisitUse(facts, { catalog, protocols = require('../config/protocols.json'), hostPlanned = false }) {
  const own = hostPlanned ? null : ownServiceEntry(facts, { catalog, protocols });
  const addons = (facts.addons || []).map((addon) => {
    const { lines, report } = resolveAddOnLines(addon, { facts, protocols, catalog });
    return { name: addon.name, isAddon: true, procedure: report.procedure, lines, unknown: addonProgramKey(addon.category, addon.name, protocols, addon.serviceKey) === 'lawn' };
  });
  const entries = [own, ...addons].filter(Boolean);
  const lines = [...reconcileMixRowLines(entries.flatMap((entry) => entry.lines), entries), ...requiredMixRateLines(entries, catalog)]
    .map((line) => ({ ...line, tankNeed: fullTankNeed(line, entries) }));
  const items = plannedProducts(mergeProductLines(settleChoices(lines, entries)).filter((line) => line.selected !== false));
  const unitOf = new Map(lines.map((line) => [String(line.product.id), line.product.inventory_unit]));
  // Products are named and none is sure to be used: which ones is settled on site.
  const undecided = !items.length && entries.some((entry) => entry.lines.length || entryMixRateRows(entry).length);
  return {
    items: items.filter((item) => item.need).map(({ productId, need }) => ({ productId, need, unit: unitOf.get(productId) })),
    open: undecided || entries.some((entry) => entry.unknown) || items.some((item) => !item.need),
  };
}

// The visit's own service as one entry of plannedVisitUse, or null for one the lawn forecast plans. `unknown`: no protocol claims
// it, so what it takes is not known. An inspection or a mechanical job takes nothing, which is.
function ownServiceEntry(facts, { catalog, protocols }) {
  const name = facts.serviceType;
  const serviceKey = cardKeyOf(facts);
  const key = primaryProgramKey({ service_key: serviceKey, service_type: name, service_category: facts.serviceCategory }, protocols);
  if (key === 'lawn' || (key === undefined && detectServiceLine(name) === 'lawn')) return null;
  const { visit = null, lines = [], procedure = null } = key === null ? {}
    : resolveProtocolLines(name, facts.scheduledDate, protocols, catalog, { programKey: key || null, serviceKey, isFollowup: facts.isFollowup });
  return { name, isAddon: false, procedure, lines, unknown: !visit && matchServiceProtocol(protocols, name, { serviceKey }).reason === 'no_protocol' };
}

function resolveProtocolLines(serviceType, scheduledDate, protocols, catalog, { programKey = null, serviceKey = null, isFollowup, cardNote } = {}) {
  const match = followupVisitMatch(matchServiceProtocol(protocols, serviceType, { serviceKey }), isFollowup);
  const program = programKey ? protocols?.[programKey] : match?.program;
  if (!program) return { visit: null, lines: [] };
  const ruleVisit = match && (!programKey || match.programKey === programKey) ? match.matchedVisit : null;
  const visit = seasonalVisit(program, scheduledDate) || ruleVisit || program.visits?.[0];
  if (!visit) return { visit: null, lines: [] };
  const lines = protocolVisitLines(visit, catalog);
  // An area add-on visit (protocols.json area_addon) states the label facts the card
  // shows beside its product: rate, area basis, yearly limit, safety line, and the
  // grass its rate is bound to. The rate is a label text, never a tank amount.
  lines.forEach((line) => { line.governed = visit.labelFacts; });
  const fieldGuide = buildProcedureFieldGuide(visit, catalog, lines);
  return { visit, lines, procedure: {
    name: program.name,
    ...procedureIdentity(programKey, match, visit.visit, visit.month),
    ...(fieldGuide ? { fieldGuide, safetyRules: program.safety_rules || [] } : {}),
    ...(fieldGuide ? {} : procedureMixRatesField(visit, catalog, lines)),
    // The misting program has no field guide, so its weather-shutdown, nozzle-placement and exposure-response rules ride the generic
    // procedure as a Safety section (the SOP and its text download). Keyed to the misting program on purpose: other programs that
    // declare safety_rules without a field guide get it only when SAFETY_ON_CARD_PROGRAMS lists them.
    ...(fieldGuide ? {} : mistingSafetyField(program, programKey || match?.programKey, cardNote, visit.safety)),
    source: 'Service template',
    forPest: visit.forPest,
    title: visit.visit_type || `Visit ${visit.visit}${visit.month && visit.month !== 'Any' ? ` · ${visit.month}` : ''}`,
    objective: procedureLines(visit.main_goal).join(' ') || null,
    visitNotes: procedureLines(visit.notes),
    steps: procedureLines(visit.primary).map(asInstruction),
    conditional: procedureLines(visit.secondary).map(asInstruction),
    notes: procedureLines((program.notes || []).join('\n')),
  } };
}

// Hide template costs without dropping restrictions elsewhere in the same
// line (for example, an add-on-only scope beside a minimum office price).
// The step's own notes, then the full fertilizer safety block for a feeding visit (a window with a gated spreader row), as one note. A step
// that is an inspection only (July off the 12-visit plan) has no such block, whatever its shared window holds.
function stepNotes(protocol, propertyGate) {
  const { structured, objective, base = [] } = protocol;
  const visitNotes = procedureLines(objective);
  if (base.length && base.every((item) => item.scope === 'INSPECTION_ONLY')) return visitNotes;
  const rules = fertilizerSafetyRules(structured.products, { municipality: propertyGate.municipality, county: propertyGate.county });
  if (rules.length) visitNotes.push(`Fertilizer safety: ${rules.join(' ')}`);
  return visitNotes;
}

function procedureLines(text) {
  return String(text || '').replace(/\(\s*\$[\d,.]+\s*\)/g, '')
    .replace(/\$\d(?:[\d,.]*\d)?(?:\s*[-–]\s*\$?\d(?:[\d,.]*\d)?)?/g, '[price omitted]')
    .split('\n').map(line => line.trim()).filter(Boolean);
}

// The key of a chemical area add-on riding a host visit, from its booking (or, with none, the protocol visit it matched);
// null for any other add-on.
function hostedAddOnKey(visit, serviceKey) {
  if (!visit?.labelFacts) return null;
  return String(serviceKey || '').startsWith('area_addon_') ? serviceKey : addOnKeyOfVisit(visit);
}

// The catalog key of the add-on that IS the visit (the booked service key, else the key frozen in its sold scope), or null.
const ownAddOnKey = (facts) => [facts.serviceKey, facts.areaAddOnScope?.catalogServiceKey].find((key) => String(key || '').startsWith('area_addon_')) || null;

// The add-on that IS the visit puts its sold scope, and for a governed line its key, on every line of the visit.
const ownVisitLine = (line, ownKey, scope) => ({
  ...line,
  ...(line.governed && ownKey ? { addOnKey: ownKey } : {}),
  ...(scope ? { scope } : {}),
});

// One add-on attached to the visit: its lines and its row of the card's add-on report.
function resolveAddOnLines({ name, category, serviceKey = null, areaAddOnScope = null }, { facts, protocols, catalog }) {
  const programKey = addonProgramKey(category, name, protocols, serviceKey);
  if (!programKey) {
    if (BILLING_ONLY_KEYS.has(serviceKey)) return { lines: [], report: { name, products: 0, visit: null, note: BILLING_ONLY_NOTE } };
    const stepsOnly = procedureOnlyResolve({ category, name, serviceKey, scheduledDate: facts.scheduledDate }, protocols);
    if (stepsOnly) return { lines: [], report: { name, serviceKey, products: 0, visit: { number: stepsOnly.visit.visit || null, month: stepsOnly.visit.month || null }, note: stepsOnly.note, procedure: stepsOnly.procedure } };
    return { lines: [], report: { name, products: 0, visit: null, note: `No treatment protocol for this add-on (${category || 'no catalog identity'})` } };
  }
  if (programKey === 'lawn') return { lines: [], report: { name, products: 0, visit: null, note: 'Lawn add-on — no plan for this line on the card' } };
  const resolved = resolveProtocolLines(name, facts.scheduledDate, protocols, catalog, { programKey, serviceKey });
  // A chemical area add-on's lines are their own cards, apart from the host's lines for the same product (Snapshot on a
  // Tree & Shrub visit and the Bed Pre-Emergent add-on are two applications): they carry the add-on's key (`hosted`).
  // Every other add-on line rides through buildProductCards' per-product merger: a product the primary lists as
  // conditional and the add-on as selected base work renders ONE card, and the selected line wins it.
  const addOnKey = hostedAddOnKey(resolved.visit, serviceKey);
  const lines = resolved.lines.map((line) => ({ ...line, source: name, ...(areaAddOnScope ? { scope: areaAddOnScope } : {}), ...(addOnKey ? { addOnKey, hosted: true } : {}) }));
  return {
    lines,
    report: {
      name,
      serviceKey,
      products: lines.length,
      visit: resolved.visit ? { number: resolved.visit.visit || null, month: resolved.visit.month || null } : null,
      note: resolved.visit ? noProductNote(addOnKey, lines) : 'No protocol matched this add-on',
      procedure: resolved.procedure || null,
    },
  };
}

// The plain sentence for a chemical add-on whose governed product is not a selectable catalog row (no lines), else null.
const noProductNote = (addOnKey, lines) => (addOnKey && !lines.length && governedRateFor(addOnKey) ? noProductSentence(governedRateFor(addOnKey).productName) : null);

/**
 * The primary line plus every add-on line attached to the visit. Add-ons
 * resolve through the protocol path with their own seasonal pick; a product
 * already on the card from the primary line is not repeated. A lawn add-on
 * has no per-appointment plan of its own (the plan engine keys on the
 * appointment's service type), so it is reported, never dosed.
 */
// A new tree & shrub plan has no weed barrier (owner 2027-01-01), so its months are read without one: steps, amounts and products.
// Not read: the barrier stays, and its own step says whose it is.
const monthWithoutBarrier = (visit) => ({
  ...visit,
  primary: String(visit.primary || '').split('\n').filter((line) => !/^snapshot\b/i.test(line)).join('\n'),
  ...(visit.fieldGuide && { fieldGuide: { ...visit.fieldGuide, routine: visit.fieldGuide.routine.filter(({ key }) => key !== 'snapshot') } }),
});
async function protocolsInPlan(protocols, facts, dbh) {
  const shrubs = facts.serviceLine === 'tree_shrub' || (facts.addons || []).some((addon) => addonProgramKey(addon.category, addon.name, protocols, addon.serviceKey) === 'tree_shrub');
  if (!shrubs || !protocols?.tree_shrub) return { protocols };
  const bedBarrier = await planHasBedBarrier(dbh, { customer_id: facts.customerId }).catch((err) => {
    logger.warn(`[job-card] weed barrier plan not read for ${facts.serviceId}: ${err?.code || err?.name || 'Error'}`);
    return true;
  });
  return { bedBarrier, protocols: bedBarrier ? protocols : { ...protocols, tree_shrub: { ...protocols.tree_shrub, visits: protocols.tree_shrub.visits.map(monthWithoutBarrier) } } };
}

async function resolveVisitLines({ facts, protocols: everyPlan, catalog, dbh = db, deps = {}, now = new Date(), selectedConditionalProductIds = [] }) {
  const { protocols, bedBarrier } = await protocolsInPlan(everyPlan, facts, dbh);
  const primary = treatmentLines(facts.oneTimeLawn, await resolveVisitProducts({ facts, protocols, catalog, dbh, deps, now, selectedConditionalProductIds }));
  const ownKey = ownAddOnKey(facts);
  const lines = primary.lines.map((line) => ownVisitLine(line, ownKey, facts.areaAddOnScope));
  const addons = [];
  for (const addon of facts.addons || []) {
    const found = resolveAddOnLines(addon, { facts, protocols, catalog });
    lines.push(...found.lines);
    addons.push(found.report);
  }
  // The add-on that IS the visit has no product to select: say so plainly in place of the generic "no protocol products".
  const ownNote = noProductNote(ownKey, primary.lines);
  // No lawn plan read (another program, an outage, a non-primary address): no required notes.
  return { mixRequired: [], bermudaRequired: [], ...primary, lines, addons, bedBarrier, ...(ownNote ? { note: ownNote } : {}) };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/**
 * A month-keyed program (tree & shrub: visit 1 = Jan … 12 = Dec) resolves
 * by the appointment's ET month — the matcher's service-name fallback would
 * hand every recurring visit January's products. Programs whose visits are
 * "Any" (pest, termite …) return null and keep the matcher's pick.
 */
function seasonalVisit(program, scheduledDate) {
  return monthVisit(program, MONTHS[Number(String(scheduledDate || '').slice(5, 7)) - 1]);
}

/**
 * De-branded lines carry their catalog product under lineMeta; the role
 * comes from where the line sits — a secondary line is the visit's
 * "if needed", never selected base work.
 */
// A card line may declare its tank rate (lineMeta.tankRatePerGallon: { amount, unit }) when its text cannot be read as one rate: grams, or
// two products on one line. Only a line that names one product carries it. { declaredRate } or {}.
// lineMeta.labelRatePerGallon is the product label's own rate for THIS pest, where the catalog row holds the label's rate for another
// (Tekko Pro: 1 fl oz per gallon for fleas and flying insects in the catalog, 2 for cockroaches). It may sit above the catalog band, so
// only this card's jobs get it and every other job keeps the catalog rate. protocol-label-rate-lines.test.js pins each line that has one.
// The label rate applies only to the registered product it names (protocol-label-rate.js checks the EPA number); a
// line whose hint resolved to another formulation falls back to its own text and the catalog band.
function declaredTankRate(meta, hints, product) {
  if (hints.length !== 1) return {};
  const labelUse = labelUseRate(meta, product);
  if (labelUse) {
    // The spray volume that rate is stated over rides with it (mixForProduct checks a named rig against it).
    const carrier = labelRateCarrier(meta, product);
    return { declaredRate: { lo: labelUse.amount, hi: labelUse.amountMax, unit: labelUse.unit }, labelUseRate: true, ...(carrier ? { labelCarrierGalPer1000: carrier } : {}) };
  }
  // A weaker-mix line (the flea card's Tekko Pro at 0.66) whose row has another or no registration number, or a catalog rate that
  // cannot be compared: the catalog band may be the stronger rate, so the tank search warns (labelHold, owner 2026-11-26: warned, never blocked) and no rate
  // comes from the card, only the catalog band below.
  const hold = labelRateHoldText(meta, product);
  if (hold) return { labelRateRefused: true, labelHold: hold };
  // The line names a label rate for another registration: its text states that rate too, so no rate is read from it (rateOf below
  // honors this) and the resolved product keeps its catalog band.
  if (meta?.labelRatePerGallon) return { labelRateRefused: true };
  const amount = Number(meta?.tankRatePerGallon?.amount);
  if (!(amount > 0)) return {};
  return { declaredRate: { lo: amount, hi: amount, unit: String(meta.tankRatePerGallon.unit) } };
}

function linesFromLineMeta(visit, catalog) {
  const secondary = String(visit?.secondary || '');
  const lines = [];
  // One line per (raw line, product): a product on two treatment lines
  // (Alpine WSG perimeter + interior) keeps both — buildProductCards folds
  // them onto one card as extraLines.
  for (const [raw, meta] of Object.entries(visit?.lineMeta || {})) {
    for (const hint of meta?.catalogProductHints || []) {
      // An area add-on visit (labelFacts) finds its product through the one resolver the feed, the picker and the
      // yearly limit use (area-addon-governed-rate.js), so a renamed product is the same row on every surface.
      // A line flagged exactCatalogName (an injection label's own bottle) takes that row or none: a near name is another formulation.
      const product = visit?.labelFacts ? resolveProductIn(hint, catalog).product
        : meta?.exactCatalogName ? resolveCatalogProductForName(hint, catalog, { exactOnly: true })
          : matchCatalogProduct({ raw: hint, catalogProductHints: [hint] }, catalog);
      if (!product || lines.some((l) => l.raw === raw && l.product.id === product.id)) continue;
      // Conditional when the line sits in the visit's secondary text OR is
      // phrased as a condition (isConditionalLine).
      const conditional = Boolean(raw && (secondary.includes(raw) || isConditionalLine(raw)));
      lines.push({ raw, product, role: conditional ? 'conditional' : 'base', selected: !conditional, backupFor: meta.backupFor, ...declaredTankRate(meta, meta.catalogProductHints, product) });
    }
  }
  return planOnHand(lines);
}

// A protocol line that hangs on a diagnosis or a judgement call — "if
// rotation calls for IRAC 7C", "only when plant/weather safe", "where
// root/oomycete risk is justified", "for labeled leaf spot", "premium
// accounts only", "where target pest fits", "for premium/stressed
// accounts", "for high-pH chlorosis" (an account tier or a diagnosis, not
// a target pest). Placement, legality and target phrasing ("where label
// allows", "where ordinance allows", "where pets rest", "for whitefly/scale
// nymphs") is how base work is described, not a condition on it.
const CONDITIONAL_LINE_RE = /\b(?:if|only|as needed|where (?:needed|appropriate|justified|[^,;()]*?\b(?:justif\w*|fits?|supports?|warrants?|exists?))|for (?:confirmed|documented|diagnosed|labell?ed|premium|stressed|high-?ph|chlorosis)|when [^,;()]*?\b(?:active|present|safe|justif\w*|fits?|supports?|warrants?))\b/i;
// The clauses of a line: "TriTek spray oil: 1.0% standard, 1.5% only with
// active scale/mites" is a standard portion and a conditional step-up.
function lineClauses(raw) {
  return String(raw || '').split(/[,;]/).map((c) => c.trim()).filter(Boolean);
}
function isConditionalLine(raw) {
  const text = String(raw || '');
  if (!CONDITIONAL_LINE_RE.test(text)) return false;
  // A line that declares a standard portion beside its condition is base
  // work — the condition gates the step-up, not the product.
  return !lineClauses(text).some((clause) => /\bstandard\b/i.test(clause) && !CONDITIONAL_LINE_RE.test(clause));
}

// The tank rate a protocol line states, as a per-gallon band in the
// catalog's unit vocabulary: "6-8 fl oz/100 gal", "0.1-0.2 fl oz/gal",
// "1-2 qt/100 gal", "1-2 tsp/gal", "1.0%" (v/v of the spray: 1 % = 1.28 fl
// oz/gal). Read from the line's unconditional clauses only (the standard
// rate, never the step-up), with parenthesised text dropped first (prices,
// "(Southern Ag 27.15%)"). Null when the line states no per-gallon rate —
// "label rate", a dry weight, a per-1,000 sq ft rate.
const LINE_RATE_RE = /(\d+(?:\.\d+)?)(?:\s*[-–]\s*(\d+(?:\.\d+)?))?\s*(%|(?:fl\.?\s?oz|oz|qts?|pts?|tsp|tbsp|ml|g)\b\.?)(\s*(?:\/|per)\s*(100\s*)?gal(?:lons?)?\b)?/i;
const FL_OZ_PER = { floz: 1, qt: 32, pt: 16, tbsp: 0.5, tsp: 1 / 6, '%': 1.28 };
// `conditional`: the whole line is an "if needed" line, so every clause is its use and the rate sits in the same clause as the condition
// ("Distance IGR on live whitefly finds only: whiteflies 6-8 fl oz/100 gal"); the standard-rate filter would drop all of it.
const lineRateMatch = (raw, conditional) => LINE_RATE_RE.exec(lineClauses(String(raw || '').replace(/\([^)]*\)/g, ' ')).filter((clause) => conditional || !CONDITIONAL_LINE_RE.test(clause)).join(', '));
// True when the rate lineRate would read is a stated per-gallon dilution ("6-8 fl oz/100 gal"), not a percentage (a product name's "6% Fe").
function lineRateIsDilution(raw, conditional) {
  const m = lineRateMatch(raw, conditional);
  return Boolean(m && m[3] !== '%' && m[4]);
}
function lineRate(raw, conditional) {
  const m = lineRateMatch(raw, conditional);
  if (!m) return null;
  const [, lo, hi, unitRaw, perGal, per100] = m;
  const unit = unitRaw.toLowerCase().replace(/[.\s]/g, '').replace(/s$/, '');
  if (unit !== '%' && !perGal) return null;
  const factor = (FL_OZ_PER[unit] ?? 1) / (per100 ? 100 : 1);
  const round = (v) => Math.round(v * 100000) / 100000;
  const a = round(Number(lo) * factor);
  const b = hi != null ? round(Number(hi) * factor) : a;
  if (!(a > 0)) return null;
  return { lo: a, hi: Math.max(a, b), unit: unit in FL_OZ_PER ? 'fl_oz' : unit };
}

// A line may name more than one product ("Distance or Talus", "Iron Plus
// + Mn Combo", "8-2-12 palm fertilizer and 13-0-13 ornamental fertilizer"):
// the whole line first (its best match), then each " or " / " and " / " + "
// segment, one card per product. "/" does not split — it would hand tiny
// fragments ("Mg") to the reverse alias match.
const LINE_ALTERNATIVES = /\s+(?:or|and)\s+|\s\+\s/i;
// A segment's trailing words ("Mn Combo foliar") defeat the alias match, so
// each segment is probed by its leading words down to two — never one, a
// lone word would reverse-match inside many aliases.
function leadingProbes(text) {
  const words = text.split(/\s+/);
  const out = [];
  for (let n = words.length; n >= 2; n -= 1) out.push(words.slice(0, n).join(' '));
  return out;
}
function productsOnLine(line, catalog) {
  const segments = String(line.raw || '').split(LINE_ALTERNATIVES).map((t) => t.trim()).filter(Boolean);
  const found = [];
  const add = (raw) => {
    const product = matchCatalogProduct({ ...line, raw }, catalog);
    if (product && !found.some((f) => f.id === product.id)) found.push(product);
    return Boolean(product);
  };
  add(line.raw);
  if (segments.length > 1) {
    for (const segment of segments) leadingProbes(segment).some(add);
  }
  return found;
}
function linesFromProtocolText(visit, catalog) {
  if (visit?.stepsOnly) return [];
  const parsed = [...parseProtocolLines(visit?.primary, 'base'), ...parseProtocolLines(visit?.secondary, 'conditional')];
  const out = [];
  for (const line of parsed) {
    // A line its lineMeta marks as no treatment (an inspection, a screen-out, a trap) names no product, whatever its words say; an
    // exact-name line (an injection label's own bottle) was resolved above by that name alone and never falls back to a near name.
    const meta = visit?.lineMeta?.[line.raw];
    if (meta && (meta.treatmentApplied === false || meta.exactCatalogName)) continue;
    // The parser's own flag (secondary text, "if …") plus the wider
    // condition phrasing the protocols use: a primary line the tech has to
    // justify is conditional work, never selected base work.
    const labelHold = visit?.fieldGuide && /\bheld\b|\bhold dose\b|exact.*label needed|verify container label|target-specific label rate|whiteflies.*listed scales/i.test(line.raw)
      ? 'Treatment needs its verified label, target and application method before mixing. The amount shown is the catalog rate, which may be for another target: check the container label' : null;
    const conditional = Boolean(line.conditional) || isConditionalLine(line.raw) || Boolean(labelHold);
    for (const product of productsOnLine(line, catalog)) {
      if (!out.some((l) => l.product.id === product.id)) out.push({ raw: line.raw, product, role: conditional ? 'conditional' : 'base', selected: !conditional, ...(labelHold ? { labelHold } : {}) });
    }
  }
  return out;
}

// Dosing values never ride in the descriptive line text: a rate shown there
// would survive every warning (unverified, held, blocked). Rates come only
// from the resolved, permitted mix (`planned`). A range goes whole, hyphenated or
// written with "to" ("0.3 to 0.5 oz per 1,000 sq ft", the v13 protocol's form).
const RATE_TOKEN_RE = /\b\d+(?:[.,]\d+)?(?:(?:\s*[-–]\s*|\s+to\s+)\d+(?:[.,]\d+)?)?\s*(?:(?:fl\.?\s?oz|oz|lbs?|pounds?|gal(?:lons?)?|ml|l|g|kg|pts?|qts?|tsp|tbsp|cc)\b\.?)(?:\s*(?:\/|per)\s*(?:\d[\d,]*\s*)?(?:sq\.?\s?ft|k|m|gal(?:lons?)?|acre|1,?000|100)\b)?/gi;
// A percentage in a product line is a dose ("TriTek spray oil: 1.0% standard", "0.25% of the spray volume") or a bag
// analysis, so it goes, except a threshold: one after a comparison (the irrigation audit's "VWC >40%") or after "reduce"
// ("= reduce 20%"), the forms no dose is written in.
const PERCENT_TOKEN_RE = /(?<![<>≤≥]\s*|\breduce\s+)\b\d+(?:[.,]\d+)?(?:\s*[-–]\s*\d+(?:[.,]\d+)?)?\s*%/gi;
// Owner-only unit prices the protocol text carries ("($6.08)", a compound "($1.91+$21.79)", a bare "— $15") never
// reach a technician's card either: the Protocols page's own strip (protocol-reader.js). The card route sends this
// text as built, with no whole-payload strip after it.
function describeLine(raw) {
  return stripPriceTokensFromText(String(raw || ''))
    .replace(PERCENT_TOKEN_RE, ' ')
    .replace(RATE_TOKEN_RE, ' ')
    .replace(/\(\s*\)/g, ' ')
    .replace(/\s+\)/g, ')')
    .replace(/:\s*,/g, ':')
    .replace(/,\s*,/g, ',')
    .replace(/\s+([,;.)])/g, '$1')
    .replace(/[,;:—–]\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// A pest or mosquito visit plans no amount, so its least use is one full tank at the card's own per-gallon mix (the smallest,
// when rows differ), in the stock unit: the 4-gallon backpack, else the mist blower (mosquito), else the 1-gallon
// sprayer (Antapex and Gentrol; owner 2026-12-26). Null for an unticked line, one with a planned amount, one no row mixes in
// any, or a unit that does not convert: only the low and out marks speak then.
const NEED_TANKS = ['flowzone_4_gal', 'mist_blower_3_7_gal', 'bg_1_gal'].map((id) => ACTIVE_SPRAYER_PRESETS.find((preset) => preset.id === id));
const rowMixesIn = (row, tank) => Boolean(row.sprayers?.some((key) => normalizeSprayerKey(key) === tank.id));
function fullTankNeed(line, entries) {
  if (line.selected === false || line.planMix?.amount > 0) return null;
  const unit = line.product.inventory_unit;
  const rows = entryMixRateRows(entryForLine(line, entries))
    .filter((row) => String(row.productId) === String(line.product.id) && row.perGallon);
  const tank = NEED_TANKS.find((candidate) => rows.some((row) => rowMixesIn(row, candidate)));
  if (!tank) return null;
  const amounts = rows.filter((row) => rowMixesIn(row, tank))
    .map((row) => convertInventoryQuantity(row.tankSteps?.[tank.gallons]?.[0] ?? row.perGallon.amount * tank.gallons, row.perGallon.unit, unit))
    .filter(Boolean);
  return amounts.length ? { amount: Math.min(...amounts), unit, gallons: tank.gallons } : null;
}

// need: what the visit takes, in the stock unit: the plan's amount, else one full tank. shortBy: the planned amount still to
// order; a line short of a tank orders no more than usual, since nothing is planned for it.
function stockForLine(line) {
  const demandMix = line.selected !== false && line.planMix?.amount > 0 ? line.planMix : null;
  const inventory = buildProductInventorySnapshot(line.product, demandMix);
  const onHand = inventory?.onHand ?? null;
  const need = inventory?.plannedAmountInventoryUnit ?? line.tankNeed?.amount ?? null;
  const short = need != null && onHand != null && need > onHand;
  return { demandMix, inventory, need, short, shortBy: short && demandMix ? need - onHand : null, tankNeed: short ? line.tankNeed : null };
}

// Why a line's product is low: the coming week, or what is left (procurement/stock-outlook.js); the typed mark still counts
// with no outlook. Null when it is not.
const lowWhy = (line, inventory) => lowReason(line.outlook, inventory?.onHand, inventory?.unit) || (inventory?.status === 'low' ? 'level' : null);
const stockItem = (line) => {
  const stock = stockForLine(line);
  const outlookLow = lowReason(line.outlook, stock.inventory?.onHand, stock.inventory?.unit);
  const lowAt = Number(outlookLow ? line.outlook.lowAt : line.product.low_stock_threshold);
  return { productId: String(line.product.id), name: line.product.name, weekNeed: line.outlook?.need, lowWhy: lowWhy(line, stock.inventory), lowAt, ...stock, short: stock.short && !coveredByBackup(line, stock.need) };
};

// The identity of a card: the product AND, for a chemical area add-on riding a host visit, the add-on. It is the identity the
// completion rows use (productRowId on the client, productRowKey on the server): Snapshot on a Tree & Shrub visit and the Bed
// Pre-Emergent add-on's Snapshot are two applications, so two cards. An add-on that IS the visit has no host: its rows and
// its card are the product alone.
const lineRowId = (line) => (line.hosted && line.addOnKey ? `${line.product.id}::${line.addOnKey}` : String(line.product.id));
// What a card says about its identity: `rowId` (lineRowId) keys the React list, the DOM ids and every client lookup of a card;
// `addOnKey` is the add-on whose governed text it carries (hosted or the visit itself), `source` the name of a hosted add-on.
const cardIdentity = (line) => ({ rowId: lineRowId(line), addOnKey: line.addOnKey || null, source: line.hosted ? line.source || null : null, service: line.source || null });
// What a merged card keeps from either line: the add-on's governed text, its sold scope and its key.
const SHARED_LINE_FIELDS = ['governed', 'scope', 'addOnKey'];

function mergeProductLines(lines) {
  // One card per catalog product and add-on (lineRowId): two protocol lines can resolve to the same
  // row (a base line plus a conditional). The selected line wins the card;
  // the other line's text rides along. A hosted add-on's line never merges into the host's line.
  const byCard = new Map();
  for (const line of lines) {
    const id = lineRowId(line);
    const existing = byCard.get(id);
    if (!existing) { byCard.set(id, { ...line, extraLines: [] }); continue; }
    const shared = Object.fromEntries(SHARED_LINE_FIELDS.map((field) => [field, existing[field] || line[field]]).filter(([, value]) => value));
    const lineText = (item, ownerSource) => (item.source && item.source !== ownerSource ? `${item.source}: ${item.raw}` : item.raw);
    const kept = line.selected && !existing.selected
      ? { ...line, extraLines: [lineText(existing, line.source), ...existing.extraLines] }
      : { ...existing, extraLines: [...existing.extraLines, lineText(line, existing.source)] };
    byCard.set(id, { ...kept, ...shared });
  }
  return [...byCard.values()];
}

/**
 * The label text of an area add-on for the card (protocols.json area_addon
 * `labelFacts`) and what the estimate sold (`scope`, the booked
 * area_addon_scope). The rate always shows, with the reason beside it as a warning while the spray check holds, the catalog
 * label is unverified, or a rate bound to one grass (the Arena rate) has
 * no matching grass on the visit (owner 2026-11-26: warned, never blocked).
 * Area basis, limit and safety stay. `sold` and
 * `grass` are the "Sold: up to 2,000 sq ft of bed" and "Grass on the estimate:
 * St. Augustine" lines.
 */
function soldLine(governed, scope) {
  const tier = Number(scope?.tierSqFt);
  if (Number.isFinite(tier) && tier > 0) return `Sold: up to ${tier.toLocaleString('en-US')} sq ft ${governed.soldAreaNoun || ''}`.trim();
  const area = Number(scope?.areaSqFt);
  return Number.isFinite(area) && area > 0 ? `Sold: about ${area.toLocaleString('en-US')} sq ft ${governed.soldAreaNoun || ''}`.trim() : null;
}

const GRASS_NAMES = { st_augustine: 'St. Augustine' };
// The grass restriction on a governed rate (the Arena rate is St. Augustine only), or null when it holds or the line has none.
// One text for the card and the tank search (owner 2026-11-26: a warning, never a block).
function governedGrassWarning(governed, scope) {
  const required = governed?.requiresGrass;
  if (!required) return null;
  const grass = scope?.grassType || null;
  if (grass === required) return null;
  const name = GRASS_NAMES[required] || required;
  return grass ? `Grass on the estimate is ${clean(grass, 40)}, not ${name} (this rate is ${name} only)` : `Grass on the estimate is not on this visit (the rate is ${name} only)`;
}
function governedForCard(governed, verdict, product = {}, scope = null) {
  if (!governed) return undefined;
  // ratePer1000 and rateUnit are the completion form's numbers (area-addon-governed-rate.js), not card text.
  const { soldAreaNoun: _soldAreaNoun, requiresGrass, ratePer1000: _ratePer1000, rateUnit: _rateUnit, ...facts } = governed;
  const grass = requiresGrass ? (scope?.grassType || null) : null;
  const grassName = requiresGrass ? GRASS_NAMES[requiresGrass] || requiresGrass : null;
  // Owner 2026-11-26 ("EVERYTHING SHOULD ONLY BE WARNED, NEVER BLOCKED FROM USING, FOR NOW"): a spray-check hold, an
  // unverified label or a grass mismatch is a warning beside the rate, never a reason to hide it.
  // Every check that fails shows (an unverified label does not hide a grass mismatch), joined in the old guard order.
  const reasons = [
    verdict.verdict === 'hold' && `Spray check: ${verdict.reason}`,
    !product.label_verified_at && 'Label rate not yet verified',
    governedGrassWarning(governed, scope),
  ].filter(Boolean);
  const withheldReason = reasons.length ? reasons.join(' · ') : null;
  return {
    ...facts,
    rate: facts.rate,
    // The warning beside the rate (the field keeps its name for the client).
    rateNote: withheldReason,
    sold: soldLine(governed, scope),
    grass: requiresGrass && grass === requiresGrass ? `Grass on the estimate: ${grassName}` : null,
  };
}

// The warning shown beside a card's planned amount (owner 2026-11-26: warned, never blocked). Null when nothing to warn.
function cardAmountWarning({ unverified, blocked, tankReason, held, reason, hasAmount }) {
  const parts = [
    unverified && 'Label rate not yet verified',
    hasAmount && blocked && 'Plan blocked, see the plan blocks',
    hasAmount && tankReason,
    hasAmount && held && `Spray check: ${reason}`,
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : null;
}

async function buildProductCards({ facts, lines, verdicts, packSizes, blocked = false, tankReason = null, includePricing = false, dbh = db }) {
  const cards = [];
  for (const line of mergeProductLines(lines)) {
    const p = line.product;
    const verdict = verdicts.find((v) => v.productId === p.id) || { verdict: 'unknown', reason: 'No limit on file' };
    // The appointment plan's own mix (lawn only) — never recomputed here.
    // Owner 2026-11-26 ("EVERYTHING SHOULD ONLY BE WARNED, NEVER BLOCKED FROM USING, FOR NOW"): an unverified label, a
    // plan block, no usable rig or a spray-check hold no longer hide the planned amount; each becomes a warning
    // (amountNote) beside it. Only a plan that states no amount at all (demandMix null) shows none.
    const unverified = line.planMix?.amount > 0 && !p.label_verified_at;
    const { demandMix, inventory, short, shortBy, tankNeed } = stockForLine(line);
    const held = verdict.verdict === 'hold';
    const plannedMix = demandMix;
    // Unrounded: the client converts small doses to g / mL and rounds once.
    const planned = plannedMix ? { amount: Number(plannedMix.amount), unit: plannedMix.amountUnit || p.rate_unit || null } : null;
    // Unit-aware: the planned amount is in the application unit (fl oz),
    // stock in the inventory unit (gal) — the plan engine's snapshot owns
    // that conversion. Unconvertible pairs are not "short", they are flagged.
    // Demand is the plan's selected mix even while the display amount is
    // withheld: a stock block must not erase the shortage it is about.
    const onHand = inventory?.onHand ?? null;
    // Untracked stock is the catalog's normal state, not a warning worth a line.
    const stockNote = inventory?.warning && !short && inventory.status !== 'not_tracked' ? inventory.warning : null;
    const rotation = await rotationNote(dbh, facts, p);
    const governed = governedForCard(line.governed, verdict, p, line.scope);
    cards.push({
      id: p.id,
      ...cardIdentity(line),
      name: p.name,
      role: line.role || 'base',
      conditional: line.selected === false,
      // The primary lawn plan's "if needed" line (takes a Use tick) and the bermuda removal step (its lines tick together).
      ...(line.planOption ? { planOption: true, selectionId: line.selectionId } : {}), visitMix: line.visitMix, visitAddOn: line.visitAddOn,
      ...(line.bermudaStep ? { bermudaStep: true } : {}),
      line: [line.substitutedFor ? `Substitute for ${line.substitutedFor}` : null, line.source ? `${line.source}: ${describeLine(line.raw)}` : describeLine(line.raw), ...line.extraLines.map(describeLine)].map((r) => clean(r, 120)).filter(Boolean).join(' · '),
      verdict: verdict.verdict,
      verdictReason: verdict.reason,
      // Step 2: the Warning level and the one action, only when the check sets them.
      ...(verdict.level ? { verdictLevel: verdict.level } : {}),
      forecastGap: verdict.forecastGap,
      ...(verdict.action ? { verdictAction: verdict.action } : {}),
      planned,
      ...lawnDoseForCard(facts, line, isTankMixable),
      // A chemical area add-on's label text (rate, area, limit, safety).
      governed,
      // The plan's requirement for the shortage line — never an actionable
      // dose (it survives every withhold so "On hand X vs Y" stays whole).
      demand: demandMix ? { amount: Number(demandMix.amount), unit: demandMix.amountUnit || p.rate_unit || null } : null,
      amountNote: cardAmountWarning({ unverified, blocked, tankReason, held, reason: verdict.reason, hasAmount: Boolean(demandMix) }),
      short,
      tankNeed,
      stockNote,
      onHand,
      onHandUnit: inventory?.unit || null,
      lowStock: Boolean(lowWhy(line, inventory)) || inventory?.status === 'depleted',
      signalWord: p.signal_word || null,
      precautions: precautionText(p),
      labelUrl: p.label_url || null,
      labelSections: labelSections(p),
      sdsUrl: p.sds_url || null,
      rotation,
      spreader: spreaderForCard(facts, line, p, { governed }),
      order: packSizes ? orderFor(p, packSizes[p.id], shortBy, { includePricing }) : null,
    });
  }
  return cards;
}

/**
 * What the visit card's "Add to order list" asks for: whole containers, the size the Order screen adds
 * (inventory-order-sizes.js), in the product's stock unit. Enough of them to cover the visit's shortage, else one.
 * A verified pack that cannot be read withholds ordering (quantity null, button disabled) rather than asking for a
 * wrong amount. The cached best price is owner-only (the same role line admin-inventory's technician projection
 * draws): it is carried only when the caller says the viewer may see pricing.
 */
function orderFor(product, packSize, shortage, { includePricing = false } = {}) {
  const unit = product.inventory_unit || product.rate_unit || null;
  const size = buildOrderSize({ ...product, inventory_unit: unit }, packSize);
  const known = size && (!packSize || parsePackIntoUnit(packSize, size.unit));
  const containers = known && shortage > 0 ? Math.ceil(shortage / size.amountPerUnit - 1e-6) : 1;
  return {
    packSize: size?.isPack ? size.label : packSize || null,
    ...(includePricing ? { lastPrice: product.best_price_amount_cached != null ? Number(product.best_price_amount_cached) : null } : {}),
    unit,
    quantity: known ? Number((containers * size.amountPerUnit).toFixed(4)) : null,
  };
}

// The approval engine's repeat-group findings (repeatGroupFinding): repeat_<type>_group, or the fungicide FRAC one; and its
// label limit on applications in a row (successive_application_limit: a third Velista in a row). All are warnings beside
// the amount (owner 2026-10-09, "show the mix amount"): a hard stop on the label limit is the owner's call, not made here.
const ROTATION_CODES = /^(repeat_(moa|frac|irac|hrac)_group|fungicide_frac_rotation_approval|successive_application_limit)$/;
const isRotationWarning = (block) => ROTATION_CODES.test(String(block?.code || ''));

async function rotationNote(dbh, facts, product) {
  // MOA is a rotation group too (the approval engine's rule) — common
  // insecticides carry only that one.
  const group = ['frac', 'irac', 'hrac', 'moa'].find((g) => product[`${g}_group`]);
  if (!group) return null;
  try {
    // strict: a failed history read must not read as "no history".
    const last = await latestComparableGroupApplication(dbh, facts.customerId, product, group, product[`${group}_group`], facts.scheduledDate, { strict: true });
    if (!last) return null;
    return `${group.toUpperCase()} ${product[`${group}_group`]} last used ${etCalendarDayOf(last.service_date)}${last.product_name && last.product_name !== product.name ? ` (${clean(last.product_name, 40)})` : ''}`;
  } catch {
    // Non-lawn cards have no strict plan pass to surface the outage, so the
    // card says it: the group may repeat and nobody checked.
    return `${group.toUpperCase()} ${product[`${group}_group`]} rotation check unavailable — verify before applying`;
  }
}

// ── Orchestrator ────────────────────────────────────────────────────────────

/**
 * The spray check is a same-day call: a visit on another day is judged on
 * that day (the next 4 h of weather say nothing about tomorrow). Shared by
 * the card and the tank search so both judge the same forecast.
 */
async function forecastAt({ coords, scheduledDate, now = new Date(), deps = {} }) {
  const isToday = scheduledDate === etDateString(now);
  const hourly = isToday && coords?.lat != null
    ? await (deps.getHourly || getHourlyRainOutlookForScreen)(coords.lat, coords.lng).catch(() => null)
    : null;
  return { isToday, hourly };
}

// A schedule strip reports exceptions from the card's existing evidence. The only
// amounts are company stock (owner 2026-12-21); no dose, access information,
// customer text, or vendor price leaves this view.
// The strip's one weather chip. Nothing holds (owner 2026-10-29), so the chip is never red: it names the caution that fired,
// ahead of "Weather unknown" (a missing forecast), so one product without a forecast cannot hide another's rain.
// Step 2: the chip names the product, and a label's start-hour rain its hour; the source is on the card.
function cautionChipLabel(verdict, name) {
  const who = name ? ` · ${name}` : '';
  if (verdict.kind === 'wind') return `Wind caution${who}`;
  if (verdict.kind === 'temperature') return `Temperature caution${who}`;
  const strong = verdict.level === 'warning';
  if (verdict.source === 'label') return `Rain ${strong ? 'very likely' : 'likely'} ${verdict.at}${who}`;
  return `Rain ${strong ? 'warning' : 'caution'}${who}`;
}

// names: product id -> name, for the chip (empty: the chip has no product). The check is a same-day call, so another
// day has nothing to say (owner 2026-12-21).
function weatherIssue(sprayCheck, isToday, names = new Map()) {
  const caution = sprayCheck.verdicts.find((v) => v.verdict === 'caution' && v.level === 'warning') || sprayCheck.verdicts.find((v) => v.verdict === 'caution');
  if (caution) {
    // Every product with a caution goes along (owner 2026-12-26), so one name never reads as "the others are fine". The
    // short label names those with the same caution; the phone row scrolls them all, each with its own words.
    const all = [caution, ...sprayCheck.verdicts.filter((v) => v.verdict === 'caution' && v !== caution)].filter((v) => names.get(v.productId));
    const same = all.filter((v) => cautionChipLabel(v) === cautionChipLabel(caution)).map((v) => names.get(v.productId));
    const several = all.map((v) => ({ product: names.get(v.productId), words: v.reason }));
    return { kind: 'weather', status: 'caution', label: cautionChipLabel(caution, same.join(', ')), product: names.get(caution.productId) || null, words: caution.reason, ...(several.length > 1 ? { several } : {}) };
  }
  if (!isToday) return null;
  if (sprayCheck.verdicts.some((v) => v.verdict === 'unknown')) return { kind: 'weather', status: 'unknown', label: 'Weather unknown' };
  return null;
}

// The strip names what is out, short or low (owner 2026-12-21): one product with its amounts, else the first two names.
const stockAmount = (n) => Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 });
const amountLeft = ({ inventory }) => [stockAmount(inventory.onHand), normalizeInventoryUnit(inventory.unit) === 'each' ? '' : String(inventory.unit || '').replace(/_/g, ' '), 'left'].filter(Boolean).join(' ');
function stockLabel(word, items, detail = null) {
  const names = [...new Set(items.map((item) => item.name))];
  if (names.length === 1) return [`${word}: ${names[0]}`, detail?.(items[0])].filter(Boolean).join(', ');
  return `${word}: ${names.slice(0, 2).join(', ')}${names.length > 2 ? ` and ${names.length - 2} more` : ''}`;
}

const lowDetail = (item) => (item.lowWhy === 'upcoming' ? `${amountLeft(item)}, next 7 days need ${stockAmount(item.weekNeed)}` : amountLeft(item));

// The visit's "if needed" products (owner 2026-12-22: "even though it's optional ... know if we have to purchase some"): a
// reminder to order, never red. A product the visit already plans is said there; one with no stock count is not guessed.
function optionalStockIssue(lines) {
  const planned = new Set(lines.filter((line) => line.selected !== false).map((line) => String(line.product.id)));
  const items = lines.filter((line) => !planned.has(String(line.product.id))).map(stockItem);
  const out = items.filter((item) => item.inventory?.status === 'depleted');
  const low = items.filter((item) => item.lowWhy && !out.includes(item));
  if (!out.length && !low.length) return null;
  const word = !low.length ? 'Out' : out.length ? 'Low or out' : 'Low';
  return { kind: 'stock', status: 'low', label: stockLabel(`${word}, if needed`, [...out, ...low], out.length ? null : lowDetail) };
}

// Out and short need a look before the visit (red). Low is a reminder to order, said only when nothing is red.
function stockIssues(lines) {
  const stock = lines.map(stockItem);
  const issue = (status, label) => ({ kind: 'stock', status, label });
  const out = stock.filter((item) => item.inventory?.status === 'depleted');
  const short = stock.filter((item) => item.short && !out.includes(item));
  const held = [
    out.length && issue('hold', stockLabel('Out of stock', out)),
    short.length && issue('hold', stockLabel('Short', short, (item) => `${amountLeft(item)}, needs ${stockAmount(item.need)}`)),
  ].filter(Boolean);
  if (held.length) return held;
  const low = stock.filter((item) => item.lowWhy);
  if (low.length) return [issue('low', stockLabel('Low stock', low, lowDetail))];
  // Only a product with no stock count (owner 2026-11-19: "no stock count, that is a part of that protocol").
  // A missing planned amount, or a planned unit that does not convert to the stock unit, is the protocol's
  // to state: the product card still shows the on-hand figure and the unit note (buildProductCards stockNote).
  return stock.some((item) => item.inventory?.onHand == null) ? [issue('unknown', 'Stock unverified')] : [];
}

// Products that do the same job (mixRates `oneOf`) go on the truck as one: the first that is on hand, else the first that is not
// known to be out, else the first; with what is mixed in its tank (`mixedWith`). Every other line stays as it is.
function settleChoices(lines, entries) {
  const rowOf = (line) => entryMixRateRows(entryForLine(line, entries)).find((row) => row.oneOf && String(row.productId) === String(line.product.id));
  const tagged = lines.map((line) => ({ line, row: rowOf(line) }));
  const chosen = new Map();
  for (const { row } of tagged) {
    if (!row || chosen.has(row.oneOf)) continue;
    const options = tagged.filter((item) => item.row?.oneOf === row.oneOf && !item.row.mixedWith);
    const left = ({ line }) => (line.product.inventory_on_hand == null ? null : Number(line.product.inventory_on_hand));
    const pick = options.find((item) => left(item) > 0 && !stockForLine(item.line).short) || options.find((item) => left(item) > 0) || options.find((item) => left(item) === null) || options[0];
    chosen.set(row.oneOf, pick?.row.product);
  }
  return tagged.filter(({ row }) => !row || [row.product, row.mixedWith].includes(chosen.get(row.oneOf))).map(({ line }) => line);
}

// One entry per product that is out, short or low, worst first: the phone's swipe row (owner 2026-12-22). The same reading
// as the labels above, which the desktop strip keeps. An "if needed" product is never red.
function stockTile(item, optional) {
  const left = stockLeft(item, optional);
  if (!left) return null;
  const { hold, share, note } = left;
  const identity = { productId: item.productId, name: item.name, share };
  if (optional) return { ...identity, status: 'low', note: `If needed: ${note[0].toLowerCase()}${note.slice(1)}` };
  return { ...identity, status: hold ? 'hold' : 'low', note };
}

// What is wrong with a product's stock, in words and as `share`, how full its bar is (0 to 1): what is left against what the
// visit or the next 7 days take, else against four times the low mark, so a product right at its mark fills a quarter.
function stockLeft(item, optional) {
  const share = (full) => Math.min(1, Math.max(0, item.inventory.onHand / full));
  if (item.inventory?.status === 'depleted') return { hold: true, share: 0, note: 'Out of stock' };
  if (item.short && !optional) return { hold: true, share: share(item.need), note: `${amountLeft(item)}, needs ${stockAmount(item.need)}` };
  if (item.lowWhy === 'upcoming') return { hold: false, share: share(item.weekNeed), note: lowDetail(item) };
  return item.lowWhy ? { hold: false, share: share(4 * item.lowAt), note: `Low stock, ${lowDetail(item)}` } : null;
}

// What the visit takes along, for the Truck page: each planned product once. One used by two applications (the service and
// an add-on) is their total, and has no amount unless the plan states one for both.
function plannedProducts(selected) {
  const byId = new Map();
  for (const { productId, name, need, inventory } of selected.map(stockItem)) {
    const amount = need > 0 ? need : null;
    const had = byId.get(productId);
    if (had) had.need = had.need && amount ? had.need + amount : null;
    else byId.set(productId, { productId, name, need: amount, unit: String(inventory?.unit || '').replace(/_/g, ' ') });
  }
  return [...byId.values()];
}

// What the visit puts in the lawn tank, for the Truck page, in mixing order: each whole-lawn product at the plan's own strength (its
// rate over the plan's water), and the water the lawn takes. Products sprayed in different amounts of water are different tanks. A
// spot, a step mixed on its own or a lawn with no size gives none.
function tankMixes(selected, mixingOrder = []) {
  const stepOf = new Map(mixingOrder.map(({ productId, step }) => [String(productId), step]));
  const order = (line) => stepOf.get(String(line.product.id)) ?? 99;
  const tanks = new Map();
  const wholeLawn = ({ planMix: mix, product, bermudaStep }) => !bermudaStep && mix?.amount > 0 && mix.carrierGallons > 0 && mix.areaFactor === 1 && isTankMixable(product);
  for (const { product, planMix: mix } of selected.filter(wholeLawn).sort((a, b) => order(a) - order(b))) {
    const gallonsPer1000 = Number(((mix.carrierGallons * 1000) / mix.treatedSqft).toFixed(2));
    if (!tanks.has(gallonsPer1000)) tanks.set(gallonsPer1000, { gallons: mix.carrierGallons, products: [] });
    tanks.get(gallonsPer1000).products.push({ productId: String(product.id), name: product.name, perGallon: mix.ratePer1000 / gallonsPer1000, unit: String(mix.amountUnit).replace(/_/g, ' ') });
  }
  return [...tanks.values()];
}

function stockTiles(merged) {
  const planned = merged.filter((line) => line.selected !== false);
  const plannedIds = new Set(planned.map((line) => String(line.product.id)));
  const optional = merged.filter((line) => line.selected === false && !plannedIds.has(String(line.product.id)));
  const tiles = [...planned.map((line) => stockTile(stockItem(line), false)), ...optional.map((line) => stockTile(stockItem(line), true))]
    .filter(Boolean).sort((a, b) => (b.status === 'hold') - (a.status === 'hold'));
  // A product on two cards of one visit is one tile, its worst.
  return tiles.filter((tile, index) => tiles.findIndex((other) => other.productId === tile.productId) === index);
}

// The plan's stock blocks repeat what a red stock issue already names.
const STOCK_BLOCKS = new Set(['inventory_depleted', 'inventory_insufficient_stock']);
function planIssues({ blocks, planReason, stockHeld }) {
  const label = planReason || (blocks.some((block) => !(stockHeld && STOCK_BLOCKS.has(block.code))) ? 'Plan blocked' : null);
  return label ? [{ kind: 'plan', status: 'hold', label }] : [];
}

// The visit's products as visit-gear.js reads them: which sprayers each one's mix rows name, and whether it goes in a tank.
const gearUses = (lines, entries) => lines.map((line) => ({
  product: line.product, selected: line.selected !== false, tank: isTankMixable(line.product),
  sprayers: entryMixRateRows(entryForLine(line, entries)).filter((row) => String(row.productId) === String(line.product.id)).flatMap((row) => row.sprayers || []).map(normalizeSprayerKey),
}));

function dispatchReadiness({ facts, lines, products = [], mixingOrder, blocks, lawnGrass = null, sprayCheck, tank, isToday, now, labelSources = {}, rainRules = { waves: {} } }) {
  const issues = [];
  // Why a lawn plan lists nothing, when it is known: said in place of "No products resolved" and "Plan blocked".
  const planReason = lawnGrass?.title || (blocks.some((block) => block.code === ALTERNATE_ADDRESS_BLOCK.code) ? 'Visit is at another address' : null);
  const weatherProducts = products.length ? products : lines.map((l) => l.product);
  if (weatherProducts.length) issues.push(weatherIssue(sprayCheck, isToday, new Map(weatherProducts.map((p) => [p.id, p.name]))));
  else if (!planReason && !treatmentIssue(facts)) issues.push({ kind: 'protocol', status: 'unknown', label: 'No products resolved' });

  const merged = mergeProductLines(lines);
  const selected = merged.filter(line => line.selected !== false);
  const stock = stockIssues(selected);
  issues.push(...stock, optionalStockIssue(merged), treatmentIssue(facts));
  // Not a rig requirement: only when neither a rig nor the protocol window
  // supplies a carrier does the card withhold tank amounts, and the strip
  // says so rather than reading clean.
  const needsCarrier = selected.some(line => {
    // A chemical area add-on is never a tank amount (no tank mix on its card), so it needs no carrier rate.
    if (line.governed || !isTankMixable(line.product)) return false;
    const areaRate = line.planMix?.ratePer1000 ?? line.product.default_rate_per_1000;
    return areaRate != null || !perGallonRate(line.product);
  });
  if (!tank.calibrated && needsCarrier) issues.push({ kind: 'carrier', status: 'unknown', label: 'No carrier rate' });
  issues.push(...planIssues({ blocks, planReason, stockHeld: stock.some((issue) => issue.status === 'hold') }));
  return { serviceId: facts.serviceId, checkedAt: now.toISOString(), issues: issues.filter(Boolean), stock: stockTiles(merged), products: plannedProducts(selected), tanks: tankMixes(selected, mixingOrder), dryNeed: longestDryNeed(selected.map((line) => line.product), { labelSources, rainRules }) };
}

// The warnings beside a month-reference mix (owner 2026-11-26: warned, never blocked), every check that used to withhold it
// joined in the old guard order, or null: a plan block, an unmatched or unverified catalog product, no spray verdict, an open
// label review, a spray check that is unknown for a real reason (not just a missing forecast). A plan block never masks a
// product-specific one.
function fieldGuideMixWarning({ blocks, row, verdict, labelSource }) {
  const warnings = [
    blocks.length > 0 && 'Plan blocked, see the plan blocks',
    !row?.label_verified_at && 'Label rate not yet verified',
    !verdict && 'No spray check for this product',
    row && reviewedWeather(row, labelSource)?.unresolved && 'Label weather review still open, see product checks',
    verdict && ((verdict.verdict === 'unknown' && verdict.forecastGap !== true) || verdict.verdict === 'hold' || (verdict.verdict === 'caution' && verdict.level === 'warning')) && `Spray check: ${verdict.reason}`,
  ].filter(Boolean);
  return warnings.length ? warnings.join(' · ') : null;
}

/**
 * The plan's mixing steps the card stands behind. A step stays while its product's card shows an
 * amount and is the visit's own (a hosted add-on card is a separate application). Plan blocks, a held
 * spray check and an unverified label leave the step (they are warnings on the card, owner 2026-11-26);
 * an alternate address, a plan outage, or a plan that states no amount leave none. Steps renumber from 1.
 * Every instruction goes through describeLine, the
 * rule the card's own line text uses: a step falls back to the protocol line when its product has no
 * mixing instructions, and that line can carry an owner-only price or a rate.
 */
function mixingOrderForCards(steps, cards) {
  const shown = new Set(cards.filter((c) => c.planned != null && !c.addOnKey).map((c) => String(c.id)));
  return (steps || []).filter((step) => step.productId != null && shown.has(String(step.productId)))
    .map((step, index) => ({ ...step, step: index + 1, instruction: describeLine(step.instruction) }));
}

/**
 * The bermuda backpack mix is all or none. The engine leaves its rows without an amount (the treated area is
 * measured in the field), so the amount rule above cannot judge it. It is the engine's whole order, water step
 * included, whenever every product step is a primary card. A plan block or a spray hold no longer hides it
 * (owner 2026-11-26: warned, never blocked); the card shows those as warnings.
 */
function bermudaMixOrderForCards(steps, cards) {
  const primary = new Map(cards.filter((c) => !c.addOnKey).map((c) => [String(c.id), c]));
  const products = (steps || []).filter((step) => step.productId != null);
  const whole = products.length > 0 && products.every((step) => primary.has(String(step.productId)));
  return whole ? steps.map((step) => ({ ...step, instruction: describeLine(step.instruction) })) : [];
}

function visitProtocolSummary(primaryKey, { visit, note, addons, procedure }) {
  return {
    visit: visit ? { number: visit.visit || null, month: visit.month || null } : null,
    lineNote: note || null,
    addons: addons.map(({ procedure: addonProcedure, serviceKey: _serviceKey, ...addon }) => addon),
    protocol: {
      enabled: true,
      everyVisit: EVERY_VISIT_SAFETY,
      procedure: procedure || null,
      serviceKey: primaryKey || undefined,
      addons: addons.map(({ name, serviceKey, procedure: addonProcedure, note: addonNote }) => ({ name, serviceKey: serviceKey || undefined, procedure: addonProcedure || null, note: addonNote || null })),
    },
  };
}

// The company-wide tables every card reads.
// `deps.once`: a batch of cards reads them, and the lawn plan's own tables, one time (utils/read-once.js).
// `deps.readWidth`: how many of the lawn plan's look-ups may run at once (one, unless the route says how many visits share the connections).
const readTables = (dbh, deps) => onceFor(deps)('tables', () => Promise.all([loadCatalog(dbh), loadRigCalibrations(dbh), loadRigSystems(dbh)]));

// Once there are two trucks a card's stock is what is on its own technician's (truck-limits.js), before any line is picked by it.
// `outlook`: the company's coming week, which says nothing about one truck, so there the truck's own low mark stands alone.
async function stockOnTruck(technicianId, catalog, { dbh, deps, stockOutlook = null }) {
  const onTruck = await onceFor(deps)(`stock:${technicianId}`, async () => {
    const rows = await (deps.withOwnStock || require('./truck-limits').withOwnStock)(technicianId, catalog, dbh);
    return rows === catalog ? null : rows;
  });
  return { catalog: onTruck || catalog, outlook: (!onTruck && stockOutlook) || new Map() };
}

async function buildJobCard(serviceId, { dbh = db, deps = {}, now = new Date(), includePricing = false, readinessOnly = false, selectedConditionalProductIds = [], stockOutlook } = {}) {
  const facts = await loadJobCardFacts(serviceId, dbh, deps, { displayContext: !readinessOnly });
  if (!facts) return null;
  const protocols = deps.protocols || require('../config/protocols.json');

  // The spray-check limits are judged from the appointment start.
  const serviceInstant = serviceDayInstant(facts.scheduledDate, now, facts.windowStart);
  const [paragraph, [companyCatalog, calibrations, systems], { isToday, hourly }, pestSizing] = await Promise.all([
    readinessOnly ? null : paragraphForVisit(facts),
    readTables(dbh, deps),
    forecastAt({ coords: facts.coords, scheduledDate: facts.scheduledDate, now, deps }),
    require('./pest-tank-sizing').pestSizingForCard(facts, dbh, { skip: readinessOnly }),
  ]);
  const { catalog, outlook } = await stockOnTruck(facts.technicianId, companyCatalog, { dbh, deps, stockOutlook });
  const { visit, lines, blocks, addons, note, procedure, carrierGalPer1000, mixingOrder, bermudaMixingOrder, mixRequired, bermudaRequired, lawnGrass, structured, bedBarrier } = await resolveVisitLines({ facts, protocols, catalog, dbh, deps, now, selectedConditionalProductIds });
  const tank = procedureCalibrationTank(calibrations, facts.rig, facts.technicianId, carrierGalPer1000, facts.serviceLine);
  const procedureEntries = [
    { name: facts.serviceType, serviceKey: facts.serviceKey, isAddon: false, procedure, oneTimeLawn: facts.oneTimeLawn, lines: lines.filter((l) => !l.source) },
    ...addons.map((addon) => ({ name: addon.name, serviceKey: addon.serviceKey, isAddon: true, procedure: addon.procedure, lines: lines.filter((l) => l.source === addon.name) })),
  ];
  attachMixCalibrationWarnings(procedureEntries, tank, facts.rig, systems);
  // One entry per catalog product: a host's line and an add-on's line of the same product are two cards, one spray check.
  const products = mergeSprayCheckProducts([...new Map(lines.map((l) => [l.product.id, l.product])).values()], await withTestedPestBand(procedureEntries, facts, dbh), catalog);
  // Limits are judged from the appointment start (now once the window has
  // begun): a 3 pm stop opened at 8 am is checked against the 3 pm hours.
  const labelSources = await checkReviewedWeatherSources(products);
  // The spray check judges with the rain rules and records what it shows (spray_rain_rule_shadow), never awaited,
  // never fatal, so the real rain odds behind every caution stay countable (owner 2026-10-29). A product's Waves
  // rule comes from the services whose lines name it (an add-on's line is its add-on's).
  const rainRules = rainRulesFor(products, (p) => sprayServicesForProduct(p, lines, procedureEntries, facts));
  const sprayCheck = buildSprayCheck({ products, hourly, now: serviceInstant, labelSources, rainRules });
  attachMixSprayVerdicts(procedureEntries, sprayCheck.verdicts);
  const cardLines = [...reconcileMixRowLines(lines, procedureEntries), ...requiredMixRateLines(procedureEntries, catalog)]
    .map((line) => ({ ...line, tankNeed: fullTankNeed(line, procedureEntries), outlook: outlook.get(String(line.product.id)) || null }));
  if (isToday && products.length) {
    const names = new Map(products.map((p) => [p.id, p.name]));
    Promise.resolve()
      .then(() => (deps.recordSprayRainShadow || require('./spray-rain-rule-shadow').recordSprayRainShadow)({
        dbh, facts, products, hourly, serviceInstant,
        live: { hold: sprayCheck.hold, issue: weatherIssue(sprayCheck, isToday, names) },
        shadow: { verdicts: sprayCheck.verdicts, issue: weatherIssue(sprayCheck, isToday, names) },
      }))
      .catch((err) => logger.warn(`[job-card] rain rule shadow not recorded: ${err.message}`));
  }
  if (readinessOnly) {
    const readiness = dispatchReadiness({ facts, lines: settleChoices(cardLines, procedureEntries), products, mixingOrder, blocks, lawnGrass, sprayCheck, tank, isToday, now, labelSources, rainRules });
    // Truck kit (docs/tool-inventory-tracker-scope.md PR 2): a required tool
    // the assigned truck lacks is a hold like stock or weather (add-ons and
    // the never-fatal read live in truck-kit.js).
    const gear = await require('./visit-gear').gearForVisit({ facts, conn: dbh, products: gearUses(cardLines, procedureEntries) });
    return require('./truck-kit').addReadinessToolIssue({ ...readiness, gear }, facts, dbh);
  }
  const [awayWatch, packSizes, reference] = await Promise.all([
    awayWatchCardLines(dbh, serviceId),
    loadPackSizes(dbh, products.map((p) => p.id)),
    stopReference(facts, procedure, dbh), require('./step-cards').attachStepCards(procedureEntries, { visitId: serviceId, sizing: pestSizing.pestSizing, bedBarrier, conn: dbh }),
  ]);
  // A chemical area add-on's card also says how many applications of its product the property has had in 12 months.
  const cards = await attachProductFacts(await require('./area-addon-limits').attachLimitUse(
    await buildProductCards({ facts, lines: cardLines, verdicts: sprayCheck.verdicts, packSizes, blocked: blocks.length > 0, tankReason: tank.calibrated ? null : tank.reason, includePricing, dbh }),
    { serviceId: facts.serviceId, visitDay: facts.scheduledDate, dbh },
  ), { catalog, labelSources, limitsOf: productLimits, serviceId: facts.serviceId, structured, dbh, readWidth: deps.readWidth });

  // A month reference keeps its scaled mixing amounts whatever the label and weather checks say (owner 2026-11-26:
  // "EVERYTHING SHOULD ONLY BE WARNED, NEVER BLOCKED FROM USING, FOR NOW"). Each check that used to withhold the
  // mix now rides beside it as `mixWarning`. Weather never withheld (owner 2026-10-29): a caution shows the
  // mix, and so does an unknown that is only a missing forecast.
  attachFieldGuideWarnings([procedure, ...addons.map(addon => addon.procedure)], { blocks, catalog, products, sprayCheck, labelSources });

  const assignedSystemId = await resolveAssignedSystemId(dbh, facts.rig, calibrations);
  const nonSpray = isNonSprayVisit(facts, cards);

  return {
    enabled: true,
    serviceId: facts.serviceId,
    customerId: facts.customerId,
    scheduledDate: facts.scheduledDate,
    ...(require('../config/feature-gates').techVisitTextsLive() ? { visitTexts: true } : {}),
    serviceLine: facts.serviceLine,
    hideTank: nonSpray,
    hideSprayCheck: nonSpray,
    strip: { ...facts.strip, access: facts.access },
    paragraph,
    ...(awayWatch ? { awayWatch } : {}),
    // Shown complete under the paragraph: the 60-word budget may trim them
    // out of the template, the rewrite need not keep them, and the grounding
    // copies are bounded.
    notes: facts.notes,
    sprayCheck: { ...sprayCheck, coordsSource: facts.coords.source, window: isToday ? 'today' : 'not_today', heatSafety: heatSafetyAt({ hourly, now: serviceInstant, isToday }) },
    tank: { ...tank, rigs: rigOptions(systems, { serviceLine: facts.serviceLine, assignedSystemId }) },
    products: require('../config/grass-notes').withGrassNotes(cards, lawnGrass), equipment: await require('./visit-gear').gearForCard({ facts, procedure, conn: dbh, products: gearUses(cardLines, procedureEntries) }),
    ...(await require('./tree-shrub-dose-plan').dosePlanForCard({ ...facts, bedBarrier }, cards, dbh)), ...pestSizing,
    mixingOrder: mixingOrderForCards(mixingOrder, cards),
    bermudaMixingOrder: bermudaMixOrderForCards(bermudaMixingOrder, cards),
    mixRequired,
    bermudaRequired, treatmentSheet: treatmentSheet(facts.oneTimeLawn, structured),
    planBlocks: blocks,
    // A lawn visit at the primary home: the grass type and size box at the top of the Job tab.
    lawnGrass,
    ...visitProtocolSummary(facts.serviceKey, { visit, note, addons, procedure: require('./pest-tank-sizing').withinTaurusYear(procedure, pestSizing) }), ...treatmentPick(facts), ...roachPick(facts, procedure), ...reference,
  };
}

// The visit's longest dry time, from the readiness view's own product list. Reads only: no forecast, nothing recorded.
async function visitDryNeed(serviceId, { dbh = db, deps = {}, now = new Date() } = {}) {
  const readOnly = { ...deps, getHourly: async () => null, recordSprayRainShadow: async () => {} };
  const readiness = await buildJobCard(serviceId, { dbh, now, deps: readOnly, readinessOnly: true });
  return readiness?.dryNeed || null;
}

/**
 * Mix helper for the Tank section's product search: amount of one catalog
 * product for 110, 4 or 1 gallons of water on the visit's rig (the
 * appointment's assigned equipment, else the one active rig), or for a
 * full tank of the rig the section picked (`equipmentSystemId`), on that
 * rig's own volume and — when a calibration the viewer may use is on file
 * (`technicianId` scopes it) — its own carrier.
 */
// A base line the lawn resolver left unselected — the losing BRANCH_ONE_OF
// fertilizer for the property's soil-P result, PREMIUM_ONLY on an ineligible
// plan — sits in neither mixCalculator list, and the approval engine treats
// every protocol.base item as planned. The search blocks it itself.
const UNSELECTED_BASE_REASONS = {
  mutually_exclusive_branch_not_selected: 'Not the fertilizer branch this property\'s plan selected',
  premium_or_drought_prep_not_selected: 'Premium-only line, not on this plan',
};
function unselectedBaseBlock(plan, product) {
  const item = (plan?.protocol?.base || []).find((i) => i.product?.id === product.id && i.selected === false);
  return item ? { code: 'base_not_selected', message: UNSELECTED_BASE_REASONS[item.selectionReason] || 'Not selected by this visit\'s plan' } : null;
}

function findPlannedEntry(lawnPlan, product) {
  const calc = lawnPlan && lawnPlan.plan && lawnPlan.plan.mixCalculator;
  if (!calc) return null;
  const entries = (calc.items || []).concat(calc.conditionalOptions || []);
  const direct = entries.find((i) => i.product && i.product.id === product.id);
  if (direct) return direct;
  return isStrobeProLiquidProduct(product) ? entries.find((i) => isHeadwayLiquidProduct(i.product)) || null : null;
}

function strobeHandheldMinCarrier(product, effectiveRate) {
  if (!isStrobeProLiquidProduct(product)) return null;
  const rate = Number(effectiveRate);
  const byCeiling = Number.isFinite(rate) && rate > 0
    ? Math.ceil((rate / STROBE_PRO_HANDHELD_MAX_FL_OZ_PER_GAL) * 100) / 100
    : 0;
  return Math.max(AZOXY_PROP_HANDHELD_MIN_CARRIER_GAL, byCeiling);
}

function resolvePlannedMixForProduct(lawnPlan, product) {
  const planned = findPlannedEntry(lawnPlan, product);
  const mix = planned && planned.mix;
  const spot = planned && planned.spot;
  const plannedRate = mix && mix.ratePer1000 != null ? mix : (spot && spot.ratePer1000 != null ? spot : null);
  const spotCarrier = plannedRate && plannedRate === spot ? Number(spot.carrierGalPer1000) : null;
  // EPA 53883-418 caps handheld landscape-turf concentration at 0.62 fl oz/gal (3.0 fl oz in 5 gal = 0.60 fl oz/gal,
  // 2.4 fl oz in 4-gal FlowZone); never drop below the minimum carrier, and never lower a higher calibrated rig carrier.
  const minCarrier = strobeHandheldMinCarrier(product, plannedRate ? plannedRate.ratePer1000 : product.default_rate_per_1000);
  const rowCarrier = spotCarrier > 0 ? (minCarrier ? Math.max(spotCarrier, minCarrier) : spotCarrier) : null;
  return { planned, plannedRate, rowCarrier, minCarrier };
}

// The search asks no pest, so it says what another pest takes in place of this amount (waveguard-plan-engine.js pestDosesOf).
const pestDoseWarnings = (planned) => [
  planned?.spot?.grubRatePer1000 && `Grubs take ${(planned.spot.grubRatePer1000 * 28.3495).toFixed(1)} g per 1,000 sq ft, not this amount.`,
  planned?.spot?.flOzPerMound && `A fire ant mound takes ${planned.spot.flOzPerMound} fl oz, not this amount.`,
].filter(Boolean);

// A product this lawn's grass gets no amount of (config/grass-notes.js). The visit can still record what was sprayed.
async function withGrassHold(card, { onLawn, visit, dbh }) {
  const { lawnHold } = require('../config/grass-notes');
  if (!onLawn || !lawnHold(card.name)) return card;
  const reason = lawnHold(card.name, await visitGrassProfile(visit, dbh));
  return reason ? { ...card, ratePer1000: null, amount: null, ratePerGallon: null, serviceAmounts: undefined, reason, grassHold: true } : card;
}

async function mixForProduct(productId, gallons, { serviceId, equipmentSystemId = null, technicianId = null, dbh = db, deps = {}, now = new Date(), includePricing = false, selectedConditionalProductIds = [] } = {}) {
  const [product, svc] = await Promise.all([
    dbh('products_catalog').where({ id: productId }).where(function activeProducts() { this.where({ active: true }).orWhereNull('active'); }).where(function selectableOrUnknown() { this.where('tech_selectable', true).orWhereNull('tech_selectable'); }).select('id', 'name', 'epa_reg_number', 'formulation', 'label_weather_review', 'category', 'application_method', 'analysis_n', 'analysis_p', 'analysis_k', 'default_rate_per_1000', 'rate_unit', 'default_rate', 'default_unit', 'inventory_on_hand', 'inventory_unit', 'best_price_amount_cached', 'label_verified_at', 'min_temp_f', 'max_temp_f', 'max_wind_mph', 'rain_free_hours', 'rainfast_minutes').first().catch((err) => { throw unavailable('Product catalog unavailable', err); }),
    serviceId
      ? dbh('scheduled_services as ss')
        .join('customers as c', 'ss.customer_id', 'c.id')
        .leftJoin('services as s', 'ss.service_id', 's.id')
        .where('ss.id', serviceId)
        .select(
          'ss.customer_id', 'ss.property_id', 'ss.technician_id', 'ss.scheduled_date', 'ss.service_type', 'ss.assigned_equipment_system_id', 'ss.assigned_calibration_id', 'ss.window_start',
          'ss.followup_source_service_id', 'ss.recurring_parent_id', 'ss.recurring_ongoing', 'ss.area_addon_scope', ...CARD_COLUMNS.map((column) => `ss.${column}`),
          // The primary line's catalog identity, by the card's own rule.
          dbh.raw('COALESCE(ss.service_category_snapshot, s.category) as service_category'),
          dbh.raw('COALESCE(ss.service_key_snapshot, s.service_key) as service_key'),
          // The booked property's pin, by the card's own one-source rule.
          dbh.raw(`${visitPinSql('lat', 'latitude')} as latitude`),
          dbh.raw(`${visitPinSql('lng', 'longitude')} as longitude`),
          dbh.raw(`(${stampedDivergesSql('ss', 'c')}) as address_diverges`),
        )
        .first()
        .catch(() => null)
      : Promise.resolve(null),
  ]);
  // Fail closed: no visit row (missing id, unknown id, query failure) means no rig assignment to trust, so no dose, never "any active rig".
  if (!product || !svc) return null;
  ({ gallons, equipmentSystemId } = require('../config/hand-sprayer-only').sprayerFor(product.name, { gallons, equipmentSystemId }));
  // The non-lawn protocol line (primary visit or add-on) that names this
  // product: an add-on's product is judged under that add-on's protocol,
  // not the primary lawn plan (an off-protocol / blackout block of the lawn
  // plan says nothing about a pest or tree & shrub mix), and a line the
  // protocol lists as "if needed" warns exactly as the card does.
  const { line: addonLine, treatment, primaryIsLawn, lawnAddon, owners } = await protocolLineForProduct(dbh, serviceId, svc, product, etCalendarDayOf(svc.scheduled_date || now), deps, equipmentSystemId);
  // A lawn visit's plan governs the search too: its blocks warn beside the dose exactly as they warn beside the card's amounts (owner
  // 2026-11-26), and a product the plan already resolved (substitution, nutrient target) is dosed at the plan's rate, never the catalog's. As on the card, no plan at a non-primary address.
  const lawnPlan = primaryIsLawn ? (svc.address_diverges ? { plan: null, blocks: [ALTERNATE_ADDRESS_BLOCK] } : await loadLawnPlan(serviceId, { dbh, deps, now, selectedConditionalProductIds })) : null;
  const { planned, plannedRate, rowCarrier, minCarrier } = resolvePlannedMixForProduct(lawnPlan, product);
  // The Tank section's rig pick doses a full tank of THAT rig on its own
  // volume and carrier — the backpack's 1.33 gal/1,000 over 4 gal, not the
  // truck's — where the visit's rig otherwise resolves as the card does.
  // The rig's carrier is a calibration the viewer may dose on; with none
  // on file the protocol carrier applies, as for "no rig on file". A pick
  // that is no longer an active rig is not found.
  const assigned = rigAssignment(svc);
  const [rigs, systems] = await Promise.all([
    loadRigCalibrations(dbh),
    equipmentSystemId || assigned.equipmentSystemId ? loadRigSystems(dbh, { strict: Boolean(equipmentSystemId) }) : [],
  ]);
  const assignedSystemId = await resolveAssignedSystemId(dbh, assigned, rigs);
  const pickedRig = equipmentSystemId
    ? rigOptions(systems, { serviceLine: detectServiceLine(svc.service_type), assignedSystemId, allowCrossLineTanks: true })
      .find((r) => r.equipmentSystemId === equipmentSystemId) || null
    : null;
  if (equipmentSystemId && !pickedRig) return null;
  const rigSys = mixRigSystem({ equipmentSystemId, assigned, systems, rigs });
  const tank = await resolveMixTank(dbh, rigs, { pickedRig, equipmentSystemId, technicianId, svc, fallback: planProtocolDefaultCarrier(lawnPlan?.plan) });
  const volume = pickedRig ? pickedRig.tankCapacityGal : gallons;
  // The lawn plan governs every product it names (rate, blocks, approvals)
  // even when a non-lawn add-on's line names it too — Iron Plus on a lawn
  // plan with a Tree & Shrub add-on doses at the plan's rate, as the card
  // shows it, and the add-on's "if needed" never withholds a plan-selected
  // product. An add-on line governs only a product the plan does not name,
  // and then the plan's blocks say nothing about that mix. A plan that
  // failed to load names nothing knowably: its plan_unavailable block rides
  // as a warning beside the add-on's own rate. An alternate-address visit is not an
  // outage — its plan is known not to apply — so the add-on line governs.
  // Owner 2026-11-26 (warned, never blocked): a booked add-on's own exact rate stays when the lawn plan failed to load, under its service
  // name, and the plan's plan_unavailable block rides beside it as a warning that the lawn rate could not be checked.
  const protocolLine = planned ? null : addonLine;
  // The booked area add-ons' rates ride under their service names even when the lawn plan is the amount's source (owner 2026-11-26).
  const governedRows = addonLine?.governedRows || [];
  const plan = protocolLine && !lawnPlan?.error ? null : lawnPlan;
  // A v13 spot row has no quantity, but it states the program's rate (Arena 0.2203 oz, not the catalog's 0.29 oz).
  const ratePer1000 = plannedRate ? plannedRate.ratePer1000 : product.default_rate_per_1000;
  const rateUnit = plannedRate?.rateUnit || product.rate_unit;
  // Pest / tree products whose label rate is per gallon of finished spray
  // (default_rate "X" or "X-Y" + default_unit "<unit>/gal") dilute straight
  // into the tank — no carrier calibration involved. When a dual-rate product
  // also carries default_rate_per_1000, an explicit protocol dilution is still
  // checked against the catalog per-gallon band so it cannot bypass the ceiling.
  const { dilutionLabel: labelPerGallon, lineOnlyBand, lineBand, perGallon } = resolveDilutionBands(product, { ratePer1000, plannedRate, protocolLine });
  // A card's label rate is stated over its own spray volume (Tekko Pro on cockroaches: 2 fl oz per gallon at 1 gallon per
  // 1,000 sq ft). The mix per gallon is the label amount per area only at that volume, so:
  //   - the answer names the volume and the area the tank covers at it;
  //   - a rig NAMED for this dose (picked in the Tank section, or assigned to the visit) whose own calibration puts out another
  //     volume gets no amount: the same mix would put down more than the label amount (more water per area) or less than it
  //     (less water). With no rig named, `tank` is whichever calibration is on file and says nothing of the sprayer in the
  //     tech's hand, so it is not judged.
  const lineCarrier = lineCarrierOf(lineBand, protocolLine);
  const rigCtx = rigCtxOnPestBand(buildMixRigCtx({ pickedRig, rigSys, svc, tank }), protocolLine, rigSys);
  // Plan-wide blocks first; then THIS product through the same guards the
  // closeout applies (manager approvals: off-protocol, unselected
  // conditional, PGR on stressed turf, label max rate, rotation) plus the
  // ordinance blackout — the search is not a way around the plan.
  const planWide = plan ? planBlocksOf(plan) : [];
  const unselectedBase = planned ? null : unselectedBaseBlock(plan?.plan, product);
  const productBlocks = plan?.plan
    ? [
      ...(unselectedBase ? [unselectedBase] : []),
      ...productBlocksUnderPlan(plan, product),
      ...(await (deps.evaluateApprovals || evaluateWaveGuardManagerApprovals)(dbh, {
        customerId: svc.customer_id,
        service: svc,
        plan: plan.plan,
        products: [{ productId: product.id, name: product.name, rate: ratePer1000, rateUnit }],
        serviceDate: etCalendarDayOf(svc.scheduled_date || now),
        // strict: the engine's own reads (catalog, rotation, turf profile)
        // throw instead of reading as "nothing to block" — a failed safety
        // lookup warns beside the dose.
        strict: true,
      }).catch((err) => { logger.warn(`[job-card] approval check failed: ${err.message}`); return { blocks: [APPROVALS_UNAVAILABLE] }; })).blocks.map((b) => ({ code: b.code || null, message: clean(b.message, 200) })),
    ]
    : [];
  const planBlocks = [...planWide, ...productBlocks];
  const tankMixable = isTankMixable(product);
  // The same spray check as a card product, at the same forecast.
  const coords = propertyCoords(svc.latitude, svc.longitude);
  const { isToday, hourly } = await forecastAt({ coords, scheduledDate: etCalendarDayOf(svc.scheduled_date || now), now, deps });
  // Limits are judged from the appointment start, as on the card.
  let sprayCheck;
  if (!isToday) {
    sprayCheck = { verdict: 'unknown', reason: 'Judged on the visit day' };
  } else if (!coords) {
    sprayCheck = { verdict: 'unknown', reason: 'No property pin on file — no forecast' };
  } else {
    const labelSources = await checkReviewedWeatherSources([product]);
    // The Waves rule of the services whose lines name the product, as on the card: a lawn plan's
    // product is the visit's, and so is a product no line names.
    const services = planned || !owners.length ? [{ name: svc.service_type, serviceKey: svc.service_key || null }, ...owners] : owners;
    const rainRules = rainRulesFor([product], () => services);
    const sprayVerdict = buildSprayCheck({ products: [product], hourly, labelSources, rainRules, now: serviceDayInstant(etCalendarDayOf(svc.scheduled_date || now), now, svc.window_start) }).verdicts[0];
    sprayCheck = { verdict: sprayVerdict.verdict, reason: sprayVerdict.reason, ...(sprayVerdict.level ? { level: sprayVerdict.level } : {}), ...(sprayVerdict.action ? { action: sprayVerdict.action } : {}) };
  }
  // Owner 2026-11-26: "EVERYTHING SHOULD ONLY BE WARNED, NEVER BLOCKED FROM USING, FOR NOW." Every reason that used to
  // withhold the dose is now a warning beside it, in the old guard order; the amount is always worked out. Only a
  // dose with no number to show (no carrier, no rate, no tank volume) comes back with `amount: null` and buildMixAmount's
  // own reason, and the warnings still ride with it.
  // No tank amount EXISTS for a product that is not a tank mix (a granular is spread by area) or for an area add-on (its dose is the
  // card's rate over the area sold, never a tank amount off the catalog default): that is not a withhold, so the warning stands
  // with no number. The booked add-on's own rate (governedRate, per 1,000 sq ft) shows beside it, never the catalog default.
  const governedRate = protocolLine?.governedRate || null;
  const directDoseOnly = isDirectDoseOnlyLine(protocolLine);
  const noTankAmount = !tankMixable || Boolean(protocolLine?.governed) || directDoseOnly;
  // Two services, two rates: one amount for each, named by service, never one headline from the first (owner 2026-11-26). Each row is
  // worked out by the same function as the single dose (perGallonDose), so its coverage and rig comparison cannot drift from it.
  const serviceRows = noTankAmount || !protocolLine?.conflictLines ? [] : conflictAmounts(protocolLine.conflictLines, labelPerGallon, volume, rigCtx, product.name);
  // The dose mode is chosen once; the amount, its own warnings and the response shape all follow from it.
  const doseMode = noTankAmount ? 'none' : (serviceRows.some((row) => row.amount != null) ? 'byService' : 'single');
  // Each service's own conditions ("if needed", target, restriction) by name. They ride with the dose even when no row has a number
  // of its own (two services that differ only in conditions, both on the catalog dose): the conditions are never lost.
  const serviceWarnings = serviceRows.flatMap((row) => row.warnings.map((w) => `${row.service}: ${w}`));
  const { mix, warnings: doseWarnings } = {
    none: () => noTankDoseResult(protocolLine, governedRate, rateUnit, rigCtx, product.name),
    byService: () => ({
      mix: { amount: null, unit: perGallon?.unit || rateUnit || null, gallons: volume, ratePerGallon: null, reason: 'Each service on this visit has its own amount, see below', serviceAmounts: serviceRows.map(({ warnings: _w, ...row }) => row) },
      warnings: serviceWarnings,
    }),
    single: () => {
      const baseCarrier = rowCarrier > 0 ? rowCarrier : (tank.calibrated ? tank.carrierGalPer1000 : null);
      const effectiveCarrier = minCarrier ? (baseCarrier > 0 ? Math.max(baseCarrier, minCarrier) : minCarrier) : baseCarrier;
      const dose = perGallon ? perGallonDose({ band: perGallon, volume, lineCarrier, tankOverrides: lineBand ? protocolLine?.tankOverrides : [], ...rigCtx }) : buildMixAmount({ ratePer1000, rateUnit, carrierGalPer1000: effectiveCarrier, gallons: volume });
      // At another spray volume the tank covers the rig's own area, and the card's volume would cover another: both are said, neither read as the other's.
      const coverage = dose.labelCoversSqft ? `${rigCtx.rigName} sprays ${fmtGal(dose.rigSprayGalPer1000)} gal per 1,000 sq ft, so this tank covers ${dose.coversSqft.toLocaleString('en-US')} sq ft. At the card's ${fmtGal(dose.sprayVolumeGalPer1000)} gal per 1,000 sq ft the same tank would cover ${dose.labelCoversSqft.toLocaleString('en-US')} sq ft` : null;
      return {
        mix: { ...dose, ratePerGallon: dose.amount != null && !dose.tankTableOverride ? perGallon : null },
        warnings: [tankTableOverrideNote(dose), ...singleDoseWarnings({ lineCarrier, coverage, perGallon, protocolLine, rigCtx, serviceWarnings, productName: product.name })].filter(Boolean),
      };
    },
  }[doseMode]();
  const warnings = [...mixWarnings({ svc, protocolLine, treatment, primaryIsLawn, lawnAddon, planWide, productBlocks, product, tankMixable, sprayCheck, labelPerGallon, governedRows }), ...pestDoseWarnings(planned), ...doseWarnings];
  const packSizes = await loadPackSizes(dbh, [product.id]);
  return withGrassHold({
    productId: product.id,
    name: product.name,
    // The known per-1,000 sq ft rate shows unless a protocol requires a direct dose (e.g. Merit 2F plant-size soil drench, where a catalog turf area rate is a different use).
    ratePer1000: displayRatePer1000(governedRate, ratePer1000, directDoseOnly),
    governedRates: governedRows.map(({ warnings: _w, ...row }) => row),
    rateSource: governedRate ? 'governed' : (planned ? 'plan' : (lineBand ? 'protocol' : 'catalog')),
    // A protocol-only dilution (no catalog per-gallon band) is not verified by the catalog row's label check.
    rateVerified: Boolean(product.label_verified_at) && !lineOnlyBand,
    tankMixable,
    sprayCheck,
    context: protocolLine ? { line: protocolLine.addon, conditional: !protocolLine.selected } : { line: null },
    ...mix,
    // Every group repeat this product would make (Headway can repeat FRAC 3 and FRAC 11), shown beside the amount.
    rotationWarnings: productBlocks.filter(isRotationWarning).map((block) => clean(block.message, 200)).filter(Boolean),
    // Every other check that used to withhold the dose (owner 2026-11-26), in guard order. The client shows each
    // beside the amount.
    warnings, useNotes: useNotesOf({ warnings, doseWarnings, protocolLine, planBlocks }),
    planBlocks,
    tank,
    // The rig the amount was computed for, so the section labels the dose
    // from the answer, not its own list snapshot (Codex #4134 r1 P2).
    rig: pickedRig,
    order: packSizes ? orderFor(product, packSizes[product.id], null, { includePricing }) : null,
  }, { onLawn: primaryIsLawn, visit: { serviceId, customerId: svc.customer_id }, dbh });
}

// The spray volume (gal per 1,000 sq ft) a card's own label rate is stated over, or null when the band is not the card's.
const lineCarrierOf = (band, line) => (band && (line?.labelUse || line?.statedVolume) && Number(line.carrier) > 0 ? Number(line.carrier) : null);
// Compare carrier rates at database precision (3 decimals) while keeping full precision for coverage math.
const carriersDiffer = (a, b) => Boolean(a && b && Math.abs(roundDbPrecision(a) - roundDbPrecision(b)) > 1e-9);

// The warning when the picked or assigned rig sprays another volume than the card's rate holds at. No tolerance beyond
// DB calibration precision: the card's volume is the one volume at which the mix is the label amount.
function rigVolumeWarning({ lineCarrier, rigCarrier, rigName, rigGalPer1000 }) {
  if (!carriersDiffer(rigCarrier, lineCarrier)) return null;
  return `The card's rate is for ${fmtGal(lineCarrier)} gal per 1,000 sq ft. ${rigName} sprays ${fmtGal(rigGalPer1000)}: the same mix would put down ${roundDbPrecision(rigCarrier) > roundDbPrecision(lineCarrier) ? 'more' : 'less'} than the label amount. Use a sprayer at the card's volume`;
}

// One per-gallon dose: the amount, the area the tank covers at the CARD's volume, and, when the rig sprays another volume, the area the
// rig's tank really covers as a separate figure (coversSqft is the rig's, labelCoversSqft the card volume's, neither read as the other's).
// The single dose and each conflicting service's row both come through here.
function perGallonDose({ band, volume, lineCarrier, rigCarrier, tankOverrides = [] }) {
  const dose = applyTankTableOverride(buildPerGallonAmount(band, volume, lineCarrier), { band, volume, tankOverrides });
  const off = carriersDiffer(rigCarrier, lineCarrier);
  if (!off || dose.coversSqft == null) return dose;
  return { ...dose, labelCoversSqft: dose.coversSqft, coversSqft: Math.round((Number(volume) / rigCarrier) * 1000), rigSprayGalPer1000: rigCarrier };
}

const TANK_TABLE_RE = /\b(\d+(?:\.\d+)?)\s*gal(?:lon)?s?\s+tank\s*:\s*(\d+(?:\.\d+)?)\s*(fl\s*oz|oz|g|ml|lb|lbs)\b/ig;
const TANK_TABLE_CLAUSE_RE = /(?:^|[.;]\s*)\d+(?:\.\d+)?\s*gal(?:lon)?s?\s+tank\s*:\s*\d+(?:\.\d+)?\s*(?:fl\s*oz|oz|g|ml|lb|lbs)(?:\s*\([^)]*\))?\.?/ig;

function stripTankTableClauses(text) {
  return String(text || '')
    .replace(TANK_TABLE_CLAUSE_RE, '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.;]+|[\s;]+$/g, '')
    .trim();
}

function tankTableOverrides(text) {
  const overrides = [];
  const str = String(text || '');
  TANK_TABLE_RE.lastIndex = 0;
  let m;
  while ((m = TANK_TABLE_RE.exec(str)) !== null) {
    const gallons = Number(m[1]);
    const amount = Number(m[2]);
    if (gallons > 0 && amount > 0) overrides.push({ gallons, amount, unit: normRateUnit(m[3]) });
  }
  return overrides;
}

function applyTankTableOverride(dose, { band, volume, tankOverrides }) {
  const gal = Number(volume);
  if (!dose || dose.amount == null || !Array.isArray(tankOverrides) || !tankOverrides.length || !(gal > 0)) return dose;
  const bandUnit = normRateUnit(band?.unit || dose.unit);
  const exact = tankOverrides.find((o) => Math.abs(o.gallons - gal) < 1e-6 && o.unit === bandUnit);
  return exact ? { ...dose, amount: Math.round(exact.amount * 10000) / 10000, amountMax: null, basis: 'tank_table', tankTableOverride: true } : dose;
}

function tankTableOverrideNote(dose) {
  if (!dose?.tankTableOverride) return null;
  return `Label tank table: ${dose.amount} ${String(dose.unit || '').replace('_', ' ')} for a ${dose.gallons} gal tank (replaces the per-gallon rate for this fill)`;
}

// Reuse the tank calculator's carrier-volume and one-spray area-cap checks for every
// procedure mix row (including Tree & Shrub fieldGuide.mixRates) when an appointment names an assigned sprayer rig.
const SQFT_PER_ACRE = 43560;
const SPRAY_VOL_SPEC_RE = /(?:(\b(?:at\s+least|at\s+most|no\s+more\s+than|up\s+to|min(?:imum)?|max(?:imum)?|about|approx(?:\.|imately)?|around)(?:\s+of)?\s+|~\s*)|(?<![\d.]))(\d+(?:\.\d+)?)\s*(?:(?:finished|mixed|diluted)\s+)?gal(?:lon)?s?\s+(?:of\s+(?:mix|water|finished\s+spray|spray)\s+)?(?:per|for)\s+(?:(\d+(?:,\d+)?)\s*sq\.?\s*ft|(acre)\b)/ig;
const COVERAGE_SQFT_PER_GAL_RE = /(?:(\b(?:at\s+least|at\s+most|no\s+more\s+than|up\s+to|min(?:imum)?|max(?:imum)?|about|approx(?:\.|imately)?|around)(?:\s+of)?\s+|~\s*)|(?<![\d.]))(\d+(?:,\d+)?(?:\.\d+)?)\s*sq\.?\s*ft\.?\s+per\s+(?:(\d+(?:\.\d+)?)\s*)?(?:(?:finished|mixed|diluted)\s+)?gal(?:lon)?s?\b/ig;
const CONC_QUAL_BEFORE_RE = /\bat\s+(\d+(?:\.\d+)?)\s*(fl\s*oz|oz|g|ml|lb|lbs)\s+per\s+(\d+(?:,\d+)?)\s*gal(?:lon)?s?\s*,\s*$/i;
const MAX_VOL_QUAL_RE = /^(?:at\s+most|no\s+more\s+than|up\s+to|max(?:imum)?)(?:\s+of)?$/i;
const MIN_VOL_QUAL_RE = /^(?:at\s+least|min(?:imum)?)(?:\s+of)?$/i;
const APPROX_VOL_QUAL_RE = /^(?:about|approx(?:\.|imately)?|around|~)$/i;
const roundDbPrecision = (v) => Math.round(Number(v) * 1000) / 1000;
const SPRAYER_KEY_ALIASES = { bg: 'bg_1_gal', flowzone: 'flowzone_4_gal', mist_blower: 'mist_blower_3_7_gal', rig: 'rig_100_gal' };
const normalizeSprayerKey = (key) => SPRAYER_KEY_ALIASES[key] || key;

function planProtocolDefaultCarrier(plan) {
  const defaultCarrier = Number(plan?.protocol?.structured?.window?.defaultCarrierGalPer1000 || 0);
  if (defaultCarrier > 0) return defaultCarrier;
  if (plan?.mixCalculator?.carrierSource === 'rig') return null;
  return plan?.mixCalculator?.carrierGalPer1000 ?? null;
}

function procedureCalibrationTank(calibrations, rig, technicianId, fallbackCarrierGalPer1000 = null, serviceLine = null) {
  const found = rigRows(calibrations, rig);
  const matched = onShrubProtocol(serviceLine) ? found.map(onShrubs) : found;
  // Unless an explicit calibrationId is pinned, only shared calibrations or the assigned
  // technician's own calibration may dose the visit — never another technician's output.
  const viewerScoped = rig?.calibrationId
    ? matched
    : matched.filter((row) => !row.technician_id || (technicianId && String(row.technician_id) === String(technicianId)));
  const hasExplicitRig = Boolean(rig?.equipmentSystemId || rig?.calibrationId);
  const scoped = hasExplicitRig ? viewerScoped : scopeCalibrationsForServiceLine(viewerScoped, serviceLine);
  return tankFromCalibrations(scoped, fallbackCarrierGalPer1000);
}

async function loadCalibrationSystemId(dbh, calibrationId, activeRigs = []) {
  const fromActive = activeRigs.find((r) => String(r.id) === String(calibrationId));
  if (fromActive?.equipment_system_id) return fromActive.equipment_system_id;
  const row = await dbh('equipment_calibrations').where({ id: calibrationId }).first('equipment_system_id').catch(() => null);
  return row?.equipment_system_id || null;
}

async function resolveAssignedSystemId(dbh, assigned, activeRigs = []) {
  if (assigned?.equipmentSystemId) return assigned.equipmentSystemId;
  if (!assigned?.calibrationId) return null;
  return loadCalibrationSystemId(dbh, assigned.calibrationId, activeRigs);
}

function resolveDilutionBands(product, { ratePer1000, plannedRate, protocolLine }) {
  const catalogPerGallon = perGallonRate(product);
  const labelPerGallon = ratePer1000 == null ? catalogPerGallon : null;
  const hasExplicitDilution = Boolean(
    protocolLine?.explicitDilution || protocolLine?.conflictLines?.some((line) => line.explicitDilution),
  );
  const dilutionLabel = labelPerGallon || (!plannedRate && hasExplicitDilution ? catalogPerGallon : null);
  const protocolPerGallon = protocolBand(dilutionLabel, protocolLine);
  const lineOnlyBand = !dilutionLabel && !plannedRate && protocolLine?.rate && protocolLine.explicitDilution ? protocolLine.rate : null;
  const lineBand = protocolPerGallon || lineOnlyBand;
  return { dilutionLabel, lineOnlyBand, lineBand, perGallon: lineBand || dilutionLabel };
}

async function resolveMixTank(dbh, allRigs, { pickedRig, equipmentSystemId, technicianId, svc, fallback }) {
  const assigned = rigAssignment(svc);
  const serviceLine = detectServiceLine(svc.service_type);
  const rigs = onShrubProtocol(serviceLine) ? allRigs.map(onShrubs) : allRigs;
  if (!pickedRig) {
    return procedureCalibrationTank(rigs, assigned, svc.technician_id || null, fallback, serviceLine);
  }
  const assignedSystem = assigned.equipmentSystemId
    || (assigned.calibrationId ? await loadCalibrationSystemId(dbh, assigned.calibrationId, rigs) : null);
  if (assigned.calibrationId && (!assignedSystem || String(equipmentSystemId) === String(assignedSystem))) {
    return tankFromCalibrations(rigRows(rigs, { equipmentSystemId, calibrationId: assigned.calibrationId }), fallback);
  }
  const effectiveTechId = technicianId || svc.technician_id || null;
  return tankFromCalibrations(viewerRows(rigRows(rigs, { equipmentSystemId }), effectiveTechId), fallback);
}

function concQualifierBefore(str, index) {
  const m = CONC_QUAL_BEFORE_RE.exec(str.slice(0, index));
  if (!m) return null;
  const amount = Number(m[1]);
  const perGal = Number(String(m[3]).replace(/,/g, ''));
  if (!(amount > 0) || !(perGal > 0)) return null;
  const unitText = m[2].replace(/\s+/g, ' ').toLowerCase();
  return { perGal: amount / perGal, unit: normRateUnit(unitText), label: `${amount} ${unitText} per ${perGal} gal` };
}

function recordSprayVolumeSpec(out, per1000, qual, { reciprocal = false, concQual = null } = {}) {
  const isMax = MAX_VOL_QUAL_RE.test(qual);
  const isMin = MIN_VOL_QUAL_RE.test(qual);
  if ((isMax && !reciprocal) || (isMin && reciprocal)) {
    if (out.max == null || per1000 < out.max) {
      out.max = per1000;
      out.maxAtRate = concQual;
    }
  } else if ((isMin && !reciprocal) || (isMax && reciprocal)) out.min = out.min == null ? per1000 : Math.max(out.min, per1000);
  else if (APPROX_VOL_QUAL_RE.test(qual)) out.approx = out.approx ?? per1000;
  else if (out.exact == null) out.exact = per1000;
}

function parseSprayVolumeSpecs(text) {
  const out = { exact: null, min: null, max: null, maxAtRate: null, approx: null };
  const str = String(text || '');
  SPRAY_VOL_SPEC_RE.lastIndex = 0;
  let m;
  while ((m = SPRAY_VOL_SPEC_RE.exec(str)) !== null) {
    const gal = Number(m[2]);
    const sqft = m[4] ? SQFT_PER_ACRE : Number(String(m[3]).replace(/,/g, ''));
    if (gal > 0 && sqft > 0) recordSprayVolumeSpec(out, (gal * 1000) / sqft, String(m[1] || '').trim(), { concQual: concQualifierBefore(str, m.index) });
  }
  COVERAGE_SQFT_PER_GAL_RE.lastIndex = 0;
  while ((m = COVERAGE_SQFT_PER_GAL_RE.exec(str)) !== null) {
    const sqft = Number(String(m[2]).replace(/,/g, ''));
    const gal = m[3] ? Number(m[3]) : 1;
    if (gal > 0 && sqft > 0) recordSprayVolumeSpec(out, (gal * 1000) / sqft, String(m[1] || '').trim(), { reciprocal: true, concQual: concQualifierBefore(str, m.index) });
  }
  return out;
}

function sprayVolumeBoundsForRows(mixRows, line) {
  const specs = { exact: line?.labelCarrierGalPer1000 ? Number(line.labelCarrierGalPer1000) : null, min: null, max: null, maxAtRate: null };
  const texts = [
    ...(mixRows || []).map((row) => row?.sprayVolume),
    line?.raw,
    ...(mixRows || []).map((row) => row?.limit),
  ];
  for (const text of texts) {
    const parsed = parseSprayVolumeSpecs(text);
    if (specs.exact == null && parsed.exact != null) specs.exact = parsed.exact;
    if (parsed.min != null) specs.min = specs.min == null ? parsed.min : Math.max(specs.min, parsed.min);
    if (parsed.max != null && (specs.max == null || parsed.max < specs.max)) {
      specs.max = parsed.max;
      specs.maxAtRate = parsed.maxAtRate || null;
    }
  }
  return specs;
}

function areaCapForRows(mixRows, line) {
  for (const row of mixRows || []) {
    const cap = areaCapOf(row?.limit);
    if (cap.areaCap) return cap;
  }
  return areaCapOf(line?.raw);
}

function maxCarrierExceeded({ max, maxAtRate, band, rigCarrier }) {
  if (!max) return false;
  if (maxAtRate && band) {
    const convHi = convertRateUnit(band.hi, band.unit, maxAtRate.unit);
    if (convHi != null) return convHi * roundDbPrecision(rigCarrier) > maxAtRate.perGal * max + 1e-6;
  }
  return roundDbPrecision(rigCarrier) > roundDbPrecision(max) + 1e-9;
}

function rigVolumeBoundWarnings({ min, max, maxAtRate = null, band = null, rigCarrier, rigName, rigGalPer1000 }) {
  const warnings = [];
  if (maxCarrierExceeded({ max, maxAtRate, band, rigCarrier })) {
    warnings.push(maxAtRate
      ? `${rigName} sprays ${fmtGal(rigGalPer1000)} gal per 1,000 sq ft, above the label maximum of ${fmtGal(max)} gal per 1,000 sq ft at ${maxAtRate.label}. Use a lower rate or less water per 1,000 sq ft`
      : `${rigName} sprays ${fmtGal(rigGalPer1000)} gal per 1,000 sq ft, above the label maximum of ${fmtGal(max)} gal per 1,000 sq ft. Use less water per 1,000 sq ft`);
  }
  if (min && roundDbPrecision(rigCarrier) < roundDbPrecision(min) - 1e-9) {
    warnings.push(`${rigName} sprays ${fmtGal(rigGalPer1000)} gal per 1,000 sq ft, below the label minimum of ${fmtGal(min)} gal per 1,000 sq ft. Use more water per 1,000 sq ft`);
  }
  return warnings;
}

function displayRatePer1000(governedRate, ratePer1000, directDoseOnly) {
  if (governedRate) return governedRate.ratePer1000;
  if (directDoseOnly || ratePer1000 == null) return null;
  return Number(ratePer1000);
}

function mixRigSystem({ equipmentSystemId, assigned, systems, rigs }) {
  const sysId = equipmentSystemId || assigned?.equipmentSystemId || null;
  const fromSystems = sysId ? (systems || []).find((s) => String(s.id) === String(sysId)) : null;
  if (fromSystems) return fromSystems;
  const lookup = equipmentSystemId ? { equipmentSystemId } : assigned;
  if (!lookup?.equipmentSystemId && !lookup?.calibrationId) return null;
  const matched = rigRows(rigs || [], lookup)[0];
  if (!matched) return null;
  return { id: matched.equipment_system_id, name: matched.system_name || null, system_type: matched.system_type || null, tank_capacity_gal: matched.tank_capacity_gal };
}

const FIELD_GUIDE_SPRAYER_EQUIPMENT = { bg: 'bg_1_gal', flowzone: 'flowzone_4_gal', soil: 'flowzone_4_gal', rig: 'rig_100_gal' };

function fieldGuideAllowedSprayers(row, fieldGuide) {
  if (!fieldGuide?.products || !row?.product) return null;
  const prod = Object.values(fieldGuide.products).find((p) => p?.name === row.product);
  const mapped = [...new Set((prod?.equipment || []).map((k) => FIELD_GUIDE_SPRAYER_EQUIPMENT[k]).filter(Boolean))];
  return mapped.length ? mapped : null;
}

function rowAllowedSprayers(row, fieldGuide = null) {
  if (Array.isArray(row?.allowedSprayers) && row.allowedSprayers.length) {
    return row.allowedSprayers.map(normalizeSprayerKey);
  }
  return fieldGuideAllowedSprayers(row, fieldGuide);
}

function allowedSprayersOf(mixRows, fieldGuide = null) {
  const lists = (mixRows || [])
    .map((row) => rowAllowedSprayers(row, fieldGuide))
    .filter((list) => Array.isArray(list) && list.length);
  if (!lists.length) return null;
  return lists.reduce((acc, list) => acc.filter((key) => list.includes(key)));
}

function disallowedSprayerWarning(allowedSprayers, rigCtx, productName) {
  if (!rigCtx?.rigKey || !Array.isArray(allowedSprayers) || !allowedSprayers.length) return null;
  if (allowedSprayers.map(normalizeSprayerKey).includes(rigCtx.rigKey)) return null;
  return `${rigCtx.rigName} is not allowed for ${productName}.`;
}

function buildMixRigCtx({ pickedRig, rigSys = null, svc, tank }) {
  const assigned = rigAssignment(svc);
  const namedRig = Boolean(pickedRig || assigned.equipmentSystemId || assigned.calibrationId);
  const rigCarrier = namedRig && tank.source === 'rig' && Number(tank.carrierGalPer1000) > 0 ? Number(tank.carrierGalPer1000) : null;
  const rigName = pickedRig?.name || rigSys?.name || tank.systemName || 'This rig';
  const rigKey = namedRig ? rigSprayerKey(tank, rigSys, rigName) : null;
  return {
    namedRig,
    rigCarrier,
    rigKey,
    uncalibratedReason: namedRig && !rigCarrier ? (tank.reason || 'No sprayer calibration on file') : null,
    rigName,
    rigGalPer1000: tank.carrierGalPer1000,
  };
}

// On the pest band the named sprayer puts down what its own test there says, not its general calibration. Two services that mix the
// product differently keep the general one.
function rigCtxOnPestBand(rigCtx, line, rigSys) {
  const { pestBand, conflictLines } = line || {};
  if (!pestBand?.equipmentSystemId || conflictLines || String(pestBand.equipmentSystemId) !== String(rigSys?.id)) return rigCtx;
  return { ...rigCtx, rigCarrier: pestBand.galPer1000, rigGalPer1000: pestBand.galPer1000, uncalibratedReason: null };
}

function uncalibratedRigBoundWarning({ lineCarrier, line, rigCtx }) {
  if (!rigCtx?.uncalibratedReason) return null;
  if (!(lineCarrier || line?.minCarrier || line?.maxCarrier || line?.areaCap)) return null;
  return `${rigCtx.uncalibratedReason} — verify ${rigCtx.rigName} output against this product's spray volume or area limit.`;
}

function rigLineVolumeWarnings({ lineCarrier, line, band, rigCtx }) {
  const uncalWarn = uncalibratedRigBoundWarning({ lineCarrier, line, rigCtx });
  if (uncalWarn) return [uncalWarn];
  const capWarn = areaCapWarning({ band, line, ...rigCtx });
  return [
    rigVolumeWarning({ lineCarrier, ...rigCtx }),
    capWarn,
    ...(rigCtx.rigCarrier ? rigVolumeBoundWarnings({ min: line?.minCarrier, max: capWarn ? null : line?.maxCarrier, maxAtRate: capWarn ? null : line?.maxAtRate, band, ...rigCtx }) : []),
  ].filter(Boolean);
}

function protocolSprayVolumeFallback(line, lineCarrier) {
  if (lineCarrier || !line?.exactSprayVolume) return null;
  const covered = line.conditional ? String(line.useText || '').toLowerCase() : '';
  if (covered && covered.includes(line.exactSprayVolume.toLowerCase())) return null;
  return `Protocol spray volume: ${line.exactSprayVolume}`;
}

function singleDoseWarnings({ lineCarrier, coverage, perGallon, protocolLine, rigCtx, serviceWarnings, productName }) {
  const disallowed = disallowedSprayerWarning(protocolLine?.allowedSprayers, rigCtx, productName);
  const uncalWarn = uncalibratedRigBoundWarning({ lineCarrier, line: protocolLine, rigCtx });
  const capWarn = uncalWarn ? null : areaCapWarning({ band: perGallon, line: protocolLine, ...rigCtx });
  const boundWarnings = !uncalWarn && rigCtx.rigCarrier
    ? rigVolumeBoundWarnings({ min: protocolLine?.minCarrier, max: capWarn ? null : protocolLine?.maxCarrier, maxAtRate: capWarn ? null : protocolLine?.maxAtRate, band: perGallon, ...rigCtx })
    : [];
  const labelWarnings = !protocolLine?.conflictLines && Array.isArray(protocolLine?.rowLabelWarnings) ? protocolLine.rowLabelWarnings : [];
  const useNotes = Array.isArray(protocolLine?.doseUseNotes) ? protocolLine.doseUseNotes : [];
  const fallbackVol = protocolSprayVolumeFallback(protocolLine, lineCarrier);
  return [disallowed, ...labelWarnings, fallbackVol, uncalWarn, rigVolumeWarning({ lineCarrier, ...rigCtx }), coverage, capWarn, ...boundWarnings, ...useNotes, ...serviceWarnings].filter(Boolean);
}

function statedLabelVolume(raw) {
  const labelVol = /\bat the label volume of (\d+(?:\.\d+)?)\s*gal\b/i.exec(String(raw || ''));
  return labelVol && Number(labelVol[1]) > 0 ? Number(labelVol[1]) : null;
}

function entryMixRateRows(entry) {
  const proc = entry?.procedure || entry;
  return [
    ...(Array.isArray(proc?.mixRates) ? proc.mixRates : []),
    ...(Array.isArray(proc?.fieldGuide?.mixRates) ? proc.fieldGuide.mixRates : []),
  ];
}

function mapProcedureMixRates(entry, mapper) {
  const proc = entry?.procedure || entry;
  if (Array.isArray(proc?.mixRates)) proc.mixRates = proc.mixRates.map(mapper);
  if (Array.isArray(proc?.fieldGuide?.mixRates)) proc.fieldGuide.mixRates = proc.fieldGuide.mixRates.map(mapper);
}

function fieldGuideCatalogRow(product, matchingMixRows, catalog, products) {
  if (matchingMixRows.length) {
    const matchedId = matchingMixRows.find((mr) => mr.productId)?.productId;
    if (!matchedId) return null;
    return (catalog || []).find((p) => String(p.id) === String(matchedId)) || null;
  }
  const name = product.name.startsWith('TriTek') ? 'TriTek Spray Oil Emulsion (OMRI)' : product.name;
  return resolveCatalogProductForName(name, catalog, { exactOnly: true })
    || fieldGuideLineProduct(name, products);
}

function attachFieldGuideWarnings(procedures, { blocks, catalog, products, sprayCheck, labelSources }) {
  for (const currentProcedure of procedures) {
    if (!currentProcedure?.fieldGuide) continue;
    const mixRows = Array.isArray(currentProcedure.fieldGuide.mixRates) ? currentProcedure.fieldGuide.mixRates : [];
    for (const product of Object.values(currentProcedure.fieldGuide.products)) {
      if (!product.mix) continue;
      const matchingMixRows = mixRows.filter((mr) => mr.product === product.name);
      const row = fieldGuideCatalogRow(product, matchingMixRows, catalog, products);
      const verdict = row ? sprayCheck.verdicts.find(item => String(item.productId) === String(row.id)) : undefined;
      const baseWarning = fieldGuideMixWarning({ blocks, row, verdict, labelSource: row ? labelSources[row.id] : null });
      const rowWarnings = matchingMixRows
        .flatMap((mr) => [mr.labelWarning, ...(Array.isArray(mr.calibrationWarnings) ? mr.calibrationWarnings : [])]);
      const rawParts = [baseWarning, ...rowWarnings].filter(Boolean);
      const parts = rawParts.filter(
        (s, i) => !rawParts.some((other, j) => j !== i && (other === s ? j < i : other.includes(s))),
      );
      if (parts.length) product.mixWarning = parts.join(' · ');
    }
  }
}

const RIG_SPRAYER_MATCHERS = [
  { key: 'rig_100_gal', type: 'tank', minCap: 50, re: /\brig\b|truck|skid|100\s*gal|110\s*gal/ },
  { key: 'mist_blower_3_7_gal', type: 'mist_blower', re: /mist\s*blower|mister\s*duster|invatech/ },
  { key: 'bg_1_gal', maxCap: 2, re: /b\s*&?\s*g|hand\s*pump|\b1\s*gal/ },
  { key: 'flowzone_4_gal', type: 'backpack', minCap: 3, re: /flowzone|backpack|\b4\s*gal/ },
];

function rigSprayerKey(tank, assignedSys, rigName) {
  const type = String(assignedSys?.system_type || '').toLowerCase();
  const name = String(assignedSys?.name || rigName || '').toLowerCase();
  const cap = Number(assignedSys?.tank_capacity_gal ?? tank?.tankCapacityGal ?? 0);
  const hit = RIG_SPRAYER_MATCHERS.find((m) => (m.type && type === m.type) || (m.minCap && cap >= m.minCap) || (m.maxCap && cap > 0 && cap <= m.maxCap) || m.re.test(name));
  return hit ? hit.key : null;
}

function rigAppliesToMixRow(row, rigKey) {
  if (!rigKey) return true;
  const sprayers = Array.isArray(row.sprayers) ? row.sprayers.map(normalizeSprayerKey) : [];
  if (!sprayers.length || sprayers.includes(rigKey)) return true;
  return rigKey === 'rig_100_gal' && /100\s*gal/i.test(String(row.sprayVolume || ''));
}

function mixRowCarrierAndBand(row, line) {
  const { exact: lineCarrier, min: minCarrier, max: maxCarrier, maxAtRate } = sprayVolumeBoundsForRows([row], line);
  const lo = Number(row.perGallon?.amount || 0);
  const hi = Math.max(lo, Number(row.perGallon?.amountMax || 0));
  const band = lo > 0 && row.perGallon?.unit ? { lo, hi, unit: String(row.perGallon.unit) } : null;
  const capLine = areaCapForRows([row], line);
  return { lineCarrier, minCarrier, maxCarrier, maxAtRate, band, capLine };
}

function calibrationWarningsForMixRow(row, lines, { tank, rigCtx, rigKey, fieldGuide = null }) {
  const disallowed = disallowedSprayerWarning(rowAllowedSprayers(row, fieldGuide), { ...rigCtx, rigKey }, row.product);
  if (disallowed) return [disallowed];
  if (!rigAppliesToMixRow(row, rigKey)) return [];
  const line = row.productId ? lines.find((l) => String(l.product?.id) === String(row.productId)) : null;
  const { lineCarrier, minCarrier, maxCarrier, maxAtRate, band, capLine } = mixRowCarrierAndBand(row, line);
  if (!rigCtx.rigCarrier) {
    return lineCarrier || minCarrier || maxCarrier || capLine.areaCap
      ? [`${tank.reason || 'No sprayer calibration on file'} — verify ${rigCtx.rigName} output against this row's spray volume or area limit.`]
      : [];
  }
  return rigLineVolumeWarnings({ lineCarrier, line: { ...capLine, minCarrier, maxCarrier, maxAtRate }, band, rigCtx });
}

function attachMixCalibrationWarnings(entries, tank, rig, systems = []) {
  const hasNamedRig = Boolean(rig && (rig.equipmentSystemId || rig.calibrationId));
  if (!hasNamedRig || !tank) return;
  const assignedSys = rig.equipmentSystemId ? systems.find((s) => String(s.id) === String(rig.equipmentSystemId)) : null;
  const rigCarrier = tank.source === 'rig' && tank.carrierGalPer1000 > 0 ? Number(tank.carrierGalPer1000) : null;
  const rigName = tank.systemName || assignedSys?.name || 'Assigned sprayer';
  const rigCtx = { rigCarrier, rigName, rigGalPer1000: rigCarrier || tank.carrierGalPer1000 };
  const rigKey = rigSprayerKey(tank, assignedSys, rigName);
  for (const entry of entries) {
    const fieldGuide = entry?.procedure?.fieldGuide || null;
    mapProcedureMixRates(entry, (row) => {
      const warnings = calibrationWarningsForMixRow(row, entry?.lines || [], { tank, rigCtx, rigKey, fieldGuide });
      return warnings.length ? { ...row, calibrationWarnings: warnings } : row;
    });
  }
}

// The pest band rows of the visit and its add-ons at the sprayer's tested output, for the card and the Tank search alike.
async function applyPestBand(entries, visit, dbh) {
  const band = await bandForRows(entries.flatMap(entryMixRateRows), visit, dbh);
  for (const entry of entries) mapProcedureMixRates(entry, (row) => bandMixRow(row, band));
  return band;
}

async function withTestedPestBand(entries, facts, dbh) {
  await applyPestBand(entries, { id: facts.serviceId, technician_id: facts.technicianId, assigned_equipment_system_id: facts.rig?.equipmentSystemId }, dbh);
  return entries;
}

function mergeSprayCheckProducts(lineProducts, entries, catalog) {
  const byId = new Map([...lineProducts].map((p) => [String(p.id), p]));
  const catalogById = new Map((catalog || []).map((p) => [String(p.id), p]));
  for (const entry of entries) {
    for (const row of entryMixRateRows(entry)) {
      const id = row.productId ? String(row.productId) : null;
      if (id && !byId.has(id) && catalogById.has(id)) byId.set(id, catalogById.get(id));
    }
  }
  return [...byId.values()];
}

function isConditionalMixRow(row) {
  return CONDITIONAL_MIX_ROW_RE.test([row?.condition, row?.where, row?.limit].filter(Boolean).join('; '));
}

function entryForLine(line, entries) {
  return entries.find((entry) => (line.source ? entry.isAddon && entry.name === line.source : !entry.isAddon)) || null;
}

function reconcileMixRowLines(lines, entries) {
  return lines.map((line) => {
    if (line.selected === false || !line.product?.id) return line;
    const entry = entryForLine(line, entries);
    const rows = entryMixRateRows(entry).filter((row) => String(row.productId) === String(line.product.id));
    if (!rows.length || !rows.every(isConditionalMixRow)) return line;
    return { ...line, selected: false, role: 'conditional' };
  });
}

function requiredMixRateLines(entries, catalog) {
  const catalogById = new Map(catalog.map((p) => [String(p.id), p]));
  const out = [];
  for (const entry of entries) {
    const entryLineIds = new Set((entry.lines || []).map((l) => String(l.product.id)));
    for (const row of entryMixRateRows(entry)) {
      const id = row.productId ? String(row.productId) : null;
      // The tree & shrub month guide's "If you find" products belong on the card too, as "if needed" lines.
      const ifSeen = isConditionalMixRow(row);
      if (!id || entryLineIds.has(id) || (ifSeen && !entry.procedure?.fieldGuide)) continue;
      const product = catalogById.get(id);
      if (!product) continue;
      entryLineIds.add(id);
      const detail = [row.product, row.where, row.sprayVolume, row.limit].filter(Boolean).join(' — ');
      out.push({ product, role: ifSeen ? 'conditional' : 'base', selected: !ifSeen, raw: detail || row.product || '', ...(entry.isAddon ? { source: entry.name } : {}) });
    }
  }
  return out;
}

function sprayServicesForProduct(product, lines, entries, facts) {
  const pid = String(product.id);
  const fromLines = lines.filter((l) => String(l.product.id) === pid).map((l) => lineService(l, facts));
  const fromEntries = entries
    .filter((entry) => entryMixRateRows(entry).some((row) => String(row.productId) === pid))
    .map((entry) => ({ name: entry.name, serviceKey: entry.serviceKey || null }));
  const combined = [...fromLines, ...fromEntries];
  if (!combined.length) return [{ name: facts.serviceType, serviceKey: facts.serviceKey || null }];
  const seen = new Set();
  return combined.filter((svc) => {
    const key = typeof svc === 'string' ? `s:${svc}` : `o:${svc.name}|${svc.serviceKey || ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function attachMixSprayVerdicts(entries, verdicts) {
  const byId = new Map((verdicts || []).map((v) => [String(v.productId), v]));
  for (const entry of entries) {
    mapProcedureMixRates(entry, (row) => {
      const v = row.productId ? byId.get(String(row.productId)) : null;
      return v ? {
        ...row,
        sprayCheck: {
          verdict: v.verdict,
          reason: v.reason,
          ...(v.level ? { level: v.level } : {}),
          ...(v.action ? { action: v.action } : {}),
        },
      } : row;
    });
  }
}

// One service's own conditions: "if needed", the target and restriction it covers (the line's own words), a label hold.
const lineConditions = (line) => [
  line.conditional && `Listed as "if needed" on ${line.name} — confirm the call before mixing`,
  line.conditional && line.useText && `Applies to: ${line.useText}`,
  line.labelHold,
].filter(Boolean);

// Every service's conditions by service name, whether or not a tank amount can be worked out (a granular or an area add-on has no
// tank dose, but each service's target and restriction still ride beside it).
function conditionWarnings(protocolLine) {
  return (protocolLine?.conflictLines || []).flatMap((line) => lineConditions(line).map((w) => `${line.name}: ${w}`));
}

// The amount for each service that names the product at its own rate (owner 2026-11-26). A service whose rate passes the label
// check uses it; one that does not ("see its card") falls back to the label band, so each row still has a number when one exists.
function conflictAmounts(conflictLines, labelPerGallon, volume, rigCtx, productName = null) {
  return conflictLines.map((line) => {
    const protocolBandOfLine = protocolBand(labelPerGallon, line);
    // The band actually used, tracked as the single dose does: the card's own, else the line's own dilution when the catalog has no
    // per-gallon band, else the label band.
    const band = protocolBandOfLine || (!labelPerGallon && line.explicitDilution && line.rate ? line.rate : null);
    const used = band || labelPerGallon;
    const lineCarrier = lineCarrierOf(band, line);
    // The row's own conditions ride with it whether or not a number can be worked out for it.
    const warning = [
      disallowedSprayerWarning(line.allowedSprayers, rigCtx, productName),
      ...lineConditions(line),
      ...(line.rowLabelWarnings || []),
      protocolSprayVolumeFallback(line, lineCarrier),
      ...rigLineVolumeWarnings({ lineCarrier, line, band: used, rigCtx }),
      ...(line.doseUseNotes || []),
    ].filter(Boolean);
    const cond = line.conditional ? { conditional: true } : {};
    if (!used || line.directDoseOnly) {
      return { service: line.name, amount: null, unit: null, fromCard: false, warnings: line.directDoseOnly ? [directDoseReason(line), ...warning] : warning, ...cond };
    }
    const dose = perGallonDose({ band: used, volume, lineCarrier, rigCarrier: rigCtx.rigCarrier, tankOverrides: band ? line.tankOverrides : [] });
    const { amount, amountMax, unit, sprayVolumeGalPer1000, coversSqft, labelCoversSqft, rigSprayGalPer1000, basis, tankTableOverride } = dose;
    return {
      service: line.name, amount, amountMax: amountMax ?? null, unit,
      ...(tankTableOverride ? { ratePerGallon: null, basis, tankTableOverride: true } : { ratePerGallon: used }),
      fromCard: Boolean(band),
      ...(sprayVolumeGalPer1000 ? { sprayVolumeGalPer1000, coversSqft } : {}),
      ...(labelCoversSqft ? { labelCoversSqft, rigSprayGalPer1000 } : {}),
      ...cond,
      warnings: [tankTableOverrideNote(dose), ...warning].filter(Boolean),
    };
  });
}

// The checks that used to withhold a searched product's dose, in the old guard order, as warning text (owner 2026-11-26:
// warned, never blocked). A chemical-group repeat is not here: it rides as rotationWarnings (owner 2026-10-09).
const AREA_ADDON_NO_TANK = 'Area add-on — apply the label rate on the card over the area sold; no tank amount';
const DIRECT_DOSE_NO_TANK = 'No tank amount — follow the protocol dose below';
const PLANT_SIZE_DOSE_NO_TANK = 'Dose by plant size — follow the protocol dose below; no tank amount';
const PLANT_SIZE_DOSE_RE = /\b(?:per inch of trunk|per foot of (?:shrub )?height|per plant|per palm)\b/i;
const NOT_TANK_MIX = 'Not a tank mix — apply as labeled';

// Of a searched product's warnings, the ones that say how to mix it, what it is for, the weather, or that the plan is not there: they show with product warnings
// off too (client ProductWarnings.jsx). A row's label mismatch does not.
function useNotesOf({ warnings, doseWarnings, protocolLine, planBlocks }) {
  const label = [...(protocolLine?.rowLabelWarnings || []), ...(protocolLine?.conflictLines || []).flatMap((line) => (line.rowLabelWarnings || []).map((text) => `${line.name}: ${text}`))];
  const plan = planBlocks.filter(({ code, message }) => PLAN_PROBLEMS.includes(code) || /could not be read/i.test(message)).flatMap(({ message }) => [clean(message, 160), clean(message, 200)]);
  return warnings.filter((text) => [NOT_TANK_MIX, AREA_ADDON_NO_TANK, bandWarning(protocolLine?.pestBand), ...plan].includes(text)
    || /^(Spray check: |Applies to: |Listed as "if needed"|No treatment protocol for this visit)|the lawn plan's checks did not run$/.test(text) || (doseWarnings.includes(text) && !label.includes(text)));
}

function directDoseReason(protocolLine) {
  const notes = [
    ...(Array.isArray(protocolLine?.doseUseNotes) ? protocolLine.doseUseNotes : []),
    ...((protocolLine?.conflictLines || []).flatMap((line) => line.doseUseNotes || [])),
  ].join(' ');
  return PLANT_SIZE_DOSE_RE.test(notes) ? PLANT_SIZE_DOSE_NO_TANK : DIRECT_DOSE_NO_TANK;
}

function isDirectDoseOnlyLine(protocolLine) {
  if (!protocolLine) return false;
  return protocolLine.conflictLines?.length
    ? protocolLine.conflictLines.every((line) => line.directDoseOnly)
    : Boolean(protocolLine.directDoseOnly);
}

function noTankSprayerWarnings(protocolLine, rigCtx, productName) {
  if (protocolLine?.conflictLines?.length) {
    return protocolLine.conflictLines.map((line) => {
      const warn = disallowedSprayerWarning(line.allowedSprayers, rigCtx, productName);
      return warn ? `${line.name}: ${warn}` : null;
    }).filter(Boolean);
  }
  const warn = disallowedSprayerWarning(protocolLine?.allowedSprayers, rigCtx, productName);
  return warn ? [warn] : [];
}

function noTankUseNotes(protocolLine) {
  if (protocolLine?.conflictLines?.length) {
    return protocolLine.conflictLines.flatMap((line) => (line.doseUseNotes || []).map((w) => `${line.name}: ${w}`));
  }
  return Array.isArray(protocolLine?.doseUseNotes) ? protocolLine.doseUseNotes : [];
}

function noTankDoseResult(protocolLine, governedRate, rateUnit, rigCtx = null, productName = null) {
  const reason = protocolLine?.governed ? AREA_ADDON_NO_TANK : (isDirectDoseOnlyLine(protocolLine) ? directDoseReason(protocolLine) : NOT_TANK_MIX);
  const labelWarnings = !protocolLine?.conflictLines && Array.isArray(protocolLine?.rowLabelWarnings) ? protocolLine.rowLabelWarnings : [];
  return {
    mix: { amount: null, unit: governedRate?.rateUnit || rateUnit || null, ratePerGallon: null, reason },
    warnings: [...noTankSprayerWarnings(protocolLine, rigCtx, productName), ...conditionWarnings(protocolLine), ...labelWarnings, ...noTankUseNotes(protocolLine)],
  };
}
function mixWarnings(c) {
  const { protocolLine, productBlocks, product, sprayCheck } = c;
  const lineFacts = protocolLine || {};
  const otherBlocks = productBlocks.filter((block) => !isRotationWarning(block)).map((block) => clean(block.message, 160));
  return [
    // The visit's catalog identity is not a treatment (inspection, assessment, the specialty grab-bag) and no booked
    // add-on's protocol names the product.
    [!c.treatment && !protocolLine, `No treatment protocol for this visit (${c.svc.service_category || 'no catalog identity'})`],
    // A booked lawn add-on has no plan on this visit: the lawn plan's turf, ordinance, stress and approval guards do not apply.
    [!protocolLine && !c.primaryIsLawn && Boolean(c.lawnAddon), `${c.lawnAddon} has no plan on this visit — the lawn plan's checks did not run`],
    // Each plan finding by its own words, so the search says why THIS dose needs review (owner 2026-11-26).
    ...c.planWide.map((block) => [Boolean(block?.message), clean(block?.message, 200)]),
    ...otherBlocks.map((message) => [Boolean(message), message]),
    [Boolean(lineFacts.labelHold), lineFacts.labelHold],
    // The Crosscheck mix was lowered for the sprayer's tested output, or its tests could not be read.
    [true, bandWarning(lineFacts.pestBand)],
    // An area add-on dose follows the treated area sold: this tank amount is the catalog rate, not the sold-area rate.
    [Boolean(lineFacts.governed), AREA_ADDON_NO_TANK],
    // The booked rate's own words (its carrier instruction) and its grass restriction (owner 2026-11-26: warned, never blocked).
    ...c.governedRows.flatMap((row) => row.warnings.map((text) => [true, `${lineFacts.governed ? '' : `${row.service}: `}${text}`])),
    [lineFacts.selected === false, `Listed as "if needed" on ${lineFacts.addon || "this visit's protocol"} — confirm the call before mixing`],
    // The target and restriction the "if needed" rate covers, in the line's own words (rates and prices stripped).
    [lineFacts.selected === false && Boolean(lineFacts.useText), `Applies to: ${lineFacts.useText}`],
    [!c.tankMixable, NOT_TANK_MIX],
    [!product.label_verified_at, 'Label rate not yet verified'],
    [sprayCheck.verdict === 'hold', `Spray check: ${sprayCheck.reason}`],
    // Two services on this visit name the product at different rates: the warning names each rate.
    [Boolean(lineFacts.conflictLines), lineFacts.conflictLines ? conflictText(product, c.labelPerGallon, lineFacts.conflictLines) : null],
  ].filter(([applies, text]) => applies && text).map(([, text]) => text);
}

// The visit's own program for the tank search: null = no treatment (no card), undefined = no category (its name decides).
// A categoryless misting-system visit (legacy/manual, no catalog row) is a non-treatment: null, never undefined (unknown
// treatment), so the mix path never doses a searched product. So is a visit with no category whose name and key no rule
// claims (the matcher's no_protocol: a bare "Barrier Treatment"): it has no card.
function primaryProgramKey(svc, protocols) {
  const identity = { serviceKey: svc.service_key, name: svc.service_type };
  if (isMistingDesignConsultation(identity) || isMistingSystemServiceUnconfigured(identity)) return null;
  // A booked Waves Assessment (key lawn_inspection) is a walk with no product: no treatment line under any name or category.
  if (svc.service_key === 'lawn_inspection') return null;
  if (!svc.service_category) {
    // A lawn name ("Fertilization", "Weed Control") keeps the lawn plan, as the card does (detectServiceLine): the matcher has
    // no lawn rule, so its no-card answer is for other names only. A stepsOnly card (wildlife refer-out, mud dauber, web sweep)
    // has no chemical treatment line either.
    if (detectServiceLine(svc.service_type) === 'lawn') return undefined;
    const matched = matchServiceProtocol(protocols, svc.service_type, { serviceKey: svc.service_key });
    return (matched.reason === 'no_protocol' || matched.matchedVisit?.stepsOnly) ? null : undefined;
  }
  return addonProgramKey(svc.service_category, svc.service_type, protocols, svc.service_key);
}

/**
 * The non-lawn protocol line that names this product — the primary visit's
 * (by catalog identity, name for a legacy row: resolveVisitProducts' rule)
 * or an add-on's — if any. The product is matched the way the card matched
 * it (the full catalog against that program's visit, then the id); `addon` is the add-on's
 * name (null for the primary line) and `selected` says whether the line is
 * booked work or the visit's "if needed" (a selected line anywhere wins
 * over a conditional one) and `rate` the line's own per-gallon band when it
 * states one; `line` is null when no non-lawn protocol names the product. `treatment` is the primary line's own eligibility (false
 * for an inspection / assessment / specialty grab-bag identity) and
 * `primaryIsLawn` whether the lawn plan governs it; `lawnAddon` names a
 * booked lawn add-on, which has no plan on this visit.
 */
function mixRowRate(row) {
  const lo = Number(row?.perGallon?.amount || 0);
  if (!(lo > 0) || !row?.perGallon?.unit) return null;
  const hi = Number(row.perGallon.amountMax > lo ? row.perGallon.amountMax : lo);
  return { lo, hi, unit: normRateUnit(row.perGallon.unit) };
}

const CONDITIONAL_MIX_ROW_RE = /\b(?:if you find|if needed|if found|only when|only where|live finds? only|top up where|bugs found)\b/i;

function syntheticHitFromMixRow(row, baseHit = null) {
  const r = row || {};
  const base = baseHit || {};
  const declaredRate = mixRowRate(r);
  const condText = [r.condition, r.where, r.limit].filter(Boolean).join('; ');
  const conditional = CONDITIONAL_MIX_ROW_RE.test(condText) || base.selected === false;
  const sprayVol = stripTankTableClauses(r.sprayVolume);
  const raw = [...new Set(
    [r.condition, r.where, sprayVol, r.limit, base.raw].map((p) => String(p || '').trim()).filter(Boolean),
  )].join('; ');
  const hit = { raw, selected: !conditional };
  if (declaredRate && !base.labelRateRefused) hit.declaredRate = declaredRate;
  if (base.labelRateRefused) hit.labelRateRefused = true;
  if (base.labelHold) hit.labelHold = base.labelHold;
  if (base.governed) hit.governed = base.governed;
  return hit;
}

function directDoseNotes(directRows) {
  return (directRows || []).map((row) => {
    const label = row.where ? `${row.where}: ` : 'Direct dose: ';
    const detail = [row.dose, row.note, row.limit ? `(${row.limit})` : null].filter(Boolean).join(' ');
    return detail ? `${label}${detail}` : null;
  }).filter(Boolean);
}

function exactSprayVolumeOf(mixRows) {
  for (const row of mixRows || []) {
    const text = String(row?.sprayVolume || '').trim();
    if (text && parseSprayVolumeSpecs(text).exact) return text;
  }
  return null;
}

function unrepresentedSprayVolume(row) {
  const text = stripTankTableClauses(row?.sprayVolume);
  if (!text) return null;
  return parseSprayVolumeSpecs(text).exact ? null : text;
}

function mixedMethodUseNotes(tankRow, directRows) {
  if (!tankRow || !directRows.length) return [];
  const sprayVol = unrepresentedSprayVolume(tankRow);
  const notes = [
    tankRow.condition ? `Condition: ${tankRow.condition}` : null,
    tankRow.where ? `Tank amount is for: ${tankRow.where}` : null,
    sprayVol ? `Spray volume: ${sprayVol}` : null,
    tankRow.limit ? `Tank limit: ${tankRow.limit}` : null,
  ].filter(Boolean);
  return [...notes, ...directDoseNotes(directRows)];
}

function mixRowRestrictionNotes(row, hit) {
  if (!row) return [];
  const covered = hit?.selected === false ? String(hit.raw || '').toLowerCase() : '';
  const parts = [row.condition, row.where, unrepresentedSprayVolume(row), row.limit]
    .map((part) => String(part || '').trim())
    .filter((part) => part && (!covered || !covered.includes(part.toLowerCase())));
  return parts.length ? [`Protocol use: ${parts.join(' — ')}`] : [];
}

function mergedServiceUseNotes(hits) {
  const seen = new Set();
  const notes = [];
  for (const h of hits) {
    for (const note of h.doseUseNotes || []) {
      const text = `${h.c.name}: ${note}`;
      if (!seen.has(text)) {
        seen.add(text);
        notes.push(text);
      }
    }
  }
  return notes;
}

function sharedServiceLineExtras(decisive, hasConflict) {
  if (hasConflict || decisive.length < 2) return {};
  const notes = mergedServiceUseNotes(decisive);
  return notes.length ? { doseUseNotes: notes } : {};
}

function candidateDoseUseNotes(row, hit, directRows, directDoseOnly) {
  if (directDoseOnly) return directDoseNotes(directRows);
  if (row && directRows.length) return mixedMethodUseNotes(row, directRows);
  return mixRowRestrictionNotes(row, hit);
}

function rowLabelWarningsOf(mixRows) {
  return [...new Set(
    (mixRows || [])
      .map((row) => row?.labelWarning)
      .filter((w) => w && w !== 'Label rate not yet verified'),
  )];
}

function expandedMixRowLabel(serviceName, row, relevant) {
  const duplicateWhere = Boolean(row.where) && relevant.filter((r) => r.where === row.where).length > 1;
  if (!duplicateWhere && row.where) return `${serviceName} — ${row.where}`;
  const detail = [row.product, row.condition || row.where].filter(Boolean).join(' · ');
  return detail ? `${serviceName} — ${detail}` : serviceName;
}

function expandedMixRowHit(c, row, hit, relevant, directRows, directDoseOnly, fieldGuide = null) {
  const synth = syntheticHitFromMixRow(row, hit);
  return {
    c: { ...c, name: expandedMixRowLabel(c.name, row, relevant) },
    hit: synth,
    mixRows: [row],
    fieldGuide,
    doseUseNotes: candidateDoseUseNotes(row, synth, directRows, directDoseOnly),
    directDoseOnly,
    useSpecific: true,
  };
}

function mergeSingleMixRowHit(hit, row) {
  if (!hit) return syntheticHitFromMixRow(row);
  if (!row || hit.selected === false || !isConditionalMixRow(row)) return hit;
  const parts = [row.condition, row.where, stripTankTableClauses(row.sprayVolume), row.limit, hit.raw]
    .map((p) => String(p || '').trim())
    .filter(Boolean);
  return { ...hit, selected: false, raw: [...new Set(parts)].join('; ') };
}

function lineRowExtras(rows, specs, doseUseNotes, directDoseOnly, fieldGuide = null) {
  const tankOverrides = rows.flatMap((row) => tankTableOverrides(row?.sprayVolume));
  const rowLabelWarnings = rowLabelWarningsOf(rows);
  const exactSprayVolume = exactSprayVolumeOf(rows);
  const allowedSprayers = allowedSprayersOf(rows, fieldGuide);
  return {
    ...(specs.min ? { minCarrier: specs.min } : {}),
    ...(specs.max ? { maxCarrier: specs.max, ...(specs.maxAtRate ? { maxAtRate: specs.maxAtRate } : {}) } : {}),
    ...(tankOverrides.length ? { tankOverrides } : {}),
    ...(rowLabelWarnings.length ? { rowLabelWarnings } : {}),
    ...(exactSprayVolume ? { exactSprayVolume } : {}),
    ...(allowedSprayers ? { allowedSprayers } : {}),
    ...(doseUseNotes.length ? { doseUseNotes } : {}),
    ...(directDoseOnly ? { directDoseOnly: true } : {}),
  };
}

function candidateProtocolHits(c, resolved, product) {
  const pid = String(product.id);
  const hit = resolved.lines.find((l) => String(l.product.id) === pid) || null;
  const mixRows = entryMixRateRows(resolved).filter((row) => String(row.productId) === pid);
  if (!hit && !mixRows.length) return [];
  const fieldGuide = resolved?.procedure?.fieldGuide || null;
  const tankRows = mixRows.filter((row) => Boolean(row?.perGallon));
  const directRows = mixRows.filter((row) => !row?.perGallon && Boolean(row?.dose));
  const directDoseOnly = !tankRows.length && directRows.length > 0;
  const relevant = tankRows.length ? tankRows : mixRows;
  if (relevant.length > 1) {
    return relevant.map((row) => expandedMixRowHit(c, row, hit, relevant, directRows, directDoseOnly, fieldGuide));
  }
  const singleRow = relevant[0] || null;
  const effectiveHit = mergeSingleMixRowHit(hit, singleRow);
  const doseUseNotes = candidateDoseUseNotes(singleRow, effectiveHit, directRows, directDoseOnly);
  return [{ c, hit: effectiveHit, mixRows: singleRow ? [singleRow] : [], fieldGuide, doseUseNotes, directDoseOnly }];
}

function protocolHitRate(h) {
  if (h.hit.labelRateRefused) return { rate: null, declared: false };
  if (h.hit.declaredRate) return { rate: h.hit.declaredRate, declared: true };
  const fromRow = h.mixRows.length === 1 ? mixRowRate(h.mixRows[0]) : null;
  if (fromRow) return { rate: fromRow, declared: true };
  if (h.useSpecific) return { rate: null, declared: false };
  const fromRaw = lineRate(h.hit.raw, h.hit.selected === false);
  return { rate: fromRaw, declared: false };
}

async function protocolLineForProduct(dbh, serviceId, svc, product, scheduledDate, deps = {}, pickedSystemId) {
  const protocols = deps.protocols || require('../config/protocols.json');
  const cardKey = await bookedCardKey(dbh, { ...svc, id: serviceId }, svc.service_key);
  const primaryKey = primaryProgramKey({ ...svc, service_key: cardKey }, protocols);
  const treatment = primaryKey !== null;
  const primaryIsLawn = treatment && (primaryKey === undefined ? detectServiceLine(svc.service_type) === 'lawn' : primaryKey === 'lawn');
  const addons = (await loadAddons(dbh, serviceId))
    .map((a) => ({ addon: a.name, name: a.name, programKey: addonProgramKey(a.category, a.name, protocols, a.serviceKey), serviceKey: a.serviceKey, scope: a.areaAddOnScope || null }));
  // A lawn add-on has no plan of its own on this visit (the plan engine keys
  // on the appointment's service type) — the search must not dose lawn
  // products off the catalog past the plan's guards.
  const lawnAddon = addons.find((a) => a.programKey === 'lawn')?.addon || null;
  const found = (line, owners = []) => ({ line, treatment, primaryIsLawn, lawnAddon, owners });
  // The card's own follow-up rule (loadJobCardFacts): a booked follow-up, or a later visit of a package booked up front.
  const isFollowup = svc.followup_source_service_id != null || await isLaterPackageVisit(dbh, { ...svc, id: serviceId }, { protocols: deps.protocols });
  const candidates = [
    ...(primaryKey !== null && !primaryIsLawn ? [{ addon: null, name: svc.service_type, programKey: primaryKey || null, serviceKey: cardKey, isFollowup, scope: soldScopeOf(svc.area_addon_scope) }] : []),
    ...addons.filter((a) => a.programKey && a.programKey !== 'lawn'),
  ];
  if (!candidates.length) return found(null);
  // The lines resolve against the full catalog, exactly as on the card: a
  // one-product catalog would let a reverse-alias / first-two-word match
  // accept the wrong formulation ("Headway G" for Headway) and skip the
  // lawn plan on that false line.
  const { catalog } = await stockOnTruck(svc.technician_id, await loadCatalog(dbh), { dbh, deps });
  // Every candidate whose lines name the product owns its rain rule (`owners`); the
  // first selected line governs the dose, else the first "if needed" one.
  const resolvedLines = candidates.map((c) => resolveProtocolLines(c.name, scheduledDate, protocols, catalog, { programKey: c.programKey || null, serviceKey: c.serviceKey || null, isFollowup: c.isFollowup === true }));
  const pestBand = await applyPestBand(resolvedLines, { ...svc, id: serviceId, picked_system_id: pickedSystemId }, dbh);
  const candidateMatches = candidates.map((c, i) => ({ c, entries: candidateProtocolHits(c, resolvedLines[i], product) }));
  const owners = candidateMatches.filter(({ entries }) => entries.length).map(({ c }) => ({ name: c.name, serviceKey: c.serviceKey || null }));
  const hits = candidateMatches.flatMap(({ entries }) => entries);
  const selectedHits = hits.filter(({ hit }) => hit.selected !== false);
  const rateOf = (h) => protocolHitRate(h).rate;
  // The spray volume a line states for its own rate: a label-use card's carrier, the protocol text's "at the label volume of N gal",
  // or the exact volume from the specific mix row / line prose.
  const statedVolumeOf = (hit, mixRows = [], useSpecific = false) => (useSpecific ? null : statedLabelVolume(hit.raw))
    || sprayVolumeBoundsForRows(mixRows, useSpecific ? null : hit).exact;
  const boundsOf = (h) => {
    const boundLine = h.useSpecific ? null : h.hit;
    const specs = sprayVolumeBoundsForRows(h.mixRows, boundLine);
    const { areaCap = null } = areaCapForRows(h.mixRows, boundLine);
    const tankOverrides = (h.mixRows || []).flatMap((row) => tankTableOverrides(row?.sprayVolume));
    const allowedSprayers = allowedSprayersOf(h.mixRows, h.fieldGuide);
    return { min: specs.min, max: specs.max, maxAtRate: specs.maxAtRate || null, areaCap, tankOverrides, allowedSprayers };
  };
  // Only a card that states its own tank rate (a label rate, or a declared tankRatePerGallon such as Antapex 20 g beside 10 g) can disagree: another product's lines keep the first card's rate
  // narrowed by the label band, as before.
  const conflictLinesOf = (list) => (servicesConflict(list, { rateOf, statedVolumeOf, boundsOf }) ? { conflictLines: list.map((h) => ({ name: h.c.name, ...lineOf(h) })) } : {});
  const lineOf = (h) => {
    const { hit, mixRows: rows, doseUseNotes, fieldGuide = null } = h;
    const boundLine = h.useSpecific ? null : hit;
    const specs = sprayVolumeBoundsForRows(rows, boundLine);
    const stated = (boundLine && statedLabelVolume(boundLine.raw)) || specs.exact;
    const { rate, declared } = protocolHitRate(h);
    const carrierField = hit.labelCarrierGalPer1000 ? { carrier: hit.labelCarrierGalPer1000 } : (stated ? { carrier: stated, statedVolume: true } : {});
    return {
      rate, declared, labelUse: Boolean(hit.labelUseRate), conditional: hit.selected === false,
      // The line itself states a per-gallon dilution ("6-8 fl oz/100 gal"), not a percentage read off a product name ("6% Fe").
      explicitDilution: rows.some((row) => row?.perGallon) || (Boolean(boundLine) && lineRateIsDilution(hit.raw, hit.selected === false)),
      // The line's own per-area limit for one spray (Acelepryn: no more than 0.37 fl oz per 1,000 sq ft), checked against the rig's volume.
      ...areaCapForRows(rows, boundLine),
      ...lineRowExtras(rows, specs, doseUseNotes, h.directDoseOnly, fieldGuide),
      ...(hit.labelHold ? { labelHold: hit.labelHold } : {}),
      ...(hit.selected === false ? { useText: clean(stripPriceTokensFromText(String(hit.raw || '')).replace(/\s+/g, ' ').trim(), 2000) } : {}),
      ...carrierField,
      pestBand: bandOfRows(rows, pestBand),
    };
  };
  if (!hits.length) return found(null, owners);
  // Group the hits once. A chemical area add-on's dose is its booked rate over the area sold, not a tank amount, so its hits stay out of
  // the tank lines and ride as governedRows under their service names (a Tree & Shrub visit's own Snapshot beside a Bed Pre-Emergent
  // add-on keeps its tank amount). The tank lines that decide the amount are chosen once: the selected ones, else the "if needed" ones
  // (marked for confirmation), else, when every line is an area add-on, the hits themselves (a governed dose).
  const tankLines = hits.filter((h) => !h.hit.governed);
  const usable = tankLines.filter((h) => h.hit.selected !== false);
  const optional = tankLines.filter((h) => h.hit.selected === false);
  const decisive = [usable, optional, hits].find((list) => list.length);
  const [lead] = decisive;
  const governedRows = selectedHits.filter((h) => h.hit.governed).map((h) => ({ service: h.c.name, ...governedRateOf(h.hit.governed, h.c.scope) })).filter((row) => row.ratePer1000);
  // Two booked services can select the same product at different rates (a home cockroach visit with Tekko Pro at its label's
  // 2 fl oz per gallon, plus a flea add-on at 0.66 in the shared tank). The request names only the product, so no one rate is the
  // right one: the dose carries a warning. Each service's line goes along (conflictLines), with an "if needed" line of the same product
  // on another booked service as a row of its own, so the warning and the amounts can name each service.
  const ratesDisagree = conflictLinesOf(decisive === usable ? [...usable, ...optional] : decisive);
  // A hold on any selected service's line holds the dose: the request names only the product, so another service's rate
  // (the mosquito card's 1 fl oz per gallon beside a held flea add-on) must not stand in for it.
  const held = [...selectedHits, lead].find((h) => h.hit.labelHold)?.hit.labelHold;
  const governed = Boolean(lead.hit.governed);
  return found({ addon: lead.c.addon, selected: lead.hit.selected !== false, ...lineOf(lead), ...sharedServiceLineExtras(decisive, Boolean(ratesDisagree.conflictLines)), governed, ...(governed ? { governedRate: governedRows[0] } : {}), governedRows, ...(held ? { labelHold: held } : {}), ...ratesDisagree }, owners);
}

// The booked add-on's own rate (protocols.json area_addon labelFacts: per 1,000 sq ft, in its unit) for a governed line, with the
// label's own wording (its carrier instruction) and the grass restriction against the sold scope (owner 2026-11-26: a warning).
const governedRateOf = (governed, scope) => (Number(governed?.ratePer1000) > 0 && governed.rateUnit
  ? {
    ratePer1000: Number(governed.ratePer1000), rateUnit: String(governed.rateUnit), text: governed.rate ? clean(governed.rate, 240) : null,
    // The label's own area basis, yearly limit and safety line ride beside the rate, as on the card.
    area: governed.area ? clean(governed.area, 200) : null, limit: governed.limit ? clean(governed.limit, 300) : null, safety: governed.safety ? clean(governed.safety, 300) : null,
    warnings: [governedGrassWarning(governed, scope)].filter(Boolean),
  } : {});

// The per-gallon band the matched card line gives the mix, or null (the label band stands). A rate read from the line's text is clipped
// to the label band. A rate the card DECLARES governs when its unit is compatible with the label's and not above the label band's top: a card may mix
// weaker than the label (the flea growth regulator shares a tank sprayed at a higher volume), never stronger.
function protocolBand(label, protocolLine) {
  if (!label || !protocolLine?.rate) return null;
  if (!protocolLine.declared) return narrowBand(label, protocolLine.rate);
  // The label's own rate for this card's pest stands in for the catalog band only on the same unit (see declaredTankRate).
  if (protocolLine.labelUse) {
    return String(label.unit).toLowerCase() === String(protocolLine.rate.unit).toLowerCase() ? protocolLine.rate : null;
  }
  const convHi = convertRateUnit(protocolLine.rate.hi, protocolLine.rate.unit, label.unit);
  return convHi != null && convHi <= label.hi + 1e-6 ? protocolLine.rate : null;
}

// Whether the services that name one product disagree enough to keep a row each. A rate, a stated spray volume, or a
// selected line beside an "if needed" one, or "if needed" lines with different targets or restrictions, each make a row
// (owner 2026-11-26). Only a card that states its own tank rate or spray volume, or a line with a condition, can disagree:
// other products' lines keep the first card's rate narrowed by the label band. Two services that differ only in their
// conditions (neither states a rate, both fall back to the catalog dose) still keep each condition: a row each.
function servicesConflict(list, { rateOf, statedVolumeOf, boundsOf }) {
  if (list.length < 2) return false;
  const rates = new Set(list.map((h) => JSON.stringify(rateOf(h))));
  const mixed = list.some((h) => h.hit.selected === false) && list.some((h) => h.hit.selected !== false);
  const volumes = new Set(list.map((h) => statedVolumeOf(h.hit, h.mixRows, h.useSpecific) || h.hit.labelCarrierGalPer1000 || 0));
  const boundsDiffer = boundsOf ? new Set(list.map((h) => JSON.stringify(boundsOf(h)))).size > 1 : false;
  // Several "if needed" services that differ in target or restriction keep one row each, even at one concentration.
  const conditionalUses = list.filter((h) => h.hit.selected === false);
  const usesDiffer = conditionalUses.length > 1 && new Set(conditionalUses.map((h) => String(h.hit.raw || '').replace(/\s+/g, ' ').trim())).size > 1;
  const directMixDiffers = list.some((h) => h.directDoseOnly) && list.some((h) => !h.directDoseOnly);
  const conditionsDiffer = mixed || usesDiffer || directMixDiffers;
  const statesRate = list.some((h) => h.hit.labelUseRate || h.hit.declaredRate || rateOf(h));
  return (rates.size > 1 || conditionsDiffer || volumes.size > 1 || boundsDiffer) && (statesRate || conditionsDiffer || boundsDiffer);
}

// The per-area limit a line states for ONE spray ("no more than 0.37 fl oz per 1,000 sq ft in one spray"), or {}.
const AREA_CAP_RE = /\bno more than (\d+(?:\.\d+)?)\s*([a-z]+(?:\s[a-z]+)?)\s*per\s*1,?000\s*sq\.?\s*ft\.?\s*in one (?:spray|application)/i;
const AREA_CAP_AT_MOST_RE = /\b(\d+(?:\.\d+)?)\s*([a-z]+(?:\s[a-z]+)?)\s*per\s*1,?000\s*sq\.?\s*ft\.?\s*at most\b/i;
const AREA_CAP_PER_SPRAY_RE = /\b(\d+(?:\.\d+)?)\s*([a-z]+(?:\s[a-z]+)?)\s+(?:of product\s+)?per\s*1,?000\s*sq\.?\s*ft\.?\s*per\s+(?:spray|application)\b/i;
function areaCapOf(raw) {
  const text = String(raw || '');
  const m = AREA_CAP_RE.exec(text) || AREA_CAP_AT_MOST_RE.exec(text) || AREA_CAP_PER_SPRAY_RE.exec(text);
  return m && Number(m[1]) > 0 ? { areaCap: { amount: Number(m[1]), unit: m[2].toLowerCase() } } : {};
}

// The warning when a per-gallon range, at the rig's own spray volume, would put down more per 1,000 sq ft than the line's
// one-spray label limit (Acelepryn's 2-16 fl oz per 100 gal at 5 gal per 1,000 sq ft is 0.1-0.8 against 0.37). The amount still
// shows (owner 2026-11-26: warned, never blocked). `rigCarrier` is the volume of the picked or assigned rig only (never an unassigned
// calibration or the protocol default). Null with no band, no stated limit, no named rig volume or another unit.
function areaCapWarning({ band, line, rigName, rigCarrier }) {
  const cap = line?.areaCap;
  const carrier = Number(rigCarrier);
  if (!band || !cap || !(carrier > 0)) return null;
  const loPerGal = convertRateUnit(band.lo, band.unit, cap.unit);
  const hiPerGal = convertRateUnit(band.hi, band.unit, cap.unit);
  if (loPerGal == null || hiPerGal == null) return null;
  const round = (v) => Math.round(v * 10000) / 10000;
  const lo = round(loPerGal * carrier);
  const hi = round(hiPerGal * carrier);
  if (!(hi > cap.amount + 1e-9)) return null;
  const unit = String(cap.unit || '').toLowerCase().replace(/[_\s]+/g, ' ').trim();
  return `${rigName || 'This rig'} sprays ${fmtGal(carrier)} gal per 1,000 sq ft, so this range puts down ${lo === hi ? lo : `${lo}-${hi}`} ${unit} per 1,000 sq ft. The label allows no more than ${cap.amount} ${unit} per 1,000 sq ft in one spray. Use a lower rate or less water per 1,000 sq ft`;
}

// What the hold says of a service whose line passes no rate: "see its card" when it states one that fails the label check or is
// refused; otherwise only its condition tells it apart from the other service (its own rows below carry the full condition text).
const noRateText = (line) => (line.directDoseOnly ? 'direct dose (no tank)' : (line.rate || line.declared || line.labelUse ? 'see its card' : (line.conditional ? 'if needed' : 'booked')));

// The hold for a product two services on one visit select at different rates: each service's rate where it passes protocolBand
// against the verified label band (the check a single dose gets), else "see its card".
function conflictText(product, label, conflictLines) {
  if (!conflictLines) return null;
  const rateText = (rate) => `${rate.lo === rate.hi ? rate.lo : `${rate.lo}-${rate.hi}`} ${String(rate.unit).replace('_', ' ')} per gallon`;
  // A label rate is the label amount only at its spray volume, so the volume goes beside the rate.
  const volumeText = (line) => (line.labelUse && Number(line.carrier) > 0 ? ` at ${fmtGal(line.carrier)} gal per 1,000 sq ft` : '');
  const each = conflictLines.map((line) => {
    const band = protocolBand(label, line);
    return `${line.name} ${band ? `${rateText(band)}${volumeText(line)}` : noRateText(line)}`;
  });
  // Each service has its own row below with its amount and conditions ("if needed", target, spray volume).
  return `${product.name} is on more than one service on this visit, each with its own rate or conditions: ${each.join('; ')}`;
}

// The protocol band clipped to the verified label band, converting compatible mass/volume units.
function narrowBand(label, line) {
  const convLo = convertRateUnit(line.lo, line.unit, label.unit);
  const convHi = convertRateUnit(line.hi, line.unit, label.unit);
  if (convLo == null || convHi == null) return null;
  const lo = Math.max(label.lo, convLo);
  const hi = Math.min(label.hi, convHi);
  return lo <= hi + 1e-6 ? { lo, hi, unit: label.unit } : null;
}


// `carrierGalPer1000`: the spray volume a card's label rate is stated over, when it has one. The answer then names it
// (sprayVolumeGalPer1000) and the area the tank covers at that volume, so the amount is tied to a treated area. (A named rig at
// another volume still gets its amount, with a warning from mixForProduct.)
function buildPerGallonAmount(rate, gallons, carrierGalPer1000 = null) {
  const gal = Number(gallons);
  if (!Number.isFinite(gal) || gal <= 0) return { amount: null, unit: rate.unit, reason: 'Pick a tank volume' };
  const round = (v) => Math.round(v * 10000) / 10000;
  const carrier = Number(carrierGalPer1000);
  const bound = carrier > 0 && Number.isFinite(carrier) ? { sprayVolumeGalPer1000: round(carrier), coversSqft: Math.round((gal / carrier) * 1000) } : {};
  return { amount: round(rate.lo * gal), amountMax: rate.hi > rate.lo ? round(rate.hi * gal) : null, unit: rate.unit, gallons: gal, basis: 'per_gallon', ...bound, reason: null };
}

const fmtGal = (value) => String(Math.round(Number(value) * 100) / 100);

// The month guide names products by their short label ("Mainspring GNL",
// "Floramite SC") while the catalog carries the full name ("Mainspring GNL
// Insecticide", "Floramite SC/LS 8 oz"). When the exact lookup misses, reuse
// the row this visit's protocol lines already resolved, but only when exactly
// one of them begins with the guide label. Anything else stays unresolved (and warns).
function fieldGuideLineProduct(name, products) {
  const label = String(name || '').trim().toLowerCase();
  if (!label) return null;
  const byId = new Map();
  for (const product of products || []) {
    const full = String(product?.name || '').toLowerCase();
    if (product?.id == null || !full.startsWith(label)) continue;
    if (full.length > label.length && !/[\s/(,-]/.test(full[label.length])) continue;
    byId.set(product.id, product);
  }
  return byId.size === 1 ? [...byId.values()][0] : null;
}

// The standard order for one product, computed here rather than taken from a
// client: the same container the visit card's "Add to order list" shows (one,
// in the inventory unit). Used to bound a technician's restock request
// (codex #5733 r3). null when the product is unknown or inactive;
// { unavailable: true } when the job card itself would withhold ordering.
async function standardOrderFor(productId, { dbh = db } = {}) {
  const product = await dbh('products_catalog').where({ id: productId })
    .where(function activeProducts() { this.where({ active: true }).orWhereNull('active'); })
    .first('id', 'name', 'inventory_unit', 'rate_unit', 'container_size', 'best_price_amount_cached');
  if (!product) return null;
  const packSizes = await loadPackSizes(dbh, [product.id]);
  // The job card withholds ordering when the pack lookup fails, a verified
  // pack cannot be read or converted, or the product has no unit: so does this.
  const order = packSizes ? orderFor(product, packSizes[product.id], null, { includePricing: false }) : null;
  if (!order || !(order.quantity > 0)) return { name: product.name, unavailable: true };
  return { name: product.name, quantity: order.quantity, unit: order.unit };
}

module.exports = {
  standardOrderFor,
  jobCardEnabled,
  buildJobCard,
  mixForProduct, matchMixRateProduct,
  loadJobCardFacts,
  buildTemplateParagraph,
  paragraphForVisit,
  buildSprayCheck,
  buildMixAmount,
  tankFromCalibrations,
  resolveVisitProducts,
  mergeProductLines,
  resolveVisitLines,
  protocolVisitProductIds,
  plannedVisitUse,
  loadCatalog,
  describeLine,
  BILLING_ONLY_KEYS,
  addonProgramKey,
  procedureOnlySpec,
  noProtocolNote,
  longestDryNeed,
  visitDryNeed,
  isTankMixable,
  normalizeSprayerKey,
  ALTERNATE_ADDRESS_BLOCK,
  _test: { primaryProgramKey, protocolBand, fieldGuideMixWarning, mixingOrderForCards, bermudaMixOrderForCards, lineService, heatSafetyAt, fieldGuideLineProduct, dispatchReadiness, weatherIssue, wavesRainRule, rainRulesFor, accessCodes, petLine, loadRain7d, wateringLine, precautionText, propertyCoords, isTankMixable, scrubKnownCodes, loadLastVisit, loadOpenIssues, loadCallsSince, loadCatalog, linesFromProtocolText, linesFromLineMeta, isConditionalLine, lineRate, orderFor, perGallonRate, serviceDayInstant, seasonalVisit, buildProductCards, rotationNote, awayUntil, loadPackSizes, loadAddons, describeLine, visitPinSql, loadRigCalibrations, loadRigSystems, rigRows, viewerRows, rigOptions, tankFromCalibrations, procedureCalibrationTank, textsWindow, attachMixCalibrationWarnings, mergeSprayCheckProducts, attachMixSprayVerdicts, sprayServicesForProduct },
};
