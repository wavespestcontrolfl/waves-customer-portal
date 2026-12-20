/**
 * Stateless recent-run deduplication middleware for POST /api/admin/lawn-assessment/assess.
 *
 * When a technician triggers /assess twice within 10 minutes for the same
 * unconfirmed visit with identical photos, notes, mowing height, and prompt
 * settings (e.g. Pre-Spray brief followed by Complete Service, or auto-compare
 * followed by a manual tap), reuse the recent completed run instead of paying
 * for a second full multimodal LLM chain.
 */
const { promptFor } = require('./lawn-visit-input');

const RECENT_ASSESS_DEDUPE_MS = 10 * 60 * 1000;

function parseJsonObj(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseClampedTurfHeight(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0.5 && n <= 8 ? n : null;
}

function matchesPendingRun(row, {
  fingerprint, notesPresent, notesHash, turfHeightIn, promptVersion, requireReferee,
}) {
  const rec = parseJsonObj(row.reconciliation);
  if (rec?.photo_fingerprint !== fingerprint) return false;
  if (Boolean(row.technician_notes_present) !== notesPresent) return false;
  if (notesPresent && rec?.notes_hash !== notesHash) return false;
  if (promptVersion && row.prompt_version !== promptVersion) return false;
  if (requireReferee && rec?.referee_applied !== true) return false;
  const vc = parseJsonObj(row.vision_context);
  return parseClampedTurfHeight(vc?.turfHeightIn) === parseClampedTurfHeight(turfHeightIn);
}

function photoLabelsMatch(photos, storedPhotos, { labelPick, shotList }) {
  if (!labelPick) return true;
  const stored = shotList.labelPicksFromStored(storedPhotos);
  if (stored.length !== photos.length) return false;
  return photos.every((photo, index) => (
    (shotList.normalizeLabelPick(photo?.zone, photo?.labelKey) || null) === (stored[index] || null)
  ));
}

function extractRecentAssessParams(req, parseAssessModes) {
  if (req.method !== 'POST') return null;
  const body = req.body || {};
  const { preSprayMode, techScoringMode } = parseAssessModes(body);
  const gates = require('../config/feature-gates');
  const visitOn = gates.gateEnvValue('GATE_LAWN_VISIT_ASSESSMENT');
  if (!visitOn || techScoringMode) return null;
  if (!body.customerId || !body.serviceId || !Array.isArray(body.photos) || !body.photos.length) return null;
  return {
    customerId: body.customerId,
    serviceId: body.serviceId,
    photos: body.photos,
    technicianNotes: body.technicianNotes,
    turfHeightIn: body.turfHeightIn,
    preSprayMode,
    refereeLive: Boolean(gates.lawnAssessmentRefereeLive()),
  };
}

async function findRecentMatchingPendingAssess(deps, req, params) {
  const {
    db, visitInput, visitAssessment, shotList, shotListLive, labelPickLive, scoreScaleV2Live,
    technicianServicesCustomer, technicianCurrentVisitFilter,
  } = deps;
  const {
    customerId, serviceId, photos, technicianNotes, turfHeightIn, preSprayMode, refereeLive,
  } = params;
  if (!(await technicianServicesCustomer(req, customerId))) return null;
  const svc = await technicianCurrentVisitFilter(
    req,
    db('scheduled_services').where('scheduled_services.id', serviceId),
  ).first();
  if (!svc || svc.customer_id !== customerId) return null;
  const shotListEnabled = shotListLive();
  const checked = visitInput.validateVisitPhotos(photos, { shotList: shotListEnabled });
  if (checked.error) return null;
  const fingerprint = visitAssessment.visitPhotoFingerprint(photos, checked.zones);
  const notesHash = visitAssessment.notesFingerprint(technicianNotes);
  const promptVersion = promptFor({ shotList: shotListEnabled, lighting: true, scale2: scoreScaleV2Live() }).version;
  const cutoff = new Date(Date.now() - RECENT_ASSESS_DEDUPE_MS);
  const candidates = await db('lawn_assessment_runs as r')
    .join('lawn_assessments as la', 'la.id', 'r.assessment_id')
    .where({ 'r.customer_id': customerId, 'r.service_id': serviceId, 'r.status': 'complete' })
    .where((q) => q.where('la.confirmed_by_tech', false).orWhereNull('la.confirmed_by_tech'))
    .where('r.created_at', '>=', cutoff)
    .orderBy('r.created_at', 'desc')
    .limit(5)
    .select('r.*', 'la.id as la_id');
  const match = candidates.find((row) => matchesPendingRun(row, {
    fingerprint,
    notesPresent: Boolean(technicianNotes),
    notesHash,
    turfHeightIn,
    promptVersion,
    requireReferee: !preSprayMode && refereeLive,
  }));
  if (!match) return null;
  const assessment = await db('lawn_assessments').where({ id: match.la_id }).first();
  if (!assessment || assessment.confirmed_by_tech) return null;
  if (!photoLabelsMatch(photos, assessment.photos, { labelPick: labelPickLive(), shotList })) return null;
  const photoRows = await db('lawn_assessment_photos')
    .where({ assessment_id: assessment.id })
    .orderBy('photo_order', 'asc');
  return { assessment, visitRun: match, photoRows, scheduledService: svc };
}

async function buildReusedAssessPayload(deps, {
  assessment, visitRun, photoRows, scheduledService, photoCount,
}) {
  const { db, visitRuns, parseJsonObject, preSprayPhotoBriefField } = deps;
  let lastVisit;
  try {
    lastVisit = await require('./lawn-last-visit-scores')
      .lastVisitScores(scheduledService, db, { scoreScale: assessment.score_scale === 2 ? 2 : 1 });
  } catch { lastVisit = undefined; }
  return {
    success: true,
    reused: true,
    scoringMode: 'ai',
    assessment,
    ...(lastVisit === undefined ? {} : { lastVisit }),
    rawComposite: {},
    detectedGrassType: null,
    displayScores: parseJsonObject(assessment.composite_scores, null),
    adjustedScores: parseJsonObject(assessment.adjusted_scores, null),
    overallScore: assessment.overall_score ?? null,
    season: assessment.season || null,
    isBaseline: assessment.is_baseline === true,
    divergenceFlags: [],
    photoCount,
    analyzedCount: photoRows.length,
    photosStored: photoRows.length,
    bestPhotoId: assessment.best_photo_id || null,
    photoIds: photoRows.map((row, index) => ({
      id: row.id,
      index: Number.isInteger(row.photo_order) ? row.photo_order : index,
    })),
    aiAvailable: true,
    visitAssessment: visitRuns.responseForRun(visitRun),
    ...preSprayPhotoBriefField(visitRun, assessment),
  };
}

function createRecentAssessDedupeMiddleware(deps) {
  return async function maybeReuseRecentAssess(req, res, next) {
    const params = extractRecentAssessParams(req, deps.parseAssessModes);
    if (!params) return next();
    try {
      const found = await findRecentMatchingPendingAssess(deps, req, params);
      if (!found) return next();
      const payload = await buildReusedAssessPayload(deps, { ...found, photoCount: params.photos.length });
      return res.json(payload);
    } catch (err) {
      deps.logger.warn?.(`[lawn-assessment] pending assess dedupe skipped: ${err.message}`);
      return next();
    }
  };
}

module.exports = {
  RECENT_ASSESS_DEDUPE_MS,
  parseClampedTurfHeight,
  matchesPendingRun,
  photoLabelsMatch,
  createRecentAssessDedupeMiddleware,
};
