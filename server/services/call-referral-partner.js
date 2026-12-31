'use strict';

// Calls from a referral partner (referral_partners, active) are the partner's, never a customer's (owner 2026-12-30).
// A partner who is himself a customer, by that customer's own phone or second phone, is handled as that
// customer. A service-contact slot is not that: slots are where a partner's number used to land on the client
// he referred.
// The number is matched by findPartnerByPhone (referral-partners.js) and nowhere else. A failed read finds nobody, so
// the call is handled as any other call.

const db = require('../models/db');
const logger = require('./logger');
const { toE164, phoneIdentityKey } = require('../utils/phone');
const { canonPhoneExprSql } = require('../utils/known-caller-phone');

const jsonOf = (value) => { try { return (typeof value === 'string' ? JSON.parse(value) : value) || {}; } catch { return {}; } };

// The other side of the call. A form callback rings staff first: its bridge record holds the number it was for (the
// same record resolveCallContactPhone reads).
function contactPhoneOf(call) {
  if (!String(call?.direction || '').startsWith('outbound')) return call?.from_phone || null;
  const bridge = jsonOf(call.metadata);
  return (bridge.type === 'lead_auto_bridge' ? bridge.leadPhone : call.to_phone) || null;
}

// "Jordan at Example Plumbing": read on the screens and spoken to staff when they pick up.
function partnerLabel(partner) {
  if (!partner) return null;
  return partner.contact_name ? `${partner.contact_name} at ${partner.business_name}` : partner.business_name;
}

// secondary_phone counts however it was saved: the recorder links a call by it today, and that stays (owner's brief).
async function isCustomersOwnPhone(conn, phone) {
  const key = phoneIdentityKey(phone);
  const row = await conn('customers').whereNull('deleted_at')
    .whereRaw(`(${canonPhoneExprSql('phone')} = ? OR ${canonPhoneExprSql('secondary_phone')} = ?)`, [key, key]).first('id');
  return Boolean(row);
}

// Throws when it cannot tell: a caller that must not guess (the automatic-text hold) uses this one.
// Still a failure for whoever asked, but what they log has no phone number in it.
const withoutNumbers = (err) => { throw Object.assign(new Error(`partner call step failed (${err?.code || err?.name || 'error'})`), { code: err?.code }); };

async function activePartner(phone, conn = db) {
  const partner = await require('./referral-partners').findPartnerByPhone(phone, conn).catch(withoutNumbers);
  return partner?.active && !(await isCustomersOwnPhone(conn, partner.phone_e164).catch(withoutNumbers)) ? partner : null;
}

const readFailed = (err, nothing) => {
  // Never err.message: a Knex error carries the SQL with its bindings.
  logger.warn(`[call-referral-partner] partner read failed (${err?.code || err?.name || 'error'}); handled as any other call`);
  return nothing;
};

async function partnerForPhone(phone, conn = db) {
  if (!phone) return null;
  try { return await activePartner(phone, conn); } catch (err) { return readFailed(err, null); }
}

const partnerOnCall = (call, conn = db) => partnerForPhone(contactPhoneOf(call), conn);

// The partner on each of many calls, by call id: one read finds the few numbers worth asking about.
async function partnersOnCalls(calls, conn = db) {
  const byPhone = new Map(calls.map((call) => [call.id, toE164(contactPhoneOf(call))]).filter(([, phone]) => phone));
  if (!byPhone.size) return new Map();
  try {
    const held = await conn('referral_partners').where({ active: true }).whereIn('phone_e164', [...new Set(byPhone.values())]).pluck('phone_e164');
    const partners = new Map(await Promise.all(held.map(async (phone) => [phone, await activePartner(phone, conn)])));
    return new Map([...byPhone].map(([id, phone]) => [id, partners.get(phone)]).filter(([, partner]) => partner));
  } catch (err) { return readFailed(err, new Map()); }
}

// The link, and the copy of this call's summary on that customer's timeline (as call-customer-relink.js does for an
// operator's unlink). Only an exact copy: an entry the office wrote on stays.
async function takeOffCustomer(trx, call, procToken) {
  const unlinked = await trx('call_log').where({ id: call.id, processing_token: procToken })
    .whereRaw("NOT jsonb_exists(COALESCE(metadata, '{}'::jsonb), 'customer_link_override')")
    // The mark moves the call's recording out of that customer's messages too (conversations.js voiceCallLinkFlags).
    .update({ customer_id: null, updated_at: new Date(), metadata: trx.raw("COALESCE(metadata, '{}'::jsonb) || '{\"referral_partner_unlinked\": true}'::jsonb") });
  if (!unlinked) return;
  await trx('customer_interactions').where({ interaction_type: 'call' }).whereNull('admin_user_id')
    .whereRaw("metadata ->> 'call_log_id' = ? AND body = (SELECT call_summary FROM call_log WHERE id = ?)", [String(call.id), call.id]).del();
}

// A lead an earlier pass made on the partner's own number stays, but it is no longer this call's: the client's is (the
// office's unlink lets go of a lead the same way).
async function letGoOfPartnersLead(conn, { call, procToken, partner }) {
  const held = () => conn('call_log').where({ id: call.id, processing_token: procToken });
  const partnersLeads = () => conn('leads').whereRaw(`${canonPhoneExprSql('phone')} = ?`, [phoneIdentityKey(partner.phone_e164)]);
  await held().whereIn(conn.raw("metadata ->> 'relay_lead_id'"), partnersLeads().select(conn.raw('id::text')))
    .update({ metadata: conn.raw("metadata - 'relay_lead_id'"), updated_at: new Date() });
  await partnersLeads().where({ twilio_call_sid: call.twilio_call_sid }).whereExists(held().select('id'))
    .update({ twilio_call_sid: null, updated_at: new Date() });
}

// The start of a recording pass. `callPartner`: a partner is on the line. `referralPartner`: and no operator has said
// whose call it is, so it links to nobody; a link the call already carries (staff dialed from a profile) is taken off.
async function partnerOnPass(conn, { call, procToken, customerLinkOverride }) {
  const callPartner = await partnerOnCall(call, conn);
  const referralPartner = customerLinkOverride ? null : callPartner;
  if (referralPartner && call.customer_id) {
    call.customer_id = null;
    await conn.transaction((trx) => takeOffCustomer(trx, call, procToken)).catch(withoutNumbers);
    await require('./conversations').syncVoiceMessageForCall(call.twilio_call_sid);
  }
  if (referralPartner) await letGoOfPartnersLead(conn, { call, procToken, partner: referralPartner }).catch(withoutNumbers);
  return { callPartner, referralPartner, partnerPhone: referralPartner?.phone_e164 || null };
}

// The number the caller gave. Someone else giving a partner's number is reached on the line they called from: the
// partner's is nobody's own number (and must not become a customer's).
async function numberGiven(phone, callPartner, conn = db) {
  return !callPartner && await partnerForPhone(phone, conn) ? null : phone;
}

// The contacts named on the call, without the partner himself: his number is never saved on a customer.
function withoutPartner(contacts, partner) {
  const key = partner && phoneIdentityKey(partner.phone_e164);
  return key ? contacts.filter((contact) => phoneIdentityKey(contact?.phone) !== key) : contacts;
}

// These calls with each partner's call turned into his client's, so the client is who gets matched, shown and rung: the
// customer the call is linked to, else its lead (loadRelatedLeads, the call list's own rule). A partner's call with
// neither, or whose client cannot be read, is left out.
async function asClientCalls(calls, conn = db) {
  const partners = await partnersOnCalls(calls, conn);
  if (!partners.size) return calls;
  const clients = await clientsOf(calls.filter((call) => partners.has(call.id)), conn).catch((err) => readFailed(err, new Map()));
  return calls.flatMap((call) => {
    if (!partners.has(call.id)) return [call];
    const client = clients.get(call.id);
    const isPartner = client && phoneIdentityKey(client.phone) === phoneIdentityKey(partners.get(call.id).phone_e164);
    return client && !isPartner ? [clientCall(call, client)] : [];
  });
}

async function clientsOf(calls, conn) {
  const rows = await conn('call_log').whereIn('id', calls.map((call) => call.id))
    .select('id', 'customer_id', 'metadata', 'processing_token', 'processing_status', 'twilio_call_sid');
  const leads = await require('./call-log-analytics').loadRelatedLeads(conn, rows);
  const customers = await conn('customers').whereIn('id', rows.map((row) => row.customer_id).filter(Boolean)).select('id', 'first_name', 'last_name', 'phone');
  const customerById = new Map(customers.map((customer) => [customer.id, customer]));
  const named = (lead) => (lead?.first_name || lead?.last_name ? lead : null);
  return new Map(rows.map((row) => [row.id, customerById.get(row.customer_id) || named(leads.get(row.id))]));
}

function clientCall(call, { first_name, last_name, phone }) {
  const caller = { first_name, last_name, name_full: [first_name, last_name].filter(Boolean).join(' ') };
  return { ...call, from_phone: phone, to_phone: phone, ai_extraction_enriched: { ...jsonOf(call.ai_extraction_enriched), caller } };
}

// Leads this call may touch: `partnerPhone` is null unless a partner is on the line.
const notOnPartnersNumber = (query, partnerPhone) => (partnerPhone
  ? query.whereRaw(`${canonPhoneExprSql('phone')} <> ?`, [phoneIdentityKey(partnerPhone)]) : query);

module.exports = { numberGiven, contactPhoneOf, withoutNumbers, activePartner, partnerLabel, partnerForPhone, partnerOnCall, partnersOnCalls, partnerOnPass, withoutPartner, notOnPartnersNumber, asClientCalls };
