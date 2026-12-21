'use strict';

/**
 * Gemini Transcribe 1 (`v1beta/interactions`) speech-to-text adapter.
 * Lives under server/services/llm/ so all paid AI provider endpoints stay
 * inside the canonical wrapper directory (Rule 20: no-unwrapped-paid-sdk).
 */

const GEMINI_TRANSCRIBE_API = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const GEMINI_TRANSCRIBE_MODEL = 'gemini-transcribe-1';
const DEFAULT_TIMEOUT_MS = 60 * 1000;

function parseGeminiTranscript(data) {
  const payload = data || {};
  const outputs = Array.isArray(payload.outputs) ? payload.outputs : [];
  const firstText = outputs.find((o) => typeof o?.text === 'string')?.text;
  const text = String(payload.output_text || firstText || payload.text || '').trim();
  const words = Array.isArray(payload.words)
    ? payload.words
    : outputs.flatMap((o) => (Array.isArray(o?.words) ? o.words : []));
  const hasWordConfidence = words.some((w) => Number.isFinite(w?.confidence) || Number.isFinite(w?.logprob));
  return { text, hasWordConfidence };
}

function buildTimeoutSignal(timeoutMs) {
  if (!timeoutMs || typeof AbortSignal === 'undefined' || typeof AbortSignal.timeout !== 'function') return {};
  return { signal: AbortSignal.timeout(timeoutMs) };
}

async function transcribeGeminiClip({
  buffer,
  mimeType = 'audio/webm',
  customVocabulary = [],
  apiKey,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = fetch,
}) {
  if (!apiKey) throw new Error('Missing Gemini API key');
  const vocab = customVocabulary.map((v) => String(v || '').trim()).filter(Boolean).slice(0, 1000);
  const body = {
    model: GEMINI_TRANSCRIBE_MODEL,
    input: [{ type: 'audio', data: buffer.toString('base64'), mime_type: mimeType }],
    generation_config: {
      transcription_config: {
        language_codes: ['en-US'],
        ...(vocab.length ? { custom_vocabulary: vocab } : {}),
      },
    },
  };
  const resp = await fetchImpl(GEMINI_TRANSCRIBE_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify(body),
    ...buildTimeoutSignal(timeoutMs),
  });
  if (!resp.ok) throw new Error(`Gemini transcribe HTTP ${resp.status}`);
  return parseGeminiTranscript(await resp.json());
}

module.exports = {
  GEMINI_TRANSCRIBE_API,
  GEMINI_TRANSCRIBE_MODEL,
  transcribeGeminiClip,
};
