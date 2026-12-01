'use strict';

/**
 * Signed token for the public "Already handled / close my file" confirmation
 * page in the new_lead email drip (owner 2026-11-29 /grill-me Decision 7/8).
 *
 * Separate HMAC-SHA256 namespace ("lead-drip-close:") from lead-prefill and
 * lead-consultation tokens so tokens are never interchangeable.
 * Format: <leadId>.<enrollmentId>.<exp>.<sig> (30-day TTL).
 * Fail closed when secret is missing or inputs are malformed.
 */

const crypto = require('crypto');

const TTL_SECONDS = 60 * 60 * 24 * 30;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function secret() {
  return process.env.LEAD_PREFILL_SECRET || process.env.JWT_SECRET || '';
}

function sign(leadId, enrollmentId, exp) {
  return crypto
    .createHmac('sha256', secret())
    .update(`lead-drip-close:${leadId}:${enrollmentId}:${exp}`)
    .digest('base64url');
}

function mintLeadDripCloseToken(leadId, enrollmentId, nowSec = Math.floor(Date.now() / 1000)) {
  const lid = String(leadId || '').trim();
  const eid = String(enrollmentId || '').trim();
  if (!UUID_RE.test(lid) || !UUID_RE.test(eid) || !secret()) return null;
  const exp = nowSec + TTL_SECONDS;
  const sig = sign(lid, eid, exp);
  return `${lid}.${eid}.${exp}.${sig}`;
}

function verifyLeadDripCloseToken(token, nowSec = Math.floor(Date.now() / 1000)) {
  if (!token || !secret()) return null;
  const parts = String(token).split('.');
  if (parts.length !== 4) return null;
  const [leadId, enrollmentId, rawExp, sig] = parts;
  const exp = Number(rawExp);
  if (!UUID_RE.test(leadId) || !UUID_RE.test(enrollmentId)) return null;
  if (!Number.isFinite(exp) || exp < nowSec) return null;
  const expected = sign(leadId, enrollmentId, exp);
  if (!sig || sig.length !== expected.length) return null;
  try {
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  } catch {
    return null;
  }
  return { leadId, enrollmentId, exp };
}

module.exports = {
  TTL_SECONDS,
  mintLeadDripCloseToken,
  verifyLeadDripCloseToken,
};
