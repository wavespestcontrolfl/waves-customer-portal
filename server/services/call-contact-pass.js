'use strict';
/**
 * The contact pass: a SECOND listen to a call recording that dictated contact details (a spelled
 * email, a street address, a spelled name). Its words are extra evidence for the contact decoder;
 * the first listen stays the transcript. Never make Google the first listen: in the 30-call replay
 * it missed 5 details the first listen had.
 *
 * Engines, in order: Google gemini-transcribe-1, then OpenAI gpt-transcribe. OPENAI_CONTACT_PASS_MODEL
 * replaces the first engine without a deploy (gpt-transcribe = off Google); the name predates Google.
 *
 * Card numbers: the audio may hold one, so every engine's words are scrubbed here before anything
 * else sees them, and panCount is the most any engine heard, including one whose words were then
 * thrown away. Callers quarantine the recording on panCount > 0 even when `text` is null.
 */

const logger = require('./logger');
const { scrubPansDetailed } = require('../utils/pan-scrub');
const { STT_HINTS } = require('../config/transcription-vocabulary');
const { transcribeGeminiClip } = require('./llm/gemini-transcribe');
const { CONTACT_DICTATION_TRANSCRIPTION_PROMPT } = require('./contact-dictation');

const FIRST_ENGINE = () => process.env.OPENAI_CONTACT_PASS_MODEL || 'gemini-transcribe-1';
const SECOND_ENGINE = 'gpt-transcribe';
// A 26-minute clip (our longest recording in 180 days, 12 MB) took 10 s on 2026-12-22. Audio goes inline: past
// Google's request size limit it answers with an HTTP error and OpenAI takes the call.
const GOOGLE_TIMEOUT_MS = 120 * 1000;
const DOWN_DEDUPE_MS = 24 * 60 * 60 * 1000;

const isGoogle = (model) => model.startsWith('gemini-transcribe');

// Google answers in one long line. The decoder's grounding reads a line as one speaker's turn (an
// email anywhere in the line rules out a spelled name in it), so each sentence gets its own line. Not cut:
// "S as in Sam. M as in Mary." (one spelling), "J. Smith" (an initial) and "St. Armands" (a title).
const SENTENCE_GAP_RE = /(?<=[\p{L}\p{N}]{2}[.?!]|\b\p{L}[\s,-]+\p{L}[.?!])(?<!\b(?:St|Ft|Mt|Dr|Mr|Mrs|Ms)\.) +(?=\p{Lu}[\p{L}'’])/gu;
const oneSentencePerLine = (text) => text.replace(SENTENCE_GAP_RE, '\n');

// What may be logged and stored about a failure: never a provider's message, which can quote the call.
const errorReason = (err) => /HTTP \d{3}/.exec(err?.message)?.[0] || err?.name || 'error';

// Each engine answers { text, panCount, reason }: `reason` is set when its words cannot be used.
async function listenWithGoogle(audioBuffer, model) {
  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!apiKey) return { text: '', panCount: 0, reason: 'no API key' };
  const heard = await transcribeGeminiClip({
    buffer: audioBuffer,
    model,
    mimeType: 'audio/mpeg',
    customVocabulary: STT_HINTS,
    apiKey,
    timeoutMs: GOOGLE_TIMEOUT_MS,
    laneId: 'contact_pass',
  });
  const { text, count } = scrubPansDetailed(heard.text);
  const unfinished = heard.status && heard.status !== 'completed' ? `status ${heard.status}` : null;
  return { text: oneSentencePerLine(text), panCount: count, reason: unfinished };
}

async function listenWithOpenAI(audioBuffer, model, transcribeOpenAI) {
  const heard = await transcribeOpenAI(audioBuffer, { model, prompt: CONTACT_DICTATION_TRANSCRIPTION_PROMPT, laneId: 'contact_pass' });
  if (!heard) return { text: '', panCount: 0, reason: 'no answer' };
  // transcribeWithOpenAI already scrubs and counts; a second scrub costs nothing and never misses.
  const { text, count } = scrubPansDetailed(heard.text);
  return { text, panCount: Math.max(Number(heard.panCount || 0), count), reason: null };
}

/**
 * @param {Buffer} audioBuffer the call recording (mp3)
 * @param {{ transcribeOpenAI: Function, problemWith?: (text: string) => string|null, reportDown?: boolean }} deps
 *   `problemWith` names what is wrong with an engine's words (too many, too few), or null.
 *   `reportDown` false = a diagnostic replay of an old call: no staff row when both engines fail.
 * @returns {Promise<{ text: string|null, model: string|null, panCount: number, failure: string|null }>}
 *   `model` is the engine whose words these are; both are null when no engine gave usable words.
 *   `failure` says which engines failed on the way and why. Never throws.
 */
async function runContactPass(audioBuffer, { transcribeOpenAI, problemWith = () => null, reportDown = true }) {
  const failures = [];
  let panCount = 0;
  for (const model of new Set([FIRST_ENGINE(), SECOND_ENGINE])) {
    let heard;
    try {
      heard = isGoogle(model)
        ? await listenWithGoogle(audioBuffer, model)
        : await listenWithOpenAI(audioBuffer, model, transcribeOpenAI);
    } catch (err) {
      heard = { text: '', panCount: 0, reason: errorReason(err) };
    }
    panCount = Math.max(panCount, heard.panCount);
    // No words counts as a failure: the first listen heard some in this audio.
    const reason = heard.reason || (heard.text ? problemWith(heard.text) : 'no words');
    if (!reason) return { text: heard.text, model, panCount, failure: failures.join('; ') || null };
    logger.warn(`[contact-pass] ${model} gave nothing usable: ${reason}`);
    failures.push(`${model}: ${reason}`);
  }
  const failure = failures.join('; ');
  if (reportDown) await reportContactPassDown(failure);
  return { text: null, model: null, panCount, failure };
}

// One engineering row a day in the Activity feed when every engine failed (same shape as the
// decoder's row, contact-dictation.js). Staff only, no call details. Fail-open.
async function reportContactPassDown(reasons) {
  try {
    const day = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    await require('./ops-digest').deliverOpsDigest({
      key: 'contact-pass-down',
      subject: 'FIX: second listen on a call could not run',
      headline: 'System — Second listen on a call could not run',
      summary: 'Google and OpenAI both failed, so a call\'s spelled email or address was heard only once.',
      text: `The second listen for spelled contact details failed on every engine (${reasons}). The call itself was processed from the first listen. Emails and addresses may need a closer read until it recovers.`,
      audience: 'engineering',
      link: '/admin/communications',
      dedupeKey: `contact-pass-down:${day}`,
      dedupeWindowMs: DOWN_DEDUPE_MS,
      sendEmail: async () => ({ ok: true }),
    });
  } catch (err) {
    logger.warn(`[contact-pass] down report failed: ${err.message}`);
  }
}

module.exports = { runContactPass };
