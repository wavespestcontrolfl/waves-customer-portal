'use strict';

// The Call button on an admin bell row about one caller (docs/admin-notifications.md section 2, part 9; owner
// 2026-11-02: "for the voicemail, or missed call notifications, or any other related to calls, cant we add a call
// button, where we can call them from the admin notification"). Kind `call_back` in admin-alert-buttons.js.
//
// Call does what the linked page's own Call button does, through the same server step: the handler behind
// POST /api/admin/communications/call, run in-process (placeCallFromAlert), with the body that button sends. For a
// call, the Call Log's "Call back" ({ to, customerId?, source: 'call-log-callback', relatedCallId }); for a customer
// or a lead, the Call on their page ({ to, customerIdHint }). Waves rings the owner's phone first and connects on
// press 1, as every admin Call button does. The record is read again at the tap; the row's words are never dialed.
//
// Unlike the other buttons, Call leaves the row open: a call can ring out. The row closes when the call reaches the
// caller (its own done-when), with its close button, or with Done.
//
// A row may carry one close-only button after Call (Called back on a missed call, Handled on a text thread), so it
// keeps the close button it had before this kind. Both Call and the close button are always served (its tap is the
// close_note step itself).
//
// The Waves Admin iPhone push carries the same Call (owner 2026-11-02, "A Call button on the phone push
// notification itself"): pushCallAction names the row and its version, the app shows Call on the notification, and
// its tap opens the portal, which runs this row's Call through the bell (NotificationBell.jsx, alertCall).

const db = require('../models/db');
const TWILIO_NUMBERS = require('../config/twilio-numbers');
const { normalizePhone, isValidNanpNumber } = require('../utils/phone');
const { KNOWN_CALLER_PHONE_COLS, customerPhoneLookupKey, findKnownCallerCustomer } = require('../utils/known-caller-phone');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CALL_SID_RE = /^CA[0-9a-f]{32}$/i;
const SMS_SID_RE = /^(?:SM|MM)[0-9a-f]{32}$/i;
const CALL_PROMPT = 'Waves rings your phone first, then you press 1 to connect.';
const JUNK_PROMPT = 'Send this number to voicemail without ringing for 90 days?';
const SAVE_PHONE_PROMPT = 'Save this caller number as an unconsented contact on the customer profile?';
// Save phone writes ONLY into a completely vacant service-contact slot (never
// primary phone or secondary_phone, which carry holder login / SMS drafting identity)
// and always places the new phone on unconsented_slot_phone_keys.
const SERVICE_CONTACT_SLOTS = [
  { phone: 'service_contact_phone', name: 'service_contact_name', email: 'service_contact_email', role: 'service_contact_role' },
  { phone: 'service_contact2_phone', name: 'service_contact2_name', email: 'service_contact2_email', role: 'service_contact2_role' },
  { phone: 'service_contact3_phone', name: 'service_contact3_name', email: 'service_contact3_email', role: 'service_contact3_role' },
];
const SERVICE_CONTACT_SLOT_COLS = SERVICE_CONTACT_SLOTS.flatMap((s) => [s.phone, s.name, s.email, s.role]);
// The notification category the Waves Admin app registers with a Call action (ios/WavesPay StaffAlerts.swift).
const PUSH_CATEGORY = 'WAVES_CALL';

const alertButtons = () => require('./admin-alert-buttons');

// A number the Call Log would dial: a real US or Canada line that is not one of Waves' own, in E.164.
function callableNumber(value) {
  if (!isValidNanpNumber(value)) return null;
  const phone = normalizePhone(value);
  return TWILIO_NUMBERS.findByNumber(phone) ? null : phone;
}

// The Call Log's "Call back" body for a call as it stands now: the caller's number (the number called, for an
// outbound call), else the linked customer's, naming the customer only when it dials their own number.
async function callLogBody(where) {
  const call = await db('call_log').where(where).first('id', 'direction', 'from_phone', 'to_phone', 'customer_id');
  if (!call) return null;
  const customer = call.customer_id ? await db('customers').where({ id: call.customer_id }).whereNull('deleted_at').first('id', 'phone') : null;
  const dialed = String(call.direction || '').startsWith('outbound') ? call.to_phone : call.from_phone;
  const to = callableNumber(dialed) || callableNumber(customer?.phone);
  if (!to) return null;
  const ownNumber = customer && normalizePhone(customer.phone) === to;
  return { to, ...(ownNumber ? { customerId: customer.id } : {}), source: 'call-log-callback', relatedCallId: call.id };
}

// The body a page's Call button posts for a number and the customer it is hinted to; null with no number to dial.
const hintedBody = (phone, customerId) => {
  const to = callableNumber(phone);
  return to ? { to, ...(customerId ? { customerIdHint: customerId } : {}) } : null;
};

async function loadActiveCustomer(id) {
  return db('customers').where({ id }).whereNull('deleted_at').first('id', 'phone');
}

async function loadEstimateCallBody(id, fallbackCustomerId = null) {
  const est = await db('estimates').where({ id }).whereNull('archived_at').first('customer_phone', 'customer_id');
  if (!est) return null;
  if (est.customer_id) {
    const customer = await loadActiveCustomer(est.customer_id);
    if (!customer) return null;
    return hintedBody(est.customer_phone, customer.id) || hintedBody(customer.phone, customer.id);
  }
  return hintedBody(est.customer_phone, fallbackCustomerId);
}

// The records a row can name, in the order a row names one, each with the body its linked page's Call button
// posts, read as the record stands now: a call (the Call Log's "Call back"; by its Twilio id for a row raised during
// the call), a lead (the Leads page's Call Now: the lead's number, its customer as the hint), a customer (their
// page's Call) and an unknown sender's text (the Communications thread's Call back).
const RECORDS = [
  ['callLogId', UUID_RE, (id) => callLogBody({ id })],
  ['callSid', CALL_SID_RE, (sid) => callLogBody({ twilio_call_sid: sid })],
  ['leadId', UUID_RE, async (id) => {
    const lead = await db('leads').where({ id }).whereNull('deleted_at').first('phone', 'customer_id');
    return lead ? hintedBody(lead.phone, lead.customer_id) : null;
  }],
  ['customerId', UUID_RE, async (id) => {
    const customer = await loadActiveCustomer(id);
    return customer ? hintedBody(customer.phone, customer.id) : null;
  }],
  ['smsSid', SMS_SID_RE, async (sid) => {
    const text = await db('sms_log').where({ twilio_sid: sid, direction: 'inbound' }).first('from_phone', 'customer_id');
    return text ? hintedBody(text.from_phone, text.customer_id) : null;
  }],
  ['estimateId', UUID_RE, (id) => loadEstimateCallBody(id)],
];
const namedRecord = (ids) => RECORDS.find(([key, re]) => re.test(String(ids?.[key] || '')));

function savePhonePrompt(customerName) {
  const { breaksAlertRules, MAX_WHY_CHARS } = require('./admin-alert-compose');
  const cleanName = String(customerName || '').replace(/\s+/g, ' ').trim();
  if (!cleanName) return SAVE_PHONE_PROMPT;
  const candidate = `Save this number as a contact on ${cleanName}?`;
  return candidate.length <= MAX_WHY_CHARS && !breaksAlertRules(candidate) ? candidate : SAVE_PHONE_PROMPT;
}

// The buttons for a row about one caller, or null when the row names no record to call. The first record in
// RECORDS order the row knows is named. `close` ('called_back' | 'handled') adds that close-only button after Call.
// Optional 3rd button (never exceeding MAX_BUTTONS = 3): `savePhoneCustomerId` (save unlisted caller phone on an
// identified customer) or `junk` (90-day no-ring silent voicemail for an unknown caller).
function callButtons({ close, junk, savePhoneCustomerId, savePhoneCustomerName, ...ids } = {}) {
  const record = namedRecord(ids);
  const closeButton = close ? alertButtons().closeNoteButtons(close).items[0] : null;
  if (!record) return closeButton ? { kind: 'close_note', items: [closeButton] } : null;
  const args = { [record[0]]: String(ids[record[0]]) };
  if (record[0] === 'customerId' && UUID_RE.test(String(ids.estimateId || ''))) {
    args.estimateId = String(ids.estimateId);
  }
  const items = [{ id: 'call', label: 'Call', prompt: CALL_PROMPT, args }];
  if (closeButton) items.push(closeButton);
  if (record[0] === 'callLogId') {
    const callLogId = String(ids.callLogId);
    if (UUID_RE.test(String(savePhoneCustomerId || ''))) {
      items.push({ id: 'save_phone', label: 'Save phone', prompt: savePhonePrompt(savePhoneCustomerName), args: { callLogId, customerId: String(savePhoneCustomerId) } });
    } else if (junk === true && !UUID_RE.test(String(ids.customerId || ''))) {
      items.push({ id: 'junk', label: 'Junk', prompt: JUNK_PROMPT, args: { callLogId } });
    }
  }
  return { kind: 'call_back', items };
}

// Metadata spread helper for callers that only attach `buttons` when a valid record exists.
function callButtonField(ids = {}) {
  const buttons = callButtons(ids);
  return buttons ? { buttons } : {};
}

// The body the linked page's Call button posts, from the record as it stands now; null when there is no number to
// call.
async function callBody(args = {}) {
  if (UUID_RE.test(String(args?.customerId || ''))) {
    const customer = await loadActiveCustomer(args.customerId);
    if (!customer) return null;
    const direct = hintedBody(customer.phone, customer.id);
    if (direct) return direct;
    return UUID_RE.test(String(args?.estimateId || '')) ? loadEstimateCallBody(args.estimateId, customer.id) : null;
  }
  const record = namedRecord(args);
  return record ? record[2](args[record[0]]) : null;
}

// What the call step answered, as a tap's result. 200 + success: the owner's phone is ringing. 409: the step's own
// refusal (a callback is already ringing, or was started a minute ago), shown as it reads. Anything else (calls
// turned off, a number the step refuses, Twilio not set up) refuses here and the page is the place to act.
function callOutcome({ status, json } = {}) {
  if (status === 200 && json?.success === true) {
    return { ok: true, keepOpen: true, message: 'Calling your phone now. Press 1 to connect.' };
  }
  if (status === 409) {
    const message = typeof json?.error === 'string' && json.error.trim() ? json.error.trim() : 'A call to them is already going.';
    return { ok: false, code: 'busy', message };
  }
  return { ok: false, code: 'refused', message: 'That call could not start. Open the alert to call them.' };
}

async function placeCall({ item, technicianId }) {
  const body = await callBody(item.args || {});
  if (!body) return { ok: false, code: 'no_number', message: 'No number to call. Open the alert to act on it.' };
  const answer = await require('../routes/admin-communications').placeCallFromAlert({ body, technicianId });
  return callOutcome(answer);
}

async function markCallJunk({ row, item, technicianId, claimedVersion }) {
  const callLogId = String(item?.args?.callLogId || '');
  if (!UUID_RE.test(callLogId)) return { ok: false, code: 'no_number', message: 'No call number to mark as junk.' };
  const call = await db('call_log').where({ id: callLogId }).first('id', 'direction', 'from_phone', 'customer_id');
  if (!call || String(call.direction || '').startsWith('outbound')) {
    return { ok: false, code: 'no_number', message: 'No inbound caller number to mark as junk.' };
  }
  if (call.customer_id) {
    return { ok: false, code: 'customer_number', message: 'This caller belongs to a customer and cannot be marked junk.' };
  }
  const spamBlock = require('../middleware/spam-block');
  const saved = await spamBlock.upsertSilentVoicemailNumber({
    phone: call.from_phone, blockedBy: technicianId, reason: 'Marked junk from admin alert', autoBlocked: false,
  });
  if (!saved.ok) return { ok: false, code: saved.code, message: saved.message };
  await require('./audit-log').recordAuditEvent({
    actor_type: 'technician', actor_id: technicianId, action: 'spam.silent_voicemail.set',
    resource_type: 'call_log', resource_id: call.id,
    metadata: { source: 'admin_alert_junk', block_type: saved.blockType, ttl_days: spamBlock.SILENT_VOICEMAIL_TTL_DAYS, preserved_hard_block: Boolean(saved.preservedHardBlock) },
  });
  const resolution = 'Marked junk (90d)';
  const closed = await require('./notification-service').markAdminDone([row.id], { by: String(technicianId), resolution, role: 'admin', expectedVersion: claimedVersion });
  if (!closed) {
    return { ok: true, keepOpen: true, message: 'Marked junk for 90 days, but the alert changed while saving.' };
  }
  return { ok: true, closed: true, message: 'Marked junk for 90 days. Future calls go straight to voicemail.', resolution };
}

function unconsentedSlotPrefsUpdate(trx, customer, phoneKey) {
  const covered = customer.service_contacts_consent_at
    ? SERVICE_CONTACT_SLOTS.map((s) => customerPhoneLookupKey(customer[s.phone])).filter(Boolean)
    : [];
  return {
    service_preferences: trx.raw(
      "jsonb_set(jsonb_set(COALESCE(service_preferences, '{}'::jsonb), '{unconsented_slot_phone_keys}', COALESCE(service_preferences -> 'unconsented_slot_phone_keys', '[]'::jsonb) || to_jsonb(?::text)), '{consent_covered_phone_keys}', COALESCE(service_preferences -> 'consent_covered_phone_keys', '[]'::jsonb) || ?::jsonb)",
      [phoneKey, JSON.stringify(covered)],
    ),
  };
}

const isServiceContactSlotVacant = (customer, slot) => [slot.phone, slot.name, slot.email, slot.role].every((c) => !String(customer[c] || '').trim());

async function validateSavePhoneArgs(trx, args) {
  const callLogId = String(args?.callLogId || '');
  const customerId = String(args?.customerId || '');
  if (!UUID_RE.test(callLogId) || !UUID_RE.test(customerId)) return { error: { ok: false, code: 'invalid_args', message: 'Could not save this number. Open the customer profile to add it.' } };
  const call = await trx('call_log').where({ id: callLogId }).forUpdate().first('id', 'direction', 'from_phone', 'customer_id');
  if (!call || String(call.direction || '').startsWith('outbound')) return { error: { ok: false, code: 'no_number', message: 'No inbound caller number to save.' } };
  const phone = callableNumber(call.from_phone);
  if (!phone || TWILIO_NUMBERS.isInternalNumber(phone)) return { error: { ok: false, code: 'no_number', message: 'This caller number cannot be saved on a customer profile.' } };
  await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`save_phone:${phone}`]);
  const customer = await trx('customers').where({ id: customerId }).whereNull('deleted_at').forUpdate()
    .first('id', 'service_contacts_consent_at', 'phone', 'secondary_phone', ...SERVICE_CONTACT_SLOT_COLS);
  if (!customer) return { error: { ok: false, code: 'no_customer', message: 'Customer profile is no longer active.' } };
  if (call.customer_id && call.customer_id !== customer.id) return { error: { ok: false, code: 'wrong_customer', message: 'This call is linked to a different customer.' } };
  return { call, customer, phone };
}

async function saveCallPhoneInTx(trx, args) {
  const loaded = await validateSavePhoneArgs(trx, args);
  if (loaded.error) return loaded.error;
  const { call, customer, phone } = loaded;
  const key = customerPhoneLookupKey(phone);
  if (KNOWN_CALLER_PHONE_COLS.map((c) => customerPhoneLookupKey(customer[c])).includes(key)) {
    return { ok: true, keepOpen: true, alreadySaved: true, message: 'Number is already saved on this customer.' };
  }
  const otherOwner = await findKnownCallerCustomer(trx, phone, ['id']);
  if (otherOwner && otherOwner.id !== customer.id) return { ok: false, code: 'duplicate_customer', message: 'This number is already on another customer profile.' };
  const slot = SERVICE_CONTACT_SLOTS.find((s) => isServiceContactSlotVacant(customer, s));
  if (!slot) return { ok: false, code: 'slots_full', message: 'All contact slots on this customer are full. Open the profile to update them.' };
  const now = new Date();
  let write = trx('customers').where({ id: customer.id }).whereNull('deleted_at');
  for (const col of [slot.phone, slot.name, slot.email, slot.role]) write = write.whereRaw(`NULLIF(BTRIM(COALESCE(${col}, '')), '') IS NULL`);
  const updated = await write.update({ [slot.phone]: phone, ...unconsentedSlotPrefsUpdate(trx, customer, key), updated_at: now });
  if (!updated) return { ok: false, code: 'changed', message: 'Customer profile changed. Try again or open the profile.' };
  if (!call.customer_id) {
    const linked = await trx('call_log').where({ id: call.id }).whereNull('customer_id').update({ customer_id: customer.id, updated_at: now });
    if (!linked) throw Object.assign(new Error('call_log changed'), { savePhoneAbort: { ok: false, code: 'changed', message: 'Call changed while saving. Try again or open the profile.' } });
  }
  return { ok: true, keepOpen: true, saved: { customerId: customer.id, callLogId: call.id, slot: slot.phone }, message: 'Saved contact phone on customer profile.' };
}

async function saveCallPhone({ item, technicianId }) {
  let result;
  try {
    result = await db.transaction((trx) => saveCallPhoneInTx(trx, item?.args));
  } catch (err) {
    if (err?.savePhoneAbort) return err.savePhoneAbort;
    throw err;
  }
  if (result.ok && result.saved) {
    await require('./audit-log').recordAuditEvent({
      actor_type: 'technician', actor_id: technicianId, action: 'customer.phone_slot.saved',
      resource_type: 'customer', resource_id: result.saved.customerId,
      metadata: { source: 'admin_alert_save_phone', call_log_id: result.saved.callLogId, slot: result.saved.slot },
    });
  }
  return result.ok ? { ok: true, keepOpen: true, message: result.message } : result;
}

const buttonHandler = {
  live: () => true,
  // Both Call and the close button are always served; no record is read here (the tap reads it).
  visibleItems(rows) {
    return new Map(rows.map((row) => [row.id, (row.metadata?.buttons?.items || []).map((item) => item.id)]));
  },
  async run(tap) {
    if (tap.item.id === 'call') return placeCall(tap);
    if (tap.item.id === 'junk') return markCallJunk(tap);
    if (tap.item.id === 'save_phone') return saveCallPhone(tap);
    return alertButtons()._private.closeNoteHandler.run(tap);
  },
};

// The Call action on the Waves Admin push for a bell row this emission wrote: its id and the version the bell
// serves now, so the app's Call runs that row's button on the row the push showed. Null when the row is done
// or gone, or it carries no Call button. The app shows the action for PUSH_CATEGORY only.
async function pushCallAction(rowId, { expectedSmsSid = null } = {}) {
  if (!UUID_RE.test(String(rowId || ''))) return null;
  const { NOTIFICATION_VERSION_SQL } = require('./notification-service')._private;
  const row = await db('notifications').where({ id: rowId, recipient_type: 'admin' }).whereNull('done_at')
    .first('metadata', db.raw(`${NOTIFICATION_VERSION_SQL} AS version`));
  let meta = row?.metadata;
  if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch { meta = null; } }
  const items = meta?.buttons?.kind === 'call_back' && Array.isArray(meta.buttons.items) ? meta.buttons.items : [];
  const callItem = items.find((item) => item?.id === 'call');
  if (!row?.version || !callItem) return null;
  if (expectedSmsSid && callItem.args?.smsSid !== expectedSmsSid) return null;
  return { callAction: `${rowId}.${row.version}`, apnsCategory: PUSH_CATEGORY };
}

module.exports = { callableNumber, callBody, callButtons, callButtonField, buttonHandler, pushCallAction, PUSH_CATEGORY, _private: { callBody, callOutcome, callableNumber, CALL_PROMPT, JUNK_PROMPT, SAVE_PHONE_PROMPT } };
