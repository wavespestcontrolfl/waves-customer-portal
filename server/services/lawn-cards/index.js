'use strict';

/**
 * The card analysis of a staff-created lawn assessment (GATE_LAWN_ASSESSMENT_CARDS,
 * owner 2026-12-24 "ok go"). Gemini reads the photos blind, Claude checks that read
 * against the photos and says what is wrong, a lookup and the code's own facts are
 * added, Claude words the result and fixed checks have the last say.
 *
 *   look.js      what the photos show (one blind list)
 *   findings.js  the list becomes 0-4 findings, each with one lookup
 *   facts.js     what we may promise: the program, sod holds, the county rule
 *   write.js     the customer's words, checked (checks.js)
 *
 * Returns what photo-assessment-create.js stores, or null when any step fails:
 * the caller then runs today's analysis, never an unchecked result. The public
 * form, texted photos and the technician route never come here.
 */

const db = require('../../models/db');
const logger = require('../logger');
const MODELS = require('../../config/models');
const featureGates = require('../../config/feature-gates');
const { buildDiagnosticReportContract } = require('../lawn-diagnostic-report');
const { getApplicableOrdinances, resolveOrdinanceJurisdiction } = require('../fertilizer-jurisdiction');
const { etDateString } = require('../../utils/datetime-et');
const { lookAtPhotos } = require('./look');
const { decideFindings, guidanceFor } = require('./findings');
const { STAFF_CHOICES, readStaffFacts, allowedFor } = require('./facts');
const { writeCards } = require('./write');

const CARDS_VERSION = 1;
const MAX_PHOTOS = 6;
const SOURCES = new Set(['admin', 'visit']);

const cardsApply = (source) => SOURCES.has(source) && featureGates.lawnAssessmentCardsLive?.() === true;

// Read only, and never blocks: what cannot be read stays unknown, and unknown is held.
async function readOr(fallback, label, read) {
  try {
    return await read();
  } catch (err) {
    logger.warn(`[lawn-cards] ${label} not read: ${err?.code || err?.name || 'Error'}`);
    return fallback;
  }
}

async function lawnFacts({ customerId, visitId, address, staff }) {
  const { isSodHome } = require('../lawn-assessment-background');
  const home = customerId
    ? await readOr(null, 'home', () => db('customers').where({ id: customerId }).first('address_line1', 'city', 'zip'))
    : null;
  const profile = customerId
    ? await readOr(null, 'turf profile', () => db('customer_turf_profiles').where({ customer_id: customerId, active: true }).first('grass_type', 'municipality', 'county'))
    : null;
  const place = resolveOrdinanceJurisdiction({
    service_address_line1: address?.line1, service_address_city: address?.city, service_address_zip: address?.zip,
    address_line1: home?.address_line1, city: home?.city, zip: home?.zip,
  }, profile || {});
  // The saved grass is the customer's own home's, like the saved sod date: another property's lawn is not known.
  const saved = STAFF_CHOICES.grass.includes(profile?.grass_type) && await isSodHome({ customerId, visitId }) ? profile.grass_type : null;
  return {
    grass: staff.grass || saved,
    ordinances: await readOr([], 'fertilizer rules', () => getApplicableOrdinances(db, place)),
  };
}

// These photos go on a customer page, so what is read and stored is a re-encoded copy with no GPS or other metadata.
// A photo that is missing or cannot be re-encoded gives no cards: the cards name their photos by position.
async function withoutMetadata(photos) {
  const { normalizeUploadedPhoto } = require('../estimate-walkthrough-photos');
  if (photos.some((photo) => !photo.data)) throw new Error('photo missing');
  return Promise.all(photos.map(async (photo) => (
    { ...photo, data: (await normalizeUploadedPhoto(Buffer.from(photo.data, 'base64'))).toString('base64'), mimeType: 'image/jpeg' })));
}

const failed = (step, reason) => {
  logger.warn(`[lawn-cards] ${step} failed (${reason}); running the standard lawn analysis`);
  return null;
};

/** { cards, trail } or null. `trail` is staff-side only. */
async function buildCards({ photos, note, sod, staff: givenStaff, customerId, visitId, address, today = etDateString() }) {
  const staff = readStaffFacts(givenStaff);
  const [look, facts] = await Promise.all([lookAtPhotos(MODELS.ROUTES.lawnCardsLook, photos), lawnFacts({ customerId, visitId, address, staff })]);
  if (!look.ok) return failed('look', look.reason);
  const { observations } = look;
  const decided = await decideFindings(MODELS.ROUTES.lawnCardsExpert, { photos, observations, background: { note, sod, staff } });
  if (!decided.ok) return failed('findings', decided.reason);
  const findings = await Promise.all(decided.findings.map(async (finding) => ({ ...finding, guidance: await guidanceFor(finding) })));
  const allowed = allowedFor({ grass: facts.grass, staff, sod, ordinances: facts.ordinances, today });
  const written = await writeCards(MODELS.ROUTES.lawnCardsWriter, { findings, good: decided.good, grass: facts.grass, sod, note, allowed });
  if (!written.ok) return failed('write', `${written.reason} ${JSON.stringify(written.problems)}`);
  return {
    cards: { version: CARDS_VERSION, assessed_on: today, grass: facts.grass, allowed_action_ids: allowed.actionIds, allowed_fix_ids: allowed.fixIds, allowed_tip_ids: allowed.tipIds, healthy: !decided.findings.length && Boolean(decided.good), ...written.cards },
    trail: {
      observations, dropped: decided.dropped, missed: decided.missed, findings: decided.findings, allowed, staff, retried: written.retried,
      models: { look: look.model, findings: decided.model, writer: written.model },
    },
  };
}

/**
 * { insert, photos }: the insert fields for lawn_diagnostics and the photos to store, or null. The contract keeps the shape
 * every reader of a lawn report knows, with no finding of its own, plus `cards`.
 */
async function runLawnCards(input) {
  const { note, source, sod } = input;
  const photos = await readOr(null, 'photo', () => withoutMetadata(input.photos));
  if (!photos) return null;
  // A step that throws is a failed step: the standard analysis runs.
  const built = await readOr(null, 'card analysis', () => buildCards({ ...input, photos }));
  if (!built) return null;
  const { cards, trail } = built;
  const summary = [cards.headline && `${cards.headline.charAt(0).toUpperCase()}${cards.headline.slice(1)}.`, cards.intro].filter(Boolean).join(' ')
    || 'We looked over your lawn photos.';
  const contract = {
    ...buildDiagnosticReportContract({
      photos: photos.map(({ photo_id: id, quality, limitations }) => ({ photo_id: id, quality, limitations })), findings: [], products: [], compliance: {}, seasonal_context: '',
    }),
    customer_summary: summary,
    ...(sod ? { new_sod: sod } : {}),
    cards,
  };
  return {
    photos,
    insert: {
      ai_analysis: JSON.stringify({ findings_source: 'lawn_cards', prospect_note: note, provenance: { source, ...trail.models }, cards_trail: trail }),
      report_contract: JSON.stringify(contract),
      overall_score: null,
      ai_summary: summary,
    },
  };
}

module.exports = { MAX_PHOTOS, cardsApply, runLawnCards, buildCards };
