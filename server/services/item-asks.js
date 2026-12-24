/**
 * "Not listed? Ask for it" on the Order screen (owner 2026-12-23): a technician asks for a product or a piece of equipment
 * that is not in Inventory or Equipment, and the office buys it, adds it, or says no.
 *
 * - An ask buys nothing and adds nothing. Only the office's own Save on the usual form adds an item.
 * - A technician reads and writes only their own asks, and is never told that a product exists but is hidden from them.
 * - The office gets one in-app alert per ask. No text, no email.
 */
const db = require('../models/db');
const logger = require('./logger');
const PhotoService = require('./photos');
const { storePhotos, discardPhotos, assertPhotos, holdSamePerson } = require('./staff-chat');
const { cleanAlertWord, firstNameOf } = require('./inventory-operations');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME_MAX = 120;
const REASON_MAX = 500;
const QUANTITY_MAX = 100;
const LIST_LIMIT = 100;
const ANSWER_DAYS = 14; // how long an answered ask stays on the technician's short list
const HOME = { product: 'Inventory', equipment: 'Equipment' };
const OUTCOMES = { bought: 'bought', decline: 'declined' };

const refuse = (statusCode, message) => Object.assign(new Error(message), { statusCode, isOperational: true });
const bellKey = (id) => `item-ask:${id}`;
const oneLine = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');

function readAsk(body = {}) {
  const ask = { clientId: String(body.clientId || ''), name: oneLine(body.name), kind: body.kind, quantity: Number(body.quantity), reason: oneLine(body.reason) || null };
  if (!UUID_RE.test(ask.clientId)) throw refuse(400, 'clientId must be a UUID');
  if (!ask.name) throw refuse(400, 'Say what it is.');
  if (ask.name.length > NAME_MAX) throw refuse(400, `The name can be up to ${NAME_MAX} characters.`);
  if (!Object.keys(HOME).includes(ask.kind)) throw refuse(400, 'Pick product or equipment.');
  if (!Number.isInteger(ask.quantity) || ask.quantity < 1 || ask.quantity > QUANTITY_MAX) throw refuse(400, `Pick a number from 1 to ${QUANTITY_MAX}.`);
  if (ask.reason?.length > REASON_MAX) throw refuse(400, `The reason can be up to ${REASON_MAX} characters.`);
  return ask;
}

// In a savepoint: a failed alert never loses the ask.
async function tellOffice(trx, ask) {
  const { raiseAdminAlert, cutAtWord, MAX_HEADLINE_CHARS, MAX_WHY_CHARS } = require('./admin-alert-compose');
  const who = firstNameOf(ask.technician_name);
  const what = cleanAlertWord(ask.name, 'an item');
  try {
    await trx.transaction((sp) => raiseAdminAlert('alert', {
      area: 'Inventory',
      action: cutAtWord(`${who} asked for ${what}`, MAX_HEADLINE_CHARS - 'Inventory — '.length),
      why: cutAtWord(`${who} asked for ${ask.quantity} of ${what}, saying it is not listed in ${HOME[ask.kind]}.`, MAX_WHY_CHARS),
      severity: 'needs-you',
      who: 'person',
      subject: { type: 'check', id: bellKey(ask.id) },
      link: `/admin/inventory?tab=restock&ask=${ask.id}`,
      doneWhen: 'item_ask_closed',
    }, { bell: true, dedupeKey: bellKey(ask.id), trx: sp, metadata: { itemAskId: ask.id, dedupeKey: bellKey(ask.id) } }));
  } catch (err) {
    logger.error(`[item-asks] office alert failed (non-blocking): ${err.message}`);
  }
}

async function closeBell(trx, id, resolution) {
  try {
    await trx.transaction((sp) => require('./admin-alert-episodes').closeAdminAlertKeys(sp, [bellKey(id)], 'item_ask_closed', { resolution }));
  } catch (err) {
    logger.error(`[item-asks] office alert close failed (non-blocking): ${err.message}`);
  }
}

async function findSent(clientId, technicianId) {
  const row = await db('item_asks').where({ client_id: clientId }).first('id', 'technician_id');
  if (row && row.technician_id !== technicianId) throw refuse(409, 'This ask id is already used.');
  return row || null;
}

// Saves one ask for the signed-in technician. A resend with the same clientId answers with the first copy and tells
// nobody again. The answer never says whether the item exists.
async function createAsk({ login, body, files = [] }) {
  const ask = readAsk(body);
  assertPhotos(files);
  const sent = await findSent(ask.clientId, login.id);
  if (sent) return { id: sent.id };
  const photos = await storePhotos(login.id, files);
  const saved = await db.transaction(async (trx) => {
    // A staff row renamed into a new person while the photos went up must not get this ask (staff-chat.js saveMessage).
    await holdSamePerson(trx, { ...login, changed: 'Your sign-in changed. Sign in again and resend this ask.' });
    const [row] = await trx('item_asks').insert({
      technician_id: login.id, technician_name: login.name || null, client_id: ask.clientId, kind: ask.kind,
      name: ask.name, quantity: ask.quantity, reason: ask.reason, photos: JSON.stringify(photos),
    }).onConflict('client_id').ignore().returning('*');
    if (row) await tellOffice(trx, row);
    return row;
  }).catch(async (err) => {
    // Refused, so never saved. Any other failure may still have been saved, and its photos stay.
    if (err.statusCode) await discardPhotos(photos);
    throw err;
  });
  if (saved) return { id: saved.id };
  await discardPhotos(photos);
  return { id: (await findSent(ask.clientId, login.id)).id };
}

// The office only: an item already on file whose name holds every word of the ask, hidden products included.
async function alreadyOnFile(ask) {
  const words = ask.name.split(' ').filter((word) => word.length > 1).slice(0, 6).map((word) => `%${word.replace(/[\\%_]/g, '\\$&')}%`);
  if (!words.length) return null;
  const isTool = ask.kind === 'equipment';
  const query = isTool ? db('equipment').whereNotIn('status', ['retired', 'sold', 'lost'])
    : db('products_catalog').where((q) => q.where({ active: true }).orWhereNull('active'));
  const columns = isTool ? 'name, make, model' : 'name, display_name, common_name';
  words.forEach((word) => query.whereRaw(`concat_ws(' ', ${columns}) ILIKE ?`, [word]));
  const row = await query.orderBy('name').first();
  return row ? { name: row.name, hidden: !isTool && row.tech_selectable !== true } : null;
}

async function shape(row, isAdmin) {
  const ask = {
    id: row.id, kind: row.kind, name: row.name, quantity: row.quantity, reason: row.reason, status: row.status,
    createdAt: row.created_at, closedAt: row.closed_at,
    photos: await Promise.all((row.photos || []).map(async (photo) => ({ url: await PhotoService.getViewUrl(photo.key, 60 * 60) }))),
  };
  if (!isAdmin) return ask;
  const added = Boolean(row.product_id || row.equipment_id);
  return { ...ask, askedBy: row.technician_name, added, onFile: added || row.status !== 'open' ? null : await alreadyOnFile(row) };
}

// active: what is still open, and for a technician also what was answered lately, so they see the answer. all: everything.
// Anything else is one status, as on the restock queue.
async function listAsks({ isAdmin, technicianId, status = 'active' }) {
  const query = db('item_asks').orderBy('created_at', 'desc').limit(LIST_LIMIT);
  if (!isAdmin) query.where({ technician_id: technicianId });
  if (status === 'active') {
    query.where((q) => {
      q.where({ status: 'open' });
      if (!isAdmin) q.orWhereRaw(`closed_at > now() - interval '${ANSWER_DAYS} days'`);
    });
  } else if (status !== 'all') query.where({ status: String(status) });
  return Promise.all((await query).map((row) => shape(row, isAdmin)));
}

async function countOpenAsks({ technicianId } = {}) {
  const query = db('item_asks').where({ status: 'open' });
  if (technicianId !== undefined) query.where({ technician_id: technicianId });
  return Number((await query.count('* as count').first())?.count || 0);
}

// The office's answer. The first one stands: a second tap with the same answer is fine, another answer is refused.
async function closeAsk({ id, action, adminId }) {
  const status = Object.hasOwn(OUTCOMES, action) ? OUTCOMES[action] : null;
  if (!status) throw refuse(400, 'Unknown action');
  if (!UUID_RE.test(String(id))) throw refuse(404, 'That ask was not found.');
  return db.transaction(async (trx) => {
    const ask = await trx('item_asks').where({ id }).forUpdate().first('id', 'status');
    if (!ask) throw refuse(404, 'That ask was not found.');
    if (ask.status !== 'open' && ask.status !== status) throw refuse(409, 'This ask was already answered. Reload the list.');
    if (ask.status === 'open') {
      await trx('item_asks').where({ id }).update({ status, closed_by: adminId, closed_at: trx.fn.now() });
      await closeBell(trx, id, status === 'bought' ? 'Bought' : 'Not buying');
    }
    return { id, status };
  });
}

// The office's Save on the usual form, when it was opened from an ask: the item and its place on the ask are written
// together. create(trx) returns the new row, or a refusal of its own. An ask that was answered or already has an item
// refuses, so two open tabs never add the same thing twice.
async function addForAsk(askId, kind, create) {
  return db.transaction(async (trx) => {
    if (!askId) return create(trx);
    const link = `${kind}_id`;
    const ask = UUID_RE.test(String(askId)) && await trx('item_asks').where({ id: askId, kind, status: 'open' }).whereNull(link).forUpdate().first('id');
    if (!ask) throw refuse(409, 'This ask was already handled. Go back to the Order list and reload it.');
    const item = await create(trx);
    if (item?.id) await trx('item_asks').where({ id: ask.id }).update({ [link]: item.id });
    return item;
  });
}

module.exports = { createAsk, listAsks, countOpenAsks, closeAsk, addForAsk };
