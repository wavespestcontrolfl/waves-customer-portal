'use strict';
// The clip a technician adds on Complete service for a social video (GATE_SOCIAL_VIDEOS).
// The phone sends it to us and we pass it on to private storage: the portal's pages may not
// send to storage themselves (the content security policy). A clip never holds up finishing the visit.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const db = require('../../models/db');
const config = require('../../config');
const logger = require('../logger');
const { runEdits } = require('./edit');

const EXTENSIONS = { 'video/mp4': 'mp4', 'video/quicktime': 'mov' };
const MAX_BYTES = 100 * 1024 * 1024;
const LINK_SECONDS = 60 * 60;
// Once posting has started the clip is no longer the technician's to take off.
const REMOVABLE = ['queued', 'editing', 'held', 'ready', 'failed'];

const s3 = new S3Client({
  region: config.s3?.region,
  credentials: config.s3?.accessKeyId
    ? { accessKeyId: config.s3.accessKeyId, secretAccessKey: config.s3.secretAccessKey }
    : undefined,
});
const at = (key) => ({ Bucket: config.s3.bucket, Key: key });

class ClipError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function deleteObject(key) {
  try {
    await s3.send(new DeleteObjectCommand(at(key)));
  } catch (err) {
    logger.warn(`[social-videos] storage delete failed for ${key}: ${err.message}`);
  }
}

async function clipForVisit(visitId, knex = db) {
  const row = await knex('social_videos').where({ scheduled_service_id: visitId })
    .whereNot({ status: 'rejected' }).first('id', 'status', 'clip_key');
  if (!row) return null;
  const url = await getSignedUrl(s3, new GetObjectCommand(at(row.clip_key)), { expiresIn: LINK_SECONDS });
  return { id: row.id, url, removable: REMOVABLE.includes(row.status) };
}

function checkClip({ contentType, bytes }) {
  if (!EXTENSIONS[contentType]) throw new ClipError(415, 'Pick an MP4 or MOV video.');
  if (!(bytes > 0)) throw new ClipError(400, 'That video is empty.');
  if (bytes > MAX_BYTES) throw new ClipError(413, 'That video is too large. Pick one under a minute.');
  if (!config.s3?.bucket) throw new ClipError(503, 'Video storage is not set up.');
}

// Through a file, never straight on: a phone that drops off mid-upload breaks the request, and the storage client
// lets that error out unhandled, which ends the process.
async function store({ key, contentType, bytes, body }) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'social-clip-'));
  try {
    const file = path.join(dir, 'clip');
    await pipeline(body, fs.createWriteStream(file));
    await s3.send(new PutObjectCommand({ ...at(key), Body: fs.createReadStream(file), ContentLength: bytes, ContentType: contentType }));
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

// `body` is the request itself.
async function addClip({ visitId, technicianId, contentType, bytes, body }, knex = db) {
  checkClip({ contentType, bytes });
  if (await clipForVisit(visitId, knex)) throw new ClipError(409, 'This visit already has a clip.');
  const key = `social-clips/${visitId}/${crypto.randomBytes(16).toString('hex')}.${EXTENSIONS[contentType]}`;
  await store({ key, contentType, bytes, body });
  try {
    const [row] = await knex('social_videos')
      .insert({ scheduled_service_id: visitId, technician_id: technicianId || null, clip_key: key, content_type: contentType, bytes })
      .onConflict(knex.raw("(scheduled_service_id) WHERE status <> 'rejected'")).ignore()
      .returning('id');
    if (!row) throw new ClipError(409, 'This visit already has a clip.');
  } catch (err) {
    await deleteObject(key);
    throw err;
  }
  runEdits(knex);
  return clipForVisit(visitId, knex);
}

async function removeClip({ visitId, id }, knex = db) {
  const [row] = await knex('social_videos').where({ id, scheduled_service_id: visitId }).whereIn('status', REMOVABLE)
    .del().returning(['clip_key', 'cut_key', 'video_key', 'poster_key']);
  if (row) {
    await Promise.all(Object.values(row).filter(Boolean).map(deleteObject));
    return;
  }
  const kept = await knex('social_videos').where({ id, scheduled_service_id: visitId }).whereNot({ status: 'rejected' }).first('id');
  if (kept) throw new ClipError(409, 'This video is already posting.');
}

module.exports = { ClipError, addClip, clipForVisit, removeClip, checkClip, MAX_BYTES };
