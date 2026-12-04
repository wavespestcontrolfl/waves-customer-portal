'use strict';

/**
 * Lightweight background photo lighting tagger for technician-scored lawn visits.
 * Updates only lawn_assessment_runs.photo_quality (lighting + hard_shadows) so
 * before/after same-light pairing and color comparability keep working with zero wait.
 */
const MODELS = require('../config/models');
const db = require('../models/db');
const logger = require('./logger');
const { dispatchWithFallback } = require('./llm/call');
const { LIGHTING, HARD_SHADOWS } = require('./lawn-lighting');
const { photoLabel } = require('./lawn-visit-input');
const { CUSTOMER_VISIBLE_QUALITY, QUALITY_SCORE } = require('./lawn-visit-result');

const LIGHTING_PROMPT_VERSION = 'lawn-photo-lighting-v1';
const PHOTO_QUALITY = Object.freeze(['adequate', 'limited', 'poor']);

const LIGHTING_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['photo_quality'],
  properties: {
    photo_quality: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['photo', 'quality', 'lighting', 'hard_shadows', 'issue'],
        properties: {
          photo: { type: 'integer' },
          quality: { type: 'string', enum: PHOTO_QUALITY },
          lighting: { type: 'string', enum: LIGHTING },
          hard_shadows: { type: 'string', enum: HARD_SHADOWS },
          issue: { type: 'string' },
        },
      },
    },
  },
};

const LIGHTING_SYSTEM = `Classify the lighting and image quality in each numbered lawn photo.
Return photo_quality with one entry per photo (1..N):
- lighting: full_sun | overcast | open_shade | mixed_sun_shade | low_light | unknown
- hard_shadows: yes when crisp tree/house/photographer shadows cross the turf, else no (or unknown)
- quality: adequate | limited | poor
- issue: short note or "none"`;

function normalizeLightingRows(json, photoCount) {
  const rows = Array.isArray(json?.photo_quality) ? json.photo_quality : null;
  if (!rows || rows.length !== photoCount) return null;
  const seen = new Set();
  const normalized = [];
  for (const row of rows) {
    const num = Number(row?.photo);
    if (!Number.isInteger(num) || num < 1 || num > photoCount || seen.has(num)) return null;
    if (!LIGHTING.includes(row?.lighting) || !HARD_SHADOWS.includes(row?.hard_shadows) || !PHOTO_QUALITY.includes(row?.quality)) {
      return null;
    }
    seen.add(num);
    normalized.push({
      photo: num,
      quality: row.quality,
      lighting: row.lighting,
      hard_shadows: row.hard_shadows,
      issue: String(row.issue || 'none').slice(0, 120),
    });
  }
  return normalized.sort((a, b) => a.photo - b.photo);
}

async function syncPhotoQualityRows(knex, rows, photoIds) {
  if (!Array.isArray(photoIds) || !photoIds.length) return;
  for (const row of rows) {
    const photoId = photoIds[row.photo - 1];
    if (!photoId) continue;
    const passed = CUSTOMER_VISIBLE_QUALITY.has(row.quality);
    await knex('lawn_assessment_photos').where({ id: photoId }).update({
      quality_score: QUALITY_SCORE[row.quality] ?? 0,
      quality_gate_passed: passed,
      quality_issues: JSON.stringify(row.issue && row.issue !== 'none' ? [row.issue] : []),
      customer_visible: passed,
      ...(!passed ? { is_best_photo: false } : {}),
    });
  }
}

/** Tag photo lighting and persist photo_quality on run + photo rows. */
async function tagVisitPhotoLighting({ runId = null, photos = [], zones = [], photoIds = null }, deps = {}) {
  const hasPhotoIds = Array.isArray(photoIds) && photoIds.some(Boolean);
  if ((!runId && !hasPhotoIds) || !Array.isArray(photos) || !photos.length) return { ok: false, reason: 'missing_input' };
  const knex = deps.knex || db;
  const dispatch = deps.dispatch || dispatchWithFallback;
  const images = photos.map((photo, index) => ({
    data: photo.data,
    mimeType: (photo.mimeType || 'image/jpeg').toLowerCase(),
    label: photoLabel(index, zones[index]),
  }));
  const payload = {
    system: LIGHTING_SYSTEM,
    text: `Classify lighting and quality for the ${photos.length} lawn photo${photos.length === 1 ? '' : 's'}.`,
    images,
    jsonMode: true,
    jsonSchema: LIGHTING_SCHEMA,
    maxTokens: 1024,
    reasoningEffort: 'low',
    timeoutMs: 20000,
    laneId: 'lawn_visit_assessment',
    promptVersion: LIGHTING_PROMPT_VERSION,
  };
  const outcome = await dispatch(MODELS.TEXT_POLICIES.lawnVisitAssessment, payload, {
    validate: (res) => (normalizeLightingRows(res?.json || res, photos.length) ? null : 'invalid_lighting_rows'),
  });
  if (!outcome?.ok) return { ok: false, reason: outcome?.reason || 'provider_failed' };
  const rows = normalizeLightingRows(outcome.json, photos.length);
  if (!rows) return { ok: false, reason: 'invalid_lighting_rows' };
  let updated = 0;
  if (runId) {
    updated = await knex('lawn_assessment_runs')
      .where({ id: runId })
      .update({ photo_quality: JSON.stringify(rows), updated_at: knex.fn.now() });
  }
  await syncPhotoQualityRows(knex, rows, photoIds);
  return { ok: runId ? updated > 0 : true, rows };
}

/** Fire-and-forget scheduler; skips in test env unless deps.dispatch is supplied. */
function scheduleVisitPhotoLighting(args, deps = {}) {
  if (args?.enabled === false) return;
  if (process.env.NODE_ENV === 'test' && !deps.dispatch) return;
  const hasPhotoIds = Array.isArray(args?.photoIds) && args.photoIds.some(Boolean);
  if ((!args?.runId && !hasPhotoIds) || !Array.isArray(args?.photos) || !args.photos.length) return;
  setImmediate(() => {
    tagVisitPhotoLighting(args, deps).catch((err) => {
      logger.warn?.(`[lawn-assessment] background photo lighting tag skipped for run ${args.runId || 'legacy'}: ${err.message}`);
    });
  });
}

module.exports = {
  LIGHTING_PROMPT_VERSION,
  normalizeLightingRows,
  tagVisitPhotoLighting,
  scheduleVisitPhotoLighting,
};
