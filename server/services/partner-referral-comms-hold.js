'use strict';

/**
 * Hard automated-communications hold for partner-introduced leads (owner
 * 2026-12-18 "ok do tehse"; TCPA & consent guard from Fable 5.2 + Astra 6.3).
 *
 * A lead introduced by a third-party trade partner (mowing crew, pool route,
 * landscaper, home watch) has `leads.referral_partner_id IS NOT NULL` and durable
 * `leads.partner_comms_hold = true` (which survives partner deletion). That
 * homeowner has NOT directly opted in to Waves automated texts or emails, so
 * ALL automated outreach stays hard-blocked until strict boolean
 * `partner_referral_meta.direct_homeowner_opt_in === true`.
 *
 * `checkPartnerReferralCommsHold` distinguishes confirmed holds (`{ held: true, unavailable: false }`)
 * from transient DB lookup errors (`{ held: true, unavailable: true }`) so retryable
 * callers defer instead of permanently cancelling legitimate sequences.
 */

const logger = require('./logger');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_META_FLAGS = Object.freeze([
  'homeowner_permission_confirmed',
  'turf_boundary_acknowledged',
  'direct_homeowner_opt_in',
]);

const NOT_HELD_PARTNER_LEAD_ESTIMATE_SQL = `NOT EXISTS (
  SELECT 1 FROM leads l
  WHERE (l.referral_partner_id IS NOT NULL OR l.partner_comms_hold = true)
    AND (l.partner_referral_meta->'direct_homeowner_opt_in') IS DISTINCT FROM 'true'::jsonb
    AND (
      l.estimate_id = estimates.id
      OR (estimates.estimate_data->>'lead_id' IS NOT NULL AND l.id::text = estimates.estimate_data->>'lead_id')
      OR (estimates.customer_id IS NOT NULL AND l.customer_id = estimates.customer_id)
      OR (
        COALESCE(estimates.customer_phone, '') <> ''
        AND LENGTH(regexp_replace(COALESCE(estimates.customer_phone, ''), '[^0-9]', '', 'g')) >= 10
        AND RIGHT(regexp_replace(COALESCE(l.phone, ''), '[^0-9]', '', 'g'), 10)
          = RIGHT(regexp_replace(COALESCE(estimates.customer_phone, ''), '[^0-9]', '', 'g'), 10)
      )
      OR (
        COALESCE(BTRIM(estimates.customer_email), '') <> ''
        AND LOWER(BTRIM(COALESCE(l.email, ''))) = LOWER(BTRIM(estimates.customer_email))
      )
    )
)`;

function parsePartnerReferralMeta(raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function sanitizePartnerReferralMeta(raw) {
  const obj = parsePartnerReferralMeta(raw);
  if (!obj) return null;
  const out = {};
  for (const key of ALLOWED_META_FLAGS) {
    if (typeof obj[key] === 'boolean') out[key] = obj[key];
  }
  return Object.keys(out).length ? out : null;
}

function isPartnerReferralCommsHeld(lead) {
  if (!lead) return false;
  if (lead.referral_partner_id == null && lead.partner_comms_hold !== true) return false;
  const meta = parsePartnerReferralMeta(lead.partner_referral_meta);
  return meta?.direct_homeowner_opt_in !== true;
}

function last10Digits(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : null;
}

function cleanEmail(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return s && s.includes('@') ? s : null;
}

function validUuid(raw) {
  const s = String(raw || '').trim();
  return UUID_RE.test(s) ? s : null;
}

function collectNormalized(single, list, fn) {
  const vals = [single, ...(Array.isArray(list) ? list : [])];
  return [...new Set(vals.map(fn).filter(Boolean))];
}

function extractHoldIdentifiers({ leadId, leadIds, estimateId, estimateIds, customerId, customerIds, phone, phones, email, emails } = {}) {
  return {
    leadUuids: collectNormalized(leadId, leadIds, validUuid),
    estUuids: collectNormalized(estimateId, estimateIds, validUuid),
    custUuids: collectNormalized(customerId, customerIds, validUuid),
    phones10: collectNormalized(phone, phones, last10Digits),
    normEmails: collectNormalized(email, emails, cleanEmail),
  };
}

function mergeUnique(arr, val) {
  if (val && !arr.includes(val)) arr.push(val);
}

async function enrichLinkedIdentifiers(conn, ids) {
  if (ids.leadUuids.length) {
    const leadRow = await conn('leads').whereIn('id', ids.leadUuids).first('phone', 'email', 'customer_id', 'estimate_id');
    if (leadRow) {
      mergeUnique(ids.phones10, last10Digits(leadRow.phone));
      mergeUnique(ids.normEmails, cleanEmail(leadRow.email));
      mergeUnique(ids.custUuids, validUuid(leadRow.customer_id));
      mergeUnique(ids.estUuids, validUuid(leadRow.estimate_id));
    }
  }
  if (ids.estUuids.length) {
    const estRow = await conn('estimates').whereIn('id', ids.estUuids).first('customer_id', 'customer_phone', 'customer_email', 'estimate_data');
    if (estRow) {
      const estMeta = parsePartnerReferralMeta(estRow.estimate_data);
      mergeUnique(ids.leadUuids, validUuid(estMeta?.lead_id));
      mergeUnique(ids.custUuids, validUuid(estRow.customer_id));
      mergeUnique(ids.phones10, last10Digits(estRow.customer_phone));
      mergeUnique(ids.normEmails, cleanEmail(estRow.customer_email));
    }
  }
  if (ids.custUuids.length && !ids.phones10.length) {
    const custRow = await conn('customers').whereIn('id', ids.custUuids).first('phone', 'email');
    if (custRow) {
      mergeUnique(ids.phones10, last10Digits(custRow.phone));
      mergeUnique(ids.normEmails, cleanEmail(custRow.email));
    }
  }
}

/**
 * Checks whether any matching lead (including soft-deleted leads, so removing a
 * referral from the pipeline never releases queued automated outreach without
 * homeowner consent) is a partner-referred lead without strict boolean
 * direct_homeowner_opt_in === true.
 * Returns `{ held: boolean, unavailable: boolean }`.
 * Fails CLOSED (`{ held: true, unavailable: true }`) on DB error so callers can
 * refuse dispatch while deferring retryable sequences rather than cancelling them.
 */
async function checkPartnerReferralCommsHold(conn, identifiers = {}, { resolveLinked = false } = {}) {
  const ids = extractHoldIdentifiers(identifiers);
  if (!ids.leadUuids.length && !ids.estUuids.length && !ids.custUuids.length && !ids.phones10.length && !ids.normEmails.length) {
    return { held: false, unavailable: false };
  }
  if (!conn) return { held: true, unavailable: true };
  try {
    if (resolveLinked) await enrichLinkedIdentifiers(conn, ids);
    const row = await conn('leads')
      .where((qb) => qb.whereNotNull('referral_partner_id').orWhere('partner_comms_hold', true))
      .whereRaw("(partner_referral_meta->'direct_homeowner_opt_in') IS DISTINCT FROM 'true'::jsonb")
      .where((qb) => {
        for (const id of ids.leadUuids) qb.orWhere('id', id);
        for (const estId of ids.estUuids) qb.orWhere('estimate_id', estId);
        for (const custId of ids.custUuids) qb.orWhere('customer_id', custId);
        for (const p of ids.phones10) {
          qb.orWhereRaw("RIGHT(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ?", [p]);
        }
        for (const e of ids.normEmails) {
          qb.orWhereRaw("LOWER(BTRIM(COALESCE(email, ''))) = ?", [e]);
        }
      })
      .first('id', 'referral_partner_id', 'partner_comms_hold', 'partner_referral_meta');
    return { held: isPartnerReferralCommsHeld(row), unavailable: false };
  } catch (err) {
    logger.warn(`[partner-referral-hold] lookup failed (fail closed): ${(err && (err.code || err.name)) || 'error'}`);
    return { held: true, unavailable: true };
  }
}

async function hasHeldPartnerReferralLead(conn, identifiers = {}, opts = {}) {
  const verdict = await checkPartnerReferralCommsHold(conn, identifiers, opts);
  return verdict.held;
}

function estimateHoldIdentifiers(estimate, opts = {}) {
  const e = estimate || {};
  const data = parsePartnerReferralMeta(e.estimate_data || e.estimateData);
  return {
    leadId: data ? data.lead_id : null,
    estimateId: e.id,
    customerId: e.customer_id,
    phones: [e.customer_phone, e.customerPhone, opts.extraPhone],
    emails: [e.customer_email, e.customerEmail, opts.email],
  };
}

async function checkPartnerReferralHoldForEstimate(conn, estimate, opts = {}) {
  return checkPartnerReferralCommsHold(conn, estimateHoldIdentifiers(estimate, opts));
}

async function hasHeldPartnerReferralForEstimate(conn, estimate, opts = {}) {
  const verdict = await checkPartnerReferralHoldForEstimate(conn, estimate, opts);
  return verdict.held;
}

async function hasHeldPartnerReferralForEnrollment(conn, { templateKey, leadId, estimateId, customer, normalizedEmail }) {
  if (templateKey !== 'new_lead' && templateKey !== 'estimate_sent') return false;
  return hasHeldPartnerReferralLead(conn, {
    leadId,
    estimateId,
    customerId: customer?.id,
    phone: customer?.phone,
    email: normalizedEmail,
  }, { resolveLinked: true });
}

module.exports = {
  ALLOWED_META_FLAGS,
  NOT_HELD_PARTNER_LEAD_ESTIMATE_SQL,
  last10Digits,
  cleanEmail,
  parsePartnerReferralMeta,
  sanitizePartnerReferralMeta,
  isPartnerReferralCommsHeld,
  checkPartnerReferralCommsHold,
  hasHeldPartnerReferralLead,
  estimateHoldIdentifiers,
  checkPartnerReferralHoldForEstimate,
  hasHeldPartnerReferralForEstimate,
  hasHeldPartnerReferralForEnrollment,
};
