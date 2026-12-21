/** One provider chain over every numbered photo in a technician's lawn visit. */
const sharp = require('sharp');
const { visitPhotoFingerprint, notesFingerprint } = require('./lawn-assess-dedupe');
const MODELS = require('../config/models');
const logger = require('./logger');
const { dispatchWithFallback } = require('./llm/call');
const {
  MAX_OUTPUT_TOKENS, promptFor, buildUserText, photoLabel, validateVisitPhotos, contextHash,
} = require('./lawn-visit-input');
const { validateAssessmentJson, normalizeAssessment, emptyAnalysis } = require('./lawn-visit-result');
const { withoutNoteInfluencedProse } = require('./lawn-visit-customer-copy');
const { lawnAssessmentRefereeLive, gateEnvValue, lawnScoreScaleV2Live } = require('../config/feature-gates');
const { refereeVisit, skippedReferee } = require('./lawn-visit-referee');

// Owner ruling 2026-12-15 ("neon"): when the primary Gemini model is a heavier
// Gemini 4 model (e.g. gemini-4-neon), cap its leg at 35 s (covers the Dec 15
// 30-visit Neon p95 of 33.2 s) and fall back to gemini-3.8-flash (10.6 s avg,
// 30/30 in the 30-visit check) through the shared guarded dispatch chain
// (preserving circuit-breaker admission) before OpenAI.
const FAST_GEMINI_FALLBACK_MODEL = 'gemini-3.8-flash';
const PRIMARY_GEMINI_MAX_MS = 35 * 1000;
// Downscale only the LLM wire copies (never the stored S3 display/4K originals)
// so multi-photo visits + 2 prior light-matched references do not blow Neon's
// leg timeout on multi-megabyte base64 payloads.
const LLM_IMAGE_MAX_EDGE = 1024;
const LLM_IMAGE_JPEG_QUALITY = 80;
const LLM_IMAGE_MIN_RESIZE_BYTES = 180 * 1024;

function fastFlashRetryOptions(policy) {
  const primary = policy?.primary;
  const needsFlash = primary?.provider === 'gemini' && Boolean(primary.model) && primary.model !== FAST_GEMINI_FALLBACK_MODEL;
  if (!needsFlash) return {};
  return {
    primaryRetry: { provider: 'gemini', model: FAST_GEMINI_FALLBACK_MODEL },
    primaryTimeoutMs: PRIMARY_GEMINI_MAX_MS,
    hardDeadline: true,
  };
}

function unavailableAnalysis(base, outcome, { photoCount, scale2, refereeOn }) {
  logger.warn(`[lawn-visit-assessment] unavailable (${outcome.reason || 'error'})`);
  return {
    ...base, status: 'unavailable', reason: outcome.reason || 'error',
    provider: null, model: null, fallbackUsed: false, usage: null, raw: null,
    ...emptyAnalysis(photoCount),
    ...(scale2 ? { scoreScale: 2 } : {}),
    ...(refereeOn ? { referee: skippedReferee('gemini_unavailable') } : {}),
  };
}

async function resolveVisitReferee({ refereeOn, outcome, policy, payload, photos, images, context, lighting, scale2, timeoutMs, started }) {
  if (!refereeOn) return { assessed: outcome.json, referee: null };
  // A second opinion + name referee follow any Gemini answer (primary Neon or
  // Flash fallback); skip only when the OpenAI backup answered instead.
  if (outcome.provider !== 'gemini') return { assessed: outcome.json, referee: skippedReferee('gemini_fallback') };
  const { json: assessed, referee } = await refereeVisit({
    policy, payload, geminiJson: outcome.json, visit: { photoCount: photos.length, images, context, lighting, scale2 },
    deadline: timeoutMs != null ? started + Math.max(1000, timeoutMs) : null,
  });
  if (referee?.outcome === 'settled') referee.adjustedFindings = assessed.findings;
  if (referee.triggered || referee.secondOpinion.called) {
    logger.info(`[lawn-visit-assessment] second opinion ${referee.secondOpinion.ok ? 'ok' : 'failed'}, referee ${referee.outcome} (${referee.disputes.length} disputed)`);
  }
  return { assessed, referee };
}

function priorComparisonImages(priorPhotos = []) {
  return (Array.isArray(priorPhotos) ? priorPhotos : [])
    .filter((p) => p && typeof p.data === 'string' && p.data.length > 0)
    .slice(0, 2);
}

function withPriorContext(visionContext, validPrior) {
  const base = visionContext || {};
  if (!validPrior.length) return base;
  return {
    ...base,
    priorPhotoCount: validPrior.length,
    priorPhotoDate: validPrior[0].date || null,
    priorPhotosLightMatched: validPrior.some((p) => p.lightMatched === true),
  };
}

function labeledPriorImages(validPrior) {
  return validPrior.map((p) => ({
    data: p.data,
    mimeType: String(p.mimeType || 'image/jpeg').toLowerCase(),
    label: `Previous visit reference (${p.date || 'prior'}, ${p.label || 'Lawn photo'}${p.lightMatched ? ', light-matched' : ''}) — comparison only`,
  }));
}

async function downscaleImageForLlm(img) {
  const raw = String(img?.data || '').replace(/^data:[^;]+;base64,/i, '').trim();
  if (!raw) return img;
  const buf = Buffer.from(raw, 'base64');
  if (buf.length < LLM_IMAGE_MIN_RESIZE_BYTES) return img;
  try {
    const resized = await sharp(buf)
      .rotate()
      .resize({ width: LLM_IMAGE_MAX_EDGE, height: LLM_IMAGE_MAX_EDGE, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: LLM_IMAGE_JPEG_QUALITY, mozjpeg: true })
      .toBuffer();
    if (resized.length > 0 && resized.length < buf.length) {
      return { ...img, data: resized.toString('base64'), mimeType: 'image/jpeg' };
    }
  } catch (err) {
    logger.warn?.(`[lawn-visit-assessment] LLM image resize skipped: ${err.message}`);
  }
  return img;
}

async function prepareVisitImagesForLlm(photos, zones, validPrior) {
  const rawImages = [
    ...photos.map((photo, index) => ({ data: photo.data, mimeType: (photo.mimeType || 'image/jpeg').toLowerCase(), label: photoLabel(index, zones[index]) })),
    ...labeledPriorImages(validPrior),
  ];
  return Promise.all(rawImages.map(downscaleImageForLlm));
}

function buildVisitDispatchPayload({ prompt, photoCount, context, shotList, zones, validPrior, images, thinkingLevel, timeoutMs }) {
  return {
    system: prompt.system,
    text: buildUserText(photoCount, context, { shotList, zones, priorPhotos: validPrior }),
    images,
    jsonMode: true,
    jsonSchema: prompt.schema,
    maxTokens: MAX_OUTPUT_TOKENS,
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(timeoutMs != null ? { timeoutMs: Math.max(1000, timeoutMs) } : {}),
    reasoningEffort: 'medium',
    laneId: 'lawn_visit_assessment',
    promptVersion: prompt.version,
  };
}

function completeVisitResult({ base, outcome, assessed, referee, photos, zones, context, shotList, lighting, scale2, refereeOn, started }) {
  return {
    ...base,
    status: 'complete',
    reason: null,
    provider: outcome.provider,
    model: outcome.model,
    fallbackUsed: !!outcome.fallbackUsed,
    usage: outcome.usage || null,
    raw: outcome.json,
    ...withoutNoteInfluencedProse(normalizeAssessment(assessed, photos.length, zones, { shotList, lighting, scale2 }), context.technicianNotes),
    ...(refereeOn ? { referee, latencyMs: Date.now() - started } : {}),
  };
}

async function analyzeVisit({ photos = [], priorPhotos = [], visionContext = {}, thinkingLevel, shotList = false, lighting = gateEnvValue('GATE_LAWN_VISIT_ASSESSMENT'), scale2 = lawnScoreScaleV2Live(), timeoutMs, skipReferee = false } = {}) {
  const { error, zones } = validateVisitPhotos(photos, { shotList });
  if (error) throw Object.assign(new Error(error), { code: 'INVALID_VISIT_PHOTOS', statusCode: 400 });
  const validPrior = priorComparisonImages(priorPhotos);
  const context = withPriorContext(visionContext, validPrior);
  const prompt = promptFor({ shotList, lighting, scale2 });
  const started = Date.now();
  const refereeOn = !skipReferee && lawnAssessmentRefereeLive();
  const makeBase = (failures) => ({
    promptVersion: prompt.version,
    contextHash: contextHash({ photos, photoZones: zones, priorPhotos: validPrior, visionContext: context, shotList, lighting, scale2 }),
    visionContext: contextSnapshot(context),
    technicianNotesPresent: !!context.technicianNotes,
    latencyMs: Date.now() - started,
    failures: Array.isArray(failures) ? failures : [],
  });
  try {
    const images = await prepareVisitImagesForLlm(photos, zones, validPrior);
    const policy = MODELS.TEXT_POLICIES.lawnVisitAssessment;
    const payload = buildVisitDispatchPayload({ prompt, photoCount: photos.length, context, shotList, zones, validPrior, images, thinkingLevel, timeoutMs });
    const outcome = await dispatchWithFallback(policy, payload, {
      validate: (result) => validateAssessmentJson(result, photos.length, { lighting, scale2 }),
      reserveFallbackBudget: true,
      ...fastFlashRetryOptions(policy),
    });
    const base = makeBase(outcome.failures);
    if (!outcome.ok) return unavailableAnalysis(base, outcome, { photoCount: photos.length, scale2, refereeOn });
    const { assessed, referee } = await resolveVisitReferee({ refereeOn, outcome, policy, payload, photos, images, context, lighting, scale2, timeoutMs, started });
    return completeVisitResult({ base, outcome, assessed, referee, photos, zones, context, shotList, lighting, scale2, refereeOn, started });
  } catch (err) {
    const msg = String(err?.message || err);
    logger.warn(`[lawn-visit-assessment] unexpected AI error, preserving photos: ${msg}`);
    return unavailableAnalysis(makeBase([{ error: msg }]), { reason: 'error' }, { photoCount: photos.length, scale2, refereeOn });
  }
}

function contextSnapshot(context) {
  const snapshot = {};
  for (const key of ['season', 'month', 'region', 'grassType', 'turfHeightIn', 'irrigation', 'priorSummary', 'priorPhotoCount', 'priorPhotoDate', 'priorPhotosLightMatched']) {
    if (context[key] != null) snapshot[key] = context[key];
  }
  return snapshot;
}

module.exports = {
  analyzeVisit, fastFlashRetryOptions, downscaleImageForLlm, visitPhotoFingerprint, notesFingerprint,
  FAST_GEMINI_FALLBACK_MODEL, PRIMARY_GEMINI_MAX_MS, LLM_IMAGE_MAX_EDGE, LLM_IMAGE_MIN_RESIZE_BYTES,
};
