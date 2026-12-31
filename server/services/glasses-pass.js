'use strict';

/**
 * The pass that lets one iPhone send commands from the glasses while it is locked (owner 2026-12-21). The locked Waves
 * Admin app has no staff sign-in: the page sleeps. The signed-in page asks for this pass and hands it to the app, which
 * keeps it in the Keychain of that iPhone.
 *
 * Its type is PASS_TYPE, never 'access', so every staff verifier refuses it with no change of its own, exactly as
 * mcp-admin-key.js explains: a new scope on an access token would still be a full staff sign-in. It opens three doors
 * (routes/glasses-commands.js) and nothing else.
 *
 * Read again on every request: the row (one iPhone can be shut out alone), the sign-in it came from (sign-out ends it),
 * the account (active, the owner or a technician, no forced password change), its role, the token version (a password change ends it) and the
 * two-step proof of that sign-in. It lives PASS_DAYS and is renewed each time the page opens;
 * one that ended (a week without the page, a password change) works again only when he turns it on.
 */
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const config = require('../config');
const db = require('../models/db');
const { mcpKeyEligible, accountStands } = require('./mcp-admin-key');
const { sessionMfaBlock } = require('./staff-mfa');
const { isStaffSessionRevoked, isValidJti } = require('./staff-token-revocation');

const PASS_TYPE = 'glasses_pass';
const PASS_DAYS = 7;
const BAR_TOKEN_TTL = '5m';

/** The owner's login, and since 2026-12-30 a technician's ("they should have access to the glasses"). It acts for that login
 * and no more: a technician's words run in the technician's own bar. */
const mayHold = (tech, tokenVersion) => (tech?.role === 'technician' ? accountStands(tech, tokenVersion) : mcpKeyEligible(tech, tokenVersion));

// Only a sign-in with its own id: its sign-out is remembered for 30 days, longer than a pass lives.
const sidOf = (staffToken) => (isValidJti(staffToken?.sid) ? staffToken.sid : null);

function sign(row, tech, staffToken) {
  return jwt.sign({ type: PASS_TYPE, passId: row.id, technicianId: tech.id, tokenVersion: Number(tech.auth_token_version), sid: row.session_sid, role: tech.role,
    ...(staffToken.mfa === true ? { mfa: true } : {}) }, config.jwt.secret, { algorithm: 'HS256', expiresIn: `${PASS_DAYS}d` });
}

/** This sign-in's pass, renewed; with `turnOn` a new one when there is none. Null = off on this iPhone. */
async function issue(tech, staffToken, { turnOn = false } = {}) {
  const sid = sidOf(staffToken);
  if (!sid) return null;
  const until = db.raw(`now() + interval '${PASS_DAYS} days'`);
  const renew = async () => {
    const mine = db('glasses_passes').where({ session_sid: sid, technician_id: tech.id }).whereNull('ended_at');
    if (!turnOn) mine.where({ token_version: tech.auth_token_version }).where('expires_at', '>', db.fn.now());
    return (await mine.update({ expires_at: until, token_version: tech.auth_token_version }).returning('*'))[0];
  };
  let row = await renew();
  if (!row && turnOn) {
    [row] = await db('glasses_passes').insert({ technician_id: tech.id, session_sid: sid, token_version: tech.auth_token_version, expires_at: until })
      .onConflict(db.raw('(session_sid) WHERE ended_at IS NULL')).ignore().returning('*');
    row = row || await renew(); // two taps at once: the other one made it
  }
  return row ? { pass: sign(row, tech, staffToken), expiresAt: row.expires_at } : null;
}

/** Ends this iPhone's pass, or with `passId` one of his other iPhones'. */
async function end(technicianId, { staffToken, passId }) {
  return db('glasses_passes').where({ technician_id: technicianId, ...(passId ? { id: passId } : { session_sid: sidOf(staffToken) || '' }) })
    .whereNull('ended_at').update({ ended_at: db.fn.now() });
}

/** The iPhones whose pass works now. A sign-out or a password change ends a pass without touching its row. */
async function list(technicianId, staffToken) {
  const rows = await db('glasses_passes as p').join('technicians as t', 't.id', 'p.technician_id').where({ 'p.technician_id': technicianId })
    .whereRaw('p.token_version = t.auth_token_version').whereNull('p.ended_at').where('p.expires_at', '>', db.fn.now())
    .whereNotExists(db('staff_revoked_tokens as r').whereRaw('r.jti = p.session_sid').select(db.raw('1')))
    .orderBy('p.created_at').select('p.id', 'p.session_sid', 'p.created_at', 'p.last_used_at');
  return rows.map((row) => ({ id: row.id, thisPhone: row.session_sid === sidOf(staffToken), since: row.created_at, lastUsedAt: row.last_used_at }));
}

/** Who holds this pass: { tech, passId, sid, mfa }, or null when it is dead for any reason. A database error throws. */
async function holderOf(token) {
  let decoded;
  try { decoded = jwt.verify(token, config.jwt.secret, { algorithms: ['HS256'] }); } catch { return null; }
  if (decoded?.type !== PASS_TYPE || !Number.isInteger(decoded.tokenVersion) || !isValidJti(decoded.sid)) return null;
  const [pass] = await db('glasses_passes').where({ id: decoded.passId, technician_id: decoded.technicianId, session_sid: decoded.sid })
    .whereNull('ended_at').where('expires_at', '>', db.fn.now()).update({ last_used_at: db.fn.now() }).returning('id');
  if (!pass) return null;
  const tech = await db('technicians').where({ id: decoded.technicianId }).first();
  // A pass made before 2026-12-30 names no role: it is the owner's. A role that changed ends it.
  if (tech?.role !== (decoded.role || 'admin') || !mayHold(tech, decoded.tokenVersion)) return null;
  if (sessionMfaBlock(decoded, tech) || await isStaffSessionRevoked({ sid: decoded.sid })) return null;
  return { tech, passId: decoded.passId, sid: decoded.sid, mfa: decoded.mfa === true };
}

/**
 * The sign-in the bar's own screen reads need while it answers (admin-read-tools.js sends it to this same server as the
 * request's own login). Made after the pass was checked, lives five minutes, and never leaves the server.
 */
function barAuthorization({ tech, sid, mfa }) {
  const token = jwt.sign({ type: 'access', technicianId: tech.id, role: tech.role, name: tech.name, jti: crypto.randomUUID(), sid,
    tokenVersion: Number(tech.auth_token_version), ...(mfa ? { mfa: true } : {}) }, config.jwt.secret, { algorithm: 'HS256', expiresIn: BAR_TOKEN_TTL });
  return `Bearer ${token}`;
}

module.exports = { PASS_TYPE, PASS_DAYS, issue, end, list, mayHold, holderOf, barAuthorization };
