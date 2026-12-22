/** Single-visit on-site contact authority (owner 2026-12-15, "build onsite"). */
const db = require('../models/db');
const TWILIO_NUMBERS = require('../config/twilio-numbers');
const { toE164, isValidNanpNumber, isLikelyE164, phoneIdentityKey } = require('../utils/phone');
const { stoppedSql } = require('./reminder-stop-sql');
const { contactAllows } = require('./contact-notification-prefs');
const { redactFreeTextAccessCodes, TECH_ACCESS_CODE_ENDED_STATUSES } = require('./technician-visit-scope');
const { dateOnlyString } = require('../utils/date-only');

const TABLE = 'visit_onsite_contacts';
const RECIPIENTS_TABLE = 'visit_text_recipients';
const ADMIN_ONSITE_SOURCE = 'admin_onsite_contact';
const ADMIN_ONSITE_CONSENT_VERSION = 'third-party-provided-admin-entered';
const PRECLAIM_MARKER = 'preclaimed_past_stage';
const ENDED_EN_ROUTE_STATUSES = new Set(['en_route', 'on_site', 'completed']);
const autoTextsGateLive = () => require('../config/feature-gates').onsiteContactAutoTextsLive?.() === true;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ONSITE_CONTACT_ROLES = Object.freeze({
  listing_agent: 'Listing agent', buyers_agent: "Buyer's agent", property_manager: 'Property manager',
  tenant: 'Tenant', relative: 'Relative / family', house_sitter: 'House sitter', contractor: 'Contractor', other: 'Other',
});
const ONSITE_ROLE_KEYS = Object.freeze(Object.keys(ONSITE_CONTACT_ROLES));
const ADMIN_PHONE_ROLES = new Set(['admin']);
const phoneKeyOf = (value) => { const d = String(value || '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : ''; };
const digitCount = (value) => String(value || '').replace(/\D/g, '').length;
const formatRoleLabel = (role) => ONSITE_CONTACT_ROLES[String(role || '').trim().toLowerCase()] || null;
const formatDisplayPhone = (e164) => { const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(String(e164 || '')); return m ? `(${m[1]}) ${m[2]}-${m[3]}` : String(e164 || ''); };
const allowAdminPhone = (req) => ADMIN_PHONE_ROLES.has(String(req?.techRole || '').toLowerCase());
const isMissingTableError = (err) => Boolean(err && (err.code === '42P01' || /relation .* does not exist/i.test(err.message || '')));
const validationError = (error, code = 'INVALID_ONSITE_CONTACT') => ({ action: 'error', status: 422, code, error });
const trimText = (value) => (value == null ? '' : String(value).trim());

function validateOnSiteName(name) {
  if (!name) return validationError('Enter a name for the on-site contact.');
  if (name.length > 120) return validationError('On-site contact name must be 120 characters or fewer.');
  if (digitCount(name) >= 7) return validationError('Do not put a phone number in the on-site contact name.');
  if (redactFreeTextAccessCodes(name) !== name) return validationError('Do not put gate or access codes in the on-site contact name.');
  return null;
}

function validateOnSitePhone(rawPhone, customerPhone) {
  if (!rawPhone || !isValidNanpNumber(rawPhone)) return { err: validationError('Enter a valid 10-digit phone number for the on-site contact.') };
  const phoneE164 = toE164(rawPhone);
  const phoneKey = phoneKeyOf(phoneE164);
  if (!phoneE164 || !isLikelyE164(phoneE164) || !phoneKey) return { err: validationError('Enter a valid 10-digit phone number for the on-site contact.') };
  if (TWILIO_NUMBERS.isInternalNumber(phoneE164)) return { err: validationError('On-site contact phone cannot be a Waves number.') };
  const customerIdKey = phoneIdentityKey(customerPhone);
  if (customerIdKey && phoneIdentityKey(phoneE164) === customerIdKey) return { err: validationError("That is already the customer's main phone number.") };
  return { phoneE164, phoneKey };
}

function validateOnSiteRole(rawRole) {
  if (!rawRole) return { role: null };
  if (!Object.prototype.hasOwnProperty.call(ONSITE_CONTACT_ROLES, rawRole)) return { err: validationError('Choose a valid on-site contact role.') };
  return { role: rawRole };
}

function mergeAutoTextInput(raw, topLevelAutoText) {
  if (topLevelAutoText === undefined) return raw;
  if (raw === undefined || raw === null) return topLevelAutoText === true ? { autoText: true } : raw;
  if (typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const autoText = (topLevelAutoText === false || raw.autoText === false) ? false : (raw.autoText !== undefined ? raw.autoText : topLevelAutoText);
  return { ...raw, autoText };
}
const checkAutoTextGate = (autoText) => (!autoText || autoTextsGateLive() ? null : { action: 'error', status: 409, code: 'ONSITE_AUTO_TEXTS_GATE_OFF', error: 'Automatic on-site appointment texts are currently turned off.' });

function parseOnSiteContactObject(merged, customerPhone) {
  const name = trimText(merged.name);
  const rawPhone = trimText(merged.phone);
  const rawRole = trimText(merged.role).toLowerCase();
  const autoText = merged.autoText === true;
  if (!name && !rawPhone && !rawRole && !autoText) return { action: 'clear' };
  const err = checkAutoTextGate(autoText) || validateOnSiteName(name);
  if (err) return err;
  const phoneRes = validateOnSitePhone(rawPhone, customerPhone);
  if (phoneRes.err) return phoneRes.err;
  const roleRes = validateOnSiteRole(rawRole);
  if (roleRes.err) return roleRes.err;
  return { action: 'set', contact: { name, phone_e164: phoneRes.phoneE164, phone_key: phoneRes.phoneKey, role: roleRes.role, ...(autoText ? { auto_text: true } : {}) } };
}

function parseOnSiteContactInput(raw, opts) {
  const { customerPhone, autoTextOnSiteContact } = opts || {};
  if (raw === undefined && autoTextOnSiteContact === false) return { action: 'revoke_auto_text' };
  const merged = mergeAutoTextInput(raw, autoTextOnSiteContact);
  if (merged === undefined) return { action: 'omit' };
  if (merged === null) return { action: 'clear' };
  if (typeof merged !== 'object' || Array.isArray(merged)) return validationError('On-site contact must be an object or null.');
  return parseOnSiteContactObject(merged, customerPhone);
}

function sanitizeDbError(err, op) {
  const out = new Error(`[onsite-contact] ${op} failed (code=${err?.code || 'unknown'})`);
  if (err?.code) out.code = err.code;
  return out;
}

async function findCustomerPhoneIdentity(conn, customerId, { lockShare = false } = {}) {
  if (!customerId) return '';
  const q = conn('customers').where({ id: customerId }).whereNull('deleted_at');
  if (lockShare && typeof q.forShare === 'function') q.forShare();
  const customer = await q.first('phone');
  return phoneIdentityKey(customer?.phone);
}

const operationalErr = (status, code, msg) => Object.assign(new Error(msg), { status, code, isOperational: true });

function splitContactName(fullName) {
  const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
  return { first_name: parts[0] ? parts[0].slice(0, 100) : null, last_name: parts.length > 1 ? parts.slice(1).join(' ').slice(0, 100) : null };
}

async function revokeAdminOnSiteRecipients(trx, scheduledServiceId, keepPhoneKey) {
  try {
    const q = trx(RECIPIENTS_TABLE).where({ scheduled_service_id: scheduledServiceId, source: ADMIN_ONSITE_SOURCE });
    if (keepPhoneKey && typeof q.whereNot === 'function') q.whereNot({ phone_key: keepPhoneKey });
    return await q.del();
  } catch (err) {
    if (isMissingTableError(err)) return 0;
    throw sanitizeDbError(err, 'revoke_recipients');
  }
}

async function isAutoTextConsentBlocked(trx, { phoneE164, phoneKey, customerId }) {
  if (await isOnSiteSmsBlocked({ phoneE164, phoneKey, customerId, conn: trx, strict: true })) return true;
  if (customerId && await trx('recipient_optin').where({ customer_id: customerId, phone_key: phoneKey, status: 'pending' }).first('status')) return true;
  return Boolean(await require('./disclaimed-number-holds').disclaimedNumberHeld(phoneE164, trx, { strict: true }));
}

async function buildPreclaimedDeliveries(trx, visit, mode) {
  const slot = `${dateOnlyString(visit.scheduled_date) || ''}T${visit.window_start ? String(visit.window_start).slice(0, 5) : ''}`;
  const rem = await trx('appointment_reminders').where({ scheduled_service_id: visit.id, cancelled: false })
    .orderBy('created_at', 'desc').first('confirmation_sent', 'reminder_72h_sent', 'reminder_24h_sent').catch(() => null);
  const deliveries = {};
  const flags = [
    ['confirmation', mode !== 'create' || Boolean(rem && rem.confirmation_sent)],
    ['reminder_72h', Boolean(rem && rem.reminder_72h_sent)],
    ['reminder_24h', Boolean(rem && rem.reminder_24h_sent)],
    ['en_route', Boolean(visit.en_route_at) || ENDED_EN_ROUTE_STATUSES.has(String(visit.status || ''))],
  ];
  for (const [kind, passed] of flags) if (passed) deliveries[`${kind}:${slot}`] = PRECLAIM_MARKER;
  return deliveries;
}

async function assertAutoTextAllowedInTx(trx, contact, customerId) {
  if (!autoTextsGateLive()) throw operationalErr(409, 'ONSITE_AUTO_TEXTS_GATE_OFF', 'Automatic on-site appointment texts are currently turned off.');
  if (await isAutoTextConsentBlocked(trx, { phoneE164: contact.phone_e164, phoneKey: contact.phone_key, customerId })) {
    throw operationalErr(409, 'ONSITE_SMS_OPTED_OUT', 'This on-site contact is opted out of texts — uncheck automatic texts to save.');
  }
}

async function syncAdminOnSiteRecipientInTx(trx, { scheduledServiceId, visit, contact, mode }) {
  if (contact.auto_text !== true) return (await revokeAdminOnSiteRecipients(trx, scheduledServiceId)) > 0;
  await assertAutoTextAllowedInTx(trx, contact, visit.customer_id);
  if (!visit.customer_id) return false;
  await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['visit_text_recipient', String(scheduledServiceId)]);
  await revokeAdminOnSiteRecipients(trx, scheduledServiceId, contact.phone_key);
  const existing = await trx(RECIPIENTS_TABLE).where({ scheduled_service_id: scheduledServiceId, phone_key: contact.phone_key }).first('id', 'customer_id', 'source', 'deliveries');
  if (existing && existing.source !== ADMIN_ONSITE_SOURCE) {
    throw operationalErr(409, 'ONSITE_CALL_RECIPIENT_CONFLICT', 'This contact already has call-based visit text permissions on this appointment — uncheck automatic texts to keep that permission intact.');
  }
  const { first_name, last_name } = splitContactName(contact.name);
  if (existing && String(existing.customer_id || '') === String(visit.customer_id)) {
    await trx(RECIPIENTS_TABLE).where({ id: existing.id }).update({ first_name, last_name, role: contact.role });
    return false;
  }
  if (existing) await trx(RECIPIENTS_TABLE).where({ id: existing.id, source: ADMIN_ONSITE_SOURCE }).del();
  const preclaimed = await buildPreclaimedDeliveries(trx, visit, mode);
  await trx(RECIPIENTS_TABLE).insert({
    scheduled_service_id: scheduledServiceId, customer_id: visit.customer_id, phone_key: contact.phone_key, phone_e164: contact.phone_e164,
    first_name, last_name, role: contact.role, source: ADMIN_ONSITE_SOURCE, consent_version: ADMIN_ONSITE_CONSENT_VERSION,
    call_log_id: null, deliveries: JSON.stringify(preclaimed),
  });
  return true;
}

async function assertNotBuyerMainPhoneInTx(trx, customerId, phoneE164) {
  const customerIdKey = await findCustomerPhoneIdentity(trx, customerId, { lockShare: true });
  if (customerIdKey && customerIdKey === phoneIdentityKey(phoneE164)) throw operationalErr(422, 'INVALID_ONSITE_CONTACT', "That is already the customer's main phone number.");
}

async function saveOnSiteContactInTx(trx, { scheduledServiceId, parsed, updatedBy, mode, onlyIfEmpty = false }) {
  if (!scheduledServiceId || !parsed || parsed.action === 'omit') return { changed: false, action: 'omit' };
  const actor = updatedBy || null;
  try {
    if (parsed.action === 'clear') {
      const deleted = await trx(TABLE).where({ scheduled_service_id: scheduledServiceId }).del();
      const revoked = await revokeAdminOnSiteRecipients(trx, scheduledServiceId);
      return { changed: deleted > 0 || revoked > 0, action: 'clear' };
    }
    if (parsed.action === 'revoke_auto_text') {
      const revoked = await revokeAdminOnSiteRecipients(trx, scheduledServiceId);
      return { changed: revoked > 0, action: 'revoke_auto_text' };
    }
    const c = parsed.contact;
    const visit = (await trx('scheduled_services')
      .where({ id: scheduledServiceId })
      .first('id', 'customer_id', 'scheduled_date', 'window_start', 'status', 'en_route_at')) || { id: scheduledServiceId };
    await assertNotBuyerMainPhoneInTx(trx, visit.customer_id, c.phone_e164);
    const now = trx.fn.now();
    const write = trx(TABLE)
      .insert({
        scheduled_service_id: scheduledServiceId, name: c.name, phone_e164: c.phone_e164, phone_key: c.phone_key,
        role: c.role, updated_by: actor, created_at: now, updated_at: now,
      })
      .onConflict('scheduled_service_id');
    // onlyIfEmpty (a person a call named): a contact already on the visit is never replaced, and nothing else is touched.
    if (onlyIfEmpty) {
      const added = await write.ignore().returning('scheduled_service_id');
      return { changed: added.length > 0, action: 'set' };
    }
    await write.merge({
      name: c.name, phone_e164: c.phone_e164, phone_key: c.phone_key, role: c.role,
      updated_by: actor, updated_at: now,
    });
    await syncAdminOnSiteRecipientInTx(trx, { scheduledServiceId, visit, contact: c, mode: mode || 'edit' });
    return { changed: true, action: 'set' };
  } catch (err) {
    if (err?.isOperational) throw err;
    throw sanitizeDbError(err, 'save');
  }
}

async function copyOnSiteContactForReplacement(trx, { fromVisitId, toVisitId, updatedBy = null }) {
  if (!fromVisitId || !toVisitId || String(fromVisitId) === String(toVisitId)) return false;
  try {
    const row = await trx(TABLE).where({ scheduled_service_id: fromVisitId }).first();
    if (!row) return false;
    const now = trx.fn.now();
    await trx(TABLE)
      .insert({
        scheduled_service_id: toVisitId, name: row.name, phone_e164: row.phone_e164, phone_key: row.phone_key,
        role: row.role, updated_by: updatedBy || row.updated_by || null, created_at: now, updated_at: now,
      })
      .onConflict('scheduled_service_id').ignore();
    return true;
  } catch (err) { throw sanitizeDbError(err, 'copy'); }
}

function rethrowIfUnexpectedBlockErr(err, strict, op) {
  if (strict || !isMissingTableError(err)) throw sanitizeDbError(err, op);
}

async function addBatchedReminderStops(conn, entries, customerBlocked, strict) {
  const seenPairs = new Set();
  const pairs = [];
  for (const e of entries) {
    if (!e.customer_id || !e.phone_key) continue;
    const pairKey = `${e.customer_id}:${e.phone_key}`;
    if (customerBlocked.has(pairKey) || seenPairs.has(pairKey)) continue;
    seenPairs.add(pairKey);
    pairs.push([e.customer_id, e.phone_key]);
  }
  if (!pairs.length) return;
  try {
    const placeholders = pairs.map(() => '(?::uuid, ?::text)').join(', ');
    const sql = `SELECT pairs.customer_id, pairs.phone_key FROM (VALUES ${placeholders}) AS pairs(customer_id, phone_key) WHERE ${stoppedSql('pairs.customer_id', 'pairs.phone_key')}`;
    const res = await conn.raw(sql, pairs.flat());
    for (const r of (res?.rows || [])) customerBlocked.add(`${r.customer_id}:${r.phone_key}`);
  } catch (err) { rethrowIfUnexpectedBlockErr(err, strict, 'reminder_stop_lookup'); }
}

async function queryCustomerScopedBlocks(conn, entries, phoneKeys, customerIds, strict) {
  const customerBlocked = new Set();
  if (!customerIds.length) return customerBlocked;
  try {
    const optins = await conn('recipient_optin')
      .whereIn('customer_id', customerIds).whereIn('phone_key', phoneKeys).where({ status: 'declined' })
      .select('customer_id', 'phone_key');
    for (const r of optins) customerBlocked.add(`${r.customer_id}:${r.phone_key}`);
  } catch (err) { rethrowIfUnexpectedBlockErr(err, strict, 'optin_lookup'); }
  try {
    const prefs = await conn('service_contact_notification_prefs')
      .whereIn('customer_id', customerIds).whereIn('phone_key', phoneKeys)
      .select('customer_id', 'phone_key', 'sms_enabled');
    for (const r of prefs) {
      if (!contactAllows(r, null, 'sms')) customerBlocked.add(`${r.customer_id}:${r.phone_key}`);
    }
  } catch (err) { rethrowIfUnexpectedBlockErr(err, strict, 'contact_prefs_lookup'); }
  await addBatchedReminderStops(conn, entries, customerBlocked, strict);
  return customerBlocked;
}

async function queryBlockedKeys(conn, entries, phoneKeys, customerIds, { strict = false } = {}) {
  const suppressedKeys = new Set();
  const nanpDigits = phoneKeys.flatMap((k) => [k, `1${k}`]);
  try {
    const suppRows = await conn('messaging_suppression')
      .where('active', true)
      .whereRaw(`regexp_replace(coalesce(phone, ''), '\\D', '', 'g') IN (${nanpDigits.map(() => '?').join(', ')})`, nanpDigits)
      .select('phone');
    for (const r of suppRows) {
      const k = phoneIdentityKey(r.phone);
      if (k && /^\d{10}$/.test(k)) suppressedKeys.add(k);
    }
  } catch (err) { rethrowIfUnexpectedBlockErr(err, strict, 'suppression_lookup'); }
  const customerBlocked = await queryCustomerScopedBlocks(conn, entries, phoneKeys, customerIds, strict);
  return { suppressedKeys, customerBlocked };
}

/**
 * Single SMS opt-out/suppression authority shared by the Dispatch warning badge
 * and server-side send refusal (`isOnSiteSmsBlocked`).
 */
async function loadBlockedVisitIds(entries, conn = db, { strict = false } = {}) {
  const blocked = new Set();
  if (!entries.length) return blocked;
  const phoneKeys = [...new Set(entries.map((e) => e.phone_key).filter(Boolean))];
  if (!phoneKeys.length) return blocked;
  const customerIds = [...new Set(entries.map((e) => e.customer_id).filter(Boolean))];
  const { suppressedKeys, customerBlocked } = await queryBlockedKeys(conn, entries, phoneKeys, customerIds, { strict });
  for (const e of entries) {
    if (suppressedKeys.has(e.phone_key) || (e.customer_id && customerBlocked.has(`${e.customer_id}:${e.phone_key}`))) {
      blocked.add(String(e.scheduled_service_id));
    }
  }
  return blocked;
}

async function isOnSiteSmsBlocked({ phoneE164, phoneKey, customerId = null, conn = db, strict = true }) {
  const key = phoneKey || phoneKeyOf(phoneE164);
  if (!key) return false;
  const blocked = await loadBlockedVisitIds(
    [{ scheduled_service_id: 'single', customer_id: customerId, phone_key: key }],
    conn,
    { strict },
  );
  return blocked.has('single');
}

function projectOnSiteContact(row, { includePhone = false, smsOptedOut = false, autoText } = {}) {
  if (!row) return null;
  const displayName = includePhone ? row.name : redactFreeTextAccessCodes(row.name);
  const base = { name: displayName, role: row.role || null, roleLabel: formatRoleLabel(row.role) };
  if (!includePhone) return base;
  return {
    ...base,
    phone: row.phone_e164,
    formattedPhone: formatDisplayPhone(row.phone_e164),
    smsOptedOut: Boolean(smsOptedOut),
    ...(autoText !== undefined ? { autoText: Boolean(autoText) } : {}),
  };
}

async function loadAutoTextVisitIds(conn, rows, customerByVisit) {
  const autoIds = new Set();
  if (!autoTextsGateLive() || !rows.length) return autoIds;
  try {
    const ids = rows.map((r) => r.scheduled_service_id);
    const matches = await conn(RECIPIENTS_TABLE)
      .whereIn('scheduled_service_id', ids)
      .where({ source: ADMIN_ONSITE_SOURCE })
      .select('scheduled_service_id', 'phone_key', 'customer_id');
    const phoneByVisit = new Map(rows.map((r) => [String(r.scheduled_service_id), r.phone_key]));
    for (const m of matches) {
      const vid = String(m.scheduled_service_id);
      const expectedCust = customerByVisit.get(vid);
      if (expectedCust && String(m.customer_id || '') === String(expectedCust) && phoneByVisit.get(vid) === m.phone_key) {
        autoIds.add(vid);
      }
    }
  } catch (err) {
    if (!isMissingTableError(err)) throw sanitizeDbError(err, 'load_auto_text_flags');
  }
  return autoIds;
}

async function loadOnSiteContactsByVisitIds(conn, visits, { includePhone = false } = {}) {
  const byId = new Map();
  // Without the phone it is a technician's read: the contact leaves their view once the visit has ended (owner 2026-12-22).
  const list = Array.isArray(visits) ? visits.filter((v) => v && v.id && (includePhone || !TECH_ACCESS_CODE_ENDED_STATUSES.includes(v.status))) : [];
  if (!list.length) return byId;
  const ids = [...new Set(list.map((v) => v.id))];
  let rows;
  try {
    rows = await conn(TABLE).whereIn('scheduled_service_id', ids).select('scheduled_service_id', 'name', 'phone_e164', 'phone_key', 'role');
  } catch (err) {
    if (isMissingTableError(err)) return byId;
    throw sanitizeDbError(err, 'load_by_visits');
  }
  if (!rows.length) return byId;
  const customerByVisit = new Map(list.map((v) => [String(v.id), v.customer_id || v.customerId || null]));
  const blockedIds = includePhone
    ? await loadBlockedVisitIds(rows.map((r) => ({
      scheduled_service_id: r.scheduled_service_id,
      customer_id: customerByVisit.get(String(r.scheduled_service_id)) || null,
      phone_key: r.phone_key,
    })), conn)
    : new Set();
  const gateOn = includePhone && autoTextsGateLive();
  const autoIds = gateOn ? await loadAutoTextVisitIds(conn, rows, customerByVisit) : new Set();
  for (const row of rows) {
    const id = String(row.scheduled_service_id);
    byId.set(id, projectOnSiteContact(row, {
      includePhone,
      smsOptedOut: blockedIds.has(id),
      ...(gateOn ? { autoText: autoIds.has(id) } : {}),
    }));
  }
  return byId;
}

function validateStoredOnSitePhone(phone, customerIdKey) {
  if (!phone || !isLikelyE164(phone)) return { error: 'On-site contact phone is invalid', status: 409, code: 'INVALID_ONSITE_PHONE' };
  if (TWILIO_NUMBERS.isInternalNumber(phone)) {
    return { error: 'On-site contact phone is a Waves number — fix it before contacting them', status: 409, code: 'INTERNAL_PHONE' };
  }
  if (customerIdKey && phoneIdentityKey(phone) === customerIdKey) {
    return { error: "On-site contact phone matches the customer's main phone — contact the customer instead", status: 409, code: 'MATCHES_CUSTOMER_PHONE' };
  }
  return null;
}

async function resolveOnSiteVisitTarget(conn, visit, { lockRow = false } = {}) {
  let onsite;
  let customerIdKey = '';
  try {
    const query = conn(TABLE).where({ scheduled_service_id: visit.id });
    if (lockRow && typeof query.forUpdate === 'function') query.forUpdate();
    onsite = await query.first();
    if (onsite && visit.customer_id) customerIdKey = await findCustomerPhoneIdentity(conn, visit.customer_id);
  } catch (err) { throw sanitizeDbError(err, 'resolve_onsite'); }
  if (!onsite) return { error: 'No on-site contact on this visit', status: 404, code: 'ONSITE_CONTACT_NOT_FOUND' };
  const phone = toE164(onsite.phone_e164);
  const resolvedKey = onsite.phone_key || phoneKeyOf(phone);
  const phoneErr = validateStoredOnSitePhone(phone, customerIdKey);
  if (phoneErr) return phoneErr;
  return {
    target: 'onsite', visit, customer: null, phone, phoneKey: resolvedKey,
    name: onsite.name, role: onsite.role || null, roleLabel: formatRoleLabel(onsite.role),
    logCustomerId: null, consentSubject: phone,
  };
}

async function resolveCustomerVisitTarget(conn, visit) {
  let customer = null;
  try {
    customer = visit.customer_id ? await conn('customers').where({ id: visit.customer_id }).whereNull('deleted_at').first() : null;
  } catch (err) { throw sanitizeDbError(err, 'resolve_customer'); }
  if (!customer) return { error: 'Customer not found', status: 404, code: 'CUSTOMER_NOT_FOUND' };
  const phone = toE164(customer.phone);
  if (!phone || !isLikelyE164(phone)) return { error: 'This customer has no phone on file', status: 409, code: 'NO_CUSTOMER_PHONE' };
  if (TWILIO_NUMBERS.isInternalNumber(phone)) {
    return { error: "This customer's phone on file is a Waves number — fix it before contacting them", status: 409, code: 'INTERNAL_PHONE' };
  }
  const name = [customer.first_name, customer.last_name].filter(Boolean).join(' ').trim() || 'Customer';
  return {
    target: 'customer', visit, customer, phone, phoneKey: phoneKeyOf(phone),
    name, role: null, roleLabel: null, logCustomerId: customer.id, consentSubject: phone,
  };
}

async function resolveVisitContact(conn, { scheduledServiceId, target = 'customer', lockRow = false }) {
  if (target !== 'customer' && target !== 'onsite') return { error: 'Invalid contact target', status: 400, code: 'INVALID_CONTACT_TARGET' };
  if (!UUID_RE.test(String(scheduledServiceId || ''))) return { error: 'Invalid visit id', status: 400, code: 'INVALID_VISIT_ID' };
  let visit;
  try {
    visit = await conn('scheduled_services').where({ id: scheduledServiceId }).first('id', 'customer_id', 'technician_id', 'status', 'scheduled_date');
  } catch (err) { throw sanitizeDbError(err, 'resolve_visit'); }
  if (!visit) return { error: 'Visit not found', status: 404, code: 'VISIT_NOT_FOUND' };
  return target === 'onsite' ? resolveOnSiteVisitTarget(conn, visit, { lockRow }) : resolveCustomerVisitTarget(conn, visit);
}

function parseOrThrowOnSiteContact(raw, { customerPhone = null, autoTextOnSiteContact } = {}) {
  const parsed = parseOnSiteContactInput(raw, { customerPhone, autoTextOnSiteContact });
  if (parsed.action === 'error') {
    throw Object.assign(new Error(parsed.error), { status: parsed.status, code: parsed.code, isOperational: true });
  }
  return parsed;
}

async function saveCreatedVisitOnSiteContacts(trx, { primaryVisitId, splitVisits = [], parsed, updatedBy = null }) {
  if (!parsed || parsed.action !== 'set') return;
  await saveOnSiteContactInTx(trx, { scheduledServiceId: primaryVisitId, parsed, updatedBy, mode: 'create' });
  for (const splitRow of splitVisits) {
    if (splitRow?.id) await saveOnSiteContactInTx(trx, { scheduledServiceId: splitRow.id, parsed, updatedBy, mode: 'create' });
  }
}

async function attachOnSiteContactsForRequest(conn, rows, req, { key = 'onSiteContact' } = {}) {
  if (!Array.isArray(rows) || !rows.length) return rows;
  const isAdmin = allowAdminPhone(req);
  const autoFlag = isAdmin && autoTextsGateLive();
  const byId = await loadOnSiteContactsByVisitIds(conn, rows, { includePhone: isAdmin });
  for (const row of rows) {
    if (row && row.id) {
      row[key] = byId.get(String(row.id)) || null;
      if (autoFlag) row.onsiteContactAutoTextsEnabled = true;
    }
  }
  return rows;
}

async function loadSingleOnSiteContactForRequest(conn, visit, req) {
  if (!visit?.id) return null;
  const byId = await loadOnSiteContactsByVisitIds(conn, [visit], { includePhone: allowAdminPhone(req) });
  return byId.get(String(visit.id)) || null;
}

async function visitOnSitePhoneMatches(conn, scheduledServiceId, phoneKey) {
  if (!scheduledServiceId || !phoneKey) return false;
  const onsite = await conn(TABLE).where({ scheduled_service_id: scheduledServiceId }).first('phone_key');
  return Boolean(onsite && onsite.phone_key === phoneKey);
}

module.exports = {
  TABLE, ONSITE_CONTACT_ROLES, ONSITE_ROLE_KEYS,
  phoneKeyOf, toE164, formatRoleLabel, formatDisplayPhone, allowAdminPhone,
  parseOnSiteContactInput, parseOrThrowOnSiteContact, saveOnSiteContactInTx,
  saveCreatedVisitOnSiteContacts, copyOnSiteContactForReplacement,
  isOnSiteSmsBlocked, loadBlockedVisitIds, projectOnSiteContact,
  loadOnSiteContactsByVisitIds, attachOnSiteContactsForRequest,
  loadSingleOnSiteContactForRequest, resolveVisitContact, visitOnSitePhoneMatches,
};
