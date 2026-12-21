/**
 * The one audio-upload policy for clips a staff mic records in the browser:
 * field dictation (routes/tech-track.js) and Fast Complete voice fill
 * (routes/admin-dispatch.js). Both use the same recorder and the same
 * transcriber, so the accepted containers, the size cap and the multer error
 * handling live here once.
 */
const multer = require('multer');

// Container → the filename the transcriber sniffs the format from.
const DICTATION_AUDIO_TYPES = new Map([
  ['audio/webm', 'clip.webm'],
  ['audio/mp4', 'clip.mp4'],
  ['audio/x-m4a', 'clip.m4a'],
  ['audio/m4a', 'clip.m4a'],
  ['audio/mpeg', 'clip.mp3'],
  ['audio/ogg', 'clip.ogg'],
  ['audio/wav', 'clip.wav'],
]);
const DICTATION_MAX_BYTES = 15 * 1024 * 1024;
const DICTATION_TOO_LARGE = 'Recording too large (15 MB max)';

// Mime type as the browser reports it, stripped of codec parameters
// ("audio/webm;codecs=opus" → "audio/webm").
function dictationBaseType(mimetype) {
  return String(mimetype || '').split(';')[0].trim().toLowerCase();
}

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: DICTATION_MAX_BYTES } });

/**
 * Express middleware: buffers the `audio` part in memory under the cap. An
 * over-size clip is a 413 with `tooLargeBody` (each route keeps its own shape);
 * any other multer error goes to next().
 */
function dictationAudioUpload(tooLargeBody = { error: DICTATION_TOO_LARGE }) {
  return (req, res, next) => {
    upload.single('audio')(req, res, (err) => {
      if (!err) return next();
      if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json(tooLargeBody);
      return next(err);
    });
  };
}

/** The uploaded clip's base type and transcriber filename; filename is undefined for an unsupported type. */
function dictationClipType(file) {
  const baseType = dictationBaseType(file?.mimetype);
  return { baseType, filename: DICTATION_AUDIO_TYPES.get(baseType) };
}

// Paid transcription: ONE clip budget per staff bucket (the same key as every
// other paid-LLM limiter — rate-limit-key.js) shared by every dictation route
// (the visit upload in tech-track.js and server dictation in tech-dictation.js),
// so a stuck retry loop cannot bill unbounded by spreading clips across routes.
// 40 clips in 15 minutes is far above one person's honest cadence.
const { MemoryStore } = require('express-rate-limit');
const DICTATION_WINDOW_MS = 15 * 60 * 1000;
const DICTATION_MAX_CLIPS = 40;
const dictationStore = new MemoryStore();
const dictationLimiter = require('express-rate-limit')({
  windowMs: DICTATION_WINDOW_MS,
  max: DICTATION_MAX_CLIPS,
  store: dictationStore,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: require('../middleware/rate-limit-key').rateLimitKey,
  message: { error: 'Too many dictation clips. Type for now.' },
});

// Live words (services/dictation-live.js) spend from the SAME bucket: one live session counts as one clip. A
// session may start only while at most half the budget is used, so previews can never use up the clips that
// make the final words. Returns false (no session) when the bucket is too full.
const LIVE_SESSION_SHARE = DICTATION_MAX_CLIPS / 2;
// Admissions run one at a time: a read followed by a write would let concurrent starts all see an empty bucket.
let liveAdmissions = Promise.resolve();
async function admitLiveSession(key) {
  const used = await dictationStore.get(key);
  // The store drops an expired window only on its sweep, so a count past its reset time is not a count.
  const live = used && (!used.resetTime || used.resetTime.getTime() > Date.now()) ? used.totalHits : 0;
  if (live >= LIVE_SESSION_SHARE) return false;
  await dictationStore.increment(key);
  return true;
}
function takeLiveSessionBudget(key) {
  const admitted = liveAdmissions.then(() => admitLiveSession(key));
  liveAdmissions = admitted.catch(() => {});
  return admitted;
}

function boundedIntHeader(raw, min, max) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(String(raw).trim());
  if (!Number.isFinite(n)) return null;
  const i = Math.round(n);
  return i >= min && i <= max ? i : null;
}

const ALLOWED_AUDIO_ROUTES = new Set(['builtin', 'bluetooth', 'other']);

function bitHeader(raw) {
  const s = String(raw ?? '').trim();
  return s === '0' || s === '1' ? s : null;
}

/** Formats optional privacy-safe numeric/enum capture headers for audit log lines (zero PII, zero device names). */
function formatCaptureTelemetry(req) {
  const h = req?.headers || {};
  const parts = [];
  const tapStartMs = boundedIntHeader(h['x-dictation-tap-start-ms'], 0, 600000);
  if (tapStartMs !== null) parts.push(`tapStartMs=${tapStartMs}`);
  const sampleRate = boundedIntHeader(h['x-dictation-sample-rate'], 8000, 192000);
  if (sampleRate !== null) parts.push(`sampleRate=${sampleRate}`);
  const ec = bitHeader(h['x-dictation-audio-ec']);
  if (ec !== null) parts.push(`ec=${ec}`);
  const ns = bitHeader(h['x-dictation-audio-ns']);
  if (ns !== null) parts.push(`ns=${ns}`);
  const agc = bitHeader(h['x-dictation-audio-agc']);
  if (agc !== null) parts.push(`agc=${agc}`);
  const route = String(h['x-dictation-audio-route'] ?? '').trim().toLowerCase();
  if (ALLOWED_AUDIO_ROUTES.has(route)) parts.push(`route=${route}`);
  const peak = boundedIntHeader(h['x-dictation-peak-level'], 0, 100);
  if (peak !== null) parts.push(`peak=${peak}`);
  const firstAudioMs = boundedIntHeader(h['x-dictation-first-audio-ms'], 0, 600000);
  if (firstAudioMs !== null) parts.push(`firstAudioMs=${firstAudioMs}`);
  return parts.length ? ` ${parts.join(' ')}` : '';
}

module.exports = {
  takeLiveSessionBudget, formatCaptureTelemetry, DICTATION_AUDIO_TYPES, DICTATION_MAX_BYTES, DICTATION_TOO_LARGE, dictationBaseType, dictationAudioUpload, dictationClipType, dictationLimiter };
