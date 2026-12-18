'use strict';

/**
 * Gemini Decisions API (v1beta/decisions) adapter.
 *
 * Single-leg calibrated decision model (yes/no, choice, rubric score) with 0
 * output tokens. Never throws; records usage to llm_dispatch_log via metrics.
 */

const logger = require('../logger');
const { PROVIDER, MODEL_CATALOG } = require('../../config/models');

const GEMINI_DECISIONS_API = 'https://generativelanguage.googleapis.com/v1beta/decisions';

function geminiDecisionModel(model) {
  const entry = MODEL_CATALOG[String(model || '')];
  return Boolean(entry && entry.provider === PROVIDER.GEMINI && Array.isArray(entry.caps) && entry.caps.includes('decision'));
}

function validateGeminiDecisionRequest({ model, input, questions }) {
  if (!geminiDecisionModel(model)) return 'gemini_unknown_model';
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

async function runGeminiDecision(
  { model, input, questions, timeoutMs = 2500, laneId, promptVersion, policyLabel } = {},
  { failedLeg, usageOf, recordLedgerCall, ledgerIdOf, abortAfter, isTimeoutError, nowMs, elapsedMs },
) {
  const base = { provider: 'gemini', requestedModel: model, laneId, promptVersion, policyLabel };
  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!apiKey) return failedLeg(base, { latencyMs: 0 }, 'no_key');
  const invalidReason = validateGeminiDecisionRequest({ model, input, questions });
  if (invalidReason) return failedLeg(base, { latencyMs: 0 }, invalidReason);
  let bodyText;
  try { bodyText = JSON.stringify({ model, input, questions }); } catch { return failedLeg(base, { latencyMs: 0 }, 'error'); }
  const t0 = nowMs();
  try {
    const resp = await fetch(GEMINI_DECISIONS_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: bodyText,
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
    logger.warn(`[llm] callGeminiDecision failed (${reason}): ${err.message}`);
    return failedLeg(base, { latencyMs: elapsedMs(t0) }, reason);
  }
}

module.exports = {
  GEMINI_DECISIONS_API,
  geminiDecisionModel,
  runGeminiDecision,
};
