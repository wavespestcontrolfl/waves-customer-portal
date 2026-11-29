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
    });
    return next();
  } catch (err) { return next(err); }
}

const gateOn = () => featureGates.serverDictationLive() === true;
const NOT_AVAILABLE = { error: 'Server dictation is not available' };

router.get('/availability', (req, res) => {
  const available = gateOn() && Boolean(process.env.OPENAI_API_KEY);
  // everyBox: GATE_DICTATION_EVERY_BOX adds the staff-wide mic on text boxes that have none.
  res.json({
    available,
    everyBox: available && featureGates.dictationEveryBoxLive() === true,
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
      const { prompt, keywords, recordName } = await buildDictationHints({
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
      // Optional smart cleanup (GATE_DICTATION_CLEANUP): strips fillers, fixes punctuation, applies self-corrections.
      // Skip when the raw transcript carries a spoken dollar amount so the parser's suggestions/flags stay intact.
      const working = await maybeCleanupTranscript(heard);
      // The on-screen customer's first name in the record's spelling: "Hi Sarah." becomes "Hi Sara." for
      // a customer the record calls Sara (owner 2026-11-06). The log carries the count, never the words.
      const { text, fixes } = respellRecordName(working, recordName || {});
      if (fixes.length) logger.info(`[server-dictation] record name respelled count=${fixes.length}`);
      return res.json(dictationAnswer(text));
    } catch (err) { return next(err); }
  });

const EXPLICIT_MONEY_RE = /\$\s*\d|\b\d+\.\d{2}\b|\b(dollars?|bucks?|cents?|price|charge|quote|invoice|total|credit|refund|balance|paid|pay|owe|cost|fee|rate|bill|billing|per\s+(?:visit|month|year|quarter|treatment))\b/i;

async function maybeCleanupTranscript(heard) {
  if (!heard || featureGates.dictationCleanupLive?.() !== true) return heard;
  if (EXPLICIT_MONEY_RE.test(heard)) return heard;
  const rawMoney = normalizeSpokenMoney(heard);
  if (rawMoney.changes.length || rawMoney.ambiguous.length) return heard;
  const resCleanup = await cleanupDictationTranscript(heard);
  if (resCleanup.cleaned) {
    logger.info(`[server-dictation] smart cleanup applied rawChars=${heard.length} outChars=${resCleanup.text.length}`);
  }
  return resCleanup.text;
}

// Suggests "$61.33" for "sixty-one thirty-three" where a money cue is next to it, and flags an amount
// that could be $61.33 or $6,133. The heard text is never rewritten.
function dictationAnswer(text) {
  const money = normalizeSpokenMoney(text);
  if (money.changes.length || money.ambiguous.length) {
    logger.info(`[server-dictation] money changes=${money.changes.length} ambiguous=${money.ambiguous.length}`);
  }
  return { text, money: { changes: money.changes, ambiguous: money.ambiguous } };
}

module.exports = router;
