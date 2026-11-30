/**
 * Server-side single-device revocation store for staff JWTs (`jti` denylist).
 *
 * Pre-deploy staff tokens lack a `jti` claim and pass through until expiry so
 * deploying this does not log out active field devices. Every token minted
 * afterward carries a UUID `jti` checked here at HTTP, bearer, refresh, and
 * Socket.io auth boundaries.
 */
const db = require('../models/db');
const logger = require('./logger');

const JTI_RE = /^[A-Za-z0-9_-]{16,64}$/;
const FALLBACK_TTL_MS = 31 * 24 * 60 * 60 * 1000;

function isValidJti(jti) {
  return typeof jti === 'string' && JTI_RE.test(jti);
}

function normalizeExpiry(expiresAt, nowMs = Date.now()) {
  if (expiresAt instanceof Date && Number.isFinite(expiresAt.getTime())) {
    return expiresAt;
  }
  if (Number.isFinite(expiresAt) && expiresAt > 0) {
    return new Date(expiresAt);
  }
  return new Date(nowMs + FALLBACK_TTL_MS);
}

async function revokeStaffToken({ jti, technicianId, expiresAt }, conn = db) {
  if (!isValidJti(jti) || !technicianId) return false;
  const expDate = normalizeExpiry(expiresAt);
  await conn('staff_revoked_tokens')
    .insert({
      jti,
      technician_id: technicianId,
      expires_at: expDate,
    })
    .onConflict('jti')
    .ignore();
  // Best-effort cleanup of already-expired denylist entries so the table stays small.
  try {
    await conn('staff_revoked_tokens')
      .where('expires_at', '<', conn.fn.now())
      .del();
  } catch (err) {
    logger.warn(`[staff-token-revocation] expired-row cleanup failed (${err?.code || 'db_error'})`);
  }
  return true;
}

async function isStaffTokenRevoked(jti, conn = db) {
  if (jti === undefined) return false;
  if (!isValidJti(jti)) return true;
  const row = await conn('staff_revoked_tokens').where({ jti }).first('jti');
  return Boolean(row);
}

// Terminal-scoped 15m Tap-to-Pay handoff JWTs carry terminal_handoff_tokens.jti,
// not a staff login session jti (they still follow auth_token_version on logout-all).
async function isStaffSessionRevoked(decoded, conn = db) {
  if (!decoded || decoded.scope === 'terminal') return false;
  return isStaffTokenRevoked(decoded.jti, conn);
}

module.exports = {
  JTI_RE,
  isValidJti,
  isStaffSessionRevoked,
  isStaffTokenRevoked,
  revokeStaffToken,
};
