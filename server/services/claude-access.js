'use strict';

/**
 * The owner's Claude key and what it may reach (owner "Read and change access. All access." and "Yes." 2026-12-28).
 *
 * The key is an MCP admin key (mcp-admin-key.js: type 'mcp_read', refused by every staff verifier) that also says
 * `access: 'full'`. Each place that saves a key has its own by name (owner "Yes." 2026-12-30), and renewing or deleting
 * one leaves the others alone. It works only while its row says so, read again on every request: the switch is on and it is
 * the newest key of that name. It has no end date (owner "Yes. Let's do a no end date." 2026-12-31). A key without that
 * claim (ops/agents/mint-mcp-admin-key.js) keeps its short list and its 30 days.
 *
 * Look-ups, and changes (claude-changes.js) while "Make changes" is on: the owner taps each one while "Ask me first" is on,
 * and they happen right away once he turns it off. Areas and connections (claude-access-areas.js) are on until the owner turns one off.
 */
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const config = require('../config');
const db = require('../models/db');
const { gateEnvValue, isEnabled } = require('../config/feature-gates');
const { MCP_KEY_TYPE, MCP_CARDS_KEY_TYPE, FULL_ACCESS, pastItsEnd, mcpKeyEligible } = require('./mcp-admin-key');
const { sessionMfaBlock } = require('./staff-mfa');
const { barAuthorization } = require('./glasses-pass');
const { AREAS, CONNECTIONS } = require('./claude-access-areas');
const { newState, redactSecrets } = require('../utils/signed-link-redaction');
const { hideMoneyNumbers } = require('../utils/money-number-redaction');

// claude_access_keys.key_expires_at of a key with no end date. A row from before may hold a day that has passed: that key is dead.
const NO_END = 'infinity';
/** All a cards-only key gets beside the look-ups (owner "Okay, go." 2026-12-30). A list of what it may, so a new tool is never its own
 * until someone adds it here. Nothing on it changes a business record: suggest_change makes a card, whatever "Ask me first" says. */
const CARDS_ONLY_TOOLS = Object.freeze(['find_changes', 'suggest_change', 'list_checks', 'answer_check', 'start_answer']);

const switches = (list, off = []) => list.map(({ id, label }) => ({ id, label, on: !off.includes(id) }));

function shown(row, keys) {
  return {
    on: row ? row.is_on : true,
    changes: row ? row.changes_on : true,
    asksFirst: row ? row.asks_first : true,
    keys: keys.map((key) => ({ id: key.id, name: key.name, cardsOnly: key.cards_only, endsAt: key.key_expires_at === Infinity ? null : key.key_expires_at, lastUsedAt: key.last_used_at })),
    areas: switches(AREAS, row?.areas_off),
    connections: switches(CONNECTIONS, row?.connections_off),
  };
}

async function read(technicianId) {
  const [row, keys] = await Promise.all([
    db('claude_access').where({ technician_id: technicianId }).first(),
    db('claude_access_keys').where({ technician_id: technicianId }).orderByRaw('lower(name)'),
  ]);
  return shown(row, keys);
}

function freshKey() {
  return { key_id: crypto.randomUUID(), key_expires_at: NO_END, last_used_at: null, updated_at: db.fn.now() };
}

/** The key is in this answer only. */
async function handOver(tech, staffToken, keyId, cardsOnly) {
  const key = jwt.sign({
    type: cardsOnly ? MCP_CARDS_KEY_TYPE : MCP_KEY_TYPE, access: FULL_ACCESS, technicianId: tech.id, tokenVersion: Number(tech.auth_token_version), jti: keyId,
    ...(staffToken?.mfa === true ? { mfa: true } : {}),
  }, config.jwt.secret, { algorithm: 'HS256' });
  return { key, access: await read(tech.id) };
}

/** Another key, or null when the name is taken. The others keep working. */
async function makeKey(tech, staffToken, name, cardsOnly = false) {
  const fresh = freshKey();
  await db('claude_access').insert({ technician_id: tech.id }).onConflict('technician_id').ignore();
  const made = await db('claude_access_keys').insert({ technician_id: tech.id, name, cards_only: cardsOnly, ...fresh }).onConflict(db.raw('(technician_id, lower(name))')).ignore().returning('id');
  return made.length ? handOver(tech, staffToken, fresh.key_id, cardsOnly) : null;
}

// The one key from before keys had names. Cleared so that a server put back to the old version cannot revive it.
const forgetOldKey = (trx, technicianId) => trx('claude_access').where({ technician_id: technicianId }).update({ key_id: null, key_expires_at: null });

/** A new key under the same name; the one before it stops. Null when there is no such key. */
async function renewKey(tech, staffToken, id, cardsOnly = false) {
  const fresh = freshKey();
  const renewed = await db.transaction(async (trx) => {
    await forgetOldKey(trx, tech.id);
    return trx('claude_access_keys').where({ technician_id: tech.id, id, cards_only: cardsOnly }).update(fresh);
  });
  return renewed ? handOver(tech, staffToken, fresh.key_id, cardsOnly) : null;
}

async function save(technicianId, { on, changes, asksFirst, areasOff, connectionsOff }) {
  const change = {
    ...(on === undefined ? {} : { is_on: on }),
    ...(changes === undefined ? {} : { changes_on: changes }),
    ...(asksFirst === undefined ? {} : { asks_first: asksFirst }),
    ...(areasOff === undefined ? {} : { areas_off: JSON.stringify(areasOff) }),
    ...(connectionsOff === undefined ? {} : { connections_off: JSON.stringify(connectionsOff) }),
    updated_at: db.fn.now(),
  };
  await db('claude_access').insert({ technician_id: technicianId, ...change }).onConflict('technician_id').merge(change);
  return read(technicianId);
}

async function deleteKey(technicianId, id) {
  await db.transaction(async (trx) => {
    await forgetOldKey(trx, technicianId);
    await trx('claude_access_keys').where({ technician_id: technicianId, id }).del();
  });
  return read(technicianId);
}

/** Who holds this full key and what is off for it, or null when it may not come in. A database error throws. */
async function holderOf(decoded, tech) {
  if (!mcpKeyEligible(tech, decoded.tokenVersion) || sessionMfaBlock(decoded, tech)) return null;
  const row = await db('claude_access').where({ technician_id: tech.id, is_on: true }).first();
  const [used] = !row ? [] : await db('claude_access_keys').where({ technician_id: tech.id, key_id: decoded.jti })
    .where('key_expires_at', ...(pastItsEnd(decoded) ? ['=', NO_END] : ['>', db.fn.now()])).update({ last_used_at: db.fn.now() }).returning('cards_only');
  const cardsOnly = used?.cards_only || decoded.type === MCP_CARDS_KEY_TYPE;
  return used ? { id: tech.id, tech, full: true, areasOff: [...row.areas_off, ...row.connections_off], canChange: row.changes_on && gateEnvValue('GATE_IB_PLATFORM'), asksFirst: cardsOnly || row.asks_first !== false, only: cardsOnly ? CARDS_ONLY_TOOLS : null, authorization: () => barAuthorization({ tech, sid: decoded.jti, mfa: decoded.mfa === true }) } : null;
}

/** Whether Claude may ask him for a change now, and whether a cards-only key still works to do it with. */
async function mayAsk(technicianId) {
  const on = gateEnvValue('GATE_IB_PLATFORM') && isEnabled('mcpAdminRead')
    && await db('claude_access').where({ technician_id: technicianId, is_on: true, changes_on: true }).first('technician_id');
  const key = on && await db('claude_access_keys').where({ technician_id: technicianId, cards_only: true }).where('key_expires_at', '>', db.fn.now()).first('id');
  return { on: Boolean(on), key: Boolean(key) };
}

/** What Claude may see of an answer: everything but passwords, keys, signed links, card, bank and Social Security numbers. */
const clean = (result) => hideMoneyNumbers(redactSecrets(JSON.parse(JSON.stringify(result)), newState()));

module.exports = { CARDS_ONLY_TOOLS, read, makeKey, renewKey, save, deleteKey, holderOf, mayAsk, clean };
