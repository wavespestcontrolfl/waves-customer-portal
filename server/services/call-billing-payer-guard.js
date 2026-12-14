// Call-recording billing-party payer-veto and card-request fail-closed guards (owner 2026-12-14).

const { mapSecondaryContactToLegacy, mapSecondaryContactsToLegacy } = require('../utils/extraction-compat');

const UNRESOLVED_BILLING_PARTY_FLAG = 'unresolved_billing_party';

const normEmail = (v) => String(v || '').trim().toLowerCase();
const normName = (v) => String(v || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
const last10 = (v) => String(v || '').replace(/\D/g, '').slice(-10);

function phoneKey10(v) {
  const d = last10(v);
  return d.length === 10 ? d : '';
}

function phoneSet(primary, list) {
  return new Set([primary, ...(Array.isArray(list) ? list : [])].map(phoneKey10).filter(Boolean));
}

function emailSet(primary, list) {
  return new Set([primary, ...(Array.isArray(list) ? list : [])].map(normEmail).filter(Boolean));
}

function safeErrTag(err, safeErrorToken) {
  const fn = typeof safeErrorToken === 'function' ? safeErrorToken : (v) => (typeof v === 'string' && /^[A-Za-z0-9_:-]{1,64}$/.test(v) ? v : null);
  return fn(err?.code) || fn(err?.name) || 'db_error';
}

function makeAbortError(code, cause) {
  const err = new Error(code);
  err.code = cause?.code || code;
  err.abortProcessing = true;
  return err;
}

function rethrowIfAbort(err) {
  if (err?.abortProcessing) throw err;
}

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

function isOwnedByDistinctSecondary(preEmail, secondaryContacts, caller) {
  const list = Array.isArray(secondaryContacts) ? secondaryContacts : [];
  const matches = list.filter((c) => c && normEmail(c.email) === preEmail);
  return matches.length > 0 && matches.every((sec) => isDistinctFromCaller(sec, caller));
}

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
  if (!pre) return emails;
  if (pre === normEmail(extractedEmail) || pre === normEmail(v2CallerEmail)) {
    emails.push(input.callerEmailPreScrub);
    return emails;
  }
  if (!isOwnedByDistinctSecondary(pre, input.secondaryContacts, extractCallerForPayerCheck(input))) {
    emails.push(input.callerEmailPreScrub);
  }
  return emails;
}

function collectBillingCandidates(input) {
  const candidates = Array.isArray(input.secondaryContacts) ? [...input.secondaryContacts] : [];
  if (input.v2Extraction) {
    const raw = [
      mapSecondaryContactToLegacy(input.v2Extraction.secondary_contact),
      ...mapSecondaryContactsToLegacy(input.v2Extraction.secondary_contacts),
    ].filter(Boolean);
    const cleaned = typeof input.withoutAnsweringStaffName === 'function' ? input.withoutAnsweringStaffName(raw, input.call || {}) : raw;
    candidates.push(...cleaned);
  }
  return candidates.filter((c) => c && c.is_billing_party === true);
}

function hasIdentitySignal(cand) {
  return Boolean(normName(cand.first_name) || normName(cand.last_name) || phoneKey10(cand.phone) || normEmail(cand.email));
}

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
    phones: phoneSet(person?.phone, person?.phones),
    emails: emailSet(person?.email, person?.emails),
    firstName: person?.firstName ?? person?.first_name ?? null,
    lastName: person?.lastName ?? person?.last_name ?? null,
  };
}

function formatPartyName(cand) {
  return [cand.first_name, cand.last_name].map((v) => String(v || '').trim()).filter(Boolean).join(' ') || null;
}

function findDistinctUnresolvedBillingParty(opts) {
  const input = opts || {};
  if (input.effectivePayerId) return null;
  const billingCandidates = collectBillingCandidates(input);
  if (!billingCandidates.length) return null;
  const custId = buildIdentity(input.customer);
  for (const cand of billingCandidates) {
    if (!hasIdentitySignal(cand) || matchesIdentity(cand, custId)) continue;
    return {
      party: cand,
      displayName: formatPartyName(cand),
      reason: normEmail(cand.email) ? 'payer_not_linked' : 'billing_party_missing_email',
    };
  }
  return null;
}

async function resolveActiveEffectivePayerId(opts) {
  if (!opts.customer?.id || !opts.scheduledServiceId) return null;
  const resolveForInvoice = opts.resolveForInvoice || ((args) => require('./payer').resolveForInvoice(args));
  try {
    const resolved = await resolveForInvoice({
      ...(opts.database ? { database: opts.database } : {}),
      customerId: String(opts.customer.id),
      scheduledServiceId: String(opts.scheduledServiceId),
      throwOnError: true,
    });
    return resolved?.payerId || null;
  } catch (err) {
    if (opts.logger) {
      opts.logger.warn(`[call-proc] effective payer lookup failed for visit ${opts.scheduledServiceId} (${safeErrTag(err, opts.safeErrorToken)}) — failing closed`);
    }
    return null;
  }
}

async function writeUnresolvedBillingHoldRows(conn, opts, unresolved) {
  if (!conn) return;
  await conn('scheduled_services')
    .where({ id: opts.scheduledServiceId })
    .update({ call_sms_cleared_at: null, call_sms_cleared_recipient: null });
  if (!opts.call?.id) return;
  const { buildTriageItem } = require('./call-routing-gates');
  await conn('triage_items')
    .insert(buildTriageItem({
      callLogId: opts.call.id,
      flag: UNRESOLVED_BILLING_PARTY_FLAG,
      extraction: opts.v2Extraction || undefined,
      extraPayload: { scheduled_service_id: String(opts.scheduledServiceId), billing_party_name: unresolved.displayName, reason: unresolved.reason },
    }))
    .onConflict(conn.raw("(call_log_id, reason_code) WHERE status IN ('open', 'in_progress')"))
    .ignore();
}

async function persistUnresolvedBillingHoldInTrx(opts) {
  if (!opts.scheduledServiceId || opts.skip || opts.isMarinTranscriptOnlyCall) return false;
  const unresolved = findDistinctUnresolvedBillingParty({ ...opts, effectivePayerId: null });
  if (!unresolved) return false;
  if (await resolveActiveEffectivePayerId({ ...opts, database: opts.trx })) return false;
  await writeUnresolvedBillingHoldRows(opts.trx, opts, unresolved);
  if (opts.holdState) {
    opts.holdState.persistedInTrx = true;
    opts.holdState.unresolved = unresolved;
  }
  return true;
}

async function alertUnresolvedBillingParty(opts, unresolved) {
  const notifyAdmin = opts.notifyAdmin || ((...args) => require('./notification-service').notifyAdmin(...args));
  try {
    const partyLabel = unresolved.displayName || 'a third party';
    await notifyAdmin(
      'billing',
      'Call booking billing party needs review',
      `A phone-booked visit named ${partyLabel} as the paying party, but no active third-party payer was linked. AutoPay card request to the booked account was held — check billing on the schedule.`,
      { link: '/admin/schedule', metadata: { scheduledServiceId: opts.scheduledServiceId, callSid: opts.callSid, reason: unresolved.reason } },
    );
  } catch (alertErr) {
    opts.logger.warn(`[call-proc] unresolved billing-party admin alert failed for ${opts.maskSid(opts.callSid)}: ${safeErrTag(alertErr, opts.safeErrorToken)}`);
  }
}

async function holdCardRequestIfBillingPartyUnresolved(opts) {
  if (!opts.scheduledServiceId || opts.skip || opts.isMarinTranscriptOnlyCall) return false;
  if (opts.holdState?.persistedInTrx) {
    const u = opts.holdState.unresolved;
    opts.logger.warn(`[call-proc] Holding card-request for ${opts.maskSid(opts.callSid)} (visit ${opts.scheduledServiceId}): distinct billing party unresolved (${u?.reason || 'unresolved'})`);
    await alertUnresolvedBillingParty(opts, u || {});
    return true;
  }
  const unresolved = findDistinctUnresolvedBillingParty({ ...opts, effectivePayerId: null });
  if (!unresolved) return false;
  if (await resolveActiveEffectivePayerId({ ...opts, database: opts.db })) return false;
  try {
    await writeUnresolvedBillingHoldRows(opts.db, opts, unresolved);
  } catch (persistErr) {
    if (opts.logger) {
      opts.logger.error(`[call-proc] unresolved billing-party hold write failed for visit ${opts.scheduledServiceId}: ${safeErrTag(persistErr, opts.safeErrorToken)}`);
    }
    throw makeAbortError('unresolved_billing_hold_write_failed', persistErr);
  }
  opts.logger.warn(`[call-proc] Holding card-request for ${opts.maskSid(opts.callSid)} (visit ${opts.scheduledServiceId}): distinct billing party unresolved (${unresolved.reason})`);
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
  if (!visit?.id) return null;
  if (Object.prototype.hasOwnProperty.call(visit, 'source_call_log_id')) return visit;
  const row = await conn('scheduled_services').where({ id: visit.id }).first('id', 'source_call_log_id');
  return row ? { ...visit, source_call_log_id: row.source_call_log_id ?? null } : visit;
}

async function checkOpenUnresolvedBillingPartyHold(conn, visitOrId, logger, opts = {}) {
  const visitId = typeof visitOrId === 'object' ? visitOrId?.id : visitOrId;
  if (!visitId) return null;
  try {
    const visit = await loadVisitForBillingHoldCheck(conn, visitOrId);
    const rows = await conn('triage_items')
      .where({ reason_code: UNRESOLVED_BILLING_PARTY_FLAG })
      .whereIn('status', ['open', 'in_progress'])
      .select('id', 'call_log_id', 'payload');
    return Array.isArray(rows) && rows.some((r) => triageHoldMatchesVisit(r, visit))
      ? 'unresolved_billing_party_hold'
      : null;
  } catch (err) {
    if (logger) logger.error(`[appt-card-request] unresolved billing-party hold check failed for visit ${visitId} — failing closed (${safeErrTag(err)})`);
    if (opts.throwOnError) throw err;
    return 'unresolved_billing_party_lookup_failed';
  }
}

async function stampCallSmsClearanceAndRequestCard({ db, scheduledServiceId, smsRecipient, customerInitiated, heldForBillingParty, logger }) {
  if (heldForBillingParty) return;
  try {
    await db('scheduled_services')
      .where({ id: scheduledServiceId })
      .whereNull('call_sms_cleared_at')
      .update({ call_sms_cleared_at: new Date(), call_sms_cleared_recipient: (smsRecipient || null) });
  } catch (clearErr) {
    logger.warn(`[call-proc] call-sms clearance stamp failed for visit ${scheduledServiceId}: ${safeErrTag(clearErr)}`);
  }
  try {
    const { requestCardForAppointment } = require('./appointment-card-request');
    await requestCardForAppointment({
      scheduledServiceId, trigger: 'ai_call_pipeline', recipientPhone: smsRecipient || null, customerInitiated,
    });
  } catch (cardErr) {
    logger.warn(`[call-proc] card-request funnel failed for visit ${scheduledServiceId}: ${safeErrTag(cardErr)}`);
  }
}

async function runSuppressedDeliveryCardAutoSecure({ scheduledServiceId, heldForBillingParty, logger }) {
  if (heldForBillingParty) return;
  try {
    const { requestCardForAppointment } = require('./appointment-card-request');
    await requestCardForAppointment({ scheduledServiceId, trigger: 'ai_call_pipeline', delivery: 'none' });
  } catch (cardErr) {
    logger.warn(`[call-proc] card-request funnel (auto-secure-only path) failed for visit ${scheduledServiceId}: ${safeErrTag(cardErr)}`);
  }
}

module.exports = {
  UNRESOLVED_BILLING_PARTY_FLAG,
  rethrowIfAbort,
  resolveCallerEmailsForPayerCheck,
  findDistinctUnresolvedBillingParty,
  persistUnresolvedBillingHoldInTrx,
  holdCardRequestIfBillingPartyUnresolved,
  checkOpenUnresolvedBillingPartyHold,
  stampCallSmsClearanceAndRequestCard,
  runSuppressedDeliveryCardAutoSecure,
};
