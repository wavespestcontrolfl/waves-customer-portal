/**
 * Admin Lawn Assessment Routes
 *
 * Endpoints for technicians/admins to run AI-powered lawn health
 * assessments, review scores, and manage baselines.
 */

const crypto = require('crypto');
const express = require('express');
const router = express.Router();
const multer = require('multer');
const db = require('../models/db');
const { adminAuthenticate, requireTechOrAdmin, requireAdmin } = require('../middleware/admin-auth');
const { isTechnicianRequest, technicianCurrentVisitFilter, technicianServicesCustomer, TECH_DEAD_ASSIGNMENT_STATUSES } = require('../services/technician-visit-scope');
const logger = require('../services/logger');
const { parseTechIrrigationCapture, applyTechIrrigationCaptureToPrefs } = require('../services/tech-irrigation-capture');
const { parseTechMowingDayCapture, applyTechMowingDayCaptureToPrefs } = require('../services/tech-mowing-day-capture');
const lawnAssessment = require('../services/lawn-assessment');
const visitAssessment = require('../services/lawn-visit-assessment');
const visitInput = require('../services/lawn-visit-input');
const shotList = require('../services/lawn-photo-shots');
const { decodedBase64Bytes } = require('../utils/request-photo-validation');
const shotListLive = () => require('../config/feature-gates').gateEnvValue('GATE_LAWN_SHOT_LIST');
// GATE_LAWN_PHOTO_LABEL_PICK: the technician's customer-facing label for a photo (shot-list captures only).
const labelPickLive = () => shotListLive() && require('../config/feature-gates').lawnPhotoLabelPickLive();
// GATE_LAWN_SCORE_SCALE_V2 (owner 2026-10-24): the scale a new lawn read uses. A
// partial gates module (route test doubles) reads as off.
const scoreScaleV2Live = () => {
  const gates = require('../config/feature-gates');
  return typeof gates.lawnScoreScaleV2Live === 'function' && gates.lawnScoreScaleV2Live();
};
const lightMatchLive = () => Boolean(require('../config/feature-gates').lawnPhotoLightMatchLive());
const visitResult = require('../services/lawn-visit-result');
const visitScores = require('../services/lawn-visit-scores');
const visitRuns = require('../services/lawn-visit-runs');
const visitDelivery = require('../services/lawn-visit-delivery');
const KnowledgeBridge = require('../services/knowledge-bridge');
const LawnIntel = require('../services/lawn-intelligence');
const { withConcurrency, mergePhotoComposites } = require('../services/lawn-photo-merge');
const { visitSeasonAdjust } = require('../services/service-report/lawn-seasonality');
const { fetchRecentMinTempF } = require('../services/service-report/application-conditions');
const { loadCustomerGrassContext, GRASS_SOURCE, photoAiWritesGrass } = require('../services/lawn-grass-context');
const { getProtocolWindowContext, summarizeProtocolContext } = require('../services/lawn-protocol-operating-layer');
const { visitProtocolQuery } = require('../services/lawn-program');
const { applyCustomerSearchFilter, normalizedSearch } = require('../services/customer-list-search');
const photoLightMatch = require('../services/lawn-photo-light-match');
const { NO_OBSERVATIONS } = require('../services/lawn-visit-customer-copy');
const lightingTagger = require('../services/lawn-visit-lighting-tagger');
const { buildPreSprayPhotoBrief } = require('../services/lawn-prespray-brief');
const {
  createRecentAssessDedupeMiddleware,
  visitPhotoFingerprint,
  notesFingerprint,
} = require('../services/lawn-assess-dedupe');

function buildTechManualAnalysis({ customerId, serviceId, photos, shotListEnabled, scale2 }) {
  const promptVersion = shotListEnabled ? 'lawn-visit-v1-shot-list-lighting-scale2' : 'lawn-visit-v1-lighting-scale2';
  const contextHash = crypto.createHash('sha256')
    .update(`tech-scored:${customerId}:${serviceId || ''}:${photos.length}:${promptVersion}`)
    .digest('hex');
  return {
    status: 'tech_scored',
    reason: null,
    scoreSource: 'tech',
    provider: null,
    model: null,
    fallbackUsed: false,
    failures: [],
    usage: null,
    raw: null,
    latencyMs: 0,
    promptVersion,
    contextHash,
    photoQuality: photos.map((_, idx) => ({ photo: idx + 1, quality: 'adequate', issue: 'none' })),
    findings: [],
    severities: null,
    scores: {},
    grassType: null,
    observations: NO_OBSERVATIONS,
    ...(scale2 ? { scoreScale: 2 } : {}),
  };
}

const EMPTY_TECH_DISPLAY_SCORES = Object.freeze({
  turf_density: null,
  weed_suppression: null,
  color_health: null,
  fungus_control: null,
  thatch_level: null,
  stress_damage: null,
  observations: NO_OBSERVATIONS,
});

function resolveTechOrVisitScores({ visitAnalysis, visitAssessmentEnabled, techScoringMode, seasonAdjust }) {
  if (techScoringMode) {
    const techComposite = visitAssessmentEnabled
      ? { observations: NO_OBSERVATIONS }
      : { ...EMPTY_TECH_DISPLAY_SCORES, score_source: 'tech' };
    return {
      mergedComposite: {},
      displayScores: visitAssessmentEnabled ? null : techComposite,
      adjustedScores: techComposite,
      overallScore: null,
      analyzedCount: 0,
    };
  }
  return visitScores.scoreVisit(visitAnalysis, { seasonAdjust, calculateOverallScore });
}

function shouldRecordLegacyCalibration(aiScores) {
  if (!aiScores || aiScores.score_source === 'tech') return false;
  return ['turf_density', 'weed_suppression', 'color_health', 'fungus_control', 'thatch_level', 'stress_damage']
    .some((key) => aiScores[key] != null && aiScores[key] !== '' && Number.isFinite(Number(aiScores[key])));
}

async function resolveScaleStamp({ db, scale2Live, visitAnalysis, techScoringMode }) {
  if (visitAnalysis?.scoreScale === 2) return { score_scale: 2 };
  if (techScoringMode && scale2Live && await db.schema.hasColumn('lawn_assessments', 'score_scale')) {
    return { score_scale: 2 };
  }
  return {};
}

function parseAssessModes(body = {}) {
  const preSprayMode = body.preSpray === true;
  return { preSprayMode, techScoringMode: !preSprayMode && body.scoringMode === 'tech' };
}

function preSprayPhotoBriefField(visitRun, assessment) {
  const brief = visitRun ? buildPreSprayPhotoBrief(visitRun, assessment) : null;
  return brief ? { preSprayPhotoBrief: brief } : {};
}

async function analyzeOrBuildTechVisit({ db, scale2Live, customerId, serviceId, scheduledService = null, propertyHistoryEnabled = false, photos, shotListEnabled, techScoringMode, visionContext, timeoutMs, skipReferee = false }) {
  const scale2 = scale2Live && await db.schema.hasColumn('lawn_assessments', 'score_scale');
  if (techScoringMode) {
    const visitAnalysis = buildTechManualAnalysis({ customerId, serviceId, photos, shotListEnabled, scale2 });
    return { visitAnalysis, ...visitResult.photoRowInputs(visitAnalysis) };
  }
  const priorPhotos = scheduledService
    ? await require('../services/lawn-photo-progression').loadLastVisitComparisonImagesForVisit(scheduledService, {
      knex: db,
      photoService: PhotoService,
      propertyHistoryEnabled,
      lightMatchLive: lightMatchLive(),
      onError: (err) => logger.warn(`[lawn-assessment] prior comparison photos skipped for ${serviceId}: ${err.message}`),
    })
    : [];
  const visitAnalysis = await visitAssessment.analyzeVisit({
    photos, priorPhotos, visionContext, shotList: shotListEnabled, scale2, timeoutMs, skipReferee,
  });
  const checked = visitInput.validateVisitPhotos(photos, { shotList: shotListEnabled });
  const enrichedAnalysis = {
    ...visitAnalysis,
    photoFingerprint: visitPhotoFingerprint(photos, checked.zones || []),
    notesHash: notesFingerprint(visionContext?.technicianNotes),
  };
  return { visitAnalysis: enrichedAnalysis, ...visitResult.photoRowInputs(visitAnalysis) };
}

async function attachRunPhotosAndLighting({ visitRun, photoRowsByIndex, db, techScoringMode, photos, zones }) {
  const photoIds = photoRowsByIndex.map((row) => row?.id || null);
  let updated = visitRun;
  if (visitRun) {
    try {
      updated = (await visitRuns.attachRunPhotos(visitRun.id, photoIds, db)) || visitRun;
    } catch (attachErr) {
      logger.error(`[lawn-assessment] visit run photo ids attach failed: ${attachErr.message}`);
    }
  }
  if (techScoringMode) {
    lightingTagger.scheduleVisitPhotoLighting({ runId: updated?.id || null, photos, photoIds, zones: zones || [] });
  }
  return updated;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ORIGINAL_PHOTO_BYTES = 20 * 1024 * 1024;
const originalPhotoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_ORIGINAL_PHOTO_BYTES, files: 1, fields: 0 },
}).single('photo');

function runOriginalPhotoUpload(req, res) {
  return new Promise((resolve, reject) => {
    originalPhotoUpload(req, res, (err) => (err ? reject(err) : resolve()));
  });
}

async function authorizeOriginalPhotoUpload(req, photoId) {
  const row = await db('lawn_assessment_photos as lap')
    .leftJoin('lawn_assessments as la', 'lap.assessment_id', 'la.id')
    .where('lap.id', photoId)
    .first('lap.*', 'la.service_id as assessment_service_id');
  if (!row) return null;
  if (!(await technicianServicesCustomer(req, row.customer_id))) return null;
  if (row.assessment_service_id) {
    const owned = await technicianCurrentVisitFilter(
      req,
      db('scheduled_services').where('scheduled_services.id', row.assessment_service_id),
    ).first('scheduled_services.id');
    if (!owned) return null;
  }
  return row;
}

async function assertOriginalPhotoStillOwned(req, trx, photoRow) {
  if (photoRow.assessment_service_id) {
    await assertVisitStillOwned(req, trx, photoRow.assessment_service_id);
  } else {
    await assertCustomerVisitStillOwned(req, trx, photoRow.customer_id);
  }
  return true;
}

async function uploadAssessPhotoToS3({ photoData, assessmentId, customerId, index, mimeType, ext }) {
  if (!PhotoService || !config.s3?.bucket) return { s3Key: null, photoBuffer: null };
  try {
    const uploadResult = await PhotoService.getUploadUrl(assessmentId, `lawn_${index}`, ext);
    const s3Key = uploadResult.key;
    const photoBuffer = Buffer.from(photoData, 'base64');
    const metadata = { assessmentId, customerId, photoIndex: String(index) };
    if (typeof PhotoService.putPhotoBuffer === 'function') {
      await PhotoService.putPhotoBuffer(s3Key, photoBuffer, mimeType, metadata);
    } else {
      const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
      const s3 = new S3Client({
        region: config.s3.region,
        credentials: { accessKeyId: config.s3.accessKeyId, secretAccessKey: config.s3.secretAccessKey },
      });
      await s3.send(new PutObjectCommand({ Bucket: config.s3.bucket, Key: s3Key, Body: photoBuffer, ContentType: mimeType, Metadata: metadata }));
    }
    return { s3Key, photoBuffer };
  } catch (s3Err) {
    logger.error(`[lawn-assessment] S3 upload failed for photo ${index}: ${s3Err.message}`);
    return { s3Key: null, photoBuffer: null };
  }
}

function scheduleAssessLightMatch(photoRecord, photoBuffer) {
  if (!photoRecord?.id || !photoBuffer || !PhotoService?.putPhotoBuffer || !config.s3?.bucket) return;
  if (!photoLightMatch.isOverviewLightMatchZone(photoRecord.zone)) return;
  setImmediate(() => {
    photoLightMatch.lightMatchAssessPhoto({
      photoRow: photoRecord,
      buffer: photoBuffer,
      photoService: PhotoService,
      db,
    }).catch((err) => {
      logger.warn(`[lawn-assessment] background light-match skipped for ${photoRecord.id}: ${err.message}`);
    });
  });
}

let PhotoService;
try { PhotoService = require('../services/photos'); } catch { PhotoService = null; }
const config = require('../config');
const { etDateString, etParts } = require('../utils/datetime-et');

function applyLawnServiceFilter(query, alias = 'ss') {
  return query.where(function () {
    this.whereRaw(`LOWER(${alias}.service_type) LIKE ?`, ['%lawn%'])
      .orWhereRaw(`LOWER(${alias}.service_type) LIKE ?`, ['%waveguard%'])
      .orWhereRaw(`LOWER(${alias}.service_type) LIKE ?`, ['%fertiliz%'])
      .orWhereRaw(`LOWER(${alias}.service_type) LIKE ?`, ['%fungicide%'])
      .orWhereRaw(`LOWER(${alias}.service_type) LIKE ?`, ['%turf%']);
  });
}

// Four consolidated categories: Density 0.30 / Weed Cleanliness 0.25 /
// Color 0.25 / Stress+Damage 0.20. Stress/Damage folds in fungus + thatch, so
// they no longer carry their own weight. Pre-stress_damage rows fall back to
// min(fungus_control, thatch_level) — the same worst-stressor idea.
function calculateOverallScore(scores = {}) {
  const stress = Number(scores.stress_damage);
  const resolvedStress = Number.isFinite(stress)
    ? stress
    : Math.min(Number(scores.fungus_control) || 0, Number(scores.thatch_level) || 0);
  return Math.round(
    (Number(scores.turf_density) || 0) * 0.30 +
    (Number(scores.weed_suppression) || 0) * 0.25 +
    (Number(scores.color_health) || 0) * 0.25 +
    resolvedStress * 0.20
  );
}

function parseJsonObject(value, fallback = {}) {
  if (value == null) return fallback;
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

function parseJsonArray(value, fallback = []) {
  if (value == null) return fallback;
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : fallback;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

function normalizeAssessmentRow(row) {
  if (!row) return null;
  return {
    ...row,
    photos: parseJsonArray(row.photos),
    composite_scores: parseJsonObject(row.composite_scores),
    adjusted_scores: parseJsonObject(row.adjusted_scores),
    divergence_flags: parseJsonArray(row.divergence_flags),
    stress_flags: parseJsonObject(row.stress_flags, null),
    protocol_field_checks: parseJsonObject(row.protocol_field_checks, null),
  };
}

function applyServiceAssessmentOrder(query) {
  return query
    .orderBy('created_at', 'desc')
    .orderBy('updated_at', 'desc');
}

function scoreValue(value, fallback = 0) {
  const n = Number(value);
  if (Number.isFinite(n)) return Math.max(0, Math.min(100, Math.round(n)));
  const f = Number(fallback);
  return Number.isFinite(f) ? Math.max(0, Math.min(100, Math.round(f))) : 0;
}

function finiteNumberOrNull(value) {
  if (value === '' || value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// /confirm's legacy (no-run) branch. Owner ruling 2026-10-04 (replaces the
// 2026-09-24 read-only ruling): the technician may change any score until the
// assessment is confirmed. A score is, in order: the number posted in this
// request, the value already saved in the row's column (the AI read, or an
// earlier entry), then the AI's read. A key posted as null/blank goes back to
// the AI's read. With no entry and no AI read, Stress/Damage falls back to
// the prior derivation: worst of the fungus + thatch scores and the AI
// worst-spot floor stored at /assess (which already folds in
// insect/drought/mechanical and the worst per-photo disease/thatch).
// Pre-stress_damage rows (null floor) fall back to worst-of(fungus, thatch)
// — never 0.
const LEGACY_SCORE_KEYS = ['turf_density', 'weed_suppression', 'color_health', 'fungus_control', 'thatch_level', 'stress_damage'];
// The AI's read for a legacy (no-run) row: the adjusted_scores snapshot /assess
// wrote (a pending save never rewrites it). A missing or score-less snapshot
// (very old rows, or a normalized {}) falls back to the columns. One helper
// for /confirm and the reload response, so the drawer and server agree.
function legacyAiRead(assessment) {
  const snapshot = parseJsonObject(assessment.adjusted_scores, null);
  const hasScores = snapshot && LEGACY_SCORE_KEYS.some((key) => key in snapshot);
  return hasScores ? snapshot : null;
}
function legacyAiScores(assessment) {
  const aiRead = legacyAiRead(assessment);
  return Object.fromEntries(LEGACY_SCORE_KEYS.map((key) => {
    const value = aiRead ? aiRead[key] : assessment[key];
    return [key, value == null || value === '' ? null : scoreValue(value)];
  }));
}

// Whether a legacy Stress is a real value (AI-read or typed now) rather than
// a derivation — only a real value is stored on a pending save.
function legacyStressIsFixed(assessment, adjustedScores) {
  const aiRead = legacyAiRead(assessment);
  const ai = aiRead ? aiRead.stress_damage : assessment.stress_damage;
  const typedStress = adjustedScores?.stress_damage;
  const stressCleared = adjustedScores != null && Object.prototype.hasOwnProperty.call(adjustedScores, 'stress_damage')
    && !(typedStress != null && typedStress !== '' && Number.isFinite(Number(typedStress)));
  const earlierEntry = aiRead && !stressCleared && assessment.stress_damage != null && assessment.stress_damage !== '';
  return (ai != null && ai !== '') || earlierEntry
    || (typedStress != null && typedStress !== '' && Number.isFinite(Number(typedStress)));
}

function legacyConfirmFinalScores(assessment, adjustedScores) {
  // The AI's read is the adjusted_scores snapshot /assess wrote; a pending
  // save never rewrites it, so a technician's earlier fill (stored in the
  // columns) stays correctable. Very old rows without a snapshot fall back to
  // the columns.
  const aiRead = legacyAiRead(assessment);
  const aiValue = (key) => (aiRead ? aiRead[key] : assessment[key]);
  const aiKnown = (key) => aiValue(key) != null && aiValue(key) !== '';
  const aiScore = (key) => (aiKnown(key) ? scoreValue(aiValue(key)) : null);
  // The drawer posts only typed keys, so an omitted key keeps what the row
  // already holds (the AI read or an earlier entry), else stays unknown
  // (null) — never scoreValue's 0 default.
  const typed = (key) => adjustedScores?.[key] != null && adjustedScores[key] !== ''
    && Number.isFinite(Number(adjustedScores[key]));
  // A key posted as null/blank clears an earlier entry; an omitted key keeps it.
  const cleared = (key) => adjustedScores != null && Object.prototype.hasOwnProperty.call(adjustedScores, key) && !typed(key);
  const saved = (key) => (!cleared(key) && assessment[key] != null && assessment[key] !== '' ? scoreValue(assessment[key]) : null);
  const finalScores = Object.fromEntries(
    ['turf_density', 'weed_suppression', 'color_health', 'fungus_control', 'thatch_level']
      .map((key) => [key, typed(key) ? scoreValue(adjustedScores[key]) : (saved(key) ?? aiScore(key))]),
  );
  if (typed('stress_damage')) {
    finalScores.stress_damage = scoreValue(adjustedScores.stress_damage);
    return finalScores;
  }
  // A stored Stress is real: the AI's read, or the technician's entry. A
  // pending save stores Stress only when it is real (legacyStressIsFixed),
  // and a confirmed row never reaches here (confirmLegacyAssessment).
  if (saved('stress_damage') != null) {
    finalScores.stress_damage = saved('stress_damage');
    return finalScores;
  }
  if (aiKnown('stress_damage')) {
    finalScores.stress_damage = aiScore('stress_damage');
    return finalScores;
  }
  // Derive from the KNOWN components only, with the 95 floor.
  const parts = [finalScores.fungus_control, finalScores.thatch_level, 95].filter((v) => v != null);
  finalScores.stress_damage = Math.min(...parts);
  return finalScores;
}

function normalizeProtocolFieldChecks(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const errors = [];
  const irrigationStatus = source.irrigation_status || source.irrigationStatus || null;
  if (irrigationStatus != null && !['good', 'dry', 'wet', 'unknown'].includes(irrigationStatus)) {
    errors.push('irrigation_status must be one of: good, dry, wet, unknown');
  }

  const irrigationInchesPerWeek = finiteNumberOrNull(source.irrigation_inches_per_week ?? source.irrigationInchesPerWeek);
  if (irrigationInchesPerWeek != null && (irrigationInchesPerWeek < 0 || irrigationInchesPerWeek > 5)) {
    errors.push('irrigation_inches_per_week must be between 0 and 5 inches');
  }

  const thatchMeasurementIn = finiteNumberOrNull(source.thatch_measurement_in ?? source.thatchMeasurementIn);
  if (thatchMeasurementIn != null && (thatchMeasurementIn < 0 || thatchMeasurementIn > 12)) {
    errors.push('thatch_measurement_in must be between 0 and 12 inches');
  }

  const chinchCountPerSqft = finiteNumberOrNull(source.chinch_count_per_sqft ?? source.chinchCountPerSqft);
  if (chinchCountPerSqft != null && (chinchCountPerSqft < 0 || chinchCountPerSqft > 500)) {
    errors.push('chinch_count_per_sqft must be between 0 and 500');
  }

  const soilKPpm = finiteNumberOrNull(source.soil_k_ppm ?? source.soilKPpm);
  if (soilKPpm != null && (soilKPpm < 0 || soilKPpm > 5000)) {
    errors.push('soil_k_ppm must be between 0 and 5000');
  }

  const notes = source.protocol_field_notes ?? source.notes ?? null;
  if (notes != null && String(notes).length > 3000) {
    errors.push('protocol_field_notes must be 3000 characters or fewer');
  }

  const normalized = {
    irrigation_status: irrigationStatus,
    irrigation_inches_per_week: irrigationInchesPerWeek,
    thatch_measurement_in: thatchMeasurementIn,
    chinch_count_per_sqft: chinchCountPerSqft,
    chinch_float_test_done: source.chinch_float_test_done === true || source.chinchFloatTestDone === true,
    nematode_assay_flag: source.nematode_assay_flag === true || source.nematodeAssayFlag === true,
    soil_k_ppm: soilKPpm,
    large_patch_history_observed: source.large_patch_history_observed === true || source.largePatchHistoryObserved === true,
    protocol_field_notes: notes == null ? null : String(notes),
  };

  return { errors, normalized };
}

async function persistProtocolFieldChecks({ assessment, checks, trx = db }) {
  if (!assessment?.id || !checks) return null;
  const assessmentCols = await trx('lawn_assessments').columnInfo().catch(() => ({}));
  const update = { updated_at: new Date() };
  for (const [key, value] of Object.entries(checks)) {
    if (!assessmentCols[key] || value === undefined) continue;
    // The manual irrigation_status input has been retired from the tech UI, so it
    // now arrives null. Don't clobber a previously-recorded status with that null —
    // only write it when an actual value is present (mirrors the turf-profile guard below).
    if (key === 'irrigation_status' && value == null) continue;
    update[key] = value;
  }
  if (assessmentCols.protocol_field_checks) update.protocol_field_checks = JSON.stringify(checks);
  if (Object.keys(update).length > 1) {
    await trx('lawn_assessments').where({ id: assessment.id }).update(update);
  }

  const turfCols = await trx('customer_turf_profiles').columnInfo().catch(() => ({}));
  if (!Object.keys(turfCols).length) return update;
  const profileUpdate = { updated_at: new Date() };
  if (checks.irrigation_status && turfCols.irrigation_status) profileUpdate.irrigation_status = checks.irrigation_status;
  if (checks.irrigation_inches_per_week != null && turfCols.irrigation_inches_per_week) {
    profileUpdate.irrigation_inches_per_week = checks.irrigation_inches_per_week;
  }
  if (checks.thatch_measurement_in != null && turfCols.thatch_measurement_in) {
    profileUpdate.thatch_measurement_in = checks.thatch_measurement_in;
  }
  if (checks.thatch_measurement_in != null && turfCols.last_thatch_checked_at) {
    profileUpdate.last_thatch_checked_at = assessment.service_date || new Date();
  }
  if (checks.chinch_float_test_done && turfCols.last_chinch_checked_at) {
    profileUpdate.last_chinch_checked_at = assessment.service_date || new Date();
  }
  if (checks.soil_k_ppm != null && turfCols.soil_k_ppm) profileUpdate.soil_k_ppm = checks.soil_k_ppm;
  if (checks.nematode_assay_flag && turfCols.nematode_assay_flag) profileUpdate.nematode_assay_flag = true;
  if (checks.nematode_assay_flag && turfCols.last_nematode_flagged_at) {
    profileUpdate.last_nematode_flagged_at = assessment.service_date || new Date();
  }
  if (checks.large_patch_history_observed && turfCols.large_patch_history) profileUpdate.large_patch_history = true;
  if (turfCols.last_protocol_assessment_id) profileUpdate.last_protocol_assessment_id = assessment.id;

  if (Object.keys(profileUpdate).length > 1) {
    await trx('customer_turf_profiles')
      .insert({ customer_id: assessment.customer_id, ...profileUpdate })
      .onConflict('customer_id')
      .merge(profileUpdate);
  }
  return update;
}

function customerVisibleForQualityCheck(qualityCheck = {}) {
  if (!qualityCheck || typeof qualityCheck !== 'object') return true;
  return qualityCheck.passed !== false;
}

let hasServiceRecordColumnPromise = null;
function hasAssessmentServiceRecordColumn() {
  if (!hasServiceRecordColumnPromise) {
    hasServiceRecordColumnPromise = db.schema
      .hasColumn('lawn_assessments', 'service_record_id')
      .catch(() => false);
  }
  return hasServiceRecordColumnPromise;
}

async function resolveAssessmentServiceRecordId(assessment, { propertyHistoryEnabled } = {}) {
  if (!assessment) return null;
  if (assessment.service_record_id) return assessment.service_record_id;
  if (!assessment.service_id) return null;

  const serviceRecord = await db('service_records')
    .where({ scheduled_service_id: assessment.service_id })
    .orderBy('created_at', 'desc')
    .first();
  if (!serviceRecord?.id) return null;

  if (await hasAssessmentServiceRecordColumn()) {
    if (propertyHistoryEnabled) {
      const linked = await lawnAssessment.linkAssessmentServiceRecord({ assessment, serviceRecordId: serviceRecord.id }, { knex: db });
      if (linked) Object.assign(assessment, linked);
    } else await db('lawn_assessments')
      .where({ id: assessment.id })
      .update({ service_record_id: serviceRecord.id, updated_at: new Date() })
      .returning('*')
      .then(([linked]) => Object.assign(assessment, linked))
      .catch((err) => logger.error(`[lawn-assessment] service_record_id back-link failed: ${err.message}`));
  }
  return serviceRecord.id;
}

async function attachOutcomePhotoRefs(outcome, assessmentId) {
  if (!outcome) return;
  try {
    // setOutcomeBestPhotoKey: a re-elected best photo on an already-scored
    // outcome atomically clears the vision-delta fields so the stored verdict
    // can never describe a photo pair the row no longer points at.
    const VisionDelta = require('../services/vision-delta');
    const bestPhoto = await db('lawn_assessment_photos')
      .where({ assessment_id: assessmentId, is_best_photo: true })
      .first();
    if (bestPhoto) {
      await VisionDelta.setOutcomeBestPhotoKey(outcome.id, 'post_best_photo_key', bestPhoto.s3_key);
    }
    if (outcome.pre_assessment_id) {
      const preBestPhoto = await db('lawn_assessment_photos')
        .where({ assessment_id: outcome.pre_assessment_id, is_best_photo: true })
        .first();
      if (preBestPhoto) {
        await VisionDelta.setOutcomeBestPhotoKey(outcome.id, 'pre_best_photo_key', preBestPhoto.s3_key);
      }
    }
  } catch (photoRefErr) {
    logger.error(`[lawn-assessment] Photo ref update on treatment_outcome failed: ${photoRefErr.message}`);
  }
}

router.use(adminAuthenticate);
router.use(requireTechOrAdmin);

// The analysis above is long-running (photo checks + model calls): dispatch
// can reassign or cancel the visit meanwhile. Re-check the canonical
// assignment under a row lock inside the insert transaction so persistence
// and reassignment serialize (codex #5568 r6 P1). Admins pass.
async function assertVisitStillOwned(req, trx, serviceId) {
  if (!serviceId || !isTechnicianRequest(req)) return;
  const owned = await technicianCurrentVisitFilter(
    req,
    trx('scheduled_services').where('scheduled_services.id', serviceId),
  ).forUpdate().first('scheduled_services.id');
  // status for the /confirm catch, statusCode + isOperational for the shared
  // error handler /assess falls through to (otherwise a 500).
  if (!owned) throw Object.assign(new Error('serviceId not found'), { status: 404, statusCode: 404, isOperational: true });
}

// The same fence for a row with no visit: some current visit of this
// technician's for the customer, under its row lock.
async function assertCustomerVisitStillOwned(req, trx, customerId) {
  if (!isTechnicianRequest(req)) return;
  const owned = customerId ? await technicianCurrentVisitFilter(
    req,
    trx('scheduled_services').where('scheduled_services.customer_id', customerId),
  ).forUpdate().first('scheduled_services.id') : null;
  if (!owned) throw Object.assign(new Error('Assessment not found'), { status: 404, statusCode: 404, isOperational: true });
}

// =========================================================================
// GET /customers — list lawn care customers (active lawn service)
// =========================================================================
router.get('/customers', async (req, res, next) => {
  try {
    const { q } = req.query;
    const today = etDateString();

    let query;
    // A technician sees only the lawn stops on their OWN route today (codex
    // #5568 r1 P1): the unscoped list handed every technician the name,
    // phone, email and address of every lawn customer scheduled that day,
    // and the no-schedule fallback was the whole lawn customer directory.
    const ownRoute = (q) => (isTechnicianRequest(req)
      ? q.where('ss.technician_id', req.technicianId).whereNotIn('ss.status', TECH_DEAD_ASSIGNMENT_STATUSES)
      : q);
    const hasScheduled = await ownRoute(applyLawnServiceFilter(
      db('scheduled_services as ss')
        .where('ss.scheduled_date', today)
        .whereNotIn('ss.status', ['cancelled', 'completed']),
      'ss'
    )).first();

    if (!hasScheduled && isTechnicianRequest(req)) {
      return res.json({ customers: [] });
    }

    if (hasScheduled) {
      query = ownRoute(applyLawnServiceFilter(
        db('scheduled_services as ss')
          .join('customers as c', 'ss.customer_id', 'c.id')
          .where('ss.scheduled_date', today)
          .whereNotIn('ss.status', ['cancelled', 'completed'])
          .select(
            'c.id', 'c.first_name as firstName', 'c.last_name as lastName',
            'c.email', 'c.phone', 'c.address_line1 as address',
            'ss.id as serviceId',
            'ss.service_type as serviceType', 'ss.window_start as windowStart'
          ),
        'ss'
      )).orderBy('ss.window_start', 'asc');
    } else {
      query = db('customers as c')
        .leftJoin('customer_turf_profiles as ctp', function () {
          this.on('ctp.customer_id', '=', 'c.id').andOn(db.raw('ctp.active = true'));
        })
        .select(
          'c.id', 'c.first_name as firstName', 'c.last_name as lastName',
          'c.email', 'c.phone', 'c.address_line1 as address'
        )
        // An archived customer (often a merged duplicate with the same name) is not offered.
        .whereNull('c.deleted_at')
        .where(function () {
          this.whereNotNull('ctp.id')
            .orWhereNotNull('c.waveguard_tier')
            .orWhereNotNull('c.lawn_type');
        })
        .orderBy('c.last_name', 'asc');
    }

    const cleanedQ = normalizedSearch(q);
    if (cleanedQ) {
      const isAdmin = !isTechnicianRequest(req);
      query = applyCustomerSearchFilter(query, cleanedQ, {
        homes: isAdmin,
        secondaryContacts: isAdmin,
        tableAlias: 'c',
      });
    }

    const customers = await query.limit(50);
    res.json({ customers });
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// POST /assess — upload photos + run AI analysis
// Body: { customerId, serviceId?, photos: [{ data: base64, mimeType }] }
//
// serviceId is optional for backwards compat: the fallback customer
// picker (when no scheduled services exist today) has no service to
// pass. When provided, it must belong to customerId — otherwise we
// reject so a tech can't accidentally attach one customer's assessment
// to another customer's appointment.
// =========================================================================
// Cloudflare fronts the portal API and answers 524 to the technician once an
// origin response passes 100 s, while the AI calls below kept running against
// the dispatcher's 4-minute default budget (and the legacy Gemini scorer had no
// deadline at all). The whole AI phase of one /assess request now shares this
// wall-clock budget (85 s = 35 s Neon + 25 s Flash + 25 s OpenAI), leaving
// room for the photo upload and DB work before Cloudflare's 100 s limit; a
// photo that misses it falls to the existing "enter scores manually" path.
const LAWN_ASSESS_AI_BUDGET_MS = 85 * 1000;

const recentAssessDedupe = createRecentAssessDedupeMiddleware({
  db,
  logger,
  visitInput,
  visitRuns,
  shotList,
  visitAssessmentLive: () => require('../config/feature-gates').gateEnvValue('GATE_LAWN_VISIT_ASSESSMENT'),
  refereeLive: () => Boolean(require('../config/feature-gates').lawnAssessmentRefereeLive?.()),
  shotListLive,
  labelPickLive,
  scoreScaleV2Live,
  parseAssessModes,
  technicianServicesCustomer,
  technicianCurrentVisitFilter,
  parseJsonObject,
  preSprayPhotoBriefField,
});

function maybeReuseRecentAssess(req, res, next) {
  return recentAssessDedupe(req, res, next);
}

router.use('/assess', maybeReuseRecentAssess);

router.post('/assess', async (req, res, next) => {
  try {
    const { customerId, serviceId, photos } = req.body;
    const { preSprayMode, techScoringMode } = parseAssessModes(req.body);
    // What is left of the budget when a call starts; zero or less once it has
    // run out, which the services read as "skip the call" (a queued photo in
    // the pool below then takes the manual-scores path instead of a fresh call).
    const aiDeadline = Date.now() + LAWN_ASSESS_AI_BUDGET_MS;
    const aiTimeoutMs = () => aiDeadline - Date.now();
    const propertyHistoryEnabled = require('../config/feature-gates').gateEnvValue('GATE_LAWN_PROPERTY_HISTORY');
    // GATE_LAWN_VISIT_ASSESSMENT (services/lawn-visit-assessment.js): one
    // multimodal call over every photo of the visit in place of the per-photo
    // quality gate + parallel scorer below. Decided once per request.
    const visitAssessmentEnabled = require('../config/feature-gates').gateEnvValue('GATE_LAWN_VISIT_ASSESSMENT');
    const skipLegacyQualityAndPhoto = visitAssessmentEnabled || techScoringMode;
    // GATE_LAWN_SHOT_LIST (services/lawn-photo-shots.js): the eight-shot photo
    // contract (cap 8, shot keys as zones, per-shot maximum), the zone-weighted
    // legacy merge and the front-first hero photo. Decided once per request;
    // off = every line below behaves exactly as before.
    const shotListEnabled = shotListLive();
    const labelPick = labelPickLive();

    if (!customerId) return res.status(400).json({ error: 'customerId is required' });
    if (!photos || !photos.length) return res.status(400).json({ error: 'At least one photo is required' });
    // Technician scope: only a customer on the technician's current/recent
    // route. 404, not 403 — existence must not leak (same contract as the
    // schedule and customer routers).
    if (!(await technicianServicesCustomer(req, customerId))) return res.status(404).json({ error: 'Customer not found' });
    // Gate on: up to six photos, each optionally labeled with the zone the
    // technician shot (front / close_up / trouble) — the only source of a zone claim.
    const visitPhotos = visitAssessmentEnabled ? visitInput.validateVisitPhotos(photos, { shotList: shotListEnabled }) : null;
    if (visitPhotos?.error) return res.status(400).json({ error: visitPhotos.error });
    // Gate off still records a chosen slot (photoFieldsAt below), so the
    // one-Front rule is enforced on this path too.
    if (!visitAssessmentEnabled && Array.isArray(photos)
      && photos.filter((photo) => visitInput.normalizePhotoZone(photo?.zone) === 'front').length > 1) {
      return res.status(400).json({ error: 'Only one photo can be the Front photo' });
    }
    // Shot list on, visit assessment off: the per-photo path has no photo-count
    // cap of its own, so the shot list brings the cap, the same raw-zone and
    // per-shot checks as the visit path (shotList.validateZones), and the size rule.
    if (shotListEnabled && !visitAssessmentEnabled && Array.isArray(photos)) {
      if (photos.length > shotList.SHOT_CAP) return res.status(400).json({ error: `At most ${shotList.SHOT_CAP} photos per visit` });
      const zoneCheck = shotList.validateZones(photos.map((photo) => photo?.zone));
      const sizeError = shotList.photoSizeError(photos.map((photo) => (typeof photo?.data === 'string' ? decodedBase64Bytes(photo.data) : 0)));
      const shotError = zoneCheck.error || sizeError;
      if (shotError) return res.status(400).json({ error: shotError });
    }

    // Verify customer exists. The premise AND the move stamp are read in one
    // transaction under the prefs advisory lock — a move committing between
    // two separate reads could pair the NEW stamp with the OLD in-memory
    // address, letting the final stamp comparison confirm the former lawn's
    // grass (codex gh-r47).
    const { customer, preAnalysisMoveStamp } = await db.transaction(async (trx) => {
      await trx.raw(
        'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
        ['property-preferences', String(customerId)],
      );
      const cust = await trx('customers').where({ id: customerId }).first();
      const prefs = cust ? await trx('property_preferences').where({ customer_id: customerId }).first('irrigation_home_changed_at') : null;
      return { customer: cust, preAnalysisMoveStamp: prefs?.irrigation_home_changed_at || null };
    });
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    // If serviceId is provided, validate it exists AND belongs to the
    // supplied customerId. 404 for missing, 400 for ownership mismatch
    // — different errors so the panel can surface the correct message.
    // Hoisted so the vision-context build can anchor season/protocol to the
    // validated visit's date instead of the current clock.
    let scheduledService = null;
    if (serviceId) {
      // A technician may bind the assessment only to a visit on their own
      // current/recent route — not another technician's visit for the same
      // customer (codex #5568 r4 P1).
      const svc = await technicianCurrentVisitFilter(req, db('scheduled_services').where('scheduled_services.id', serviceId)).first();
      if (!svc) return res.status(404).json({ error: 'serviceId not found' });
      if (svc.customer_id !== customerId) {
        return res.status(400).json({ error: 'serviceId does not belong to customerId' });
      }
      scheduledService = svc;
    }

    // Grass-confirmation freshness (codex #3565 gh-r45/r47): the customer
    // premise and move stamp above were snapshotted atomically BEFORE the
    // long-running analysis (a move committing mid-analysis must void the
    // confirmation); the linked visit stamped for a DIFFERENT premise than
    // the current home (a backfilled prior-address assessment) never
    // confirms the new home's grass.
    const fanoutPremise = require('../services/customer-address-fanout');
    const svcPremise = scheduledService ? {
      address_line1: scheduledService.service_address_line1,
      address_line2: scheduledService.service_address_line2,
      city: scheduledService.service_address_city,
      zip: scheduledService.service_address_zip,
    } : null;
    const svcPremiseUsable = !!(svcPremise
      && fanoutPremise.addressMatchKey(svcPremise.address_line1)
      && fanoutPremise.addressMatchKey(customer.address_line1));
    const assessedElsewhere = svcPremiseUsable
      && fanoutPremise.homesDiffer(svcPremise, { address_line1: customer.address_line1, address_line2: customer.address_line2, city: customer.city, zip: customer.zip });
    // After a RECORDED move, absence of premise evidence is not innocence:
    // photos backfilled against an unstamped legacy service could be of the
    // former lawn — confirmation then requires a usable service premise that
    // positively matches the current home (codex gh-r46). With no move on
    // record, an unstamped service stays confirmable as before.
    const premiseProven = preAnalysisMoveStamp
      ? (svcPremiseUsable && !assessedElsewhere)
      : !assessedElsewhere;

    // Photo quality gating — runs in parallel with a small cap so a
    // 3-photo upload doesn't pay 3× the latency of a 1-photo upload.
    // Gate on: no separate quality call — the visit model rates every photo
    // inside the one call, and every photo reaches it (replaced below).
    let qualityResults = skipLegacyQualityAndPhoto
      ? photos.map(() => ({ passed: true, issues: [] }))
      : await withConcurrency(photos, 3, (photo) =>
        LawnIntel.assessPhotoQuality(photo.data, photo.mimeType || 'image/jpeg', { timeoutMs: aiTimeoutMs() }),
      );

    // Track quality outcomes by ORIGINAL photo index. The downstream
    // photo-storage loop iterates `photos`, but AI runs only over
    // photos that passed quality — so we need an index map to align
    // AI results back to the original photo position.
    const passedIndices = qualityResults
      .map((q, i) => (q.passed ? i : -1))
      .filter((i) => i >= 0);
    const passedPhotos = passedIndices.map((i) => photos[i]);
    const failedPhotos = photos.filter((_, i) => !qualityResults[i].passed);

    // Every photo unusable: ask for a retake, store nothing. The gate-on
    // path reaches the same hold once the visit model has rated the photos.
    const allPhotosFailed = (results) => res.json({
      success: false,
      message: 'All photos failed quality check. Please retake with better lighting, closer to the lawn, avoiding shadows.',
      qualityResults: results.map((q, i) => ({ photoIndex: i, ...q })),
      photoCount: photos.length,
    });
    if (passedPhotos.length === 0 && failedPhotos.length > 0) return allPhotosFailed(qualityResults);

    // Use only photos that passed quality. Fallback path (quality
    // gate unavailable / no passes but no fails either) analyses
    // all photos — preserves the original behavior.
    const photosToAnalyze = passedPhotos.length > 0 ? passedPhotos : photos;
    const analyzedIndices = passedPhotos.length > 0
      ? passedIndices
      : photos.map((_, i) => i);

    // Context for the vision prompt: what we already know about this lawn/visit,
    // so the model reasons with it instead of guessing (grass type, season,
    // region, irrigation, mowing height, the tech's own notes, and the prior
    // visit). The photo stays the primary evidence — buildVisionPrompt tells the
    // model not to let context override what the image shows. All lookups are
    // best-effort; a miss just omits that line.
    // Anchor the visit to the scheduled service's date (a business event in
    // Eastern time) when we have one, else "now" in ET — never the raw server
    // clock (Railway is UTC), which would flip the month/season near a boundary.
    // Normalize whether pg hands back the DATE column as a 'YYYY-MM-DD' string or a
    // Date object — String(Date) is "Fri Jul 03 2026 …", which would fail the regex
    // and silently fall back to today's clock (defeating the whole schedule anchor).
    const rawScheduledDate = scheduledService?.scheduled_date;
    const scheduledDateStr = rawScheduledDate == null
      ? null
      : (rawScheduledDate instanceof Date
        ? rawScheduledDate.toISOString().slice(0, 10)
        : String(rawScheduledDate).slice(0, 10));
    const visitServiceDateStr = scheduledDateStr && /^\d{4}-\d{2}-\d{2}$/.test(scheduledDateStr)
      ? scheduledDateStr
      : etDateString(new Date());
    const visitDate = /^\d{4}-\d{2}-\d{2}$/.test(visitServiceDateStr)
      ? new Date(`${visitServiceDateStr}T12:00:00-05:00`)
      : new Date();
    const visitMonth = etParts(visitDate).month;
    const visionContext = {
      season: lawnAssessment.getSeason(visitMonth),
      month: visitMonth,
      region: 'Southwest Florida',
    };
    // Mowing height — only accept a value in the same 0.5–8 in range the completion
    // path enforces, so an out-of-range typed reading never biases the scoring.
    const turfHeightNum = Number(req.body.turfHeightIn);
    if (Number.isFinite(turfHeightNum) && turfHeightNum >= 0.5 && turfHeightNum <= 8) {
      visionContext.turfHeightIn = turfHeightNum;
    }
    if (req.body.technicianNotes) visionContext.technicianNotes = String(req.body.technicianNotes);
    // Canonical grass context — resolves the turf type + protocol track from the
    // profile OR the legacy customers.lawn_type, so a customer with only lawn_type
    // still gets a known grass type (and the right protocol track below) rather than
    // silently falling back to the prompt's St. Augustine default.
    let grassCtx = {};
    try { grassCtx = await loadCustomerGrassContext(customerId, db); } catch (err) { logger.warn(`[lawn-assessment] grass-context lookup failed: ${err.message}`); }
    if (grassCtx.grassTypeLabel) visionContext.grassType = grassCtx.grassTypeLabel;
    try {
      const turf = await db('customer_turf_profiles')
        .where({ customer_id: customerId })
        .first('irrigation_type', 'irrigation_inches_per_week');
      const irr = [];
      const irrType = grassCtx.irrigationSystem || turf?.irrigation_type;
      if (irrType) irr.push(String(irrType).replace(/_/g, ' '));
      if (turf?.irrigation_inches_per_week != null) irr.push(`${turf.irrigation_inches_per_week} in/wk`);
      if (irr.length) visionContext.irrigation = irr.join(', ');
    } catch (err) { logger.warn(`[lawn-assessment] irrigation context lookup failed: ${err.message}`); }
    try {
      // The PREVIOUS visit's summary — strictly a service SCHEDULED before this one.
      // lawn_assessments.service_date is the assessment RUN date (can be out of
      // schedule order on backfills), so bound by the linked scheduled_services
      // .scheduled_date (falling back to service_date only for rows with no
      // service_id), and never this same service, so a later/same-visit summary
      // can't leak in and bias the new score.
      const scopedPrior = propertyHistoryEnabled
        ? await require('../services/lawn-assessment-history').historyBeforeVisit({ customerId, scheduledService, throughVisitDate: visitServiceDateStr }, db)
        : null;
      const prior = propertyHistoryEnabled ? scopedPrior.previous : await db('lawn_assessments as la')
        .leftJoin('scheduled_services as ss', 'la.service_id', 'ss.id')
        .where('la.customer_id', customerId)
        .whereNotNull('la.ai_summary')
        .andWhere(function () {
          this.where('ss.scheduled_date', '<', visitServiceDateStr)
            .orWhere(function () { this.whereNull('la.service_id').andWhere('la.service_date', '<', visitServiceDateStr); });
        })
        .modify((q) => { if (serviceId) q.andWhere(function () { this.whereNull('la.service_id').orWhereNot('la.service_id', serviceId); }); })
        .orderByRaw('COALESCE(ss.scheduled_date, la.service_date) DESC')
        .first('la.ai_summary');
      if (prior?.ai_summary) visionContext.priorSummary = String(prior.ai_summary);
    } catch (err) { logger.warn(`[lawn-assessment] prior-summary context lookup failed: ${err.message}`); }

    // The products this visit's protocol calls for, plus their label
    // safety/irrigation notes. Knowing a herbicide is in the plan helps the model
    // read temporary chemical injury as treatment rather than disease; a fungicide
    // frames brown patches as being treated. Best-effort — protocol/catalog misses
    // just omit these lines.
    try {
      // Only claim planned products when we actually know the turf track — never
      // guess st_augustine, which would attribute the wrong protocol's products.
      // Gate on: perception never sees the planned products (they bias what
      // the model "sees"); reconciliation gets them at confirm instead.
      // A bahia lawn under v13 keeps its track identity but has no program to show (noProgram), so no
      // planned products are claimed for it either.
      const track = visitAssessmentEnabled || grassCtx.noProgram ? null : grassCtx.trackKey;
      // Honor the window the office linked on the appointment (catch-up / rescheduled
      // / manually-assigned visits): a keyed window overrides the date-derived one so
      // the model sees the products the tech is actually expected to apply.
      // The visit's own assignment rides with it (key and version too, not just the
      // window key), so a visit pinned to an older protocol version gets ITS
      // context, never a newer version's window by key collision.
      const protoCtx = track
        ? await getProtocolWindowContext(db, visitProtocolQuery({ serviceDate: visitDate, grassTrack: track, scheduledService }))
        : null;
      const structured = protoCtx ? summarizeProtocolContext(protoCtx) : null;
      // Only claim products we're CERTAIN were applied: default-in-plan AND
      // unconditional. A product carrying gates (ordinance / heat / disease-soil,
      // etc.) may be blocked at closeout, so without evaluating those gates here we
      // must not tell the vision model it was applied. Conservative by design — a
      // gated product just omits its line rather than risk a false "was treated" cue.
      const hasGates = (g) => (Array.isArray(g) ? g.length > 0 : !!g && typeof g === 'object' && Object.keys(g).length > 0);
      const plannedProducts = (structured?.products || [])
        .filter((p) => p.productName && p.defaultInPlan && !hasGates(p.gates));
      if (plannedProducts.length) {
        visionContext.productsApplied = plannedProducts.map((p) => (
          p.role ? `${p.productName} (${String(p.role).replace(/_/g, ' ')})` : p.productName
        ));
        const ids = [...new Set(plannedProducts.map((p) => p.productId).filter(Boolean))];
        if (ids.length) {
          const catalogRows = await db('products_catalog')
            .whereIn('id', ids)
            .select(
              'name',
              'customer_precaution_summary',
              'customer_safety_summary',
              'reentry_summary',
              'reentry_text',
              'irrigation_notes',
              'rei_hours',
            )
            .catch(() => []);
          const constraints = [];
          for (const c of catalogRows) {
            const bits = [];
            const safety = c.customer_precaution_summary || c.customer_safety_summary;
            if (safety) bits.push(String(safety).trim());
            const reentry = c.reentry_summary || c.reentry_text;
            if (reentry) bits.push(`re-entry: ${String(reentry).trim()}`);
            const reiHours = c.rei_hours == null ? null : Number(c.rei_hours);
            if (c.irrigation_notes) bits.push(`watering: ${String(c.irrigation_notes).trim()}`);
            else if (Number.isFinite(reiHours) && reiHours > 0) bits.push(`REI ${reiHours}h`);
            if (bits.length) constraints.push(`${c.name}: ${bits.join('; ')}`);
          }
          if (constraints.length) visionContext.labelConstraints = constraints.slice(0, 6);
        }
      }
    } catch (err) { logger.warn(`[lawn-assessment] protocol-products context lookup failed: ${err.message}`); }

    // Multi-photo AI runs in parallel with the same small cap. Each
    // analyzePhoto call is itself two vision-API calls (Claude +
    // Gemini) under the hood — capping at 3 keeps the upper bound
    // at 6 concurrent vision calls per /assess request, which is
    // well inside both providers' burst limits.
    const photoResults = skipLegacyQualityAndPhoto ? [] : await withConcurrency(photosToAnalyze, 3, (photo) =>
      lawnAssessment.analyzePhoto(photo.data, photo.mimeType || 'image/jpeg', visionContext, { timeoutMs: aiTimeoutMs() }),
    );

    // Map AI result back to original photo index. validResults preserves
    // the in-order list for averaging/divergence aggregation; resultByPhotoIndex
    // is the lookup the photo-storage loop uses to attach scores to the
    // correct photo row.
    let resultByPhotoIndex = {};
    for (let k = 0; k < photoResults.length; k++) {
      const result = photoResults[k];
      if (!result) continue;
      resultByPhotoIndex[analyzedIndices[k]] = result;
    }
    const validResults = photoResults.filter(Boolean);

    // If all photos failed analysis, return error but allow manual entry.
    // Gate on: a provider miss is a recorded 'unavailable' run, not an error —
    // the assessment row and its photos are still stored below.
    if (!skipLegacyQualityAndPhoto && !validResults.length) {
      return res.json({
        success: false,
        message: 'AI analysis failed for all photos. Please enter scores manually.',
        aiAvailable: false,
        photoCount: photos.length,
      });
    }

    // Average composites across all photos
    // Merge per-photo composites: average numeric, majority-vote categorical,
    // single-voice observations, and OR the overwatering_signal across photos.
    // (See mergePhotoComposites — majority vote replaced first-valid-wins so a
    // fungicide/dethatch gate can't unlock on photo 0 alone.)
    // Gate on: the one call over every photo of the visit. Its per-photo
    // quality read replaces the placeholder rows above for the storage loop;
    // its scores are derived once the seasonal factor is known (scoreVisit).
    let visitAnalysis = null;
    let mergedComposite = {};
    let displayScores;
    if (visitAssessmentEnabled) {
      let allPoor;
      ({ visitAnalysis, qualityResults, resultByPhotoIndex, allPoor } = await analyzeOrBuildTechVisit({
        db, scale2Live: scoreScaleV2Live(), customerId, serviceId, scheduledService, propertyHistoryEnabled,
        photos, shotListEnabled, techScoringMode, visionContext, timeoutMs: aiTimeoutMs(), skipReferee: preSprayMode,
      }));
      if (allPoor) return allPhotosFailed(qualityResults);
    } else if (!techScoringMode) {
      const resultZones = [];
      photoResults.forEach((result, k) => {
        if (result) resultZones.push(visitInput.normalizePhotoZone(photos[analyzedIndices[k]]?.zone, { shotList: true }));
      });
      mergedComposite = mergePhotoComposites(validResults, shotListEnabled ? { zones: resultZones } : undefined);
      displayScores = lawnAssessment.mapToDisplayScores(mergedComposite);
    }

    // Determine season and apply adjustment. Prefer a WEATHER-driven normalization —
    // St. Augustine slows by actual cold, not the calendar — using the customer's
    // recent overnight lows. Falls back to the legacy month bucket on any miss.
    // Use the SAME visit month (scheduled service date, ET) the prompt used, so the
    // model and the persisted score normalization agree — not the UTC server clock.
    const now = new Date();
    const month = visitMonth;
    const season = lawnAssessment.getSeason(month);
    // fetchRecentMinTempF returns the trailing window ending TODAY, so it only makes
    // sense for a visit being analyzed same-day. For a backfilled/non-today visit,
    // today's warm/cold nights would wrongly override the visit month's dormancy
    // fallback — so skip the weather read and let the month bucket drive the season.
    const visitIsToday = visitServiceDateStr === etDateString(now);
    let recentMinTempF = null;
    if (visitIsToday) {
      try {
        const cust = await db('customers').where({ id: customerId }).select('latitude', 'longitude').first();
        if (cust && Number.isFinite(Number(cust.latitude)) && Number.isFinite(Number(cust.longitude))) {
          recentMinTempF = await fetchRecentMinTempF({ latitude: Number(cust.latitude), longitude: Number(cust.longitude) });
        }
      } catch (err) { logger.warn(`[lawn-assessment] recent-temp lookup failed: ${err.message}`); }
    }
    // GATE_LAWN_NO_SEASON_BOOST (owner 2026-10-24): store the model's turf_density and
    // color_health unboosted — the prompt already asks for color "for the season", so the
    // multiplier counted the season twice. Identity on both the one-call and legacy paths;
    // the season itself still drives report wording and the progress-engine season gates.
    const seasonAdjust = visitSeasonAdjust({
      month,
      recentMinTempF,
      calendarAdjust: lawnAssessment.applySeasonalAdjustment,
      noBoost: require('../config/feature-gates').lawnNoSeasonBoostLive(),
    });

    // Check if this is the first assessment (baseline)
    let isBaseline;
    if (propertyHistoryEnabled) {
      const history = require('../services/lawn-assessment-history');
      const scope = await history.scopeForAssessment(history.visitEvidence(customerId, scheduledService), db);
      const reset = await history.applicableReset({ customerId, propertyId: scope.propertyId, throughVisitDate: visitServiceDateStr }, db);
      const rows = await history.propertyHistory({ customerId, scope, throughVisitDate: visitServiceDateStr, reset }, db);
      isBaseline = !!scope.propertyId && rows.length === 0;
    } else {
      // A pending run-backed row (the gate was on, the technician has not
      // completed it) is not a prior assessment: a legacy row that replaces
      // it after the kill switch still becomes the customer's baseline. A
      // database without the run table yet counts every row.
      isBaseline = (await visitRuns.priorAssessmentCount(customerId, db)) === 0;
    }
    const canStampProperty = await db.schema.hasColumn('lawn_assessments', 'property_id');
    const scaleStamp = await resolveScaleStamp({ db, scale2Live: scoreScaleV2Live(), visitAnalysis, techScoringMode });

    // Collect divergence flags from all photo analyses
    const allDivergences = validResults.flatMap(r => r.divergenceFlags || []);

    let adjustedScores;
    let overallScore;
    let analyzedCount = validResults.length;
    if (skipLegacyQualityAndPhoto) {
      ({ mergedComposite, displayScores, adjustedScores, overallScore, analyzedCount } = resolveTechOrVisitScores({
        visitAnalysis, visitAssessmentEnabled, techScoringMode, seasonAdjust,
      }));
    } else {
      adjustedScores = seasonAdjust(displayScores);
      overallScore = calculateOverallScore(adjustedScores);
    }

    // Build photo metadata (always stored even without S3 for backward compat)
    const photoMeta = photos.map((p, i) => {
      const labelKey = labelPick ? shotList.normalizeLabelPick(p?.zone, p?.labelKey) : null;
      return {
        filename: `lawn_${customerId}_${Date.now()}_${i}.${(p.mimeType || 'image/jpeg').split('/')[1]}`,
        uploadedAt: new Date().toISOString(),
        // Capture mode, stored at capture time (no schema change): the zones on the
        // photo rows cannot say which vocabulary they were captured under. Absent,
        // not false, with the gate off, so those rows are unchanged.
        ...(shotListEnabled ? { photoVocabulary: shotList.PHOTO_VOCABULARY } : {}),
        // GATE_LAWN_PHOTO_LABEL_PICK: the shot key whose customer wording prints under this
        // photo on the report. Kept only for a real shot key on a photo in a slot, and only
        // when it differs from the slot; absent otherwise (and always absent with the gate off).
        ...(labelKey ? { labelKey } : {}),
      };
    });

    // Save the assessment. Gate on: the raw output and provenance live on the
    // run row; score columns the model could not determine stay NULL.
    const scoreFields = visitAssessmentEnabled
      ? visitScores.assessmentScoreFields({ displayScores, adjustedScores, overallScore })
      : {
        claude_raw: JSON.stringify(validResults.map(r => r.claude)),
        gemini_raw: JSON.stringify(validResults.map(r => r.gemini)),
        composite_scores: JSON.stringify(displayScores),
        adjusted_scores: JSON.stringify(adjustedScores),
        divergence_flags: JSON.stringify(allDivergences),
        turf_density: adjustedScores.turf_density,
        weed_suppression: adjustedScores.weed_suppression,
        color_health: adjustedScores.color_health,
        fungus_control: adjustedScores.fungus_control,
        thatch_level: adjustedScores.thatch_level,
        stress_damage: adjustedScores.stress_damage,
        observations: adjustedScores.observations,
        overall_score: overallScore,
      };
    const assessmentRow = {
      customer_id: customerId,
      service_id: serviceId || null,
      technician_id: req.technicianId,
      service_date: etDateString(now),
      season,
      photos: JSON.stringify(photoMeta),
      ...scoreFields,
      ...scaleStamp,
      // A run-backed assessment stays pending here. The run-aware /confirm
      // transaction installs its baseline only after all required scores are
      // complete; unknown scores remain NULL until the technician supplies them.
      is_baseline: propertyHistoryEnabled || visitAssessmentEnabled ? false : isBaseline,
    };
    // Gate on: the run row is the provenance and the review target, so it is
    // written in the SAME transaction as the assessment — both or neither, a
    // failed run write fails the request instead of leaving a row /confirm
    // would push through the legacy fallback. Photo ids attach after storage.
    let visitRun = null;
    const [assessment] = visitAssessmentEnabled
      ? await db.transaction(async (trx) => {
        // No serviceId: fenced on a current visit for the customer (r11 pre-push P1).
        if (serviceId) await assertVisitStillOwned(req, trx, serviceId);
        else await assertCustomerVisitStillOwned(req, trx, customerId);
        const rows = await trx('lawn_assessments').insert(assessmentRow).returning('*');
        visitRun = await visitRuns.recordRun({ assessment: rows[0], analysis: visitAnalysis, adjustedScores }, trx);
        return rows;
      })
      : await db.transaction(async (trx) => {
        // No serviceId: fenced on a current visit for the customer (r11 pre-push P1).
        if (serviceId) await assertVisitStillOwned(req, trx, serviceId);
        else await assertCustomerVisitStillOwned(req, trx, customerId);
        // Legacy (property history off): the baseline decision and the insert
        // under the customer's baseline lock — the one a run-backed confirm's
        // legacy baseline check takes — so a legacy row replacing a pending
        // run-backed one after the kill switch cannot decide "first" between
        // that confirm's check and its commit and leave two baselines
        // (Codex #4150 r13). The pre-read above still serves the response.
        if (!propertyHistoryEnabled) {
          await lawnAssessment.lockCustomerBaseline(customerId, trx);
          isBaseline = (await visitRuns.priorAssessmentCount(customerId, trx)) === 0;
          assessmentRow.is_baseline = isBaseline;
        }
        return trx('lawn_assessments').insert(assessmentRow).returning('*');
      });

    // Auto-capture grass type from the AI read into the turf profile so lawn
    // reports use the real turf instead of the St. Augustine default. COALESCE-
    // guarded: only fills a blank value, never overrides a real one (tech/admin
    // edit or estimate). Fail-soft — never break the assessment.
    if (canStampProperty || mergedComposite.grass_type) {
      try {
        // Customer-lock fence (#3391): a first-profile insert must not race
        // the click-to-estimate mint's turf revalidation — every
        // price-bearing turf writer takes the shared fence.
        const { withTurfProfileFence } = require('../services/customer-pricing-ai');
        await withTurfProfileFence(db, customerId, async (trx) => {
          if (canStampProperty) {
            const fields = await lawnAssessment.assessInsertFields({ customerId, scheduledService, preAnalysisMoveStamp, premiseProven }, trx);
            await trx('lawn_assessments').where({ id: assessment.id }).whereNull('property_id').update(fields);
            Object.assign(assessment, fields);
          }
          if (!mergedComposite.grass_type) return;
          const prior = await trx('customer_turf_profiles').where({ customer_id: customerId }).first('grass_type', 'grass_type_source');
          // The AI read observed a lawn: it describes the CURRENT home only
          // when the linked visit is not stamped for another premise and no
          // move committed since the analysis began (stamp compared under the
          // fence's prefs advisory lock — codex #3565 gh-r45).
          const stampNow = (await trx('property_preferences')
            .where({ customer_id: customerId }).first('irrigation_home_changed_at'))?.irrigation_home_changed_at || null;
          const stampMs = (v) => (v ? new Date(v).getTime() : null);
          const grassFresh = premiseProven && stampMs(stampNow) === stampMs(preAnalysisMoveStamp);
          // Blank fills; Mixed/Unknown gives way to a known grass from the
          // current home unless staff set it (photoAiWritesGrass).
          if (!photoAiWritesGrass({ prior, read: mergedComposite.grass_type, fresh: grassFresh })) return;
          await trx('customer_turf_profiles')
            .insert({ customer_id: customerId, grass_type: mergedComposite.grass_type, grass_type_source: GRASS_SOURCE.PHOTO_AI })
            .onConflict('customer_id')
            .merge({ grass_type: mergedComposite.grass_type, grass_type_source: GRASS_SOURCE.PHOTO_AI, updated_at: new Date() });
          // A grass this read actually set re-establishes it for the weekly
          // plan after a move (codex #3565 gh-r41), from the current home only.
          if (grassFresh) {
            const { GRASS_CONFIRMED_FIELD, confirmIrrigationFields } = require('../services/irrigation-schedule-confirmation');
            await confirmIrrigationFields(trx, customerId, [GRASS_CONFIRMED_FIELD]);
          }
        });
      } catch (grassErr) {
        logger.warn?.(`[lawn-assessment] grass-type auto-capture skipped for ${customerId}: ${grassErr.message}`);
      }
    }

    // ── Upload photos to S3 + create lawn_assessment_photos records ──
    // Photo type per row. Gate on: the technician's zone label is the type
    // and the only recorded zone (the report pairs before/after photos by it).
    const photoFieldsAt = visitAssessmentEnabled
      ? (i) => ({ photo_type: visitInput.photoTypeForZone(visitPhotos.zones[i]), zone: visitPhotos.zones[i] })
      : (i) => {
        // Gate off: a technician-chosen slot is still recorded (the drawer's
        // picker is ungated), so close-up/trouble photos stay out of the
        // report's pairing and fallback. Unlabeled photos keep the legacy
        // upload-order type.
        const zone = visitInput.normalizePhotoZone(photos[i]?.zone, { shotList: shotListEnabled });
        if (zone) return { photo_type: visitInput.photoTypeForZone(zone), zone };
        return { photo_type: photos.length === 1 ? 'general' : (i === 0 ? 'front_yard' : i === 1 ? 'side_yard' : 'trouble_spot') };
      };
    const photoRecords = [];
    // The stored row per prompt position, with an explicit gap where an
    // insert failed: the run's findings cite 1-based prompt positions, so its
    // photo_ids must stay index-aligned rather than compact (Codex #4150 r10).
    const photoRowsByIndex = photos.map(() => null);
    let bestPhotoId = null;
    let bestQuality = -1;
    // Shot list on: the report's lead photo prefers the front shot, then any
    // other overview, over a macro close-up (lawn-photo-shots.js heroRank), and
    // quality only breaks ties inside a tier. Off: the rank is 0 for every
    // photo, so quality alone decides, exactly as before.
    let bestHeroRank = 0;

    for (let i = 0; i < photos.length; i++) {
      const photo = photos[i];
      // Use the index-aligned map, not validResults[i]: when a failed-
      // quality photo sits between two passed photos, validResults[i]
      // would attach photo[2]'s AI scores to photo[1]'s row.
      const result = resultByPhotoIndex[i] || null;
      const qualityCheck = qualityResults[i] || { passed: true, issues: [] };
      const mimeType = photo.mimeType || 'image/jpeg';
      const ext = mimeType.split('/')[1] || 'jpg';

      // Compute quality score for "best photo" selection
      // Higher turf density + color health + lower weed coverage = better representative photo
      // Gate on: the model's per-photo quality read ranks the best photo (no
      // per-photo scores exist in the one call).
      let qualityScore = result?.qualityScore ?? 50;
      if (result?.composite) {
        const c = result.composite;
        qualityScore = Math.round(
          ((c.turf_density || 50) * 0.4) +
          ((100 - (c.weed_coverage || 50)) * 0.3) +
          (((c.color_health || 5) / 10) * 100 * 0.3)
        );
      }

      const { s3Key, photoBuffer } = await uploadAssessPhotoToS3({
        photoData: photo.data,
        assessmentId: assessment.id,
        customerId,
        index: i,
        mimeType,
        ext,
      });

      const captureExif = photoLightMatch.sanitizeCaptureExif(photo.captureExif);
      const takenAt = photoLightMatch.resolveTakenAt(captureExif, new Date());

      // Create photo record (even without S3 — s3_key can be populated later).
      // Failed-quality photos are still stored for audit, but with
      // quality_gate_passed=false + the issue list. They are excluded
      // from is_best_photo selection below so they can't become the
      // canonical before/after image or feed treatment-decision logic.
      try {
        const [photoRecord] = await db('lawn_assessment_photos').insert({
          assessment_id: assessment.id,
          customer_id: customerId,
          s3_key: s3Key || `pending/${assessment.id}/${photoMeta[i].filename}`,
          filename: photoMeta[i].filename,
          mime_type: mimeType,
          file_size_bytes: Math.round((photo.data.length * 3) / 4), // approx base64 → bytes
          ...photoFieldsAt(i),
          photo_order: i,
          turf_density: result?.composite?.turf_density ?? null,
          weed_coverage: result?.composite?.weed_coverage ?? null,
          color_health: result?.composite?.color_health ?? null,
          fungal_activity: result?.composite?.fungal_activity ?? null,
          thatch_visibility: result?.composite?.thatch_visibility ?? null,
          observations: result?.composite?.observations ?? null,
          quality_score: qualityScore,
          quality_gate_passed: qualityCheck.passed !== false,
          quality_issues: JSON.stringify(qualityCheck.issues || []),
          customer_visible: customerVisibleForQualityCheck(qualityCheck),
          is_best_photo: false,
          capture_exif: captureExif ? JSON.stringify(captureExif) : null,
          taken_at: takenAt,
        }).returning('*');

        photoRecords.push(photoRecord);
        photoRowsByIndex[i] = photoRecord;
        if (s3Key && photoBuffer) scheduleAssessLightMatch(photoRecord, photoBuffer);

        // Best-photo selection considers quality-gated photos only.
        // A failed photo can never become is_best_photo regardless of
        // its computed quality_score.
        const heroRank = shotListEnabled ? shotList.heroRank(photoRecord.zone) : 0;
        if (qualityCheck.passed !== false
          && shotList.beatsHero({ rank: heroRank, quality: qualityScore }, { rank: bestHeroRank, quality: bestQuality })) {
          bestHeroRank = heroRank;
          bestQuality = qualityScore;
          bestPhotoId = photoRecord.id;
        }
      } catch (photoErr) {
        logger.error(`[lawn-assessment] Photo record insert failed: ${photoErr.message}`);
      }
    }

    // Mark best photo and update assessment
    if (bestPhotoId) {
      await db('lawn_assessment_photos').where({ id: bestPhotoId }).update({ is_best_photo: true });
      await db('lawn_assessments').where({ id: assessment.id }).update({ best_photo_id: bestPhotoId });
    }

    // Gate on: attach the stored photo row ids to the run (and schedule
    // async lighting tagging for tech-scored runs).
    visitRun = await attachRunPhotosAndLighting({
      visitRun, photoRowsByIndex, db, techScoringMode, photos, zones: visitPhotos?.zones,
    });

    // The read-only Last visit row on THIS read's score scale (GATE_LAWN_SCORE_SCALE_V2):
    // a retake can change the scale, so the screen takes the row from this response,
    // never from its earlier lookup. A failed read leaves the key out, never fails Analyze.
    let lastVisit;
    if (visitAssessmentEnabled && scheduledService) {
      try {
        lastVisit = await require('../services/lawn-last-visit-scores')
          .lastVisitScores(scheduledService, db, { scoreScale: scaleStamp.score_scale === 2 ? 2 : 1 });
      } catch (err) {
        logger.warn(`[lawn-assessment] last visit scores failed after analyze for ${serviceId}: ${err.message}`);
      }
    }

    res.json({
      success: true,
      scoringMode: techScoringMode ? 'tech' : 'ai',
      assessment: { ...assessment, overall_score: overallScore, best_photo_id: bestPhotoId },
      ...(lastVisit === undefined ? {} : { lastVisit }),
      rawComposite: mergedComposite,
      detectedGrassType: mergedComposite.grass_type || null,
      displayScores,
      adjustedScores,
      overallScore,
      season,
      // What the row PERSISTS: a run-backed (or property-history) row is
      // inserted pending and becomes a baseline only on the confirm that
      // completes it, so the panel must not call it the baseline now
      // (Codex #4150 r14).
      isBaseline: assessment.is_baseline === true,
      divergenceFlags: allDivergences,
      photoCount: photos.length,
      analyzedCount,
      photosStored: photoRecords.length,
      bestPhotoId,
      photoIds: photoRowsByIndex
        .map((row, index) => (row?.id ? { id: row.id, index } : null))
        .filter(Boolean),
      ...(visitAssessmentEnabled ? {
        aiAvailable: visitAnalysis.status === 'complete',
        visitAssessment: visitRuns.responseForRun(visitRun), ...preSprayPhotoBriefField(visitRun, assessment),
      } : {}),
    });
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// POST /confirm — tech confirms scores (with optional adjustments)
// Body: { assessmentId, adjustedScores: { turf_density, ... }, stress_flags: { drought_stress, ... } }
//
// stress_flags is per-visit transient state the future plan engine
// reads to gate hot herbicides / PGR / etc. — distinct from the
// stable known_*_history flags on customer_turf_profiles. All keys
// are booleans; any non-boolean value is rejected with 400.
// =========================================================================
const STRESS_FLAG_KEYS = [
  'drought_stress',
  'shade_stress',
  'disease_suspicion',
  'recent_scalp',
  'new_sod',
  // Tech-flagged "needs a follow-up look"; must be an accepted key or
  // /confirm rejects it (400).
  'follow_up_needed',
];

function normalizeStressFlags(input) {
  // Accepts: object whose keys are a subset of STRESS_FLAG_KEYS and
  // whose values are booleans. Returns { errors, normalized } where
  // normalized is a stripped object with only the allowed keys.
  if (input == null) return { errors: [], normalized: null };
  if (typeof input !== 'object' || Array.isArray(input)) {
    return { errors: ['stress_flags must be an object'], normalized: null };
  }
  const errors = [];
  const normalized = {};
  for (const [k, v] of Object.entries(input)) {
    if (!STRESS_FLAG_KEYS.includes(k)) {
      errors.push(`stress_flags.${k} is not a recognized flag (allowed: ${STRESS_FLAG_KEYS.join(', ')})`);
      continue;
    }
    if (typeof v !== 'boolean') {
      errors.push(`stress_flags.${k} must be a boolean`);
      continue;
    }
    normalized[k] = v;
  }
  return { errors, normalized };
}

// Legacy (no-run) confirmation, mirroring visitRuns.confirmRun: one
// transaction, same lock order (baseline advisory -> turf profile fence ->
// assessment row FOR UPDATE), so two sessions filling different AI-blank
// scores merge instead of overwriting each other. A blank score keeps it
// pending: scores, notes, flags and checks are saved; nothing is confirmed,
// no baseline is installed, and adjusted_scores (the AI read) is untouched.
async function confirmLegacyAssessment({ assessmentId, adjustedScores, propertyHistoryEnabled, stressFlags, persistChecks, assertOwned }, knex) {
  return knex.transaction(async (trx) => {
    if (assertOwned) await assertOwned(trx);
    const original = await trx('lawn_assessments').where({ id: assessmentId }).first('customer_id');
    if (!original) throw Object.assign(new Error('Assessment not found'), { status: 404 });
    await lawnAssessment.lockCustomerBaseline(original.customer_id, trx);
    const write = async (conn) => {
      const assessment = await conn('lawn_assessments').where({ id: assessmentId }).forUpdate().first();
      // Scores are editable only until confirmation (owner ruling
      // 2026-10-04). A retry or a stale second session returns the confirmed
      // row; its payload never rewrites it (as visitRuns.confirmLockedRun).
      if (assessment.confirmed_by_tech) return { assessment, confirmed: true, alreadyConfirmed: true, missingScores: [] };
      // A blank Fungus/Thatch is settled without an entry only when Condition
      // is a real value (AI-read or entered) or derived from a known
      // component — the 95 fallback of a row with no stressor signal at all
      // is neither, and the screen shows that Condition as an empty field.
      // Condition is the technician's entry when it is real and not the AI's
      // own read.
      const resolved = legacyConfirmFinalScores(assessment, adjustedScores);
      const conditionReal = legacyStressIsFixed(assessment, adjustedScores);
      const { scores: finalScores, synthetic: syntheticSubScores = [] } = conditionReal || resolved.fungus_control != null || resolved.thatch_level != null
        ? visitScores.alignWithCondition(resolved, {
          posted: adjustedScores,
          conditionEntered: conditionReal && resolved.stress_damage !== legacyAiScores(assessment).stress_damage,
        })
        : { scores: { ...resolved, stress_damage: null } };
      const missingScores = visitScores.missingScores(finalScores);
      const pending = missingScores.length > 0;
      const textUpdate = adjustedScores?.observations != null ? { observations: adjustedScores.observations } : {};
      const updateData = {
        ...finalScores,
        updated_at: new Date(),
        ...textUpdate,
        // Persist stress_flags only if any allowed key was sent; {} means
        // "tech confirmed no flags set", distinct from null (no signal).
        ...(stressFlags !== null ? { stress_flags: JSON.stringify(stressFlags) } : {}),
        ...(pending
          // A derived Stress is not stored while pending: it would read as
          // AI-known on the next save and freeze.
          ? { stress_damage: legacyStressIsFixed(assessment, adjustedScores) ? finalScores.stress_damage : null, overall_score: null }
          : {
            confirmed_by_tech: true,
            confirmed_at: new Date(),
            overall_score: calculateOverallScore(finalScores),
            ...(adjustedScores ? {
              adjusted_scores: JSON.stringify({ ...parseJsonObject(assessment.adjusted_scores), ...finalScores, ...textUpdate }),
            } : {}),
          }),
      };
      const autoResetPreTechBaseline = parseJsonObject(assessment.composite_scores)?.score_source === 'tech';
      const updated = !pending && propertyHistoryEnabled
        ? await lawnAssessment.installConfirmedBaseline({ assessmentId, updateData, autoResetPreTechBaseline }, { knex: conn })
        : (await conn('lawn_assessments').where({ id: assessmentId }).update(updateData).returning('*'))[0];
      if (persistChecks) await persistChecks(updated, conn);
      return { assessment: updated, confirmed: !pending, missingScores, syntheticSubScores };
    };
    if (propertyHistoryEnabled || persistChecks) {
      const { withTurfProfileFence } = require('../services/customer-pricing-ai');
      return withTurfProfileFence(trx, original.customer_id, write);
    }
    return write(trx);
  });
}

router.post('/confirm', async (req, res, next) => {
  try {
    const propertyHistoryEnabled = require('../config/feature-gates').gateEnvValue('GATE_LAWN_PROPERTY_HISTORY');
    const {
      assessmentId,
      adjustedScores,
      stress_flags: stressFlagsInput,
      protocol_field_checks: protocolFieldChecksInput,
      observationEdit,
    } = req.body;

    // Validate stress_flags up front so a bad payload doesn't reach
    // the DB write path.
    const { errors: stressErrors, normalized: normalizedStressFlags } = normalizeStressFlags(stressFlagsInput);
    const protocolFieldChecksProvided = Object.prototype.hasOwnProperty.call(req.body, 'protocol_field_checks');
    const { errors: protocolCheckErrors, normalized: protocolFieldChecks } = normalizeProtocolFieldChecks(protocolFieldChecksInput);
    const invalidRequest = [
      [Boolean(assessmentId), { error: 'assessmentId is required' }],
      [observationEdit == null || typeof observationEdit === 'string', { error: 'observationEdit must be text or null' }],
      [stressErrors.length === 0, { error: 'Invalid stress_flags', details: stressErrors }],
      [protocolCheckErrors.length === 0, { error: 'Invalid protocol_field_checks', details: protocolCheckErrors }],
    ].find(([valid]) => !valid);
    if (invalidRequest) return res.status(400).json(invalidRequest[1]);

    const assessment = await db('lawn_assessments').where({ id: assessmentId }).first();
    if (!assessment) return res.status(404).json({ error: 'Assessment not found' });
    if (!(await technicianServicesCustomer(req, assessment.customer_id))) return res.status(404).json({ error: 'Assessment not found' });
    if (assessment.service_id && isTechnicianRequest(req)) {
      const owned = await technicianCurrentVisitFilter(req, db('scheduled_services').where('scheduled_services.id', assessment.service_id)).first('scheduled_services.id');
      if (!owned) return res.status(404).json({ error: 'Assessment not found' });
    }

    // Persisted provenance selects the workflow, even after the visit gate is
    // turned off. Legacy rows retain their existing confirmation behavior.
    // Re-check the visit under its row lock inside each confirmation
    // transaction, first (the /assess lock order: visit row, then baseline),
    // so a reassignment between the check above and the write cannot let the
    // former technician's confirmation commit (codex #5568 r8 P1).
    // A legacy row with no service_id is fenced on the customer instead: a
    // current visit of this technician's for that customer, locked inside the
    // transaction (codex #5568 r11 P1).
    const assertOwned = !isTechnicianRequest(req) ? undefined
      : assessment.service_id
        ? (trx) => assertVisitStillOwned(req, trx, assessment.service_id)
        : (trx) => assertCustomerVisitStillOwned(req, trx, assessment.customer_id);
    const visitRun = await visitRuns.loadRun(assessmentId, db);
    let updated;
    let confirmation;
    if (visitRun) {
      confirmation = await visitRuns.confirmRun({
        assessmentId, adjustedScores, review: req.body, technicianId: req.technicianId, assertOwned,
        observationEdit, propertyHistoryEnabled, scoreValue, calculateOverallScore,
        stressFlags: normalizedStressFlags === null ? undefined : normalizedStressFlags,
        persistChecks: protocolFieldChecksProvided
          ? (current, trx) => persistProtocolFieldChecks({ assessment: current, checks: protocolFieldChecks, trx })
          : undefined,
      }, db);
      updated = confirmation.assessment;
      if (!confirmation.confirmed) {
        return res.json({
          success: true, confirmed: false, missingScores: confirmation.missingScores,
          assessment: updated, visitAssessment: visitRuns.responseForRun(confirmation.run),
        });
      }
    } else {
      confirmation = await confirmLegacyAssessment({
        assessmentId, adjustedScores, propertyHistoryEnabled, assertOwned,
        stressFlags: normalizedStressFlags,
        persistChecks: protocolFieldChecksProvided
          ? async (current, trx) => {
            await persistProtocolFieldChecks({ assessment: current, checks: protocolFieldChecks, trx });
            Object.assign(current, protocolFieldChecks, { protocol_field_checks: protocolFieldChecks });
          }
          : undefined,
      }, db);
      updated = confirmation.assessment;
      // Same rule as the run-backed path: a blank score keeps the assessment
      // pending — no baseline, wiki link, or delivery until it is filled.
      if (!confirmation.confirmed) {
        return res.json({ success: true, confirmed: false, missingScores: confirmation.missingScores, assessment: updated });
      }
    }

    // Agronomic Wiki: link only when a durable service_record exists.
    // Assessments captured inside Complete Service are back-linked after
    // completion creates that record.
    try {
      const wiki = require('../services/agronomic-wiki');
      const serviceRecordId = await resolveAssessmentServiceRecordId(updated, { propertyHistoryEnabled });
      if (serviceRecordId) {
        updated.service_record_id = serviceRecordId;
        const outcome = await wiki.linkTreatmentOutcome(serviceRecordId);
        await attachOutcomePhotoRefs(outcome, assessmentId);
      }
    } catch (wikiErr) {
      logger.error(`[lawn-assessment] Wiki linkTreatmentOutcome failed (non-blocking): ${wikiErr.message}`);
    }

    // The legacy "Customer snapshot" (lawn_snapshot_v1) narrative + recommendation
    // cards are retired — Lawn Report V2 owns the customer-facing story now — so we
    // no longer generate them on confirm.

    // Knowledge Bridge + Lawn Intelligence: fire all async intelligence (non-blocking)
    setImmediate(async () => {
      try {
        if (visitRun) {
          // The runner claims inside the task. Confirmation retries and cron
          // recovery compete through the same renewable database ownership.
          await visitDelivery.deliverConfirmedAssessment({ assessmentId });
          return;
        }
        // 1. FAWN weather context
        await LawnIntel.attachWeather(assessmentId);

        // 2. AI recommendations from Knowledge Bridge (Claudeopedia + Wiki)
        await KnowledgeBridge.generateAssessmentRecommendations(assessmentId);

        // 3. Tech calibration — record AI vs tech score differences. The
        // drawer posts only typed keys now, so compare against the FINAL saved
        // scores (the confirmed row), never the sparse request payload.
        // Fungus/Thatch keys that hold no reading are left out.
        const confirmedScores = visitScores.calibrationScores(Object.fromEntries(
          ['turf_density', 'weed_suppression', 'color_health', 'fungus_control', 'thatch_level', 'stress_damage']
            .map((key) => [key, updated?.[key] ?? null]),
        ), confirmation.syntheticSubScores);
        // The first confirmation recorded the comparison; a retry or stale
        // session changed nothing and no longer knows the synthetic keys.
        if (updated && !confirmation.alreadyConfirmed) {
          const calibrationBaseline = assessment.adjusted_scores || assessment.composite_scores;
          const aiScores = calibrationBaseline
            ? (typeof calibrationBaseline === 'string' ? JSON.parse(calibrationBaseline) : calibrationBaseline)
            : {};
          // Legacy pre-stress_damage baselines have no stress in the AI JSON, so the
          // calibration would write ai_stress_damage=null and skip the delta. Seed it
          // the same way the UI/confirm fallback does — min(fungus, thatch, 95) — so a
          // tech's Stress correction on a legacy row records a real delta, not zero.
          // Only genuinely numeric components count: Number(null) is 0, which
          // would fabricate an AI Stress of 0 for a score the AI never read.
          if (aiScores && aiScores.stress_damage == null) {
            const parts = [aiScores.fungus_control, aiScores.thatch_level]
              .filter((v) => v != null && v !== '' && Number.isFinite(Number(v)))
              .map(Number);
            if (parts.length) aiScores.stress_damage = Math.min(...parts, 95);
          }
          if (shouldRecordLegacyCalibration(aiScores)) {
            await LawnIntel.recordTechCalibration(assessmentId, aiScores, confirmedScores);
          }
        }

        // 4. Lawn health → customer health signal
        await LawnIntel.emitHealthSignal(updated.customer_id);

        // 5. Standalone lawn assessments (fallback customer picker, no
        //    scheduled service — service_id is null) have no later completion
        //    SMS at all, so they still get the standalone "lawn health report
        //    ready" notification. Assessments linked to a service do NOT: that
        //    visit's completion text is a short link to the report, and the
        //    score lives on the report (owner ruling 2026-08-01 retired the
        //    score fold-in). This step runs after recommendation generation
        //    (step 2) so the standalone notification's tip is populated.
        if (!updated.service_id) {
          await LawnIntel.sendAssessmentNotification(assessmentId);
        }

        // 6. Auto-generate service report
        await LawnIntel.generateServiceReport(assessmentId);

        // 7. Track assessment completion
        await LawnIntel.trackAssessmentCompletion(updated.service_date);

      } catch (intelErr) {
        logger.error(`[lawn-assessment] Intelligence pipeline failed (non-blocking): ${intelErr.message}`);
      }
    });

    res.json({
      success: true,
      assessment: updated,
      ...(visitRun ? {
        confirmed: true, missingScores: [], visitAssessment: visitRuns.responseForRun(confirmation.run),
      } : {}),
    });
  } catch (err) {
    // The run store uses HTTP status values; the shared error handler only
    // recognizes isOperational/statusCode. Preserve expected review failures.
    if ([400, 404, 409].includes(err.status)) {
      return res.status(err.status).json({ error: err.message, details: err.details });
    }
    next(err);
  }
});

// =========================================================================
// GET /service/:serviceId — latest assessment captured for a scheduled visit
// =========================================================================
router.get('/service/:serviceId', async (req, res, next) => {
  try {
    let visit = null;
    if (isTechnicianRequest(req)) {
      visit = await technicianCurrentVisitFilter(
        req,
        db('scheduled_services').where('scheduled_services.id', req.params.serviceId),
      ).first('scheduled_services.*');
      if (!visit) return res.status(404).json({ error: 'Service not found' });
    } else {
      visit = await db('scheduled_services').where({ id: req.params.serviceId }).first().catch(() => null);
    }
    const assessment = await applyServiceAssessmentOrder(
      db('lawn_assessments').where({ service_id: req.params.serviceId }),
    ).first();
    // The last confirmed lawn visit's four scores and overall score, read-only
    // on the completion screens (owner 2026-10-23). A failed read leaves the
    // key out (the screen then shows no row) and never fails this lookup.
    // GATE_LAWN_SCORE_SCALE_V2: the last visit on the same score scale as this
    // visit's read (its assessment's, else the scale a new read uses now).
    let lastVisit;
    try {
      const scoreScale = assessment ? require('../services/lawn-assessment-history').scoreScaleOf(assessment) : (scoreScaleV2Live() ? 2 : 1);
      lastVisit = visit ? await require('../services/lawn-last-visit-scores').lastVisitScores(visit, db, { scoreScale }) : undefined;
    } catch (err) {
      logger.warn(`[lawn-assessment] last visit scores failed for ${req.params.serviceId}: ${err.message}`);
      lastVisit = undefined;
    }
    const lastVisitPart = lastVisit === undefined ? {} : { lastVisit };
    const propertyHistoryEnabled = require('../config/feature-gates').gateEnvValue('GATE_LAWN_PROPERTY_HISTORY');
    const photoProgression = require('../services/lawn-photo-progression');
    const [baselinePhotoPart, lastVisitPhotosPart] = await Promise.all([
      photoProgression.loadBaselineFrontPhotoField(visit, assessment?.id, {
        knex: db,
        photoService: PhotoService,
        propertyHistoryEnabled,
        onError: (err) => logger.warn(`[lawn-assessment] baseline front photo lookup failed for ${req.params.serviceId}: ${err.message}`),
      }),
      photoProgression.loadLastVisitPhotosField(visit, assessment?.id, {
        knex: db,
        photoService: PhotoService,
        propertyHistoryEnabled,
        lightMatchLive: lightMatchLive(),
        onError: (err) => logger.warn(`[lawn-assessment] last visit photos lookup failed for ${req.params.serviceId}: ${err.message}`),
      }),
    ]);

    const basePayload = {
      // GATE_LAWN_SHOT_LIST: how the admin drawer learns the shot list is live
      // (key absent when off, so the gate-off payload is unchanged).
      ...(shotListLive() ? { shotListEnabled: true } : {}),
      // GATE_LAWN_PHOTO_LABEL_PICK: tells the sheet to show the label chooser (key absent when off).
      ...(labelPickLive() ? { labelPickEnabled: true } : {}),
      ...lastVisitPart,
      ...baselinePhotoPart,
      ...lastVisitPhotosPart,
    };

    if (!assessment) return res.json({ ...basePayload, assessment: null });

    const visitRun = await visitRuns.loadRun(assessment.id, db);
    const photos = await db('lawn_assessment_photos')
      .where({ assessment_id: assessment.id })
      .orderBy('photo_order', 'asc')
      .catch(() => []);

    res.json({
      ...basePayload,
      assessment: {
        ...normalizeAssessmentRow(assessment),
        photo_records: photos,
      },
      visitAssessment: visitRuns.responseForRun(visitRun),
      ...preSprayPhotoBriefField(visitRun, assessment),
      // Legacy rows: the server's own AI read, shown beside a score the
      // technician changed (run-backed rows carry visitAssessment.aiScores).
      ...(visitRun ? {} : { aiScores: legacyAiScores(assessment) }),
    });
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// GET /history/:customerId — assessment history with photos and scores
// =========================================================================
router.get('/history/:customerId', async (req, res, next) => {
  try {
    if (!(await technicianServicesCustomer(req, req.params.customerId))) return res.status(404).json({ error: 'Customer not found' });
    const history = await lawnAssessment.getCustomerHistory(req.params.customerId);
    res.json({ history });
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// GET /baseline/:customerId — get baseline assessment
// =========================================================================
router.get('/baseline/:customerId', async (req, res, next) => {
  try {
    if (!(await technicianServicesCustomer(req, req.params.customerId))) return res.status(404).json({ error: 'Customer not found' });
    const baseline = await lawnAssessment.getBaseline(req.params.customerId);
    res.json({ baseline: baseline || null });
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// POST /reset-baseline/:customerId — reset baseline (admin only)
// Body: { reason }
// =========================================================================
router.post('/reset-baseline/:customerId', requireAdmin, async (req, res, next) => {
  try {
    const { reason, propertyId } = req.body;
    const propertyHistoryEnabled = require('../config/feature-gates').gateEnvValue('GATE_LAWN_PROPERTY_HISTORY');
    if (propertyHistoryEnabled && propertyId != null && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(propertyId)) {
      return res.status(400).json({ error: 'Invalid propertyId' });
    }
    if (!reason) return res.status(400).json({ error: 'reason is required' });

    const adminName = req.technician?.name || req.technician?.email || 'Unknown';
    const result = await lawnAssessment.resetBaseline(req.params.customerId, adminName, reason, { propertyId, propertyHistoryEnabled });

    res.json({ success: true, ...result });
  } catch (err) {
    next(err);
  }
});

async function handleResumedOriginalArchive(res, photoRow) {
  if (photoRow.display_s3_key) return res.json({ ok: true, alreadyArchived: true, displayDerived: true });
  if (!PhotoService?.putPhotoBuffer || !config.s3?.bucket) {
    return res.status(503).json({ error: 'Photo storage unavailable' });
  }
  const resumed = await photoLightMatch.processUploadedOriginal({ photoRow, buffer: null, detected: null, photoService: PhotoService, db });
  return res.json(resumed);
}

const ORIGINAL_CLIENT_ERROR_STATUSES = new Set([400, 404, 503]);

async function parseAndValidateOriginalUpload(req, res) {
  try {
    await runOriginalPhotoUpload(req, res);
  } catch (uploadErr) {
    const status = uploadErr?.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    const error = status === 413 ? 'Photo exceeds 20 MB original upload limit' : (uploadErr.message || 'Invalid photo upload');
    return { status, error };
  }
  if (!req.file?.buffer?.length) return { status: 400, error: 'photo file is required' };
  const detected = photoLightMatch.detectImageMimeFromMagicBytes(req.file.buffer);
  if (!detected) return { status: 400, error: 'Unsupported photo format' };
  if (!PhotoService?.putPhotoBuffer || !config.s3?.bucket) return { status: 503, error: 'Photo storage unavailable' };
  return { buffer: req.file.buffer, detected };
}

// =========================================================================
// POST /photos/:photoId/original — background ~4K original photo archiving
// Multipart field: `photo` (max 20 MB). Write-once, idempotent, scoped to
// the technician's own customer + visit (404 on denial before buffering file).
// =========================================================================
router.post('/photos/:photoId/original', async (req, res, next) => {
  try {
    const { photoId } = req.params;
    if (!UUID_RE.test(photoId)) return res.status(400).json({ error: 'Invalid photoId' });

    const photoRow = await authorizeOriginalPhotoUpload(req, photoId);
    if (!photoRow) return res.status(404).json({ error: 'Photo not found' });
    if (photoRow.original_s3_key) return handleResumedOriginalArchive(res, photoRow);

    const parsed = await parseAndValidateOriginalUpload(req, res);
    if (parsed.error) return res.status(parsed.status).json({ error: parsed.error });

    const outcome = await photoLightMatch.processUploadedOriginal({
      photoRow,
      buffer: parsed.buffer,
      detected: parsed.detected,
      photoService: PhotoService,
      db,
      assertAuthorized: (trx) => assertOriginalPhotoStillOwned(req, trx, photoRow),
    });
    res.json(outcome);
  } catch (err) {
    if (ORIGINAL_CLIENT_ERROR_STATUSES.has(err?.status)) {
      const msg = err.status === 404 ? 'Photo not found' : err.message;
      return res.status(err.status).json({ error: msg });
    }
    next(err);
  }
});

// =========================================================================
// GET /latest/:customerId — latest assessment for customer portal widget
// =========================================================================
router.get('/latest/:customerId', async (req, res, next) => {
  try {
    if (!(await technicianServicesCustomer(req, req.params.customerId))) return res.status(404).json({ error: 'Customer not found' });
    const latest = await db('lawn_assessments')
      .where({ customer_id: req.params.customerId })
      .orderBy('service_date', 'desc')
      .first();

    res.json({ latest: latest || null });
  } catch (err) {
    next(err);
  }
});

// The preference lock before the visit row, as every other preference writer takes them: the other way round deadlocks.
const lockPreferences = (trx, customerId) => trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['property-preferences', String(customerId)]);

// POST /irrigation-capture — optional 10-second sprinkler settings capture during lawn visits
router.post('/irrigation-capture', async (req, res, next) => {
  try {
    const { customerId, serviceId } = req.body || {};
    const parsed = parseTechIrrigationCapture(req.body, { requireAny: true });
    if (!customerId || !serviceId) return res.status(400).json({ error: 'customerId and serviceId are required' });
    if (parsed.errors.length) return res.status(400).json({ error: parsed.errors[0], details: parsed.errors });
    if (!(await technicianServicesCustomer(req, customerId))) return res.status(404).json({ error: 'Customer not found' });
    const outcome = await db.transaction(async (trx) => {
      await lockPreferences(trx, customerId);
      if (isTechnicianRequest(req)) await assertVisitStillOwned(req, trx, serviceId);
      return applyTechIrrigationCaptureToPrefs({ trx, customerId, serviceId, checks: parsed.fields });
    });
    if (!outcome.ok) return res.status(outcome.status).json({ error: outcome.error });
    res.json({ ok: true, updated: outcome.updated });
  } catch (err) {
    if (err?.status === 404) return res.status(404).json({ error: err.message || 'Customer not found' });
    next(err);
  }
});

// POST /mowing-day — optional one-tap mowing day capture during Lawn Care Service visits
router.post('/mowing-day', async (req, res, next) => {
  try {
    const { customerId, serviceId } = req.body || {};
    const parsed = parseTechMowingDayCapture(req.body);
    if (!customerId || !serviceId) return res.status(400).json({ error: 'customerId and serviceId are required' });
    if (parsed.errors.length) return res.status(400).json({ error: parsed.errors[0], details: parsed.errors });
    if (!(await technicianServicesCustomer(req, customerId))) return res.status(404).json({ error: 'Customer not found' });
    const outcome = await db.transaction(async (trx) => {
      await lockPreferences(trx, customerId);
      if (isTechnicianRequest(req)) await assertVisitStillOwned(req, trx, serviceId);
      return applyTechMowingDayCaptureToPrefs({
        trx, customerId, serviceId, mowingDay: parsed.mowingDay, replacingDay: parsed.replacingDay,
      });
    });
    if (!outcome.ok) {
      return res.status(outcome.status).json({
        error: outcome.error,
        ...(outcome.code ? { code: outcome.code } : {}),
        ...(outcome.existingMowingDays ? { existingMowingDays: outcome.existingMowingDays } : {}),
        ...(outcome.hasMowingDetails ? { hasMowingDetails: true } : {}),
      });
    }
    res.json({ ok: true, mowingDays: outcome.mowingDays });
  } catch (err) {
    if (err?.status === 404) return res.status(404).json({ error: err.message || 'Customer not found' });
    next(err);
  }
});

router._test = {
  customerVisibleForQualityCheck,
  normalizeStressFlags,
  applyServiceAssessmentOrder,
};

module.exports = router;
