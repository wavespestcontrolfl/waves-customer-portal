'use strict';
/**
 * The photo slider at the top of the lawn and tree & shrub web reports and on the portal's lawn card (owner 2026-12-22:
 * the photos replace every score). One photo per visit, always the same spot: the photo the technician labelled Front
 * on a lawn, the Front beds photo on a tree visit. Which visits count is decided by the home and the confirmed photos,
 * never by a score. Lawn photos before 2026-10-09 carry no real spot label (their photo_type is upload order), so they
 * stay out. Read-only: nothing here writes, charges or calls a model.
 */
const { buildProgressionFrames, preferredPhotoS3Key } = require('./lawn-photo-progression');
const { normalizeTreeShrubPhotoSlot } = require('../config/tree-shrub-photo-slots');

const FRONT_LABEL_SINCE = '2026-10-09';
const FRONT_BEDS = 'front_beds';
// The owner's exact sentence (2026-12-22). It names December to February, so it prints on visits in those months.
const COOL_SEASON_NOTE = 'Grass grows slower in cooler months, so it can look lighter between December and February.';
const COOL_SEASON_MONTHS = new Set(['12', '01', '02']);

const ymd = (value) => (value ? (value instanceof Date ? value.toISOString() : String(value)).slice(0, 10) : null);
const coolSeasonNote = (date) => (COOL_SEASON_MONTHS.has(String(date).slice(5, 7)) ? COOL_SEASON_NOTE : null);

function groupBy(rows, key) {
  const groups = new Map();
  for (const row of rows) {
    const id = String(row[key]);
    groups.set(id, [...(groups.get(id) || []), row]);
  }
  return groups;
}

/** `visits`: confirmed lawn_assessments rows of one home, oldest first, the visit being shown last. `endAtNewestPhoto`:
 * the portal card belongs to no one visit, so it ends at the newest visit that has a front photo. */
async function loadLawnSlider({ visits, knex, signUrl, readVisitLights, lightMatchLive = false, endAtNewestPhoto = false }) {
  const ids = visits.map((row) => row.id);
  if (!ids.length) return null;
  const photos = await knex('lawn_assessment_photos')
    .whereIn('assessment_id', ids)
    .where({ customer_visible: true, zone: 'front' })
    .orderBy('is_best_photo', 'desc').orderBy('quality_score', 'desc').orderBy('photo_order', 'asc');
  const byVisit = groupBy(photos, 'assessment_id');
  const lights = await readVisitLights(ids).catch(() => new Map());
  const list = visits.map((row) => {
    const date = ymd(row.visit_date || row.service_date);
    return {
      date,
      photo: date >= FRONT_LABEL_SINCE ? (byVisit.get(String(row.id)) || []).find(preferredPhotoS3Key) : null,
      light: lights.get(String(row.id)),
    };
  });
  const end = endAtNewestPhoto ? list.findLastIndex((visit) => visit.photo) + 1 : list.length;
  const frames = await buildProgressionFrames({ visits: list.slice(0, end), signUrl, lightMatchLive });
  return frames.length ? { subject: 'lawn', frames, note: coolSeasonNote(frames[frames.length - 1].date) } : null;
}

/** The visits whose photos may be compared: this home's, or this visit alone while the home-scoped history is off
 * (another home's lawn could otherwise stand in as "before"). */
function photoVisits(row, { propertyHistoryEnabled, knex }) {
  return propertyHistoryEnabled ? require('./lawn-assessment-history').photoVisitsForAssessment(row, { knex }) : [row];
}

async function loadLawnSliderForReport({ assessmentId, customerId, propertyHistoryEnabled, knex, ...options }) {
  const row = assessmentId ? await knex('lawn_assessments').where({ id: assessmentId, customer_id: customerId }).first() : null;
  return row ? loadLawnSlider({ visits: await photoVisits(row, { propertyHistoryEnabled, knex }), knex, ...options }) : null;
}

function slotOf(aiTags) {
  let tags = aiTags;
  if (typeof tags === 'string') {
    try { tags = JSON.parse(tags); } catch { return null; }
  }
  return normalizeTreeShrubPhotoSlot(tags?.slot);
}

/** Completed tree & shrub visits at this report's home up to its date. A home that cannot be proven = this visit alone. */
async function treeShrubVisits(service, knex) {
  const visit = service.scheduled_service_id
    ? await knex('scheduled_services').where({ id: service.scheduled_service_id, customer_id: service.customer_id }).first('property_id')
    : null;
  const current = { id: service.id, service_date: service.service_date };
  if (!visit?.property_id) return [current];
  const earlier = await knex('service_records as sr')
    .join('scheduled_services as ss', 'ss.id', 'sr.scheduled_service_id')
    .where({ 'sr.customer_id': service.customer_id, 'sr.status': 'completed', 'sr.service_line': 'tree_shrub', 'ss.property_id': visit.property_id })
    .where('sr.service_date', '<', service.service_date)
    .whereNot('sr.id', service.id)
    .orderBy('sr.service_date', 'asc')
    .select('sr.id', 'sr.service_date');
  return [...earlier, current];
}

async function loadTreeShrubSlider({ service, knex, signUrl }) {
  const visits = await treeShrubVisits(service, knex);
  const ids = visits.map((row) => row.id);
  const photos = (await knex('service_photos').whereIn('service_record_id', ids).whereNotNull('ai_tags')
    .orderBy('captured_at', 'desc').orderBy('created_at', 'desc')
    .select('service_record_id', 's3_key', 'ai_tags', 'captured_at'))
    .filter((photo) => slotOf(photo.ai_tags) === FRONT_BEDS);
  const byVisit = groupBy(photos, 'service_record_id');
  const { storedVisitLight } = require('./tree-shrub-lighting');
  // An unreadable light is an unknown light: the slider then opens on the first visit.
  const reads = await knex('tree_shrub_assessments').whereIn('service_record_id', ids).where({ confirmed_by_tech: true })
    .select('service_record_id', 'composite_scores').catch(() => []);
  const lights = new Map(reads.map((row) => [String(row.service_record_id), storedVisitLight(row.composite_scores)]));
  const frames = await buildProgressionFrames({
    visits: visits.map((row) => {
      const photo = (byVisit.get(String(row.id)) || []).find(preferredPhotoS3Key);
      return { date: row.service_date, photo: photo ? { ...photo, taken_at: photo.captured_at } : null, light: lights.get(String(row.id)) };
    }),
    signUrl,
  });
  return frames.length ? { subject: 'plants', frames, note: null } : null;
}

// Signed links to one stored photo differ only after the "?".
const storedPath = (url) => String(url || '').split('?')[0];

/** Flags the slider's own photo in the report's photo lists: the page leaves it out of the strip and still counts it. */
function flagSliderPhoto(slider, lists) {
  const shown = storedPath(slider?.frames[slider.frames.length - 1]?.originalUrl);
  if (!shown) return;
  for (const photo of lists.filter(Array.isArray).flat()) {
    if (photo && storedPath(photo.url) === shown) photo.inSlider = true;
  }
}

module.exports = { COOL_SEASON_NOTE, FRONT_LABEL_SINCE, photoVisits, loadLawnSlider, loadLawnSliderForReport, loadTreeShrubSlider, flagSliderPhoto };
