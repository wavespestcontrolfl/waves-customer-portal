/**
 * POST /api/public/estimates/:token/ask-voice -> { text }   (GATE_ESTIMATE_ASK_VOICE, dark)
 *   multipart: audio. A customer's spoken question for the estimate's Ask Waves box, turned into words. The page then
 *   puts the words in the box and asks through /ask, which is unchanged.
 *
 * Paid, on a page with no login, so in order: the gate, a per-IP limiter, the same estimate checks and signed ask token
 * as /ask, then the clip (2 MB at most), then its first 30 seconds only (services/ask-voice-clip.js), then the day's budget.
 *
 * The budget (owner 2026-12-26, "$1 a day is fine. Cap."): DAILY_CLIPS clips a day for all customers together. A clip
 * is at most 30 seconds at gpt-transcribe's $0.0045 a minute, $0.00225, so 400 clips are $0.90. The model is pinned here,
 * not read from the staff mics' env variable, because the price is what makes the cap a dollar. The count is kept in
 * Postgres and a counter error refuses.
 *
 * Nothing is stored: no clip, no words. The log line carries sizes only.
 */
const express = require('express');
const multer = require('multer');
const rateLimit = require('express-rate-limit');

const router = express.Router();
const db = require('../models/db');
const logger = require('../services/logger');
const featureGates = require('../config/feature-gates');
const { unauthenticatedAuthLimitKey } = require('../middleware/rate-limit-key');
const { callSideBlockForEstimateData } = require('../utils/estimate-claim-sql');
const { dictationBaseType } = require('../services/dictation-upload');
const { cappedWav, canRead } = require('../services/ask-voice-clip');
const estimatePublic = require('./estimate-public');

const ASK_VOICE_MODEL = 'gpt-transcribe';
const DAILY_CLIPS = 400;
const DAILY_CLIPS_PER_ESTIMATE = 20;
const DAILY_CLIPS_PER_IP = 40;
const MAX_BYTES = 2 * 1024 * 1024;
const TOKEN_RE = /^[a-f0-9]{64}$|^[a-z0-9-]{3,80}$/i;
const PROMPT = 'A homeowner in Southwest Florida asks Waves Pest Control a question about their estimate.';
const NOT_FOUND = { error: 'Not found' };
const TYPE_INSTEAD = { error: 'Talking is not available right now. Type your question instead.' };
const NOT_HEARD = { error: 'We could not hear that. Try again, or type your question.' };

const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: 6,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: unauthenticatedAuthLimitKey,
  message: TYPE_INSTEAD,
});
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_BYTES, files: 1, fields: 2, parts: 3 } }).single('audio');

function parseData(raw) {
  if (typeof raw !== 'string') return raw || {};
  try { return JSON.parse(raw) || {}; } catch { return {}; }
}

// Gate off = the generic 404. server/index.js also mounts this before the global /api/ limiter, so a probe never reads a 429
// from a route that is off.
const VOICE_PATH = /^\/[^/]+\/ask-voice\/?$/i;
function darkPreGuard(req, res, next) {
  if (VOICE_PATH.test(req.path) && !featureGates.estimateAskVoiceLive()) return res.status(404).json(NOT_FOUND);
  return next();
}

// The checks /ask makes, before a byte of the clip is read.
async function loadEstimate(req, res, next) {
  try {
    if (!TOKEN_RE.test(req.params.token)) return res.status(404).json(NOT_FOUND);
    const estimate = await db('estimates').where({ token: req.params.token }).first();
    if (!estimate) return res.status(404).json(NOT_FOUND);
    if (await callSideBlockForEstimateData(db, parseData(estimate.estimate_data), { estimateStatus: estimate.status })) {
      return res.status(404).json(NOT_FOUND);
    }
    if (!estimatePublic.verifyEstimateAskToken(req, estimate)) return res.status(403).json({ error: 'estimate_ask_forbidden' });
    if (!estimatePublic.isEstimateAskAnswerable(estimate)) return res.status(409).json({ error: 'estimate_expired' });
    req.askEstimate = estimate;
    return next();
  } catch (err) { return next(err); }
}

function readClip(req, res, next) {
  upload(req, res, (err) => {
    if (err) return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json(NOT_HEARD);
    if (!req.file?.buffer?.length) return res.status(400).json(NOT_HEARD);
    if (!canRead(dictationBaseType(req.file.mimetype))) return res.status(415).json(TYPE_INSTEAD);
    return next();
  });
}

async function takeBudget(estimate, req) {
  // In name order, the order /ask locks its own buckets in.
  const buckets = [
    { bucket: `estimate-ask-voice:est:${estimate.id}`, max: DAILY_CLIPS_PER_ESTIMATE },
    { bucket: 'estimate-ask-voice:global', max: DAILY_CLIPS },
    { bucket: `estimate-ask-voice:ip:${estimatePublic.estimateAskIpHash(req)}`, max: DAILY_CLIPS_PER_IP },
  ];
  try {
    return await estimatePublic.reserveAtomicEstimateAskBudget(buckets);
  } catch (err) {
    logger.warn(`[ask-voice] daily budget unavailable (${err.message}); refusing`);
    return false;
  }
}

router.post('/:token/ask-voice', darkPreGuard, limiter, loadEstimate, readClip, async (req, res, next) => {
    try {
      const clip = await cappedWav(req.file.buffer, dictationBaseType(req.file.mimetype)).catch((err) => {
        logger.warn(`[ask-voice] unreadable clip bytes=${req.file.buffer.length} code=${err.code || 'none'}`);
        return null;
      });
      if (!clip) return res.status(422).json(NOT_HEARD);
      if (!(await takeBudget(req.askEstimate, req))) return res.status(429).json(TYPE_INSTEAD);
      const { transcribeWithOpenAI, isImplausibleTranscript } = require('../services/call-recording-processor');
      const result = await transcribeWithOpenAI(clip.wav, {
        model: ASK_VOICE_MODEL, prompt: PROMPT, mimeType: 'audio/wav', filename: 'question.wav', emptyOk: true,
      });
      logger.info(`[ask-voice] estimate=${req.askEstimate.id} seconds=${clip.seconds.toFixed(1)} ok=${Boolean(result)} chars=${result?.text?.length || 0}`);
      if (!result) return res.status(502).json(TYPE_INSTEAD);
      const text = String(result.text || '').trim();
      if (!text || isImplausibleTranscript(text, clip.seconds)) return res.status(422).json(NOT_HEARD);
      return res.json({ text: text.slice(0, 500) });
    } catch (err) { return next(err); }
  });

module.exports = router;
module.exports.darkPreGuard = darkPreGuard;
