/**
 * "Not listed? Ask for it" on the Order screen (owner 2026-12-23): a technician asks for a product or a piece of equipment
 * that is not in Inventory or Equipment, and the office buys it, adds it, or says no. The office puts one on the list itself
 * the same way, there or from a Diagnose answer (owner 2026-12-28).
 *
 * - An ask buys nothing and adds nothing. Only the office's own Save on the usual form adds an item.
 * - A technician reads and writes only their own asks, and is never told that a product exists but is hidden from them.
 * - The office gets one in-app alert per technician's ask, and none for its own. No text, no email.
 * - The office keeps a price, a store link and Deciding (not yet a yes) on a line (owner 2026-12-28). A technician is sent none of them.
 */
const db = require('../models/db');
const logger = require('./logger');
const PhotoService = require('./photos');
const { storePhotos, discardPhotos, assertPhotos, holdSamePerson } = require('./staff-chat');
const { buyListPicture } = require('./product-thumbs');
const { cleanAlertWord, firstNameOf } = require('./inventory-operations');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME_MAX = 120;
const REASON_MAX = 500;
const QUANTITY_MAX = 100;
const LINK_MAX = 500;
const PRICE_MAX = 1000000; // dollars
const LIST_LIMIT = 100;
const ANSWER_DAYS = 14; // how long an answered ask stays on the technician's short list
const HOME = { product: 'Inventory', equipment: 'Equipment' };
const OUTCOMES = { bought: 'bought', decline: 'declined' };

const refuse = (statusCode, message) => Object.assign(new Error(message), { statusCode, isOperational: true });
const bellKey = (id) => `item-ask:${id}`;
const oneLine = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');

function readAsk(body = {}) {
  const ask = { clientId: String(body.clientId || ''), kind: body.kind, ...readWords(body) };
  if (!UUID_RE.test(ask.clientId)) throw refuse(400, 'clientId must be a UUID');
  if (!Object.keys(HOME).includes(ask.kind)) throw refuse(400, 'Pick product or equipment.');
  return ask;
}

// What the asker types, and what the office may change later.
function readWords(body) {
  const ask = { name: oneLine(body.name), quantity: Number(body.quantity), reason: oneLine(body.reason) || null };
  if (!ask.name) throw refuse(400, 'Say what it is.');
  if (ask.name.length > NAME_MAX) throw refuse(400, `The name can be up to ${NAME_MAX} characters.`);
  if (!Number.isInteger(ask.quantity) || ask.quantity < 1 || ask.quantity > QUANTITY_MAX) throw refuse(400, `Pick a number from 1 to ${QUANTITY_MAX}.`);
  if (ask.reason?.length > REASON_MAX) throw refuse(400, `The reason can be up to ${REASON_MAX} characters.`);
  return ask;
}

function readLink(value) {
  const text = oneLine(value);
  if (!text) return null;
  const url = URL.canParse(text) ? new URL(text) : null;
  if (!['http:', 'https:'].includes(url?.protocol) || text.length > LINK_MAX) throw refuse(400, 'The store link must be a web address that starts with https://.');
  return url.href;
}

function readPrice(value) {
  const text = oneLine(String(value ?? '')).replace(/[$,]/g, '');
  if (!text) return null;
  const dollars = Number(text);
  if (!(dollars >= 0 && dollars <= PRICE_MAX)) throw refuse(400, 'Type the price as dollars, like 45.99.');
  return Math.round(dollars * 100);
}

// The office's own fields. `deciding` comes as text from the form with photos.
const readOffice = (body = {}) => ({ price_cents: readPrice(body.price), store_url: readLink(body.storeUrl), deciding: String(body.deciding) === 'true' });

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

// Saves one ask for the signed-in login. A resend with the same clientId answers with the first copy and tells
// nobody again. The answer never says whether the item exists.
async function createAsk({ login, isAdmin = false, body, files = [] }) {
  const ask = readAsk(body);
  const office = isAdmin ? readOffice(body) : {};
  assertPhotos(files);
  const sent = await findSent(ask.clientId, login.id);
  if (sent) return { id: sent.id };
  const photos = await storePhotos(login.id, files);
  const saved = await db.transaction(async (trx) => {
    // A staff row renamed into a new person while the photos went up must not get this ask (staff-chat.js saveMessage).
    await holdSamePerson(trx, { ...login, changed: 'Your sign-in changed. Sign in again and resend this ask.' });
    const [row] = await trx('item_asks').insert({
      technician_id: login.id, technician_name: login.name || null, client_id: ask.clientId, kind: ask.kind,
      name: ask.name, quantity: ask.quantity, reason: ask.reason, photos: JSON.stringify(photos), ...office,
    }).onConflict('client_id').ignore().returning('*');
    if (row && !isAdmin) await tellOffice(trx, row);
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

// The office only: the first item on file whose name holds every word of an ask, hidden products included. The names are
// read once for the whole list.
async function onFileFinder(asks) {
  const read = (kind, query) => (asks.some((ask) => ask.kind === kind) ? query() : []);
  const [equipment, product] = await Promise.all([
    read('equipment', () => db('equipment').whereNotIn('status', ['retired', 'sold', 'lost']).orderBy('name').select('name', 'make', 'model')),
    read('product', () => db('products_catalog').where((q) => q.where({ active: true }).orWhereNull('active')).orderBy('name')
      .select('name', 'display_name', 'common_name', 'tech_selectable')),
  ]);
  const onFile = { equipment, product };
  return ({ kind, name }) => {
    const words = name.toLowerCase().split(' ').filter((word) => word.length > 1);
    const row = words.length && onFile[kind].find((item) => {
      const text = [item.name, item.make, item.model, item.display_name, item.common_name].join(' ').toLowerCase();
      return words.every((word) => text.includes(word));
    });
    return row ? { name: row.name, hidden: kind === 'product' && row.tech_selectable !== true } : null;
  };
}

// A photo that cannot be signed is left out, so the rest of the Order list still opens.
async function viewPhoto({ key }) {
  try {
    return { url: await PhotoService.getViewUrl(key, 60 * 60) };
  } catch (err) {
    logger.error(`[item-asks] photo link failed: ${err.message}`);
    return null;
  }
}

async function shape(row, findOnFile) {
  const ask = {
    id: row.id, kind: row.kind, name: row.name, quantity: row.quantity, reason: row.reason, status: row.status,
    createdAt: row.created_at, closedAt: row.closed_at, picture: buyListPicture(row.name),
    photos: (await Promise.all((row.photos || []).map(viewPhoto))).filter(Boolean),
  };
  if (!findOnFile) return ask;
  const added = Boolean(row.product_id || row.equipment_id);
  return { ...ask, askedBy: row.technician_name, priceCents: row.price_cents, storeUrl: row.store_url, deciding: row.deciding, added, onFile: row.status === 'open' && !added ? findOnFile(row) : null };
}

// active: what is still open, and for a technician also what was answered lately, so they see the answer. all: everything.
// Anything else is one status, as on the restock queue.
// askId: the ask an alert opened. It comes first, whatever the filter; a technician still gets only their own.
async function listAsks({ isAdmin, technicianId, status = 'active', askId }) {
  const query = db('item_asks');
  if (UUID_RE.test(String(askId))) query.orderByRaw('(id = ?) desc', [askId]);
  query.orderBy('created_at', 'desc');
  if (!isAdmin) query.where({ technician_id: technicianId });
  if (status === 'all') query.limit(LIST_LIMIT); // only the full history is cut: an open ask always shows
  else {
    query.where((q) => {
      q.where({ status: status === 'active' ? 'open' : String(status) });
      if (status === 'active' && !isAdmin) q.orWhereRaw(`closed_at > now() - interval '${ANSWER_DAYS} days'`);
      if (UUID_RE.test(String(askId))) q.orWhere({ id: askId });
    });
  }
  const rows = await query;
  const findOnFile = isAdmin ? await onFileFinder(rows.filter((row) => row.status === 'open')) : null;
  return Promise.all(rows.map((row) => shape(row, findOnFile)));
}

// Name -> how a screen says it is on the list already. A technician is told which are their own, never who else asked.
async function openAskLabels({ kind, names, viewer }) {
  if (!names.length) return new Map();
  const rows = await db('item_asks').where({ kind, status: 'open' }).whereIn('name', names).select('name', 'technician_id');
  const mine = (name) => !viewer.isAdmin && rows.some((row) => row.name === name && row.technician_id === viewer.actorId);
  return new Map(rows.map(({ name }) => [name, mine(name) ? 'Asked' : 'On the list']));
}

async function countOpenAsks({ technicianId } = {}) {
  // The office's Deciding lines are not to buy yet. A technician is not told theirs is one.
  const query = db('item_asks').where({ status: 'open', ...(!technicianId && { deciding: false }) });
  if (technicianId !== undefined) query.where({ technician_id: technicianId });
  return Number((await query.count('* as count').first())?.count || 0);
}

// The office's changes to a line that is still open: its words, price, store link, and whether it is a yes or still Deciding.
// A field that was not sent stays as it is now.
async function updateAsk({ id, body = {} }) {
  if (!UUID_RE.test(String(id))) throw refuse(404, 'That ask was not found.');
  return db.transaction(async (trx) => {
    const row = await trx('item_asks').where({ id, status: 'open' }).forUpdate().first();
    if (!row) throw refuse(409, 'This item was already answered. Reload the list.');
    const now = { name: row.name, quantity: row.quantity, reason: row.reason, price: row.price_cents === null ? '' : row.price_cents / 100, storeUrl: row.store_url, deciding: row.deciding };
    const next = { ...now, ...body };
    await trx('item_asks').where({ id }).update({ ...readWords(next), ...readOffice(next) });
    return { id };
  });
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
    }
    // On a repeated answer too, so an alert that failed to close the first time gets another try.
    await closeBell(trx, ask.id, status === 'bought' ? 'Bought' : 'Not buying');
    return { id, status };
  });
}

// The office's Save on the usual form, when it was opened from an ask: the item and its place on the ask are written
// together. create(trx) returns the new row, or a refusal of its own. An ask that was declined or already has an item
// refuses, so two open tabs never add the same thing twice. A bought one may still be added: Bought opens the form.
async function addForAsk(askId, kind, create) {
  return db.transaction(async (trx) => {
    if (!askId) return create(trx);
    const link = `${kind}_id`;
    const ask = UUID_RE.test(String(askId)) && await trx('item_asks').where({ id: askId, kind }).whereIn('status', ['open', 'bought']).whereNull(link).forUpdate().first('id');
    if (!ask) throw refuse(409, 'This ask was already handled. Go back to the Buy list and reload it.');
    const item = await create(trx);
    if (item?.id) await trx('item_asks').where({ id: ask.id }).update({ [link]: item.id });
    return item;
  });
}

module.exports = { createAsk, listAsks, openAskLabels, countOpenAsks, updateAsk, closeAsk, addForAsk };
