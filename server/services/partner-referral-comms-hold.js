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

const PARTNER_OPT_IN_REVOKE_SQL = "CASE WHEN (referral_partner_id IS NOT NULL OR partner_comms_hold = true) AND (partner_referral_meta->'direct_homeowner_opt_in') = 'true'::jsonb THEN jsonb_set(partner_referral_meta, '{direct_homeowner_opt_in}', 'false'::jsonb, false) ELSE partner_referral_meta END";

function isPartnerHoldDefiniteAbort(err) {
  return Boolean(err && err.code === 'PARTNER_REFERRAL_COMMS_HOLD' && err.definiteNotSent === true);
}

function normalizeEmailKey(value) {
  return String(value || '').trim().toLowerCase() || null;
}

function didLeadContactChange(updates, current) {
  if (updates.phone !== undefined && last10Digits(updates.phone) !== last10Digits(current.phone)) return true;
  if (updates.email !== undefined && normalizeEmailKey(updates.email) !== normalizeEmailKey(current.email)) return true;
  return updates.customer_id !== undefined && String(updates.customer_id || '') !== String(current.customer_id || '');
}

function revokePartnerOptInIfContactChanged(updates, current, rawBodyMeta) {
  const held = [updates.referral_partner_id, updates.partner_comms_hold, current.referral_partner_id, current.partner_comms_hold].some(Boolean);
  if (!held || !didLeadContactChange(updates, current)) return;
  if (rawBodyMeta?.direct_homeowner_opt_in === true) return;
  const rawMeta = updates.partner_referral_meta === undefined ? current.partner_referral_meta : updates.partner_referral_meta;
  const baseMeta = parsePartnerReferralMeta(rawMeta);
  if (baseMeta?.direct_homeowner_opt_in === true) {
    updates.partner_referral_meta = JSON.stringify({ ...baseMeta, direct_homeowner_opt_in: false });
    updates.partner_comms_hold = true;
  }
}

function sameUpdatedAt(seen, current) {
  if (!seen || !current) return false;
  return new Date(seen).getTime() === new Date(current).getTime();
}

function seenContactMatchesCurrent(seenContact, current) {
  return last10Digits(seenContact.phone) === last10Digits(current.phone)
    && normalizeEmailKey(seenContact.email) === normalizeEmailKey(current.email)
    && String(seenContact.customer_id || '') === String(current.customer_id || '');
}

function staleOptInRefusal(updates, current, reqBody) {
  const seenContact = reqBody?.seen_contact && typeof reqBody.seen_contact === 'object' ? reqBody.seen_contact : null;
  if (seenContact) {
    return seenContactMatchesCurrent(seenContact, current)
      ? null
      : { code: 409, error: 'Lead contact details changed since this view loaded. Refresh before recording homeowner opt-in.' };
  }
  const hasContactUpdate = ['phone', 'email', 'customer_id'].some((k) => updates[k] !== undefined);
  if (hasContactUpdate || sameUpdatedAt(reqBody?.seen_updated_at, current.updated_at)) return null;
  return { code: 409, error: 'Confirm the current lead contact before recording homeowner opt-in.' };
}

function guardPartnerOptInLeadUpdate(updates, current, reqBody = {}) {
  const held = [updates.referral_partner_id, updates.partner_comms_hold, current.referral_partner_id, current.partner_comms_hold].some(Boolean);
  if (!held) return null;
  const currentMeta = parsePartnerReferralMeta(current.partner_referral_meta);
  if (reqBody?.partner_referral_meta?.direct_homeowner_opt_in === true && currentMeta?.direct_homeowner_opt_in !== true) {
    const refusal = staleOptInRefusal(updates, current, reqBody);
    if (refusal) return refusal;
  }
  revokePartnerOptInIfContactChanged(updates, current, reqBody?.partner_referral_meta);
  return null;
}

function wrapEstimateEmailPartnerFence(fenceOpts, { estimate, autoSend, database, onPartnerHold } = {}) {
  if (!autoSend) return fenceOpts;
  const baseHandoff = fenceOpts?.withProviderHandoff;
  return {
    ...fenceOpts,
    withProviderHandoff: (dispatch) => {
      const wrapped = (conn, baseCheck) => dispatch(conn, async () => {
        if (baseCheck) await baseCheck();
        if (await hasHeldPartnerReferralForEstimate(conn || database, estimate)) {
          if (typeof onPartnerHold === 'function') onPartnerHold();
          throw Object.assign(new Error('Partner-referred lead requires direct homeowner opt-in before automated estimate email'), {
            providerBoundaryBlocked: true,
            code: 'PARTNER_REFERRAL_COMMS_HOLD',
          });
        }
      });
      return baseHandoff ? baseHandoff(wrapped) : wrapped(database, null);
    },
  };
}

function buildEstimateEmailBlockedResult(result, templateKey, partnerHeld) {
  if (partnerHeld) {
    return { ok: false, blocked: true, code: 'PARTNER_REFERRAL_COMMS_HOLD', error: 'partner_referral_comms_hold', template: templateKey };
  }
  return { ok: false, blocked: true, error: result?.reason || 'Email suppressed', template: templateKey };
}

function wrapAutoSendSmsPartnerOverrides(database, estimate, options, yardSmsOverrides) {
  if (options.autoSend !== true) return yardSmsOverrides;
  const existingPreCheck = yardSmsOverrides?.providerPreSendCheck;
  return {
    ...yardSmsOverrides,
    providerPreSendCheck: async (ctx = {}) => {
      if (existingPreCheck) {
        const prev = await existingPreCheck(ctx);
        if (prev && prev.ok === false) return prev;
      }
      if (await hasHeldPartnerReferralForEstimate(ctx.dbi || database, estimate)) {
        return {
          ok: false,
          code: 'PARTNER_REFERRAL_COMMS_HOLD',
          reason: 'Partner-referred lead requires direct homeowner opt-in before automated estimate SMS',
        };
      }
      return { ok: true };
    },
  };
}

async function throwIfAllAutoSendChannelsPartnerHeld({
  options, sentChannels, requestedChannels, channels, releaseGroupSiblingClaims, claimedGroupSiblings,
}) {
  if (
    options.autoSend !== true
    || sentChannels.length > 0
    || requestedChannels.length === 0
    || !requestedChannels.every((ch) => channels[ch]?.code === 'PARTNER_REFERRAL_COMMS_HOLD')
  ) {
    return;
  }
  await releaseGroupSiblingClaims(claimedGroupSiblings);
  throw Object.assign(new Error('Partner-referred lead requires direct homeowner opt-in before automated estimate delivery'), {
    statusCode: 409,
    code: 'PARTNER_REFERRAL_COMMS_HOLD',
    definiteNotSent: true,
  });
}

const { AUTOMATED_ESTIMATE_DELIVERY_CATEGORY } = require('../constants/email-replay-exclusions');

function estimateDeliveryCategories(autoSend) {
  return autoSend ? ['estimate_delivery', AUTOMATED_ESTIMATE_DELIVERY_CATEGORY] : ['estimate_delivery'];
}

async function partnerHoldReasonForAutoText(database, phone) {
  const verdict = await checkPartnerReferralCommsHold(database, { phone });
  if (verdict.unavailable) {
    throw Object.assign(new Error('Partner referral consent check unavailable'), {
      code: 'PARTNER_REFERRAL_LOOKUP_UNAVAILABLE',
      retryable: true,
    });
  }
  return verdict.held ? 'partner_referral_comms_hold' : null;
}

function currentCustomerQuoteTextPartnerPreSendCheck(database, { customer, phoneFormatted }) {
  return async ({ dbi } = {}) => {
    const held = await hasHeldPartnerReferralLead(dbi || database, {
      customerId: customer?.id,
      phone: phoneFormatted,
      email: customer?.email,
    });
    if (held) {
      return {
        ok: false,
        code: 'PARTNER_REFERRAL_COMMS_HOLD',
        reason: 'Partner-referred lead requires direct homeowner opt-in before automated quote text',
      };
    }
    return { ok: true };
  };
}

async function hasHeldPartnerReferralForEnrollment(conn, { templateKey, leadId, estimateId, customer, normalizedEmail }) {
  if (templateKey !== 'new_lead' && templateKey !== 'estimate_sent') return false;
  const verdict = await checkPartnerReferralCommsHold(conn, {
    leadId,
    estimateId,
    customerId: customer?.id,
    phone: customer?.phone,
    email: normalizedEmail,
  }, { resolveLinked: true });
  if (verdict.unavailable) {
    throw Object.assign(new Error('Partner referral consent check unavailable'), {
      code: 'PARTNER_REFERRAL_LOOKUP_UNAVAILABLE',
      retryable: true,
    });
  }
  return verdict.held;
}

module.exports = {
  ALLOWED_META_FLAGS,
  NOT_HELD_PARTNER_LEAD_ESTIMATE_SQL,
  PARTNER_OPT_IN_REVOKE_SQL,
  last10Digits,
  cleanEmail,
  parsePartnerReferralMeta,
  sanitizePartnerReferralMeta,
  isPartnerReferralCommsHeld,
  isPartnerHoldDefiniteAbort,
  revokePartnerOptInIfContactChanged,
  guardPartnerOptInLeadUpdate,
  wrapEstimateEmailPartnerFence,
  buildEstimateEmailBlockedResult,
  wrapAutoSendSmsPartnerOverrides,
  throwIfAllAutoSendChannelsPartnerHeld,
  estimateDeliveryCategories,
  partnerHoldReasonForAutoText,
  currentCustomerQuoteTextPartnerPreSendCheck,
  checkPartnerReferralCommsHold,
  hasHeldPartnerReferralLead,
  estimateHoldIdentifiers,
  checkPartnerReferralHoldForEstimate,
  hasHeldPartnerReferralForEstimate,
  hasHeldPartnerReferralForEnrollment,
};
