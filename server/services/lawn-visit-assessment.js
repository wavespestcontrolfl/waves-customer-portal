/** One provider chain over every numbered photo in a technician's lawn visit. */
const MODELS = require('../config/models');
const logger = require('./logger');
const { dispatch, dispatchWithFallback, rejectCall } = require('./llm/call');
const {
  MAX_OUTPUT_TOKENS, promptFor, buildUserText, photoLabel, validateVisitPhotos, contextHash,
} = require('./lawn-visit-input');
const { validateAssessmentJson, normalizeAssessment, emptyAnalysis } = require('./lawn-visit-result');
const { withoutNoteInfluencedProse } = require('./lawn-visit-customer-copy');
const { lawnAssessmentRefereeLive, gateEnvValue, lawnScoreScaleV2Live } = require('../config/feature-gates');
const { refereeVisit, skippedReferee } = require('./lawn-visit-referee');

// Owner ruling 2026-12-15 ("neon"): when the primary Gemini model is a heavier
// Gemini 4 model (e.g. gemini-4-neon), cap its leg at 30 s and fall back to
// gemini-3.8-flash (10.6 s avg, 30/30 in the 30-visit check) before OpenAI.
const FAST_GEMINI_FALLBACK_MODEL = 'gemini-3.8-flash';
const PRIMARY_GEMINI_MAX_MS = 30 * 1000;

function primaryGeminiTimeoutMs(timeoutMs) {
  if (timeoutMs == null) return PRIMARY_GEMINI_MAX_MS;
  const budget = Math.max(1000, timeoutMs);
  if (budget > 25000) return Math.min(PRIMARY_GEMINI_MAX_MS, Math.max(1000, budget - 20000));
  return Math.max(1000, Math.floor(budget / 2));
}

function dispatchWithHardCap(route, routePayload, capMs) {
  const attempt = Promise.resolve()
    .then(() => dispatch(route, { ...routePayload, timeoutMs: capMs }))
    .catch((err) => {
      logger.warn(`[lawn-visit-assessment] ${route.model} dispatch threw: ${err.message}`);
      return { ok: false, reason: 'error' };
    });
  let timer;
  const timedOut = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, reason: `${route.provider}_timeout` }), capMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([attempt, timedOut]).finally(() => clearTimeout(timer));
}

function primaryLegFailure(primary, primaryResult, rejection) {
  const reason = rejection ? String(rejection) : (primaryResult?.reason || 'error');
  return {
    provider: primary.provider, model: primary.model, reason,
    ...(rejection ? { validator: true } : {}),
    ...(primaryResult?.usage ? { usage: primaryResult.usage } : {}),
  };
}

async function tryPrimaryGeminiLeg(primary, policyName, payload, validate, timeoutMs) {
  const result = await dispatchWithHardCap(primary, { ...payload, policyLabel: policyName }, primaryGeminiTimeoutMs(timeoutMs));
  if (!result?.ok) return { ok: false, failure: primaryLegFailure(primary, result, null) };
  const rejection = validate(result) || null;
  if (!rejection) return { ok: true, outcome: { ...result, provider: primary.provider, model: result.model || primary.model, fallbackUsed: false, failures: [] } };
  try { if (typeof rejectCall === 'function') rejectCall(result, String(rejection), true); } catch { /* best-effort */ }
  return { ok: false, failure: primaryLegFailure(primary, result, rejection) };
}

const shouldUseFastFlashLeg = (primary) => primary?.provider === 'gemini' && Boolean(primary.model)
  && primary.model !== FAST_GEMINI_FALLBACK_MODEL && typeof dispatch === 'function';

async function dispatchVisitChain(policy, payload, validate, timeoutMs, started) {
  const primary = policy?.primary;
  if (!shouldUseFastFlashLeg(primary)) return dispatchWithFallback(policy, payload, { validate, reserveFallbackBudget: true });
  const first = await tryPrimaryGeminiLeg(primary, policy.name || 'lawnVisitAssessment', payload, validate, timeoutMs);
  if (first.ok) return first.outcome;
  logger.warn(`[lawn-visit-assessment] primary ${primary.model} missed (${first.failure.reason}); falling back to ${FAST_GEMINI_FALLBACK_MODEL}`);
  const remainingMs = timeoutMs != null ? timeoutMs - (Date.now() - started) : null;
  if (remainingMs != null && remainingMs <= 0) return { ok: false, reason: 'timeout_budget_exhausted', failures: [first.failure] };
  const flashPolicy = { ...policy, primary: { provider: 'gemini', model: FAST_GEMINI_FALLBACK_MODEL } };
  const flashPayload = remainingMs != null ? { ...payload, timeoutMs: Math.max(1000, remainingMs) } : payload;
  const fallback = await dispatchWithFallback(flashPolicy, flashPayload, { validate, reserveFallbackBudget: true });
  const failures = [first.failure, ...(Array.isArray(fallback.failures) ? fallback.failures : [])];
  return fallback.ok ? { ...fallback, fallbackUsed: true, failures } : { ...fallback, failures };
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
  if (outcome.fallbackUsed) return { assessed: outcome.json, referee: skippedReferee('gemini_fallback') };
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

async function analyzeVisit({ photos = [], visionContext = {}, thinkingLevel, shotList = false, lighting = gateEnvValue('GATE_LAWN_VISIT_ASSESSMENT'), scale2 = lawnScoreScaleV2Live(), timeoutMs, skipReferee = false } = {}) {
  const { error, zones } = validateVisitPhotos(photos, { shotList });
  if (error) throw Object.assign(new Error(error), { code: 'INVALID_VISIT_PHOTOS', statusCode: 400 });
  const context = visionContext || {};
  const images = photos.map((photo, index) => ({ data: photo.data, mimeType: (photo.mimeType || 'image/jpeg').toLowerCase(), label: photoLabel(index, zones[index]) }));
  const prompt = promptFor({ shotList, lighting, scale2 });
  const started = Date.now();
  const policy = MODELS.TEXT_POLICIES.lawnVisitAssessment;
  const payload = {
    system: prompt.system, text: buildUserText(photos.length, context, { shotList, zones }), images,
    jsonMode: true, jsonSchema: prompt.schema, maxTokens: MAX_OUTPUT_TOKENS,
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(timeoutMs != null ? { timeoutMs: Math.max(1000, timeoutMs) } : {}),
    reasoningEffort: 'medium', laneId: 'lawn_visit_assessment', promptVersion: prompt.version,
  };
  const validate = (result) => validateAssessmentJson(result, photos.length, { lighting, scale2 });
  const outcome = await dispatchVisitChain(policy, payload, validate, timeoutMs, started);
  const refereeOn = !skipReferee && lawnAssessmentRefereeLive();
  const base = {
    promptVersion: prompt.version,
    contextHash: contextHash({ photos, photoZones: zones, visionContext: context, shotList, lighting, scale2 }),
    visionContext: contextSnapshot(context),
    technicianNotesPresent: !!context.technicianNotes,
    latencyMs: Date.now() - started,
    failures: Array.isArray(outcome.failures) ? outcome.failures : [],
  };
  if (!outcome.ok) return unavailableAnalysis(base, outcome, { photoCount: photos.length, scale2, refereeOn });
  const { assessed, referee } = await resolveVisitReferee({ refereeOn, outcome, policy, payload, photos, images, context, lighting, scale2, timeoutMs, started });
  return {
    ...base, status: 'complete', reason: null,
    provider: outcome.provider, model: outcome.model, fallbackUsed: !!outcome.fallbackUsed,
    usage: outcome.usage || null, raw: outcome.json,
    ...withoutNoteInfluencedProse(normalizeAssessment(assessed, photos.length, zones, { shotList, lighting, scale2 }), context.technicianNotes),
    ...(refereeOn ? { referee, latencyMs: Date.now() - started } : {}),
  };
}

function contextSnapshot(context) {
  const snapshot = {};
  for (const key of ['season', 'month', 'region', 'grassType', 'turfHeightIn', 'irrigation', 'priorSummary']) {
    if (context[key] != null) snapshot[key] = context[key];
  }
  return snapshot;
}

module.exports = { analyzeVisit, FAST_GEMINI_FALLBACK_MODEL, PRIMARY_GEMINI_MAX_MS };
