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
const { dictationAudioUpload, dictationClipType, dictationLimiter, formatCaptureTelemetry } = require('../services/dictation-upload');
const featureGates = require('../config/feature-gates');
const logger = require('../services/logger');
const { normalizeSpokenMoney } = require('../utils/spoken-money');
const { respellRecordName } = require('../utils/name-spelling');
const { cleanupDictationTranscript } = require('../services/dictation-cleanup');
const { formatDictationDeterministic, normalizeSmsPunctuation } = require('../utils/dictation-format');
const { buildDictationSuggestions } = require('../utils/dictation-suggestions');

const ALLOWED_CHANNELS = new Set(['sms', 'tech_note', 'search', 'general']);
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
      const totalStart = Date.now();
      const { buildDictationHints } = require('../services/dictation-word-list');
      const { customerId, serviceId } = req.dictationContext;
      // The customer-name section and surname keyword hints. A technician login's names come
      // from its OWN stops only (the word list reads req's scope from the login, never from
      // the client).
      const hintsStart = Date.now();
      const { prompt, keywords, recordName, cleanupContext } = await buildDictationHints({
        customerId,
        serviceId,
        scope: isTechnicianRequest(req) ? { technicianId: req.technicianId } : {},
      });
      const hintsMs = Date.now() - hintsStart;

      const { transcribeWithOpenAI, isImplausibleTranscript } = require('../services/call-recording-processor');
      const voiceFill = require('../services/fast-complete-voice-fill');
      const transcribeStart = Date.now();
      const result = await transcribeWithOpenAI(req.file.buffer, {
        model: process.env.OPENAI_VOICE_FILL_TRANSCRIBE_MODEL || voiceFill.VOICE_FILL_TRANSCRIBE_MODEL,
        prompt,
        ...(keywords ? { keywords } : {}),
        mimeType: baseType,
        filename,
        // silence is an answer ({ text: '' }), not a provider failure
        emptyOk: true,
      });
      const transcribeMs = Date.now() - transcribeStart;
      const heard = String(result?.text || '').trim();
      const context = serviceId ? 'service' : customerId ? 'customer' : 'none';
      const durationSeconds = Number(req.body?.duration_seconds) || 0;
      const channel = req.dictationChannel || 'general';
      const captureMeta = formatCaptureTelemetry(req);
      if (!result) {
        logger.info(`[server-dictation] tech=${req.technicianId} bytes=${req.file.buffer.length} type=${baseType} durationSec=${durationSeconds} channel=${channel} context=${context} promptChars=${prompt.length} ok=false chars=0 hintsMs=${hintsMs} transcribeMs=${transcribeMs} totalMs=${Date.now() - totalStart}${captureMeta}`);
        return res.status(502).json({ error: 'Transcription unavailable. Type instead.' });
      }
      // Same hallucination guard as call recordings and field dictation: far
      // more characters than the clip's seconds can hold is a fabricated
      // transcript. The client reports the recorded seconds; unknown fails open.
      if (isImplausibleTranscript(heard, durationSeconds)) {
        logger.warn(`[server-dictation] implausible transcript rejected chars=${heard.length} seconds=${durationSeconds}`);
        return res.status(502).json({ error: 'Transcription looked unreliable. Try again or type.' });
      }
      const finalizeStart = Date.now();
      const finalPayload = await finalizeDictationTranscript(heard, {
        channel,
        recordName,
        cleanupContext,
      });
      const cleanupMs = Date.now() - finalizeStart;
      logger.info(`[server-dictation] tech=${req.technicianId} bytes=${req.file.buffer.length} type=${baseType} durationSec=${durationSeconds} channel=${channel} context=${context} promptChars=${prompt.length} ok=true chars=${heard.length} hintsMs=${hintsMs} transcribeMs=${transcribeMs} cleanupMs=${cleanupMs} totalMs=${Date.now() - totalStart}${captureMeta}`);
      return res.json(finalPayload);
    } catch (err) { return next(err); }
  });

const hasMoneyNotes = (m) => Boolean(m && (m.changes.length || m.ambiguous.length));
const moneySignature = (m) => JSON.stringify([m.changes.map((c) => c.to), m.ambiguous.map((a) => a.heard)]);

const SUGGESTION_CHANNELS = new Set(['sms', 'tech_note']);

async function finalizeDictationTranscript(heard, { channel = 'general', recordName = null, cleanupContext = null } = {}) {
  if (channel === 'search') return dictationAnswer(heard, { rawText: heard, cleaned: false });
  const rawMoney = normalizeSpokenMoney(heard);
  const { text: formatted, commands } = formatDictationDeterministic(heard, { channel });
  const cleanupRes = await maybeCleanupTranscript(formatted, { context: cleanupContext, channel });
  const moneyChanged = hasMoneyNotes(rawMoney) && moneySignature(rawMoney) !== moneySignature(normalizeSpokenMoney(cleanupRes.text));
  const { text: respelled, fixes } = respellRecordName(moneyChanged ? formatted : cleanupRes.text, recordName || {});
  if (fixes.length) logger.info(`[server-dictation] record name respelled count=${fixes.length}`);
  const finalText = channel === 'sms' ? normalizeSmsPunctuation(respelled) : respelled;
  const cleaned = (!moneyChanged && cleanupRes.cleaned) || formatted !== heard;
  const suggestions = SUGGESTION_CHANNELS.has(channel)
    ? buildDictationSuggestions(finalText, { recordName, customerNames: cleanupContext?.customerNames })
    : [];
  return dictationAnswer(finalText, { rawText: heard, cleaned, commands, rawMoney, suggestions });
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
function dictationAnswer(text, opts = {}) {
  const { rawText, cleaned, commands, rawMoney, suggestions } = opts;
  const finalMoney = normalizeSpokenMoney(text);
  const money = hasMoneyNotes(finalMoney) ? finalMoney : (rawMoney || finalMoney);
  if (hasMoneyNotes(money)) {
    logger.info(`[server-dictation] money changes=${money.changes.length} ambiguous=${money.ambiguous.length}`);
  }
  const out = { text, money: { changes: money.changes, ambiguous: money.ambiguous } };
  if (cleaned) {
    out.cleaned = true;
    if (typeof rawText === 'string' && rawText !== text) out.rawText = rawText;
  }
  if (commands?.sendNow) out.commands = { sendNow: true };
  if (suggestions?.length) out.suggestions = suggestions;
  return out;
}

module.exports = router;
