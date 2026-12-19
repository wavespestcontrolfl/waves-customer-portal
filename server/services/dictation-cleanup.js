/**
 * Smart dictation cleanup (GATE_DICTATION_CLEANUP, owner 2026-11-28).
 *
 * Strips filler words ("um", "uh"), fixes punctuation/run-ons, and applies
 * explicit spoken self-corrections ("Tuesday, no wait Wednesday" -> "Wednesday")
 * on raw staff speech-to-text before it lands in the box.
 *
 * Fail-open: any timeout, network error, missing key, or implausible output
 * returns the raw transcript unchanged. Never logs transcript words.
 */
const logger = require('./logger');
const { scrubPansDetailed } = require('../utils/pan-scrub');
const modelsConfig = require('../config/models');
const { normalizeSmsPunctuation, validateProtectedFacts } = require('../utils/dictation-format');
const { editDistance } = require('../utils/dictation-suggestions');
const { recordDictationFailure, recordDictationSuccess } = require('./dictation-health');

const OPENAI_RESPONSES_API = 'https://api.openai.com/v1/responses';
const DEFAULT_CLEANUP_MODEL = modelsConfig.OPENAI_FAST_INTERACTIVE || modelsConfig.MODELS?.OPENAI_FAST_INTERACTIVE || 'gpt-5.6-luna';
const MIN_CLEANUP_CHARS = 12;
const SHORT_CLEAN_MAX_WORDS = 5;
const FILLER_OR_CORRECTION_RE = /\b(?:um+|uh+|er+|hmm+|like|you\s+know|no,?\s+(?:wait|actually|sorry|make\s+that|scratch\s+that)|make\s+that|scratch\s+that|strike\s+that|correction|disregard|actually|sorry|wait|never\s*mind|i\s+mean|i\s+meant|rather)\b/i;
const CLEANUP_TIMEOUT_MS = 4000;
const CLEANUP_MIN_OUTPUT_TOKENS = 1024;
const CLEANUP_MAX_OUTPUT_TOKENS = 2048;
const REASONING_MODEL_RE = /^gpt-[56](?:\.|-|$)/i;
const NO_REASONING_MODEL_RE = /^gpt-5\.6-(?:luna|terra)$/i;
const META_PREFIX_RE = /^(here(?:'s| is)|cleaned(?:\s+text)?\s*:|output\s*:|transcript\s*:)/i;

const CLEANUP_INSTRUCTIONS = [
  'Clean up this speech-to-text dictation from Waves Pest Control staff.',
  '- Remove filler words ("um", "uh", "er", and verbal-tic "like" / "you know").',
  '- Fix punctuation, capitalization, and run-on sentences.',
  '- Apply explicit spoken self-corrections (e.g. "Tuesday, no wait Wednesday" -> "Wednesday").',
  '- Keep every number, clock time, fraction, gate code, dollar amount, date, negation ("not", "no", "never"), and commitment exact.',
  '- Preserve existing paragraph breaks (blank lines). For multi-sentence SMS replies, insert a blank line at clear topic shifts (e.g. update -> question).',
  '- If a spoken name is a clear phonetic mishearing of one of the verified names below, use the verified spelling. Never invent a name that was not spoken.',
  '- Preserve the speaker\'s meaning and wording. Do not summarize, add facts, or add commentary.',
  '- Return ONLY the cleaned text.',
].join('\n');

function cleanupModel() {
  return process.env.OPENAI_DICTATION_CLEANUP_MODEL || DEFAULT_CLEANUP_MODEL;
}

function extractOutputText(data) {
  if (typeof data?.output_text === 'string' && data.output_text.trim()) {
    return data.output_text.trim();
  }
  const items = Array.isArray(data?.output) ? data.output : [];
  const parts = [];
  for (const item of items) {
    const content = Array.isArray(item?.content) ? item.content : [];
    for (const block of content) {
      if (typeof block?.text === 'string' && block.text) parts.push(block.text);
    }
  }
  return parts.join('').trim();
}

function buildCleanupInstructions({ context, channel } = {}) {
  const lines = [CLEANUP_INSTRUCTIONS];
  if (channel === 'sms') {
    lines.push('Channel: Customer SMS reply (use plain ASCII punctuation, short scannable paragraphs).');
  } else if (channel === 'tech_note') {
    lines.push('Channel: Internal field tech note (keep product names, pests, and measurements exact).');
  }
  const customerNames = Array.isArray(context?.customerNames) ? context.customerNames.filter(Boolean).slice(0, 6) : [];
  const staffNames = Array.isArray(context?.staffNames) ? context.staffNames.filter(Boolean).slice(0, 12) : [];
  if (customerNames.length) lines.push(`Verified customer/household names: ${customerNames.join(', ')}.`);
  if (staffNames.length) lines.push(`Verified staff names: ${staffNames.join(', ')}.`);
  return lines.join('\n');
}

function isPlausibleCleanup(raw, cleaned) {
  if (!cleaned) return false;
  if (cleaned.length > Math.ceil(raw.length * 1.35) + 24) return false;
  if (cleaned.length < Math.floor(raw.length * 0.55)) return false;
  if (META_PREFIX_RE.test(cleaned) && !META_PREFIX_RE.test(raw)) return false;
  if (!validateProtectedFacts(raw, cleaned)) return false;
  return true;
}

function buildCleanupPayload(raw, model, { context, channel }) {
  const payload = {
    model,
    store: false,
    instructions: buildCleanupInstructions({ context, channel }),
    input: raw,
    max_output_tokens: Math.min(
      CLEANUP_MAX_OUTPUT_TOKENS,
      Math.max(CLEANUP_MIN_OUTPUT_TOKENS, Math.ceil(raw.length / 2) + 512),
    ),
  };
  if (REASONING_MODEL_RE.test(model)) {
    payload.reasoning = { effort: NO_REASONING_MODEL_RE.test(model) ? 'none' : 'low' };
  }
  return payload;
}

function acceptCleanupCandidate(data, raw, channel) {
  if ((data?.status && data.status !== 'completed') || data?.incomplete_details) {
    logger.warn(`[dictation-cleanup] incomplete output status=${String(data?.status || 'unknown').slice(0, 30)} rawChars=${raw.length}`);
    recordDictationFailure('cleanup', `incomplete_${String(data?.status || 'unknown').slice(0, 20)}`);
    return { text: raw, cleaned: false };
  }
  const rawCandidate = extractOutputText(data);
  const candidate = channel === 'sms' ? normalizeSmsPunctuation(rawCandidate) : rawCandidate;
  if (!isPlausibleCleanup(raw, candidate)) {
    logger.warn(`[dictation-cleanup] rejected output rawChars=${raw.length} outChars=${candidate.length}`);
    return { text: raw, cleaned: false };
  }
  const scrubbed = scrubPansDetailed(candidate).text.trim();
  if (!scrubbed) return { text: raw, cleaned: false };
  recordDictationSuccess('cleanup');
  return { text: scrubbed, cleaned: scrubbed !== raw };
}

const SHORT_STOP_WORDS = new Set([
  'am', 'an', 'as', 'at', 'be', 'by', 'do', 'go', 'he', 'hi', 'if', 'in',
  'is', 'it', 'me', 'mr', 'ms', 'my', 'no', 'of', 'ok', 'on', 'or', 'so',
  'to', 'up', 'us', 'we',
]);

function looksLikeMisheardKnownName(word, known) {
  if (known.has(word) || SHORT_STOP_WORDS.has(word)) return false;
  for (const name of known) {
    const minLen = Math.min(word.length, name.length);
    const maxDist = minLen <= 2 ? 1 : 2;
    if (Math.abs(word.length - name.length) <= maxDist && editDistance(word, name) <= maxDist) return true;
  }
  return false;
}

const GREETING_OR_ADDRESS_RE = /,|\b(?:hi|hey|hello|dear|thanks|thank\s+you|good\s+(?:morning|afternoon|evening)|mr\.?|mrs\.?|ms\.?)\b/i;

function hasPotentialMisheardName(raw, context) {
  const names = [
    ...(Array.isArray(context?.customerNames) ? context.customerNames : []),
    ...(Array.isArray(context?.staffNames) ? context.staffNames : []),
  ];
  if (!names.length) return false;
  if (GREETING_OR_ADDRESS_RE.test(raw)) return true;
  const known = new Set(names.flatMap((n) => String(n || '').toLowerCase().match(/[a-z]{2,}/g) || []));
  for (const match of raw.matchAll(/\b([A-Z][a-z]+)\b/g)) {
    const lower = match[1].toLowerCase();
    if (match.index > 0 && !known.has(lower)) return true;
  }
  for (const match of raw.matchAll(/\b([A-Za-z]{2,})\b/g)) {
    if (looksLikeMisheardKnownName(match[1].toLowerCase(), known)) return true;
  }
  return false;
}

/** Skips slow LLM cleanup on short (<=5 words) clean clips with no fillers, self-corrections, or uncertain names. */
function shouldSkipShortCleanup(raw, context = null) {
  const words = String(raw || '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length > SHORT_CLEAN_MAX_WORDS) return false;
  if (FILLER_OR_CORRECTION_RE.test(raw)) return false;
  if (hasPotentialMisheardName(raw, context)) return false;
  return true;
}

async function cleanupDictationTranscript(rawText, { fetchImpl = fetch, context = null, channel = 'general' } = {}) {
  const raw = String(rawText || '').trim();
  if (raw.length < MIN_CLEANUP_CHARS) return { text: raw, cleaned: false };
  if (shouldSkipShortCleanup(raw, context)) {
    logger.info(`[dictation-cleanup] skipped reason=short_clean rawChars=${raw.length}`);
    return { text: raw, cleaned: false };
  }
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return { text: raw, cleaned: false };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CLEANUP_TIMEOUT_MS);
  timer.unref?.();
  const payload = buildCleanupPayload(raw, cleanupModel(), { context, channel });
  try {
    const resp = await fetchImpl(OPENAI_RESPONSES_API, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!resp.ok) {
      logger.warn(`[dictation-cleanup] upstream status=${resp.status} rawChars=${raw.length}`);
      recordDictationFailure('cleanup', `http_${resp.status}`);
      return { text: raw, cleaned: false };
    }
    return acceptCleanupCandidate(await resp.json(), raw, channel);
  } catch (err) {
    const errName = String(err?.name || 'Error').slice(0, 40);
    logger.warn(`[dictation-cleanup] failed name=${errName} rawChars=${raw.length}`);
    recordDictationFailure('cleanup', errName);
    return { text: raw, cleaned: false };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  cleanupDictationTranscript,
  shouldSkipShortCleanup,
  DEFAULT_CLEANUP_MODEL,
  MIN_CLEANUP_CHARS,
  SHORT_CLEAN_MAX_WORDS,
  CLEANUP_TIMEOUT_MS,
  _extractOutputText: extractOutputText,
  _isPlausibleCleanup: isPlausibleCleanup,
};
