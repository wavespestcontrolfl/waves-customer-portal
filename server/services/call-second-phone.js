'use strict';

// A customer's second phone (customers.secondary_phone), once STAFF saved it, names and links that customer on a call.
// The number an email wrote there (email-contact-intake.js) earns nothing: only the office's own save stamps it.
//
// A call linked this way is held like any other unconfirmed link (call-crm-address-link.js): no text, no email, no
// change to the account or to a visit that exists. GATE_CALL_SECOND_PHONE_BOOKING lets it make ONE new visit, whose
// confirmation and reminders go where the office's own bookings send them: the main phone, never the calling number.

const { phoneIdentityKey } = require('../utils/phone');
const { canonPhoneExprSql, KNOWN_CALLER_PHONE_COLS } = require('../utils/known-caller-phone');
const { NOT_EXPLICITLY_UNLINKED_SQL } = require('../utils/call-link-override');
const { lockTriageCall } = require('../utils/triage-locks');
const { lockSmsPhone } = require('../utils/customer-comms-lock');
const { phoneOwners } = require('./call-crm-address-link');
const { firstExternalPhone } = require('./external-phone');
const newNumber = require('./call-new-number-booking');

const STAFF_SAVED_KEY = 'staff_saved_second_phone';
const LINK_KEY = 'second_phone_link';
const parse = (v) => { try { return typeof v === 'string' ? JSON.parse(v) || {} : v || {}; } catch { return {}; } };
const keyOf = (phone) => phoneIdentityKey(String(phone || ''));
const isOutbound = (call) => String(call?.direction || '').startsWith('outbound');

// What a staff save writes with the number, in the same UPDATE. Blank, or any other number, takes the old stamp away.
function staffSavedPrefs(rawPrefs, phone, by) {
  const { [STAFF_SAVED_KEY]: _old, ...prefs } = parse(rawPrefs);
  const key = keyOf(phone);
  return key && by ? { ...prefs, [STAFF_SAVED_KEY]: { phone_key: key, by: String(by), at: new Date().toISOString() } } : prefs;
}

// The office is saving this customer: a save that names the second phone (even the number already there) is their word.
function stampStaffSave(updates, lockedRow, by) {
  if (updates.secondary_phone === undefined) return updates;
  updates.service_preferences = JSON.stringify(staffSavedPrefs(updates.service_preferences ?? lockedRow.service_preferences, updates.secondary_phone, by));
  return updates;
}

// Held from before the customer's row is locked: a booking from this number, on any customer, and this save wait for each other.
const lockSecondPhone = async (trx, updates) => { if (updates.secondary_phone) await lockSmsPhone(trx, updates.secondary_phone); };

function secondPhoneSavedByStaff(customer) {
  const stamp = parse(customer?.service_preferences)[STAFF_SAVED_KEY];
  return Boolean(stamp?.by && stamp.at && stamp.phone_key && stamp.phone_key === keyOf(customer.secondary_phone));
}

// The one live customer whose staff-saved second phone this is, or null: a number anyone has as their main phone, or
// that sits on a second customer in any way (waiting to be confirmed included), is nobody's by this rule. One that is also
// a contact on the account is left to how contacts are handled today.
async function customerBySecondPhone(conn, phone) {
  // Our own lines and forwarding numbers show up as the caller on forwarded calls: they name nobody, whoever saved them.
  const key = keyOf(firstExternalPhone(phone));
  if (!key) return null;
  const holders = await phoneOwners(conn, phone);
  if (holders.length !== 1) return null;
  const row = await conn('customers').where({ id: holders[0].id }).whereNull('deleted_at').whereRaw(`${canonPhoneExprSql('secondary_phone')} = ?`, [key]).first();
  return row && KNOWN_CALLER_PHONE_COLS.every((col) => col === 'secondary_phone' || keyOf(row[col]) !== key) && secondPhoneSavedByStaff(row) ? row : null;
}

// How a call row says it was linked by the second phone.
const secondPhoneLinkStamp = (customer) => ({ [LINK_KEY]: { customer_id: String(customer.id), at: new Date().toISOString() } });
// Until the office links the call itself, whatever happens to the account or the number meanwhile.
const isSecondPhoneLinked = (call) => {
  const meta = parse(call?.metadata);
  return Boolean(meta[LINK_KEY] && !meta.customer_link_override);
};

// The same question in SQL, for a job that picks calls to act on by itself. `alias`: the call table's name there.
const notHeldBySecondPhoneSql = (alias = 'call_log') => `(${alias}.metadata->'${LINK_KEY}' IS NULL OR ${alias}.metadata->'customer_link_override' IS NOT NULL)`;

// Who is calling, and what the call row says about it: `main` (the main-phone match), else the second phone.
async function callerMatch(conn, phone, main) {
  // The main-phone match reads ten digits, which another country's number can share: a second phone that is this exact number wins.
  const exact = main && (!main.phone || keyOf(main.phone) === keyOf(phone));
  const second = exact ? null : await customerBySecondPhone(conn, phone);
  return { customer: second || main, linkStamp: second ? secondPhoneLinkStamp(second) : {} };
}

// Staff calling such a caller back from the call: the new call says so too, so its recording is held the same way.
async function callbackMetadata(conn, metadata, customer) {
  if (!metadata?.relatedCallId || !customer) return metadata;
  const source = await conn('call_log').where({ id: metadata.relatedCallId }).first('customer_id', 'metadata');
  const held = isSecondPhoneLinked(source) && String(source.customer_id) === String(customer.id);
  return held ? { ...metadata, ...secondPhoneLinkStamp(customer) } : metadata;
}

// Who an automatic text about our own outbound call is written to. A call back to such a number reads as it did before
// this link: a number we do not know yet, so no name on it and the way to opt out.
const textedAs = (call, customer) => (isSecondPhoneLinked(call) ? { customerId: null, firstName: '' }
  : { customerId: customer?.id || call?.customer_id || null, firstName: customer?.first_name || '' });

// The recorder's customer lookup for one call, with the second phone as its last resort: only for the number that
// called in, and never over a number several customers share.
const callerLookup = (find, conn, call) => async (phone, extracted, opts = {}) => {
  const found = await find(phone, extracted, opts);
  if (found || opts.multiMatchOut?.candidates || isOutbound(call) || keyOf(phone) !== keyOf(call.from_phone)) return found;
  return customerBySecondPhone(conn, phone);
};

// A call that came in before the number was saved, or before the webhook could read it: linked on its own pass, so no
// second customer is made for the number. The answer has the address link's shape (call-crm-address-link.js).
async function linkCallBySecondPhone(conn, { call, procToken, customerId, explicitUnlink, customerLinkOverride }) {
  if (customerId || explicitUnlink || customerLinkOverride || isOutbound(call)) return { linked: false };
  const customer = await customerBySecondPhone(conn, call.from_phone);
  if (!customer) return { linked: false };
  const rows = await conn('call_log').where({ id: call.id, processing_token: procToken }).whereNull('customer_id').whereRaw(NOT_EXPLICITLY_UNLINKED_SQL)
    .update({ customer_id: customer.id, ...linkPatch(conn, secondPhoneLinkStamp(customer)), updated_at: new Date() });
  // Nothing written: the hourly relink just linked it the same way, or this pass no longer speaks for the call.
  const now = rows ? null : await conn('call_log').where({ id: call.id, processing_token: procToken, customer_id: customer.id }).first('metadata');
  return rows || isSecondPhoneLinked(now) ? { linked: true, customerId: customer.id, secondPhone: true } : { linked: false, claimLost: true };
}
const linkPatch = (conn, linkStamp) => (linkStamp[LINK_KEY]
  ? { metadata: conn.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify(linkStamp)]) } : {});

// How the recorder treats this call. `held`: linked by the second phone. `mayBook`: it may make a new visit.
async function secondPhoneState(conn, { call, customerId, linkedThisPass = false, v2 }) {
  const held = Boolean(customerId && (linkedThisPass || isSecondPhoneLinked(call)));
  const mayBook = held && await mayBookFor(conn, { call, customerId, v2 });
  // The office's own confirmation goes out with the visit, when the caller's words allowed texts before the hold.
  return { held, mayBook, confirms: ({ smsBlocked, impliedYes, doNotContact, numberHold, aiAnswered }) => mayBook && ![smsBlocked, impliedYes, doNotContact, numberHold, aiAnswered].some(Boolean) };
}

// The approved extraction (`v2`) must itself give the confirmed start, as for a new number.
async function mayBookFor(conn, { call, customerId, v2 }) {
  if (require('../config/feature-gates').callSecondPhoneBookingLive?.() !== true || isOutbound(call) || !newNumber.confirmedStart(v2)) return false;
  const owner = await customerBySecondPhone(conn, call.from_phone);
  return Boolean(owner && String(owner.id) === String(customerId)) && !await getsVisitTexts(conn, owner, keyOf(call.from_phone));
}

// Is the calling number on the customer's every-visit text list? A visit this call made would then text the caller, so
// the office books it. (A contact on the account never gets this far: customerBySecondPhone.)
async function getsVisitTexts(conn, customer, key) {
  return Boolean(await conn('customer_reminder_contacts').where({ customer_id: customer.id, phone_key: key }).first('id'));
}

// What the booking transaction asks of this caller, in newNumberBooking's shape: the number is judged again when the
// visit is written, and a visit that already exists is the office's.
// A call that promised a second visit (`followUpPlan`) is the office's too: this caller makes one visit, never a pair.
function callerBooking({ secondPhone, customerId, crmArgs, followUpPlan = null, ...rest }) {
  if (!secondPhone.held) return newNumber.newNumberBooking({ customerId, crmArgs, ...rest });
  const { call, procToken } = crmArgs;
  const recheck = async (trx) => {
    // The same lock order as every other card, call and customer writer: the number, the card, the call, the customer.
    await lockSmsPhone(trx, call.from_phone);
    await lockTriageCall(trx, call.id);
    const row = await trx('call_log').where({ id: call.id, processing_token: procToken }).forUpdate().first('customer_id', 'metadata');
    // A newer pass owns the call: this one stops here and files nothing.
    if (!row) throw Object.assign(new Error('processing claim lost before the booking'), { abortProcessing: true });
    await trx('customers').where({ id: customerId }).forUpdate().first('id');
    const linked = isSecondPhoneLinked(row) && String(row.customer_id) === String(customerId);
    if (!linked || !await mayBookFor(trx, { call, customerId, v2: crmArgs.v2ApprovedExtraction })) throw newNumber.hold('pending_crm_address_link');
  };
  return {
    recheck,
    found: async (_trx, visit) => {
      if (!visit) return visit;
      throw newNumber.hold(String(visit.source_call_log_id || '') === String(call.id) ? newNumber.ALREADY_BOOKED : 'ambiguous_existing_appointment', visit);
    },
    booked: async (trx) => {
      if (followUpPlan) throw newNumber.hold('pending_crm_address_link');
      await recheck(trx);
    },
  };
}

module.exports = {
  STAFF_SAVED_KEY, staffSavedPrefs, stampStaffSave, lockSecondPhone, secondPhoneSavedByStaff, customerBySecondPhone, callerMatch, textedAs, linkPatch,
  isSecondPhoneLinked, notHeldBySecondPhoneSql, callbackMetadata, callerLookup, linkCallBySecondPhone, secondPhoneState, callerBooking,
};
