/**
 * Message office (owner 2026-12-22, GATE_OFFICE_CHAT): a technician's questions go to the owner and nobody else.
 *
 * - One thread per technician in staff_chat_messages. It shows in the owner's SMS list beside customer texts, and is
 *   stored apart from them: nothing here calls Twilio, email or a customer push.
 * - Only an owner login (ib-access.js) reads or answers a thread. A technician reads only their own.
 * - Alerts are free staff app pushes. A failed push never fails the message.
 */
const crypto = require('crypto');
const db = require('../models/db');
const logger = require('./logger');
const PhotoService = require('./photos');
const { validCalendarDate } = require('../utils/datetime-et');
const { isFullAccessEmail } = require('./intelligence-bar/ib-access');
const { technicianCurrentVisitFilter } = require('./technician-visit-scope');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BODY_MAX = 2000;
const MAX_PHOTOS = 4;
const PHOTO_TYPES = Object.freeze({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' });
const PHOTO_PREFIX = 'staff-chat/';
const THREAD_LIMIT = 200;
const PUSH_BODY_MAX = 180;
const PUSH_LIFE_MS = 2 * 60 * 60 * 1000;

const refuse = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const customerName = (row) => [row.first_name, row.last_name].filter(Boolean).join(' ').trim() || null;

function messageRows() {
  return db('staff_chat_messages as m')
    .leftJoin('scheduled_services as s', 's.id', 'm.scheduled_service_id')
    .leftJoin('customers as c', 'c.id', 's.customer_id')
    .select('m.*', 'c.first_name', 'c.last_name');
}

async function shape(row) {
  const photos = await Promise.all((row.photos || []).map(async (photo) => ({ url: await PhotoService.getViewUrl(photo.key, 60 * 60) })));
  return {
    id: row.id, sender: row.sender, body: row.body, photos,
    visitLabel: customerName(row), createdAt: row.created_at, gotItAt: row.acked_at,
  };
}

async function threadRows(technicianId) {
  const rows = await messageRows().where('m.technician_id', technicianId)
    .orderBy([{ column: 'm.created_at', order: 'desc' }, { column: 'm.id', order: 'desc' }]).limit(THREAD_LIMIT);
  return rows.reverse();
}

// The rule every technician read of a customer follows: their own visit, current or recent, not called off.
const currentVisits = (technicianId) => technicianCurrentVisitFilter({ techRole: 'technician', technicianId }, db('scheduled_services'));

// What the technician is shown: a customer's name goes when that visit is no longer theirs. The message stays, and the
// owner still sees whose stop it was.
async function shapeForTechnician(technicianId, rows) {
  const visitIds = rows.map((row) => row.scheduled_service_id).filter(Boolean);
  const current = new Set(visitIds.length ? await currentVisits(technicianId).whereIn('id', visitIds).pluck('id') : []);
  return Promise.all(rows.map((row) => shape(current.has(row.scheduled_service_id) ? row : { ...row, first_name: null, last_name: null })));
}

const technicianThread = async (technicianId) => shapeForTechnician(technicianId, await threadRows(technicianId));

// The stops Today groups by driveway (routeStops.js): customer, property, day, and the earliest start in minutes.
function drivewayStop([customerId, propertyId, day, minute]) {
  const start = Number(minute);
  if (!UUID_RE.test(customerId) || !UUID_RE.test(propertyId) || !validCalendarDate(day)) return null;
  if (!minute || !Number.isInteger(start) || start < 0 || start >= 24 * 60) return null;
  const clock = [Math.floor(start / 60), start % 60].map((n) => String(n).padStart(2, '0')).join(':');
  return { customer_id: customerId, property_id: propertyId, scheduled_date: day, window_start: clock };
}

function stopWhere(stopKey) {
  const [kind, ...parts] = String(stopKey || '').split(':');
  if (kind === 'driveway') return drivewayStop(parts);
  const column = { row: 'id', visit: 'visit_id' }[kind];
  return column && UUID_RE.test(parts[0] || '') ? { [column]: parts[0] } : null;
}

// stopKey is Today's key for the open stop: "row:<scheduled service id>", "visit:<visit id>" or "driveway:…".
// A stop that is not this technician's own current visit is left off: the question still goes.
async function ownVisitId(technicianId, stopKey) {
  const where = stopWhere(stopKey);
  if (!where) return null;
  const visit = await currentVisits(technicianId).where(where).first('id');
  return visit?.id || null;
}

function checkInput({ clientId, body, files }) {
  const text = typeof body === 'string' ? body.trim() : '';
  if (!UUID_RE.test(String(clientId || ''))) throw refuse(400, 'clientId must be a UUID');
  if (text.length > BODY_MAX) throw refuse(400, `A message holds up to ${BODY_MAX} characters.`);
  if (files.length > MAX_PHOTOS) throw refuse(400, `A message holds up to ${MAX_PHOTOS} photos.`);
  if (files.some((file) => !PHOTO_TYPES[file.mimetype])) throw refuse(415, 'Only JPG, PNG, WebP or GIF photos can be sent.');
  if (!text && !files.length) throw refuse(400, 'Type a message or add a photo.');
  return text;
}

async function discardPhotos(photos) {
  const results = await Promise.allSettled(photos.map((photo) => PhotoService.deletePhoto(photo.key)));
  const left = results.filter((result) => result.status === 'rejected').length;
  if (left) logger.warn(`[staff-chat] ${left} unused photo(s) not deleted`);
}

// All of the photos or none: when one upload fails, the others are taken back out.
async function storePhotos(technicianId, files) {
  const photos = files.map((file) => ({
    key: `${PHOTO_PREFIX}${technicianId}/${crypto.randomUUID()}.${PHOTO_TYPES[file.mimetype]}`, mimeType: file.mimetype,
  }));
  const results = await Promise.allSettled(photos.map((photo, i) => PhotoService.putPhotoBuffer(photo.key, files[i].buffer, photo.mimeType)));
  const failed = results.find((result) => result.status === 'rejected');
  if (failed) {
    await discardPhotos(photos);
    throw failed.reason;
  }
  return photos;
}

async function findSent(clientId, { technicianId, senderId }) {
  const row = await messageRows().where('m.client_id', clientId).first();
  if (!row) return null;
  if (row.technician_id !== technicianId || row.sender_id !== senderId) throw refuse(409, 'This message id is already used.');
  return row;
}

// A technician's message is saved under a lock on their staff row. Renaming that row into a new person locks it too
// (admin-timetracking.js technicianHasHistory), so the rename sees this message, or this sees the new person and stops.
async function saveMessage(message, login) {
  return db.transaction(async (trx) => {
    if (login) {
      const now = await trx('technicians').where({ id: login.id }).forKeyShare().first('name', 'auth_token_version');
      if (now?.name !== login.name || now.auth_token_version !== login.auth_token_version) {
        throw refuse(409, 'Your sign-in changed. Sign in again and resend this message.');
      }
    }
    return trx('staff_chat_messages').insert(message).onConflict('client_id').ignore().returning('id');
  });
}

// Writes one message. A resend with the same clientId answers with the first copy and alerts nobody again.
async function writeMessage({ technicianId, sender, senderId, clientId, body, files = [], visitId = null, login = null }) {
  const text = checkInput({ clientId, body, files });
  const who = { technicianId, senderId };
  const sent = await findSent(clientId, who);
  if (sent) return { row: sent, isNew: false };
  const photos = await storePhotos(technicianId, files);
  const inserted = await saveMessage({
    technician_id: technicianId, sender, sender_id: senderId, client_id: clientId, body: text,
    photos: JSON.stringify(photos), scheduled_service_id: visitId,
  }, login).catch(async (err) => {
    if (err.statusCode) await discardPhotos(photos);
    throw err;
  });
  const isNew = inserted.length > 0;
  // Another copy of this send was saved first, with its own photos. (An insert that throws may still have been saved, so
  // its photos stay.)
  if (!isNew) await discardPhotos(photos);
  return { row: await findSent(clientId, who), isNew };
}

const pushBody = (row) => (row.body || 'Sent a photo').slice(0, PUSH_BODY_MAX);

async function alertStaff(ids, notification) {
  try {
    await require('./push-notifications').sendToAdminUsers(ids, {
      ...notification, expiresAt: new Date(Date.now() + PUSH_LIFE_MS).toISOString(),
    });
  } catch (err) {
    logger.warn(`[staff-chat] push failed: ${err.code || err.name}`);
  }
}

async function ownerIds() {
  const admins = await db('technicians').where({ role: 'admin', active: true }).select('id', 'email');
  return admins.filter((admin) => isFullAccessEmail(admin.email)).map((admin) => admin.id);
}

async function askOwner({ login, stopKey, ...message }) {
  const technicianId = login.id;
  const visitId = await ownVisitId(technicianId, stopKey);
  const { row, isNew } = await writeMessage({ ...message, technicianId, sender: 'technician', senderId: technicianId, visitId, login });
  if (isNew) {
    void ownerIds().then((ids) => alertStaff(ids, {
      title: [login.name || 'Technician', customerName(row)].filter(Boolean).join(' · '),
      body: pushBody(row), tag: `staff-chat:${row.id}`, url: `/admin/communications#tab=sms&staff=${technicianId}`,
    })).catch((err) => logger.warn(`[staff-chat] owner lookup failed: ${err.code || err.name}`));
  }
  return (await shapeForTechnician(technicianId, [row]))[0];
}

async function answerTechnician({ technicianId, ownerId, ...message }) {
  const thread = await db('staff_chat_messages').where({ technician_id: technicianId }).first('id');
  if (!thread) throw refuse(404, 'not_found');
  const { row, isNew } = await writeMessage({ ...message, technicianId, sender: 'owner', senderId: ownerId });
  if (isNew) {
    void alertStaff([technicianId], {
      title: 'Office answered', body: pushBody(row), tag: `staff-chat:${row.id}`, url: '/admin/today',
    });
  }
  return shape(row);
}

// Got it covers this answer and any earlier one still waiting. It alerts nobody: the owner's thread shows it.
async function gotIt(technicianId, messageId) {
  if (!UUID_RE.test(String(messageId))) throw refuse(404, 'not_found');
  const answer = await db('staff_chat_messages').where({ id: messageId, technician_id: technicianId, sender: 'owner' }).first('id');
  if (!answer) throw refuse(404, 'not_found');
  await db('staff_chat_messages')
    .where({ technician_id: technicianId, sender: 'owner' }).whereNull('acked_at')
    .where('created_at', '<=', db('staff_chat_messages').where({ id: messageId }).select('created_at'))
    .update({ acked_at: db.fn.now() });
}

async function listThreads() {
  const { rows } = await db.raw(`
    SELECT DISTINCT ON (m.technician_id) m.technician_id, m.sender, m.body, m.created_at, t.name,
      (SELECT COUNT(*)::int FROM staff_chat_messages u
        WHERE u.technician_id = m.technician_id AND u.sender = 'technician' AND u.read_at IS NULL) AS unread
    FROM staff_chat_messages m JOIN technicians t ON t.id = m.technician_id
    ORDER BY m.technician_id, m.created_at DESC, m.id DESC`);
  return rows
    .map((row) => ({
      technicianId: row.technician_id, name: row.name, snippet: row.body || 'Photo', lastMessageAt: row.created_at,
      unread: row.unread, needsReply: row.sender === 'technician',
    }))
    .sort((a, b) => new Date(b.lastMessageAt) - new Date(a.lastMessageAt));
}

async function getThread(technicianId) {
  if (!UUID_RE.test(String(technicianId))) throw refuse(404, 'not_found');
  const technician = await db('technicians').where({ id: technicianId }).first('id', 'name');
  const messages = technician ? await Promise.all((await threadRows(technicianId)).map(shape)) : [];
  if (!messages.length) throw refuse(404, 'not_found');
  return { technician, messages };
}

// Read only up to the newest message on screen: a question that lands meanwhile stays unread.
async function markRead(technicianId, messageId) {
  if (![technicianId, messageId].every((id) => UUID_RE.test(String(id)))) throw refuse(404, 'not_found');
  await db('staff_chat_messages')
    .where({ technician_id: technicianId, sender: 'technician' }).whereNull('read_at')
    .where('created_at', '<=', db('staff_chat_messages').where({ id: messageId, technician_id: technicianId }).select('created_at'))
    .update({ read_at: db.fn.now() });
}

module.exports = { MAX_PHOTOS, technicianThread, askOwner, answerTechnician, gotIt, listThreads, getThread, markRead };
