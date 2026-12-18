'use strict';

/**
 * Hands-free "Press 1 or Say Hello" pre-connect caller screen
 * (GATE_CALL_SCREEN_VOICE_KEY, owner 2026-12-14).
 *
 * Design invariants (Fable 5.2 reviewed):
 *  - FL §934.03 (two-party consent): opening brand <Say>, then brand-neutral
 *    recording/transcription/AI disclosure <Say> BEFORE <Gather input="dtmf speech">
 *    so STT never listens before consent notice completes and spoke lines never
 *    say "Waves".
 *  - Single speech-enabled <Gather input="dtmf speech"> (omits speechModel so
 *    Twilio Gather 2.0 selects provider with automatic failover at $0.02/call and
 *    permits speechTimeout="auto" without Error 13335; omits unsupported
 *    maxSpeechTime / bargeIn attributes to avoid Warnings 13328 / 12200).
 *  - Gather #2 stays $0 DTMF-only, both inline (timeout fallthrough) and as the
 *    returned TwiML when attempt-1 speech is empty or exceeds 5 words (talking
 *    robocall pitch guard), giving real callers a fallback without doubling STT
 *    spend.
 *  - Speech acceptance uses Unicode letters/digits (\p{L}\p{N}) with a 1-5 word
 *    cap (no fragile keyword regex, no Confidence floor since Twilio warns
 *    Confidence may be omitted).
 */
const twilio = require('twilio');
const VoiceResponse = twilio.twiml.VoiceResponse;

const PRECONNECT_DISCLOSURE_SAY = 'This call may be recorded, transcribed, and processed with AI to improve service.';
const VOICE_KEY_PROMPT_END = 'To reach our office, press 1 or say hello.';
const VOICE_KEY_SECOND_TRY = 'Sorry, we did not catch that. Press any key to reach our office, or stay on the line to leave a message.';
const VOICE_KEY_HINTS = 'hello, hi, hey, yes, yeah, one, 1, office, hola, bueno, si';
const VOICE_KEY_MAX_SPEECH_WORDS = 5;
const VOICE_KEY_FIRST_TIMEOUT_SEC = 7;
const VOICE_KEY_SECOND_TIMEOUT_SEC = 5;

const VOICE_KEY_ATTEMPT1_ACTION = '/api/webhooks/twilio/voice?screened=1&attempt=1&disclosed=1';
const VOICE_KEY_ATTEMPT2_ACTION = '/api/webhooks/twilio/voice?screened=1&attempt=2&disclosed=1';
const VOICE_KEY_FAIL_REDIRECT = '/api/webhooks/twilio/voice?screenfail=1&disclosed=1';

function parseConfidence(raw) {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? Number(n.toFixed(3)) : null;
}

/**
 * Classify Twilio's POST payload on /api/webhooks/twilio/voice?screened=1.
 * Any DTMF digit passes immediately. Spoken transcripts pass at 1-5 words
 * containing >=2 Unicode letters/digits (or a single spoken digit 0-9).
 * Never inspects keywords and never rejects on missing/low Confidence.
 */
function classifyPreconnectScreenInput(body) {
  const digits = String(body?.Digits ?? '').trim();
  if (digits.length > 0) {
    return { passed: true, method: 'dtmf', missReason: null, wordCount: 0, confidence: null };
  }
  const rawSpeech = String(body?.SpeechResult ?? '').trim();
  const confidence = parseConfidence(body?.Confidence);
  // Keep internal apostrophes (straight and curly) inside contractions ("I'm", "it’s") as one word.
  const cleaned = rawSpeech
    .replace(/(?<=[\p{L}\p{N}])['’](?=[\p{L}\p{N}])/gu, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const words = cleaned ? cleaned.split(' ') : [];
  const alnum = cleaned.replace(/\s+/g, '');
  if (words.length === 0 || (alnum.length < 2 && !/^[0-9]$/.test(alnum))) {
    return { passed: false, method: 'speech', missReason: 'empty', wordCount: words.length, confidence };
  }
  if (words.length > VOICE_KEY_MAX_SPEECH_WORDS) {
    return { passed: false, method: 'speech', missReason: 'too_long', wordCount: words.length, confidence };
  }
  return { passed: true, method: 'speech', missReason: null, wordCount: words.length, confidence };
}

function appendVoiceKeySecondTry(twiml, sayVoice) {
  twiml
    .gather({
      input: 'dtmf',
      numDigits: 1,
      timeout: VOICE_KEY_SECOND_TIMEOUT_SEC,
      finishOnKey: '',
      action: VOICE_KEY_ATTEMPT2_ACTION,
      method: 'POST',
    })
    .say({ voice: sayVoice }, VOICE_KEY_SECOND_TRY);
  twiml.redirect({ method: 'POST' }, VOICE_KEY_FAIL_REDIRECT);
  return twiml;
}

function buildVoiceKeySecondTryTwiML({ sayVoice }) {
  return appendVoiceKeySecondTry(new VoiceResponse(), sayVoice).toString();
}

function buildVoiceKeyChallengeTwiML({ opening, sayVoice }) {
  const twiml = new VoiceResponse();
  twiml.say({ voice: sayVoice }, opening);
  twiml.say({ voice: sayVoice }, PRECONNECT_DISCLOSURE_SAY);
  twiml
    .gather({
      input: 'dtmf speech',
      numDigits: 1,
      timeout: VOICE_KEY_FIRST_TIMEOUT_SEC,
      speechTimeout: 'auto',
      finishOnKey: '',
      language: 'en-US',
      hints: VOICE_KEY_HINTS,
      action: VOICE_KEY_ATTEMPT1_ACTION,
      method: 'POST',
    })
    .say({ voice: sayVoice }, VOICE_KEY_PROMPT_END);
  appendVoiceKeySecondTry(twiml, sayVoice);
  return twiml.toString();
}

function parseScreenAttempt(query) {
  const n = Number(query?.attempt);
  return n === 1 || n === 2 ? n : null;
}

module.exports = {
  PRECONNECT_DISCLOSURE_SAY,
  VOICE_KEY_PROMPT_END,
  VOICE_KEY_SECOND_TRY,
  VOICE_KEY_HINTS,
  VOICE_KEY_MAX_SPEECH_WORDS,
  VOICE_KEY_FIRST_TIMEOUT_SEC,
  VOICE_KEY_SECOND_TIMEOUT_SEC,
  VOICE_KEY_ATTEMPT1_ACTION,
  VOICE_KEY_ATTEMPT2_ACTION,
  VOICE_KEY_FAIL_REDIRECT,
  classifyPreconnectScreenInput,
  buildVoiceKeyChallengeTwiML,
  buildVoiceKeySecondTryTwiML,
  parseScreenAttempt,
};
