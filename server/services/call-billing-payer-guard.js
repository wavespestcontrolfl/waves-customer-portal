// Call-recording billing-party payer-veto and card-request fail-closed guards (owner 2026-12-14).

const { mapSecondaryContactToLegacy, mapSecondaryContactsToLegacy } = require('../utils/extraction-compat');

const UNRESOLVED_BILLING_PARTY_FLAG = 'unresolved_billing_party';
// Open cards that hold a call-booked visit's money: a payer nobody linked, or a caller's number nobody confirmed
// (call-new-number-booking.js).
const NEW_NUMBER_BOOKING_FLAG = 'new_number_booking';
const BILLING_HOLD_FLAGS = [UNRESOLVED_BILLING_PARTY_FLAG, NEW_NUMBER_BOOKING_FLAG];

const normEmail = (v) => String(v || '').trim().toLowerCase();
const normName = (v) => String(v || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
const last10 = (v) => String(v || '').replace(/\D/g, '').slice(-10);
const phoneKey10 = (v) => { const d = last10(v); return d.length === 10 ? d : ''; };
const phoneSet = (primary, list) => new Set([primary, ...(Array.isArray(list) ? list : [])].map(phoneKey10).filter(Boolean));
const emailSet = (primary, list) => new Set([primary, ...(Array.isArray(list) ? list : [])].map(normEmail).filter(Boolean));
const safeErrTag = (err, fn) => (typeof fn === 'function' ? fn : (v) => (typeof v === 'string' && /^[A-Za-z0-9_:-]{1,64}$/.test(v) ? v : null))(err?.code) || (typeof fn === 'function' ? fn(err?.name) : err?.name) || 'db_error';
const makeAbortError = (code, cause) => Object.assign(new Error(code), { code: cause?.code || code, abortProcessing: true });
const rethrowIfAbort = (err) => { if (err?.abortProcessing) throw err; };

function samePersonName(aFirst, aLast, bFirst, bLast) {
  const [af, al, bf, bl] = [normName(aFirst), normName(aLast), normName(bFirst), normName(bLast)];
  if (!(af || al) || !(bf || bl)) return false;
  if (af && bf && af !== bf) return false;
  if (al && bl && al !== bl) return false;
  return Boolean((af && bf) || (al && bl));
}

function sameFullPersonName(aFirst, aLast, bFirst, bLast) {
  const [af, al, bf, bl] = [normName(aFirst), normName(aLast), normName(bFirst), normName(bLast)];
  return Boolean(af && bf && af === bf && al && bl && al === bl);
}

function distinctPersonName(aFirst, aLast, bFirst, bLast) {
  const [af, al, bf, bl] = [normName(aFirst), normName(aLast), normName(bFirst), normName(bLast)];
  if (!(af || al) || !(bf || bl)) return false;
  if (af && bf && af !== bf) return true;
  return Boolean(al && bl && al !== bl);
}

// Require positive distinct-name proof (an alternate phone under caller's own name keeps the email veto).
function isDistinctFromCaller(contact, caller) {
  if (!contact || !caller) return false;
  const callerPhones = phoneSet(caller.phone, caller.phones);
  const contactPhone = phoneKey10(contact.phone);
  if (contactPhone && callerPhones.has(contactPhone)) return false;
  if (samePersonName(contact.first_name, contact.last_name, caller.firstName, caller.lastName)) return false;
  return distinctPersonName(contact.first_name, contact.last_name, caller.firstName, caller.lastName);
}

function collectAllSecondaryContacts(input) {
  const list = Array.isArray(input.secondaryContacts) ? [...input.secondaryContacts] : [];
  const v2 = input.v2Extraction || input.v2CanonicalExtraction;
  if (v2) {
    const raw = [mapSecondaryContactToLegacy(v2.secondary_contact), ...mapSecondaryContactsToLegacy(v2.secondary_contacts)].filter(Boolean);
    list.push(...(typeof input.withoutAnsweringStaffName === 'function' ? input.withoutAnsweringStaffName(raw, input.call || {}) : raw));
  }
  return list;
}

const isOwnedByDistinctSecondary = (preEmail, input, caller) => {
  const matches = collectAllSecondaryContacts(input).filter((c) => c && normEmail(c.email) === preEmail);
  return matches.length > 0 && matches.every((sec) => isDistinctFromCaller(sec, caller));
};

function extractCallerForPayerCheck(input) {
  const ext = input.extracted || {};
  const v2Caller = input.v2CanonicalExtraction?.caller || {};
  return {
    phone: input.callerPhone || input.contactPhone || null,
    phones: input.callerPhones || [input.contactPhone, ext.phone, v2Caller.phone_e164, v2Caller.phone_raw_spoken],
    firstName: input.callerFirstName || ext.first_name || v2Caller.first_name || null,
    lastName: input.callerLastName || ext.last_name || v2Caller.last_name || null,
  };
}

function resolveCallerEmailsForPayerCheck(opts) {
  const input = opts || {};
  const extractedEmail = input.extractedEmail ?? input.extracted?.email ?? null;
  const v2CallerEmail = input.v2CallerEmail ?? input.v2CanonicalExtraction?.caller?.email ?? null;
  const emails = [extractedEmail, v2CallerEmail].filter(Boolean);
  const pre = normEmail(input.callerEmailPreScrub);
  if (pre && (pre === normEmail(extractedEmail) || pre === normEmail(v2CallerEmail) || !isOwnedByDistinctSecondary(pre, input, extractCallerForPayerCheck(input)))) {
    emails.push(input.callerEmailPreScrub);
  }
  return emails;
}

const collectBillingCandidates = (input) => collectAllSecondaryContacts(input).filter((c) => c && c.is_billing_party === true);
const hasIdentitySignal = (cand) => Boolean(normName(cand.first_name) || normName(cand.last_name) || phoneKey10(cand.phone) || normEmail(cand.email));
const formatPartyName = (cand) => [cand.first_name, cand.last_name].map((v) => String(v || '').trim()).filter(Boolean).join(' ') || null;

// Conflicting names stay unresolved even if sharing a callback phone or email.
// Without a matching contact identifier, require a complete first+last name match.
function matchesIdentity(cand, identity) {
  if (distinctPersonName(cand.first_name, cand.last_name, identity.firstName, identity.lastName)) return false;
  const cPhone = phoneKey10(cand.phone);
  const cEmail = normEmail(cand.email);
  if (cPhone && identity.phones.has(cPhone)) return true;
  if (cEmail && identity.emails.has(cEmail)) return true;
  if (cPhone || cEmail) return false;
  return sameFullPersonName(cand.first_name, cand.last_name, identity.firstName, identity.lastName);
}

function buildIdentity(person) {
  return {
    phones: phoneSet(person?.phone, person?.phones), emails: emailSet(person?.email, person?.emails),
    firstName: person?.firstName ?? person?.first_name ?? null, lastName: person?.lastName ?? person?.last_name ?? null,
  };
}

function findDistinctUnresolvedBillingParty(opts) {
  const input = opts || {};
  if (input.effectivePayerId) return null;
  const billingCandidates = collectBillingCandidates(input);
  if (!billingCandidates.length) return null;
  const custId = buildIdentity(input.customer);
  for (const cand of billingCandidates) {
    if (!hasIdentitySignal(cand) || matchesIdentity(cand, custId)) continue;
    return { party: cand, displayName: formatPartyName(cand), reason: normEmail(cand.email) ? 'payer_not_linked' : 'billing_party_missing_email' };
  }
  return null;
}

// The one third party a call says will pay: { name, email, phone }, whatever of it was said. Null when nobody was named, when
// two different people were, or when the party is the caller or the customer on file. Never a guess.
function soleBillingParty({ customer, caller, ...input }) {
  const parties = collectBillingCandidates(input).filter(hasIdentitySignal);
  if (!parties.length) return null;
  // Every one is named and agrees with every other: "Morgan" fits both Morgan Jones and Morgan Smith.
  const samePerson = parties.every((p) => parties.every((q) => samePersonName(p.first_name, p.last_name, q.first_name, q.last_name)));
  const phones = [...new Set(parties.map((p) => phoneKey10(p.phone)).filter(Boolean))];
  const emails = [...new Set(parties.map((p) => normEmail(p.email)).filter(Boolean))];
  if (!samePerson || phones.length > 1 || emails.length > 1) return null;
  const fullest = parties.find((p) => p.first_name && p.last_name) || parties[0];
  const party = { ...fullest, phone: phones[0] || null, email: emails[0] || null };
  if (matchesIdentity(party, buildIdentity(customer)) || !isDistinctFromCaller(party, caller) || emailSet(null, caller.emails).has(party.email)) return null;
  return { name: formatPartyName(party), email: party.email, phone: party.phone };
}

// That party with no usable invoice email, as a payer the office still has to confirm. Their phone is needed too: without it, or
// on a failed save, nobody is linked and the visit keeps its billing hold (persistUnresolvedBillingHoldInTrx).
async function payerWithoutEmail({ emails, ...input }, logger) {
  if (emails.length || !input.caller) return null; // two payers with emails, or nobody to tell the caller apart from
  const party = soleBillingParty({ ...input, customer: input.caller.customer });
  if (!party?.phone) return null;
  try {
    const { payer } = await require('./payer').findOrCreatePayerByNameAndPhone(party);
    return payer?.id || null;
  } catch (err) {
    logger.warn(`[call-proc] payer without an email not saved (${safeErrTag(err)})`);
    return null;
  }
}

async function resolveActiveEffectivePayerId(opts) {
  if (!opts.customer?.id || !opts.scheduledServiceId) return null;
  const payerResolver = opts.resolveForInvoice || ((args) => require('./payer').resolveForInvoice(args));
  const query = (database) => payerResolver({
    ...(database ? { database } : {}), customerId: String(opts.customer.id), scheduledServiceId: String(opts.scheduledServiceId), throwOnError: true,
  });
  try {
    const resolved = opts.useSavepoint && typeof opts.database?.transaction === 'function'
      ? await opts.database.transaction((sp) => query(sp))
      : await query(opts.database);
    return resolved?.payerId || null;
  } catch (err) {
    if (opts.logger) opts.logger.warn(`[call-proc] effective payer lookup failed for visit ${opts.scheduledServiceId} (${safeErrTag(err, opts.safeErrorToken)}) — failing closed`);
    return null;
  }
}

async function writeUnresolvedBillingHoldRows(conn, opts, unresolved) {
  if (!conn) return;
  await conn('scheduled_services').where({ id: opts.scheduledServiceId }).update({ call_sms_cleared_at: null, call_sms_cleared_recipient: null });
  if (!opts.call?.id) return;
  const { buildTriageItem } = require('./call-routing-gates');
  const { lockTriageCall, syncCallReviewStatus } = require('../utils/triage-locks');
  if (typeof conn.raw === 'function') await lockTriageCall(conn, opts.call.id);
  await conn('triage_items').insert(buildTriageItem({
    callLogId: opts.call.id, flag: UNRESOLVED_BILLING_PARTY_FLAG, extraction: opts.v2Extraction || undefined,
    extraPayload: { scheduled_service_id: String(opts.scheduledServiceId), billing_party_name: unresolved.displayName, reason: unresolved.reason },
  })).onConflict(conn.raw("(call_log_id, reason_code) WHERE status IN ('open', 'in_progress')")).ignore();
  if (typeof conn.raw === 'function') await syncCallReviewStatus(conn, opts.call.id);
}

async function persistHoldRowsOrAbort(conn, opts, unresolved, useTrx) {
  try {
    if (useTrx && typeof conn?.transaction === 'function') {
      await conn.transaction((trx) => writeUnresolvedBillingHoldRows(trx, opts, unresolved));
    } else {
      await writeUnresolvedBillingHoldRows(conn, opts, unresolved);
    }
  } catch (persistErr) {
    if (opts.logger) {
      opts.logger.error(`[call-proc] unresolved billing-party hold write failed for visit ${opts.scheduledServiceId}: ${safeErrTag(persistErr, opts.safeErrorToken)}`);
    }
    throw makeAbortError('unresolved_billing_hold_write_failed', persistErr);
  }
}

async function persistUnresolvedBillingHoldInTrx(opts) {
  if (!opts.scheduledServiceId || opts.skip || opts.isMarinTranscriptOnlyCall) return false;
  const unresolved = findDistinctUnresolvedBillingParty({ ...opts, effectivePayerId: null });
  if (!unresolved || await resolveActiveEffectivePayerId({ ...opts, database: opts.trx, useSavepoint: true })) return false;
  await persistHoldRowsOrAbort(opts.trx, opts, unresolved, false);
  if (opts.holdState) { opts.holdState.persistedInTrx = true; opts.holdState.unresolved = unresolved; }
  return true;
}

async function alertUnresolvedBillingParty(opts, unresolved) {
  const raiseAlert = opts.raiseAdminAlert || ((...args) => require('./admin-alert-compose').raiseAdminAlert(...args));
  try {
    await raiseAlert('billing', {
      area: 'Billing',
      action: 'Check third-party payer for booked visit',
      why: 'A call named a third-party payer without linking one, so AutoPay card setup is on hold.',
      severity: 'needs-you',
      who: 'person',
      subject: { type: 'visit', id: String(opts.scheduledServiceId) },
      doneWhen: 'billing_party_confirmed',
      link: '/admin/schedule',
    }, { dedupeKey: `unresolved-billing-party:${opts.scheduledServiceId}`, metadata: { scheduledServiceId: opts.scheduledServiceId, callSid: opts.callSid, reason: unresolved.reason } });
  } catch (alertErr) {
    opts.logger.warn(`[call-proc] unresolved billing-party admin alert failed for ${opts.maskSid(opts.callSid)}: ${safeErrTag(alertErr, opts.safeErrorToken)}`);
  }
}

async function holdCardRequestIfBillingPartyUnresolved(opts) {
  if (!opts.scheduledServiceId || opts.skip || opts.isMarinTranscriptOnlyCall) return false;
  let unresolved = opts.holdState?.persistedInTrx ? (opts.holdState.unresolved || {}) : null;
  if (!unresolved) {
    unresolved = findDistinctUnresolvedBillingParty({ ...opts, effectivePayerId: null });
    if (!unresolved || await resolveActiveEffectivePayerId({ ...opts, database: opts.db })) return false;
    await persistHoldRowsOrAbort(opts.db, opts, unresolved, true);
  }
  opts.logger.warn(`[call-proc] Holding card-request for ${opts.maskSid(opts.callSid)} (visit ${opts.scheduledServiceId}): distinct billing party unresolved (${unresolved.reason || 'unresolved'})`);
  await alertUnresolvedBillingParty(opts, unresolved);
  return true;
}

function parseJsonPayload(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return null; }
}

function triageHoldMatchesVisit(row, visit) {
  if (!row || !visit) return false;
  const payload = parseJsonPayload(row.payload);
  if (payload?.scheduled_service_id && String(payload.scheduled_service_id) === String(visit.id)) return true;
  return Boolean(visit.source_call_log_id && row.call_log_id && String(row.call_log_id) === String(visit.source_call_log_id));
}

async function loadVisitForBillingHoldCheck(conn, visitOrId) {
  const visit = typeof visitOrId === 'object' ? visitOrId : { id: visitOrId };
  if (!visit?.id || Object.prototype.hasOwnProperty.call(visit, 'source_call_log_id')) return visit?.id ? visit : null;
  const row = await conn('scheduled_services').where({ id: visit.id }).first('id', 'source_call_log_id');
  return row ? { ...visit, source_call_log_id: row.source_call_log_id ?? null } : visit;
}

async function queryOpenBillingHoldForVisit(conn, visit, flags = BILLING_HOLD_FLAGS) {
  const q = conn('triage_items').where('reason_code', 'in', flags).whereIn('status', ['open', 'in_progress']);
  if (typeof q.whereRaw === 'function') {
    return Boolean(await q.where(function filterVisitOrCall() {
      this.whereRaw("payload->>'scheduled_service_id' = ?", [String(visit.id)]);
      if (visit.source_call_log_id && typeof this.orWhere === 'function') this.orWhere({ call_log_id: visit.source_call_log_id });
    }).first('id'));
  }
  const rows = await q.select('id', 'call_log_id', 'payload');
  return Array.isArray(rows) && rows.some((r) => triageHoldMatchesVisit(r, visit));
}

async function checkOpenUnresolvedBillingPartyHold(conn, visitOrId, logger, opts = {}) {
  const visitId = typeof visitOrId === 'object' ? visitOrId?.id : visitOrId;
  if (!visitId) return null;
  try {
    const visit = await loadVisitForBillingHoldCheck(conn, visitOrId);
    return (await queryOpenBillingHoldForVisit(conn, visit, opts.flags)) ? 'unresolved_billing_party_hold' : null;
  } catch (err) {
    if (logger) logger.error(`[appt-card-request] unresolved billing-party hold check failed for visit ${visitId} — failing closed (${safeErrTag(err)})`);
    if (opts.throwOnError) throw err;
    return 'unresolved_billing_party_lookup_failed';
  }
}

async function assertSelfPayVisitNotBillingHeld(conn, visitOrId, selfPayAccountScope, logger) {
  if (selfPayAccountScope || !visitOrId) return;
  const hold = await checkOpenUnresolvedBillingPartyHold(conn, visitOrId, logger, { throwOnError: true });
  if (hold) {
    throw Object.assign(new Error('This appointment has an open billing hold: a third-party payer, or a caller number nobody has confirmed. Settle its card in Triage before charging.'), { code: 'UNRESOLVED_BILLING_PARTY_HOLD' });
  }
}

// A no-show or late-cancel fee is an automatic charge too: none while nobody has confirmed the number that booked the
// visit. A lookup that fails throws, so nothing is charged.
async function assertVisitNumberConfirmed(conn, visitId, logger) {
  if (await checkOpenUnresolvedBillingPartyHold(conn, visitId, logger, { throwOnError: true, flags: [NEW_NUMBER_BOOKING_FLAG] })) {
    throw Object.assign(new Error('The number that booked this visit is not confirmed. Settle its card in Triage before charging a fee.'), { code: 'NEW_NUMBER_BOOKING_HOLD' });
  }
}

async function assertInvoiceVisitNotBillingHeld(conn, invoice, alreadyCheckedVisitId, logger) {
  if (alreadyCheckedVisitId != null || !invoice?.scheduled_service_id) return;
  await assertSelfPayVisitNotBillingHeld(conn, invoice.scheduled_service_id, false, logger);
}

async function isPacketMemberLiveSelfPay(trx, customer, member) {
  const payer = await require('./payer').resolveForInvoice({
    database: trx, customerId: customer.id, customer, scheduledServiceId: member.id, throwOnError: true,
  });
  if (payer?.payerId) return false;
  return !(await checkOpenUnresolvedBillingPartyHold(trx, member, null, { throwOnError: true }));
}

async function isVisitLiveSelfPayForCharge(conn, svc, logger) {
  const boundaryPayer = await require('./payer').resolveForInvoice({
    customerId: String(svc.customer_id), scheduledServiceId: String(svc.id), throwOnError: true,
  });
  if (boundaryPayer?.payerId) return false;
  return !(await checkOpenUnresolvedBillingPartyHold(conn, svc, logger, { throwOnError: true }));
}

async function stampCallSmsClearanceAndRequestCard({ db, scheduledServiceId, smsRecipient, customerInitiated, heldForBillingParty, logger }) {
  if (heldForBillingParty) return;
  try {
    await db('scheduled_services').where({ id: scheduledServiceId }).whereNull('call_sms_cleared_at')
      .update({ call_sms_cleared_at: new Date(), call_sms_cleared_recipient: (smsRecipient || null) });
  } catch (clearErr) { logger.warn(`[call-proc] call-sms clearance stamp failed for visit ${scheduledServiceId}: ${safeErrTag(clearErr)}`); }
  try {
    await require('./appointment-card-request').requestCardForAppointment({
      scheduledServiceId, trigger: 'ai_call_pipeline', recipientPhone: smsRecipient || null, customerInitiated,
    });
  } catch (cardErr) { logger.warn(`[call-proc] card-request funnel failed for visit ${scheduledServiceId}: ${safeErrTag(cardErr)}`); }
}

async function runSuppressedDeliveryCardAutoSecure({ scheduledServiceId, heldForBillingParty, logger }) {
  if (heldForBillingParty) return;
  try {
    await require('./appointment-card-request').requestCardForAppointment({ scheduledServiceId, trigger: 'ai_call_pipeline', delivery: 'none' });
  } catch (cardErr) { logger.warn(`[call-proc] card-request funnel (auto-secure-only path) failed for visit ${scheduledServiceId}: ${safeErrTag(cardErr)}`); }
}

module.exports = {
  UNRESOLVED_BILLING_PARTY_FLAG, soleBillingParty, payerWithoutEmail, rethrowIfAbort, resolveCallerEmailsForPayerCheck, findDistinctUnresolvedBillingParty,
  persistUnresolvedBillingHoldInTrx, holdCardRequestIfBillingPartyUnresolved, checkOpenUnresolvedBillingPartyHold,
  assertSelfPayVisitNotBillingHeld, assertInvoiceVisitNotBillingHeld, assertVisitNumberConfirmed, isPacketMemberLiveSelfPay, isVisitLiveSelfPayForCharge,
  stampCallSmsClearanceAndRequestCard, runSuppressedDeliveryCardAutoSecure,
};
