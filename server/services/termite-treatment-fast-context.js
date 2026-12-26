/**
 * Termite short forms — what the one-screen treatment and inspection sheets load
 * (GET /:serviceId/termite-treatment/fast-context, and termite-inspection). Read-only.
 *
 * The visit stays a typed termite_treatment completion: the sheet submits through
 * the full /complete path, so every rule still runs there. This only says whether
 * the visit may use the sheet, which kind of work was booked, the catalog the
 * product tiles and search read, and what the feet and depth start from: the tech's trace
 * for this visit, the feet on file around the home, and the depth the job was quoted at.
 *
 * New-construction pre-treats (termite_pretreatment) share the typed form but
 * keep the full form, with WDO and the slab certificate (owner 2026-12-23).
 *
 * An inspection stays a typed termite_inspection completion the same way. It
 * applies nothing, so it loads no catalog. Neither does a rodent trapping visit
 * (/rodent-trapping/fast-context, owner 2026-12-23), whose combined visits with
 * sealing or cleanup are other types here.
 *
 * A mosquito visit (/mosquito/fast-context, owner 2026-12-23) loads the catalog and
 * the size of the yard, which its barrier tank is worked out from. The one-time spray
 * is typed mosquito_event; the monthly and seasonal plans have no typed form.
 */
const db = require('../models/db');
const logger = require('./logger');
const { resolveEligibility, recapServiceIdentity, loadRecapCatalogProducts } = require('./pest-recap');
const { loadCloseoutDosageHints } = require('./closeout-dosage-hints');
const { mosquitoMixFor } = require('./mosquito-rotation');
const { trapsLeftOut } = require('./rodent-trap-visits');
const { storedTrenchingRows } = require('./estimate-result-container');
const { getTreatmentZoneMapForScheduledService } = require('./treatment-zone-maps');
const { serviceKeys: BOOKED_WORK } = require('../../shared/termite-short-form.json');
const { serviceKeys: TRAPPING_KEYS } = require('../../shared/rodent-trapping-short-form.json');
const { serviceKeys: MOSQUITO_KEYS } = require('../../shared/mosquito-short-form.json');

const FINDINGS_TYPE = 'termite_treatment';
const INSPECTION_TYPE = 'termite_inspection';
const MOSQUITO_EVENT_TYPE = 'mosquito_event';
const TERMINAL_STATUSES = new Set(['completed', 'cancelled', 'skipped', 'no_show', 'incomplete', 'rescheduled']);
const isTermiteShortFormProfile = (profile) => profile?.findingsType === FINDINGS_TYPE && Object.hasOwn(BOOKED_WORK, String(profile?.serviceKey || ''));

// Why this visit cannot use the sheet, or null.
async function termiteIneligibleReason(svc, profile, knex) {
  if (profile.projectBacked || profile.requiresProject) return 'project_backed';
  if (Array.isArray(profile.companions) && profile.companions.length) return 'has_companions';
  if (svc.visit_id) {
    // A missing visit row means something is mid-flight, so it blocks too.
    const visit = await knex('service_visits').where({ id: svc.visit_id }).first('status');
    if (String(visit?.status || '') !== 'dissolved') return 'grouped_visit';
  }
  return TERMINAL_STATUSES.has(String(svc.status || '')) ? 'terminal_status' : null;
}

// The feet the tech traced on the map for THIS visit, or null.
async function loadTracedFeet(serviceId, knex) {
  try {
    const feet = Number((await getTreatmentZoneMapForScheduledService(serviceId, { knex }))?.linear_ft);
    return feet > 0 ? Math.round(feet) : null;
  } catch (err) {
    logger.warn(`[termite-treatment-fast-context] trace unavailable for ${serviceId}: ${err?.code || err?.name || 'Error'}`);
    return null;
  }
}

/**
 * `{ ok: false, reason }` for a missing visit or one of another type (the route
 * refuses both); an otherwise ineligible visit answers `eligible: false` with
 * the reason and the visit identity. `isOwnType(profile)` says whether the visit
 * is the sheet's; `load(profile, svc)` reads what only that sheet needs, or `{ unavailable: reason }`.
 */
async function buildFastContext(serviceId, knex, { isOwnType, otherType, load }) {
  const { ok, reason, svc, profile } = await resolveEligibility(serviceId, knex);
  if (!ok) return { ok: false, reason };
  const service = recapServiceIdentity(svc, profile);
  const refuse = (why) => ({ ok: true, eligible: false, reason: why, service });
  if (svc.hasAreaAddOnRows) return refuse('area_addon_attached');
  if (!profile) return refuse('profile_unavailable');
  if (!isOwnType(profile)) return { ok: false, reason: otherType };
  const ineligibleReason = await termiteIneligibleReason(svc, profile, knex);
  if (ineligibleReason) return refuse(ineligibleReason);
  const loaded = await load(profile, svc);
  return loaded.unavailable ? refuse(loaded.unavailable) : { ok: true, eligible: true, reason: null, service, ...loaded, wrapUp: true };
}

function buildTermiteTreatmentFastContext(serviceId, knex = db) {
  return buildFastContext(serviceId, knex, { isOwnType: isTermiteShortFormProfile, otherType: 'not_termite_treatment', load: (profile, svc) => loadTreatment(serviceId, profile, svc, knex) });
}

function buildTermiteInspectionFastContext(serviceId, knex = db) {
  return buildFastContext(serviceId, knex, { isOwnType: (profile) => profile.findingsType === INSPECTION_TYPE, otherType: 'not_termite_inspection', load: async () => ({}) });
}

function buildRodentTrappingFastContext(serviceId, knex = db) {
  const isOwnType = (profile) => profile.findingsType === 'rodent_trapping' && TRAPPING_KEYS.includes(profile.serviceKey);
  return buildFastContext(serviceId, knex, { isOwnType, otherType: 'not_rodent_trapping', load: async (_profile, svc) => ({ trapsOut: await loadTrapsOut(svc, knex) }) });
}

// Whether an earlier visit left traps out; a failed read says no, and the trap map still answers.
async function loadTrapsOut(svc, knex) {
  try {
    return await trapsLeftOut(knex, svc);
  } catch (err) {
    logger.warn(`[rodent-trapping-fast-context] earlier visits unavailable for ${svc.id}: ${err?.code || err?.name || 'Error'}`);
    return false;
  }
}

function buildMosquitoFastContext(serviceId, knex = db) {
  const isOwnType = (profile) => MOSQUITO_KEYS.includes(profile.serviceKey) && (!profile.findingsType || profile.findingsType === MOSQUITO_EVENT_TYPE);
  return buildFastContext(serviceId, knex, { isOwnType, otherType: 'not_mosquito', load: (profile, svc) => loadMosquito(profile, svc, knex) });
}

async function loadMosquito(profile, svc, knex) {
  const products = await loadRecapCatalogProducts(knex).catch(() => []);
  if (!products.length) return { unavailable: 'catalog_unavailable' };
  // The close-out's own sizing: the reviewed mosquito area, else a share of the lot (an estimate).
  // Null (not known, or the read failed) leaves the gallons for the tech.
  const hints = await loadCloseoutDosageHints(knex, svc, { profile, catalog: products });
  const area = { yardSqft: hints?.mosquitoAreaSqft || null, yardEstimated: hints?.mosquitoAreaEstimated === true };
  return { products, typed: profile.findingsType === MOSQUITO_EVENT_TYPE, ...area, ...await mosquitoMixFor(knex, svc, profile) };
}

// The feet a trenching line was priced at. An estimate built on the phone keeps them only in its words: "120 LF dirt + 40 LF concrete".
function quotedLineFeet(line) {
  const parts = [line.dirtLF, line.concreteLF].map(Number).filter((feet) => feet > 0);
  if (parts.length) return parts[0] + (parts[1] || 0);
  if (Number(line.perimeter) > 0) return Number(line.perimeter);
  const said = /(\d+(?:\.\d+)?) LF dirt \+ (\d+(?:\.\d+)?) LF concrete/.exec(String(line.detail || ''));
  return said ? Number(said[1]) + Number(said[2]) : 0;
}

const onlyOne = (values) => {
  const known = [...new Set(values.filter((value) => value > 0))];
  return known.length === 1 ? known[0] : null;
};

// The feet and treatment depth on the trenching line the visit's own estimate was last priced at (never a stale copy a revision
// left behind). Each is null when none is linked or quoted, or two differ.
async function loadQuotedTrench(svc, knex) {
  if (!svc.source_estimate_id) return { quotedFeet: null, quotedDepthFt: null };
  const row = await knex('estimates').where({ id: svc.source_estimate_id, customer_id: svc.customer_id }).first('estimate_data', 'pricing_authority').catch(() => null);
  const lines = storedTrenchingRows(row?.estimate_data, { pricingAuthority: row?.pricing_authority });
  return { quotedFeet: onlyOne(lines.map((line) => Math.round(quotedLineFeet(line)))), quotedDepthFt: onlyOne(lines.map((line) => Number(line.trenchDepthFt))) };
}

async function loadTreatment(serviceId, profile, svc, knex) {
  // With no catalog the sheet has nothing to pick from (a failed read: the tech can try again).
  const products = await loadRecapCatalogProducts(knex).catch(() => []);
  if (!products.length) return { unavailable: 'catalog_unavailable' };
  const [tracedFeet, hints, quoted] = await Promise.all([
    loadTracedFeet(serviceId, knex), loadCloseoutDosageHints(knex, svc, { profile, catalog: products }), loadQuotedTrench(svc, knex),
  ]);
  return { products, bookedWork: BOOKED_WORK[profile.serviceKey], tracedFeet, homeFeet: hints?.linearFtPerimeter || null, ...quoted };
}

module.exports = { buildTermiteTreatmentFastContext, buildTermiteInspectionFastContext, buildRodentTrappingFastContext, buildMosquitoFastContext, isTermiteShortFormProfile };
