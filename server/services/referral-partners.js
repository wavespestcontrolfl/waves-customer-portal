/** Cooperative local referral partners for Quick Links & dark-gated zero-PII partner heads-up SMS. */
const db = require('../models/db');
const logger = require('./logger');
const { toE164, nanpNationalDigits, nanpPhoneProblem } = require('../utils/phone');
const featureGates = require('../config/feature-gates');
const { isRealProviderSend, isAmbiguousProviderOutcome } = require('./sms-auto-send');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');

const isPartnerHeadsUpLive = () => featureGates.partnerReferralTextsLive();
const MAX_URL_LENGTH = 500;
const TEXT_SPECS = [
  { keys: ['businessName', 'business_name'], col: 'business_name', label: 'business name', max: 120, required: true },
  { keys: ['trade'], col: 'trade', label: 'trade', max: 60, required: true },
  { keys: ['contactName', 'contact_name'], col: 'contact_name', label: 'contact name', max: 80, required: false },
  { keys: ['serviceArea', 'service_area'], col: 'service_area', label: 'service area', max: 160, truncate: true },
  { keys: ['notes'], col: 'notes', label: 'notes', max: 300, truncate: true },
];
const URL_SPECS = [
  { keys: ['googleProfileUrl', 'google_profile_url'], col: 'google_profile_url', label: 'Google Business Profile URL' },
  { keys: ['websiteUrl', 'website_url'], col: 'website_url', label: 'website URL' },
];
const BOOL_SPECS = [
  { keys: ['active'], col: 'active', label: 'active' },
  { keys: ['notifySmsEnabled', 'notify_sms_enabled'], col: 'notify_sms_enabled', label: 'notifySmsEnabled' },
];
const readInputKey = (input, keys) => {
  const hit = keys.find((k) => Object.hasOwn(input, k));
  return hit ? { present: true, raw: input[hit] } : { present: false, raw: undefined };
};
const sanitizePlainAscii = (raw) => String(raw || '')
  .replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"').replace(/[\u2013\u2014]/g, '-')
  .replace(/[^\x20-\x7E]/g, ' ').replace(/\s+/g, ' ').trim();

function formatNanpDisplay(raw) {
  const digits = nanpNationalDigits(raw);
  if (!digits) return String(raw || '').trim();
  return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
}

function normalizePartnerPhone(raw) {
  const cleaned = String(raw || '').trim();
  if (!cleaned) return { error: 'phone is required' };
  if (!nanpNationalDigits(cleaned)) return { error: 'phone must be a valid 10-digit US number' };
  const problem = nanpPhoneProblem(cleaned);
  if (problem) return { error: problem };
  const phoneE164 = toE164(cleaned);
  if (!phoneE164 || !/^\+1\d{10}$/.test(phoneE164)) return { error: 'phone must be a valid 10-digit US number' };
  return { phoneE164, phoneDisplay: formatNanpDisplay(phoneE164) };
}

function validateOptionalUrl(raw, label) {
  const cleaned = String(raw || '').trim();
  if (!cleaned) return { url: null };
  if (cleaned.length > MAX_URL_LENGTH) return { error: `${label} must be ${MAX_URL_LENGTH} characters or less` };
  let parsed;
  try { parsed = new URL(cleaned); } catch {
    return { error: `${label} must be a valid absolute URL (https://...)` };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return { error: `${label} must start with http:// or https://` };
  return { url: parsed.href };
}

function applyTextSpec(spec, raw, value) {
  const trimmed = String(raw ?? '').trim();
  if (spec.truncate) {
    value[spec.col] = trimmed.slice(0, spec.max) || null;
    return null;
  }
  if (spec.required && (!trimmed || trimmed.length > spec.max)) return `${spec.label} is required (max ${spec.max} chars)`;
  if (!spec.required && trimmed.length > spec.max) return `${spec.label} must be ${spec.max} characters or less`;
  value[spec.col] = trimmed || null;
  return null;
}

function applyOptionalValidators(input, value, partial) {
  for (const spec of URL_SPECS) {
    const field = readInputKey(input, spec.keys);
    if (partial && !field.present) continue;
    const res = validateOptionalUrl(field.raw, spec.label);
    if (res.error) return res.error;
    value[spec.col] = res.url;
  }
  for (const spec of BOOL_SPECS) {
    const field = readInputKey(input, spec.keys);
    if (!field.present) continue;
    if (typeof field.raw !== 'boolean') return `${spec.label} must be true or false`;
    value[spec.col] = field.raw;
  }
  return null;
}

function validatePartnerInput(input = {}, { partial = false } = {}) {
  const value = {};
  for (const spec of TEXT_SPECS) {
    const field = readInputKey(input, spec.keys);
    if (partial && !field.present) continue;
    const err = applyTextSpec(spec, field.raw, value);
    if (err) return { error: err };
  }
  if (!partial || Object.hasOwn(input, 'phone')) {
    const phoneRes = normalizePartnerPhone(input.phone);
    if (phoneRes.error) return { error: phoneRes.error };
    value.phone = phoneRes.phoneDisplay;
    value.phone_e164 = phoneRes.phoneE164;
  }
  const optErr = applyOptionalValidators(input, value, partial);
  if (optErr) return { error: optErr };
  if (partial && Object.keys(value).length === 0) return { error: 'no valid fields to update' };
  return { value };
}

function serializePartner(row) {
  if (!row) return null;
  return {
    id: row.id, businessName: row.business_name, contactName: row.contact_name || null,
    trade: row.trade, phone: row.phone, phoneE164: row.phone_e164,
    googleProfileUrl: row.google_profile_url || null, websiteUrl: row.website_url || null,
    serviceArea: row.service_area || null, notes: row.notes || null,
    active: row.active !== false, notifySmsEnabled: row.notify_sms_enabled === true,
    createdAt: row.created_at || null, updatedAt: row.updated_at || null,
  };
}

function buildCustomerReferralText(partner, { includeLink = true } = {}) {
  const business = sanitizePlainAscii(partner.businessName || partner.business_name);
  const contact = sanitizePlainAscii(partner.contactName || partner.contact_name);
  const trade = sanitizePlainAscii(partner.trade);
  const phone = sanitizePlainAscii(partner.phone);
  const link = includeLink
    ? String(partner.googleProfileUrl || partner.google_profile_url || partner.websiteUrl || partner.website_url || '').trim()
    : '';
  const who = contact ? `${contact} at ${business}` : business;
  const leadIn = trade ? `For ${trade.toLowerCase()}, try ` : 'Try ';
  const linkPart = link ? ` (${link})` : '';
  return `${leadIn}${who}, ${phone}${linkPart}. Independent pro, not guaranteed by Waves; we trade referrals for no fee.`;
}

function buildPartnerHeadsUpText(partner) {
  const rawTrade = sanitizePlainAscii(partner.trade).toLowerCase();
  const trade = rawTrade && rawTrade.length <= 40 ? rawTrade : 'service';
  return `Waves just shared your ${trade} contact info with a homeowner who asked. They may reach out directly. Reply STOP to stop.`;
}

function toQuickLinkRow(partner) {
  const p = partner.businessName ? partner : serializePartner(partner);
  const primaryUrl = p.googleProfileUrl || p.websiteUrl || '';
  const name = p.contactName ? `${p.businessName} (${p.contactName})` : p.businessName;
  const keywords = [p.businessName, p.contactName, p.trade, p.phone, p.serviceArea, 'referral partner pro local recommend']
    .filter(Boolean).join(' ');
  return {
    id: p.id, partnerId: p.id, key: `partner:${p.id}`, name,
    businessName: p.businessName, contactName: p.contactName, trade: p.trade,
    phone: p.phone, phoneE164: p.phoneE164, url: primaryUrl,
    googleProfileUrl: p.googleProfileUrl, websiteUrl: p.websiteUrl,
    serviceArea: p.serviceArea, notifySmsEnabled: p.notifySmsEnabled,
    category: 'partners', source: 'partner',
    clause: buildCustomerReferralText(p, { includeLink: Boolean(primaryUrl) }),
    clausePhoneOnly: buildCustomerReferralText(p, { includeLink: false }),
    headsUpPreview: buildPartnerHeadsUpText(p),
    keywords,
  };
}

async function listPartners({ activeOnly = false } = {}, conn = db) {
  const q = conn('referral_partners').select('*').orderBy([{ column: 'trade' }, { column: 'business_name' }]);
  if (activeOnly) q.where({ active: true });
  return (await q).map(serializePartner);
}

async function getPartnerById(id, conn = db) {
  return serializePartner(await conn('referral_partners').where({ id }).first('*'));
}

async function createPartner(input, conn = db) {
  const { value, error } = validatePartnerInput(input, { partial: false });
  if (error) return { error, status: 400 };
  const dup = await conn('referral_partners').where({ phone_e164: value.phone_e164 }).first('id');
  if (dup) return { error: 'A referral partner with that phone number already exists', status: 409 };
  const now = new Date();
  try {
    const [inserted] = await conn('referral_partners').insert({ ...value, created_at: now, updated_at: now }).returning('*');
    return { partner: serializePartner(inserted) };
  } catch (err) {
    if (err?.code === '23505') return { error: 'A referral partner with that phone number already exists', status: 409 };
    throw err;
  }
}

function checkConsentPhoneBinding(patch, value, existing) {
  const phoneChanged = Boolean(value.phone_e164 && value.phone_e164 !== existing.phone_e164);
  if (phoneChanged && value.notify_sms_enabled === true) {
    return { error: 'Save the new phone number first, then explicitly re-enable heads-up texts for the new number', status: 400 };
  }
  if (!phoneChanged && value.notify_sms_enabled === true) {
    const rawExpected = patch.expectedPhoneE164 ?? patch.expected_phone_e164;
    if (!rawExpected) return { error: 'expectedPhoneE164 is required when enabling heads-up texts', status: 400 };
    const norm = normalizePartnerPhone(rawExpected);
    if (norm.error || norm.phoneE164 !== existing.phone_e164) {
      return { error: 'Partner phone changed; reload and confirm opt-in for the new number', status: 409, code: 'STALE_PHONE' };
    }
  }
  return null;
}

async function updatePartner(id, patch, conn = db) {
  const { value, error } = validatePartnerInput(patch, { partial: true });
  if (error) return { error, status: 400 };
  try {
    return await conn.transaction(async (trx) => {
      const existing = await trx('referral_partners').where({ id }).forUpdate().first('*');
      if (!existing) return { error: 'Referral partner not found', status: 404 };
      const bindErr = checkConsentPhoneBinding(patch, value, existing);
      if (bindErr) return bindErr;
      if (value.phone_e164 && value.phone_e164 !== existing.phone_e164) {
        const dup = await trx('referral_partners').where({ phone_e164: value.phone_e164 }).whereNot({ id }).first('id');
        if (dup) return { error: 'Another referral partner already uses that phone number', status: 409 };
        value.notify_sms_enabled = false;
      }
      const [updated] = await trx('referral_partners').where({ id }).update({ ...value, updated_at: new Date() }).returning('*');
      return { partner: serializePartner(updated) };
    });
  } catch (err) {
    if (err?.code === '23505') return { error: 'Another referral partner already uses that phone number', status: 409 };
    throw err;
  }
}

async function deletePartner(id, conn = db) {
  const deleted = await conn('referral_partners').where({ id }).del();
  return deleted ? { ok: true } : { error: 'Referral partner not found', status: 404 };
}

async function findPartnerByPhone(phone, conn = db) {
  const normalized = normalizePartnerPhone(phone);
  if (normalized.error) return null;
  const row = await conn('referral_partners')
    .where({ phone_e164: normalized.phoneE164 })
    .first('id', 'business_name', 'contact_name', 'trade', 'phone_e164', 'active');
  return row || null;
}

async function resolveInboundPartnerState({ from, customer, standaloneReply, knownCallerRecord, staffSender, recruitingReply }, conn = db) {
  if (customer || standaloneReply || knownCallerRecord || staffSender || recruitingReply) {
    return { partnerReply: null, partnerLookupFailed: false, complianceEligible: false };
  }
  try {
    const partnerReply = await findPartnerByPhone(from, conn);
    return { partnerReply, partnerLookupFailed: false, complianceEligible: Boolean(partnerReply) };
  } catch (e) {
    logger.warn(`[referral-partners] inbound lookup failed (${e?.name || 'Error'}) — keeping compliance-eligible and deferring non-compliance handling`);
    return { partnerReply: null, partnerLookupFailed: true, complianceEligible: true };
  }
}

async function handleInboundPartnerOutcome({
  partnerState, from, to, body, messageSid, numberConfig, inboundMedia,
  requireInboxMessageType, isRead, claimOwned, persisted, releaseInboundWebhook,
}, conn = db) {
  if (partnerState.partnerLookupFailed) {
    if (claimOwned && !persisted) await releaseInboundWebhook(messageSid);
    return { handled: true, status: 503, persisted: false };
  }
  if (!partnerState.partnerReply) return { handled: false };
  try {
    await recordPartnerReferralReply({
      partnerReply: partnerState.partnerReply, from, to, body, messageSid,
      numberConfig, inboundMedia, requireInboxMessageType, isRead,
    }, conn);
    return { handled: true, status: 200, persisted: true };
  } catch (e) {
    logger.error(`[referral-partners] reply persistence failed (${e?.name || 'Error'}) — deferring inbound for retry`);
    if (claimOwned && !persisted) await releaseInboundWebhook(messageSid);
    return { handled: true, status: 503, persisted: false };
  }
}

async function recordPartnerReferralReply({
  partnerReply, from, to, body, messageSid, numberConfig, inboundMedia, requireInboxMessageType, isRead = false,
}, conn = db) {
  await requireInboxMessageType('partner_referral_reply');
  const readUnified = async () => (messageSid
    ? conn('messages').where({ channel: 'sms', twilio_sid: messageSid }).first('is_read').then((r) => r?.is_read === true).catch(() => false)
    : false);
  const initialRead = Boolean(isRead || await readUnified());
  const writeRow = async (trx) => {
    if (messageSid && typeof trx.raw === 'function') {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`partner_reply:${messageSid}`]);
    }
    const existing = messageSid
      ? await excludeUnresolvedSendReservations(trx('sms_log')).where({ twilio_sid: messageSid, message_type: 'partner_referral_reply' }).first('id')
      : null;
    if (existing) return;
    await trx('sms_log').insert({
      customer_id: null, direction: 'inbound', from_phone: from, to_phone: to,
      message_body: body, twilio_sid: messageSid, status: 'received',
      message_type: 'partner_referral_reply', is_read: initialRead,
      metadata: JSON.stringify({
        locationId: numberConfig?.locationId, source: numberConfig?.type,
        referralPartnerId: partnerReply.id, referralPartnerName: partnerReply.business_name, media: inboundMedia,
      }),
    });
  };
  if (typeof conn.transaction === 'function') await conn.transaction(writeRow);
  else await writeRow(conn);
  if (!initialRead && await readUnified()) {
    await conn('sms_log').where({ twilio_sid: messageSid, message_type: 'partner_referral_reply' }).update({ is_read: true }).catch(() => {});
  }
}

function partnerHeadsUpEligibilityError(partner) {
  if (!partner) return { ok: false, status: 404, code: 'NOT_FOUND', error: 'Referral partner not found' };
  if (!partner.active) return { ok: false, status: 409, code: 'PARTNER_PAUSED', error: 'This referral partner is paused' };
  if (!partner.notifySmsEnabled) {
    return { ok: false, status: 409, code: 'PARTNER_SMS_DISABLED', error: 'Heads-up texts are turned off for this partner in Settings' };
  }
  return null;
}

function normalizeIdempotencyKey(raw) {
  const key = String(raw || '').trim();
  if (key.length < 8 || key.length > 128 || /[\s]/.test(key)) {
    return { error: 'idempotencyKey is required (8-128 non-whitespace chars)' };
  }
  return { key };
}

async function claimPartnerHeadsUp({ conn, checkGate, partnerId, idempotencyKey, adminUserId }) {
  try {
    return await conn.transaction(async (trx) => {
      if (!checkGate()) return { error: { ok: false, status: 403, code: 'GATE_DARK', error: 'Partner heads-up texts are turned off right now (GATE_PARTNER_REFERRAL_TEXTS).' } };
      const partner = serializePartner(await trx('referral_partners').where({ id: partnerId }).forUpdate().first('*'));
      const eligErr = partnerHeadsUpEligibilityError(partner);
      if (eligErr) return { error: eligErr };
      const existing = await trx('referral_partner_notifications')
        .where({ partner_id: partner.id, idempotency_key: idempotencyKey }).forUpdate().first('*');
      if (existing?.status === 'sent') {
        return { existingSent: { ok: true, sent: true, alreadySent: true, partnerId: partner.id, providerMessageId: existing.provider_message_id || null } };
      }
      if (existing && existing.status !== 'failed') {
        return { error: { ok: false, status: 409, code: 'ALREADY_IN_FLIGHT_OR_UNCERTAIN', error: 'A heads-up text for this referral is already in flight or unconfirmed.' } };
      }
      const now = new Date();
      if (existing) {
        await trx('referral_partner_notifications').where({ id: existing.id }).update({ status: 'pending', updated_at: now });
        return { partner, claimId: existing.id };
      }
      const [row] = await trx('referral_partner_notifications').insert({
        partner_id: partner.id, idempotency_key: idempotencyKey, status: 'pending',
        admin_user_id: adminUserId || null, created_at: now, updated_at: now,
      }).returning('id');
      return { partner, claimId: row.id };
    });
  } catch (err) {
    if (err?.code === '23505') return { error: { ok: false, status: 409, code: 'ALREADY_IN_FLIGHT_OR_UNCERTAIN', error: 'Duplicate heads-up text request blocked.' } };
    throw err;
  }
}

function buildRejectedHeadsUp(outcome) {
  const o = outcome || {};
  return {
    ok: false, status: o.blocked ? 409 : 502, code: o.code || (o.sent ? 'SEND_SUPPRESSED' : 'SEND_FAILED'),
    error: o.reason || o.error || 'Partner heads-up text was suppressed or not accepted by the provider',
  };
}

async function settleHeadsUpClaim(conn, claimId, outcome, body, partnerId) {
  const mark = async (patch) => {
    try {
      await conn('referral_partner_notifications').where({ id: claimId }).update({ ...patch, updated_at: new Date() });
      return true;
    } catch (err) {
      logger.error(`referral-partners claim settlement failed (${err?.code || err?.name || 'Error'})`);
      return false;
    }
  };
  if (outcome?.sent && isRealProviderSend(outcome)) {
    const providerMessageId = outcome.providerMessageId || null;
    const claimSettled = await mark({ status: 'sent', provider_message_id: providerMessageId });
    return { ok: true, sent: true, body, partnerId, providerMessageId, ...(claimSettled ? {} : { claimSettled: false }) };
  }
  if (isAmbiguousProviderOutcome(outcome)) {
    await mark({ status: 'uncertain' });
    return { ok: false, status: 502, code: 'UNCERTAIN_DELIVERY', error: 'Delivery could not be confirmed; check Messages before retrying.' };
  }
  const released = await mark({ status: 'failed' });
  const rejected = buildRejectedHeadsUp(outcome);
  return released ? rejected : { ...rejected, claimSettled: false };
}

function makeHeadsUpHandoff({ conn, lockSmsPhone, checkGate, partner }) {
  return (dispatch) => conn.transaction(async (trx) => {
    await lockSmsPhone(trx, partner.phoneE164);
    if (!checkGate()) return { ok: false, code: 'GATE_DARK', reason: 'Partner heads-up texts were turned off before send.' };
    const fresh = serializePartner(await trx('referral_partners').where({ id: partner.id }).forUpdate().first('*'));
    if (partnerHeadsUpEligibilityError(fresh) || fresh.phoneE164 !== partner.phoneE164) {
      return { ok: false, code: 'PARTNER_STATE_CHANGED', reason: 'Partner settings changed before the heads-up text was sent.' };
    }
    return dispatch(trx);
  });
}

async function sendPartnerHeadsUp({ partnerId, idempotencyKey, adminUserId = null }, deps = {}) {
  const checkGate = deps.gateLive || isPartnerHeadsUpLive;
  if (!checkGate()) {
    return { ok: false, status: 403, code: 'GATE_DARK', error: 'Partner heads-up texts are turned off right now (GATE_PARTNER_REFERRAL_TEXTS).' };
  }
  const keyRes = normalizeIdempotencyKey(idempotencyKey);
  if (keyRes.error) return { ok: false, status: 400, code: 'INVALID_IDEMPOTENCY_KEY', error: keyRes.error };

  const conn = deps.db || db;
  const lockSmsPhone = deps.lockSmsPhone || require('../utils/customer-comms-lock').lockSmsPhone;
  const claimed = await claimPartnerHeadsUp({ conn, checkGate, partnerId, idempotencyKey: keyRes.key, adminUserId });
  if (claimed.error) return claimed.error;
  if (claimed.existingSent) return claimed.existingSent;

  const { partner, claimId } = claimed;
  const body = buildPartnerHeadsUpText(partner);
  const sendCustomerMessage = deps.sendCustomerMessage || require('./messaging/send-customer-message').sendCustomerMessage;

  let outcome;
  try {
    outcome = await sendCustomerMessage({
      to: partner.phoneE164, body, channel: 'sms', audience: 'lead', purpose: 'conversational',
      identityTrustLevel: 'phone_provided_unverified',
      consentBasis: { status: 'opted_in', source: 'referral_partner_settings' },
      entryPoint: 'admin_referral_partner_headsup',
      withSmsHandoff: makeHeadsUpHandoff({ conn, lockSmsPhone, checkGate, partner }),
      metadata: {
        adminUserId: adminUserId || undefined,
        original_message_type: 'partner_referral_notice',
        referral_partner_id: partner.id,
        referral_partner_name: partner.businessName,
      },
    });
  } catch (err) {
    if (err?.providerOutcome) return settleHeadsUpClaim(conn, claimId, err.providerOutcome, body, partner.id);
    await conn('referral_partner_notifications').where({ id: claimId }).update({ status: 'uncertain', updated_at: new Date() }).catch(() => {});
    throw err;
  }
  return settleHeadsUpClaim(conn, claimId, outcome, body, partner.id);
}

module.exports = {
  formatNanpDisplay, normalizePartnerPhone, validateOptionalUrl, validatePartnerInput,
  serializePartner, buildCustomerReferralText, buildPartnerHeadsUpText, toQuickLinkRow,
  listPartners, getPartnerById, createPartner, updatePartner, deletePartner,
  findPartnerByPhone, resolveInboundPartnerState, handleInboundPartnerOutcome,
  recordPartnerReferralReply, sendPartnerHeadsUp,
};
