/**
 * Every active product's stock picture (product-thumbs.js), by id. Nobody's uploaded photo is shown, for a product or for
 * equipment (owner 2026-12-24); photos once saved under photo_s3_key stay stored and unread.
 */
const db = require('../models/db');
const { productThumb } = require('./product-thumbs');

// For the screens that name products without carrying a picture.
async function allProductPhotos() {
  const rows = await db('products_catalog').where((active) => active.where('active', true).orWhereNull('active')).select('id', 'name');
  return Object.fromEntries(rows.map((row) => [row.id, productThumb(row.name)]).filter(([, url]) => url));
}

module.exports = { allProductPhotos };
