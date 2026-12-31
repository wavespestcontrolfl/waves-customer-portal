'use strict';
// Gemini Transcribe 1 (v1beta/interactions) adapter inside server/services/llm/ (Rule 20).
const { ledgerFetchJson } = require('./ledger-fetch');
const { ledgerCallRejected } = require('../llm-dispatch-metrics');

const GEMINI_TRANSCRIBE_API = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const GEMINI_TRANSCRIBE_MODEL = 'gemini-transcribe-1';
const DEFAULT_TIMEOUT_MS = 60 * 1000;
const ALLOWED_TEXT_TYPES = new Set(['text', 'model_output']);

const extractPartsText = (parts = []) => parts
  .filter((p) => typeof p?.text === 'string' && (!p.type || p.type === 'text'))
  .map((p) => p.text.trim())
  .filter(Boolean);
const extractPartsWords = (parts = []) => parts.flatMap((p) => (Array.isArray(p?.words) ? p.words : []));

function extractItemText(item) {
  if (!item || typeof item !== 'object' || (item.type && !ALLOWED_TEXT_TYPES.has(item.type))) return [];
  if (Array.isArray(item.content)) return extractPartsText(item.content);
  return typeof item.text === 'string' && item.text.trim() ? [item.text.trim()] : [];
}

function extractItemWords(item) {
  if (!item || typeof item !== 'object' || (item.type && !ALLOWED_TEXT_TYPES.has(item.type))) return [];
  return [...(Array.isArray(item.words) ? item.words : []), ...(Array.isArray(item.content) ? extractPartsWords(item.content) : [])];
}

// Word times, asked for with `wordTimes`: each word is an annotation whose offsets read "1.240s".
const wordTime = (offset) => (typeof offset === 'string' && /^\d+(\.\d+)?s$/.test(offset) ? Number.parseFloat(offset) : NaN);
const timedWords = (steps) => steps
  .flatMap((step) => (Array.isArray(step?.content) ? step.content : []))
  .flatMap((part) => (Array.isArray(part?.annotations) ? part.annotations : []))
  .filter((note) => note?.type === 'word_info')
  .map((note) => ({ text: String(note.text || '').trim(), start: wordTime(note.start_offset), end: wordTime(note.end_offset) }));

function parseGeminiTranscript(data) {
  const payload = data || {};
  const steps = Array.isArray(payload.steps) ? payload.steps : [];
  const outputs = Array.isArray(payload.outputs) ? payload.outputs : [];
  const text = steps.flatMap(extractItemText).join(' ').trim()
    || outputs.flatMap(extractItemText).join(' ').trim()
    || String(payload.output_text || payload.text || '').trim();
  const topWords = Array.isArray(payload.words) ? payload.words : [];
  const words = [...topWords, ...steps.flatMap(extractItemWords), ...outputs.flatMap(extractItemWords)];
  return { text, status: payload.status, hasWordConfidence: words.some((w) => Number.isFinite(w?.confidence) || Number.isFinite(w?.logprob)) };
}

function buildTimeoutSignal(timeoutMs) {
  if (!timeoutMs || typeof AbortSignal === 'undefined' || typeof AbortSignal.timeout !== 'function') return {};
  return { signal: AbortSignal.timeout(timeoutMs) };
}

async function transcribeGeminiClip({ buffer, model = GEMINI_TRANSCRIBE_MODEL, mimeType = 'audio/webm', customVocabulary = [], apiKey, timeoutMs = DEFAULT_TIMEOUT_MS, wordTimes = false, fetchImpl = fetch, laneId }) {
  if (!apiKey) throw new Error('Missing Gemini API key');
  const vocab = customVocabulary.map((v) => String(v || '').trim()).filter(Boolean).slice(0, 1000);
  const body = {
    model,
    // The Interactions API keeps every request (the audio included) for 55 days unless told not to.
    store: false,
    input: [{ type: 'audio', data: buffer.toString('base64'), mime_type: mimeType }],
    generation_config: {
      transcription_config: {
        language_codes: ['en-US'],
        ...(vocab.length ? { custom_vocabulary: vocab } : {}),
        ...(wordTimes ? { mode: { type: 'verbatim', timestamp_granularities: ['word'] } } : {}),
      },
    },
  };
  const data = await ledgerFetchJson('gemini', model, () => fetchImpl(GEMINI_TRANSCRIBE_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify(body),
    ...buildTimeoutSignal(timeoutMs),
  }), { laneId });
  const heard = parseGeminiTranscript(data);
  if (heard.status && heard.status !== 'completed') ledgerCallRejected(data, 'gemini_incomplete');
  return wordTimes ? { ...heard, timedWords: timedWords(data?.steps || []) } : heard;
}

module.exports = { GEMINI_TRANSCRIBE_API, GEMINI_TRANSCRIBE_MODEL, transcribeGeminiClip };
