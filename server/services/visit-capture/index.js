'use strict';
// A visit's video or photos, read by AI for the Complete service form (GATE_VISIT_CAPTURE).
//
// A video is kept in private storage and read in the background, one at a time on a server; the open sheet asks for the
// answer. One whose server died (a deploy) is taken up again when the sheet next asks, once. Photos are read while the
// sheet waits. Nothing here writes to the visit: the answer fills the form, and the technician finishes it.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const { pipeline } = require('node:stream/promises');
const db = require('../../models/db');
const config = require('../../config');
const logger = require('../logger');
const { resolveRestrictionCounty } = require('../../config/irrigation-restrictions');
const { dateOnlyString } = require('../../utils/date-only');
const { downloadTo, uploadFrom, deleteObject } = require('../service-report/recap-transcode');
const { loadPriorVisits } = require('../service-report/report-copy-context');
const { photoBehind, saveStationPhoto } = require('../station-map-photo');
const { countyMapPhoto } = require('../station-placement-read');
const { HOME_LAT, HOME_LNG } = require('../station-plan');
const PhotoService = require('../photos');
const budget = require('./budget');
const media = require('./media');
const { readPictures } = require('./read');
const { workOf } = require('./work');

const TABLE = 'visit_captures';
const EXTENSIONS = { 'video/mp4': 'mp4', 'video/quicktime': 'mov' };
const MAX_BYTES = 500 * 1024 * 1024;
const MAX_PHOTOS = 10;
const MAX_PHOTO_CHARS = 3 * 1024 * 1024;
const MAX_ATTEMPTS = 2;
const STALE = '6 minutes';
const CAPTURE_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
// The month's stop answers 409, not 429: the staff request helper resends a 429 and replaces its message.
const PROBLEMS = {
  month_cap: 'This month’s limit for AI reading is used up. Fill in the form by hand.',
  no_price: 'AI reading is not set up yet. Fill in the form by hand.',
  no_answer: 'The pictures could not be read. Fill in the form by hand.',
};

class CaptureError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function workFor(name, { video }) {
  const work = workOf(name);
  if (!work || (video && !work.video)) throw new CaptureError(400, 'This visit has no video.');
  return work;
}

// ── What the read needs to know about the home ────────────────────────────

const homeOf = (visitId) => db('scheduled_services as ss').join('customers as c', 'c.id', 'ss.customer_id').where('ss.id', visitId)
  .first('ss.customer_id', 'ss.scheduled_date', 'ss.service_type', 'ss.service_address_city', db.raw('COALESCE(ss.service_address_zip, c.zip) as zip'),
    db.raw(`${HOME_LAT} as lat`), db.raw(`${HOME_LNG} as lng`));

// The county's photo of the home, for pins: null where none can be placed. A home with pins already keeps the picture they are on.
async function aerialOf(home, work) {
  if (!work.program || home.lat == null || home.lng == null) return null;
  if (await db('termite_stations').where({ customer_id: home.customer_id, program: work.program, is_active: true }).first('id')) return null;
  try {
    const county = resolveRestrictionCounty({ zip: home.zip, city: home.service_address_city });
    const photo = await countyMapPhoto({ lat: Number(home.lat), lng: Number(home.lng), county });
    if (!photo) return null;
    await saveStationPhoto(photo.name, photo.buffer);
    return photo;
  } catch (err) {
    logger.warn(`[visit-capture] no county photo: ${err.message}`);
    return null;
  }
}

async function pastOf(home) {
  const visits = await loadPriorVisits({
    customerId: home.customer_id, serviceLine: null, serviceType: home.service_type, beforeDate: dateOnlyString(home.scheduled_date), knex: db, limit: 3, excludeAutoNoActivity: true,
  });
  return visits.flatMap((visit) => visit.findings.map((finding) => `${dateOnlyString(visit.serviceDate)}: ${finding.title}`)).slice(0, 12);
}

// ── One read ──────────────────────────────────────────────────────────────

const framesIn = (result) => [...new Set([...result.places, ...result.pictures].map((one) => one.frame))];
const keepStills = (row, frames, fileOf) => Promise.all(frames.map((frame) => uploadFrom(stillKey(row.id, frame), fileOf(frame), 'image/jpeg')));
const stillKey = (id, frame) => `visit-captures/${id}/still-${frame}.jpg`;

/** The answer's `result` for the row. `spoken` lines and `pictures` (base64) are what was filmed or taken. */
async function readFor(row, { pictures, spoken }) {
  const work = workOf(row.work);
  const home = await homeOf(row.scheduled_service_id);
  const [aerial, past] = await Promise.all([aerialOf(home, work), pastOf(home)]);
  const read = await readPictures({ id: row.id, work, pictures, spoken, past, aerial: aerial && (await media.forReading(aerial.buffer)) });
  await db(TABLE).where({ id: row.id }).update({ cost_cents: db.raw('cost_cents + ?', [read.spent - read.booked]) });
  if (read.problem) throw new CaptureError({ month_cap: 409, no_price: 503 }[read.problem] || 502, PROBLEMS[read.problem]);
  return { ...read.result, photo: aerial && read.result.places.some((place) => place.pin) ? aerial.name : null };
}

async function readVideo(row, dir) {
  const video = path.join(dir, 'video');
  await downloadTo(row.video_key, video);
  const frames = await media.framesOf(video, dir);
  if (!frames.length) throw new CaptureError(422, 'That video has no picture in it.');
  if (!(await budget.book(row.id, budget.SOUND_CENTS))) throw new CaptureError(409, PROBLEMS.month_cap);
  const { words, heard } = await media.wordsOf(video, dir);
  const pictures = [];
  for (const frame of frames) pictures.push(await media.forReading(frame.file));
  const result = await readFor(row, { pictures, spoken: media.spokenLines(frames, words) });
  await keepStills(row, framesIn(result), (number) => frames[number - 1].file);
  return { ...result, heard };
}

const finish = (row, change) => db(TABLE).where({ id: row.id, status: 'reading', attempts: row.attempts }).update({ ...change, updated_at: db.fn.now() });

async function readOne(row) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'visit-capture-'));
  try {
    await finish(row, { status: 'ready', result: JSON.stringify(await readVideo(row, dir)) });
  } catch (err) {
    if (!(err instanceof CaptureError)) logger.error(`[visit-capture] read of ${row.id} failed: ${err.message}`);
    await finish(row, { status: 'failed', problem: err instanceof CaptureError ? err.message : PROBLEMS.no_answer });
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

async function claim(id) {
  const { rows: [row] } = await db.raw(`
    UPDATE visit_captures SET status = 'reading', attempts = attempts + 1, updated_at = now()
    WHERE id = ? AND attempts < ? AND (status = 'waiting' OR (status = 'reading' AND updated_at < now() - ?::interval)) RETURNING *`, [id, MAX_ATTEMPTS, STALE]);
  return row;
}

let line = Promise.resolve();
/** Reads the video once its turn comes. Safe to ask for twice: only one claim wins. */
function startRead(id) {
  line = line.then(async () => {
    const row = await claim(id);
    if (row) await readOne(row);
  }).catch((err) => logger.error(`[visit-capture] ${id}: ${err.message}`));
  return line;
}

// ── What the sheet asks for ───────────────────────────────────────────────

function checkVideo({ contentType, bytes }) {
  if (!EXTENSIONS[contentType]) throw new CaptureError(415, 'Pick an MP4 or MOV video.');
  if (!(bytes > 0)) throw new CaptureError(400, 'That video is empty.');
  if (bytes > MAX_BYTES) throw new CaptureError(413, 'That video is too large. Film a shorter one.');
  if (!config.s3?.bucket) throw new CaptureError(503, 'Video storage is not set up.');
}

// Through a file, never straight on: a phone that drops off mid-upload would otherwise end the process (social-videos/clips.js).
async function store({ key, contentType, body }) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'visit-video-'));
  try {
    const file = path.join(dir, 'video');
    await pipeline(body, fs.createWriteStream(file));
    await uploadFrom(key, file, contentType);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

/** Keeps the video (`body` is the request itself) and starts its read. */
async function addVideo({ visitId, technicianId, workName, contentType, bytes, body }) {
  workFor(workName, { video: true });
  checkVideo({ contentType, bytes });
  const id = crypto.randomUUID();
  const key = `visit-captures/${id}/video.${EXTENSIONS[contentType]}`;
  await store({ key, contentType, body });
  try {
    await db(TABLE).insert({ id, scheduled_service_id: visitId, technician_id: technicianId || null, work: workName, video_key: key, content_type: contentType, bytes });
  } catch (err) {
    await deleteObject(key).catch(() => {});
    throw err;
  }
  void startRead(id);
  return { id, status: 'waiting' };
}

async function decoded(photo) {
  const [, data] = /^data:image\/[a-z+]+;base64,([A-Za-z0-9+/=]+)$/.exec(typeof photo === 'string' && photo.length <= MAX_PHOTO_CHARS ? photo : '') || [];
  try {
    const buffer = Buffer.from(data, 'base64');
    await sharp(buffer).metadata();
    return await media.forReading(buffer);
  } catch {
    throw new CaptureError(400, 'One of those photos could not be read.');
  }
}

// The picture of each place, for its card on the next visit (offerFor).
async function keepPlacePhotos(row, result, pictures) {
  const frames = [...new Set(result.places.map((place) => place.frame))];
  if (!frames.length) return;
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'visit-places-'));
  try {
    const fileOf = (frame) => path.join(dir, `${frame}.jpg`);
    await Promise.all(frames.map((frame) => fs.promises.writeFile(fileOf(frame), pictures[frame - 1], 'base64')));
    await keepStills(row, frames, fileOf);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

/** Reads photos the technician just took. The sheet keeps the photos: `frame` in the answer counts them from 1. */
async function readPhotos({ visitId, technicianId, workName, photos }) {
  workFor(workName, { video: false });
  if (!Array.isArray(photos) || !photos.length || photos.length > MAX_PHOTOS) throw new CaptureError(400, `Pick 1 to ${MAX_PHOTOS} photos.`);
  const pictures = await Promise.all(photos.map(decoded));
  const [row] = await db(TABLE).insert({ scheduled_service_id: visitId, technician_id: technicianId || null, work: workName, status: 'reading', attempts: 1 }).returning('*');
  try {
    const result = await readFor(row, { pictures, spoken: [] });
    await keepPlacePhotos(row, result, pictures);
    await finish(row, { status: 'ready', result: JSON.stringify(result) });
    return withPictures({ ...row, status: 'ready', result });
  } catch (err) {
    await finish(row, { status: 'failed', problem: err instanceof CaptureError ? err.message : PROBLEMS.no_answer });
    throw err;
  }
}

async function stillOf(id, frame) {
  const file = path.join(os.tmpdir(), `visit-still-${crypto.randomUUID()}`);
  try {
    await downloadTo(stillKey(id, frame), file);
    return [frame, `data:image/jpeg;base64,${await fs.promises.readFile(file, 'base64')}`];
  } finally {
    await fs.promises.rm(file, { force: true });
  }
}

// The row as the sheet gets it: with the map picture its pins stand on and, for a video, the pictures kept from it.
async function withPictures(row) {
  const { id, status, problem, result } = row;
  if (status !== 'ready') return { id, status, problem: problem || null };
  const frames = row.video_key ? framesIn(result) : [];
  const [stills, map] = await Promise.all([Promise.all(frames.map((frame) => stillOf(id, frame))), result.photo ? photoBehind([{ ref: { photo: result.photo } }]) : null]);
  const { photo: _photo, ...found } = result;
  return { id, status, ...found, map, stills: Object.fromEntries(stills) };
}

/** Notes which saved station each place found on this visit became. `stations` are the entries the map save took, `idOf` their ids by position. */
async function keepStations({ visitId, stations, idOf }) {
  const found = stations.map(({ from }, i) => ({ ...from, station: idOf.get(i) })).filter(({ capture, station }) => station && CAPTURE_ID.test(capture));
  for (const row of await db(TABLE).whereIn('id', found.map(({ capture }) => capture)).where({ scheduled_service_id: visitId, status: 'ready' }).select('id', 'result')) {
    const stationOf = new Map(found.filter(({ capture }) => capture === row.id).map(({ place, station }) => [place, station]));
    const places = row.result.places.map((place, i) => (stationOf.has(i) ? { ...place, station: stationOf.get(i) } : place));
    await db(TABLE).where({ id: row.id }).update({ result: JSON.stringify({ ...row.result, places }) });
  }
}

/** What the sheet starts with: whether this work can be filmed, and the picture of each station on record, by its id. */
async function offerFor({ visit, workName }) {
  const work = workFor(workName, { video: false });
  if (!work.program) return { video: Boolean(work.video), pictures: {} };
  const reads = await db(`${TABLE} as vc`).join('scheduled_services as ss', 'ss.id', 'vc.scheduled_service_id')
    .where({ 'ss.customer_id': visit.customer_id, 'vc.work': workName, 'vc.status': 'ready' }).orderBy('vc.created_at').select('vc.id', 'vc.result');
  const kept = reads.flatMap((read) => read.result.places.filter((place) => place.station).map((place) => [place.station, stillKey(read.id, place.frame)]));
  const pictures = await Promise.all(kept.map(async ([station, key]) => [station, await PhotoService.getViewUrl(key, PhotoService.CUSTOMER_DWELL_TTL_SECONDS)]));
  return { video: Boolean(work.video), pictures: Object.fromEntries(pictures) };
}

/** The visit's read, or null when there is none. */
async function captureOf({ visitId, id }) {
  const row = await db(TABLE).where({ id, scheduled_service_id: visitId }).first();
  if (!row) return null;
  if (['waiting', 'reading'].includes(row.status)) {
    // Its server may have died: only a read left standing is claimed again, and one that used its tries is over.
    const over = await db(TABLE).where({ id, status: 'reading' }).where('attempts', '>=', MAX_ATTEMPTS).whereRaw('updated_at < now() - ?::interval', [STALE])
      .update({ status: 'failed', problem: PROBLEMS.no_answer });
    if (over) return { id, status: 'failed', problem: PROBLEMS.no_answer };
    void startRead(id);
  }
  return withPictures(row);
}

module.exports = { CaptureError, addVideo, readPhotos, captureOf, keepStations, offerFor, startRead, checkVideo, MAX_BYTES };
