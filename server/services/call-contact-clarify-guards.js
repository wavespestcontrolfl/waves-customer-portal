// Secondary-email dictation and street-clarify guards for call-recording-processor.js.
const logger = require('./logger');
const { applyEmailDictationPolicy, selectCallerEmailDictationEntry } = require('./contact-dictation');
const { shouldSuppressDraftForAgreedPrice } = require('../utils/call-agreed-price');
const { hasStreetHouseNumber } = require('./estimate-clarify-asks');

function rawSecondaryEmails(extracted, v2Canonical) {
  const out = [];
  const pushEmail = (c) => { if (c && c.email) out.push(c.email); };
  pushEmail(extracted?.secondary_contact);
  pushEmail(v2Canonical?.secondary_contact);
  for (const c of Array.isArray(extracted?.secondary_contacts) ? extracted.secondary_contacts : []) pushEmail(c);
  for (const c of Array.isArray(v2Canonical?.secondary_contacts) ? v2Canonical.secondary_contacts : []) pushEmail(c);
  return out;
}

function resolveDictationSecondaryGuard({
  extracted, v2Result, call, contactDictation, callSid, resolveCallSecondaryContacts, withoutAnsweringStaffName, maskSid,
}) {
  const v2Canonical = v2Result?.status === 'valid' ? v2Result.extraction : null;
  const v2CallerEmail = v2Canonical?.caller?.email || null;
  const resolvedEmails = withoutAnsweringStaffName(resolveCallSecondaryContacts(extracted, v2Canonical), call)
    .map((c) => c.email).filter(Boolean);
  const secondaryEmails = [...new Set([...resolvedEmails, ...rawSecondaryEmails(extracted, v2Canonical)])];
  const callerEntry = selectCallerEmailDictationEntry({ dictation: contactDictation, v2CallerEmail, secondaryEmails });
  if (!callerEntry && contactDictation.emails?.length && secondaryEmails.length) {
    logger.info(`[call-proc-dictation] Skipped dictated email — belongs to secondary contact (${maskSid(callSid)})`);
  }
  const emailDecision = applyEmailDictationPolicy({ extracted, dictation: contactDictation, v2CallerEmail, secondaryEmails });
  return { v2CallerEmail, secondaryEmails, callerEntry, emailDecision };
}

async function hasExistingCrmStreetAddress(db, { leadId, callSid, maskSid }) {
  if (!leadId) return false;
  try {
    const lead = await db('leads').where({ id: leadId }).whereNull('deleted_at').first('address', 'estimate_id').catch(() => null);
    if (hasStreetHouseNumber(lead && lead.address)) {
      logger.info(`[call-proc] clarify street ask skipped for ${maskSid(callSid)}: address already on lead`);
      return true;
    }
    if (lead && lead.estimate_id) {
      const direct = await db('estimates').where({ id: lead.estimate_id }).whereNull('archived_at')
        .whereNotIn('status', ['declined', 'expired', 'cancelled']).first('address').catch(() => null);
      if (hasStreetHouseNumber(direct && direct.address)) {
        logger.info(`[call-proc] clarify street ask skipped for ${maskSid(callSid)}: address already on linked estimate`);
        return true;
      }
    }
    const rows = await db('estimates').whereNull('archived_at')
      .whereNotIn('status', ['declined', 'expired', 'cancelled']).whereNotNull('address')
      .whereRaw("estimate_data->>'lead_id' = ?", [String(leadId)])
      .orderBy('created_at', 'desc').limit(5).select('address').catch(() => []);
    if (Array.isArray(rows) && rows.some((r) => hasStreetHouseNumber(r && r.address))) {
      logger.info(`[call-proc] clarify street ask skipped for ${maskSid(callSid)}: address already on estimate`);
      return true;
    }
  } catch { /* non-blocking lookup */ }
  return false;
}

async function resolveStreetClarifyOwed({
  db, clarifyUnitOwed, hasStreet, customerId, createdCustomerFromCall, leadId, callSid,
  callQuotePromised, callQuoteRequested, callAgreedPrice, extracted, v2CanonicalExtraction,
  voicemailLeadPath, v2DoNotContact, estimatorEngineOn, voicemailAddressDraftOn,
  shouldTriggerEstimatorForCall, maskSid,
}) {
  if (clarifyUnitOwed || hasStreet || (customerId && createdCustomerFromCall !== true)) {
    return { owed: false, deferredToEstimator: false };
  }
  if ((leadId || customerId) && await hasExistingCrmStreetAddress(db, { leadId, customerId, callSid, maskSid })) {
    return { owed: false, deferredToEstimator: false };
  }
  const agreedPriceSuppressesDraft = shouldSuppressDraftForAgreedPrice({
    agreedPrice: callAgreedPrice, quotePromised: callQuotePromised, extracted, v2Extraction: v2CanonicalExtraction,
  });
  const estimatorOwnsStreetAsk = callQuotePromised === true && shouldTriggerEstimatorForCall({
    estimatorOn: estimatorEngineOn(), voicemailAddressDraftOn: voicemailAddressDraftOn(),
    extracted, v2Extraction: v2CanonicalExtraction, callQuotePromised, callQuoteRequested,
    agreedPriceSuppressesDraft, voicemailLeadPath, doNotContact: v2DoNotContact,
  });
  if (estimatorOwnsStreetAsk) {
    logger.info(`[call-proc] clarify street ask deferred to estimator engine for ${maskSid(callSid)}`);
    return { owed: false, deferredToEstimator: true };
  }
  return { owed: true, deferredToEstimator: false };
}

function clarifyPartyIds(context) {
  const lead = context.lead || {};
  const customer = context.customer || {};
  return {
    firstName: lead.first_name || customer.first_name || null,
    customerId: context.customerPhoneAmbiguous ? null : (customer.id || null),
    leadId: context.leadIsForThisCall ? (lead.id || null) : null,
    callLogId: (context.call && context.call.id) || null,
  };
}

function normalizeDeferredClarify(deferredStreetClarifyPhone) {
  if (typeof deferredStreetClarifyPhone === 'string') return { phone: deferredStreetClarifyPhone };
  return deferredStreetClarifyPhone && typeof deferredStreetClarifyPhone === 'object' ? deferredStreetClarifyPhone : null;
}

async function retirePendingStreetClarifyAfterDraft({ dryRun, context, addressRegathered, intentAddress, sameStreetAddress }) {
  if (dryRun || !context || !context.phone) return;
  const savedStreet = context.customer ? context.customer.address_line1 : null;
  if (savedStreet && !addressRegathered && sameStreetAddress(intentAddress, savedStreet)) return;
  try {
    const { hasStreetHouseNumber: hasHouseNum, recordClarifyAnswer } = require('./estimate-clarify-asks');
    if (!hasHouseNum(intentAddress)) return;
    const { leadId, callLogId } = clarifyPartyIds(context);
    await recordClarifyAnswer({ phone: context.phone, items: ['street_address'], leadId, callLogId, requireLinkageMatch: true });
  } catch (retireErr) {
    logger.warn(`[estimator-engine] clarify street retire failed (non-blocking): ${retireErr.message}`);
  }
}

async function callGenerationStillValidForFallback(db, callLogId, ownerProcGeneration) {
  if (ownerProcGeneration == null || !callLogId) return true;
  const row = await db('call_log').where({ id: callLogId }).first('processing_generation', 'processing_status');
  if (!row || ['spam', 'ignored'].includes(String(row.processing_status || '').toLowerCase())) return false;
  return row.processing_generation == null || Number(row.processing_generation) === Number(ownerProcGeneration);
}

async function resolveLiveDeferredLinkage(db, deferred, partyIds, customerPhoneAmbiguous = false) {
  let { firstName, customerId, leadId } = partyIds;
  if (!firstName && deferred.firstName) firstName = deferred.firstName;
  if (!leadId && deferred.leadId) {
    const liveLead = await db('leads').where({ id: deferred.leadId }).whereNull('deleted_at').first('id').catch(() => null);
    if (liveLead) leadId = liveLead.id;
  }
  if (!customerId && !customerPhoneAmbiguous && deferred.customerId) {
    const liveCust = await db('customers').where({ id: deferred.customerId }).whereNull('deleted_at').first('id').catch(() => null);
    if (liveCust) customerId = liveCust.id;
  }
  return { firstName, customerId, leadId };
}

function buildEstimatorRedClarifyPlan({ context, origin, missing, deferred }) {
  const channel = origin ? origin.channel : null;
  const isCall = channel === 'call';
  const isSms = channel === 'sms_thread';
  const delegatedCallStreet = Boolean(deferred && deferred.phone && isCall && missing.includes('street_address'));
  const targetPhone = delegatedCallStreet ? deferred.phone : (context ? context.phone : null);
  const callLogId = isCall && context && context.call ? context.call.id : null;
  const source = isSms ? 'estimator_engine_sms_red' : (delegatedCallStreet ? 'call_estimator_red' : 'estimator_engine_red');
  return { delegatedCallStreet, targetPhone, callLogId, source, channelProvenance: isSms ? 'sms' : 'voice' };
}

async function filterMissingAlreadyOnCrm(db, missing, linkage, callSid) {
  if (!missing.includes('street_address') || (!linkage.leadId && !linkage.customerId)) return missing;
  const hasCrm = await hasExistingCrmStreetAddress(db, {
    leadId: linkage.leadId, customerId: linkage.customerId, callSid, maskSid: (v) => String(v || ''),
  });
  return hasCrm ? missing.filter((item) => item !== 'street_address') : missing;
}

async function parkEstimatorRedClarifyAsk({
  db, context, origin, missing, deferredStreetClarifyPhone, ownerProcGeneration,
}) {
  const deferred = normalizeDeferredClarify(deferredStreetClarifyPhone);
  const plan = buildEstimatorRedClarifyPlan({ context, origin, missing, deferred });
  if (!missing.length || !plan.targetPhone) return;
  if (plan.delegatedCallStreet && !(await callGenerationStillValidForFallback(db, plan.callLogId, ownerProcGeneration))) return;
  const party = clarifyPartyIds(context || {});
  const linkage = plan.delegatedCallStreet
    ? await resolveLiveDeferredLinkage(db, deferred, party, Boolean(context && context.customerPhoneAmbiguous))
    : party;
  const remaining = await filterMissingAlreadyOnCrm(db, missing, linkage, plan.callLogId);
  if (!remaining.length) return;
  const { parkClarifyAsk } = require('./estimate-clarify-asks');
  await parkClarifyAsk({
    missing: remaining,
    phone: plan.targetPhone,
    firstName: linkage.firstName,
    customerId: linkage.customerId,
    leadId: linkage.leadId,
    ...(plan.callLogId ? { callLogId: plan.callLogId } : {}),
    source: plan.source,
    channelProvenance: plan.channelProvenance,
  });
}

function shouldSkipFallbackPark({ dryRun, quotePromised, deferred, origin }) {
  return Boolean(dryRun || !quotePromised || !deferred || !deferred.phone || !origin || origin.channel !== 'call');
}

async function parkStreetClarifyFallbackOnEstimatorFailure({
  db, dryRun, quotePromised, origin, context, gatheredAddress, deferredStreetClarifyPhone, callLogId, ownerProcGeneration,
}) {
  const deferred = normalizeDeferredClarify(deferredStreetClarifyPhone);
  if (shouldSkipFallbackPark({ dryRun, quotePromised, deferred, origin })) return;
  try {
    const { hasStreetHouseNumber: hasHouseNum, parkClarifyAsk } = require('./estimate-clarify-asks');
    if (hasHouseNum(gatheredAddress)) return;
    const effectiveCallId = callLogId || (context && context.call && context.call.id) || null;
    if (!(await callGenerationStillValidForFallback(db, effectiveCallId, ownerProcGeneration))) return;
    const linkage = await resolveLiveDeferredLinkage(
      db, deferred, clarifyPartyIds(context || {}), Boolean(context && context.customerPhoneAmbiguous),
    );
    const remaining = await filterMissingAlreadyOnCrm(db, ['street_address'], linkage, effectiveCallId);
    if (!remaining.length) return;
    await parkClarifyAsk({
      missing: ['street_address'],
      phone: deferred.phone,
      ...linkage,
      ...(effectiveCallId ? { callLogId: effectiveCallId } : {}),
      source: 'call_estimator_fallback',
      channelProvenance: 'voice',
    });
  } catch (fallbackErr) {
    logger.warn(`[estimator-engine] clarify fallback failed (non-blocking): ${fallbackErr.message}`);
  }
}

module.exports = {
  resolveDictationSecondaryGuard,
  resolveStreetClarifyOwed,
  retirePendingStreetClarifyAfterDraft,
  parkEstimatorRedClarifyAsk,
  parkStreetClarifyFallbackOnEstimatorFailure,
};
