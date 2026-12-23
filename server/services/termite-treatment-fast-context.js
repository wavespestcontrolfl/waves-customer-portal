/**
 * Termite treatment short form — what the one-screen completion sheet loads
 * (GET /:serviceId/termite-treatment/fast-context). Read-only.
 *
 * The visit stays a typed termite_treatment completion: the sheet submits through
 * the full /complete path, so every rule still runs there. This only says whether
 * the visit may use the sheet, which kind of work was booked, the catalog the
 * product tiles and search read, and the feet the tech traced for this visit.
 *
 * New-construction pre-treats (termite_pretreatment) share the typed form but
 * keep the full form, with WDO and the slab certificate (owner 2026-12-23).
 */
const db = require('../models/db');
const logger = require('./logger');
const { resolveEligibility, recapServiceIdentity, loadRecapCatalogProducts } = require('./pest-recap');
const { getTreatmentZoneMapForScheduledService } = require('./treatment-zone-maps');
const { serviceKeys: BOOKED_WORK } = require('../../shared/termite-short-form.json');

const FINDINGS_TYPE = 'termite_treatment';
const TERMINAL_STATUSES = new Set(['completed', 'cancelled', 'skipped', 'no_show', 'incomplete', 'rescheduled']);
const isTermiteShortFormProfile = (profile) => profile?.findingsType === FINDINGS_TYPE && Object.hasOwn(BOOKED_WORK, String(profile?.serviceKey || ''));

// Why this visit cannot use the sheet, or null.
async function termiteTreatmentIneligibleReason(svc, profile, knex) {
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
 * the reason and the visit identity.
 */
async function buildTermiteTreatmentFastContext(serviceId, knex = db) {
  const { ok, reason, svc, profile } = await resolveEligibility(serviceId, knex);
  if (!ok) return { ok: false, reason };
  const service = recapServiceIdentity(svc, profile);
  const refuse = (why) => ({ ok: true, eligible: false, reason: why, service });
  if (svc.hasAreaAddOnRows) return refuse('area_addon_attached');
  if (!profile) return refuse('profile_unavailable');
  if (!isTermiteShortFormProfile(profile)) return { ok: false, reason: 'not_termite_treatment' };
  const ineligibleReason = await termiteTreatmentIneligibleReason(svc, profile, knex);
  if (ineligibleReason) return refuse(ineligibleReason);

  // With no catalog the sheet has nothing to pick from (a failed read: the tech can try again).
  const products = await loadRecapCatalogProducts(knex).catch(() => []);
  if (!products.length) return refuse('catalog_unavailable');

  return {
    ok: true,
    eligible: true,
    reason: null,
    service,
    products,
    bookedWork: BOOKED_WORK[profile.serviceKey],
    tracedFeet: await loadTracedFeet(serviceId, knex),
    wrapUp: true,
  };
}

module.exports = { buildTermiteTreatmentFastContext, isTermiteShortFormProfile };
