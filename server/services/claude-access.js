'use strict';

/**
 * The owner's Claude key and what it may reach (owner "Read and change access. All access." and "Yes." 2026-12-28).
 *
 * The key is an MCP admin key (mcp-admin-key.js: type 'mcp_read', refused by every staff verifier) that also says
 * `access: 'full'`. It works only while its row here says so, read again on every request: the switch is on, it is the
 * newest key and it has not run out. A key without that claim (ops/agents/mint-mcp-admin-key.js) keeps its short list.
 *
 * Look-ups, and changes (claude-changes.js) while "Make changes" is on: the owner taps each one while "Ask me first" is on,
 * and they happen right away once he turns it off. Areas (claude-access-areas.js) are on until the owner turns one off.
 */
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const config = require('../config');
const db = require('../models/db');
const { gateEnvValue } = require('../config/feature-gates');
const { MCP_KEY_TYPE, mcpKeyEligible } = require('./mcp-admin-key');
const { sessionMfaBlock } = require('./staff-mfa');
const { barAuthorization } = require('./glasses-pass');
const { AREAS } = require('./claude-access-areas');
const { newState, redactSecrets } = require('../utils/signed-link-redaction');
const { maskCardNumbers } = require('../utils/note-secret-scrubber');

const KEY_DAYS = 30;
const FULL = 'full';

function shown(row) {
  const live = Boolean(row?.key_id) && new Date(row.key_expires_at) > new Date();
  return {
    on: row ? row.is_on : true,
    changes: row ? row.changes_on : true,
    asksFirst: row ? row.asks_first : true,
    key: live ? { endsAt: row.key_expires_at, lastUsedAt: row.last_used_at } : null,
    areas: AREAS.map(({ id, label }) => ({ id, label, on: !(row?.areas_off || []).includes(id) })),
  };
}

async function read(technicianId) {
  return shown(await db('claude_access').where({ technician_id: technicianId }).first());
}

/** A new key; the one before it stops. The key is in this answer only. */
async function makeKey(tech, staffToken) {
  const keyId = crypto.randomUUID();
  const fresh = { key_id: keyId, key_expires_at: db.raw(`now() + interval '${KEY_DAYS} days'`), last_used_at: null, updated_at: db.fn.now() };
  const [row] = await db('claude_access').insert({ technician_id: tech.id, ...fresh }).onConflict('technician_id').merge(fresh).returning('*');
  const key = jwt.sign({
    type: MCP_KEY_TYPE, access: FULL, technicianId: tech.id, tokenVersion: Number(tech.auth_token_version), jti: keyId,
    ...(staffToken?.mfa === true ? { mfa: true } : {}),
  }, config.jwt.secret, { algorithm: 'HS256', expiresIn: `${KEY_DAYS}d` });
  return { key, access: shown(row) };
}

async function save(technicianId, { on, changes, asksFirst, areasOff }) {
  const change = {
    ...(on === undefined ? {} : { is_on: on }),
    ...(changes === undefined ? {} : { changes_on: changes }),
    ...(asksFirst === undefined ? {} : { asks_first: asksFirst }),
    ...(areasOff === undefined ? {} : { areas_off: JSON.stringify(areasOff) }),
    updated_at: db.fn.now(),
  };
  const [row] = await db('claude_access').insert({ technician_id: technicianId, ...change }).onConflict('technician_id').merge(change).returning('*');
  return shown(row);
}

async function deleteKey(technicianId) {
  await db('claude_access').where({ technician_id: technicianId })
    .update({ key_id: null, key_expires_at: null, last_used_at: null, updated_at: db.fn.now() });
  return read(technicianId);
}

/** Who holds this full key and what is off for it, or null when it may not come in. A database error throws. */
async function holderOf(decoded, tech) {
  if (!mcpKeyEligible(tech, decoded.tokenVersion) || sessionMfaBlock(decoded, tech)) return null;
  const [row] = await db('claude_access').where({ technician_id: tech.id, key_id: decoded.jti, is_on: true })
    .where('key_expires_at', '>', db.fn.now()).update({ last_used_at: db.fn.now() }).returning(['areas_off', 'changes_on', 'asks_first']);
  return row ? { id: tech.id, tech, full: true, areasOff: row.areas_off, canChange: row.changes_on && gateEnvValue('GATE_IB_PLATFORM'), asksFirst: row.asks_first !== false, authorization: () => barAuthorization({ tech, sid: decoded.jti, mfa: decoded.mfa === true }) } : null;
}

const HIDDEN = '[removed]';
const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
// A field that names a bank account, routing or Social Security number. Its last four stay, and so does a bank's name.
const BANK_FIELD_RE = /routing_?(number|no|num)|aba_?number|bank_?account_?(number|no|num)|^iban$|^(ssn|social_?security(_?number)?)$/i;
// The same said in words: "routing number is 063100277", "acct # 000123456789", "123-45-6789".
const BANK_WORDS_RE = /\b((?:routing|aba|account|acct)(?:\s*(?:number|num|no\.?|#))?\s*(?:is|:|=|-)?\s*)\d(?:[ -]?\d){7,16}\b/gi;
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g;

function hideNumbers(text) {
  if (UUID_RE.test(text)) return text;
  return (maskCardNumbers(text) ?? text).replace(BANK_WORDS_RE, `$1${HIDDEN}`).replace(SSN_RE, HIDDEN);
}

// A record's own id can look like a card number; it stays, or the next look-up could not name the record.
function hideMoneyNumbers(value, key = '') {
  if (value === null || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map((item) => hideMoneyNumbers(item, key));
  if (typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, hideMoneyNumbers(item, name)]));
  if (BANK_FIELD_RE.test(key)) return HIDDEN;
  if (/(^|_)ids?$|Ids?$/.test(key)) return value;
  const text = String(value);
  const clean = hideNumbers(text);
  return clean === text ? value : clean;
}

/** What Claude may see of an answer: everything but passwords, keys, signed links, card, bank and Social Security numbers. */
const clean = (result) => hideMoneyNumbers(redactSecrets(JSON.parse(JSON.stringify(result)), newState()));

const isFullKey = (decoded) => decoded?.access === FULL;

module.exports = { KEY_DAYS, read, makeKey, save, deleteKey, holderOf, isFullKey, clean };
