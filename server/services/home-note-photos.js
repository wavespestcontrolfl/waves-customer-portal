/**
 * Photos beside "About this home" (owner 2026-12-22). Staff only, under the same rules as the note itself:
 * this file is the ONLY reader and writer of home_note_photos, and no customer payload, report, token page or model call
 * gets a photo or its link. A photo can show a keypad or a gate code and cannot be redacted, so a caller that must redact
 * the note's text leaves the photos out entirely.
 */
const { randomUUID } = require('crypto');
const sharp = require('sharp');
const db = require('../models/db');
const config = require('../config');
const PhotoService = require('./photos');
const logger = require('./logger');
const { recordAuditEvent } = require('./audit-log');

const MAX_PHOTOS = 12;
const MAX_BYTES = 10 * 1024 * 1024;
const LINK_SECONDS = 60 * 60;

const refusal = (status, error, code) => ({ status, error, code });
const isUuid = (id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(id));

async function listPhotos(customerId, conn = db) {
  const rows = await conn('home_note_photos').where({ customer_id: customerId }).orderBy('created_at').orderBy('id').select('id', 's3_key');
  return Promise.all(rows.map(async (row) => ({ id: row.id, url: await PhotoService.getViewUrl(row.s3_key, LINK_SECONDS) })));
}

// The home-note answer with its photos. No customer, no photo storage or a failed read: the answer as it was, so the note
// still shows and the screen offers no photos.
async function withPhotos(out, { conn = db } = {}) {
  if (!out?.customerId || !config.s3?.bucket) return out;
  try {
    return { ...out, photos: await listPhotos(out.customerId, conn) };
  } catch (err) {
    logger.warn(`[home-note-photos] list failed (${err?.code || err?.name || 'unknown'})`);
    return out;
  }
}

const audit = (trx, action, photoId, customerId, actor) => recordAuditEvent({
  trx,
  critical: true,
  actor_type: actor.type,
  actor_id: actor.id || null,
  action,
  resource_type: 'home_note_photos',
  resource_id: photoId,
  metadata: { customer_id: customerId },
  ip_address: actor.ip || null,
  user_agent: actor.userAgent || null,
});

// services/photo-orphan-reclaim.js deletes the stored object from this note, and retries it.
const queueObjectDeletion = (conn, key) => conn('activity_log').insert({
  action: 'project_photo_delete_orphaned', description: 'Home photo storage object pending deletion', metadata: { s3_key: key },
});

// The upload as a clean JPEG: turned upright, at most 1600px, and with the phone's location data dropped. null = not an image.
async function toJpeg(data) {
  const bytes = typeof data === 'string' ? Buffer.from(data, 'base64') : Buffer.alloc(0);
  if (!bytes.length || bytes.length > MAX_BYTES) return null;
  try {
    return await sharp(bytes, { limitInputPixels: 50_000_000 }).rotate()
      .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer();
  } catch {
    return null;
  }
}

/**
 * Add one photo. `authorize(work)` runs `work(trx, row)` inside the caller's own checked transaction (`row` = { customer_id }),
 * or answers its refusal without calling it. It runs twice: before the upload, so a refused caller stores nothing, and again
 * with the insert, so a visit reassigned or a customer merged during the upload takes no photo.
 */
async function addPhoto({ data, expectedCustomerId, actor }, authorize) {
  if (!config.s3?.bucket) return refusal(503, 'Photo storage is not set up.', 'storage_not_configured');
  const check = async (trx, row) => {
    if (!row.customer_id) return refusal(422, 'This visit has no customer, so there is no home to add a photo to.', 'no_customer');
    if (String(expectedCustomerId || '') !== String(row.customer_id)) {
      return refusal(409, 'This visit now belongs to another customer. Reload it.', 'customer_changed');
    }
    const live = await trx('customers').where({ id: row.customer_id }).whereNull('deleted_at').forShare().first('id');
    if (!live) return refusal(404, 'Customer not found', 'not_found');
    // One upload counts at a time for a home. Not a stronger lock on the customer row: callers already share that one, so two would deadlock.
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`home_note_photos:${row.customer_id}`]);
    const { count } = await trx('home_note_photos').where({ customer_id: row.customer_id }).count('* as count').first();
    return Number(count) < MAX_PHOTOS ? { status: 200 } : refusal(409, `A home can have ${MAX_PHOTOS} photos. Remove one first.`, 'too_many_photos');
  };
  const allowed = await authorize(check);
  if (allowed.status !== 200) return allowed;
  const jpeg = await toJpeg(data);
  if (!jpeg) return refusal(400, 'That photo could not be read. Try another one.', 'bad_photo');
  const key = `${config.s3.photoPrefix || ''}home-notes/${randomUUID()}.jpg`;
  let out = null;
  try {
    await PhotoService.putPhotoBuffer(key, jpeg);
    out = await authorize(async (trx, row) => {
      const still = await check(trx, row);
      if (still.status !== 200) return still;
      const [{ id }] = await trx('home_note_photos').insert({
        customer_id: row.customer_id, s3_key: key, added_by_type: actor.type, added_by_id: actor.id || null,
      }).returning('id');
      await audit(trx, 'home_note_photo.create', id, row.customer_id, actor);
      return { status: 200, photos: await listPhotos(row.customer_id, trx) };
    });
    return out;
  } finally {
    // Refused or failed after the upload: the object has no row, so it goes too.
    if (out?.status !== 200) await PhotoService.deletePhoto(key).catch(() => queueObjectDeletion(db, key))
      .catch((err) => logger.warn(`[home-note-photos] clean-up not queued (${err?.code || err?.name || 'unknown'})`));
  }
}

async function removePhoto({ photoId, actor }, authorize) {
  if (!isUuid(photoId)) return refusal(404, 'Photo not found', 'not_found');
  return authorize(async (trx, row) => {
    const photo = row.customer_id && await trx('home_note_photos').where({ id: photoId, customer_id: row.customer_id }).forUpdate().first('id', 's3_key');
    if (!photo) return refusal(404, 'Photo not found', 'not_found');
    await trx('home_note_photos').where({ id: photo.id }).del();
    await queueObjectDeletion(trx, photo.s3_key);
    await audit(trx, 'home_note_photo.delete', photo.id, row.customer_id, actor);
    return { status: 200, photos: await listPhotos(row.customer_id, trx) };
  });
}

module.exports = { MAX_PHOTOS, withPhotos, addPhoto, removePhoto };
