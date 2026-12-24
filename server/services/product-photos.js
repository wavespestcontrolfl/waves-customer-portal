/**
 * Pictures for staff screens. A product shows its stock picture (product-thumbs.js) and nothing else (owner 2026-12-24: "stock
 * images for everything"); photos once uploaded to products_catalog.photo_s3_key stay stored and unread. Equipment shows the photo
 * the office took (equipment.photo_s3_key), else its stock picture. Customer pages use the in-house renders (assets/product-images).
 */
const sharp = require('sharp');
const db = require('../models/db');
const logger = require('./logger');
const PhotoService = require('./photos');
const { productThumb } = require('./product-thumbs');
const { validateStaffPhotoUpload } = require('../utils/staff-upload-validation');

const MAX_PX = 480;
const MAX_INPUT_PIXELS = 60_000_000;
// As long as a schedule may stay open on a phone.
const VIEW_SECONDS = 24 * 60 * 60;

const refusal = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

// A signed link for a staff reader, or null: a picture never holds up the screen it is on.
async function signedPhotoUrl(key) {
  if (!key) return null;
  return PhotoService.getViewUrl(key, VIEW_SECONDS).catch((err) => {
    logger.warn(`[product-photos] link not signed (code=${err.code || err.name})`);
    return null;
  });
}

// What a staff screen shows for a machine: the office's own photo, else our stock picture, else nothing.
const equipmentPhotoFor = async (item) => await signedPhotoUrl(item.photo_s3_key) || productThumb(item.name);

// Upright, small, and without the location a phone writes into the file.
async function smallPhoto(file) {
  const check = validateStaffPhotoUpload(file);
  if (check.error) throw refusal(check.error);
  try {
    return await sharp(file.buffer, { limitInputPixels: MAX_INPUT_PIXELS }).rotate()
      .resize(MAX_PX, MAX_PX, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 82 }).toBuffer();
  } catch {
    throw refusal('This photo could not be read. Try a JPEG or PNG.');
  }
}

// Every active product that has a picture, by id, for the screens that name products without carrying one.
async function allProductPhotos() {
  const rows = await db('products_catalog').where((active) => active.where('active', true).orWhereNull('active')).select('id', 'name');
  return Object.fromEntries(rows.map((row) => [row.id, productThumb(row.name)]).filter(([, url]) => url));
}

async function deleteQuietly(key) {
  if (key) await PhotoService.deletePhoto(key).catch((err) => logger.warn(`[product-photos] old photo not deleted (code=${err.code || err.name})`));
}

// Saves the office's photo of one piece of equipment; the photo it replaces is deleted.
async function setEquipmentPhoto(id, file) {
  const item = await db('equipment').where({ id }).first('id');
  if (!item) throw refusal('Equipment not found', 404);
  const key = `equipment-photos/${item.id}/${Date.now()}.webp`;
  await PhotoService.putPhotoBuffer(key, await smallPhoto(file), 'image/webp');
  const replaced = await db.transaction(async (trx) => {
    const row = await trx('equipment').where({ id: item.id }).forUpdate().first('photo_s3_key');
    await trx('equipment').where({ id: item.id }).update({ photo_s3_key: key, updated_at: new Date() });
    return row?.photo_s3_key;
  });
  await deleteQuietly(replaced);
  return { photoUrl: await signedPhotoUrl(key) };
}

module.exports = { allProductPhotos, equipmentPhotoFor, setEquipmentPhoto, signedPhotoUrl };
