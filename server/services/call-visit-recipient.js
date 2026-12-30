/**
 * Call-named text recipients (GATE_CALL_GIVEN_VISIT_TEXTS; owner 2026-11-24, "yes, visit only", widened the same day PM
 * to every visit, "auto add them", and built small on 2026-11-26, "simpler").
 *
 * EVERY VISIT: a person recorded from a call also goes on the customer's list (customer_reminder_contacts). Before any
 * visit's text goes out, materializeForVisit copies that list onto the visit as ordinary visit rows, so everything below
 * applies to them unchanged, plus one rule: a copy grants only while the visit's current customer lists the number. List entries are never deleted or changed by a
 * call. Every existing stop route
 * (STOP, suppression, opt-in decline, own choices, a "no texts" call) is read at each send, as for every row. A caller who limits the texts to the booked visit ("just this visit": the extraction's
 * appointment_texts_scope = this_visit) records that visit only and changes nobody on the list. The account holder (in
 * the app) and staff can stop a listed person: a sticky texts_stopped_at mark that declinedByRecipient reads at every send and
 * on the map link, never a row delete, and that no later call clears (listReminderContacts, setReminderContactStopped).
 * The rest of this header describes the per-visit rows.
 *
 * A caller who books a visit and gives another person's number to be texted ("my husband Bob will
 * be home, text him too, here is his number") gives that person the texts for THAT ONE VISIT: its
 * booking confirmation, its reminders and its en-route text. Nothing else. Anything beyond those
 * three still goes through the Reply-YES flow, unchanged.
 *
 * The permission lives on a visit_text_recipients row tied to the visit. This module never writes
 * customers.service_contacts_consent_at, the service-contact slots, recipient_optin or contact
 * login: an earlier build that made the number an account-wide consented contact leaked into
 * login, review asks, email and the YES flow. It READS the person's existing declines (their own
 * text choices, a recipient_optin decline, STOP / suppression) and honors every one.
 *
 * This is the ONE place that decides who is eligible, who is owed a text, what the text says and
 * how it is sent. Every sender asks it:
 *   - the call pipeline records the number when it books the visit (recordForCall); its confirmation
 *     reaches the person through deliverAppointmentNotice like any other;
 *   - appointment-reminders.js deliverAppointmentNotice, for the confirmation (the call pipeline's included)
 *     and the 72 h / 24 h reminders, once per notice and whatever channel the account holder chose;
 *   - twilio.js sendTechEnRoute.
 *
 * What the person receives is informational copy built here, never the holder's template: no
 * reschedule, confirm or move link (the appointment page link carries the visit's management token).
 * The en-route text alone carries a tracker link (owner 2026-11-24, "yes he gets it"), and it is the person's OWN:
 * a map-only token minted on the recipient's row (track_token), never the holder's tracker token (that one opens the
 * report, the invoice and the other visits' links after completion). routes/track-public.js serves that token a
 * reduced view of this one visit. The other texts carry no link. The text goes through the same send layer as every
 * other text, with no
 * "customer-initiated" exemption: the send window applies, and a text held for it is persisted and
 * replayed (visit_text_recipient_deferred in messaging/deferred-replay-registry.js) after a fresh
 * visit, gate and decline check.
 */
const { randomUUID } = require('node:crypto');
const db = require('../models/db');
const logger = require('./logger');
const { toE164, isValidNanpNumber } = require('../utils/phone');
const { mapSecondaryContactToLegacy, canonicalV2Secondary, appointmentTextsScope } = require('../utils/extraction-compat');
const { dateOnlyString, validDateOnly } = require('../utils/date-only');
const { recipientLinkEligible } = require('./track-token-expiry');
const { SCHEDULED_SMS_MAX_ATTEMPTS } = require('./messaging/scheduled-sms-limits');

const SOURCE = 'call_caller_provided';
const CONSENT_VERSION = 'owner-ruling-2026-11-24-visit-only';
const ADMIN_ONSITE_SOURCE = 'admin_onsite_contact';
const ADMIN_ONSITE_CONSENT_VERSION = 'third-party-provided-admin-entered';
const ROLE = 'visit_text_recipient';
const TABLE = 'visit_text_recipients';
// The customer's list of people named on a call for every visit (owner 2026-11-24 PM; owner 2026-11-26 "simpler").
const REMINDER_TABLE = 'customer_reminder_contacts';
const REMINDER_SOURCE = 'customer_reminder_contact';
const REMINDER_CONSENT_VERSION = 'owner-ruling-2026-11-24-every-visit';
const DEFERRED_ENTRY_POINT = 'visit_text_recipient_deferred';

// The only texts a visit-only recipient gets. `purpose` is the send layer's policy purpose (it also
// names the person's own text choice for that purpose); `notice` is how deliverAppointmentNotice names
// the same notice. A reschedule, cancellation, no-show, arrival, completion, review or any other text
// is not here, so it never reaches the recipient. A reschedule keeps the same visit row, so the
// recipient stays; the reminders the new slot arms reach the recipient again. `deferrable`: a text held
// for the send window is worth sending the next morning (a 24 h reminder would land on the visit day
// and an en-route text would be stale, so those are dropped, as for the account contacts).
const KINDS = {
  confirmation: { purpose: 'appointment_confirmation', messageType: 'confirmation', notice: 'confirmation', deferrable: true, dayOnlyOk: true },
  reminder_72h: { purpose: 'appointment_reminder_72h', messageType: 'reminder_72h', notice: '72h', deferrable: true, dayOnlyOk: true },
  reminder_24h: { purpose: 'appointment_reminder_24h', messageType: 'appointment_reminder', notice: '24h', deferrable: false, dayOnlyOk: false },
  en_route: { purpose: 'tech_en_route', messageType: 'tech_en_route', notice: null, deferrable: false, dayOnlyOk: false },
};

// A recipient gets no text about a visit that is over or cancelled, or that waits to be rebooked: 'rescheduled' is the pending-rebook
// placeholder, which keeps the OBSOLETE date and window, so nothing is announced until the replacement slot is live again
// (the recipient row stays through the move).
const LIVE_STATUSES = ['pending', 'confirmed', 'en_route'];

const lastTen = (value) => String(value || '').replace(/\D/g, '').slice(-10);

/** GATE_CALL_GIVEN_VISIT_TEXTS, read at call time. Every sender asks here, so one test double of feature-gates covers them all. */
function gateLive() { return require('../config/feature-gates').callGivenVisitTextsLive?.() === true; }
const onsiteAutoTextsGateLive = () => require('../config/feature-gates').onsiteContactAutoTextsLive?.() === true;
const anyGateLive = () => gateLive() || onsiteAutoTextsGateLive();
const dispatchModeForContacts = (n) => (n > 0 ? (anyGateLive() ? 'all' : null) : (onsiteAutoTextsGateLive() ? 'admin_onsite_only' : null));
const rowAllowedByGate = (row, opts) => (opts.adminOnSiteOnly && row.source !== ADMIN_ONSITE_SOURCE ? false : (row.source === ADMIN_ONSITE_SOURCE ? onsiteAutoTextsGateLive() : (!opts.enforceRowGate || gateLive())));
const adminOnlyOpt = (mode, coveredPhones) => ({ ...(mode === 'admin_onsite_only' ? { adminOnSiteOnly: true } : {}), ...(onsiteAutoTextsGateLive() && coveredPhones ? { coveredPhones } : {}) });
const gateAllowedForNotify = (adminOnSiteOnly) => (adminOnSiteOnly ? onsiteAutoTextsGateLive() : anyGateLive());

/** The visit-only kind for a holder notice ('confirmation', '72h', '24h' in deliverAppointmentNotice), or null. */
function kindForNotice(notice) {
  return notice ? Object.keys(KINDS).find((kind) => KINDS[kind].notice === notice) || null : null;
}
const purposeFor = (kind) => KINDS[kind].purpose;
const messageTypeFor = (kind) => KINDS[kind].messageType;

/**
 * The V2 extraction's own entries, each judged ALONE: the phone and the request must sit on the same
 * entry, and the request is wants_appointment_texts: the caller agreed this person gets the appointment
 * texts, reminders and en-route text. wants_notifications alone (a report or invoice sent to someone) and
 * on_site alone (a person who will be at the property) never qualify. The merged V1/V2 contact is never
 * used, so one person's flag cannot move onto another person's number. Pure.
 */
// Transaction-only parties (realtors, listing agents, home sellers) never join
// the customer's permanent every-visit reminder list (owner 2026-12-15 "fix"):
// when a caller asks to text them, they get map-only texts for THIS visit only.
const VISIT_ONLY_TRANSACTION_ROLES = new Set(['real_estate_agent', 'realtor', 'listing_agent', 'home_seller']);
const VISIT_ONLY_TRANSACTION_ROLE_LIST = [...VISIT_ONLY_TRANSACTION_ROLES];
const isTransactionOnlyRole = (role) => VISIT_ONLY_TRANSACTION_ROLES.has(String(role || '').trim().toLowerCase());
const isVisitOnlyEntry = (rawEntry, mapped) => (
  appointmentTextsScope(rawEntry && rawEntry.appointment_texts_scope) === 'this_visit'
  || isTransactionOnlyRole(mapped?.role)
);

function phoneKeySet(list) {
  return new Set((Array.isArray(list) ? list : []).map(lastTen).filter(Boolean));
}

function collectVisitOnlyPhones(extracted = {}, visitOnlyPhones = []) {
  const out = Array.isArray(visitOnlyPhones) ? [...visitOnlyPhones] : [];
  const sec = extracted?.secondary_contact;
  const role = String(sec?.role || '').trim().toLowerCase();
  if (sec?.phone && VISIT_ONLY_TRANSACTION_ROLES.has(role)) out.push(sec.phone);
  return out;
}

function scanVisitOnlyAndTenantKeys(raw, v2Extraction, visitOnlyPhones) {
  const visitOnlyKeys = phoneKeySet(visitOnlyPhones);
  const tenantKeys = new Set();
  for (const rawEntry of raw) {
    const mapped = mapSecondaryContactToLegacy(rawEntry);
    const key = mapped ? lastTen(mapped.phone) : '';
    if (!key) continue;
    if (isVisitOnlyEntry(rawEntry, mapped)) visitOnlyKeys.add(key);
    if (isTenantRole(mapped.role)) tenantKeys.add(key);
  }
  const canonical = canonicalV2Secondary(v2Extraction);
  const canonicalKey = canonical ? lastTen(canonical.phone) : '';
  if (canonicalKey && VISIT_ONLY_TRANSACTION_ROLES.has(String(canonical.role || '').trim().toLowerCase())) {
    visitOnlyKeys.add(canonicalKey);
  }
  if (canonicalKey && isTenantRole(canonical.role)) tenantKeys.add(canonicalKey);
  return { visitOnlyKeys, tenantKeys };
}

function eligibleEntries(v2Extraction, { excludePhones = [], visitOnlyPhones } = {}) {
  const taken = phoneKeySet(excludePhones);
  const raw = [v2Extraction?.secondary_contact, ...(Array.isArray(v2Extraction?.secondary_contacts) ? v2Extraction.secondary_contacts : [])];
  // A "this_visit" limit, a transaction-only role (including sparse V2 singleton+mirror merges), or a "tenant" role on ANY copy of a number wins for that number.
  const { visitOnlyKeys, tenantKeys } = scanVisitOnlyAndTenantKeys(raw, v2Extraction, visitOnlyPhones);
  const out = [];
  for (const rawEntry of raw) {
    const entry = mapSecondaryContactToLegacy(rawEntry);
    if (!entry || !isValidNanpNumber(entry.phone) || entry.wants_appointment_texts !== true) continue;
    const key = lastTen(entry.phone);
    if (taken.has(key)) continue;
    taken.add(key);
    const rawRole = String(entry.role || '').trim().toLowerCase();
    const role = tenantKeys.has(key) ? 'tenant' : (rawRole && rawRole !== 'unknown' ? rawRole.slice(0, 30) : null);
    out.push({
      phoneKey: key,
      phoneE164: toE164(entry.phone),
      firstName: entry.first_name || null,
      lastName: entry.last_name || null,
      role,
      // "this_visit": the caller limited the texts to the booked visit, so the person is not put on the customer's list.
      // Anything else (ongoing, unspecified, missing) is every visit (owner 2026-11-24 PM).
      thisVisitOnly: visitOnlyKeys.has(key),
    });
  }
  return out;
}

/** Every number that belongs to the call itself or to the caller: never a visit-only recipient. */
function callerNumbers({ call = {}, contactPhone = null, extractedPhone = null, v2Extraction = null } = {}) {
  return [
    call.from_phone, call.to_phone, contactPhone, extractedPhone,
    v2Extraction?.caller?.phone_e164, v2Extraction?.caller?.text_phone_e164,
  ].filter(Boolean);
}

async function suppressedNumber(phoneKey, conn) {
  const row = await conn('messaging_suppression')
    .whereRaw("right(regexp_replace(coalesce(phone, ''), '\\D', '', 'g'), 10) = ?", [phoneKey])
    .where('active', true)
    .first('phone');
  return !!row;
}

/**
 * Record the people the caller asked to text for the visit the call booked. Idempotent: a retry of
 * the call processing finds the row and changes nothing. Never throws on a refused number; a database
 * error propagates (recordForCall swallows it).
 *
 * `blocked`: the call-level SMS verdict (do-not-contact, the TCPA gate, a disclaimed caller number).
 * `excludePhones`: the call legs and the caller's own numbers (callerNumbers).
 */
async function recordForVisit({ scheduledServiceId, customerId = null, callLogId = null, v2Extraction, excludePhones = [], visitOnlyPhones, blocked = false, conn = db }) {
  const result = { recorded: [], skipped: [] };
  if (!scheduledServiceId) return { ...result, skipped: [{ reason: 'no_visit' }] };
  const { disclaimedNumberHeld } = require('./disclaimed-number-holds');
  // The account holder already gets this visit's texts as themselves: no second row for their own number.
  const holder = await conn('scheduled_services as s').join('customers as c', 'c.id', 's.customer_id')
    .where('s.id', scheduledServiceId).first('c.phone', 's.customer_id');
  // The row is bound to the customer whose call authorized it: that customer must be the visit's own (never a visit that is
  // already someone else's), and every later send and tracker read requires the visit to still belong to them.
  if (!holder || !holder.customer_id || (customerId && String(customerId) !== String(holder.customer_id))) {
    return { ...result, skipped: [{ reason: 'customer_mismatch' }] };
  }
  // Every call naming a person as a TENANT durably marks tenant_at on this customer (even for this_visit,
  // wants_appointment_texts=false, SMS-blocked, held/suppressed, or standing rows), and marks any existing
  // contact slot holding that phone under customers FOR UPDATE before any per-visit lock runs.
  const tenantEntries = extractTenantEntries(v2Extraction, { excludePhones: [holder.phone] });
  if (tenantEntries.length) {
    await recordTenantMarkers({ customerId: holder.customer_id, entries: tenantEntries, callLogId, conn });
  }
  if (blocked) return { ...result, skipped: [{ reason: 'call_sms_blocked' }] };
  for (const entry of eligibleEntries(v2Extraction, { excludePhones: [...excludePhones, holder.phone], visitOnlyPhones })) {
    if (await disclaimedNumberHeld(entry.phoneE164, conn, { strict: true })) { result.skipped.push({ reason: 'disclaimed_number' }); continue; }
    if (await suppressedNumber(entry.phoneKey, conn)) { result.skipped.push({ reason: 'suppressed' }); continue; }
    const fresh = {
      scheduled_service_id: scheduledServiceId,
      phone_key: entry.phoneKey,
      phone_e164: entry.phoneE164,
      first_name: entry.firstName ? String(entry.firstName).slice(0, 100) : null,
      last_name: entry.lastName ? String(entry.lastName).slice(0, 100) : null,
      role: entry.role,
      source: SOURCE,
      consent_version: CONSENT_VERSION,
      call_log_id: callLogId,
    };
    // NEVER rebound in place. One transaction per number, serialized per visit by an advisory lock (no row lock on the visit):
    // the visit's customer is re-read inside it, and when the same visit and number already have a row that is not bound to that
    // customer (never bound, or bound to one the visit has left) the row is DELETED and a fresh one is INSERTED, so its id is new.
    // Anything queued or in flight under the old id (a held text, a replay, a handoff recheck, a tracker token) finds no row and
    // drops. A row already bound to the visit's customer is left exactly as it is.
    const outcome = await conn.transaction(async (trx) => {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['visit_text_recipient', String(scheduledServiceId)]);
      const visit = await trx('scheduled_services').where({ id: scheduledServiceId }).first('customer_id');
      if (!visit || !visit.customer_id || (customerId && String(customerId) !== String(visit.customer_id))) return 'customer_mismatch';
      const existing = await trx(TABLE).where({ scheduled_service_id: scheduledServiceId, phone_key: entry.phoneKey }).first('id', 'customer_id', 'source');
      // A row bound to this customer stands as it is, unless it is a copy this customer does not list (a merge moved it here):
      // that grants nothing, so like any ineligible row it is replaced by a fresh row with a NEW id (main's rule above).
      const stands = existing && existing.customer_id && String(existing.customer_id) === String(visit.customer_id)
        && (existing.source !== REMINDER_SOURCE || await listedBy(visit.customer_id, entry.phoneKey, trx));
      if (stands) {
        if (isTenantRole(entry.role)) await trx(TABLE).where({ id: existing.id }).update({ role: 'tenant' });
        return 'kept';
      }
      if (existing) await trx(TABLE).where({ id: existing.id }).del();
      await trx(TABLE).insert({ ...fresh, customer_id: visit.customer_id });
      // Every visit: the person also goes on the customer's list, unless the caller limited it to this visit. ONLY the pass that
      // CREATES this visit's row for the number may list them: upsert preserves listed_for_visits=true and sticky tenant_at/role='tenant'.
      if (!entry.thisVisitOnly) {
        await trx.raw(
          `INSERT INTO ${REMINDER_TABLE} (customer_id, phone_key, phone_e164, first_name, last_name, role, source, consent_version, call_log_id, listed_for_visits, tenant_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, true, CASE WHEN ?::boolean THEN clock_timestamp() ELSE NULL END)
           ON CONFLICT (customer_id, phone_key) DO UPDATE SET
             listed_for_visits = true,
             role = CASE
               WHEN ${REMINDER_TABLE}.tenant_at IS NOT NULL
                 OR lower(trim(coalesce(${REMINDER_TABLE}.role, ''))) = 'tenant'
                 OR lower(trim(coalesce(EXCLUDED.role, ''))) = 'tenant'
               THEN 'tenant'
               ELSE ${REMINDER_TABLE}.role
             END,
             tenant_at = COALESCE(${REMINDER_TABLE}.tenant_at, EXCLUDED.tenant_at)`,
          // The list is the CALLER's customer's (the call's own customer, verified against the visit above), never whoever the
          // visit belongs to later: a visit moved after this read cannot carry the grant onto the other account.
          [customerId || visit.customer_id, fresh.phone_key, fresh.phone_e164, fresh.first_name, fresh.last_name, fresh.role, SOURCE, REMINDER_CONSENT_VERSION, callLogId, isTenantRole(entry.role)],
        );
        // The visit moved to another customer while this ran: undo both writes (the call's grant was for a visit of its own customer).
        const after = await trx('scheduled_services').where({ id: scheduledServiceId }).first('customer_id');
        if (!after || String(after.customer_id || '') !== String(visit.customer_id)) {
          throw Object.assign(new Error('visit customer changed while recording'), { code: 'VISIT_CUSTOMER_CHANGED' });
        }
      }
      return 'created';
    });
    if (outcome === 'customer_mismatch') { result.skipped.push({ reason: 'customer_mismatch' }); continue; }
    result.recorded.push({ phoneKey: entry.phoneKey, created: outcome === 'created' });
  }
  return result;
}

function isTenantRole(role) {
  return String(role || '').trim().toLowerCase() === 'tenant';
}

/**
 * Extract normalized tenant entries from V2 extraction (`secondary_contact` and `secondary_contacts[]`),
 * regardless of `appointment_texts_scope` or `wants_appointment_texts`, excluding caller-excluded phones
 * (such as the account holder's own phone or company line). Pure.
 */
function extractTenantEntries(v2Extraction, { excludePhones = [] } = {}) {
  const taken = new Set(excludePhones.map(lastTen).filter(Boolean));
  const raw = [v2Extraction?.secondary_contact, ...(Array.isArray(v2Extraction?.secondary_contacts) ? v2Extraction.secondary_contacts : [])];
  const out = [];
  for (const rawEntry of raw) {
    const entry = mapSecondaryContactToLegacy(rawEntry);
    if (!entry || !isValidNanpNumber(entry.phone) || !isTenantRole(entry.role)) continue;
    const key = lastTen(entry.phone);
    if (!key || taken.has(key)) continue;
    taken.add(key);
    out.push({
      phoneKey: key,
      phoneE164: toE164(entry.phone),
      firstName: entry.first_name ? String(entry.first_name).slice(0, 100) : null,
      lastName: entry.last_name ? String(entry.last_name).slice(0, 100) : null,
      role: 'tenant',
    });
  }
  return out;
}

/**
 * Durably upsert `tenant_at` on `customer_reminder_contacts` (never cleared by later calls, and keeping
 * `listed_for_visits = false` for non-list calls) and mark any existing matching slot on `customers`
 * via `customer-contact.markServiceContactSlotsAsTenant` under the `customers` FOR UPDATE row lock.
 */
async function recordTenantMarkers({ customerId, entries = [], callLogId = null, conn = db }) {
  if (!customerId || !entries.length) return { marked: 0 };
  const run = async (trx) => {
    const cust = await trx('customers').where({ id: customerId }).forUpdate().first();
    if (!cust) return { marked: 0 };
    const holderKey = lastTen(cust.phone);
    const markedKeys = [];
    for (const entry of entries) {
      if (!entry?.phoneKey || entry.phoneKey === holderKey) continue;
      await trx.raw(
        `INSERT INTO ${REMINDER_TABLE} (customer_id, phone_key, phone_e164, first_name, last_name, role, source, consent_version, call_log_id, listed_for_visits, tenant_at)
         VALUES (?, ?, ?, ?, ?, 'tenant', ?, ?, ?, false, clock_timestamp())
         ON CONFLICT (customer_id, phone_key) DO UPDATE SET
           role = 'tenant',
           tenant_at = COALESCE(${REMINDER_TABLE}.tenant_at, EXCLUDED.tenant_at)`,
        [customerId, entry.phoneKey, entry.phoneE164, entry.firstName, entry.lastName, SOURCE, REMINDER_CONSENT_VERSION, callLogId],
      );
      markedKeys.push(entry.phoneKey);
    }
    if (markedKeys.length) {
      await require('./customer-contact').markServiceContactSlotsAsTenant(trx, cust, markedKeys);
    }
    return { marked: markedKeys.length };
  };
  try {
    return conn.isTransaction ? await run(conn) : await conn.transaction(run);
  } catch (err) {
    throw codeOnly(err);
  }
}

/** Fail-soft helper for calls where tenant info is named even without a new visit booking. */
async function recordTenantMarkersForCall({ customerId, call = {}, v2Extraction, conn = db }) {
  if (!gateLive() || !customerId || !v2Extraction) return null;
  try {
    const cust = await conn('customers').where({ id: customerId }).first('phone');
    const companyPhone = call?.direction === 'outbound' ? call?.from_phone : call?.to_phone;
    const entries = extractTenantEntries(v2Extraction, { excludePhones: [cust?.phone, companyPhone] });
    if (!entries.length) return { marked: 0 };
    return await recordTenantMarkers({ customerId, entries, callLogId: call?.id || null, conn });
  } catch (err) {
    logger.warn(`[call-visit-recipient] tenant marker not recorded for customer ${customerId}: ${err.code || err.name || 'error'}`);
    return null;
  }
}

/**
 * The call pipeline's entry, at the point it books the visit. Fail-soft: a write error leaves the person
 * unrecorded (nobody extra is texted) and never touches the booking. `blocked` is the call-level SMS verdict.
 */
async function recordForCall({ scheduledServiceId, customerId, call, contactPhone = null, extracted = {}, v2Extraction, visitOnlyPhones = [], blocked = false }) {
  if (!gateLive() || !customerId) return null;
  try {
    const result = await recordForVisit({
      scheduledServiceId,
      customerId,
      callLogId: call.id,
      v2Extraction,
      excludePhones: callerNumbers({ call, contactPhone, extractedPhone: extracted.phone, v2Extraction }),
      visitOnlyPhones: collectVisitOnlyPhones(extracted, visitOnlyPhones),
      blocked,
    });
    if (result.recorded.length) logger.info(`[call-visit-recipient] ${result.recorded.length} recipient(s) recorded for visit ${scheduledServiceId}`);
    return result;
  } catch (err) {
    logger.warn(`[call-visit-recipient] not recorded for visit ${scheduledServiceId}: ${err.code || err.name || 'error'}`);
    return null;
  }
}

/**
 * Copy the customer's every-visit people onto this visit, so the visit's own rows drive the send exactly as a call-recorded
 * row does. One statement: the visit's CURRENT customer and live status are read in the same INSERT ... SELECT that writes,
 * so a visit moved to another customer gets that customer's people, never the old one's. A person already on the visit for
 * this customer is left alone; a row for the number bound to anyone else is replaced. Serialized with recordForVisit by the same
 * per-visit advisory lock. Throws on a database error (the sender treats it like an unreadable recipient list).
 */
async function materializeForVisit(scheduledServiceId, conn = db, { expectedCustomerId = null } = {}) {
  if (!scheduledServiceId) return null;
  return conn.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['visit_text_recipient', String(scheduledServiceId)]);
    // ONE read of the visit's customer; both statements below are pinned to it, and it is checked again after them.
    const visit = await trx('scheduled_services').where({ id: scheduledServiceId }).first('customer_id');
    if (!visit || !visit.customer_id) return null;
    const owner = String(visit.customer_id);
    // The sender's notice was built for one customer: a visit that belongs to another now copies nothing and sends nothing
    // (a failed read: one staff bell).
    if (expectedCustomerId && String(expectedCustomerId) !== owner) {
      throw Object.assign(new Error('visit customer is not the notice\'s customer'), { code: 'VISIT_CUSTOMER_CHANGED' });
    }
    const live = [...LIVE_STATUSES];
    // A row for a listed number that is NOT bound to the visit's current customer (never bound, or left over from a customer the
    // visit was moved away from) would hold the unique key and block the copy: delete it first, so the copy is a fresh row with a
    // NEW id and anything queued or minted under the old id (a held text, a claim, a tracker token) finds no row and drops.
    const rolePlaceholders = VISIT_ONLY_TRANSACTION_ROLE_LIST.map(() => '?').join(', ');
    await trx.raw(
      `DELETE FROM ${TABLE} r
        USING scheduled_services s
        WHERE s.id = ? AND s.customer_id = ? AND s.status IN (${live.map(() => '?').join(', ')}) AND r.scheduled_service_id = s.id
          AND r.customer_id IS DISTINCT FROM s.customer_id
          AND r.phone_key IN (SELECT c.phone_key FROM ${REMINDER_TABLE} c WHERE c.customer_id = s.customer_id AND c.listed_for_visits = true AND LOWER(TRIM(COALESCE(c.role, ''))) NOT IN (${rolePlaceholders}))`,
      [scheduledServiceId, owner, ...live, ...VISIT_ONLY_TRANSACTION_ROLE_LIST],
    );
    await trx.raw(
      `INSERT INTO ${TABLE} (scheduled_service_id, customer_id, phone_key, phone_e164, first_name, last_name, role, source, consent_version, call_log_id)
       SELECT s.id, s.customer_id, c.phone_key, c.phone_e164, c.first_name, c.last_name, c.role, ?, c.consent_version, c.call_log_id
         FROM scheduled_services s
         JOIN ${REMINDER_TABLE} c ON c.customer_id = s.customer_id AND c.listed_for_visits = true AND c.texts_stopped_at IS NULL
           AND LOWER(TRIM(COALESCE(c.role, ''))) NOT IN (${rolePlaceholders})
        WHERE s.id = ? AND s.customer_id = ? AND s.status IN (${LIVE_STATUSES.map(() => '?').join(', ')})
       ON CONFLICT (scheduled_service_id, phone_key) DO NOTHING`,
      [REMINDER_SOURCE, ...VISIT_ONLY_TRANSACTION_ROLE_LIST, scheduledServiceId, owner, ...LIVE_STATUSES],
    );
    // The visit moved to another customer while the copy ran: the copy may be incomplete for the new customer. Throw, so the
    // sender treats it as an unreadable recipient list (one staff bell), never a silent miss.
    const again = await trx('scheduled_services').where({ id: scheduledServiceId }).first('customer_id');
    if (!again || String(again.customer_id || '') !== owner) {
      throw Object.assign(new Error('visit customer changed during the every-visit copy'), { code: 'VISIT_CUSTOMER_CHANGED' });
    }
    return owner;
  });
}

const { lineageWithMergeSql, stoppedSql } = require('./reminder-stop-sql');

// A database failure here answers with its code only: the bound phone key never reaches a log.
function codeOnly(err) {
  return Object.assign(new Error('caller-named list read or write failed'), { code: (err && err.code) || 'REMINDER_LIST_DB' });
}

// Stopped for this customer (its own list or a merged-in one). Throws a code-only error; callers fail closed.
async function stoppedOnList(customerId, phoneKey, conn) {
  if (!customerId || !phoneKey) return false;
  try {
    // EXISTS over the list table itself: a stop row is a row of this table, so the outer read finds one exactly when a
    // stop counts.
    return !!(await conn(REMINDER_TABLE).whereRaw(stoppedSql('?', '?'), [phoneKey, customerId, customerId, customerId, phoneKey]).first('id'));
  } catch (err) {
    throw codeOnly(err);
  }
}

// The stop that counts for each listed number of this customer (own or merged-in, after its own last Restart).
async function effectiveStops(customerId, phoneKeys, conn) {
  const out = new Map();
  if (!phoneKeys.length) return out;
  const rows = await conn(`${REMINDER_TABLE} as st`)
    .whereIn('st.phone_key', phoneKeys)
    .whereNotNull('st.texts_stopped_at')
    .whereRaw(
      `EXISTS (SELECT 1 FROM (${lineageWithMergeSql('?')}) lin WHERE lin.id = st.customer_id `
      + `AND (st.customer_id = ?::uuid OR GREATEST(st.texts_stopped_at, lin.merged_at) > COALESCE((SELECT o.texts_restarted_at FROM ${REMINDER_TABLE} o WHERE o.customer_id = ?::uuid AND o.phone_key = st.phone_key), '-infinity'::timestamptz)))`,
      [customerId, customerId, customerId],
    )
    .orderBy('st.texts_stopped_at', 'asc').select('st.phone_key', 'st.texts_stopped_at', 'st.texts_stopped_by');
  for (const r of rows) if (!out.has(r.phone_key)) out.set(r.phone_key, r);
  return out;
}

function stopFields(phoneKey, stops) {
  const stop = stops.get(phoneKey) || null;
  return { stopped: !!stop, stoppedAt: stop ? stop.texts_stopped_at : null, stoppedBy: stop ? stop.texts_stopped_by || null : null };
}

// The customer lists the number for every visit (excluding transaction-only roles).
async function listedBy(customerId, phoneKey, conn) {
  const placeholders = VISIT_ONLY_TRANSACTION_ROLE_LIST.map(() => '?').join(', ');
  return !!(await conn(REMINDER_TABLE)
    .where({ customer_id: customerId, phone_key: phoneKey, listed_for_visits: true })
    .whereRaw(`LOWER(TRIM(COALESCE(role, ''))) NOT IN (${placeholders})`, VISIT_ONLY_TRANSACTION_ROLE_LIST)
    .first('id'));
}

/**
 * Has this person declined, by any existing route? Their own text choices as a service contact (this
 * purpose or texts altogether), a recipient_optin decline on the account, STOP or any active
 * suppression. Read only. Throws on an unreadable answer; callers fail closed.
 */
async function declinedByRecipient({ customerId, phoneKey, phoneE164, purpose, source = null, conn = db }) {
  // A stop on the customer's list (the account holder in the app, or staff) is sticky and covers EVERY visit row of the
  // number on this customer: list copies and a call's "just this visit" grant alike. Nothing is deleted.
  if (await stoppedOnList(customerId, phoneKey, conn)) return true;
  // The person's own saved choices row: a direct read (code-only errors, no write), whatever GATE_CONTACT_LOGIN says. That gate
  // only governs whether the contact pages and the holder's senders use the table; a decline saved there is a decline for this
  // feature too. contactPhoneDeclinesText is not used (it skips with the gate off and logs err.message). failClosed: a missing
  // or unreadable choices table THROWS (a send is held and retried, the link answers an error) instead of reading as "no choices".
  const prefs = require('./contact-notification-prefs');
  if (!prefs.contactAllows(await prefs.getContactPrefRow(customerId, phoneE164, { dbh: conn, failClosed: true }), KINDS_BY_PURPOSE[purpose]?.prefsColumn ?? null, 'sms')) return true;
  const blockedOptinStatuses = source === ADMIN_ONSITE_SOURCE ? ['declined', 'pending'] : ['declined'];
  const optin = blockedOptinStatuses.length === 1
    ? await conn('recipient_optin').where({ customer_id: customerId, phone_key: phoneKey, status: 'declined' }).first('status')
    : await conn('recipient_optin').where({ customer_id: customerId, phone_key: phoneKey }).whereIn('status', blockedOptinStatuses).first('status');
  if (optin) return true;
  return suppressedNumber(phoneKey, conn);
}
// The send layer's own prefsColumn per purpose: the person's "do not send me this notice" choice is read from it.
const KINDS_BY_PURPOSE = {
  appointment_confirmation: { prefsColumn: 'appointment_confirmation' },
  appointment_reminder_72h: { prefsColumn: 'service_reminder_72h' },
  appointment_reminder_24h: { prefsColumn: 'service_reminder_24h' },
  tech_en_route: { prefsColumn: 'tech_en_route' },
};

/**
 * The visit-only recipients owed a text of `kind` for this visit right now, as contacts a sender can
 * text. Empty for a visit that is cancelled or over, a number the account holder (or the sender) already
 * texts, anything in `excludePhones`, and anyone who has declined (declinedByRecipient). Fails closed: a
 * read error answers nobody (`throwOnError` re-throws it for the replay, which retries instead).
 */
function gateLiveForSource(source) {
  return source === ADMIN_ONSITE_SOURCE ? onsiteAutoTextsGateLive() : gateLive();
}

async function contactsForVisit(scheduledServiceId, kind, opts) {
  const { excludePhones = [], conn = db, throwOnError = false, anyVisitStatus = false, copiedFor, recipientId, adminOnSiteOnly, readOnly, enforceRowGate } = opts || {};
  if (!scheduledServiceId || !KINDS[kind]) return [];
  try {
    const visit = await conn('scheduled_services').where({ id: scheduledServiceId }).first('id', 'status', 'scheduled_date', 'window_start', 'customer_id', 'service_type');
    // `anyVisitStatus`: the tracker link also serves a visit that is on site or just completed (its own lifetime rule limits it); a send never does.
    if (!visit || (!anyVisitStatus && !LIVE_STATUSES.includes(String(visit.status)))) return [];
    assertStillCopiedFor(visit, copiedFor);
    // `recipientId`: one person's recheck reads that row only.
    const rows = (await conn(TABLE).where({ scheduled_service_id: scheduledServiceId, ...(recipientId ? { id: recipientId } : {}) }).orderBy('created_at', 'asc'))
      .filter((row) => rowAllowedByGate(row, { adminOnSiteOnly, enforceRowGate }));
    if (!rows.length) return [];
    const holder = await conn('customers').where({ id: visit.customer_id }).first('phone');
    const taken = new Set([...excludePhones, holder?.phone].map(lastTen).filter(Boolean));
    const contacts = [];
    for (const row of rows) {
      const contact = await ownedContact(row, visit, kind, conn, taken, { readOnly });
      if (contact) contacts.push(contact);
    }
    return contacts;
  } catch (err) {
    if (throwOnError) throw err;
    logger.warn(`[call-visit-recipient] recipients unreadable for visit ${scheduledServiceId}: ${err.code || err.name || 'db_error'}`);
    return [];
  }
}

// `copiedFor`: the customer whose list the sender just copied. A visit that moved since is a failed read (one staff bell),
// never a silent empty answer.
function assertStillCopiedFor(visit, copiedFor) {
  if (copiedFor && String(visit.customer_id || '') !== String(copiedFor)) {
    throw Object.assign(new Error('visit customer changed after the every-visit copy'), { code: 'VISIT_CUSTOMER_CHANGED' });
  }
}

// The row was recorded for THIS visit's customer. A null customer_id (never bound) or another customer's is never eligible.
function rowBelongsToVisitCustomer(row, visit) {
  return Boolean(row && visit && row.customer_id && visit.customer_id && String(row.customer_id) === String(visit.customer_id));
}

async function adminOnSitePhoneStillMatches(row, visit, conn, readOnly) {
  if (row.source !== ADMIN_ONSITE_SOURCE || await require('./onsite-contact').visitOnSitePhoneMatches(conn, visit.id, row.phone_key)) return true;
  if (!readOnly && typeof conn(TABLE)?.where === 'function') await conn(TABLE).where({ id: row.id, source: ADMIN_ONSITE_SOURCE }).del().catch(() => {});
  return false;
}

// One recipient row as a contact a sender can text, or null: a number already texted (`taken`), a row bound to another customer (the
// visit was reassigned) or to none, or a person who has declined.
async function ownedContact(row, visit, kind, conn, taken, opts) {
  if (taken.has(row.phone_key) || !rowBelongsToVisitCustomer(row, visit)) return null;
  if (!(await adminOnSitePhoneStillMatches(row, visit, conn, Boolean(opts && opts.readOnly)))) return null;
  // A copy of the every-visit list grants only while the visit's CURRENT customer lists the number: a merge moves the visit
  // (and the copy) to an account that may not list them. Entries are never deleted, so this answer only ever widens when that
  // customer itself lists the person.
  if (row.source === REMINDER_SOURCE && (isTransactionOnlyRole(row.role) || !(await listedBy(visit.customer_id, row.phone_key, conn)))) return null;
  if (await declinedByRecipient({ customerId: visit.customer_id, phoneKey: row.phone_key, phoneE164: row.phone_e164, purpose: KINDS[kind].purpose, source: row.source, conn })) return null;
  const windowStart = visit.window_start ? String(visit.window_start).slice(0, 5) : null;
  const scheduledDate = dateOnlyString(visit.scheduled_date);
  return {
    phone: row.phone_e164,
    email: null,
    name: [row.first_name, row.last_name].filter(Boolean).join(' '),
    // Not a service-contact role: the send runs at phone_matches_customer trust. This person has no slot and no login.
    role: ROLE,
    source: row.source || SOURCE,
    visitRecipientId: row.id,
    // The customer this row was recorded for, carried in every send's recheck and replay: a row with another binding is another row.
    recipientCustomerId: row.customer_id,
    claimKey: `${kind}:${scheduledDate || ''}T${windowStart || ''}`,
    visit: { id: visit.id, customerId: visit.customer_id, serviceType: visit.service_type, scheduledDate, windowStart },
  };
}

/**
 * The text itself: informational, no management link (see the header). Pure.
 * `facts`: { label, day, date, window, dayOnly } for a visit text; { techName, etaMinutes, trackUrl } for en route
 * (trackUrl: an https link or nothing; anything else is dropped; the sender never passes it, buildMessage derives it).
 * `dayOnly`: the holder's notice promised only the day (GATE_DAY_ONLY_PROMISE), so this one does too.
 */
function informationalBody(kind, firstName, facts = {}) {
  const hi = `Hi ${firstName || 'there'},`;
  const label = facts.label || 'Your service';
  const visit = facts.dayOnly
    ? `${label} is scheduled for ${facts.day}, ${facts.date}.`
    : `${label} is scheduled for ${facts.day}, ${facts.date}, arriving ${facts.window}.`;
  const stop = 'Reply STOP to opt out.';
  if (kind === 'confirmation') {
    const next = facts.dayOnly
      ? 'We will text you the arrival window the day before, and again when the technician is on the way.'
      : 'We will text you a reminder before the visit and again when the technician is on the way.';
    return `${hi} Waves here. ${visit} ${next} ${stop}`;
  }
  if (kind === 'en_route') {
    const eta = facts.etaMinutes ? `, about ${facts.etaMinutes} minutes away` : '';
    const url = typeof facts.trackUrl === 'string' && /^https:\/\/\S+$/.test(facts.trackUrl) ? facts.trackUrl : null;
    const track = url ? ` Track live: ${url}` : '';
    return `${hi} Waves here. ${facts.techName || 'Your technician'} is on the way${eta}.${track} ${stop}`;
  }
  const next = facts.dayOnly ? ' We will text you the arrival window the day before.' : '';
  return `${hi} a reminder from Waves. ${visit}${next} ${stop}`;
}

/** A send that was accepted, or reached the provider with an unknown fate, or is queued for the replay: the claim stays. */
function deliveryAccepted(result) {
  if (typeof result === 'boolean') return result;
  if (!result) return false;
  if (result.visitRecipientQueued === true) return true;
  const { classifyDeliveryCertainty } = require('./messaging/send-customer-message');
  const certainty = typeof classifyDeliveryCertainty === 'function' ? classifyDeliveryCertainty(result) : null;
  if (certainty === 'sent') return true;
  return (certainty === 'unknown' || certainty === null) && (result.sent === true || result.deliveryOutcome === 'uncertain');
}

/**
 * Run `send` for one recipient at most once per text kind and visit slot. The claim is written before
 * the send and released when nothing reached the provider, so a retry or a second sender never texts
 * the same message twice, and a text that never went out is still owed. Returns { skipped, reason }
 * when the claim was already taken or could not be written (fail closed: no claim, no text).
 */
async function sendOnce(contact, send, { conn = db } = {}) {
  // The claim value is a token, so a release (this send's own, or a queued replay's) removes ONLY the claim it made.
  const claimToken = randomUUID();
  let claimed;
  try {
    claimed = await conn(TABLE)
      .where({ id: contact.visitRecipientId, customer_id: contact.visit.customerId })
      .whereRaw('NOT jsonb_exists(deliveries, ?)', [contact.claimKey])
      .update({ deliveries: conn.raw('deliveries || jsonb_build_object(?::text, ?::text)', [contact.claimKey, claimToken]) });
  } catch (err) {
    logger.warn(`[call-visit-recipient] claim failed for ${contact.claimKey}: ${err.code || err.name || 'db_error'}`);
    return { skipped: true, reason: 'claim_failed' };
  }
  if (!claimed) return { skipped: true, reason: 'already_sent' };
  let result;
  try {
    result = await send(claimToken);
  } catch (err) {
    // A throw may have reached the provider: keep the claim (no double text) unless the error proves it did not.
    if (err && err.providerOutcome && !deliveryAccepted(err.providerOutcome)) await releaseClaim(contact.visitRecipientId, contact.claimKey, claimToken, conn);
    throw err;
  }
  if (!deliveryAccepted(result)) await releaseClaim(contact.visitRecipientId, contact.claimKey, claimToken, conn);
  return { skipped: false, result };
}

// Removes the claim only while it still holds `claimToken` (never another sender's newer claim). Best-effort for a send's own
// release; `throwOnError` is for the replay's terminal hook, which the worker retries.
async function releaseClaim(visitRecipientId, claimKey, claimToken, conn = db, { throwOnError = false } = {}) {
  const release = conn(TABLE)
    .where({ id: visitRecipientId })
    .whereRaw('deliveries ->> ? = ?', [claimKey, String(claimToken || '')])
    .update({ deliveries: conn.raw('deliveries - ?::text', [claimKey]) });
  if (throwOnError) return release;
  return release.catch((err) => logger.warn(`[call-visit-recipient] claim release failed for ${claimKey}: ${err.code || err.name || 'db_error'}`));
}

/**
 * Persist a text the send window held, to replay it later (deferred-replay-registry visit_text_recipient_deferred).
 * The row belongs to the recipient's own number and is frozen to the visit slot it describes. Returns true when queued.
 */
async function queueDeferred({ contact, kind, body, result, promiseMeta = {}, recheckMeta = {}, claimToken = null, conn = db }) {
  const TWILIO_NUMBERS = require('../config/twilio-numbers');
  const row = {
    customer_id: contact.visit.customerId,
    direction: 'outbound',
    from_phone: TWILIO_NUMBERS.getOutboundNumber(),
    to_phone: contact.phone,
    message_body: body,
    status: 'scheduled',
    scheduled_for: new Date(result.nextAllowedAt),
    message_type: KINDS[kind].messageType,
    metadata: JSON.stringify({
      entry_point: DEFERRED_ENTRY_POINT,
      scheduled_service_id: contact.visit.id,
      visit_recipient_id: contact.visitRecipientId,
      claim_key: contact.claimKey,
      claim_token: claimToken,
      kind,
      appointment_contact_role: ROLE,
      ...(contact.source === ADMIN_ONSITE_SOURCE ? { visit_recipient_source: ADMIN_ONSITE_SOURCE } : {}),
      original_block_code: 'QUIET_HOURS_HOLD',
      ...promiseMeta,
      ...(recheckMeta.arrival_start ? { arrival_start: recheckMeta.arrival_start } : {}),
      ...(recheckMeta.recipient_hint ? { recipient_hint: recheckMeta.recipient_hint } : {}),
      ...(recheckMeta.recipient_customer_id ? { recipient_customer_id: recheckMeta.recipient_customer_id } : {}),
      replay_purpose: KINDS[kind].purpose,
      slot_scheduled_date: contact.visit.scheduledDate,
      ...(contact.visit.windowStart ? { slot_window_start: contact.visit.windowStart } : {}),
      resolve_from_by_customer: true,
      requires_registered_dispatch: true,
    }),
  };
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await conn('sms_log').insert(row);
      return true;
    } catch (err) {
      if (attempt === 3) logger.error(`[call-visit-recipient] held ${kind} text not queued for visit ${contact.visit.id}: ${err.code || err.name || 'error'}`);
      else await new Promise((resolve) => setTimeout(resolve, attempt * 250));
    }
  }
  return false;
}

/**
 * Those of `otherIds` with an on-site contact visit `scheduledServiceId` does not have: only their own En route tells that
 * person (the once-a-day rule, one-text-per-day.js, stands the rest of that visit's text down).
 */
async function visitsWithOwnOnSite(scheduledServiceId, otherIds, conn = db) {
  if (!otherIds.length || !onsiteAutoTextsGateLive()) return [];
  const rows = await conn(TABLE).where({ source: ADMIN_ONSITE_SOURCE }).whereIn('scheduled_service_id', [scheduledServiceId, ...otherIds])
    .select('scheduled_service_id', 'phone_key');
  const told = new Set(rows.filter((row) => row.scheduled_service_id === scheduledServiceId).map((row) => row.phone_key));
  return otherIds.filter((id) => rows.some((row) => row.scheduled_service_id === id && !told.has(row.phone_key)));
}

/**
 * Text the visit-only recipients of this visit for one kind of notice: the ONE function every sender calls.
 * `excludePhones`: the numbers the sender already texts. `context`: en route only, { techName, etaMinutes, trackUrlFor(token) }.
 * `dayOnly`: the holder's confirmation or 72 h reminder promised only the day, so this one does too.
 * `gate(contact)`: optional per-recipient check by the sender, 'send' (default), 'skip' or 'abort'
 * (the pipeline lost its claim). Never throws into the sender. Returns false only when a gate aborted.
 */
async function notifyVisitRecipients({ scheduledServiceId, kind, customerId, excludePhones = [], context = {}, dayOnly = false, gate = null, adminOnSiteOnly, coveredPhones, conn = db }) {
  if (!gateAllowedForNotify(adminOnSiteOnly) || !KINDS[kind] || !scheduledServiceId) return true;
  let contacts;
  try {
    contacts = await copyThenList(scheduledServiceId, kind, { customerId, excludePhones, adminOnSiteOnly, conn });
  } catch (err) {
    // A lookup that throws is NOT "nobody is owed": the person named on the call may have been left without a text. No retry
    // (a late retry cannot prove it is still for the same slot); ONE admin bell per visit and notice, so someone can text them.
    logger.warn(`[call-visit-recipient] ${kind} for visit ${scheduledServiceId}: recipients unreadable (${err.code || err.name || 'error'})`);
    await raiseUnsentBell({ scheduledServiceId, kind });
    return true;
  }
  try {
    for (const contact of contacts) {
      const verdict = gate ? await gate(contact) : 'send';
      if (verdict === 'abort') return false;
      if (verdict === 'skip') continue;
      await sendToRecipient({ contact, kind, context, dayOnly: dayOnly === true && KINDS[kind].dayOnlyOk, coveredPhones, conn });
    }
  } catch (err) {
    logger.warn(`[call-visit-recipient] ${kind} for visit ${scheduledServiceId} skipped: ${err.code || err.name || 'error'}`);
  }
  return true;
}

async function groupedSiblingIds(conn, scheduledServiceId, kind, includeSelf) {
  const row = await conn('scheduled_services').where({ id: scheduledServiceId }).first('visit_id');
  if (!row?.visit_id) return [];
  const q = conn('scheduled_services').where({ visit_id: row.visit_id }).whereIn('status', LIVE_STATUSES);
  if (!includeSelf) q.whereNot({ id: scheduledServiceId });
  if (kind === 'en_route') q.where({ track_state: 'en_route' });
  return q.pluck('id');
}
const errTag = (err) => err?.code || err?.name || 'error';
async function notifyGroupedSiblingAdminOnSite(opts) {
  const { scheduledServiceId, kind, customerId, coveredPhones, context, dayOnly, stillOwnsClaim, gateFor, includeSelf, conn } = opts;
  if (!onsiteAutoTextsGateLive() || !scheduledServiceId || !KINDS[kind]) return;
  const dbConn = conn || db;
  let sibs;
  try { sibs = await groupedSiblingIds(dbConn, scheduledServiceId, kind, includeSelf === true); } catch (err) { logger.warn(`[call-visit-recipient] sibling lookup for ${scheduledServiceId} skipped: ${errTag(err)}`); return; }
  const seen = coveredPhones || new Set();
  for (const sid of sibs) {
    if (stillOwnsClaim && !(await stillOwnsClaim())) return;
    await notifyVisitRecipients({ scheduledServiceId: sid, kind, customerId, excludePhones: [...seen], context, dayOnly: dayOnly === true, adminOnSiteOnly: true, gate: gateFor?.(sid) || null, coveredPhones: seen, conn: dbConn });
  }
}

// The every-visit copy for the notice's customer (ONLY when GATE_CALL_GIVEN_VISIT_TEXTS is on), then the people owed this text.
async function copyThenList(scheduledServiceId, kind, { customerId, excludePhones, adminOnSiteOnly = false, conn }) {
  let copiedFor = customerId || null;
  if (!adminOnSiteOnly && gateLive()) {
    copiedFor = await materializeForVisit(scheduledServiceId, conn, { expectedCustomerId: customerId });
    if (!copiedFor) return [];
  }
  return contactsForVisit(scheduledServiceId, kind, { excludePhones, conn, throwOnError: true, copiedFor, adminOnSiteOnly, enforceRowGate: true });
}

// The bell for a notice that could not be sent because the recipients could not be read. The copy and the dedupe key carry no
// phone number, name or link (the row is about the visit, whose page lists the person); one bell per visit and kind.
const UNSENT_WORDS = {
  confirmation: 'The booking text',
  reminder_72h: 'The 3-day reminder',
  reminder_24h: 'The next-day reminder',
  en_route: 'The on-the-way text',
};
// The dispatch page opens a visit on its day: `date` (the visit's Eastern scheduled date, YYYY-MM-DD) rides in the link as the page's
// own `date` parameter. The handoff path knows it from the claim key; the lookup path reads it (a failed read leaves it out).
async function visitDateForBell(scheduledServiceId, date) {
  if (validDateOnly(date)) return date;
  try {
    const row = await db('scheduled_services').where({ id: scheduledServiceId }).first('scheduled_date');
    return dateOnlyString(row && row.scheduled_date) || null;
  } catch {
    return null;
  }
}

// "Bob, ending 0002": a first name and the last 4 digits, enough for staff to tell who; never the full number.
function recipientHint(contact) {
  const first = String(contact.name || '').trim().split(/\s+/)[0] || 'The person';
  const last4 = String(contact.phone || '').replace(/\D/g, '').slice(-4);
  return last4 ? `${first}, ending ${last4}` : first;
}

async function raiseUnsentBell({ scheduledServiceId, kind, date = null, hint = null }) {
  try {
    const { raiseAdminAlert } = require('./admin-alert-compose');
    const day = await visitDateForBell(scheduledServiceId, date);
    await raiseAdminAlert('appointment', {
      area: 'Schedule',
      action: 'check the person named on the call before texting',
      // One sentence of at most 110 characters: what was not sent, and what staff check before texting by hand.
      why: `${UNSENT_WORDS[kind] || 'A text'} was not sent; check they are on the visit, its time and that they may be texted.`,
      severity: 'needs-you',
      link: `/admin/dispatch?tab=schedule${day ? `&date=${encodeURIComponent(day)}` : ''}&appointment=${encodeURIComponent(scheduledServiceId)}`,
      subject: { type: 'visit', id: String(scheduledServiceId) },
      doneWhen: 'visit_checked',
      who: 'person',
    }, {
      bell: true,
      // Who to check: the recipient when it is known (the handoff path), every named person when the lookup itself failed.
      detail: hint
        ? `${hint} was not sent this text. Check them, and anyone else named on the call, before texting: still on the visit, the visit time, and that they may be texted.`
        : 'The people named on the call could not be read, so none of them may have been sent this text. Check every person the caller named on this visit before texting: still on the visit, the visit time, and that they may be texted.',
      dedupeKey: `visit-recipient-text-unsent:${scheduledServiceId}:${kind}`,
      metadata: { scheduledServiceId: String(scheduledServiceId), kind },
    });
  } catch (err) {
    logger.warn(`[call-visit-recipient] unsent bell for visit ${scheduledServiceId} not raised: ${err.code || err.name || 'error'}`);
  }
}

// The arrival the copy quotes AND the move guard compares, from one read: a later service in a combined reservation
// arrives with the shared start, not its own window_start.
async function arrivalSnapshot(visit, conn) {
  const { spokenArrivalWindow } = require('../utils/sms-time-format');
  let start = visit.windowStart;
  try {
    const row = await conn('scheduled_services').where({ id: visit.id }).first('id', 'reservation_service_mix', 'window_start');
    if (row) start = await require('./reservation-arrival').arrivalStartForService(conn, row);
  } catch (err) {
    logger.warn(`[call-visit-recipient] arrival unreadable for visit ${visit.id}: ${err.code || err.name || 'error'}`);
  }
  const hhmm = String(start || '').slice(0, 5);
  return { hhmm, window: spokenArrivalWindow(hhmm) };
}

/**
 * The recipient's OWN map-only tracker credential, minted on first use. One atomic write: two senders racing get the
 * same token. The holder's tracker token is never read here: it opens the report, the invoice and the other visits' links.
 */
async function ensureTrackToken(visitRecipientId, customerId, conn = db) {
  const rows = await conn(TABLE)
    .where({ id: visitRecipientId, customer_id: customerId })
    // The write itself requires the visit's CURRENT customer to be the row's: a visit reassigned after the sender read its
    // contacts mints nothing (the same binding the tracker route's final read joins on).
    .whereExists(function visitStillTheRowCustomers() {
      this.select(conn.raw('1')).from('scheduled_services as s')
        .whereRaw(`s.id = ${TABLE}.scheduled_service_id AND s.customer_id = ${TABLE}.customer_id`);
    })
    // Minted once, in the recipient's own recognizable shape (vr_ + 48 hex); a token of any other shape is replaced by one.
    .update({ track_token: conn.raw(`CASE WHEN track_token ~ '^vr_[a-f0-9]{48}$' THEN track_token ELSE ${RECIPIENT_TRACK_TOKEN_MINT_SQL} END`) })
    .returning('track_token');
  const first = Array.isArray(rows) ? rows[0] : null;
  return (first && typeof first === 'object' ? first.track_token : first) || null;
}

// The recipient's tracker link: the sender supplies `context.trackUrlFor(token)` (it knows the public origin and the
// shortener); this module only mints the token. Any failure sends the text without the link.
async function recipientTrackUrl(contact, context, conn) {
  if (!context || typeof context.trackUrlFor !== 'function') return null;
  try {
    // Nothing is minted for a link that could not open right now: the visit must satisfy the SAME eligibility rule the tracker
    // route and the resolver apply (a live finite expiry on the visit's own link, and a live state: en route, on site or just
    // completed; not parked or rebooking). Otherwise the text goes without the link and no token is made.
    const visit = await readLinkVisit(contact.visit.id, conn);
    if (!visit || !recipientLinkEligible(visit)) return null;
    const token = await ensureTrackToken(contact.visitRecipientId, contact.visit.customerId, conn);
    return token ? await context.trackUrlFor(token) : null;
  } catch (err) {
    logger.warn(`[call-visit-recipient] tracker link unavailable for visit ${contact.visit.id}: ${err.code || err.name || 'error'}`);
    return null;
  }
}

const { RECIPIENT_TRACK_TOKEN_RE: TRACK_TOKEN_RE, RECIPIENT_TRACK_TOKEN_MINT_SQL } = require('../utils/recipient-track-token');

/**
 * The visit a recipient's tracker token opens, or null. The link works only while the gate is on, the row still exists
 * (it goes with the visit), and the person is still owed the en-route text by the SAME check the send makes at the provider handoff (recipientPermission: no callback-number hold,
 * no decline, STOP, suppression or do-not-contact), and the visit's own link has a live expiry on record (a null
 * expiry is refused). The caller serves the reduced, map-only view. Throws on an unreadable answer (the route answers an error, never an open view).
 */
async function visitForTrackToken(token, { conn = db } = {}) {
  if (!anyGateLive() || !TRACK_TOKEN_RE.test(token || '')) return null;
  try {
    return await resolveTrackToken(token, conn);
  } catch (err) {
    // A knex error message carries the bound values: never let the token reach a log through it.
    throw Object.assign(new Error('visit-only tracker link lookup failed'), { code: err && err.code });
  }
}

async function resolveTrackToken(token, conn) {
  const row = await conn(TABLE).where({ track_token: token }).first('id', 'scheduled_service_id', 'customer_id', 'source');
  if (!row || !gateLiveForSource(row.source)) return null;
  // The cheap check FIRST: the short lifetime (en route within 3 h of en_route_at, on site within 4 h of arrived_at, or up to two
  // hours after completion; never scheduled,
  // cancelled, skipped, parked or rebooking) and a live, finite expiry on the visit's own tracker link. A closed link
  // answers here, with no permission read at all.
  // After the token lookup, ANY failure (the visit read, the permission reads, the final recheck) answers null, exactly as an
  // unknown token does, with a code-only log: only an error on the token lookup above may surface as an error (a 500).
  try {
    const visit = await readLinkVisit(row.scheduled_service_id, conn);
    if (!visit || !rowBelongsToVisitCustomer(row, visit) || !recipientLinkEligible(visit)) return null;
    // Only a link that can still open pays for the permission reads: the same check the en-route send makes at the
    // provider handoff, read fresh on every request.
    const permission = await recipientPermission({ scheduled_service_id: row.scheduled_service_id, kind: 'en_route', visit_recipient_id: row.id, recipient_customer_id: row.customer_id }, { conn, anyVisitStatus: true, readOnly: true });
    if (!permission.ok) return null;
    // The final recheck: the visit as it stands now, after the permission reads.
    const again = await readLinkVisit(row.scheduled_service_id, conn);
    if (!again || !rowBelongsToVisitCustomer(row, again) || !recipientLinkEligible(again)) return null;
    return { visitId: visit.id, recipientId: row.id, customerId: again.customer_id };
  } catch (err) {
    logger.warn(`[call-visit-recipient] tracker link check unreadable (code=${err && err.code ? err.code : 'none'}), answering as unknown`);
    return null;
  }
}

// Every field recipientLinkEligible reads (the one rule shared with the track route).
function readLinkVisit(scheduledServiceId, conn) {
  return conn('scheduled_services').where({ id: scheduledServiceId })
    .first('id', 'customer_id', 'status', 'track_state', 'completed_at', 'en_route_at', 'arrived_at', 'track_token_expires_at', 'customer_pick_by', 'window_start');
}

// The copy and the slot the send is guarded on. null = nothing sendable.
async function buildMessage(contact, kind, context, dayOnly, conn) {
  const firstName = String(contact.name || '').trim().split(/\s+/)[0] || null;
  if (kind === 'en_route') {
    // The tracker link (a minted token and a short-code row, each a bearer credential) is made only AFTER this send wins
    // the once-per-slot claim, by withLink: a skipped or repeated attempt mints nothing. `body` is the copy without it.
    return {
      body: informationalBody(kind, firstName, { ...context, trackUrl: null }),
      slotMs: null,
      arrivalStart: null,
      withLink: async () => informationalBody(kind, firstName, { ...context, trackUrl: await recipientTrackUrl(contact, context, conn) }),
    };
  }
  const { buildServiceLabel } = require('./appointment-reminders');
  const { parseETDateTime, formatETDay, formatETDate } = require('../utils/datetime-et');
  const arrival = await arrivalSnapshot(contact.visit, conn);
  const at = parseETDateTime(`${contact.visit.scheduledDate}T${arrival.hhmm || '12:00'}`);
  if (!at || Number.isNaN(at.getTime())) return null;
  const body = informationalBody(kind, firstName, {
    label: await buildServiceLabel(contact.visit.id, contact.visit.serviceType),
    day: formatETDay(at),
    date: formatETDate(at),
    window: arrival.window,
    dayOnly,
  });
  return { body, slotMs: arrival.hhmm ? at.getTime() : null, arrivalStart: arrival.hhmm || null };
}

function recordCoveredPhone(outcome, contact, coveredPhones) {
  if (coveredPhones && (outcome.skipped ? outcome.reason === 'already_sent' : (outcome.result.visitRecipientQueued || deliveryAccepted(outcome.result)))) coveredPhones.add(contact.phone);
}

async function sendToRecipient({ contact, kind, context, dayOnly, coveredPhones = null, conn }) {
  const message = await buildMessage(contact, kind, context, dayOnly, conn);
  if (!message) return;
  const { body, slotMs, arrivalStart, withLink } = message;
  const { sendCustomerMessage } = require('./messaging/send-customer-message');
  // A day promise carries the same marker the holder's day text records, so the visit's promise history stays one story.
  const promiseMeta = dayOnly
    ? { ...require('./time-promise').DAY_PROMISE_META, ...(slotMs ? { guard_slot_ms: slotMs } : {}), promised_date: contact.visit.scheduledDate }
    : {};
  // What the text said, for the handoff recheck and the replay: the person, the slot, the day promise and the arrival quoted.
  const recheckMeta = {
    scheduled_service_id: contact.visit.id,
    kind,
    visit_recipient_id: contact.visitRecipientId,
    claim_key: contact.claimKey,
    // Who staff should check if this text cannot be confirmed at the handoff: the first name and the LAST 4 digits only.
    recipient_hint: recipientHint(contact),
    recipient_customer_id: contact.recipientCustomerId,
    ...(dayOnly ? { promise_level: 'day' } : {}),
    ...(arrivalStart && !dayOnly ? { arrival_start: arrivalStart } : {}),
  };
  const outcome = await sendOnce(contact, async (claimToken) => {
    // The claim is won: only now is the en-route link made.
    const sendBody = withLink ? await withLink() : body;
    // No customerInitiated: this text goes to someone who did not call, so the send window applies.
    const result = await sendCustomerMessage({
      to: contact.phone,
      body: sendBody,
      channel: 'sms',
      audience: 'customer',
      purpose: KINDS[kind].purpose,
      customerId: contact.visit.customerId,
      appointmentId: contact.visit.id,
      ...(slotMs ? { renderedSlotMs: slotMs } : {}),
      ...(dayOnly ? { promisedWindowUnknown: true } : {}),
      identityTrustLevel: 'phone_matches_customer',
      // The permission is re-read at the provider handoff: the contact-login check does not apply to this recipient.
      providerPreSendCheck: () => providerCheck(recheckMeta, { conn }),
      // scheduled_service_id + the role are how a bounce is recognised as the recipient's, never the holder's (appointment-reminders.js handleUndeliveredSms).
      metadata: {
        original_message_type: KINDS[kind].messageType,
        appointment_contact_role: ROLE,
        ...(contact.source === ADMIN_ONSITE_SOURCE ? { visit_recipient_source: ADMIN_ONSITE_SOURCE } : {}),
        scheduled_service_id: contact.visit.id,
        ...promiseMeta,
      },
    });
    const canDefer = KINDS[kind].deferrable || (kind === 'reminder_24h' && contact.source === ADMIN_ONSITE_SOURCE
      && result.nextAllowedAt && require('../utils/datetime-et').etDateString(new Date(result.nextAllowedAt)) < contact.visit.scheduledDate);
    if (!result.sent && result.code === 'QUIET_HOURS_HOLD' && result.deferred && result.nextAllowedAt && canDefer) {
      if (await queueDeferred({ contact, kind, body, result, promiseMeta, recheckMeta, claimToken, conn })) return { ...result, visitRecipientQueued: true };
    }
    return result;
  }, { conn });
  recordCoveredPhone(outcome, contact, coveredPhones);
  if (outcome.skipped) logger.info(`[call-visit-recipient] ${kind} skipped (${outcome.reason}) for visit ${contact.visit.id}`);
  else if (outcome.result.visitRecipientQueued) logger.info(`[call-visit-recipient] ${kind} held for the send window, queued for visit ${contact.visit.id}`);
  else if (!deliveryAccepted(outcome.result)) logger.warn(`[call-visit-recipient] ${kind} not sent for visit ${contact.visit.id}: ${outcome.result.code || outcome.result.reason || 'unknown'}`);
}

/** The slot date of a claim key (`kind:YYYY-MM-DDThh:mm`). */
const claimDate = (claimKey) => String(claimKey || '').slice(String(claimKey || '').indexOf(':') + 1).slice(0, 10);

/**
 * Is this recipient STILL owed this text, right now? Read fresh by the replay and again at the provider handoff of every
 * send: the gate is on, the visit has no callback-number hold (visit-wide: a hold on the caller's number does not
 * protect this other number), the visit is live, the person is still on it and has not declined, and the text still
 * describes the visit: the same slot (a day-only text only needs the same DATE: its promise ignores the hour), and for a
 * text that quoted an arrival, the shared arrival is the one it quoted. Returns { ok, code?, reason? }; throws on an
 * unreadable answer (the caller holds and retries).
 */
const noVerdict = (code, reason) => ({ ok: false, code, reason });

/**
 * The permission half of "still owed": the gate is on, the visit has no callback-number hold, and the person is still on
 * the visit and has declined nothing (own text choices, opt-in decline, STOP, any active suppression or do-not-contact).
 * ONE function for the send's handoff recheck (recipientStillOwed, below, adds the slot checks), the replay and the
 * tracker link (visitForTrackToken), so no door opens that another keeps shut. Returns { ok:true, mine } or a verdict.
 * `anyVisitStatus`: the tracker link also serves a visit that is on site or just completed. Throws on an unreadable answer.
 */
async function recipientPermission(meta, { conn = db, anyVisitStatus = false, readOnly = false } = {}) {
  if (!anyGateLive()) return noVerdict('VISIT_TEXT_GATE_OFF', 'gate-off');
  // The raw reader THROWS on a failed read (the boolean wrapper turns it into "held"): a failed read retries, never drops the text.
  if (await require('./disclaimed-number-holds').disclaimedNumberHeldForVisit({ scheduledServiceId: meta.scheduled_service_id }, conn, { strict: true })) {
    return noVerdict('CALLBACK_NUMBER_HOLD', 'callback-number-hold');
  }
  const contacts = await contactsForVisit(meta.scheduled_service_id, meta.kind, { conn, throwOnError: true, anyVisitStatus, recipientId: meta.visit_recipient_id || null, readOnly, enforceRowGate: true });
  const mine = contacts.find((contact) => contact.visitRecipientId === meta.visit_recipient_id);
  if (!mine) return noVerdict('VISIT_RECIPIENT_NOT_OWED', 'recipient-not-owed');
  // The row must be the one the send was built with: its id (found above) AND its customer binding. A caller with no recorded
  // customer is not owed. This also drops any text queued before the binding existed, deliberately and with no backfill:
  // GATE_CALL_GIVEN_VISIT_TEXTS has never been on in production, so no such queued row exists.
  if (!meta.recipient_customer_id || String(mine.recipientCustomerId || '') !== String(meta.recipient_customer_id)) {
    return noVerdict('VISIT_RECIPIENT_NOT_OWED', 'recipient-not-owed');
  }
  // The hold on the visit above is the HOLDER's number; the person's own number can be held by another call.
  if (await require('./disclaimed-number-holds').disclaimedNumberHeld(mine.phone, conn, { strict: true })) {
    return noVerdict('RECIPIENT_NUMBER_HOLD', 'recipient-number-hold');
  }
  // A do-not-contact request heard on any call with the person's number (a plain read of call_log).
  // A do-not-contact request or an explicit "no texts" heard on any call with the number, in every place a spoken number
  // lives: ONE read of call_log (a plain read, no logging), because the link re-reads this on every poll.
  const vetoes = await require('./messaging/auto-text-holds').callVetoesForNumber(mine.phone, { dbi: conn });
  if (vetoes.doNotContact) return noVerdict('CALL_DO_NOT_CONTACT', 'asked-not-to-be-contacted');
  if (vetoes.smsDeclined) return noVerdict('CALL_SMS_DECLINED', 'said-no-texts');
  return { ok: true, mine };
}

async function recipientStillOwed(meta, { conn = db } = {}) {
  const no = noVerdict;
  const permission = await recipientPermission(meta, { conn });
  if (!permission.ok) return permission;
  const { mine } = permission;
  const sameSlot = meta.promise_level === 'day' ? claimDate(mine.claimKey) === claimDate(meta.claim_key) : mine.claimKey === meta.claim_key;
  if (!sameSlot) return no('VISIT_SLOT_MOVED', 'slot-moved');
  if (meta.arrival_start && (await arrivalSnapshot(mine.visit, conn)).hhmm !== meta.arrival_start) return no('VISIT_ARRIVAL_MOVED', 'arrival-moved');
  // A queued day-only text is frozen: it may go only while the day promise still stands (the 24-hour reminder still on, no later
  // promise delivered). A fresh send just made that decision with the holder's, so only a replay re-asks.
  if (meta.replay && meta.kind === 'reminder_24h' && require('../utils/datetime-et').etDateString(new Date()) >= mine.visit.scheduledDate) {
    return no('VISIT_DAY_REACHED', 'same-day-24h-stale');
  }
  if (meta.replay && meta.promise_level === 'day') {
    const verdict = await require('./appointment-reminders').revalidateDelayedDaySend({ customerId: mine.visit.customerId, scheduledServiceId: meta.scheduled_service_id });
    if (verdict !== 'day') return no('VISIT_DAY_PROMISE_STALE', verdict === 'suppress' ? 'day-promise-superseded' : 'day-promise-no-longer-valid');
  }
  return { ok: true };
}

/** The provider-boundary predicate of a visit-only send (immediate and replayed): the verdict the send layer expects. */
async function providerCheck(meta, { conn = db } = {}) {
  try {
    return await recipientStillOwed(meta, { conn });
  } catch (err) {
    logger.warn(`[call-visit-recipient] handoff recheck unreadable for visit ${meta.scheduled_service_id}: ${err.code || err.name || 'error'}`);
    // Unreadable is not a decline: the text is held and may never be retried, so tell staff (the same bell, once per visit and notice).
    // An immediate send is never retried, so it rings now. A deferred replay retries a retryable check failure: it rings only when
    // THIS is the replay's last attempt (the scheduler counts the attempt in scheduled_sms_attempts and gives up at the cap).
    if (meta.replay && !isLastReplayAttempt(meta)) {
      return { ok: false, code: 'VISIT_RECIPIENT_CHECK_FAILED', reason: 'recheck-failed', retryable: true };
    }
    await raiseUnsentBell({ scheduledServiceId: meta.scheduled_service_id, kind: meta.kind, date: claimDate(meta.claim_key), hint: meta.recipient_hint });
    return { ok: false, code: 'VISIT_RECIPIENT_CHECK_FAILED', reason: 'recheck-failed', retryable: true };
  }
}

// The scheduler counts each replay attempt in scheduled_sms_attempts (this attempt included) and gives up at the cap.
function isLastReplayAttempt(meta) {
  return (Number(meta && meta.scheduled_sms_attempts) || 1) >= SCHEDULED_SMS_MAX_ATTEMPTS;
}

/** The replay's fresh check, before a queued text goes out. True when still owed; throws on an unreadable answer. */
async function recipientStillOwedDeferred(meta, { conn = db } = {}) {
  try {
    return (await recipientStillOwed({ ...meta, replay: true }, { conn })).ok === true;
  } catch (err) {
    // The replay registry logs a thrown error's message, and a knex message carries the bound values (a phone, a claim): rethrow
    // a fresh error with only the code. It still throws, so the registry holds the row for a retry (retryable); the staff bell
    // for an exhausted replay is raised around the whole recheck (deferredReplayRecheck).
    throw Object.assign(new Error('visit-only replay recheck failed'), { code: err && err.code });
  }
}

/**
 * The replay registry's FULL recheck for a queued visit-only text (visit_text_recipient_deferred), run by `check`. A read that
 * fails at any step answers "hold for a retry" (a throw becomes that answer too, with a code-only log). Staff hear about it
 * only when the LAST attempt also could not read: the text then ends undelivered, so the deduped unsent bell rings once. A
 * retry the recheck schedules itself (a named retryAt) is a wait, not a failed read, and rings nothing.
 */
async function deferredReplayRecheck(meta, check) {
  let verdict;
  try {
    verdict = await check();
  } catch (err) {
    logger.warn(`[call-visit-recipient] replay recheck unreadable for visit ${meta.scheduled_service_id} (code=${err && err.code ? err.code : 'none'})`);
    verdict = { eligible: false, reason: 'recheck-failed', retryable: true };
  }
  if (verdict && verdict.eligible === false && verdict.retryable === true && !verdict.retryAt && isLastReplayAttempt(meta)) {
    await raiseUnsentBell({ scheduledServiceId: meta.scheduled_service_id, kind: meta.kind, date: claimDate(meta.claim_key), hint: meta.recipient_hint });
  }
  return verdict;
}

/** A replay that ended without sending gives ITS claim back (matched by its token), so a later sender can still owe the text. A
 *  repeat of this hook after another sender has claimed the slot deletes nothing. A failed release throws: the worker retries it. */
function releaseDeferredClaim(meta, { conn = db } = {}) {
  if (!meta || !meta.visit_recipient_id || !meta.claim_key || !meta.claim_token) return Promise.resolve();
  return Promise.resolve(releaseClaim(meta.visit_recipient_id, meta.claim_key, meta.claim_token, conn, { throwOnError: true }))
    .catch((err) => { throw Object.assign(new Error('visit-only replay release failed'), { code: err && err.code }); });
}

/**
 * The customer's list of people a caller named for the visit texts, for the account holder's app and for staff.
 * `inContacts`: the number also sits in one of the account's on-location contact spots (those texts have their own
 * controls). Read only.
 */
async function listReminderContacts(customerId, { conn = db } = {}) {
  if (!customerId) return [];
  const rows = await conn(REMINDER_TABLE).where({ customer_id: customerId, listed_for_visits: true }).orderBy('created_at', 'asc')
    .select('id', 'phone_key', 'phone_e164', 'first_name', 'last_name', 'created_at');
  if (!rows.length) return [];
  const customer = await conn('customers').where({ id: customerId }).first();
  const { contactLoginLive } = require('../config/feature-gates');
  const { getServiceContactSlots, phoneKeyOf, unconsentedSlotPhoneKeys, contactSlotMayLogIn } = require('./customer-contact');
  const loginLive = contactLoginLive() && !!customer && customer.active === true && !customer.deleted_at;
  // Numbers waiting on their own YES reply: the holder's save keeps that hold, so it cannot give sign-in.
  const held = unconsentedSlotPhoneKeys(customer || {});
  const tenantKeys = await tenantPhoneKeys(customerId, { conn });
  const slotTenantKeys = new Set(
    getServiceContactSlots(customer).filter((slot) => isTenantRole(slot.contactRole)).map((slot) => phoneKeyOf(slot.phone)).filter(Boolean),
  );
  const ownAccount = loginLive ? await ownAccountKeys(rows, conn) : new Set();
  const slotKeys = new Set(getServiceContactSlots(customer).map((slot) => phoneKeyOf(slot.phone)).filter(Boolean));
  // A stop saved on a record merged into this one counts here too (the same check the senders use).
  let stops;
  try {
    stops = await effectiveStops(customerId, rows.map((r) => r.phone_key), conn);
  } catch (err) {
    throw codeOnly(err);
  }
  return rows.map((row) => {
    const inContacts = slotKeys.has(row.phone_key);
    const hasAppAccess = !!(loginLive && !ownAccount.has(row.phone_key) && inContacts && customer && contactSlotMayLogIn(customer, row.phone_key));
    const canGiveAppAccess = !!(loginLive && !hasAppAccess && !tenantKeys.has(row.phone_key) && !slotTenantKeys.has(row.phone_key) && !held.has(row.phone_key) && !ownAccount.has(row.phone_key));
    return {
      id: row.id,
      firstName: row.first_name || '',
      lastName: row.last_name || '',
      phone: row.phone_e164,
      ...stopFields(row.phone_key, stops),
      addedAt: row.created_at,
      // Also in one of the account's on-location contact spots: those texts have their own controls (the contacts editor);
      // a stop on this list still stops the texts this list sends.
      inContacts,
      hasAppAccess,
      canGiveAppAccess,
    };
  });
}

/**
 * Listed numbers that are someone's own Waves account: such a number signs in as that account (the login's holder-first
 * rule), never as a contact. One query finds the candidate numbers; only those go through the login's own admission
 * check. Errors carry a code only (no phone number reaches a log).
 */
async function ownAccountKeys(rows, conn) {
  const keys = [...new Set(rows.map((r) => r.phone_key).filter(Boolean))];
  if (!keys.length) return new Set();
  try {
    const { sessionCustomerAdmitted } = require('../middleware/auth');
    const hits = await conn('customers').whereNull('deleted_at')
      .whereRaw("right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10) = ANY(?)", [keys])
      .select('active', 'deleted_at', 'pipeline_stage', conn.raw("right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10) AS phone_key"));
    const own = new Set();
    for (const h of hits) {
      const admitted = typeof sessionCustomerAdmitted === 'function' ? sessionCustomerAdmitted(h) : h.active === true;
      if (admitted && h.phone_key) own.add(h.phone_key);
    }
    return own;
  } catch {
    throw Object.assign(new Error('own-account check failed'), { code: 'REMINDER_OWN_ACCOUNT_UNREADABLE' });
  }
}

/**
 * Numbers a call recorded as a TENANT on this customer (durable `tenant_at` on `customer_reminder_contacts`,
 * role='tenant' on the list, or role='tenant' on any `visit_text_recipients` row across this customer's lineage).
 * Holder/staff contact saves read this under the `customers` FOR UPDATE row lock (deny wins) so tenants never
 * reach withheld service reports (`slotWithheldFromReports`).
 */
async function tenantPhoneKeys(customerId, { conn = db } = {}) {
  const keys = new Set();
  if (!customerId) return keys;
  try {
    const lineage = lineageWithMergeSql('?');
    const fromList = await conn.raw(
      `SELECT DISTINCT r.phone_key
         FROM ${REMINDER_TABLE} r
         JOIN (${lineage}) lin ON lin.id = r.customer_id
        WHERE r.tenant_at IS NOT NULL OR lower(trim(coalesce(r.role, ''))) = 'tenant'`,
      [customerId],
    );
    for (const row of fromList?.rows || []) if (row.phone_key) keys.add(row.phone_key);
    const fromVisits = await conn.raw(
      `SELECT DISTINCT r.phone_key
         FROM ${TABLE} r
         JOIN (${lineage}) lin ON lin.id = r.customer_id
        WHERE lower(trim(coalesce(r.role, ''))) = 'tenant'`,
      [customerId],
    );
    for (const row of fromVisits?.rows || []) if (row.phone_key) keys.add(row.phone_key);
    return keys;
  } catch (err) {
    throw codeOnly(err);
  }
}

/**
 * Stop or restart the visit texts for one person on the customer's list. `by`: 'customer' (the account holder in the
 * app) or 'staff'. Scoped to the customer: an id of another customer's list changes nothing and answers null. A stop
 * is a mark, never a delete; a later call never clears it. Returns the updated entry, or null when not found.
 */
async function setReminderContactStopped({ customerId, id, stopped, by, conn = db }) {
  if (!customerId || !id || !['customer', 'staff'].includes(by)) return null;
  if (!conn.isTransaction) return conn.transaction((trx) => setReminderContactStopped({ customerId, id, stopped, by, conn: trx }));
  try {
    const own = await conn(REMINDER_TABLE).where({ id, customer_id: customerId, listed_for_visits: true }).forUpdate().first('id', 'phone_key', 'texts_stopped_at');
    if (!own) return null;
    const before = stopFields(own.phone_key, await effectiveStops(customerId, [own.phone_key], conn));
    // Only a real change writes: a repeat stop keeps the first stop's time and who made it; a restart needs a stop that
    // counts here. A restart writes only this customer's own row: a stop that came from a merged-in record stays saved
    // there (an undone merge brings it back as it was), and the restart time outranks it here.
    let changed = false;
    // Times come from clock_timestamp() (taken after the row lock), not now() (the transaction's start), so a later
    // write always carries a later time. A stop on the customer's own row counts whatever the restart time says.
    // An explicit Stop is saved on the customer's own row even when a merged-in stop already counts, so undoing that
    // merge never brings the texts back.
    if (stopped && !own.texts_stopped_at) {
      changed = (await conn(REMINDER_TABLE).where({ id: own.id }).whereNull('texts_stopped_at')
        .update({ texts_stopped_at: conn.raw('clock_timestamp()'), texts_stopped_by: by })) > 0;
    } else if (!stopped && before.stopped) {
      changed = (await conn(REMINDER_TABLE).where({ id: own.id })
        .update({ texts_stopped_at: null, texts_stopped_by: null, texts_restarted_at: conn.raw('clock_timestamp()') })) > 0;
    }
    // The answer is the state as written, read in the same transaction. `changed`: false when nothing was written (the
    // caller audits real changes only).
    const fields = changed ? stopFields(own.phone_key, await effectiveStops(customerId, [own.phone_key], conn)) : before;
    return { id: own.id, ...fields, changed };
  } catch (err) {
    throw codeOnly(err);
  }
}

module.exports = {
  listReminderContacts,
  setReminderContactStopped,
  tenantPhoneKeys,
  recordTenantMarkers,
  recordTenantMarkersForCall,
  extractTenantEntries,
  isTenantRole,
  gateLive,
  onsiteAutoTextsGateLive,
  anyGateLive,
  gateLiveForSource,
  dispatchModeForContacts,
  adminOnlyOpt,
  SOURCE,
  CONSENT_VERSION,
  ADMIN_ONSITE_SOURCE,
  ADMIN_ONSITE_CONSENT_VERSION,
  ROLE,
  REMINDER_SOURCE,
  DEFERRED_ENTRY_POINT,
  LIVE_STATUSES,
  kindForNotice,
  purposeFor,
  messageTypeFor,
  eligibleEntries,
  callerNumbers,
  recordForVisit,
  recordForCall,
  materializeForVisit,
  visitsWithOwnOnSite,
  declinedByRecipient,
  contactsForVisit,
  informationalBody,
  ensureTrackToken,
  visitForTrackToken,
  notifyVisitRecipients,
  notifyGroupedSiblingAdminOnSite,
  sendOnce,
  deliveryAccepted,
  recipientStillOwed,
  recipientStillOwedDeferred,
  deferredReplayRecheck,
  providerCheck,
  releaseDeferredClaim,
};
