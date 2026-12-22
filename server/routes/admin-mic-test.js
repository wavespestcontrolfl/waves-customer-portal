/**
 * Admin-only Mic Test clip recording routes (`/api/admin/mic-test`, PR B1).
 * Technicians are blocked by router-wide `requireAdmin`. Saves scripted test clips
 * to private S3 (`dictation-score-test/`) for offline 3-engine scoring ($0 runtime spend).
 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const { MemoryStore } = rateLimit;
const config = require('../config');
const logger = require('../services/logger');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const { rateLimitKey } = require('../middleware/rate-limit-key');
const { dictationAudioUpload, dictationClipType } = require('../services/dictation-upload');
const {
  createSessionId, saveScoreClip, listSessionClips, deleteScoreClip, deleteSessionClips,
} = require('../services/dictation-score-storage');
const featureGates = require('../config/feature-gates');
const { savePilotEdit } = require('../services/dictation-pilot-storage');
const SCORE_SCRIPT = require('../config/dictation-score-test-lines.json');

const router = express.Router();
router.use(adminAuthenticate, requireAdmin);

const micTestUploadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 120,
  store: new MemoryStore(),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitKey,
  message: { error: 'Too many mic test uploads. Pause a minute and try again.' },
});

const ALLOWED_ROUTES = new Set(['builtin', 'bluetooth', 'other']);
const intHdr = (v, min, max) => {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const n = Number(String(v).trim());
  return Number.isFinite(n) && Math.round(n) >= min && Math.round(n) <= max ? Math.round(n) : null;
};
const boolHdr = (v) => (String(v ?? '').trim() === '1' ? true : String(v ?? '').trim() === '0' ? false : null);

function parseSafeCaptureMeta(headers = {}) {
  const meta = {
    tapToStartMs: intHdr(headers['x-dictation-tap-start-ms'], 0, 600000),
    sampleRate: intHdr(headers['x-dictation-sample-rate'], 8000, 192000),
    echoCancellation: boolHdr(headers['x-dictation-audio-ec']),
    noiseSuppression: boolHdr(headers['x-dictation-audio-ns']),
    autoGainControl: boolHdr(headers['x-dictation-audio-agc']),
    audioRoute: ALLOWED_ROUTES.has(String(headers['x-dictation-audio-route'] || '').trim().toLowerCase())
      ? String(headers['x-dictation-audio-route']).trim().toLowerCase()
      : null,
    peakLevel: intHdr(headers['x-dictation-peak-level'], 0, 100),
    firstAudioMs: intHdr(headers['x-dictation-first-audio-ms'], 0, 600000),
  };
  return Object.values(meta).some((v) => v !== null) ? meta : null;
}

router.get('/lines', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    meta: SCORE_SCRIPT.meta,
    lines: SCORE_SCRIPT.lines,
    storageConfigured: Boolean(config.s3?.bucket),
  });
});

router.post('/sessions', (req, res) => {
  res.status(201).json({
    sessionId: createSessionId(),
    createdAt: new Date().toISOString(),
  });
});

router.get('/sessions/:sessionId', async (req, res, next) => {
  try {
    const clips = await listSessionClips(req.params.sessionId);
    res.set('Cache-Control', 'no-store');
    return res.json({ sessionId: req.params.sessionId.toLowerCase(), clips });
  } catch (err) {
    if (err?.statusCode) return res.status(err.statusCode).json({ error: err.message });
    return next(err);
  }
});

function parseDurationSec(raw) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 && n <= 300 ? n : null;
}

router.post('/sessions/:sessionId/clips', micTestUploadLimiter, dictationAudioUpload(), async (req, res, next) => {
  try {
    if (!req.file?.buffer?.length) return res.status(400).json({ error: 'No audio provided' });
    const { baseType, filename } = dictationClipType(req.file);
    if (!filename) return res.status(415).json({ error: `Unsupported audio type: ${baseType || 'unknown'}` });
    const clip = await saveScoreClip({
      sessionId: req.params.sessionId,
      speaker: req.body?.speaker,
      pass: req.body?.pass,
      lineNumber: req.body?.line_number,
      buffer: req.file.buffer,
      mimeType: baseType,
      ext: filename.split('.').pop(),
      durationSeconds: parseDurationSec(req.body?.duration_seconds),
      captureMeta: parseSafeCaptureMeta(req.headers),
    });
    logger.info(`[mic-test] clip saved session=${clip.sessionId} speaker=${clip.speaker} pass=${clip.pass} line=${clip.lineNumber} bytes=${clip.bytes} type=${clip.mimeType}`);
    return res.status(201).json({ clip });
  } catch (err) {
    if (err?.statusCode) return res.status(err.statusCode).json({ error: err.message });
    return next(err);
  }
});

router.delete('/sessions/:sessionId/clips/:speaker/:pass/:lineNumber', async (req, res, next) => {
  try {
    const deleted = await deleteScoreClip({
      sessionId: req.params.sessionId,
      speaker: req.params.speaker,
      pass: req.params.pass,
      lineNumber: req.params.lineNumber,
    });
    return res.json({ deleted });
  } catch (err) {
    if (err?.statusCode) return res.status(err.statusCode).json({ error: err.message });
    return next(err);
  }
});

router.delete('/sessions/:sessionId', async (req, res, next) => {
  try {
    const deleted = await deleteSessionClips(req.params.sessionId);
    logger.info(`[mic-test] session deleted session=${req.params.sessionId} objects=${deleted}`);
    return res.json({ deleted });
  } catch (err) {
    if (err?.statusCode) return res.status(err.statusCode).json({ error: err.message });
    return next(err);
  }
});

const pilotEditLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 120,
  store: new MemoryStore(),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitKey,
  message: { error: 'Too many pilot edits.' },
});

// 7-day dictation pilot (GATE_DICTATION_PILOT_CAPTURE): the words before and after an admin's edits to a captured clip.
router.post('/pilot-edits', (req, res, next) => (featureGates.dictationPilotCaptureLive?.() ? next() : res.status(404).json({ error: 'Not found' })),
  pilotEditLimiter, async (req, res, next) => {
    try {
      const { etDate: _ignored, ...body } = req.body || {};
      const edit = await savePilotEdit(body);
      logger.info(`[dictation-pilot] edit saved id=${edit.editId} surface=${edit.surface} action=${edit.action} clips=${edit.clipIds.length} pairs=${edit.editPairs.length}`);
      return res.status(201).json({ editId: edit.editId });
    } catch (err) {
      if (err?.statusCode) return res.status(err.statusCode).json({ error: err.message });
      return next(err);
    }
  });

router.parseSafeCaptureMeta = parseSafeCaptureMeta;
module.exports = router;
