/**
 * Private S3 storage for the dictation score test (PR B1).
 * Stores only scripted test clips (made-up names) under `dictation-score-test/`
 * with AES256 encryption and 30-day retention cleanup. No DB tables, no public URLs.
 */
const crypto = require('crypto');
const {
  S3Client, PutObjectCommand, GetObjectCommand, ListObjectsV2Command, DeleteObjectsCommand,
} = require('@aws-sdk/client-s3');
const config = require('../config');

const SCORE_CLIP_PREFIX = 'dictation-score-test/';
const RETENTION_DAYS = 30;
const SESSION_ID_RE = /^[a-z0-9][a-z0-9-]{5,47}$/;
const ALLOWED_SPEAKERS = new Set(['owner', 'matt']);
const ALLOWED_PASSES = new Set(['filters_on', 'filters_off']);
const ALLOWED_EXTS = new Set(['webm', 'mp4', 'm4a', 'mp3', 'ogg', 'wav']);

let cachedS3 = null;
function defaultS3() {
  if (!cachedS3) {
    cachedS3 = new S3Client({
      region: config.s3?.region,
      credentials: config.s3?.accessKeyId
        ? { accessKeyId: config.s3.accessKeyId, secretAccessKey: config.s3.secretAccessKey }
        : undefined,
    });
  }
  return cachedS3;
}

function storageError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode, status: statusCode, isOperational: true });
}

function validateSlot({ sessionId, speaker, pass, lineNumber }) {
  const sid = String(sessionId || '').trim().toLowerCase();
  if (!SESSION_ID_RE.test(sid)) throw storageError(400, 'Invalid mic-test session id');
  const sp = String(speaker || '').trim().toLowerCase();
  if (!ALLOWED_SPEAKERS.has(sp)) throw storageError(400, 'Speaker must be owner or matt');
  const ps = String(pass || '').trim().toLowerCase();
  if (!ALLOWED_PASSES.has(ps)) throw storageError(400, 'Pass must be filters_on or filters_off');
  const num = Number(lineNumber);
  if (!Number.isInteger(num) || num < 1 || num > 25) throw storageError(400, 'lineNumber must be 1..25');
  return { sessionId: sid, speaker: sp, pass: ps, lineNumber: num, padded: String(num).padStart(2, '0') };
}

function validateSessionId(sessionId) {
  const sid = String(sessionId || '').trim().toLowerCase();
  if (!SESSION_ID_RE.test(sid)) throw storageError(400, 'Invalid mic-test session id');
  return sid;
}

function resolveBucket(bucket) {
  const b = bucket || config.s3?.bucket;
  if (!b) throw storageError(503, 'Mic test storage bucket is not configured');
  return b;
}

async function listKeysUnder(prefix, { s3 = defaultS3(), bucket } = {}) {
  const b = resolveBucket(bucket);
  const objects = [];
  let token;
  do {
    const res = await s3.send(new ListObjectsV2Command({ Bucket: b, Prefix: prefix, ContinuationToken: token }));
    for (const item of res.Contents || []) if (item.Key) objects.push(item);
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  return objects;
}

async function deleteKeyList(keys, { s3 = defaultS3(), bucket } = {}) {
  if (!keys.length) return 0;
  const b = resolveBucket(bucket);
  let deleted = 0;
  for (let i = 0; i < keys.length; i += 1000) {
    const chunk = keys.slice(i, i + 1000).map((Key) => ({ Key }));
    const res = await s3.send(new DeleteObjectsCommand({ Bucket: b, Delete: { Objects: chunk, Quiet: true } }));
    if (Array.isArray(res?.Errors) && res.Errors.length) {
      throw storageError(502, `Failed to delete ${res.Errors.length} clip object(s) from storage`);
    }
    deleted += chunk.length;
  }
  return deleted;
}

async function streamToBuffer(body) {
  if (Buffer.isBuffer(body)) return body;
  if (typeof body?.transformToByteArray === 'function') return Buffer.from(await body.transformToByteArray());
  const chunks = [];
  for await (const chunk of body) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function createSessionId() {
  return crypto.randomUUID();
}

async function saveScoreClip(input, deps = {}) {
  const slot = validateSlot(input);
  const ext = String(input.ext || '').trim().toLowerCase();
  if (!ALLOWED_EXTS.has(ext)) throw storageError(415, 'Unsupported clip extension');
  if (!Buffer.isBuffer(input.buffer) || !input.buffer.length) throw storageError(400, 'Empty clip audio');
  const s3 = deps.s3 || defaultS3();
  const bucket = resolveBucket(deps.bucket);
  const slotPrefix = `${SCORE_CLIP_PREFIX}${slot.sessionId}/${slot.speaker}/${slot.pass}/line-${slot.padded}.`;
  const audioKey = `${slotPrefix}${ext}`;
  const metaKey = `${slotPrefix}json`;
  const existing = await listKeysUnder(slotPrefix, { s3, bucket });
  const staleKeys = existing.map((o) => o.Key).filter((k) => k !== audioKey && k !== metaKey);
  const now = deps.now instanceof Date ? deps.now : new Date();
  const meta = {
    sessionId: slot.sessionId,
    speaker: slot.speaker,
    pass: slot.pass,
    lineNumber: slot.lineNumber,
    audioKey,
    ext,
    mimeType: String(input.mimeType || 'audio/webm'),
    bytes: input.buffer.length,
    durationSeconds: Number.isFinite(Number(input.durationSeconds)) ? Number(Number(input.durationSeconds).toFixed(2)) : null,
    captureMeta: input.captureMeta && typeof input.captureMeta === 'object' ? input.captureMeta : null,
    recordedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + RETENTION_DAYS * 86400000).toISOString(),
  };
  await s3.send(new PutObjectCommand({
    Bucket: bucket, Key: audioKey, Body: input.buffer, ContentType: meta.mimeType,
    CacheControl: 'no-store', ServerSideEncryption: 'AES256',
  }));
  await s3.send(new PutObjectCommand({
    Bucket: bucket, Key: metaKey, Body: Buffer.from(JSON.stringify(meta)), ContentType: 'application/json',
    CacheControl: 'no-store', ServerSideEncryption: 'AES256',
  }));
  if (staleKeys.length) await deleteKeyList(staleKeys, { s3, bucket });
  return meta;
}

async function listSessionClips(sessionId, deps = {}) {
  const sid = validateSessionId(sessionId);
  const s3 = deps.s3 || defaultS3();
  const bucket = resolveBucket(deps.bucket);
  const items = await listKeysUnder(`${SCORE_CLIP_PREFIX}${sid}/`, { s3, bucket });
  const metaKeys = items.map((o) => o.Key).filter((k) => k.endsWith('.json')).sort();
  const clips = [];
  for (const Key of metaKeys) {
    const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key }));
    const parsed = JSON.parse((await streamToBuffer(res.Body)).toString('utf8'));
    clips.push(parsed);
  }
  clips.sort((a, b) => a.speaker.localeCompare(b.speaker) || a.pass.localeCompare(b.pass) || a.lineNumber - b.lineNumber);
  return clips;
}

async function loadClipAudio(audioKey, deps = {}) {
  if (typeof audioKey !== 'string' || !audioKey.startsWith(SCORE_CLIP_PREFIX) || audioKey.includes('..')) {
    throw storageError(400, 'Invalid clip storage key');
  }
  const s3 = deps.s3 || defaultS3();
  const bucket = resolveBucket(deps.bucket);
  const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: audioKey }));
  return streamToBuffer(res.Body);
}

async function deleteScoreClip(input, deps = {}) {
  const slot = validateSlot(input);
  const prefix = `${SCORE_CLIP_PREFIX}${slot.sessionId}/${slot.speaker}/${slot.pass}/line-${slot.padded}.`;
  const items = await listKeysUnder(prefix, deps);
  return deleteKeyList(items.map((o) => o.Key), deps);
}

async function deleteSessionClips(sessionId, deps = {}) {
  const sid = validateSessionId(sessionId);
  const items = await listKeysUnder(`${SCORE_CLIP_PREFIX}${sid}/`, deps);
  return deleteKeyList(items.map((o) => o.Key), deps);
}

async function deleteExpiredScoreClips({ maxAgeDays = RETENTION_DAYS, now = new Date(), dryRun = false } = {}, deps = {}) {
  const cutoffMs = now.getTime() - maxAgeDays * 86400000;
  const items = await listKeysUnder(SCORE_CLIP_PREFIX, deps);
  const expired = items.filter((o) => o.LastModified && new Date(o.LastModified).getTime() <= cutoffMs).map((o) => o.Key);
  const deleted = dryRun ? 0 : await deleteKeyList(expired, deps);
  return { scanned: items.length, expiredCount: expired.length, deleted, dryRun };
}

module.exports = {
  // The S3 plumbing the 7-day pilot store shares (dictation-pilot-storage.js).
  defaultS3,
  resolveBucket,
  storageError,
  listKeysUnder,
  deleteKeyList,
  streamToBuffer,
  SCORE_CLIP_PREFIX,
  RETENTION_DAYS,
  ALLOWED_SPEAKERS,
  ALLOWED_PASSES,
  createSessionId,
  validateSessionId,
  validateSlot,
  saveScoreClip,
  listSessionClips,
  loadClipAudio,
  deleteScoreClip,
  deleteSessionClips,
  deleteExpiredScoreClips,
};
