/**
 * Rain fit for booking (owner 2026-10-06).
 *
 * Outdoor visits (pest exterior, lawn, tree & shrub, mosquito, termite
 * treatment) avoid wet hours; rain-OK visits (WaveGuard assessments and
 * estimates, WDO / termite inspections, rodent and trapping checks,
 * interior-only pest) are steered INTO wet hours, which keeps the dry hours
 * for spray work.
 *
 * "Wet" = the NWS hourly chance of rain is RAIN_PCT or more in any hour from
 * the visit's start through RAIN_AFTER_HOURS after its end (product needs
 * time to dry). Only the next RAIN_DAYS dates count: Florida hourly
 * forecasts past ~3 days are too weak to move a booking.
 *
 * Which services are rain-OK: a service with a catalog identity is rain-OK
 * only when its exact catalog key is on RAIN_OK_KEYS; any other identity is
 * outdoor. The word rules below are only the fallback for a service with no
 * catalog identity (owner 2026-10-08: ten Codex rounds on #6102 each found
 * another name the words sorted wrong).
 *
 * withCatalogKeys reads the catalog.
 */
const logger = require('../logger');
const { rainFreeHoursFor } = require('../service-sensitivity');
const { parseETDateTime, etDateString, etParts } = require('../../utils/datetime-et');
const RAIN_PCT = 60;
const RAIN_AFTER_HOURS = 2;
const RAIN_DAYS = 3;
const LAWN_BOOKING_RAIN_HOURS = 24;
const HOUR_MS = 60 * 60 * 1000;

// ── Word rules: the fallback for a service with no catalog key ──────────
const RAIN_OK = /assess|estimate|inspect|\bwdo\b|wood[- ]?destroy|interior/i;
// Rodent work is rain-OK only as a check: trap checks, monitoring, an
// inspection. Exclusion and remediation (wire mesh, sealing) are outdoor
// jobs (Codex #6102 r2).
const RODENT = /rodent|\brats?\b|\bmice\b|\bmouse\b|trap/i;
const RODENT_CHECK = /check|monitor|inspect/i;
// Words that put a service outside whatever else it says. "Accepted
// estimate" is the placeholder line for a sold quote whose work is unknown
// (admin-customers scheduleLinesFromEstimate): treatment work, not an
// estimate visit (Codex #6102 r4). Treatment words win over an inspection
// word: "Termite Inspection & Spot Treatment" applies product (r8).
const OUTDOOR = /exterior|exclu|mesh|seal|remediat|accepted|treat|liquid|spot|applicat|spray|fumigat|foam/i;

// Interior-only lanes whose catalog names say "treatment" without saying
// "interior" (trace-eligibility.js: bed_bug, german_roach_knockdown,
// Codex #6102 r9). Checked before the treatment words; "exterior" still wins.
// "Cockroach Treatment Service" is inside work too (owner 2026-10-09).
const INDOOR_TREATMENT = /bed ?bugs?|german (cock)?roach|cockroach treatment/i;

function rainOkService(name) {
  if (/exterior/i.test(name)) return false;
  if (INDOOR_TREATMENT.test(name)) return true;
  if (OUTDOOR.test(name)) return false;
  if (RAIN_OK.test(name)) return true;
  return RODENT.test(name) && RODENT_CHECK.test(name);
}

// The complete rain-OK list, by exact catalog key. A lane of the spray-trace
// registry is too coarse for this: its trap lane holds trap checks AND the
// first trap setup, its bait-station lane holds the station check AND the
// install, and a catch-all rodent service reuses the inspection form (Codex
// #6120 r1-r3). So a service is rain-OK only when its own key is here:
// nothing is applied outside and the work does not need dry weather. A test
// checks that none of these keys is a spray lane in the registry.
const RAIN_OK_KEYS = new Set([
  // assessments and inspections
  'waves_assessment', 'waves_assessment_plus', 'new_customer_inspection',
  'wdo_inspection', 'termite_inspection', 'pest_inspection', 'rodent_inspection', 'lawn_inspection',
  // interior-only treatment
  'bed_bug_treatment', 'german_roach', 'german_roach_initial', 'vehicle_german_roach',
  // Cockroach Treatment Service (owner 2026-10-09, after the rain pass
  // flagged two of these visits): inside work. The key also covers the
  // native-roach package sold from the public quote, whose only outside
  // step is perimeter GRANULAR, which rain does not wash away (rain-out.js
  // EFFICACY_EXEMPT_SERVICE treats granular the same way). No liquid goes
  // down outside under this key; the native roach knockdown, a perimeter
  // spray with its own key, stays outdoor.
  'cockroach_control',
  // rodent checks and attic work (not trap setup, exclusion or station install)
  'rodent_bait_quarterly', 'rodent_monitoring',
  'rodent_trapping_followup', 'rodent_trapping_followup_3pack', 'rodent_trap_check_additional',
  'rodent_sanitation_light', 'rodent_sanitation_standard', 'rodent_sanitation_medium', 'rodent_sanitation_heavy',
  // Dead Rodent Removal & Odor Treatment: attic, garage or crawl-space work (owner 2026-10-30: "THIS JOB IS NOT OUTDOORS").
  'rodent_dead_animal_removal',
  // Owner 2026-11-01, after the Nov 1 rain-outs ("wdo, rodent trapping, assesments, all could be done during a
  // rainout"), approving the catalog scan: work that rain does not spoil, so a wet hour can hold it.
  // Rodent and wildlife trapping, trap retainers and bait-station setup (traps in the attic or garage; stations
  // are closed boxes).
  'rodent_trapping', 'rodent_trapping_sanitation', 'rodent_bait_setup',
  'trap_only_retainer_monthly', 'trap_only_retainer_standard', 'trap_only_retainer_plus', 'wildlife_trapping',
  // Termite bait stations: in-ground installs, checks and cartridge swaps.
  'termite_bait', 'termite_installation_setup', 'termite_active_annual', 'termite_active_bait_quarterly',
  'termite_monitoring', 'termite_cartridge_replacement',
  // Trunk injection (reschedule-rules.js tree_injection needs no rain-free hours).
  'palm_injection', 'palm_injection_semiannual',
  // Bora-Care in an attic or crawl space, mud dauber nests scraped under the eaves, misting-system tank refills
  // and nozzle / pump checks.
  'bora_care', 'mud_dauber_removal', 'mosquito_misting_refill', 'mosquito_misting_system',
  // Termite foam into wall voids (owner 2026-11-01: "these can be done in the rain out"). The trace registry
  // still lists foam as a product lane, so it is the one named exception in the test that keeps spray lanes
  // off this list.
  'foam_drill', 'foam_recurring',
]);
// Not a visit's work at all: a billing rider (the registry's lane), or the
// generic appointment whose work is unknown. Left out of the booking's
// verdict. waveguard_initial_setup shares the appointment lane and is an
// onboarding visit with initial treatments, so only this one key is skipped
// (Codex #6120 r2).
const SKIP_KEYS = new Set(['general_appointment']);

// 'ok' | 'outdoor' | 'skip' for one service: { name, serviceKey,
// findingsType } or a bare name. A service with a catalog identity that is
// not on the list is outdoor — every spray lane, setup, install, exclusion,
// and any key added later: an unlisted service keeps a dry hour. Only a
// service with no catalog identity at all takes the word rules.
function rainClassOf(service) {
  const name = String((service && service.name) ?? service ?? '').trim();
  const serviceKey = (service && service.serviceKey) || null;
  const findingsType = (service && service.findingsType) || null;
  if (!serviceKey && !findingsType) return rainOkService(name) ? 'ok' : 'outdoor';
  if (RAIN_OK_KEYS.has(serviceKey)) return 'ok';
  if (SKIP_KEYS.has(serviceKey)) return 'skip';
  const { resolveTraceEligibility } = require('../service-report/trace-eligibility');
  return resolveTraceEligibility({ serviceKey, findingsType }).reason === 'billing_rider' ? 'skip' : 'outdoor';
}

// Day-of spray rain-free tail (hours after visit end) required by the visit's
// outdoor services: uses the shared service-sensitivity classifier (4 h lawn
// spray / lawn re-service, 3 h tree & shrub spray, 2 h pest / mosquito / default).
// Kept explicitly at 4 h for day-of rain-pass, rain-schedule-record, job-card,
// call-booking-rain-flag forecast, and fill-list forecast (owner 2026-12-14).
function rainAfterHoursFor(serviceTypes) {
  const list = (Array.isArray(serviceTypes) ? serviceTypes : [serviceTypes])
    .filter((s) => String((s && s.name) ?? s ?? '').trim());
  let hours = 0;
  for (const svc of list) {
    if (rainClassOf(svc) !== 'outdoor') continue;
    const name = String((svc && svc.name) ?? svc ?? '').trim();
    const serviceKey = (svc && svc.serviceKey) || null;
    hours = Math.max(hours, RAIN_AFTER_HOURS, rainFreeHoursFor(name, serviceKey));
  }
  return hours || RAIN_AFTER_HOURS;
}

// Booking/placement 24-hour lawn rain policy (owner 2026-12-14: "at least 24 hrs
// for all lawn, lawn re-service, and one-time lawn"). Checked key-first with
// explicit exclusions evaluated before inclusions so rain-OK assessments, soil
// tests, granular-only visits, water-in pre-emergent, fire-ant bait, and
// mechanical lawn renovations never inherit the 24-hour window.
const LAWN_24H_EXCLUDED_KEYS = new Set([
  'lawn_soil_test',
  'lawn_granular',
  'dethatching',
  'plugging',
  'top_dressing',
  'area_addon_fire_ant_yard',
  'area_addon_bed_pre_emergent',
]);

const LAWN_24H_KEYS = new Set([
  'lawn_care_6week',
  'lawn_care_monthly',
  'lawn_care_one_time',
  'lawn_care_recurring',
  'lawn_care_quarterly',
  'lawn_re_service',
  'lawn_care',
  'lawn_pest_knockdown',
  'area_addon_lawn_insect_spot',
  'area_addon_lawn_insect_preventive',
  'area_addon_hardscape_weed',
]);

const LAWN_24H_EXCLUDED_WORDS = /\b(granular|pre[- ]?emergent|soil\s*test|dethatch\w*|plugging|top[- ]?dress\w*|fire\s*ant)\b/i;
const LAWN_24H_INCLUDED_WORDS = /\b(lawn|turf|weed|herbicide)\b/i;

function isLawn24hService(service) {
  if (rainClassOf(service) !== 'outdoor') return false;
  const serviceKey = (service && service.serviceKey) ? String(service.serviceKey).trim().toLowerCase() : null;
  if (serviceKey) {
    if (LAWN_24H_EXCLUDED_KEYS.has(serviceKey)) return false;
    if (LAWN_24H_KEYS.has(serviceKey)) return true;
    const keyWords = serviceKey.replace(/_/g, ' ');
    if (LAWN_24H_EXCLUDED_WORDS.test(keyWords)) return false;
    return LAWN_24H_INCLUDED_WORDS.test(keyWords);
  }
  const name = String((service && service.name) ?? service ?? '').trim();
  if (!name || LAWN_24H_EXCLUDED_WORDS.test(name)) return false;
  return LAWN_24H_INCLUDED_WORDS.test(name);
}

// Booking/placement rain window ({ beforeHours, afterHours, isLawn24h }):
// any lawn / lawn re-service / one-time lawn / foliar weed service (including
// as an add-on alongside pest) pulls the visit's booking window to 24 h before
// and 24 h after; every other outdoor service keeps its existing day-of tail.
function rainBookingWindowFor(serviceTypes) {
  const list = (Array.isArray(serviceTypes) ? serviceTypes : [serviceTypes])
    .filter((s) => String((s && s.name) ?? s ?? '').trim());
  if (list.some(isLawn24hService)) {
    return { beforeHours: LAWN_BOOKING_RAIN_HOURS, afterHours: LAWN_BOOKING_RAIN_HOURS, isLawn24h: true };
  }
  return { beforeHours: 0, afterHours: rainAfterHoursFor(list), isLawn24h: false };
}

// A booking is rain-OK only when EVERY service in it is: one outdoor
// service in the booking means work happens outside.
function rainFitFor(serviceTypes) {
  const classes = (Array.isArray(serviceTypes) ? serviceTypes : [serviceTypes])
    .filter((s) => String((s && s.name) ?? s ?? '').trim())
    .map(rainClassOf)
    .filter((c) => c !== 'skip');
  if (!classes.length) return 'neutral';
  return classes.every((c) => c === 'ok') ? 'prefer' : 'avoid';
}

// A booking holds a handful of services; anything past this is not a
// booking, and each entry costs catalog reads (Codex #6120 r1).
const MAX_BOOKING_SERVICES = 12;
const KEY_SHAPE = /^[a-z0-9_]{1,80}$/;
// Stands for every service past the cap: an identity no list knows, so outdoor.
const OVERFLOW_SERVICE = Object.freeze({ name: 'More services', serviceKey: 'booking_services_over_cap', findingsType: null });

// The booking's services with their stable identity, for rainFitFor: the
// catalog key and findings type the completion-profile resolver gives a
// visit. `items` are names or { name, serviceKey }; a key the screen sent
// (the selected catalog row) settles the identity ahead of the name, which
// is not unique in the catalog. Only while the caller's `gate` is on; the
// default `gate: null` always reads (the booking picker, and the 07:05 fill
// list, day-replan/fill-list.js, whose rule has no gate of its own); read one at a
// time; an entry that cannot be resolved (or a failed read) keeps its name
// and takes the word rules. With `strict`, a failed read throws instead, the
// resolver's own included (its strict mode), for a caller that keeps a job it
// cannot read out of rain (the fill list): a name alone can read as rain-safe
// work when the key says otherwise.
async function withCatalogKeys(items, db, { gate = null, strict = false } = {}) {
  const list = (Array.isArray(items) ? items : [])
    .map((item) => ({ name: String((item && item.name) ?? item ?? '').trim(), serviceKey: (item && item.serviceKey) || null }))
    .filter((item) => item.name);
  const { gateEnvValue } = require('../../config/feature-gates');
  if (!list.length || (gate !== null && !gateEnvValue(gate))) return list.map((item) => item.name);
  const { resolveCompletionProfileForScheduledService } = require('../service-completion-profiles');
  const out = [];
  for (const { name, serviceKey } of list) {
    try {
      const row = { service_type: name, service_key_snapshot: serviceKey || undefined };
      // A strict caller runs the resolver strict too; the others keep its default call.
      const profile = await (strict
        ? resolveCompletionProfileForScheduledService(row, db, { strict: true })
        : resolveCompletionProfileForScheduledService(row, db));
      const resolvedKey = profile?.serviceKey || null;
      // A strict caller keeps the key it gave when the resolver names another or
      // none (a key gone from the catalog falls back to the name, which can read
      // as rain-safe work): that key decides, with no findings type.
      if (strict && serviceKey && resolvedKey !== serviceKey) out.push({ name, serviceKey, findingsType: null });
      else out.push({ name, serviceKey: resolvedKey, findingsType: profile?.findingsType || null });
    } catch (err) {
      if (strict) throw err;
      logger.warn(`[rain-fit] service identity lookup failed (word rules used): ${err.message}`);
      out.push(name);
    }
  }
  return out;
}

// What an existing visit books, from its rows: { own, siblings }, each a
// list of { name, key }. `siblings` are the other live services on a shared
// stop (empty when the move takes this service alone), add-ons included.
// `span` is where those other services sit against this one's start, in
// minutes ({ startOffset <= 0, endOffset }): the stop moves as one, each
// service keeping its own window, so rain counts across all of them. null
// without siblings or without a readable window.
// null when the visit cannot be read: the caller keeps what the screen sent.
async function storedVisitServices(serviceId, { moveAlone = false } = {}, db) {
  try {
    const row = await db('scheduled_services').where({ id: serviceId })
      .first('id', 'service_type', 'service_key_snapshot', 'visit_id', 'window_start');
    if (!row) return null;
    const { TERMINAL_ROW_STATUSES } = require('../visit-context/statuses');
    const others = row.visit_id && !moveAlone
      ? await db('scheduled_services').where({ visit_id: row.visit_id }).whereNot('id', row.id)
        // A NULL status is a live row (rebooker.js, visit-groups.js); a bare
        // NOT IN would drop it.
        .where((q) => q.whereNull('status').orWhereNotIn('status', TERMINAL_ROW_STATUSES))
        .select('id', 'service_type', 'service_key_snapshot', 'window_start', 'window_end')
      : [];
    const addOns = await db('scheduled_service_addons')
      .whereIn('scheduled_service_id', [row.id, ...others.map((o) => o.id)])
      .select('scheduled_service_id', 'service_name', 'service_key_snapshot');
    const item = (name, key) => ({ name, key: key || '' });
    const withAddOns = (r) => [
      item(r.service_type, r.service_key_snapshot),
      ...addOns.filter((a) => String(a.scheduled_service_id) === String(r.id)).map((a) => item(a.service_name, a.service_key_snapshot)),
    ];
    return { own: withAddOns(row), siblings: others.flatMap(withAddOns), span: siblingSpan(row, others) };
  } catch (err) {
    logger.warn(`[rain-fit] visit services lookup failed (the screen's list used): ${err.message}`);
    return null;
  }
}

// The rows of a day's stop list that stay on it when rain-OK stops stay put
// (rain-out.js and the storm-watch nudge). Each row
// carries id, service_type, service_key_snapshot and visit_id. A stop leaves
// the list only when every service at it (the row and its add-ons) is rain-OK;
// a 'skip' service does not make it outdoor, but a stop of 'skip' services
// alone has unknown work and stays. A grouped stop (one visit_id) is one stop:
// any outdoor member keeps every member. The rows passed in are already cut by
// technician, status and route position, so a visit's other live members are
// read here too (one query for them, one for add-ons) and only the passed rows
// come back. `keepVisitId` names a visit that is never filtered (the tapped
// stop's own group, which moves with it). Any read error keeps every row.
async function outdoorStopRows(rows, db, { keepVisitId = null } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return list;
  let outside;
  let addOns;
  try {
    const { JOIN_INELIGIBLE_STATUSES } = require('../visit-context/statuses');
    const listed = new Set(list.map((r) => String(r.id)));
    const visitIds = [...new Set(list.map((r) => r.visit_id).filter(Boolean))];
    // A NULL status is a live row (rebooker.js, visit-groups.js); a bare NOT IN
    // would drop it. 'rescheduled' waits for a new place and joins no visit.
    const members = visitIds.length
      ? await db('scheduled_services').whereIn('visit_id', visitIds)
        .where((q) => q.whereNull('status').orWhereNotIn('status', JOIN_INELIGIBLE_STATUSES))
        .select('id', 'visit_id', 'service_type', 'service_key_snapshot')
      : [];
    outside = members.filter((m) => !listed.has(String(m.id)));
    addOns = await db('scheduled_service_addons')
      .whereIn('scheduled_service_id', [...list, ...outside].map((r) => r.id))
      .select('scheduled_service_id', 'service_name', 'service_key_snapshot');
  } catch (err) {
    logger.warn(`[rain-fit] visit member lookup failed (every stop kept): ${err.message}`);
    return list;
  }
  const classesOf = (row) => [
    { name: row.service_type, serviceKey: row.service_key_snapshot },
    ...addOns
      .filter((a) => String(a.scheduled_service_id) === String(row.id))
      .map((a) => ({ name: a.service_name, serviceKey: a.service_key_snapshot })),
  ].filter((svc) => String(svc.name ?? '').trim()).map(rainClassOf).filter((c) => c !== 'skip');
  const stopKey = (row) => (row.visit_id ? `v:${row.visit_id}` : `r:${row.id}`);
  // Classes are pooled per stop before deciding: a grouped stop whose only
  // non-skip work is rain-OK leaves even when one member row is skip-only
  // (Codex pre-push P1). A stop with no non-skip class at all stays.
  const classesByStop = new Map();
  for (const row of [...list, ...outside]) {
    const key = stopKey(row);
    classesByStop.set(key, [...(classesByStop.get(key) || []), ...classesOf(row)]);
  }
  const keepStop = new Set([...classesByStop]
    .filter(([, classes]) => !classes.length || classes.some((c) => c !== 'ok'))
    .map(([key]) => key));
  return list.filter((row) => keepStop.has(stopKey(row))
    || (keepVisitId && String(row.visit_id || '') === String(keepVisitId)));
}

function siblingSpan(row, others) {
  const ownStart = toMin(row.window_start);
  if (ownStart == null) return null;
  let startOffset = 0;
  let endOffset = 0;
  for (const other of others) {
    const start = toMin(other.window_start);
    if (start == null) continue;
    const end = Math.max(start + 60, toMin(other.window_end) ?? start + 60);
    startOffset = Math.min(startOffset, start - ownStart);
    endOffset = Math.max(endOffset, end - ownStart);
  }
  return startOffset || endOffset ? { startOffset, endOffset } : null;
}

// A chip widened to everything that moves with it: `span` from
// storedVisitServices. The chip's own window is never shortened.
function widenToSpan(chip, span) {
  const start = toMin(chip.start_time);
  if (!span || start == null) return chip;
  const end = Math.max(start + 60, toMin(chip.end_time) ?? start + 60);
  const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const clamp = (m) => Math.min(24 * 60 - 1, Math.max(0, m));
  return { ...chip, start_time: hhmm(clamp(start + span.startOffset)), end_time: hhmm(clamp(Math.max(end, start + span.endOffset))) };
}

// The services a booking holds, for the rain rule: { name, key } pairs (the
// catalog key a screen sent or a row stored), trimmed, deduplicated by key and
// name, and capped at MAX_BOOKING_SERVICES. `primary` (the request's own
// service) is added unless a listed service has its name. Returns
// { services: [{ name, serviceKey }], overflow }: `overflow` when a service
// past the cap was dropped, which the caller counts as OVERFLOW_SERVICE
// (outdoor). The move screens (bookingRainPlan) and the fill list's plan
// visits (day-replan/fill-list.js) share it.
function bookingServiceList(pairs, primary = null) {
  const seen = new Map();
  let overflow = false;
  const add = (name, key) => {
    if (typeof name !== 'string' || !name.trim()) return;
    const serviceKey = typeof key === 'string' && KEY_SHAPE.test(key) ? key : null;
    const id = `${serviceKey || ''}|${name.trim().toLowerCase()}`;
    if (seen.has(id)) return;
    if (seen.size >= MAX_BOOKING_SERVICES) { overflow = true; return; }
    seen.set(id, { name: name.trim(), serviceKey });
  };
  (Array.isArray(pairs) ? pairs : []).forEach((pair) => add(pair && pair.name, pair && pair.key));
  // The primary service, unless the list already names it (with its key).
  const own = typeof primary === 'string' ? primary.trim().toLowerCase() : '';
  if (own && ![...seen.values()].some((item) => item.name.toLowerCase() === own)) add(primary, null);
  return { services: [...seen.values()], overflow };
}

// The find-time request's services for the ranking: the primary service and
// the rest of the booking, each with the catalog key the screen sent
// (`serviceKeys`, parallel to `serviceTypes`). Deduplicated and capped.
// Empty unless the request asks for the best-times rows, the only reader.
// For an existing visit (`serviceId`: Edit, Quick Move, the reschedule
// dialogs) the visit's own rows say what moves, so no screen can leave a
// service out: the stored primary service and add-ons, unless the screen
// sent its own list (the edit form's unsaved services), plus every live
// service that shares the stop, unless the move takes this one alone.
async function bookingServices(args, db) {
  return (await bookingRainPlan(args, db)).services;
}

// bookingServices plus `rainSpan`: the shared stop's reach around the
// tapped service (storedVisitServices `span`), or null. `strict` (a caller
// that must not guess, the night run's rain term): a visit whose stored
// services cannot be read, or a failed catalog read, throws instead of
// falling back to the names the caller sent. Default off: byte-identical.
async function bookingRainPlan({
  bestRows, serviceType, serviceTypes, serviceKeys, serviceId, moveAlone = false, strict = false,
}, db) {
  if (bestRows !== true) return { services: [], rainSpan: null };
  let names = Array.isArray(serviceTypes) ? serviceTypes : [];
  let keys = Array.isArray(serviceKeys) && serviceKeys.length === names.length ? serviceKeys : [];
  const stored = serviceId ? await storedVisitServices(serviceId, { moveAlone }, db) : null;
  if (strict && serviceId && !stored) throw Object.assign(new Error('visit services unreadable'), { code: 'SERVICES_UNREAD' });
  if (stored) {
    const sent = names.some((name) => typeof name === 'string' && name.trim());
    const list = [...(sent ? names.map((name, i) => ({ name, key: keys[i] })) : stored.own), ...stored.siblings];
    names = list.map((item) => item.name);
    keys = list.map((item) => item.key || '');
  }
  const { services: listed, overflow } = bookingServiceList(names.map((name, i) => ({ name, key: keys[i] })), serviceType);
  // Services past the cap are not looked up, so they cannot be called
  // rain-OK: one unclassified entry makes the whole booking outdoor rather
  // than letting the classified ones speak for it (Codex #6120 r4).
  // Strict: services past the cap were never looked up, so the list is not read in full.
  if (strict && overflow) throw Object.assign(new Error('visit holds more services than the cap'), { code: 'SERVICES_UNREAD' });
  const services = strict ? await withCatalogKeys(listed, db, { strict: true }) : await withCatalogKeys(listed, db);
  return { services: overflow ? [...services, OVERFLOW_SERVICE] : services, rainSpan: stored?.span || null };
}

// The ranking's forecast: NWS hourly, Open-Meteo when NWS fails; fail open
// to no rain. Labels only: a 1.5 s wait. Ranking: NWS gets 1.2 s so a slow
// failure still leaves the backup time inside a 2.5 s wait (Codex #6102
// r2); only a ranking read spends the longer wait (Codex #6102 r5).
const LABEL_WAIT_MS = 1500;
const RANK_WAIT_MS = 2500;
const RANK_NWS_MS = 1200;
function boundedHourlyRain(la, ln, ranking = false, { nwsOnly = false } = {}) {
  const { getHourlyRainOutlook, getNwsHourlyRain } = require('../weather-forecast');
  const read = nwsOnly
    ? (typeof getNwsHourlyRain === 'function' ? getNwsHourlyRain(la, ln) : Promise.resolve(null))
    : getHourlyRainOutlook(la, ln, ranking ? { budgetMs: RANK_WAIT_MS, nwsBudgetMs: RANK_NWS_MS } : undefined);
  let timer;
  return Promise.race([
    read.catch(() => null),
    new Promise((resolve) => { timer = setTimeout(resolve, ranking ? RANK_WAIT_MS + 100 : LABEL_WAIT_MS, null); }),
  ]).finally(() => clearTimeout(timer));
}

function toMin(hhmm) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

function addDays(ymd, n) {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function inRainHorizon(date, today) {
  return !!date && !!today && date >= today && date <= addDays(today, RAIN_DAYS - 1);
}

function inRainCheckHorizon(date, today, beforeHours = 0) {
  if (inRainHorizon(date, today)) return true;
  return normalizeBeforeHours(beforeHours) > 0 && !!date && !!today && date === addDays(today, RAIN_DAYS);
}

function normalizeAfterHours(hours) {
  if (hours == null || hours === '') return RAIN_AFTER_HOURS;
  const n = Number(hours);
  return Number.isFinite(n) && n >= 0 ? n : RAIN_AFTER_HOURS;
}

function normalizeBeforeHours(hours) {
  if (hours == null || hours === '') return 0;
  const n = Number(hours);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

const DAY_MS = 24 * HOUR_MS;
const DATE_MIDNIGHT_CACHE = new Map();
const MAX_DATE_CACHE = 400;

function dateMidnightMs(date) {
  if (DATE_MIDNIGHT_CACHE.has(date)) return DATE_MIDNIGHT_CACHE.get(date);
  const dt = parseETDateTime(`${date}T00:00`);
  const ms = dt ? dt.getTime() : null;
  if (DATE_MIDNIGHT_CACHE.size >= MAX_DATE_CACHE) DATE_MIDNIGHT_CACHE.clear();
  DATE_MIDNIGHT_CACHE.set(date, ms);
  return ms;
}

function dateMinToEpochMs(date, totalMin) {
  const dayOffset = Math.floor(totalMin / 1440);
  const rem = ((totalMin % 1440) + 1440) % 1440;
  const slotDate = dayOffset === 0 ? date : addDays(date, dayOffset);
  const startOfDay = dateMidnightMs(slotDate);
  if (startOfDay == null) return null;
  if (rem === 0) return startOfDay;
  // On normal 24-hour ET days (363/365 per year), avoid Intl.DateTimeFormat per slot.
  const nextStart = dateMidnightMs(addDays(slotDate, 1));
  if (nextStart != null && nextStart - startOfDay === DAY_MS) {
    return startOfDay + rem * 60 * 1000;
  }
  const hh = String(Math.floor(rem / 60)).padStart(2, '0');
  const mm = String(rem % 60).padStart(2, '0');
  const dt = parseETDateTime(`${slotDate}T${hh}:${mm}`);
  return dt ? dt.getTime() : null;
}

const ISO_OFFSET_RE = /[zZ]|[+-]\d{2}:?\d{2}$/;

function hourStartMs(h) {
  const raw = String(h?.startTime || '');
  if (!raw) return NaN;
  if (ISO_OFFSET_RE.test(raw)) return Date.parse(raw);
  const dt = parseETDateTime(raw.slice(0, 16));
  return dt ? dt.getTime() : NaN;
}

const HOURLY_INDEX_CACHE = new WeakMap();

const ET_OR_NAIVE_RE = /(?:-(04|05):00|[^zZ+-]\d{2}:\d{2})$/;

function getHourlyIndex(hourly) {
  let cached = HOURLY_INDEX_CACHE.get(hourly);
  if (cached) return cached;
  const byMs = new Map();
  const byKey = new Map();
  let hasDupKey = false;
  let minMs = Infinity;
  for (const h of hourly) {
    const raw = String(h?.startTime || '');
    const t = hourStartMs(h);
    if (Number.isFinite(t)) {
      byMs.set(t, h);
      if (t < minMs) minMs = t;
    }
    const k = raw.slice(0, 13);
    if (k && (!ISO_OFFSET_RE.test(raw) || ET_OR_NAIVE_RE.test(raw))) {
      if (byKey.has(k)) hasDupKey = true;
      byKey.set(k, h);
    }
  }
  cached = { byMs, byKey, hasDupKey, minMs: Number.isFinite(minMs) ? minMs : null };
  HOURLY_INDEX_CACHE.set(hourly, cached);
  return cached;
}

function etHourKey(ms) {
  const dt = new Date(ms);
  const { hour } = etParts(dt);
  return `${etDateString(dt)}T${String(hour).padStart(2, '0')}`;
}

function isRepeatedDstHour(ms) {
  const key = etHourKey(ms);
  return etHourKey(ms - HOUR_MS) === key || etHourKey(ms + HOUR_MS) === key;
}

function lookupHourlyReading(idx, ms) {
  const byExact = idx.byMs.get(ms);
  if (byExact) return byExact;
  // On DST fall-back repeated hours (two 01:00 instants), NEVER reuse the other
  // instant's wall-clock reading when one is missing (would read missing as dry).
  if (idx.hasDupKey || isRepeatedDstHour(ms)) return null;
  const fallback = idx.byKey.get(etHourKey(ms)) || null;
  // When the feed carries explicit offsets, only accept wall-clock fallback for
  // legacy mock fixtures whose offset is constant non-DST (never across a missing
  // hour within an offset-matched feed).
  if (!fallback) return null;
  return fallback;
}

function floorHourMs(ms) {
  return Math.floor(ms / HOUR_MS) * HOUR_MS;
}

function forecastSpanBounds({ date, startMin, endMin, today, beforeHours, afterHours, nowMs, idx }) {
  const startMs = dateMinToEpochMs(date, Math.floor(startMin / 60) * 60);
  const endMs = dateMinToEpochMs(date, endMin);
  const horizonStartMs = dateMinToEpochMs(today, 0);
  const horizonEndMs = dateMinToEpochMs(addDays(today, RAIN_DAYS), 0);
  if (startMs == null || endMs == null || horizonStartMs == null || horizonEndMs == null) return null;

  const rawStartMs = startMs - beforeHours * HOUR_MS;
  const rawEndMs = endMs + afterHours * HOUR_MS;
  const pastFloorMs = Number.isFinite(nowMs)
    ? floorHourMs(nowMs)
    : (idx.minMs != null ? Math.min(startMs, idx.minMs) : horizonStartMs);
  const checkStartMs = beforeHours > 0
    ? Math.max(rawStartMs, horizonStartMs, pastFloorMs)
    : startMs;
  const sameDayEndMs = dateMinToEpochMs(addDays(date, 1), 0);
  const crossDayCapMs = (beforeHours > 0 || afterHours > 4) ? horizonEndMs : Math.min(sameDayEndMs, horizonEndMs);
  const checkEndMs = Math.min(rawEndMs, crossDayCapMs);
  return checkStartMs < checkEndMs ? { checkStartMs, checkEndMs } : null;
}

// True when any hour reads wet; false only when EVERY checked hour has a dry
// reading; null when the date is past the check horizon or any checked hour
// lacks a reading (unknown ≠ dry, Codex #6102 r3). Walks elapsed UTC epoch
// hours so midnight crossings and ET DST changes stay exact, while capping
// strictly at the end of the trusted 3-day RAIN_DAYS horizon (never trusting
// hour 72–96). `beforeHours` (e.g. 24 h for lawn booking placement) checks
// prior future hours back to `max(horizonStart, now)` — past hours are judged
// by observed rainfall (recent-observed-rain.js).
function evalWetSpan(idx, bounds) {
  let missing = false;
  for (let t = bounds.checkStartMs; t < bounds.checkEndMs; t += HOUR_MS) {
    const hour = lookupHourlyReading(idx, t);
    if (!hour || !Number.isFinite(hour.rainChance)) missing = true;
    else if (hour.rainChance >= RAIN_PCT) return true;
  }
  return missing ? null : false;
}

function isWetWindow(hourly, { date, start_time: start, end_time: end }, today, afterHours = RAIN_AFTER_HOURS, opts = {}) {
  const beforeHours = normalizeBeforeHours(opts?.beforeHours);
  if (!Array.isArray(hourly) || !inRainCheckHorizon(date, today, beforeHours)) return null;
  const startMin = toMin(start);
  if (startMin == null) return null;
  const endMin = Math.max(startMin + 60, toMin(end) ?? startMin + 60);
  const idx = getHourlyIndex(hourly);
  const bounds = forecastSpanBounds({
    date, startMin, endMin, today, beforeHours, afterHours: normalizeAfterHours(afterHours),
    nowMs: opts?.nowMs != null ? Number(opts.nowMs) : NaN, idx,
  });
  return bounds ? evalWetSpan(idx, bounds) : null;
}

// Sort tier: 0 sorts first. Rain moves only what the forecast knows:
//   avoid:  a wet hour 2; an hour inside the horizon the forecast cannot
//           read 1 (not promoted to dry); a dry hour 0.
//   prefer: a wet hour 0; every other hour 1.
// A date past the horizon is tier 0 for 'avoid' and 1 for 'prefer', the
// same as a dry hour: it competes on drive alone, as before rain ranking.
// (Owner 2026-10-08: with "unknown" between dry and wet, every dry hour in
// the next 3 days outranked all later dates for an outdoor booking, and a
// rain-OK booking's dry near hours ranked behind dates a week out.)
function rainTier(fit, wet, inHorizon = true) {
  if (fit === 'neutral') return 0;
  if (fit === 'prefer') return wet === true ? 0 : 1;
  if (wet === true) return 2;
  return wet == null && inHorizon ? 1 : 0;
}

// Whether ranking can use a forecast at all: a non-neutral booking with at
// least one candidate date inside the check horizon. Otherwise every tier
// would be "unknown", so the caller need not wait for the forecast (Codex #6102 r3).
// Only days the rows can show count: the picked date, or an open day that is
// not a tech's day off (pickBestRows' own eligibility, Codex #6102 r8).
function rankingNeedsForecast(fit, days, today, pickedDate, beforeHours = 0) {
  return fit !== 'neutral' && days.some((day) => day.hours.length && inRainCheckHorizon(day.date, today, beforeHours)
    && (day.date === pickedDate || (!day.closed && day.status !== 'off')));
}

// The ranking's tier function for one forecast, or null (drive-only order)
// when there is no forecast (and no observed-rain check) or the booking is
// neutral. `span` widens each chip to the whole shared stop that moves with it.
// `afterHours` / `opts.beforeHours` widen the window for outdoor ('avoid')
// bookings (e.g. 24 h before/after lawn booking placement; 4 h day-of spray).
// `opts.observedWet` marks a slot wet from recent observed rainfall even when
// the forecast is unavailable or on a single-day view.
function rainTierOf(fit, hourly, today, span = null, afterHours = RAIN_AFTER_HOURS, opts = {}) {
  const observedWet = fit === 'avoid' && typeof opts?.observedWet === 'function' ? opts.observedWet : null;
  if (fit === 'neutral' || (!hourly && !observedWet)) return null;
  const tail = fit === 'avoid' ? afterHours : RAIN_AFTER_HOURS;
  const beforeHours = fit === 'avoid' ? normalizeBeforeHours(opts?.beforeHours) : 0;
  const wetOpts = { beforeHours, nowMs: opts?.nowMs ?? null };
  const memo = new Map();
  return (chip) => {
    const wide = widenToSpan(chip, span);
    const key = `${wide.date}|${wide.start_time || ''}|${wide.end_time || ''}`;
    if (memo.has(key)) return memo.get(key);
    let tier;
    if (observedWet && observedWet(wide)) tier = 2;
    else if (!hourly) tier = 0;
    else tier = rainTier(fit, isWetWindow(hourly, wide, today, tail, wetOpts), inRainHorizon(chip.date, today));
    memo.set(key, tier);
    return tier;
  };
}

module.exports = {
  RAIN_OK_KEYS, LAWN_24H_KEYS, LAWN_24H_EXCLUDED_KEYS, LAWN_BOOKING_RAIN_HOURS,
  boundedHourlyRain, rainFitFor, rainAfterHoursFor, isLawn24hService, rainBookingWindowFor,
  normalizeAfterHours, normalizeBeforeHours, withCatalogKeys, bookingServiceList, OVERFLOW_SERVICE,
  bookingServices, bookingRainPlan, storedVisitServices, widenToSpan, outdoorStopRows, rainClassOf,
  rainTierOf, rankingNeedsForecast, inRainHorizon, inRainCheckHorizon, isWetWindow, rainTier,
  RAIN_PCT, RAIN_AFTER_HOURS, RAIN_DAYS,
};
