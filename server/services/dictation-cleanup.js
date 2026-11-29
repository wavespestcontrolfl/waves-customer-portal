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

const OPENAI_RESPONSES_API = 'https://api.openai.com/v1/responses';
const DEFAULT_CLEANUP_MODEL = 'gpt-5-mini';
const MIN_CLEANUP_CHARS = 12;
const CLEANUP_TIMEOUT_MS = 2500;
const CLEANUP_MIN_OUTPUT_TOKENS = 1024;
const CLEANUP_MAX_OUTPUT_TOKENS = 2048;
const REASONING_MODEL_RE = /^gpt-[56](?:\.|-|$)/i;
const META_PREFIX_RE = /^(here(?:'s| is)|cleaned(?:\s+text)?\s*:|output\s*:|transcript\s*:)/i;

const CLEANUP_INSTRUCTIONS = [
  'Clean up this raw speech-to-text dictation from Waves Pest Control staff.',
  '- Remove filler words ("um", "uh", "er", and verbal-tic "like" / "you know").',
  '- Fix punctuation, capitalization, and run-on sentences.',
  '- Apply explicit spoken self-corrections (e.g. "Tuesday, no wait Wednesday" -> "Wednesday").',
  '- Keep every customer name, staff name, address, phone number, dollar amount, date, product name, and pest name exact (unless explicitly self-corrected).',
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

function isPlausibleCleanup(raw, cleaned) {
  if (!cleaned) return false;
  if (cleaned.length > Math.ceil(raw.length * 1.35) + 24) return false;
  if (cleaned.length < Math.floor(raw.length * 0.45)) return false;
  if (META_PREFIX_RE.test(cleaned) && !META_PREFIX_RE.test(raw)) return false;
  return true;
}

async function cleanupDictationTranscript(rawText, { fetchImpl = fetch } = {}) {
  const raw = String(rawText || '').trim();
  if (raw.length < MIN_CLEANUP_CHARS) return { text: raw, cleaned: false };
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return { text: raw, cleaned: false };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CLEANUP_TIMEOUT_MS);
  timer.unref?.();
  const model = cleanupModel();
  const payload = {
    model,
    store: false,
    instructions: CLEANUP_INSTRUCTIONS,
    input: raw,
    max_output_tokens: Math.min(
      CLEANUP_MAX_OUTPUT_TOKENS,
      Math.max(CLEANUP_MIN_OUTPUT_TOKENS, Math.ceil(raw.length / 2) + 512),
    ),
  };
  if (REASONING_MODEL_RE.test(model)) {
    payload.reasoning = { effort: 'low' };
  }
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
      return { text: raw, cleaned: false };
    }
    const data = await resp.json();
    if ((data?.status && data.status !== 'completed') || data?.incomplete_details) {
      logger.warn(`[dictation-cleanup] incomplete output status=${String(data?.status || 'unknown').slice(0, 30)} rawChars=${raw.length}`);
      return { text: raw, cleaned: false };
    }
    const candidate = extractOutputText(data);
    if (!isPlausibleCleanup(raw, candidate)) {
      logger.warn(`[dictation-cleanup] rejected output rawChars=${raw.length} outChars=${candidate.length}`);
      return { text: raw, cleaned: false };
    }
    const scrubbed = scrubPansDetailed(candidate).text.trim();
    if (!scrubbed) return { text: raw, cleaned: false };
    return { text: scrubbed, cleaned: scrubbed !== raw };
  } catch (err) {
    logger.warn(`[dictation-cleanup] failed name=${String(err?.name || 'Error').slice(0, 40)} rawChars=${raw.length}`);
    return { text: raw, cleaned: false };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  cleanupDictationTranscript,
  DEFAULT_CLEANUP_MODEL,
  MIN_CLEANUP_CHARS,
  CLEANUP_TIMEOUT_MS,
  _extractOutputText: extractOutputText,
  _isPlausibleCleanup: isPlausibleCleanup,
};
