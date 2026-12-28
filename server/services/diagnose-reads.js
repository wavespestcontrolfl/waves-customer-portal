'use strict';

// Every Diagnose read, for staff only (owner 2026-12-27): its photos, what it showed, what was tapped and how fast, and the owner's own
// name for it. One read on a visit stays with the visit and shows on the home's past visits (owner 2026-12-28); the others go after a
// year. Never a customer reader.
const crypto = require('crypto');
const db = require('../models/db');
const logger = require('./logger');
const PhotoService = require('./photos');
const { getEntry } = require('./species-catalog');

const PREFIX = 'diagnose-reads/';
const TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const reads = () => db('diagnose_reads');
const codeOf = (err) => err?.code || err?.name || 'Error';

// Takes a read and its photos away. A photo that would not delete keeps its row, so the hourly sweep can still find it.
async function removeRead(id, keys) {
  const results = await Promise.allSettled(keys.map((key) => PhotoService.deletePhoto(key)));
  return results.every(({ status }) => status === 'fulfilled') ? reads().where({ id }).del() : 0;
}

/** Keeps one read. A failure never loses the answer on the screen: it only goes unsaved, and the id is null. The row is written before
 *  its photos, so no photo is ever in storage without a row that names it. */
async function saveRead({ technicianId, visitId, line, photos, result }) {
  const files = photos.map((photo) => ({ ...photo, key: `${PREFIX}${crypto.randomUUID()}.${TYPES[photo.mimeType]}` }));
  const keys = files.map(({ key }) => key);
  let id = null;
  try {
    [{ id }] = await reads().insert({
      technician_id: technicianId, scheduled_service_id: visitId, line: line || null, photo_keys: JSON.stringify(keys),
      shows: result.shows, shown: JSON.stringify(result.rows.map(({ slug, answer }) => ({ slug, answer: answer.answer }))), opened: result.open,
    }).returning('id');
    for (const { key, data, mimeType } of files) await PhotoService.putPhotoBuffer(key, Buffer.from(data, 'base64'), mimeType);
    return id;
  } catch (err) {
    logger.warn(`[diagnose-reads] not saved: ${codeOf(err)}`);
    if (id) await removeRead(id, keys).catch((gone) => logger.warn(`[diagnose-reads] not taken back: ${codeOf(gone)}`));
    return null;
  }
}

/** What the person did with their own read: the row they opened ('not-sure' too) and after how long, `used`, the rows whose
 *  Use is on in Diagnose (what went down is the visit's own record), and `ownerSlug`, the name the owner saved for it, which opening another row never changes. */
async function noteRead({ id, technicianId, tapped, seconds, used, ownerSlug }) {
  const own = reads().where({ id, technician_id: technicianId });
  const kept = Array.isArray(used) ? await own.clone().first('shown') : null;
  const time = Number(seconds);
  const change = {
    ...(tapped && { tapped: String(tapped).slice(0, 80) }),
    ...(tapped && time >= 0 && { seconds_to_tap: Math.min(Math.round(time * 10) / 10, 9999) }),
    ...(kept && { shown: JSON.stringify(kept.shown.map((one) => ({ ...one, used: used.includes(one.slug) }))) }),
    ...(ownerSlug && { owner_slug: String(ownerSlug).slice(0, 80) }),
  };
  if (!Object.keys(change).length) return false;
  return (await own.update(change)) === 1;
}

// ── The owner's list ──

// The owner's answers that are not a name on the read: nothing was wrong, or it was something the read did not list.
const OTHER_ANSWERS = ['nothing', 'other'];
const SECTIONS = ['Pest', 'Lawn', 'Tree & Shrub'];
const SECTION_OF_LINE = { lawn: 'Lawn', tree_shrub: 'Tree & Shrub' };
// A read made off a visit has no service, so the first name on it says which.
function sectionOf({ line, shown }) {
  if (line) return SECTION_OF_LINE[line] || 'Pest';
  const kind = getEntry(shown[0]?.slug)?.site_category || '';
  if (/^lawn/i.test(kind)) return 'Lawn';
  return /plant|palm/i.test(kind) ? 'Tree & Shrub' : 'Pest';
}

/** Whether a read was right, by the owner's name for it: it was on the list, nothing else opened by itself, and no other name's product
 *  was put on the visit. Which names were only looked at says nothing. Null until he names it. */
function wasRight({ shows, shown, opened, owner_slug: owner }) {
  if (!owner || owner === 'not-sure') return null;
  if (shows === 'nothing_wrong') return owner === 'nothing';
  return shown.some(({ slug }) => slug === owner) && (!opened || opened === owner) && shown.every(({ slug, used }) => !used || slug === owner);
}

const nameOf = (slug) => getEntry(slug)?.common_name || slug;
async function readCard(row) {
  const photos = await Promise.all(row.photo_keys.map(async (key, i) => ({ id: `${row.id}-${i}`, photoUrl: await PhotoService.getViewUrl(key, 3600) })));
  return { id: row.id, by: row.by, at: row.created_at, photos, names: row.shown.map(({ slug, used }) => ({ slug, name: nameOf(slug), used: used === true, opened: slug === row.opened })), answer: row.owner_slug, right: wasRight(row) };
}

/** Every read by service for the owner: how many he named and how many of those were right, and the newest `limit` of each, the ones
 *  still to name first. A photo that could not be read teaches nothing, so it is left out, and so is
 *  a read whose photos were not kept, unless he named it on the spot. */
async function readsForOwner({ limit = 40 } = {}) {
  const all = await reads().leftJoin('technicians', 'technicians.id', 'diagnose_reads.technician_id').whereIn('shows', ['problem', 'nothing_wrong'])
    .orderBy('diagnose_reads.created_at', 'desc').select('diagnose_reads.*', 'technicians.name as by');
  const rows = all.filter((row) => row.photo_keys.length || wasRight(row) !== null);
  const sections = await Promise.all(SECTIONS.map(async (name) => {
    const mine = rows.filter((row) => sectionOf(row) === name);
    const [waiting, named] = [mine.filter((row) => wasRight(row) === null), mine.filter((row) => wasRight(row) !== null)];
    return { name, waiting: waiting.length, named: named.length, right: named.filter(wasRight).length, reads: await Promise.all([...waiting, ...named].slice(0, limit).map(readCard)) };
  }));
  return sections.filter(({ reads: list }) => list.length);
}

/** The owner's name for a read: one it listed, 'nothing' or 'other'. */
async function nameRead({ id, answer }) {
  const row = await reads().where({ id }).first();
  if (!row) return { statusCode: 404, error: 'Read not found' };
  if (![...row.shown.map(({ slug }) => slug), ...OTHER_ANSWERS].includes(answer)) return { statusCode: 400, error: 'Pick one of the answers.' };
  await reads().where({ id }).update({ owner_slug: answer });
  return { statusCode: 200, right: wasRight({ ...row, owner_slug: answer }) };
}

// The name a person gave it: the owner's Save, else what Use put on the visit. A row that was only opened names nothing.
function namedBy({ owner_slug: saved, shown }) {
  const slugs = saved ? [saved] : shown.filter(({ used }) => used).map(({ slug }) => slug);
  return slugs.map((slug) => getEntry(slug)?.common_name).filter(Boolean).join(' + ') || null;
}

/** What was diagnosed on each of these visits, oldest first: Map(visit id -> [{ id, name, photos }]), `name` null when nobody named it,
 *  `photos` how many there are to show. A failed read is an empty map: it never takes the visits themselves away. */
async function diagnosesByVisit(visitIds, conn = db) {
  const ids = visitIds.filter(Boolean);
  const byVisit = new Map();
  if (!ids.length) return byVisit;
  try {
    const rows = await conn('diagnose_reads').whereIn('scheduled_service_id', ids).where({ shows: 'problem' }).orderBy('created_at')
      .select('id', 'scheduled_service_id', 'photo_keys', 'shown', 'owner_slug');
    for (const row of rows) {
      const one = { id: row.id, name: namedBy(row), photos: row.photo_keys.length };
      if (one.name || one.photos) byVisit.set(row.scheduled_service_id, [...(byVisit.get(row.scheduled_service_id) || []), one]);
    }
  } catch (err) {
    logger.warn(`[diagnose-reads] visits not read: ${codeOf(err)}`);
  }
  return byVisit;
}

/** One photo of a read made on a visit: { customerId, load }, or null when there is none. The caller checks who may see that customer
 *  before it loads. */
async function visitPhoto(id, index) {
  const row = await db('diagnose_reads as r').join('scheduled_services as ss', 'ss.id', 'r.scheduled_service_id').where('r.id', id).first('r.photo_keys', 'ss.customer_id');
  const key = row?.photo_keys[index];
  return key ? { customerId: row.customer_id, load: () => PhotoService.getPhotoBuffer(key) } : null;
}

/** Photos and reads over a year old go, but for the ones on a visit. A photo that would not delete keeps its read, so the next run tries again. */
async function purgeOldReads({ limit = 200 } = {}) {
  const old = await reads().whereNull('scheduled_service_id').whereRaw("created_at < now() - interval '1 year'").orderBy('created_at').limit(limit).select('id', 'photo_keys');
  let gone = 0;
  for (const { id, photo_keys: keys } of old) gone += await removeRead(id, keys);
  if (gone) logger.info(`[diagnose-reads] removed ${gone} read(s) older than a year`);
  return gone;
}

module.exports = { diagnosesByVisit, nameRead, noteRead, purgeOldReads, readsForOwner, saveRead, visitPhoto, wasRight };
