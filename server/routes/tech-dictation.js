/**
 * Staff voice-to-text through our own transcriber (GATE_SERVER_DICTATION).
 *
 *   GET  /api/tech/dictation/availability  -> { available, everyBox, liveWords }
 *   POST /api/tech/dictation                -> { text }
 *        multipart: audio (the clip), duration_seconds; query: customer_id?, service_id?
 *
 * Every staff mic (client/src/hooks/useSpeechDictation.js) records a clip and
 * posts it here instead of using the browser's speech recognition, which on an
 * iPhone is Apple dictation and mishears customer, product and pest names. The
 * clip is heard by the same transcriber Fast Complete voice fill uses
 * (OPENAI_VOICE_FILL_TRANSCRIBE_MODEL, default `gpt-transcribe`; lane
 * voice_fill_transcription), primed with a word list the SERVER builds from its
 * own records (services/dictation-word-list.js). The client sends ids only,
 * never prompt text. Admin and technician logins both reach it; it answers only
 * with the words the caller spoke, so a context id never returns record data.
 *
 * Context ids ride the QUERY STRING (?customer_id=&service_id=), not the body, so
 * the ownership fence below runs before multer buffers the clip. A technician's
 * context id must belong to them (their assigned visit, or a customer they have a
 * current visit for: services/technician-visit-scope.js, the fence tech-track and
 * the SMS inbox use); a failed fence DROPS the id, the clip still transcribes and
 * the prompt just carries no customer. Dropping, not a 403: the mic keeps working
 * for a visit that was just reassigned, and the answer never says whether a
 * customer or visit exists. Admins are unrestricted.
 *
 * The word list carries customer names; the on-screen customer's first name and the surnames go to
 * the transcriber's keyword hints (services/dictation-word-list.js buildDictationHints).
 *
 * One rewrite: a listed spelling of the on-screen customer's first name, in a greeting, gets the
 * record's spelling ("Hi Sarah." becomes "Hi Sara." for a customer the record calls Sara), under the
 * rules in utils/name-spelling.js. Nothing else in the transcript changes.
 *
 * Dictated dollar amounts are read (utils/spoken-money.js) and `money: { changes, ambiguous }` rides
 * beside `text`. Amounts are never rewritten: a parser can misread a phrase, so it only suggests
 * (changes) and flags (ambiguous).
 *
 * Nothing is stored: no row, no S3 object. The audit line carries sizes and
 * counts only, never the audio or the words (audio has no ledger: lane-policies
 * marks the transcription lane `unrecordable`).
 * Gate off: availability says { available: false } and POST answers 404, before
 * any audio is buffered, and every mic keeps the browser's behavior.
 */
const express = require('express');

const router = express.Router();
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');
const { dictationAudioUpload, dictationClipType, dictationLimiter } = require('../services/dictation-upload');
const featureGates = require('../config/feature-gates');
const logger = require('../services/logger');
const { normalizeSpokenMoney } = require('../utils/spoken-money');
const { respellRecordName } = require('../utils/name-spelling');
const { cleanupDictationTranscript } = require('../services/dictation-cleanup');
const { formatDictationDeterministic, normalizeSmsPunctuation } = require('../utils/dictation-format');

const ALLOWED_CHANNELS = new Set(['sms', 'tech_note', 'general']);
const normalizeChannel = (v) => (ALLOWED_CHANNELS.has(String(v || '').trim()) ? String(v).trim() : 'general');

router.use(adminAuthenticate, requireTechOrAdmin);

// The paid-transcription limiter is ONE budget shared with the visit upload
// route (tech-track.js), so the two routes cannot each spend 40 clips.


const { fenceDictationContext } = require('../services/dictation-context');
const { isTechnicianRequest } = require('../services/technician-visit-scope');

// The context ids the caller may steer the word list with, as a plain object on
// req (the fence is shared with the live words: services/dictation-context.js).
// Runs before the upload is buffered.
async function fenceContext(req, res, next) {
  try {
    req.dictationContext = await fenceDictationContext(req, {
      customerId: req.query?.customer_id,
      serviceId: req.query?.service_id,
      phone: req.headers?.['x-dictation-phone'] || req.query?.phone,
    });
    req.dictationChannel = normalizeChannel(req.query?.channel);
    return next();
  } catch (err) { return next(err); }
}

const gateOn = () => featureGates.serverDictationLive() === true;
const NOT_AVAILABLE = { error: 'Server dictation is not available' };

router.get('/availability', (req, res) => {
  const available = gateOn() && Boolean(process.env.OPENAI_API_KEY);
  // everyBox stays alongside available for already-open client tabs during rolling deploys.
  res.json({
    available,
    everyBox: available,
    liveWords: available && featureGates.dictationLiveWordsLive() === true,
  });
});

// Gate first, so a gate-off request never costs 15 MB of memory in multer.
router.post('/', (req, res, next) => (gateOn() ? next() : res.status(404).json(NOT_AVAILABLE)),
  dictationLimiter, fenceContext, dictationAudioUpload(), async (req, res, next) => {
    try {
      if (!req.file || !req.file.buffer?.length) return res.status(400).json({ error: 'No audio provided' });
      const { baseType, filename } = dictationClipType(req.file);
      if (!filename) return res.status(415).json({ error: `Unsupported audio type: ${baseType || 'unknown'}` });

      // Ids only, already fenced. The prompt is built here from our own records;
      // nothing the client sends other than an id ever reaches the transcriber.
      const { buildDictationHints } = require('../services/dictation-word-list');
      const { customerId, serviceId } = req.dictationContext;
      // The customer-name section and surname keyword hints. A technician login's names come
      // from its OWN stops only (the word list reads req's scope from the login, never from
      // the client).
      const { prompt, keywords, recordName, cleanupContext } = await buildDictationHints({
        customerId,
        serviceId,
        scope: isTechnicianRequest(req) ? { technicianId: req.technicianId } : {},
      });

      const { transcribeWithOpenAI, isImplausibleTranscript } = require('../services/call-recording-processor');
      const voiceFill = require('../services/fast-complete-voice-fill');
      const result = await transcribeWithOpenAI(req.file.buffer, {
        model: process.env.OPENAI_VOICE_FILL_TRANSCRIBE_MODEL || voiceFill.VOICE_FILL_TRANSCRIBE_MODEL,
        prompt,
        ...(keywords ? { keywords } : {}),
        mimeType: baseType,
        filename,
        // silence is an answer ({ text: '' }), not a provider failure
        emptyOk: true,
      });
      const heard = String(result?.text || '').trim();
      const context = serviceId ? 'service' : customerId ? 'customer' : 'none';
      logger.info(`[server-dictation] tech=${req.technicianId} bytes=${req.file.buffer.length} type=${baseType} context=${context} promptChars=${prompt.length} ok=${Boolean(result)} chars=${heard.length}`);
      if (!result) return res.status(502).json({ error: 'Transcription unavailable. Type instead.' });
      // Same hallucination guard as call recordings and field dictation: far
      // more characters than the clip's seconds can hold is a fabricated
      // transcript. The client reports the recorded seconds; unknown fails open.
      const durationSeconds = Number(req.body?.duration_seconds) || 0;
      if (isImplausibleTranscript(heard, durationSeconds)) {
        logger.warn(`[server-dictation] implausible transcript rejected chars=${heard.length} seconds=${durationSeconds}`);
        return res.status(502).json({ error: 'Transcription looked unreliable. Try again or type.' });
      }
      const finalPayload = await finalizeDictationTranscript(heard, {
        channel: req.dictationChannel || 'general',
        recordName,
        cleanupContext,
      });
      return res.json(finalPayload);
    } catch (err) { return next(err); }
  });

async function finalizeDictationTranscript(heard, { channel = 'general', recordName = null, cleanupContext = null } = {}) {
  // Always inspect spoken money on the raw transcript first so warnings survive every transform.
  const rawMoney = normalizeSpokenMoney(heard);
  // Step 1 ($0 deterministic): spoken breaks, "send now" command, numbers/times/codes, GSM-7 punctuation.
  const { text: formatted, commands } = formatDictationDeterministic(heard, { channel });
  // Step 2 (optional AI cleanup, GATE_DICTATION_CLEANUP): guarded by validateProtectedFacts() + spoken-money lock.
  const cleanupRes = await maybeCleanupTranscript(formatted, { context: cleanupContext, channel });
  const rawMoneySig = JSON.stringify([rawMoney.changes.map((c) => c.to), rawMoney.ambiguous.map((a) => a.heard)]);
  const cleanedMoney = normalizeSpokenMoney(cleanupRes.text);
  const cleanedMoneySig = JSON.stringify([cleanedMoney.changes.map((c) => c.to), cleanedMoney.ambiguous.map((a) => a.heard)]);
  const moneyChanged = (rawMoney.changes.length || rawMoney.ambiguous.length) && rawMoneySig !== cleanedMoneySig;
  const working = moneyChanged ? formatted : cleanupRes.text;
  const cleaned = !moneyChanged && cleanupRes.cleaned;
  // Step 3: record first-name spelling in greetings ("Hi Sarah." -> "Hi Sara.").
  const { text: respelled, fixes } = respellRecordName(working, recordName || {});
  if (fixes.length) logger.info(`[server-dictation] record name respelled count=${fixes.length}`);
  const finalText = channel === 'sms' ? normalizeSmsPunctuation(respelled) : respelled;
  const wasTransformed = cleaned || formatted !== heard;
  return dictationAnswer(finalText, { rawText: heard, cleaned: wasTransformed, commands, rawMoney });
}

async function maybeCleanupTranscript(formatted, { context = null, channel = 'general' } = {}) {
  if (!formatted || featureGates.dictationCleanupLive?.() !== true) return { text: formatted, cleaned: false };
  const resCleanup = await cleanupDictationTranscript(formatted, { context, channel });
  if (resCleanup.cleaned) {
    logger.info(`[server-dictation] smart cleanup applied rawChars=${formatted.length} outChars=${resCleanup.text.length}`);
  }
  return resCleanup;
}

// Suggests "$61.33" for "sixty-one thirty-three" where a money cue is next to it, and flags an amount
// that could be $61.33 or $6,133. The heard text is never rewritten.
function dictationAnswer(text, { rawText, cleaned = false, commands = null, rawMoney = null } = {}) {
  const finalMoney = normalizeSpokenMoney(text);
  const money = (finalMoney.changes.length || finalMoney.ambiguous.length)
    ? finalMoney
    : (rawMoney || finalMoney);
  if (money.changes.length || money.ambiguous.length) {
    logger.info(`[server-dictation] money changes=${money.changes.length} ambiguous=${money.ambiguous.length}`);
  }
  const out = { text, money: { changes: money.changes, ambiguous: money.ambiguous } };
  if (cleaned) {
    out.cleaned = true;
    if (typeof rawText === 'string' && rawText !== text) out.rawText = rawText;
  }
  if (commands?.sendNow) out.commands = { sendNow: true };
  return out;
}

module.exports = router;
