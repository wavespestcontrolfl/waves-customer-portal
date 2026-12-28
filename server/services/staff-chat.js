/**
 * Message office (owner 2026-12-22, GATE_OFFICE_CHAT): a technician's questions go to the owner and nobody else, and the
 * office can write to a technician first.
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
const { validateStaffPhotoUpload } = require('../utils/staff-upload-validation');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BODY_MAX = 2000;
const MAX_PHOTOS = 4;
const PHOTO_TYPES = Object.freeze({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' });
const PHOTO_PREFIX = 'staff-chat/';
const THREAD_LIMIT = 200;
const THREAD_MAX = 2000;
const PUSH_BODY_MAX = 180;
const PUSH_LIFE_MS = 2 * 60 * 60 * 1000;

// A photo is what its bytes say it is, never what the upload claims. Null for anything else.
function photoType({ buffer, originalname }) {
  const type = buffer.subarray(0, 4).toString('latin1') === 'GIF8' ? 'image/gif' : validateStaffPhotoUpload({ buffer, originalname }).contentType;
  return PHOTO_TYPES[type] ? type : null;
}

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
    replyToId: row.reply_to_id, visitLabel: customerName(row), createdAt: row.created_at, gotItAt: row.acked_at,
  };
}

async function threadRows(technicianId, limit = THREAD_LIMIT) {
  const rows = await messageRows().where('m.technician_id', technicianId)
    .orderBy([{ column: 'm.created_at', order: 'desc' }, { column: 'm.id', order: 'desc' }]).limit(limit);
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

function assertPhotos(files) {
  if (files.length > MAX_PHOTOS) throw refuse(400, `A message holds up to ${MAX_PHOTOS} photos.`);
  if (files.some((file) => !photoType(file))) throw refuse(415, 'Only JPG, PNG, WebP or GIF photos can be sent.');
}

function checkInput({ clientId, body, files }) {
  const text = typeof body === 'string' ? body.trim() : '';
  if (!UUID_RE.test(String(clientId || ''))) throw refuse(400, 'clientId must be a UUID');
  if (text.length > BODY_MAX) throw refuse(400, `A message holds up to ${BODY_MAX} characters.`);
  assertPhotos(files);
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
  const photos = files.map(photoType).map((mimeType) => ({
    key: `${PHOTO_PREFIX}${technicianId}/${crypto.randomUUID()}.${PHOTO_TYPES[mimeType]}`, mimeType,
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

async function holdSamePerson(trx, person) {
  const now = await trx('technicians').where({ id: person.id }).forKeyShare().first('name', 'auth_token_version');
  if (now?.name !== person.name || now.auth_token_version !== person.auth_token_version) throw refuse(409, person.changed);
}

// A message that can be a thread's first is saved under a lock on the technician's staff row. Renaming that row into a new
// person locks it too (admin-timetracking.js technicianHasHistory), so the rename sees this message, or this sees the new
// person and stops. person: the row as it was when the message was written, with `changed`, the words of that refusal.
async function saveMessage(message, person) {
  return db.transaction(async (trx) => {
    if (person) await holdSamePerson(trx, person);
    return trx('staff_chat_messages').insert(message).onConflict('client_id').ignore().returning('id');
  });
}

// Writes one message. A resend with the same clientId answers with the first copy and alerts nobody again.
async function writeMessage({ technicianId, sender, senderId, clientId, body, files = [], visitId = null, replyToId = null, person = null }) {
  const text = checkInput({ clientId, body, files });
  const who = { technicianId, senderId };
  const sent = await findSent(clientId, who);
  if (sent) return { row: sent, isNew: false };
  const photos = await storePhotos(technicianId, files);
  const inserted = await saveMessage({
    technician_id: technicianId, sender, sender_id: senderId, client_id: clientId, body: text,
    photos: JSON.stringify(photos), scheduled_service_id: visitId, reply_to_id: replyToId,
  }, person).catch(async (err) => {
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
  const person = { ...login, changed: 'Your sign-in changed. Sign in again and resend this message.' };
  const { row, isNew } = await writeMessage({ ...message, technicianId, sender: 'technician', senderId: technicianId, visitId, person });
  if (isNew) {
    void ownerIds().then((ids) => alertStaff(ids, {
      title: [login.name || 'Technician', customerName(row)].filter(Boolean).join(' · '),
      body: pushBody(row), tag: `staff-chat:${row.id}`, alertRef: require('./shown-alerts').alertRef('chat', row.id), techAlert: 'tech_office_message', url: `/admin/communications#tab=sms&staff=${technicianId}`,
    })).catch((err) => logger.warn(`[staff-chat] owner lookup failed: ${err.code || err.name}`));
  }
  return (await shapeForTechnician(technicianId, [row]))[0];
}

// replyToId is the question the owner had on screen when he began the answer: a newer one can land before he sends it.
async function answerTechnician({ technicianId, ownerId, replyToId, ...message }) {
  if (![technicianId, replyToId].every((id) => UUID_RE.test(String(id)))) throw refuse(400, 'This answer has no question. Go back and open the thread again.');
  const question = await db('staff_chat_messages').where({ id: replyToId, technician_id: technicianId, sender: 'technician' }).first('id');
  if (!question) throw refuse(404, 'That question is no longer in this thread. Go back and open it again.');
  const { row, isNew } = await writeMessage({ ...message, technicianId, replyToId, sender: 'owner', senderId: ownerId });
  if (isNew) {
    void alertStaff([technicianId], {
      title: 'Office answered', body: pushBody(row), tag: `staff-chat:${row.id}`, alertRef: require('./shown-alerts').alertRef('chat', row.id), techAlert: 'tech_office_message', url: require('./field-links').OFFICE_MESSAGE_URL,
    });
  }
  return shape(row);
}

// Who the office can write to first: a technician who works here now.
const activeTechnicians = () => db('technicians').where({ role: 'technician', active: true });

// A message from the office that answers nothing. It carries no question, so a question still waiting stays waiting.
// technicianName is the name on the owner's screen: a staff row with no history can be given to a new person meanwhile.
async function messageTechnician({ technicianId, technicianName, ownerId, ...message }) {
  if (!UUID_RE.test(String(technicianId))) throw refuse(404, 'That technician was not found. Go back and pick one again.');
  const technician = await activeTechnicians().where({ id: technicianId }).first('id', 'auth_token_version');
  if (!technician) throw refuse(409, 'Only an active technician can get a new message.');
  const person = { ...technician, name: technicianName, changed: "This technician's staff record just changed. Go back and open the thread again." };
  const { row, isNew } = await writeMessage({ ...message, technicianId, sender: 'owner', senderId: ownerId, person });
  if (isNew) {
    void alertStaff([technicianId], {
      title: 'Message from the office', body: pushBody(row), tag: `staff-chat:${row.id}`, alertRef: require('./shown-alerts').alertRef('chat', row.id), techAlert: 'tech_office_message', url: require('./field-links').OFFICE_MESSAGE_URL,
    });
  }
  return shape(row);
}

// Got it covers this one answer. The screen sends one for each answer it shows, so one that lands meanwhile still waits.
async function gotIt(technicianId, messageId) {
  if (!UUID_RE.test(String(messageId))) throw refuse(404, 'not_found');
  const answer = await db('staff_chat_messages').where({ id: messageId, technician_id: technicianId, sender: 'owner' }).first('id');
  if (!answer) throw refuse(404, 'not_found');
  await db('staff_chat_messages').where({ id: messageId }).whereNull('acked_at').update({ acked_at: db.fn.now() });
}

// A thread needs a reply until its newest question has an answer. An answer to an earlier question does not count, and
// neither does a new message. A thread with no question needs none.
async function listThreads() {
  const { rows } = await db.raw(`
    SELECT DISTINCT ON (m.technician_id) m.technician_id, m.body, m.created_at, t.name,
      (SELECT COUNT(*)::int FROM staff_chat_messages u
        WHERE u.technician_id = m.technician_id AND u.sender = 'technician' AND u.read_at IS NULL) AS unread,
      COALESCE((
        SELECT NOT EXISTS (SELECT 1 FROM staff_chat_messages a WHERE a.reply_to_id = q.id)
        FROM staff_chat_messages q WHERE q.technician_id = m.technician_id AND q.sender = 'technician'
        ORDER BY q.created_at DESC, q.id DESC LIMIT 1), false) AS needs_reply
    FROM staff_chat_messages m JOIN technicians t ON t.id = m.technician_id
    ORDER BY m.technician_id, m.created_at DESC, m.id DESC`);
  return rows
    .map((row) => ({
      technicianId: row.technician_id, name: row.name, snippet: row.body || 'Photo', lastMessageAt: row.created_at,
      unread: row.unread, needsReply: row.needs_reply,
    }))
    .sort((a, b) => new Date(b.lastMessageAt) - new Date(a.lastMessageAt));
}

const listTechnicians = () => activeTechnicians().orderBy([{ column: 'name' }, { column: 'id' }]).select('id', 'name');

// The newest messages, 200 unless the owner asked for earlier ones too. An active technician's thread opens empty, for the
// first message. canMessage: whether a new message can go to them.
async function getThread(technicianId, asked) {
  const limit = Math.min(Math.max(Number.parseInt(asked, 10) || 0, THREAD_LIMIT), THREAD_MAX);
  if (!UUID_RE.test(String(technicianId))) throw refuse(404, 'not_found');
  const staff = await db('technicians').where({ id: technicianId }).first('id', 'name', 'role', 'active');
  if (!staff) throw refuse(404, 'not_found');
  const canMessage = staff.role === 'technician' && staff.active === true;
  const messages = await Promise.all((await threadRows(technicianId, limit)).map(shape));
  if (!messages.length && !canMessage) throw refuse(404, 'not_found');
  return { technician: { id: staff.id, name: staff.name, canMessage }, messages };
}

// Read is exactly the questions that were on screen: one that lands meanwhile stays unread.
async function markRead(technicianId, messageIds) {
  const ids = Array.isArray(messageIds) ? messageIds.slice(0, THREAD_MAX) : [];
  if (![technicianId, ...ids].every((id) => UUID_RE.test(String(id)))) throw refuse(404, 'not_found');
  await db('staff_chat_messages')
    .where({ technician_id: technicianId, sender: 'technician' }).whereNull('read_at').whereIn('id', ids)
    .update({ read_at: db.fn.now() });
}

module.exports = {
  MAX_PHOTOS, technicianThread, askOwner, answerTechnician, messageTechnician, gotIt, listThreads, listTechnicians, getThread, markRead,
  assertPhotos, storePhotos, discardPhotos, holdSamePerson,
};
