// Deferred visit-bound explicit-consent non-on-site opt-in guards (owner 2026-12-14).

const EXPLICIT_OPTIN_NO_DEMOTE_SOURCE = 'call_explicit_no_demote';
const REBINDABLE_PENDING_SQL = "recipient_optin.status = 'ask_failed' OR (recipient_optin.status = 'pending' AND recipient_optin.dispatched_at IS NULL AND (recipient_optin.dispatch_lease_at IS NULL OR recipient_optin.dispatch_lease_at < now() - interval '10 minutes'))";

const last10 = (v) => String(v || '').replace(/\D/g, '').slice(-10);

function phoneKey10(v) {
  const d = last10(v);
  return d.length === 10 ? d : '';
}

function formatPartyName(cand) {
  return [cand?.first_name, cand?.last_name].map((v) => String(v || '').trim()).filter(Boolean).join(' ') || null;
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

function isExplicitOptinPersistResult(result) {
  return result === 'written' || String(result || '').startsWith('skipped_phone_on_record');
}

function shouldRethrowSecondaryError(onSitePath, err) {
  return Boolean(onSitePath || err?.abortProcessing);
}

async function insertAskFailedOptinRow(conn, customerId, phoneKey, phoneRaw) {
  await conn('recipient_optin').insert({
    phone_key: phoneKey,
    phone_e164: String(phoneRaw || '').trim(),
    status: 'ask_failed',
    customer_id: customerId,
    requested_by: EXPLICIT_OPTIN_NO_DEMOTE_SOURCE,
    requested_at: new Date(),
  }).onConflict(['customer_id', 'phone_key']).ignore();
}

// Atomically commit the slot write AND the blocking ask_failed opt-in row in
// one transaction for brand-new explicit-consent non-on-site contacts, after
// persistCallSecondaryContact's own eligibility checks (cross-customer, slots
// full, dedup). Propagates DB/template errors as abortProcessing so the call
// retries cleanly without losing the contact or leaving an orphaned hold row.
async function persistSecondaryWithExplicitOptinHold(opts) {
  const {
    persistCallSecondaryContact, customerId, secondaryEntry, persistOpts, db,
    v2SmsConsentExplicit, onSitePreAsk, v2DoNotContact, isOnSiteRole,
  } = opts;
  const eligible = v2SmsConsentExplicit && !onSitePreAsk && !v2DoNotContact && !isOnSiteRole
    && secondaryEntry?.wants_notifications === true && Boolean(phoneKey10(secondaryEntry?.phone));
  if (!eligible) return persistCallSecondaryContact(customerId, secondaryEntry, persistOpts);
  try {
    const recipientOptin = opts.recipientOptin || require('./recipient-optin');
    const railLive = await recipientOptin.isOptinRailLive();
    if (!railLive) return persistCallSecondaryContact(customerId, secondaryEntry, persistOpts);
    return await db.transaction(async (trx) => {
      const result = await persistCallSecondaryContact(customerId, secondaryEntry, { ...persistOpts, conn: trx });
      if (result === 'written') {
        await insertAskFailedOptinRow(trx, customerId, phoneKey10(secondaryEntry.phone), secondaryEntry.phone);
      }
      return result;
    });
  } catch (err) {
    throw makeAbortError('explicit_optin_slot_write_failed', err);
  }
}

function existingOptinSkipReason(isOnRecord, existingStatus) {
  if (existingStatus === 'confirmed' || existingStatus === 'declined') return `already_${existingStatus}`;
  if (isOnRecord && !existingStatus) return 'grandfathered';
  return null;
}

async function queueExplicitOptinAsk(opts) {
  const { customerId, secondaryEntry, optinClaimFailedPhones, pendingExplicitOptinAsks, db } = opts;
  const persistResult = opts.persistResult || 'written';
  const recipientOptin = opts.recipientOptin || require('./recipient-optin');
  const isFreshWrite = persistResult === 'written';
  const isOnRecord = String(persistResult).startsWith('skipped_phone_on_record');
  if (!isFreshWrite && !isOnRecord) return { queued: false, reason: 'not_eligible_result' };
  const explicitKey = phoneKey10(secondaryEntry?.phone);
  if (!explicitKey) return { queued: false, reason: 'no_phone' };
  try {
    if (!(await recipientOptin.isOptinRailLive())) return { queued: false, reason: 'rail_dark' };
    const existingOptin = await db('recipient_optin').where({ customer_id: customerId, phone_key: explicitKey }).first('status');
    const skipReason = existingOptinSkipReason(isOnRecord, existingOptin?.status);
    if (skipReason) return { queued: false, reason: skipReason };
    optinClaimFailedPhones.add(explicitKey);
    if (isFreshWrite) await insertAskFailedOptinRow(db, customerId, explicitKey, secondaryEntry.phone);
    pendingExplicitOptinAsks.push({ entry: secondaryEntry });
    return { queued: true, reason: 'awaiting_booking' };
  } catch (optErr) {
    if (isFreshWrite) {
      optinClaimFailedPhones.add(explicitKey);
      await insertAskFailedOptinRow(db, customerId, explicitKey, secondaryEntry.phone).catch(() => {});
    }
    if (opts.logger) {
      const sid = typeof opts.maskSid === 'function' ? opts.maskSid(opts.callSid) : opts.callSid;
      opts.logger.warn(`[call-proc] recipient opt-in hook failed for ${sid}: ${safeErrTag(optErr, opts.safeErrorToken)}`);
    }
    throw makeAbortError('explicit_optin_queue_failed', optErr);
  }
}

async function persistPendingVisitBoundExplicitAsk(db, { customerId, phoneKey, phoneRaw, visitId }) {
  await db('recipient_optin').insert({
    phone_key: phoneKey,
    phone_e164: String(phoneRaw || '').trim(),
    status: 'pending',
    customer_id: customerId,
    requested_by: EXPLICIT_OPTIN_NO_DEMOTE_SOURCE,
    requested_at: new Date(),
    visit_id: visitId,
  }).onConflict(['customer_id', 'phone_key']).merge({
    status: db.raw("CASE WHEN recipient_optin.status IN ('ask_failed', 'pending') THEN 'pending' ELSE recipient_optin.status END"),
    requested_by: db.raw(`CASE WHEN ${REBINDABLE_PENDING_SQL} THEN EXCLUDED.requested_by ELSE recipient_optin.requested_by END`),
    visit_id: db.raw(`CASE WHEN ${REBINDABLE_PENDING_SQL} THEN EXCLUDED.visit_id ELSE recipient_optin.visit_id END`),
    dispatched_at: db.raw("CASE WHEN recipient_optin.status = 'ask_failed' THEN NULL ELSE recipient_optin.dispatched_at END"),
    provider_sid: db.raw("CASE WHEN recipient_optin.status = 'ask_failed' THEN NULL ELSE recipient_optin.provider_sid END"),
    updated_at: new Date(),
  });
}

async function markSafe(markOptinAsk, entry, state) {
  if (typeof markOptinAsk === 'function') await markOptinAsk(entry, state);
}

async function resolveExplicitDispatchStatus(out, db, { customerId, phoneKey, visitId }) {
  const sent = typeof out === 'number' ? out : Number(out?.requested || 0);
  if (sent > 0) return 'sent';
  try {
    const row = await db('recipient_optin')
      .where({ customer_id: customerId, phone_key: phoneKey, visit_id: visitId })
      .first('status', 'dispatched_at');
    if (row?.status === 'pending' && row.dispatched_at) return 'sent_uncertain';
    if (row?.status === 'pending' && !row.dispatched_at) return 'not_sent:deferred_retry';
  } catch { /* fall back to dispatch_failed */ }
  return 'not_sent:dispatch_failed';
}

async function dispatchOneExplicitOptinAsk(opts) {
  const { entry, customerId, visitId, visitState, visitAddress, callSid, maskSid, safeErrorToken, db, logger, recipientOptin, markOptinAsk } = opts;
  const phoneKey = phoneKey10(entry?.phone);
  if (!phoneKey) return false;
  try {
    const custRow = await db('customers').where({ id: customerId }).first();
    const slotPhones = custRow ? [custRow.service_contact_phone, custRow.service_contact2_phone, custRow.service_contact3_phone] : [];
    if (!custRow || !slotPhones.some((ph) => phoneKey10(ph) === phoneKey)) {
      await markSafe(markOptinAsk, entry, 'not_sent:not_in_slot');
      return false;
    }
    const claims = await recipientOptin.claimRecipientOptins({
      customer: custRow,
      contacts: [{ name: formatPartyName(entry) || '', firstName: entry.first_name || '', phone: entry.phone }],
      priorPhones: slotPhones.filter((ph) => phoneKey10(ph) !== phoneKey),
      propertyAddress: visitAddress || [custRow.address_line1, custRow.city].filter(Boolean).join(', '),
      visitId,
      requestedBy: EXPLICIT_OPTIN_NO_DEMOTE_SOURCE,
    });
    if (!claims.length) {
      await markSafe(markOptinAsk, entry, 'not_sent:no_new_ask');
      return false;
    }
    if (visitState !== 'live') {
      await markSafe(markOptinAsk, entry, visitState === 'wait' ? 'not_sent:awaiting_office_review' : 'not_sent:visit_check_retry');
      return false;
    }
    await markSafe(markOptinAsk, entry, 'dispatching');
    void recipientOptin.dispatchRecipientOptins(claims, custRow)
      .catch((err) => { logger.warn(`[call-proc] recipient opt-in dispatch failed for ${maskSid(callSid)}: ${safeErrTag(err, safeErrorToken)}`); return 0; })
      .then((out) => resolveExplicitDispatchStatus(out, db, { customerId, phoneKey, visitId }))
      .then((status) => markSafe(markOptinAsk, entry, status));
    return true;
  } catch (optErr) {
    logger.warn(`[call-proc] deferred explicit recipient opt-in claim failed for ${maskSid(callSid)}: ${safeErrTag(optErr, safeErrorToken)}`);
    try {
      await persistPendingVisitBoundExplicitAsk(db, { customerId, phoneKey, phoneRaw: entry.phone, visitId });
      await markSafe(markOptinAsk, entry, 'not_sent:claim_failed_retrying');
    } catch (persistErr) {
      logger.error(`[call-proc] deferred explicit recipient opt-in recovery write failed for ${maskSid(callSid)}: ${safeErrTag(persistErr, safeErrorToken)}`);
      throw makeAbortError('deferred_explicit_optin_persist_failed', persistErr);
    }
    return false;
  }
}

async function markAllExplicitOptinAsks(pendingExplicitOptinAsks, markOptinAsk, state) {
  for (const { entry } of (pendingExplicitOptinAsks || [])) {
    await markSafe(markOptinAsk, entry, state);
  }
}

async function markUnhandledExplicitOptinAsks(pendingExplicitOptinAsks, handled, markOptinAsk) {
  if (handled || !pendingExplicitOptinAsks?.length) return;
  await markAllExplicitOptinAsks(pendingExplicitOptinAsks, markOptinAsk, 'not_sent:no_booking');
}

async function dispatchPendingExplicitOptinAsks(opts) {
  const { svc, customerId, callSid, maskSid, safeErrorToken, db, logger, markOptinAsk } = opts;
  const pendingExplicitOptinAsks = opts.pendingExplicitOptinAsks || [];
  const recipientOptin = opts.recipientOptin || require('./recipient-optin');
  if (!pendingExplicitOptinAsks.length || !svc?.id || !customerId) return { dispatched: 0, state: 'skipped', handled: false };
  if (opts.disputeHeldReuse || opts.houseNumberDisputed === true) {
    await markAllExplicitOptinAsks(pendingExplicitOptinAsks, markOptinAsk, 'not_sent:dispute_held');
    return { dispatched: 0, state: 'dispute_held', handled: true };
  }
  const visitState = await recipientOptin.visitAskState(svc.id, customerId).then((r) => r.state).catch(() => 'unknown');
  if (visitState === 'dead') {
    await markAllExplicitOptinAsks(pendingExplicitOptinAsks, markOptinAsk, 'not_sent:visit_dead');
    return { dispatched: 0, state: 'dead', handled: true };
  }
  const visitAddress = [svc.service_address_line1, svc.service_address_city].filter(Boolean).join(', ');
  let dispatched = 0;
  for (const { entry } of pendingExplicitOptinAsks) {
    if (await dispatchOneExplicitOptinAsk({ entry, customerId, visitId: svc.id, visitState, visitAddress, callSid, maskSid, safeErrorToken, db, logger, recipientOptin, markOptinAsk })) {
      dispatched += 1;
    }
  }
  return { dispatched, state: visitState, handled: true };
}

module.exports = {
  EXPLICIT_OPTIN_NO_DEMOTE_SOURCE,
  REBINDABLE_PENDING_SQL,
  rethrowIfAbort,
  isExplicitOptinPersistResult,
  shouldRethrowSecondaryError,
  persistSecondaryWithExplicitOptinHold,
  queueExplicitOptinAsk,
  dispatchPendingExplicitOptinAsks,
  markUnhandledExplicitOptinAsks,
};
