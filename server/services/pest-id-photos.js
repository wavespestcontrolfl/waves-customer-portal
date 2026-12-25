'use strict';

// Pictures for the Pest ID list. A row is one picture of one Pest ID entry; every fact on the card (how to tell it, what it is
// confused with, the hand check) is the entry's own, and our protocols are linked, never copied. A technician sees a picture
// only after the owner approves it. Pictures sit in private storage, re-encoded with the location data dropped.
const { randomUUID } = require('crypto');
const db = require('../models/db');
const logger = require('./logger');
const PhotoService = require('./photos');
const catalog = require('./species-catalog');
const { isApproved } = require('./species-catalog-approval');
const protocols = require('../config/protocols.json');
const { lawnProtocols } = require('./lawn-program');
const { technicianText } = require('./knowledge/technician-categories');
const { fieldChecksForSpecies } = require('./species-field-checks');
const { normalizeUploadedPhoto } = require('./estimate-walkthrough-photos');
const { etParts } = require('../utils/datetime-et');

const VIEW_SECONDS = 60 * 60;
const MAX_CAPTION = 200;
const refuse = (statusCode, error) => ({ statusCode, error });
const pictures = () => db('protocol_photos').where({ active: true }).whereNotNull('photo_key');
// A picture may also belong to a lawn how-to guide (lawn-guides.js) instead of an entry. It shows there and nowhere else.
const GUIDES = [
  { slug: 'guide:spreader', common_name: 'Using the spreader', site_category: 'How-to guide', guide: true },
  { slug: 'guide:spray', common_name: 'Spraying a lawn evenly', site_category: 'How-to guide', guide: true },
];
const approvedEntry = (slug) => {
  const guide = GUIDES.find((item) => item.slug === slug);
  if (guide) return guide;
  const entry = catalog.getEntry(String(slug || ''));
  return entry && isApproved(entry) ? entry : null;
};

// What the SOPs show of our programs, the live lawn program included.
const shownParts = ({ name, notes, safety_rules, visits }) => ({ name, notes, safety_rules, visits });
const programs = (node) => (Array.isArray(node?.visits) ? [shownParts(node)] : Object.values(node && typeof node === 'object' ? node : {}).flatMap(programs));
// Only the programs of the entry's own service: iron on a lawn is not the shrub treatment.
const LINE_PROGRAMS = {
  lawn: ['lawn'], tree_shrub: ['tree_shrub', 'palm_injection'], mosquito: ['mosquito', 'mosquito_misting'], rodent: ['rodent'], termite: ['termite'],
  pest: ['pest', 'assessment', 'cockroach', 'flea', 'bed_bug', 'bee_wasp', 'area_addon', 'field_nonchemical'],
};
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// The steps of one program, each with the link that opens its SOP. Where a step is a month, this month comes first, and the program's own
// notes count for it: its SOP shows them. In the other programs a note counts only when no step says it.
function placesIn(key, { visits, ...notes }) {
  const place = (link, text) => ({ protocol: { program: key, ...link }, text: JSON.stringify(text).replace(/\\n/g, ' ').toLowerCase() });
  const ahead = ({ month }) => (MONTHS.indexOf(month) + 13 - etParts().month) % 12;
  if (!visits.every(({ month }) => MONTHS.includes(month))) return { steps: visits.map((step) => place({ visit: step.visit }, step)), notes: place({}, notes) };
  return { steps: [...visits].sort((a, b) => ahead(a) - ahead(b)).map((step) => place({ month: step.month }, [step, notes])) };
}
function protocolPlaces() {
  const all = { ...protocols, lawn: lawnProtocols() };
  return Object.fromEntries(Object.entries(LINE_PROGRAMS)
    .map(([line, keys]) => [line, keys.flatMap((key) => programs(all[key]).map((program) => placesIn(key, program)))]));
}
// The longest of the entry's names that our protocols use, and where. Null when they do not cover it.
function inProtocols(entry, places) {
  // An entry of no service (palm diseases, wildlife) is looked up in every program.
  const own = places[entry.service?.line] ?? Object.values(places).flat();
  const texts = [...own.flatMap(({ steps }) => steps), ...own.flatMap(({ notes }) => notes || [])];
  const names = [entry.common_name, ...(entry.aliases || [])].map((name) => name.toLowerCase()).filter((name) => name.length > 4);
  for (const name of names.sort((a, b) => b.length - a.length)) {
    const word = new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
    const place = texts.find(({ text }) => word.test(text));
    if (place) return { protocolTerm: name, protocol: place.protocol };
  }
  return { protocolTerm: null, protocol: null };
}

// One picture that cannot be read costs that picture, never the page around it.
const viewUrl = (row) => PhotoService.getViewUrl(row.photo_key, VIEW_SECONDS).catch((err) => {
  logger.warn(`[pest-id-photos] picture ${row.id} not readable: ${err.message}`);
  return null;
});

async function shape(row, places = protocolPlaces()) {
  const entry = approvedEntry(row.subject);
  if (!entry) return null;
  const checks = fieldChecksForSpecies(row.subject).join(' ');
  const notes = technicianText(entry.tech_notes) || null;
  return {
    id: row.id, subject: row.subject, name: entry.common_name, line: entry.service?.line || null, caption: row.description, approved: Boolean(row.approved_at),
    looksLike: entry.traits || [], confusedWith: catalog.lookAlikes(row.subject).filter((other) => other.node).map((other) => ({ subject: other.slug, name: other.node.common_name || other.node.label, difference: other.difference })),
    handCheck: checks || notes, fieldNotes: checks ? notes : null, ...inProtocols(entry, places), photoUrl: await viewUrl(row),
  };
}
const shapeAll = async (rows, places = protocolPlaces()) => (await Promise.all(rows.map((row) => shape(row, places)))).filter(Boolean);

const approvedCards = async () => (await shapeAll(await pictures().whereNotNull('approved_at').orderBy('name'))).filter((card) => card.photoUrl);
const isGuide = (card) => card.subject.startsWith('guide:');

/** The approved pictures, for one service line ('lawn', 'pest', ...) or all of them. */
async function approvedPhotos(line = null) {
  const cards = await approvedCards();
  // A look-alike is often another line's, or needs no treatment at all, so its picture is attached before the line filter.
  const pictureOf = (subject) => { const { photoUrl, caption } = cards.find((card) => card.subject === subject) || {}; return { photoUrl, caption }; };
  return cards.filter((card) => !isGuide(card) && (!line || card.line === line))
    .map((card) => ({ ...card, confusedWith: card.confusedWith.map((other) => ({ ...other, ...pictureOf(other.subject) })) }));
}

/** The approved pictures of one how-to guide. */
const guidePhotos = async (subject) => (await approvedCards()).filter((card) => card.subject === subject);

/** The approved pictures of one entry. */
const approvedPhotosOf = async (subject) => (await shapeAll(await pictures().where({ subject }).whereNotNull('approved_at').orderBy('name'))).filter((card) => card.photoUrl);

/** Every picture, the ones waiting first. */
const allPhotos = async () => shapeAll(await pictures().orderByRaw('approved_at IS NOT NULL, name'));

/** What a picture can be of, and the entry a name given by Photo ID means, when it is exactly one. */
function subjects(name) {
  const node = name ? catalog.resolveName(String(name))?.node : null;
  return {
    subjects: [...GUIDES, ...catalog.listEntries().filter(isApproved)].map((entry) => ({ value: entry.slug, label: entry.common_name, group: entry.site_category })),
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
  }).returning('*').catch(async (err) => {
    // No row means nobody could ever remove the picture, so it goes now.
    await PhotoService.deletePhoto(key).catch(() => logger.warn('[pest-id-photos] a picture with no record was left in storage'));
    throw err;
  });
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
  await db('protocol_photos').where({ id }).update({ active: false, photo_key: null, approved_at: null, approved_by: null }); // also undoes an approval made meanwhile
  return { statusCode: 200, success: true };
}

module.exports = { approvedPhotos, approvedPhotosOf, guidePhotos, allPhotos, subjects, addPhoto, approvePhoto, removePhoto };
