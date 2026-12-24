/**
 * Staff photos of catalog products (products_catalog.photo_s3_key) and of equipment (equipment.photo_s3_key).
 * The office takes one in Inventory or on the Equipment page, and the
 * schedule's low-stock tiles show it. Staff only: customer pages use the in-house renders (assets/product-images).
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
async function productPhotoUrl(key) {
  if (!key) return null;
  return PhotoService.getViewUrl(key, VIEW_SECONDS).catch((err) => {
    logger.warn(`[product-photos] link not signed (code=${err.code || err.name})`);
    return null;
  });
}

// What a staff screen shows for a catalog row: the office's own photo, else our starter picture, else nothing.
const photoFor = async (product) => await productPhotoUrl(product.photo_s3_key) || productThumb(product.name);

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
  const rows = await db('products_catalog').where((active) => active.where('active', true).orWhereNull('active')).select('id', 'name', 'photo_s3_key');
  const pairs = await Promise.all(rows.map(async (row) => [row.id, await photoFor(row)]));
  return Object.fromEntries(pairs.filter(([, url]) => url));
}

async function deleteQuietly(key) {
  if (key) await PhotoService.deletePhoto(key).catch((err) => logger.warn(`[product-photos] old photo not deleted (code=${err.code || err.name})`));
}

// Saves the photo on one row of a table with a photo_s3_key; the photo it replaces is deleted.
async function setPhoto({ table, folder, missing }, id, file) {
  const item = await db(table).where({ id }).first('id');
  if (!item) throw refusal(missing, 404);
  const key = `${folder}/${item.id}/${Date.now()}.webp`;
  await PhotoService.putPhotoBuffer(key, await smallPhoto(file), 'image/webp');
  const replaced = await db.transaction(async (trx) => {
    const row = await trx(table).where({ id: item.id }).forUpdate().first('photo_s3_key');
    await trx(table).where({ id: item.id }).update({ photo_s3_key: key, updated_at: new Date() });
    return row?.photo_s3_key;
  });
  await deleteQuietly(replaced);
  return { photoUrl: await productPhotoUrl(key) };
}

const setProductPhoto = (id, file) => setPhoto({ table: 'products_catalog', folder: 'product-photos', missing: 'Product not found' }, id, file);
const setEquipmentPhoto = (id, file) => setPhoto({ table: 'equipment', folder: 'equipment-photos', missing: 'Equipment not found' }, id, file);

module.exports = { allProductPhotos, photoFor, productPhotoUrl, setEquipmentPhoto, setProductPhoto };
