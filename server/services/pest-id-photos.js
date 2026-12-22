'use strict';

// Pictures for the Pest ID list. A row is one picture of one Pest ID entry; every fact on the card (how to tell it, what it is
// confused with, the hand check) is the entry's own, and our protocols are linked, never copied. A technician sees a picture
// only after the owner approves it. Pictures sit in private storage, re-encoded with the location data dropped.
const { randomUUID } = require('crypto');
const db = require('../models/db');
const PhotoService = require('./photos');
const catalog = require('./species-catalog');
const { isApproved } = require('./species-catalog-approval');
const protocols = require('../config/protocols.json');
const { technicianText } = require('./knowledge/technician-categories');
const { normalizeUploadedPhoto } = require('./estimate-walkthrough-photos');

const VIEW_SECONDS = 60 * 60;
const MAX_CAPTION = 200;
const refuse = (statusCode, error) => ({ statusCode, error });
const pictures = () => db('protocol_photos').where({ active: true }).whereNotNull('photo_key');
const approvedEntry = (slug) => {
  const entry = catalog.getEntry(String(slug || ''));
  return entry && isApproved(entry) ? entry : null;
};

const protocolText = JSON.stringify(protocols).toLowerCase();
const inProtocols = (name) => new RegExp(`\\b${name.replace(/[^a-z0-9]+/g, '[^a-z0-9]+')}\\b`).test(protocolText);
// The longest of the entry's names that our protocols use, or null when they do not cover it.
function protocolTerm(entry) {
  const names = [entry.common_name, ...(entry.aliases || [])].map((name) => name.toLowerCase()).filter((name) => name.length > 4);
  return names.sort((a, b) => b.length - a.length).find(inProtocols) || null;
}

async function shape(row) {
  const entry = approvedEntry(row.subject);
  if (!entry) return null;
  return {
    id: row.id, subject: row.subject, name: entry.common_name, line: entry.service?.line || null, caption: row.description, approved: Boolean(row.approved_at),
    looksLike: entry.traits || [], confusedWith: catalog.lookAlikes(row.subject).filter((other) => other.node).map((other) => ({ subject: other.slug, name: other.node.common_name || other.node.label, difference: other.difference })),
    handCheck: technicianText(entry.tech_notes) || null, protocolTerm: protocolTerm(entry), photoUrl: await PhotoService.getViewUrl(row.photo_key, VIEW_SECONDS),
  };
}
const shapeAll = async (rows) => (await Promise.all(rows.map(shape))).filter(Boolean);

/** The approved pictures, for one service line ('lawn', 'pest', ...) or all of them. */
async function approvedPhotos(line = null) {
  const cards = await shapeAll(await pictures().whereNotNull('approved_at').orderBy('name'));
  return line ? cards.filter((card) => card.line === line) : cards;
}

/** Every picture, the ones waiting first. */
const allPhotos = async () => shapeAll(await pictures().orderByRaw('approved_at IS NOT NULL, name'));

/** What a picture can be of, and the entry a name given by Photo ID means, when it is exactly one. */
function subjects(name) {
  const node = name ? catalog.resolveName(String(name))?.node : null;
  return {
    subjects: catalog.listEntries().filter(isApproved).map((entry) => ({ value: entry.slug, label: entry.common_name, group: entry.site_category })),
    suggested: approvedEntry(node?.slug)?.slug || '',
  };
}

async function addPhoto({ body, buffer, by }) {
  const entry = approvedEntry(body.subject);
  if (!entry) return refuse(400, 'Choose what the photo shows');
  if (!buffer) return refuse(400, 'Add a photo');
  if (String(body.privacy_confirmed) !== 'true') return refuse(400, 'Confirm the photo shows no face, plate, house number, name or gate code');
  const jpeg = await normalizeUploadedPhoto(buffer);
  const key = await PhotoService.putPhotoBuffer(`pest-id-photos/${randomUUID()}.jpg`, jpeg, 'image/jpeg');
  const [saved] = await db('protocol_photos').insert({
    subject: entry.slug, name: entry.common_name, description: String(body.caption || '').trim().slice(0, MAX_CAPTION) || null,
    photo_key: key, privacy_confirmed_at: db.fn.now(), uploaded_by: by,
  }).returning('*');
  return { statusCode: 201, photo: await shape(saved) };
}

async function approvePhoto({ id, by }) {
  const done = await pictures().where({ id }).update({ approved_at: db.fn.now(), approved_by: by });
  return done ? { statusCode: 200, success: true } : refuse(404, 'Photo not found');
}

/** Off the technicians' screens first, then deleted from storage. A failed delete leaves it waiting, to try again. */
async function removePhoto({ id }) {
  const [row] = await pictures().where({ id }).update({ approved_at: null, approved_by: null }).returning('photo_key');
  if (!row) return refuse(404, 'Photo not found');
  await PhotoService.deletePhoto(row.photo_key);
  await db('protocol_photos').where({ id }).update({ active: false, photo_key: null });
  return { statusCode: 200, success: true };
}

module.exports = { approvedPhotos, allPhotos, subjects, addPhoto, approvePhoto, removePhoto };
