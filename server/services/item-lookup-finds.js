/**
 * "Find the rest" for a new item (owner 2026-12-23): its maker's page, manual, safety sheet and what stores sell it for.
 *
 * - The screen leaves a request here; a run-once script on the office Mac (scripts/run-item-finds.js) answers it.
 * - What was found stays in this row and is only shown. No product, price, cost or approval is written.
 * - A request nobody answers, or a run that died, reads as failed, never as "nothing found".
 */
const db = require('../models/db');
const logger = require('./logger');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EPA_RE = /^[1-9]\d{0,5}-[1-9]\d{0,5}$/;
const NAME_MAX = 150;
const SIZE_MAX = 40;
const STALE_MS = 10 * 60 * 1000;
const NO_ANSWER = { waiting: 'The office Mac did not pick this up.', working: 'The office Mac stopped before it finished.', failed: 'The lookup did not finish.' };

const refuse = (statusCode, message) => Object.assign(new Error(message), { statusCode, isOperational: true });
const oneLine = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');

function readRequest(body = {}) {
  const wanted = { kind: body.kind, name: oneLine(body.name), size: oneLine(body.size) || null, registration: oneLine(body.registration) || null };
  if (!['product', 'equipment'].includes(wanted.kind)) throw refuse(400, 'Pick product or equipment.');
  if (!wanted.name || wanted.name.length > NAME_MAX) throw refuse(400, `Type the name first, at most ${NAME_MAX} characters.`);
  if (wanted.size?.length > SIZE_MAX) throw refuse(400, `The size can be up to ${SIZE_MAX} characters.`);
  if (wanted.registration && !EPA_RE.test(wanted.registration)) throw refuse(400, 'Type the EPA number as two parts, like 53883-279.');
  return wanted;
}

async function askForFinds({ body, adminId }) {
  const { kind, name, size, registration } = readRequest(body);
  const [row] = await db('item_lookups').insert({
    kind, name, findings: JSON.stringify({ registration, candidates: [] }), asked_by: adminId || null,
    find_status: 'waiting', find_size: size, find_changed_at: db.fn.now(),
  }).returning('id');
  return { id: row.id, status: 'waiting' };
}

async function readFinds(id) {
  const row = UUID_RE.test(String(id)) && await db('item_lookups').where({ id }).whereNotNull('find_status').first();
  if (!row) throw refuse(404, 'That lookup is gone. Start it again.');
  if (row.find_status === 'done') return { id: row.id, status: 'done', ...row.finds };
  const stale = Date.now() - new Date(row.find_changed_at).getTime() > STALE_MS;
  if (row.find_status !== 'failed' && !stale) return { id: row.id, status: row.find_status };
  return { id: row.id, status: 'failed', error: NO_ANSWER[row.find_status] };
}

// The oldest fresh request, taken by one runner only. One nobody answered in time already reads as failed on the screen.
async function takeNext() {
  const { rows } = await db.raw(`
    UPDATE item_lookups SET find_status = 'working', find_changed_at = now()
    WHERE id = (SELECT id FROM item_lookups WHERE find_status = 'waiting' AND find_changed_at > ?
                ORDER BY find_changed_at LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING id, kind, name, find_size, findings`, [new Date(Date.now() - STALE_MS)]);
  return rows[0] || null;
}

const half = (work) => work.then((value) => ({ value }), (error) => ({ error }));

// Both halves at once. One that fails says so by name; the other is still shown.
async function findItem(row, { findOnWeb, searchStores, vendors }) {
  const item = { name: row.name, epaReg: row.findings.registration || null, quantity: row.find_size };
  const [web, stores] = await Promise.all([
    half(findOnWeb({ kind: row.kind, name: row.name })),
    half(row.kind === 'product' ? searchStores(item, vendors) : Promise.resolve({ stores: [], best: null })),
  ]);
  for (const { error } of [web, stores]) if (error) logger.error(`[item-finds] ${row.id}: ${error.message}`);
  if (web.error && stores.error) throw web.error;
  return {
    foundAt: new Date().toISOString(), size: row.find_size,
    web: web.value || null, stores: stores.value || null, // null = that half failed
  };
}

// Answers every waiting request, then stops. Returns how many were answered and how many failed.
async function runWaiting(deps) {
  const tally = { done: 0, failed: 0 };
  for (let row = await takeNext(); row; row = await takeNext()) {
    const { value, error } = await half(findItem(row, deps));
    const status = error ? 'failed' : 'done';
    await db('item_lookups').where({ id: row.id, find_status: 'working' })
      .update({ find_status: status, finds: value ? JSON.stringify(value) : null, find_changed_at: db.fn.now() });
    tally[status] += 1;
  }
  return tally;
}

module.exports = { askForFinds, readFinds, runWaiting };
