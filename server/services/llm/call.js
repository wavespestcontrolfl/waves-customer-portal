/**
 * Shared cross-provider LLM dispatch.
 *
 * One fail-closed place to call OpenAI (Responses API), Gemini (generateContent),
 * or Anthropic (SDK) — factored from the hand-rolled, duplicated patterns in the
 * #1834 lawn-diagnostic pipeline (server/services/lawn-diagnostic-prompt.js) and
 * satellite-analyzer / call-recording-processor. Every function NEVER throws and
 * returns a uniform shape. `model` remains the requested route model for
 * existing callers; `servedModel` is the model identifier reported by the
 * provider and is omitted when the provider supplies no model telemetry:
 *
 *   { ok: true,  text, json, model, servedModel? }
 *   { ok: false, reason: 'no_key' | '<provider>_<status>' | '<provider>_timeout' | 'empty_json' | 'error', usage? }
 *
 * `usage` rides on a failure only when the provider billed the leg (an
 * incomplete / refused / unparseable answer); a chain's `failures` entries
 * carry it too, so a caller can account for every leg it paid for.
 *
 * (callTypeSafe and callWorkersAIDecision are the decision-only exceptions:
 * they return typed `answers` as `json`, via ROUTES.typedDecision /
 * ROUTES.typedDecisionClef.)
 *
 * Callers route via dispatch(route, payload) where `route` is a models.ROUTES
 * entry ({ provider, model }). On { ok: false } the caller falls back to its
 * existing path — these helpers add a provider option, they don't replace the
 * caller's safety ladder.
 *
 * NOT for managed agents — the Managed Agents API (SSE sessions, server-side tool
 * loop) is a different surface and stays in the agent files.
 */

const logger = require('../logger');
const { PROVIDER, MODEL_CATALOG } = require('../../config/models');
const { anthropicMaxTokens, anthropicEffortFor } = require('./anthropic-wire');
const agentContext = require('../agent-control/context');
const { trackBilledKey } = require('./billed-key');
const { anthropicOnlyLane } = require('./max-plan-lanes');
const { GEMINI_DECISIONS_API, geminiDecisionModel, runGeminiDecision } = require('./gemini-decision');
const circuitBreaker = require('./circuit-breaker');
// Top-level (not lazy) so the ledger shares this module's agent-control
// context instance; every use below is wrapped so it can never break a call.
const metrics = require('../llm-dispatch-metrics');
const spendWriteGuard = require('../spend-write-guard');

let Anthropic;
try { Anthropic = require('@anthropic-ai/sdk'); } catch { Anthropic = null; }

const OPENAI_RESPONSES_API = 'https://api.openai.com/v1/responses';
const TYPESAFE_SYSTEMONE_API = 'https://api.typesafe.ai/v1/systemone';
// Only a dated Jev version is allowed on the wire: the `jev-latest` alias moves
// under us, so a typed-decision package's answers would silently change.
const TYPESAFE_PINNED_MODEL_RE = /^jev-\d+\.\d+\.\d+$/;
// Cloudflare Workers AI REST: POST <base>/<account id>/ai/run/@cf/cloudflare/<model>.
const WORKERS_AI_ACCOUNTS_API = 'https://api.cloudflare.com/client/v4/accounts';
// Clef takes up to four embedded images beside `state` and `questions`; a
// request over ~150 KB is refused by the provider (HTTP 413, measured
// 2026-10-02). The budget is the whole serialized body (images + state +
// questions); typed-decisions/image-budget.js fits photos under the same
// number, minus clefBodyOverhead(state, questions).
const CLEF_MAX_IMAGES = 4;
const CLEF_IMAGES_BUDGET_BYTES = 150 * 1024;
// Clef takes embedded JPEG, PNG or WebP only (Cloudflare's Clef schema); the
// decoded bytes must carry that format's signature, so a GIF, SVG, HEIC or
// arbitrary bytes behind an image MIME are refused before the network.
const CLEF_DATA_URL_RE = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/;
const CLEF_IMAGE_SIGNATURES = {
  jpeg: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  png: (b) => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  webp: (b) => b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP',
};
// A Workers AI decision model is one the catalog registers as Cloudflare's
// with the 'decision' cap (config/models.js is the one place ids live).
function workersAiDecisionModel(model) {
  const entry = MODEL_CATALOG[String(model || '')];
  return Boolean(entry && entry.provider === PROVIDER.CLOUDFLARE && Array.isArray(entry.caps) && entry.caps.includes('decision'));
}

// Default per-request ceiling when a caller supplies no timeoutMs. Mirrors the
// Anthropic SDK's built-in 10-minute default (which bounded these lanes before
// the cross-provider failover), so a fetch-based primary that accepts the
// connection and then stalls can never hang forever — it aborts and the
// dispatcher moves to the backup provider.
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
// Total wall-clock budget for a dispatchWithFallback chain when the caller
// supplies no timeoutMs — bounds user-facing lanes (reports, review replies,
// SMS drafts) well under the single-adapter 10-minute default while leaving
// room for both legs of long generations.
const DEFAULT_FALLBACK_BUDGET_MS = 4 * 60 * 1000;

// Reasoning-safe floor for GPT-5-line Responses requests. OpenAI bills
// reasoning tokens against max_output_tokens, so a tiny caller cap (e.g. the
// 60-token SMS service-intent classifier) can be consumed entirely by
// reasoning: the response returns status:"incomplete" with no visible JSON
// and the whole leg reads as a provider failure. Below this floor the adapter
// requests minimal reasoning AND widens the wire-level cap to the floor so
// the visible JSON always has room; lanes at/above the floor keep the
// caller's cap and effort unchanged.
const OPENAI_REASONING_FLOOR_TOKENS = 1024;
const geminiKey = () => process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';
// The key travels in the x-goog-api-key header, never the URL: URLs end up in logs and traces.
const geminiUrl = (model) =>
  `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

// Minimal OpenAI Responses-API text extractor (from lawn-diagnostic-prompt.js).
function extractOpenAIText(data) {
  if (typeof data?.output_text === 'string') return data.output_text;
  const parts = [];
  for (const item of data?.output || []) {
    for (const content of item?.content || []) {
      if ((content?.type === 'output_text' || content?.type === 'text') && content.text) parts.push(content.text);
    }
  }
  return parts.join('');
}

// A completed Responses body whose message content is a `refusal` block —
// the model declined; there is no text to extract. Null when it answered.
function extractOpenAIRefusal(data) {
  for (const item of data?.output || []) {
    for (const content of item?.content || []) {
      if (content?.type === 'refusal') return String(content.refusal || '');
    }
  }
  return null;
}

// Fence/preamble-tolerant JSON parse (from lawn-diagnostic-prompt.js). Returns null on failure.
/**
 * First text block of an Anthropic response. Reasoning-capable models put a
 * thinking block first, so `content[0].text` reads undefined on a valid
 * reply; every direct SDK site reads through this instead. Older SDK/test
 * adapters may omit the block type while still carrying text — accepted.
 */
function anthropicText(response) {
  return (response?.content || []).find((b) => b?.type === 'text' || (b?.type == null && typeof b?.text === 'string'))?.text || '';
}

function parseLooseJson(text) {
  if (!text) return null;
  const clean = String(text).replace(/```json|```/g, '').trim();
  try { return JSON.parse(clean); } catch { /* tolerate a short preamble */ }
  const objectStart = clean.indexOf('{');
  const arrayStart = clean.indexOf('[');
  // Earliest start first (previous behavior), but a bracketed PREAMBLE before
  // the payload ("Note [draft]: {...}") must not eat the real value — when
  // the first candidate fails, the other bracket kind gets its own try.
  const starts = [objectStart, arrayStart].filter((index) => index >= 0).sort((a, b) => a - b);
  for (const start of starts) {
    const end = clean[start] === '[' ? clean.lastIndexOf(']') : clean.lastIndexOf('}');
    if (end <= start) continue;
    const candidate = clean.slice(start, end + 1);
    try { return JSON.parse(candidate); } catch { /* fall through to mechanical repair */ }
    const repaired = parseRepairedJson(candidate);
    if (repaired !== null) return repaired;
  }
  return null;
}

// Mechanical repair for the syntax slips models actually produce, ported from
// the pre-failover newsletter drafter (which repaired before failing):
// trailing commas before a closing bracket, and raw control characters inside
// string literals — multiline string fields (newsletter htmlBody/textBody)
// arrive with literal line breaks the model forgot to escape, which strict
// JSON.parse rejects. The walk tracks string boundaries (honoring backslash
// escapes), so control characters INSIDE a string are escaped (\n / \r / \t /
// \uXXXX) while the same characters BETWEEN tokens — legitimate JSON
// formatting — pass through untouched. Returns the parsed value or null;
// never throws. Living here (not in the newsletter) means every
// dispatchWithFallback lane recovers repairable output instead of burning the
// leg as empty_json.
function parseRepairedJson(raw) {
  raw = String(raw);
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (!inString) {
      // Only remove trailing commas between tokens; quoted values and keys
      // can legitimately contain comma/bracket sequences.
      if (ch === ',') {
        let next = i + 1;
        while (next < raw.length && /\s/.test(raw[next])) next += 1;
        if (raw[next] === ']' || raw[next] === '}') {
          i = next - 1;
          continue;
        }
      }
      if (ch === '"') inString = true;
      out += ch;
      continue;
    }
    if (escaped) { out += ch; escaped = false; continue; }
    if (ch === '\\') { out += ch; escaped = true; continue; }
    if (ch === '"') { inString = false; out += ch; continue; }
    const code = ch.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) {
      out += ch === '\n' ? '\\n'
        : ch === '\r' ? '\\r'
          : ch === '\t' ? '\\t'
            : `\\u${code.toString(16).padStart(4, '0')}`;
      continue;
    }
    out += ch;
  }
  try { return JSON.parse(out); } catch { return null; }
}

// Per-provider image block shapes (normalized input: { data: base64, mimeType, label? }).
const toOpenAIImage = (img) => ({ type: 'input_image', image_url: `data:${img.mimeType || 'image/jpeg'};base64,${img.data}` });
const toGeminiImage = (img) => ({ inline_data: { mime_type: img.mimeType || 'image/jpeg', data: img.data } });
// A payload `audio` clip ({ mimeType, data: base64 }) rides the Gemini leg as an
// inline part ahead of the prompt. No other leg takes audio (see dispatch).
const toGeminiAudio = (clip) => ({ inline_data: { mime_type: clip.mimeType || 'audio/mpeg', data: clip.data } });
const toAnthropicImage = (img) => ({ type: 'image', source: { type: 'base64', media_type: img.mimeType || 'image/jpeg', data: img.data } });
// An image `label` ("Photo 2 (back)") rides as a text part placed immediately
// before its image on every provider, so a multi-image lane's findings can
// cite the photo they came from; an unlabeled image is emitted exactly as before.
const withImageLabels = (images, toImage, toText) => images.flatMap((img) => (
  img && img.label ? [toText(String(img.label)), toImage(img)] : [toImage(img)]
));

// The adapter's OWN timeout, as each transport reports it: an
// AbortSignal.timeout() fetch rejects with a DOMException named TimeoutError
// (undici); the Anthropic SDK throws APIConnectionTimeoutError (statusless);
// undici connect / headers timeouts surface as a cause code. A caller's
// manual abort (AbortError) is not a timeout and stays 'error'.
function isTimeoutError(err) {
  const name = String(err?.name || '');
  if (name === 'TimeoutError' || name === 'APIConnectionTimeoutError') return true;
  return /TIMEOUT|ETIMEDOUT/.test(String(err?.code || err?.cause?.code || ''));
}

// `<provider>_<status>` from the SDK / message, `<provider>_timeout` for the
// adapter's own deadline (so the failure classifier files it as timeout, not
// as broken plumbing — Codex on PR #3793), else 'error'.
// A call refused here before it went out (spoken-wallet.js) is no provider call: failedLeg writes no row for it.
const NOT_SENT = 'not_sent';
const failureReason = (provider, err) => (err?.notSent ? NOT_SENT : isTimeoutError(err) ? `${provider}_timeout` : 'error');

function providerErrorReason(provider, err) {
  if (err?.notSent) return NOT_SENT;
  const directStatus = Number(err?.status || err?.statusCode);
  if (Number.isInteger(directStatus) && directStatus >= 100 && directStatus <= 599) {
    return `${provider}_${directStatus}`;
  }
  if (isTimeoutError(err)) return `${provider}_timeout`;
  const messageStatus = String(err?.message || '').match(/(?:^|\s)([1-5]\d{2})(?:\s|$)/)?.[1];
  return messageStatus ? `${provider}_${messageStatus}` : 'error';
}

// Call ledger (GATE_LLM_CALL_LEDGER, dark by default): one llm_dispatch_log
// row per provider call, written by the adapters themselves so bare
// `dispatch` and `dispatchWithFallback` legs are recorded alike. Lazy-required
// and fire-and-forget for the same reason recordDispatchOutcome is: the
// ledger can never slow down or break the call it observes. `base` is the
// adapter's identity (provider, requested model, ambient lane/prompt-version
// overrides); `outcome` is what happened.
// Latency rides a monotonic clock (performance.now), never Date.now: the
// dispatcher's deadline math uses Date.now and tests pin it.
const nowMs = () => performance.now();
const elapsedMs = (t0) => Math.round(performance.now() - t0);
// The ledger row id of an adapter result the chain may still reject (the
// validate hook): keyed by the result object so nothing rides on the value
// callers receive.
const ledgerIdOf = new WeakMap();
function recordLedgerCall(base, outcome) {
  try {
    const callId = metrics.recordCall({
      provider: base.provider,
      requestedModel: base.requestedModel,
      laneId: base.laneId,
      promptVersion: base.promptVersion,
      policyLabel: base.policyLabel,
      servedModel: outcome.servedModel,
      providerRef: outcome.providerRef,
      usage: outcome.usage,
      latencyMs: outcome.latencyMs,
      ok: outcome.ok,
      errorCode: outcome.errorCode,
    });
    return callId;
  } catch (err) {
    logger.debug(`[llm] call ledger skipped: ${err.message}`);
    return null;
  }
}
// An answered call the chain then rejects is a failed leg in the ledger too
// (Codex r13 on #3846): the adapter's ok row flips to the rejection code.
// Intentional `all_dropped` grounding discards are valid empty answers
// (not provider failures), so keep the call ledger row ok (owner 2026-12-02).
function rejectLedgerCall(result, reason, validator) {
  if (reason === 'all_dropped') return;
  try {
    const callId = ledgerIdOf.get(result);
    if (callId !== undefined) metrics.failCall(callId, reason, { validator });
    else if (result?.response) metrics.ledgerCallRejected(result.response, reason);
  } catch (err) {
    logger.debug(`[llm] call ledger rejection skipped: ${err.message}`);
  }
}
// dispatch() has no validate hook: a caller whose own check rejects an answer
// the adapter filed as ok flips that leg's row with this (dispatchWithFallback
// callers pass `validate` instead). No-op for a result the adapter did not file.
function rejectCall(result, reason) {
  if (result && typeof result === 'object') rejectLedgerCall(result, reason, true);
}
function usageOf(provider, data) {
  try { return metrics.extractUsage(provider, data); } catch { return null; }
}

/**
 * OpenAI Responses API. The system prompt rides the Responses `instructions`
 * channel (system/developer priority) — never concatenated into the user
 * message — so on fallback legs carrying user-controlled payloads (inbound
 * customer SMS/email bodies) customer text cannot claim the same instruction
 * priority as voice/safety rules. This mirrors callAnthropic's real `system`
 * field. jsonMode parses the reply via parseLooseJson.
 */
// jsonSchema (optional, JSON-schema object; objects need additionalProperties:
// false and every key in `required`): with jsonMode it turns the provider's
// structured-output mode on — the model is constrained to the schema instead
// of being asked in prose to "return only JSON". Anthropic:
// output_config.format json_schema; OpenAI Responses: text.format json_schema
// (strict); Gemini: generationConfig.response_json_schema alongside the JSON
// mime type. The reply still goes through
// parseLooseJson, so a site converts by adding its schema and deleting its
// JSON-shape prose — nothing else about the site changes.
// laneId / promptVersion / policyLabel are call-ledger correlation only
// (explicit beats the ambient agent-control scope); they never reach the wire.
// ── One outcome contract for every adapter ────────────────────────────
// A leg fails the same way on every provider: the call row and the value the
// caller gets back agree (recorded AND returned — the cross-provider fallback
// runs on the same verdict the ledger files). `served` is what the
// provider told us about the answer (model, id, usage, latency).
// A billed leg that failed still spent tokens: its usage rides on the
// failure so a chain's caller can account for every leg, not only the
// winner. A usage the provider reported no counts for is not billed.
const billedUsage = (usage) => (usage && (Number.isFinite(usage.input_tokens) || Number.isFinite(usage.output_tokens)) ? usage : null);
const incompleteTextOf = new WeakMap();
function failedLeg(base, served, code, partialText) {
  if (code !== NOT_SENT) recordLedgerCall(base, { ...served, ok: false, errorCode: code });
  const usage = billedUsage(served.usage);
  const res = { ok: false, reason: code, ...(usage ? { usage } : {}) };
  if (partialText) incompleteTextOf.set(res, partialText);
  return res;
}

// The tail every adapter shares once the provider's own verdict is in: a
// text-mode answer with nothing in it is a failed leg (Codex r15 on #3846 —
// a bare dispatch never reached the chain's check, so its call row said ok
// while the sms canary called the same result an outage); JSON mode parses
// the reply and fails an empty parse. `extras` are the provider-specific
// result fields (usage / raw response) callers already read.
function settleLeg(base, served, out, jsonMode, extras) {
  if (!jsonMode && !String(out || '').trim()) return failedLeg(base, served, 'empty_text');
  const json = jsonMode ? parseLooseJson(out) : null;
  if (jsonMode && !json) return failedLeg(base, served, 'empty_json');
  const result = {
    ok: true,
    text: out,
    json,
    ...extras,
    ...(typeof served.servedModel === 'string' && served.servedModel.trim()
      ? { servedModel: served.servedModel } : {}),
  };
  ledgerIdOf.set(result, recordLedgerCall(base, { ...served, ok: true }));
  return result;
}

// fetch's abort signal for a budgeted call (both REST adapters).
function abortAfter(timeoutMs, externalSignal) {
  const timeoutSignal = timeoutMs && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs)
    : null;
  const signals = [externalSignal, timeoutSignal].filter(Boolean);
  if (!signals.length) return {};
  if (signals.length === 1) return { signal: signals[0] };
  return typeof AbortSignal.any === 'function'
    ? { signal: AbortSignal.any(signals) }
    : { signal: externalSignal || timeoutSignal };
}

// A provider's non-success status as a ledger code: `<provider>_<status>`
// lower-cased, anything outside [a-z_] folded to '_'.
const statusCode = (provider, status) => `${provider}_${String(status).toLowerCase().replace(/[^a-z_]/g, '_')}`;

// ── OpenAI ────────────────────────────────────────────────────────────
// The Responses request. store:false on EVERY request through this adapter
// — the API retains application state by default, and these lanes carry
// customer PII (inbound email sender/subject/body, call transcripts,
// names/addresses).
function openAIRequest({ model, system, text, images, documents, jsonMode, jsonSchema, maxTokens, reasoningEffort }) {
  const content = [{ type: 'input_text', text: text || '' }, ...withImageLabels(images, toOpenAIImage, (label) => ({ type: 'input_text', text: label })),
    ...documents.map((doc) => ({ type: 'input_file', filename: doc.filename, file_data: `data:application/pdf;base64,${doc.data}` }))];
  const body = { model, input: [{ role: 'user', content }], store: false };
  if (system) body.instructions = system;
  if (jsonMode && jsonSchema) body.text = { format: { type: 'json_schema', name: 'structured_response', schema: jsonSchema, strict: true } };
  // Gate reasoning by cap — see OPENAI_REASONING_FLOOR_TOKENS. Big lanes
  // keep the caller's cap and the standard effort (default 'low') exactly
  // as before; tiny sub-floor lanes drop to minimal effort. The wire-cap
  // widening is JSON lanes ONLY: free-text routes use the caller cap as
  // their last length guard (/api/review-gate 256-token review body, SMS
  // drafts), so widening there would let the OpenAI leg bypass route-level
  // size limits.
  const isGpt5 = /^gpt-5(?:\.|-|$)/i.test(String(model || ''));
  // The GPT-6 line takes the same Responses `reasoning` object; its efforts
  // start at 'low' (no 'none'), so a sub-floor cap lands there instead.
  const isGpt6 = /^gpt-6(?:\.|-|$)/i.test(String(model || ''));
  const tinyCap = (isGpt5 || isGpt6) && Number.isFinite(maxTokens) && maxTokens > 0 && maxTokens < OPENAI_REASONING_FLOOR_TOKENS;
  if (maxTokens) body.max_output_tokens = tinyCap && jsonMode ? OPENAI_REASONING_FLOOR_TOKENS : maxTokens;
  // 'none' — the GPT-5.6 line's supported efforts are none/low/medium/
  // high/xhigh/max ('minimal' 400s); tiny caps want zero reasoning tokens.
  if (isGpt5 || isGpt6) body.reasoning = { effort: tinyCap ? (isGpt6 ? 'low' : 'none') : reasoningEffort };
  return body;
}

// The provider's own verdict on a 200 body, or null when the answer stands.
// 'incomplete' is the model's output cut off (max_output_tokens); any other
// terminal state (failed, cancelled …) is the provider's failure — its own
// code, filed as provider, never as incomplete output. A refusal block is a
// failed leg in BOTH modes, as an Anthropic stop_reason 'refusal' is.
function openAIVerdict(data, out) {
  const id = data.id || 'no id';
  if (data.status && data.status !== 'completed') {
    // Bounded diagnostics only: a provider error MESSAGE can quote the
    // rejected input, so the reason / error code and response id are
    // logged and the message never is.
    const detail = (data.incomplete_details || {}).reason || (data.error || {}).code;
    logger.warn(`[llm] OpenAI response ${data.status}${detail ? ` (${detail})` : ''} (${id})`);
    return { code: data.status === 'incomplete' ? 'openai_incomplete' : statusCode('openai', data.status) };
  }
  const refusal = extractOpenAIRefusal(data);
  if (refusal !== null && !out) {
    // The refusal body can echo customer detail from the prompt — never
    // logged.
    logger.warn(`[llm] OpenAI refusal (${id})`);
    return { code: 'openai_refusal' };
  }
  return null;
}

async function callOpenAI({ model, system, text, images = [], documents = [], jsonMode = true, jsonSchema, maxTokens, timeoutMs = DEFAULT_TIMEOUT_MS, signal, reasoningEffort = 'low', laneId, promptVersion, policyLabel } = {}) {
  if (!process.env.OPENAI_API_KEY) return { ok: false, reason: 'no_key' };
  const base = { provider: 'openai', requestedModel: model, laneId, promptVersion, policyLabel };
  const t0 = nowMs();
  try {
    const wire = openAIRequest({ model, system, text, images, documents, jsonMode, jsonSchema, maxTokens, reasoningEffort });
    const body = JSON.stringify(wire);
    const fetchOpts = { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.OPENAI_API_KEY}` }, body, ...abortAfter(timeoutMs, signal) };
    spendWriteGuard.observeLlmDispatch({ provider: 'openai', model, policy: policyLabel }, { laneId, request: body, maxTokens: wire.max_output_tokens });
    const resp = await fetch(OPENAI_RESPONSES_API, fetchOpts);
    if (!resp.ok) {
      logger.warn(`[llm] OpenAI ${resp.status}`);
      return failedLeg(base, { latencyMs: elapsedMs(t0) }, `openai_${resp.status}`);
    }
    const data = (await resp.json()) || {};
    // Latency includes the body read; usage is recorded on every billed
    // outcome (incomplete and empty_json cost tokens too).
    const out = extractOpenAIText(data);
    const served = { servedModel: data.model, providerRef: data.id, usage: usageOf('openai', data), latencyMs: elapsedMs(t0) };
    const verdict = openAIVerdict(data, out);
    const tokenCut = verdict?.code === 'openai_incomplete' && data.incomplete_details?.reason === 'max_output_tokens';
    if (verdict) return failedLeg(base, served, verdict.code, tokenCut ? out : null);
    return settleLeg(base, served, out, jsonMode, { model, usage: served.usage });
  } catch (err) {
    // fetch / body-read failures carry no HTTP status; only the adapter's own
    // timeout is distinguished (a stray number in a parse error is not one).
    const reason = failureReason('openai', err);
    logger.error(`[llm] callOpenAI failed (${reason}): ${err.message}`);
    return failedLeg(base, { latencyMs: elapsedMs(t0) }, reason);
  }
}

// ── TypeSafe Jev (typed decisions) ───────────────────────────────────
/**
 * TypeSafe SystemOne: a decision-only model. It takes a `state` (string /
 * object / array) and a map of typed `questions` (noul = yes/no probability,
 * choice, score) and returns one typed answer per question id — never free
 * text. Same contract as callOpenAI: never throws, `{ ok:false, reason }` on
 * any miss (`no_key`, `typesafe_<status>`, `typesafe_timeout`, `error`,
 * `empty_json`, `typesafe_unpinned_model`); on success `json` is the `answers`
 * map. 429 / 529 are the provider asking to back off: they surface as
 * reasons and the caller keeps its existing path; this adapter never retries.
 * `model` must be a pinned version (jev-N.N.N), checked before any network call.
 */
async function callTypeSafe({ model, state, questions, timeoutMs = 15000, laneId, promptVersion, policyLabel } = {}) {
  // `text` is the state, so a lane that opts into traces behaves like the
  // other adapters (the trace writer redacts and caps it).
  const base = { provider: 'typesafe', requestedModel: model, laneId, promptVersion, policyLabel };
  // Unlike the text adapters, a missing key or an unpinned model still files a
  // failed ledger row (Codex #5476 r3): this lane is dark and has no user in
  // front of it, so the ledger is the only place a dead credential shows.
  if (!process.env.TYPESAFE_API_KEY) return failedLeg(base, { latencyMs: 0 }, 'no_key');
  if (!TYPESAFE_PINNED_MODEL_RE.test(String(model || ''))) return failedLeg(base, { latencyMs: 0 }, 'typesafe_unpinned_model');
  const t0 = nowMs();
  try {
    const reqOpts = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.TYPESAFE_API_KEY}` },
      body: JSON.stringify({ model, state, questions }),
      ...abortAfter(timeoutMs),
    };
    spendWriteGuard.observeLlmDispatch({ provider: 'typesafe', model, policy: policyLabel }, { laneId });
    const resp = await fetch(TYPESAFE_SYSTEMONE_API, reqOpts);
    if (!resp.ok) {
      logger.warn(`[llm] TypeSafe ${resp.status}`);
      return failedLeg(base, { latencyMs: elapsedMs(t0) }, `typesafe_${resp.status}`);
    }
    const data = (await resp.json()) || {};
    const answers = data.answers && typeof data.answers === 'object' && !Array.isArray(data.answers) ? data.answers : null;
    const text = answers ? JSON.stringify(answers) : '';
    const served = { servedModel: data.model, usage: usageOf('typesafe', data), latencyMs: elapsedMs(t0) };
    if (!answers || !Object.keys(answers).length) return failedLeg(base, served, 'empty_json');
    const result = {
      ok: true,
      json: answers,
      text,
      model,
      usage: served.usage,
      ...(typeof data.model === 'string' && data.model.trim() ? { servedModel: data.model } : {}),
    };
    ledgerIdOf.set(result, recordLedgerCall(base, { ...served, ok: true }));
    return result;
  } catch (err) {
    const reason = failureReason('typesafe', err);
    logger.error(`[llm] callTypeSafe failed (${reason}): ${err.message}`);
    return failedLeg(base, { latencyMs: elapsedMs(t0) }, reason);
  }
}

// What callWorkersAIDecision does with `images`: `present` (any to send) and
// `bad` (an entry that is not a canonical base64 image data URL).
function clefImagesPlan(images) {
  if (images == null || (Array.isArray(images) && !images.length)) return { present: false, bad: false };
  const list = Array.isArray(images) ? images : [];
  let bad = !Array.isArray(images);
  for (const image of list) {
    const match = typeof image === 'string' ? CLEF_DATA_URL_RE.exec(image) : null;
    const decoded = match && match[2].length % 4 === 0 ? Buffer.from(match[2], 'base64') : null;
    // Buffer.from silently truncates malformed base64 ("A", "AA="): only a
    // payload that round-trips byte-for-byte is the image we send,
    // and only when its bytes are the format its MIME names.
    if (!decoded || decoded.toString('base64') !== match[2] || !CLEF_IMAGE_SIGNATURES[match[1]](decoded)) { bad = true; break; }
  }
  return { present: true, bad };
}
// The wire body (`images` only when there are some, so an image-free body is unchanged).
const clefBody = (plan, images, state, questions) => (plan.present ? { images, state, questions } : { state, questions });
// The refusal for an image request, checked before any network call: a bad
// entry, more than four images, or a SERIALIZED body (images + state +
// questions) over the provider's measured limit, in UTF-8 bytes (what goes
// on the wire; accented transcript text is two bytes a character).
function clefImagesRefusal(plan, bodyText, images) {
  if (!plan.present) return null;
  if (plan.bad) return 'cloudflare_bad_images';
  if (images.length > CLEF_MAX_IMAGES || Buffer.byteLength(bodyText, 'utf8') > CLEF_IMAGES_BUDGET_BYTES) return 'cloudflare_images_too_large';
  return null;
}

// ── Cloudflare Clef (typed decisions on Workers AI) ───────────────────
/**
 * Clef / Clef-flash: decision-only models served by Workers AI, taking the
 * same `state` + typed `questions` as Jev and answering in the same shape
 * (verified against the live endpoint 2026-10-02: `{ result: { model,
 * answers: { <id>: { type:'noul', noul } | { type:'choice', choice,
 * probabilities, confidence } | { type:'score', score, legend, probabilities,
 * confidence } }, usage }, success, errors }`). Same contract as
 * callTypeSafe: never throws, `{ ok:false, reason }` on any miss (`no_key`,
 * `cloudflare_unknown_model`, `cloudflare_<status>`, `cloudflare_unsuccessful`,
 * `cloudflare_timeout`, `error`, `empty_json`); on success `json` is the
 * `answers` map and `servedModel` is what the provider reports. Never retries.
 * `images` (optional, <= 4 data-URL strings) ride the body as
 * `{ images, state, questions }`; with none the body is `{ state, questions }`
 * exactly. More than 4, a non-data-URL or non-canonical base64 entry
 * (`cloudflare_bad_images`) or a serialized body over 150 KB
 * (`cloudflare_images_too_large`) fails the leg BEFORE any
 * network call.
 * Credentials: CF_WORKERS_AI_TOKEN (a least-privilege "Workers AI - Read"
 * token) or, when unset, the existing CF_API_TOKEN; plus CF_ACCOUNT_ID.
 */
async function callWorkersAIDecision({ model, state, questions, images, timeoutMs = 15000, laneId, promptVersion, policyLabel } = {}) {
  const plan = clefImagesPlan(images);
  const base = { provider: 'cloudflare', requestedModel: model, laneId, promptVersion, policyLabel };
  const token = process.env.CF_WORKERS_AI_TOKEN || process.env.CF_API_TOKEN;
  const account = process.env.CF_ACCOUNT_ID;
  // Like callTypeSafe, a missing credential or an unknown model files a failed
  // ledger row: this lane is dark, so the ledger is where a dead key shows.
  if (!token || !account) return failedLeg(base, { latencyMs: 0 }, 'no_key');
  if (!workersAiDecisionModel(model)) return failedLeg(base, { latencyMs: 0 }, 'cloudflare_unknown_model');
  let bodyText;
  try { bodyText = JSON.stringify(clefBody(plan, images, state, questions)); } catch { return failedLeg(base, { latencyMs: 0 }, 'error'); }
  const refusal = clefImagesRefusal(plan, bodyText, images);
  if (refusal) return failedLeg(base, { latencyMs: 0 }, refusal);
  const t0 = nowMs();
  try {
    spendWriteGuard.observeLlmDispatch({ provider: 'cloudflare', model, policy: policyLabel }, { laneId });
    const resp = await fetch(`${WORKERS_AI_ACCOUNTS_API}/${encodeURIComponent(account)}/ai/run/@cf/cloudflare/${model}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: bodyText,
      ...abortAfter(timeoutMs),
    });
    if (!resp.ok) {
      logger.warn(`[llm] Workers AI ${resp.status}`);
      return failedLeg(base, { latencyMs: elapsedMs(t0) }, `cloudflare_${resp.status}`);
    }
    const envelope = (await resp.json()) || {};
    // A 200 whose envelope says the run failed carries no answers to trust.
    if (envelope.success === false) return failedLeg(base, { latencyMs: elapsedMs(t0) }, 'cloudflare_unsuccessful');
    const data = envelope.result && typeof envelope.result === 'object' ? envelope.result : {};
    const answers = data.answers && typeof data.answers === 'object' && !Array.isArray(data.answers) ? data.answers : null;
    const text = answers ? JSON.stringify(answers) : '';
    const served = { servedModel: data.model, usage: usageOf('cloudflare', data), latencyMs: elapsedMs(t0) };
    if (!answers || !Object.keys(answers).length) return failedLeg(base, served, 'empty_json');
    const result = {
      ok: true,
      json: answers,
      text,
      model,
      usage: served.usage,
      ...(typeof data.model === 'string' && data.model.trim() ? { servedModel: data.model } : {}),
    };
    ledgerIdOf.set(result, recordLedgerCall(base, { ...served, ok: true }));
    return result;
  } catch (err) {
    const reason = failureReason('cloudflare', err);
    logger.error(`[llm] callWorkersAIDecision failed (${reason}): ${err.message}`);
    return failedLeg(base, { latencyMs: elapsedMs(t0) }, reason);
  }
}

async function callGeminiDecision(args = {}) {
  return runGeminiDecision(args, {
    failedLeg, usageOf, recordLedgerCall, ledgerIdOf, abortAfter, failureReason, nowMs, elapsedMs,
    observeLlmDispatch: spendWriteGuard.observeLlmDispatch,
  });
}

// ── Gemini ────────────────────────────────────────────────────────────
// Every text part of the first Gemini candidate, joined. Gemini 3.x Flash is a
// thinking model: a thought part can precede the answer part, so parts[0].text
// alone misses the JSON. Parts the API marks as thoughts are skipped. The one
// parser for callGemini AND the direct-fetch photo services.
function geminiText(data) {
  const candidate = ((data || {}).candidates || [])[0] || {};
  return ((candidate.content || {}).parts || []).filter((p) => p && p.text && !p.thought).map((p) => p.text).join('');
}

/**
 * Gemini generateContent. Sends `system` through Gemini's native
 * `systemInstruction` channel (mirroring OpenAI `instructions` and Anthropic
 * `system`) so untrusted inbound user content in `contents` never shares the
 * instruction turn. jsonMode sets response_mime_type and joins ALL text parts
 * (a thinking model can emit a thought part before the answer part).
 */
const GEMINI_BLOCK_FINISHES = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII']);

// Gemini 3.x Flash thinks at LOW / MEDIUM (its default) / HIGH; it cannot be
// turned off. A caller's `thinkingLevel` rides generationConfig.thinkingConfig;
// anything else is ignored with a warning so a typo never fails the leg.
const GEMINI_THINKING_LEVELS = new Set(['LOW', 'MEDIUM', 'HIGH']);

function geminiRequest({ system, text, images, audio = [], jsonMode, jsonSchema, maxTokens, temperature, thinkingLevel }) {
  const parts = [...audio.map(toGeminiAudio), ...withImageLabels(images, toGeminiImage, (label) => ({ text: label })), { text: text || '' }];
  const generationConfig = { temperature, maxOutputTokens: maxTokens };
  if (jsonMode) generationConfig.response_mime_type = 'application/json';
  if (jsonMode && jsonSchema) generationConfig.response_json_schema = jsonSchema;
  if (thinkingLevel != null) {
    const level = String(thinkingLevel).toUpperCase();
    if (GEMINI_THINKING_LEVELS.has(level)) generationConfig.thinkingConfig = { thinkingLevel: level };
    else logger.warn(`[llm] Gemini thinkingLevel "${thinkingLevel}" ignored (LOW | MEDIUM | HIGH)`);
  }
  const body = { contents: [{ parts }], generationConfig };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  return body;
}

// The provider's own verdict on a 200 body, or null when the answer stands.
// A MAX_TOKENS finish is an incomplete leg, as OpenAI's `incomplete` status
// and Anthropic's 'max_tokens' stop are. A safety-blocked answer — a blocked
// candidate, or a prompt-level block with no candidate at all — is the model
// declining: `gemini_refusal`, the class the other providers' refusals take.
// Any other non-STOP finish is its own outcome.
function geminiVerdict(data, candidate, maxTokens) {
  const finish = candidate.finishReason;
  if (finish === 'MAX_TOKENS') {
    logger.warn(`[llm] Gemini response finished at MAX_TOKENS (${maxTokens})`);
    return 'gemini_incomplete';
  }
  const blockReason = (data.promptFeedback || {}).blockReason;
  const blocked = GEMINI_BLOCK_FINISHES.has(finish) || (!(data.candidates || []).length && blockReason);
  if (!blocked && (!finish || finish === 'STOP')) return null;
  const code = blocked ? 'gemini_refusal' : statusCode('gemini_finish', finish);
  logger.warn(`[llm] Gemini ${code} (${finish || blockReason})`);
  return code;
}

function geminiEnvelopeError(data, maxTokens = null) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 'invalid_response';
  if (data.candidates !== undefined && !Array.isArray(data.candidates)) return 'invalid_response';
  const verdict = geminiVerdict(data, data.candidates?.[0] || {}, maxTokens);
  if (verdict) return verdict;
  try { geminiText(data); } catch { return 'invalid_response'; }
  return null;
}

async function callGemini({ model, system, text, images = [], audio = [], jsonMode = true, jsonSchema, maxTokens = 2048, temperature = 0.2, thinkingLevel, timeoutMs, signal, laneId, promptVersion, policyLabel } = {}) {
  const key = geminiKey();
  if (!key) return { ok: false, reason: 'no_key' };
  const base = { provider: 'gemini', requestedModel: model, laneId, promptVersion, policyLabel };
  const t0 = nowMs();
  try {
    const body = JSON.stringify(geminiRequest({ system, text, images, audio, jsonMode, jsonSchema, maxTokens, temperature, thinkingLevel }));
    const fetchOpts = { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key }, body, ...abortAfter(timeoutMs, signal) };
    spendWriteGuard.observeLlmDispatch({ provider: 'gemini', model, policy: policyLabel }, { laneId, request: body, maxTokens });
    const resp = await fetch(geminiUrl(model), fetchOpts);
    if (!resp.ok) {
      logger.warn(`[llm] Gemini ${resp.status}`);
      return failedLeg(base, { latencyMs: elapsedMs(t0) }, `gemini_${resp.status}`);
    }
    const rawData = await resp.json();
    const data = (rawData && typeof rawData === 'object' && !Array.isArray(rawData)) ? rawData : {};
    const served = { servedModel: data.modelVersion, providerRef: data.responseId, usage: usageOf('gemini', data), latencyMs: elapsedMs(t0) };
    const code = geminiEnvelopeError(rawData, maxTokens);
    if (code) return failedLeg(base, served, code);
    const out = geminiText(data);
    return settleLeg(base, served, out, jsonMode, { model, usage: served.usage });
  } catch (err) {
    const reason = failureReason('gemini', err);
    logger.error(`[llm] callGemini failed (${reason}): ${err.message}`);
    return failedLeg(base, { latencyMs: elapsedMs(t0) }, reason);
  }
}

// ── Anthropic ─────────────────────────────────────────────────────────
/**
 * Anthropic SDK messages.create. Uses a real system param; passes tools through
 * (e.g. server web_search) for callers that need them.
 */
// A payload `temperature` is read by the Gemini leg only. Current Anthropic
// models (Opus 4.7+, Sonnet 5, Fable) reject sampling controls with a 400, so
// this leg never forwards it.
function anthropicRequest({ model, system, text, images, documents, tools, jsonMode, jsonSchema, maxTokens, effort, cacheTtl }) {
  const content = [...withImageLabels(images, toAnthropicImage, (label) => ({ type: 'text', text: label })),
    ...documents.map((doc) => ({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: doc.data } }))];
  if (text) content.push({ type: 'text', text });
  // The wire cap clears always-on thinking (anthropic-wire.js); the caller's
  // maxTokens still sizes the reply it asked for.
  const req = { model, max_tokens: anthropicMaxTokens(model, maxTokens), messages: [{ role: 'user', content }] };
  // Ephemeral cache breakpoint on the system prompt (tools render before
  // system, so this caches both). Repeat callers with the same prompt reuse
  // it at ~0.1x input price; prompts under the model's cacheable minimum
  // are silently not cached — harmless. `cacheTtl: '1h'` keeps the entry an
  // hour instead of 5 minutes (a 2x write instead of 1.25x): for lanes whose
  // calls often come 5 to 60 minutes apart. `cacheTtl: 'none'` sends `system`
  // as a plain string with no breakpoint, for infrequent lanes whose writes expire unread.
  if (system) {
    if (cacheTtl === 'none') {
      req.system = system;
    } else {
      const cacheControl = cacheTtl === '1h' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' };
      req.system = [{ type: 'text', text: system, cache_control: cacheControl }];
    }
  }
  if (tools) req.tools = tools;
  const outputConfig = {};
  if (jsonMode && jsonSchema) outputConfig.format = { type: 'json_schema', schema: anthropicSchema(jsonSchema) };
  // `effort` is a per-route request (models.js TEXT_POLICIES leg / ROUTES
  // entry, e.g. newsletterWriter's primary: { ..., effort: 'max' }) —
  // resolved the same way deep.js's per-call effort is: honored only when
  // the model actually SERVING the request accepts that exact level
  // (anthropicEffortFor falls back to the pinned MODEL_ANTHROPIC_EFFORT, or
  // the model's own default, exactly as before when no effort is requested
  // or the served model doesn't support it).
  const resolvedEffort = anthropicEffortFor(model, effort);
  if (resolvedEffort) outputConfig.effort = resolvedEffort;
  if (Object.keys(outputConfig).length) req.output_config = outputConfig;
  return req;
}

// Anthropic's structured-output grammar rejects array cardinality keywords
// (`For 'array' type, property 'maxItems' is not supported`, a 400 on EVERY
// call — the SMS operational-actions lane failed 36/36 on 2026-09-24 before
// its gate was ever on). String length bounds passed a live probe the same
// day, but this leg strips all four bounds rather than betting on one
// model's grammar. OpenAI strict mode accepts every bound (probed),
// and the lanes' own Ajv validators still enforce the full schema on the
// answer, so only the wire copy sent to Anthropic drops them. Deep copy; the
// caller's schema object is never mutated.
// Numeric bounds too: `For 'number' type, properties maximum, minimum are not
// supported` is a 400 on EVERY call (the plant photo ID referee's first live
// run failed 3/3 on 2026-09-29, #5307), so any lane whose schema bounds a
// number could never be answered by an Anthropic leg, primary or fallback.
const ANTHROPIC_UNSUPPORTED_KEYWORDS = new Set([
  'minItems', 'maxItems', 'minLength', 'maxLength',
  'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf',
]);
// A nullable enum written as `{ type: ['string', 'null'], enum: [..., null] }`
// is a 400 on EVERY call (`Enum value 'bad_lead' does not match declared type
// '['string', 'null']'`): csr_coach failed every Anthropic leg from #6019
// (2026-10-04) on and always ran on its OpenAI fallback. A bare `enum` with
// the same values passed a live probe on 2026-10-22, and the enum alone
// already pins the allowed values, so the wire copy drops `type` there.
function anthropicSchema(schema) {
  return JSON.parse(JSON.stringify(schema, (key, value) => {
    if (ANTHROPIC_UNSUPPORTED_KEYWORDS.has(key)) return undefined;
    if (value && typeof value === 'object' && !Array.isArray(value) && Array.isArray(value.type) && Array.isArray(value.enum)) {
      const { type: _type, ...rest } = value;
      return rest;
    }
    return value;
  }));
}

// The provider's own verdict on a Message, or null when the answer stands.
// A stop_reason 'refusal' is a failed leg in BOTH modes — a refusal can carry
// partial text: returning it as ok would hand a truncated answer to the
// caller and skip the cross-provider fallback the DEEP helper already takes
// on a refusal. A stop_reason 'max_tokens' is an incomplete leg, exactly as
// an OpenAI `incomplete` status is (Codex r7 on #3846).
function anthropicVerdict(resp, maxTokens) {
  if (resp.stop_reason === 'refusal') return 'anthropic_refusal';
  // The answer broke the JSON schema it was held to (HTTP 200, Opus and Sonnet 5.6): never read what it did write.
  if (resp.stop_reason === 'schema_enforcement_failed') return 'anthropic_schema';
  if (resp.stop_reason !== 'max_tokens') return null;
  logger.warn(`[llm] Anthropic response stopped at max_tokens (${maxTokens})`);
  return 'anthropic_incomplete';
}

async function callAnthropic({ model, system, text, images = [], documents = [], tools, jsonMode = true, jsonSchema, maxTokens = 1024, timeoutMs, signal, anthropicClient, laneId, promptVersion, policyLabel, effort, cacheTtl } = {}) {
  if (!anthropicClient && (!Anthropic || !process.env.ANTHROPIC_API_KEY)) return { ok: false, reason: 'no_key' };
  const base = { provider: 'anthropic', requestedModel: model, laneId, promptVersion, policyLabel };
  // Ledger latency. With no budget the SDK keeps its default retries, so one
  // row can span several attempts — the row is the CALL as the caller saw it.
  const t0 = nowMs();
  try {
    // A CLIENT-level timeout is required: with none, the SDK refuses any
    // non-streaming request whose max_tokens implies over 10 minutes (about
    // 21,333 tokens) before it reaches the network ("Streaming is required"),
    // and the per-request timeout below is applied after that check. That
    // silently failed every Opus 5.5 curation call (24,000) in 1 ms, so GPT
    // scored every event. Same 10-minute value the SDK would otherwise use.
    const client = anthropicClient || new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, timeout: DEFAULT_TIMEOUT_MS });
    const req = anthropicRequest({
      model, system, text, images, documents, tools, jsonMode, jsonSchema, maxTokens, effort, cacheTtl,
    });
    spendWriteGuard.observeLlmDispatch({ provider: 'anthropic', model, policy: policyLabel }, { laneId, request: req, maxTokens: req.max_tokens, timeoutMs });
    // maxRetries:0 whenever a budget is supplied — the SDK's per-request
    // timeout applies to EACH attempt, so its default retry policy (2 retries)
    // could hold a caller for ~3x its ceiling. Callers with a timeoutMs budget
    // (e.g. the fact-check publish lock, dispatchWithFallback's shared
    // deadline) need it to be a true wall-clock ceiling; the pre-failover
    // fact-check client was constructed with maxRetries:0 for the same reason.
    const resp = (timeoutMs || signal
      ? await client.messages.create(req, {
        ...(timeoutMs ? { timeout: timeoutMs, maxRetries: 0 } : {}),
        ...(signal ? { signal } : {}),
      })
      : await client.messages.create(req)) || {};
    const out = anthropicText(resp);
    const served = { servedModel: resp.model, providerRef: resp.id, usage: usageOf('anthropic', resp), latencyMs: elapsedMs(t0) };
    const code = anthropicVerdict(resp, req.max_tokens);
    if (code) return failedLeg(base, served, code, code === 'anthropic_incomplete' ? out : null);
    return settleLeg(base, served, out, jsonMode, { model, usage: served.usage, response: resp });
  } catch (err) {
    const reason = providerErrorReason('anthropic', err);
    const log = reason === 'anthropic_429' || reason === 'anthropic_529'
      ? logger.warn.bind(logger)
      : logger.error.bind(logger);
    log(`[llm] callAnthropic failed (${reason}): ${err.message}`);
    return failedLeg(base, { latencyMs: elapsedMs(t0) }, reason);
  }
}

function settleDeepResponse(resp, { model, maxTokens, jsonMode }) {
  const out = anthropicText(resp);
  const usage = billedUsage(usageOf('anthropic', resp));
  const usageField = usage ? { usage } : {};
  const code = anthropicVerdict(resp, maxTokens);
  if (code) {
    const fail = { ok: false, reason: code, ...usageField };
    if (code === 'anthropic_incomplete' && out) incompleteTextOf.set(fail, out);
    return fail;
  }
  const json = jsonMode ? parseLooseJson(out) : null;
  const emptyCode = jsonMode ? (!json && 'empty_json') : (!String(out || '').trim() && 'empty_text');
  if (emptyCode) {
    rejectLedgerCall({ response: resp }, emptyCode);
    return { ok: false, reason: emptyCode, ...usageField };
  }
  return { ok: true, json, text: out, model, usage, response: resp, ...(typeof resp.model === 'string' && resp.model.trim() ? { servedModel: resp.model } : {}) };
}

async function callDeepAnthropic({ model, system, text, jsonMode = false, maxTokens = 4096, timeoutMs, signal, anthropicClient, laneId, promptVersion, policyLabel, effort, cacheTtl } = {}) {
  if (!anthropicClient && (!Anthropic || !process.env.ANTHROPIC_API_KEY)) return { ok: false, reason: 'no_key' };
  try {
    const client = anthropicClient || new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, timeout: DEFAULT_TIMEOUT_MS });
    const resp = (await require('./deep').createDeepMessage(
      client,
      { laneId, effort, cacheTtl, model, max_tokens: maxTokens, ...(system ? { system } : {}), messages: [{ role: 'user', content: text }] },
      { noFallback: true, timeoutMs, signal, policyLabel, promptVersion },
    )) || {};
    return settleDeepResponse(resp, { model, maxTokens, jsonMode });
  } catch (err) {
    const reason = providerErrorReason('anthropic', err);
    logger[reason === 'anthropic_429' || reason === 'anthropic_529' ? 'warn' : 'error'](`[llm] callDeepAnthropic failed (${reason})${err?.status ? ` [status ${err.status}]` : ''}`);
    return { ok: false, reason };
  }
}
const dispatchAnthropicRoute = (route, args) => (route.deep ? callDeepAnthropic({ ...args, effort: route.effort }) : trackBilledKey(() => callAnthropic({ ...args, effort: route.effort })));
function notifyIncomplete(onIncomplete, result, route) {
  const partial = incompleteTextOf.get(result);
  if (partial && typeof onIncomplete === 'function') { try { onIncomplete(partial, route, result.reason); } catch { /* recovery hook */ } }
}

/**
 * Dispatch a models.ROUTES entry ({ provider, model, effort? }) to the
 * matching provider. `effort` is an Anthropic-only route field (e.g.
 * TEXT_POLICIES.newsletterWriter.primary: { ..., effort: 'max' }) forwarded
 * to callAnthropic → anthropicEffortFor, which honors it only when the model
 * actually serving the request accepts that exact level; ignored on
 * OpenAI/Gemini routes.
 * payload: { system, text, images, documents, audio (Gemini only: [{ mimeType, data }], base64),
 *            jsonMode, jsonSchema, maxTokens, tools, temperature,
 *            thinkingLevel (Gemini), reasoningEffort (OpenAI), cacheTtl (Anthropic: '1h'
 *            caches the system prompt for an hour, 'none' disables system caching,
 *            else 5 minutes), anthropicClient, laneId,
 *            promptVersion } (`anthropicClient` supports
 *            existing injected clients and deterministic tests without bypassing
 *            the router; laneId / promptVersion only label the call-ledger row).
 */
function dispatchGeminiRoute(route, args) {
  if (geminiDecisionModel(route.model)) {
    if (!args.questions || typeof args.questions !== 'object' || Array.isArray(args.questions)) {
      return { ok: false, reason: 'gemini_decision_requires_questions' };
    }
    if (args.images?.length || args.documents?.length || args.audio?.length) {
      return { ok: false, reason: 'gemini_decision_unsupported_media' };
    }
    return callGeminiDecision(args);
  }
  if (args.questions) return { ok: false, reason: 'gemini_text_no_questions' };
  if (args.documents?.length) return { ok: false, reason: 'unsupported_pdf_provider' };
  return callGemini(args);
}

async function dispatch(route, payload = {}) {
  if (!route || !route.provider || !route.model) return { ok: false, reason: 'no_route' };
  const args = { model: route.model, ...payload };
  // `audio` is a Gemini-only field. Every other adapter would drop it and
  // answer from the prompt alone, as if it had heard the clip.
  if (args.audio && route.provider !== PROVIDER.GEMINI) return { ok: false, reason: 'unsupported_audio_provider' };
  switch (route.provider) {
    case PROVIDER.OPENAI: return trackBilledKey(() => callOpenAI(args));
    case PROVIDER.GEMINI: return dispatchGeminiRoute(route, args);
    // `route.effort` (a models.js TEXT_POLICIES leg / ROUTES entry field,
    // e.g. newsletterWriter's primary) reaches ONLY the Anthropic leg —
    // OpenAI/Gemini have no equivalent concept and callOpenAI/callGemini
    // simply ignore an unrecognized payload field, so this must not be
    // spread into `args` above (a route with no `effort` behaves exactly as
    // before: `effort: undefined` resolves through anthropicEffortFor
    // exactly like omitting it).
    case PROVIDER.ANTHROPIC: return dispatchAnthropicRoute(route, args);
    // Typed decisions answer `questions`, never free text: a payload without
    // them is a caller bug, refused before any network call. Single-leg only —
    // no TEXT_POLICIES entry may carry this provider.
    case PROVIDER.TYPESAFE:
      if (!args.questions || typeof args.questions !== 'object') return { ok: false, reason: 'typesafe_requires_questions' };
      // Images are a Clef-only input: Jev never receives them.
      if (Array.isArray(args.images) && args.images.length) return { ok: false, reason: 'typesafe_no_images' };
      return callTypeSafe(args);
    // Same rule for the Cloudflare decision models: questions or nothing, and
    // never a TEXT_POLICIES leg.
    case PROVIDER.CLOUDFLARE:
      if (!args.questions || typeof args.questions !== 'object') return { ok: false, reason: 'cloudflare_requires_questions' };
      return callWorkersAIDecision(args);
    default: return { ok: false, reason: `unknown_provider_${route.provider}` };
  }
}

/**
 * Walk a named cross-provider policy ({ primary, fallback }). Unlike provider
 * SDK retries, this protects against provider-wide outages, missing keys,
 * malformed output, and caller-defined copy validation failures.
 *
 * validate(result, route) may return null/false for success or a short reason
 * string for rejection. Rejected output is never returned as a success.
 * reserveFallbackBudget splits even an explicit timeoutMs across remaining
 * legs; maxAttemptMs optionally caps each leg without extending the deadline.
 * hardDeadline (opt-in, default false) races each leg against its own share
 * of the budget from the CHAIN's side, so the wall-clock ceiling holds even
 * if an adapter ignores the timeoutMs it was handed (ADAPTERS already ask
 * their own transport to abort at that mark — fetch AbortSignal / the
 * Anthropic SDK's `timeout`+`maxRetries:0` — this is the belt-and-suspenders
 * backstop for a caller with a hard, user-facing wait budget, e.g. a
 * synchronous chat reply). The raced-away call is left to settle on its own
 * (its adapter-level abort still fires); a late resolution or rejection is
 * swallowed so it can never surface as an unhandled rejection. A leg that
 * times out this way fails as `<provider>_timeout` — the same code an
 * adapter's own deadline produces — so it classifies and reports identically.
 */
async function dispatchWithFallback(policy, payload = {}, options = {}) {
  // Every leg of the chain shares one agent-control chain id (the ledger's
  // call rows join to the chain row on it). A caller that knows its lane or
  // prompt version passes them on the payload — laneId scopes the whole
  // chain, promptVersion stamps the chain's own scope only.
  const chain = () => runFallbackChain(policy, payload, options);
  const run = () => agentContext.withChain(() => (payload.promptVersion
    ? agentContext.withPromptVersion(payload.promptVersion, chain)
    : chain()));
  return payload.laneId ? agentContext.runInLane(payload.laneId, run) : run();
}

// One failed leg of a chain. A billed leg (the provider answered, then the
// answer failed a verdict or the caller's validator) keeps its usage so the
// caller can account for every leg it paid for.
function legFailure(route, reason, result, extra = {}) {
  return { provider: route.provider, model: route.model, reason, ...extra, ...(result?.usage ? { usage: result.usage } : {}) };
}

// hardDeadline backstop: bounds one leg from the chain's own side instead of
// trusting the adapter to honor `timeoutMs`. Never throws/rejects — a thrown
// dispatch() is caught here (the same 'error' code runFallbackChain's own
// try/catch would have produced) so the race always settles with a plain
// result object.
function dispatchWithHardDeadline(route, routePayload, legMs) {
  const attempt = Promise.resolve()
    .then(() => dispatch(route, routePayload))
    .catch((err) => {
      logger.error(`[llm] ${route.provider} dispatch threw: ${err.message}`);
      return { ok: false, reason: 'error' };
    });
  if (!(legMs > 0)) return Promise.resolve({ ok: false, reason: `${route.provider}_timeout` });
  let timer;
  const timedOut = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, reason: `${route.provider}_timeout` }), legMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([attempt, timedOut]).finally(() => clearTimeout(timer));
}

// Literal provider keys (never dereference PROVIDER.* at module load time —
// tests that mock config/models without PROVIDER load this module via llm/deep).
const PROVIDER_CAN_SERVE = {
  openai: () => Boolean(circuitBreaker.providerCredential('openai')),
  gemini: (p) => !p.documents?.length && Boolean(circuitBreaker.providerCredential('gemini')),
  anthropic: (p) => Boolean(p.anthropicClient || (Anthropic && circuitBreaker.providerCredential('anthropic'))),
  typesafe: (p) => Boolean(circuitBreaker.providerCredential('typesafe') && p.questions && typeof p.questions === 'object' && !p.images?.length),
  cloudflare: (p) => Boolean(circuitBreaker.providerCredential('cloudflare') && p.questions && typeof p.questions === 'object'),
};

function credentialForPayload(provider, payload = {}) {
  // Track injected Anthropic clients by instance identity so a failed client
  // cools down on its own without suppressing unrelated clients or the env key.
  if (provider === 'anthropic' && payload?.anthropicClient) return payload.anthropicClient;
  return circuitBreaker.providerCredential(provider);
}

const PINNED_MODEL_GUARDS = Object.freeze({
  typesafe: (model) => TYPESAFE_PINNED_MODEL_RE.test(model),
  cloudflare: (model) => workersAiDecisionModel(model),
});

function capsMatchDecisionPayload(caps, payload) {
  const isDecisionOnly = caps.includes('decision') && !caps.includes('text');
  if (isDecisionOnly) return Boolean(payload.questions && typeof payload.questions === 'object' && !Array.isArray(payload.questions));
  return !payload.questions;
}

function modelSupportsPayload(route, payload) {
  const guard = PINNED_MODEL_GUARDS[route.provider];
  if (guard && !guard(route.model)) return false;
  // Require affirmative capability evidence from MODEL_CATALOG before short-circuiting
  // an open primary onto a backup (ordinary fallback after a primary failure still runs).
  const entry = MODEL_CATALOG?.[route.model];
  if (!entry || (entry.provider && entry.provider !== route.provider)) return false;
  const caps = Array.isArray(entry.caps) ? entry.caps : [];
  if (!capsMatchDecisionPayload(caps, payload)) return false;
  if ((payload.images?.length || payload.documents?.length) && !caps.includes('vision')) return false;
  return true;
}

function canRouteServePayload(route, payload = {}) {
  if (!route?.provider || !route.model) return false;
  if (payload.audio && route.provider !== 'gemini') return false;
  if (payload.tools?.length && route.provider !== 'anthropic') return false;
  if (!modelSupportsPayload(route, payload)) return false;
  const check = PROVIDER_CAN_SERVE[route.provider];
  return typeof check === 'function' ? check(payload) : false;
}

function takeReservedGate(reservationRef, provider) {
  if (!reservationRef.current || !provider || reservationRef.current.provider !== provider) return null;
  const { gate } = reservationRef.current;
  reservationRef.current = null;
  return gate;
}

async function prepareFallbackAttempt({ beforeFallback, route, routePayload, failures, deadline, legMs, signal }) {
  if (typeof beforeFallback !== 'function') return { ok: true, legMs, routePayload };
  const check = PROVIDER_CAN_SERVE[route.provider];
  if (typeof check === 'function' && !check(routePayload)) return { ok: false, reason: 'no_key' };
  const verdict = await beforeFallback(route, failures);
  if (verdict === false) return { ok: false, reason: 'fallback_budget_exhausted' };
  const remainingMs = deadline - Date.now();
  if (signal?.aborted || remainingMs <= 0) {
    if (typeof verdict?.release === 'function') await Promise.resolve(verdict.release()).catch(() => {});
    return { ok: false, reason: signal?.aborted ? 'aborted' : 'timeout_budget_exhausted' };
  }
  const nextMs = Math.min(legMs, remainingMs);
  return { ok: true, legMs: nextMs, routePayload: { ...routePayload, timeoutMs: nextMs } };
}

// Execute one route inside runFallbackChain with optional hardDeadline and
// sliding-window circuit breaker (GATE_LLM_CIRCUIT_BREAKER, dark by default).
async function executeFallbackLeg(route, routePayload, legMs, { hardDeadline, backupProviders, reservationRef, signal, beforeFallback, failures, deadline }) {
  const reservedGate = reservationRef ? takeReservedGate(reservationRef, route.provider) : null;
  const gate = reservedGate || circuitBreaker.beforeAttempt(route.provider, { backupProviders });
  if (!gate.allow) {
    if (reservationRef && gate.backupReservation) reservationRef.current = gate.backupReservation;
    return { ok: false, reason: gate.reason || 'circuit_open' };
  }
  const prep = await prepareFallbackAttempt({ beforeFallback, route, routePayload, failures, deadline, legMs, signal });
  if (!prep.ok) {
    circuitBreaker.afterAttempt(route.provider, { ok: false, reason: prep.reason, aborted: true, disabled: Boolean(gate.disabled), probeId: gate.probeId, generation: gate.generation, legMs: 0, model: route.model, credential: credentialForPayload(route.provider, routePayload) });
    return { ok: false, reason: prep.reason };
  }
  const credential = credentialForPayload(route.provider, prep.routePayload);
  let result;
  try {
    result = hardDeadline ? await dispatchWithHardDeadline(route, prep.routePayload, prep.legMs) : await dispatch(route, prep.routePayload);
  } catch (err) {
    logger.error(`[llm] ${route.provider} dispatch threw: ${err.message}`);
    result = { ok: false, reason: 'error' };
  }
  circuitBreaker.afterAttempt(route.provider, {
    ok: Boolean(result?.ok),
    reason: result?.reason || null,
    aborted: Boolean(signal?.aborted),
    disabled: Boolean(gate.disabled),
    probeId: gate.probeId,
    generation: gate.generation,
    legMs: prep.legMs,
    model: route.model,
    credential,
  });
  return result;
}

function checkLegDeadline(signal, deadline, route) {
  if (signal?.aborted) return { stop: true, failure: null };
  const remainingMs = deadline - Date.now();
  return remainingMs <= 0
    ? { stop: true, failure: legFailure(route, 'timeout_budget_exhausted') }
    : { stop: false, remainingMs };
}

function buildChainRoutes(policy, primaryRetry, anthropicOnly) {
  const base = [policy?.primary, policy?.fallback].filter(Boolean)
    .filter((route) => !anthropicOnly || route.provider === 'anthropic');
  if (!base.length) return { error: 'no_route', routes: [] };
  if (base.length > 1 && base[0].provider === base[1].provider) {
    logger.error(`[llm] invalid fallback policy: both routes use ${base[0].provider}`);
    return { error: 'same_provider_fallback', routes: [] };
  }
  const hasPrimaryRetry = primaryRetry?.provider && primaryRetry?.model
    && primaryRetry.provider === base[0].provider
    && primaryRetry.model !== base[0].model;
  const routes = hasPrimaryRetry ? [base[0], { ...primaryRetry, _sameProviderRetry: true }, ...base.slice(1)] : base;
  return { error: null, routes };
}

function legTimeoutMs({ index, remainingMs, remainingLegs, explicitBudget, reserveFallbackBudget, attemptCapMs, primaryTimeoutMs }) {
  if (index === 0 && Number.isFinite(primaryTimeoutMs) && primaryTimeoutMs > 0) {
    if (remainingMs > primaryTimeoutMs + 10000) return Math.min(primaryTimeoutMs, attemptCapMs);
  }
  const shareMs = explicitBudget && !reserveFallbackBudget
    ? remainingMs : Math.ceil(remainingMs / remainingLegs);
  const capped = Math.min(shareMs, attemptCapMs);
  if (index === 0 && Number.isFinite(primaryTimeoutMs) && primaryTimeoutMs > 0) {
    return Math.min(capped, primaryTimeoutMs);
  }
  return capped;
}

const SKIP_SAME_PROVIDER_RETRY_REASONS = new Set(['circuit_open', 'no_key']);

async function runFallbackChain(policy, payload, { validate, onIncomplete, beforeFallback, reserveFallbackBudget = false, maxAttemptMs, primaryTimeoutMs, primaryRetry, hardDeadline = false } = {}) {
  // The Mac job's fact-check lanes ride the Max plan, which answers Anthropic only: a fallback to
  // another provider would bill a paid API, so those lanes keep the Anthropic route (max-plan-lanes.js).
  const anthropicOnly = anthropicOnlyLane(payload?.laneId);
  const built = buildChainRoutes(policy, primaryRetry, anthropicOnly);
  if (built.error) return { ok: false, reason: built.error, failures: [] };
  const { routes } = built;

  const failures = [];
  // The chain's registry name, so its call rows carry the same policy label
  // as the chain row (labels resolve in one place: policyLabel).
  const chainLabel = metrics.recordedPolicyLabel(policy);
  // Every chain runs under a shared wall-clock deadline. Callers with an
  // explicit timeoutMs keep their original semantics unless they opt into
  // reserving fallback time (each leg otherwise gets the full remainder —
  // fact-check's hard 60s ceiling). Callers WITHOUT one get
  // DEFAULT_FALLBACK_BUDGET_MS, split evenly across the remaining legs so a
  // stalled primary aborts at its share and cannot starve the fallback —
  // without this, a hung leg sat on the adapter's 10-minute default before
  // failover ever started, far beyond user-facing request windows.
  const explicitBudget = Number.isFinite(payload.timeoutMs) && payload.timeoutMs > 0;
  const timeoutBudgetMs = explicitBudget ? payload.timeoutMs : DEFAULT_FALLBACK_BUDGET_MS;
  const attemptCapMs = Number.isFinite(maxAttemptMs) && maxAttemptMs > 0 ? maxAttemptMs : Infinity;
  const deadline = Date.now() + timeoutBudgetMs;
  const reservationRef = { current: null };
  let skipProviderRetry = null;
  try {
    for (let index = 0; index < routes.length; index += 1) {
      const route = routes[index];
      // If leg 0 already opened/observed a provider-wide refusal (circuit_open / no_key),
      // skip any same-provider retry model and proceed straight to the cross-provider backup
      // so the backup reservation is preserved without spending another probe on the open circuit.
      if (route._sameProviderRetry && skipProviderRetry === route.provider) continue;
      const gate = checkLegDeadline(payload.signal, deadline, route);
      if (gate.stop) {
        if (gate.failure) failures.push(gate.failure);
        break;
      }
      const { remainingMs } = gate;
      const legMs = legTimeoutMs({
        index, remainingMs, remainingLegs: routes.length - index,
        explicitBudget, reserveFallbackBudget, attemptCapMs, primaryTimeoutMs,
      });
      const routePayload = { ...payload, timeoutMs: legMs, policyLabel: chainLabel };
      const backupProviders = routes.slice(index + 1)
        .filter((backup) => backup.provider !== route.provider && canRouteServePayload(backup, payload))
        .map((backup) => ({ provider: backup.provider, model: backup.model, credential: credentialForPayload(backup.provider, payload) }));
      const result = await executeFallbackLeg(route, routePayload, legMs, {
        hardDeadline,
        backupProviders,
        reservationRef,
        signal: payload.signal,
        beforeFallback: index > 0 ? beforeFallback : null,
        failures,
        deadline,
      });

      if (!result.ok) {
        notifyIncomplete(onIncomplete, result, route);
        failures.push(legFailure(route, result.reason || 'error', result));
        if (SKIP_SAME_PROVIDER_RETRY_REASONS.has(result.reason)) skipProviderRetry = route.provider;
        continue;
      }

      // Empty text-mode answers fail in the adapters (`empty_text`), so an ok
      // result here has content. The caller's validate hook owns its codes
      // (`too_long`, `trade_name`, `missing_summary`…): a rejection from it is
      // a model-quality failure, so the failure entry carries that provenance
      // for classifyFailure.
      let rejection = null;
      if (typeof validate === 'function') {
        try {
          rejection = validate(result, route) || null;
        } catch (err) {
          rejection = `validator_error:${err.message}`;
        }
      }
      if (rejection) {
        // A max_tokens-truncated Anthropic answer never reaches the validator:
        // callAnthropic fails that leg as anthropic_incomplete first, so a
        // rejection here is a judgement on a complete answer.
        failures.push(legFailure(route, String(rejection), result, { validator: true }));
        rejectLedgerCall(result, String(rejection), true);
        continue;
      }

      const outcome = {
        ...result,
        provider: route.provider,
        model: result.model || route.model,
        fallbackUsed: index > 0,
        failures,
      };
      recordDispatchOutcome(policy, outcome);
      return outcome;
    }
  } finally {
    circuitBreaker.releaseReservation(reservationRef.current);
  }

  const outcome = { ok: false, reason: 'all_providers_failed', failures };
  recordDispatchOutcome(policy, outcome);
  return outcome;
}

// Passive observability (GATE_LLM_DISPATCH_METRICS, dark by default): one
// llm_dispatch_log row per completed chain, consumed by the daily exception
// digest. Lazy-required and fire-and-forget so the metrics path can never
// slow down or break the dispatch it observes.
function recordDispatchOutcome(policy, outcome) {
  // A leg that was refused here says nothing about a provider, and a chain that asked none has nothing to count.
  const failures = outcome.failures.filter(({ reason }) => reason !== NOT_SENT);
  const nobodyAsked = !outcome.ok && failures.length < outcome.failures.length && failures.every(({ reason }) => reason === 'circuit_open');
  if (nobodyAsked) return;
  try {
    metrics.recordDispatch(policy, { ...outcome, failures, fallbackUsed: Boolean(outcome.fallbackUsed && failures.length) });
  } catch (err) {
    logger.debug(`[llm] dispatch metrics skipped: ${err.message}`);
  }
}

module.exports = {
  anthropicText,
  rejectCall,
  anthropicSchema,
  // Exported so a caller reasoning about how long one pass can run reads the
  // dispatcher's REAL budget instead of mirroring the number (see
  // utils/claim-ceiling.js).
  DEFAULT_FALLBACK_BUDGET_MS,
  callOpenAI: (args) => trackBilledKey(() => callOpenAI(args)),
  callGemini,
  geminiText,
  callAnthropic: (args) => trackBilledKey(() => callAnthropic(args)),
  callTypeSafe,
  callWorkersAIDecision,
  callGeminiDecision,
  dispatch,
  dispatchWithFallback,
  extractOpenAIText,
  openAIVerdict,
  geminiVerdict,
  geminiEnvelopeError,
  parseLooseJson,
  providerErrorReason,
  OPENAI_RESPONSES_API,
  GEMINI_DECISIONS_API,
  TYPESAFE_SYSTEMONE_API,
  TYPESAFE_PINNED_MODEL_RE,
  WORKERS_AI_ACCOUNTS_API,
  CLEF_MAX_IMAGES,
  CLEF_IMAGES_BUDGET_BYTES,
  workersAiDecisionModel,
  geminiDecisionModel,
  geminiUrl,
};
