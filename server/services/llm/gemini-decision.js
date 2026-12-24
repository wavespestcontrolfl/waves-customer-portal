'use strict';

// Gemini Decisions API (v1beta/decisions) adapter: 0 output tokens, never throws.
const logger = require('../logger');
const { PROVIDER, MODEL_CATALOG } = require('../../config/models');

const GEMINI_DECISIONS_API = 'https://generativelanguage.googleapis.com/v1beta/decisions';

function geminiDecisionModel(model) {
  const entry = MODEL_CATALOG[String(model || '')];
  return Boolean(entry && entry.provider === PROVIDER.GEMINI && Array.isArray(entry.caps) && entry.caps.includes('decision'));
}

const hasUnsupportedMedia = ({ images, documents, audio }) => Boolean(images?.length || documents?.length || audio?.length);

function validateGeminiDecisionRequest(args) {
  const { model, input, questions } = args;
  if (!geminiDecisionModel(model)) return 'gemini_unknown_model';
  if (hasUnsupportedMedia(args)) return 'gemini_decision_unsupported_media';
  if (!questions || typeof questions !== 'object' || Array.isArray(questions) || !Object.keys(questions).length) {
    return 'gemini_decision_requires_questions';
  }
  if (input === undefined || input === null || (typeof input === 'string' && !input.trim())) {
    return 'gemini_decision_requires_input';
  }
  return null;
}

function extractGeminiDecisionAnswers(data) {
  const answers = data?.answers;
  if (!answers || typeof answers !== 'object' || Array.isArray(answers) || !Object.keys(answers).length) return null;
  return answers;
}

function prepareGeminiDecisionCall(args) {
  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!apiKey) return { error: 'no_key' };
  const invalidReason = validateGeminiDecisionRequest(args);
  if (invalidReason) return { error: invalidReason };
  const { model, input, questions } = args;
  try { return { apiKey, bodyText: JSON.stringify({ model, input, questions }) }; } catch { return { error: 'error' }; }
}

async function runGeminiDecision(
  args = {},
  { failedLeg, usageOf, recordLedgerCall, ledgerIdOf, abortAfter, isTimeoutError, nowMs, elapsedMs, observeLlmDispatch },
) {
  const { model, timeoutMs = 2500, laneId, promptVersion, policyLabel } = args;
  const base = { provider: 'gemini', requestedModel: model, laneId, promptVersion, policyLabel };
  const prep = prepareGeminiDecisionCall(args);
  if (prep.error) return failedLeg(base, { latencyMs: 0 }, prep.error);
  const t0 = nowMs();
  try {
    if (observeLlmDispatch) observeLlmDispatch({ provider: 'gemini', model, policy: policyLabel }, { laneId });
    const resp = await fetch(GEMINI_DECISIONS_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': prep.apiKey },
      body: prep.bodyText,
      ...abortAfter(timeoutMs),
    });
    if (!resp.ok) {
      logger.warn(`[llm] Gemini Decisions ${resp.status}`);
      return failedLeg(base, { latencyMs: elapsedMs(t0) }, `gemini_${resp.status}`);
    }
    const data = (await resp.json()) || {};
    const served = { usage: usageOf('gemini', data), latencyMs: elapsedMs(t0) };
    const answers = extractGeminiDecisionAnswers(data);
    if (!answers) return failedLeg(base, served, 'empty_json');
    const result = { ok: true, json: answers, text: JSON.stringify(answers), model, usage: served.usage };
    ledgerIdOf.set(result, recordLedgerCall(base, { ...served, ok: true }));
    return result;
  } catch (err) {
    const reason = isTimeoutError(err) ? 'gemini_timeout' : 'error';
    // Never log raw err.message: JSON parse errors can embed response excerpts containing email PII.
    logger.warn(`[llm] callGeminiDecision failed (${reason}, ${err?.code || err?.name || 'error'})`);
    return failedLeg(base, { latencyMs: elapsedMs(t0) }, reason);
  }
}

module.exports = {
  GEMINI_DECISIONS_API,
  geminiDecisionModel,
  runGeminiDecision,
};
