'use strict';

// Shared closeout "Don't charge saved card" rules and invoice-level predicate
// (owner ruling 2026-12-19, Fable 5.2 advised, GATE_CLOSEOUT_SKIP_CARD_CHARGE).
//
// Design invariant (gate writers, never readers):
//   - GATE_CLOSEOUT_SKIP_CARD_CHARGE gates ONLY accepting/displaying the
//     closeout skip choice (`skipCardCharge`: 'other' | 'check' | 'cash' | 'zelle').
//   - Every reader (completion lanes, completion-balance-sweep, stripe.js
//     chargeInvoiceWithSavedCard, autopay-invoice-hold, report-only-payment-alert)
//     ALWAYS honors an already-stored `cardChargeSkippedAtCloseout` fact even if
//     the gate is later turned off, on a retry without the flag, or across a
//     subsequent visit's balance sweep.
//   - Cash stays admin-only per the 2026-11-04 technician visibility ruling
//     (techs get 'check' and 'zelle' only; 'cash' is refused 403 for non-admins).
//   - Pay-link posture derives strictly from the reason: 'other', 'check' and 'cash'
//     suppress the pay link (report-only SMS, no bill texted); 'zelle' keeps
//     the pay link so the customer gets the invoice/Zelle instructions.

const crypto = require('node:crypto');
const { NON_CHARGEABLE_CLOSEOUT_OUTCOMES } = require('./visit-outcomes');

const SKIP_CARD_CHARGE_REASONS = Object.freeze(['other', 'check', 'cash', 'zelle']);
const TECH_SKIP_CARD_CHARGE_REASONS = Object.freeze(['other', 'check', 'zelle']);
const STORED_SKIP_CARD_CHARGE_REASONS = Object.freeze(['other', 'check', 'cash', 'zelle', 'invoice_already_sent', 'invoice_pending_send']);
const CHECKOUT_INVOICE_SENT_SKIP_ACTION = 'closeout.checkout_invoice_sent_skip_card';
const CHECKOUT_INVOICE_SENT_SKIP_RELEASE_ACTION = 'closeout.checkout_invoice_sent_skip_release';
const DEAD_INVOICE_STATUSES = Object.freeze(['void', 'cancelled', 'canceled', 'refunded']);
const NON_ELIGIBLE_SEND_STATUS_SET = new Set(['paid', 'prepaid', ...DEAD_INVOICE_STATUSES]);
const CANCELLED_VISIT_STATUS_SET = new Set(['cancelled', 'no_show']);
const SKIP_REASON_PRIORITY = Object.freeze({ other: 4, check: 4, cash: 4, zelle: 3, invoice_already_sent: 2, invoice_pending_send: 1 });

// Paid at the visit, so no pay link is texted and the office is told while the bill stays open. The sheet's one checkbox
// sends 'other' (owner 2026-12-30); 'check', 'cash' and 'zelle' are what it sent before, and closeouts already stored keep them.
const PAID_AT_VISIT_REASONS = new Set(['other', 'check', 'cash']);
const isPaidAtVisitReason = (reason) => PAID_AT_VISIT_REASONS.has(reason);

const SKIP_REASON_SET = new Set(SKIP_CARD_CHARGE_REASONS);
const TECH_SKIP_REASON_SET = new Set(TECH_SKIP_CARD_CHARGE_REASONS);
const STORED_SKIP_REASON_SET = new Set(STORED_SKIP_CARD_CHARGE_REASONS);

const isChargeableCloseoutOutcome = (visitOutcome) => !NON_CHARGEABLE_CLOSEOUT_OUTCOMES.includes(visitOutcome);

function pickStrongerSkipReason(current, candidate) {
  if (!candidate) return current || null;
  if (!current) return candidate;
  return (SKIP_REASON_PRIORITY[candidate] || 0) > (SKIP_REASON_PRIORITY[current] || 0) ? candidate : current;
}

function parseJsonObject(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Parse and authorize the `skipCardCharge` completion body field.
 * Accepts null/undefined/''/false as "not requested" ({ ok: true, reason: null }).
 */
function parseSkipCardChargeReason(raw, { isAdmin = false } = {}) {
  if (raw == null || raw === false || raw === '') return { ok: true, reason: null };
  if (typeof raw !== 'string') {
    return {
      ok: false,
      status: 400,
      code: 'invalid_skip_card_charge_reason',
      error: 'Choose check, cash, or zelle when skipping the saved-card charge.',
    };
  }
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return { ok: true, reason: null };
  if (!SKIP_REASON_SET.has(normalized)) {
    return {
      ok: false,
      status: 400,
      code: 'invalid_skip_card_charge_reason',
      error: 'Choose check, cash, or zelle when skipping the saved-card charge.',
    };
  }
  if (!isAdmin && !TECH_SKIP_REASON_SET.has(normalized)) {
    return {
      ok: false,
      status: 403,
      code: 'cash_skip_admin_only',
      error: 'Only the office can mark cash at closeout. Choose check or Zelle later, or contact the office.',
    };
  }
  return { ok: true, reason: normalized };
}

/**
 * Derive includePayLink from the closeout skip reason.
 * Check / cash = false (report-only, never text a pay link for money already handed over).
 * Zelle = true (customer needs the open invoice / Zelle details).
 * Null = preserve the operator's includePayLink choice unchanged.
 */
function includePayLinkForSkipReason(reason, fallbackIncludePayLink = true) {
  if (isPaidAtVisitReason(reason)) return false;
  if (reason === 'zelle') return true;
  return fallbackIncludePayLink;
}

function buildCardChargeSkipNote({ reason, recordedByRole = null, recordedAt = new Date().toISOString() }) {
  if (!STORED_SKIP_REASON_SET.has(reason)) return null;
  return {
    reason,
    ...(recordedByRole ? { recordedByRole: String(recordedByRole) } : {}),
    recordedAt,
  };
}

function readCardChargeSkippedAtCloseout(structuredNotes) {
  const notes = parseJsonObject(structuredNotes);
  const raw = notes.cardChargeSkippedAtCloseout;
  if (!raw) return { skipped: false, reason: null };
  if (raw === true) return { skipped: true, reason: null };
  if (typeof raw === 'object') {
    const reason = typeof raw.reason === 'string' ? raw.reason.trim().toLowerCase() : null;
    if (!reason || STORED_SKIP_REASON_SET.has(reason)) {
      return { skipped: true, reason: reason || null };
    }
    return { skipped: true, reason: null };
  }
  return { skipped: false, reason: null };
}

function formatSkipReasonLabel(reason) {
  if (reason === 'check') return 'check';
  if (reason === 'cash') return 'cash';
  if (reason === 'zelle') return 'Zelle';
  if (reason === 'invoice_already_sent') return 'a sent invoice';
  if (reason === 'invoice_pending_send') return 'an invoice send';
  return 'alternate payment';
}

function cardChargeSkippedError(reason) {
  const label = formatSkipReasonLabel(reason);
  return Object.assign(
    new Error(`Saved-card charge was skipped at closeout (${label}) — collect manually or let the customer pay the open invoice.`),
    {
      code: 'CARD_CHARGE_SKIPPED_AT_CLOSEOUT',
      statusCode: 409,
      skipReason: reason || null,
    },
  );
}

async function resolveInvoiceLinks(database, invoiceOrId) {
  if (typeof invoiceOrId === 'object'
    && (invoiceOrId.service_record_id !== undefined
      || invoiceOrId.scheduled_service_id !== undefined
      || invoiceOrId.visit_completion_packet_id !== undefined)) {
    return invoiceOrId;
  }
  const invoiceId = typeof invoiceOrId === 'string' ? invoiceOrId : invoiceOrId?.id;
  if (!invoiceId) return null;
  return database('invoices')
    .where({ id: invoiceId })
    .first('id', 'service_record_id', 'scheduled_service_id', 'visit_completion_packet_id', 'status', 'sent_at', 'sms_sent_at', 'email_sent_at', 'send_claim_token');
}

function applyBatchLinkWhere(qb, recordIds, serviceIds) {
  if (recordIds.length && serviceIds.length) {
    qb.whereIn('id', recordIds).orWhereIn('scheduled_service_id', serviceIds);
  } else if (recordIds.length) {
    qb.whereIn('id', recordIds);
  } else {
    qb.whereIn('scheduled_service_id', serviceIds);
  }
}

async function collectPacketMemberLinks(database, invoice) {
  const recordIds = invoice.service_record_id ? [String(invoice.service_record_id)] : [];
  const serviceIds = invoice.scheduled_service_id ? [String(invoice.scheduled_service_id)] : [];
  if (!invoice.visit_completion_packet_id) return { recordIds, serviceIds };
  let query = database('visit_completion_packet_items')
    .where({ packet_id: invoice.visit_completion_packet_id });
  if (invoice.id) query = query.where({ invoice_id: invoice.id });
  const items = await query.select('service_record_id', 'scheduled_service_id');
  for (const item of items || []) {
    if (item?.service_record_id) recordIds.push(String(item.service_record_id));
    if (item?.scheduled_service_id) serviceIds.push(String(item.scheduled_service_id));
  }
  return {
    recordIds: [...new Set(recordIds)],
    serviceIds: [...new Set(serviceIds)],
  };
}

function strongestSkipFromRows(rows) {
  let skipped = false;
  let reason = null;
  for (const row of rows || []) {
    const parsed = readCardChargeSkippedAtCloseout(row?.structured_notes);
    if (!parsed.skipped) continue;
    skipped = true;
    reason = pickStrongerSkipReason(reason, parsed.reason);
  }
  return { skipped, reason };
}

function invoiceHasDurableDeliveryEvidence(invoice) {
  return Boolean(invoice) && require('./invoice').alreadyDeliveredForFirstSend(invoice);
}

function invoiceHasActiveSendClaim(invoice, boundClaimToken = null) {
  if (!invoice) return false;
  if (boundClaimToken) return invoice.status === 'sending' && invoice.send_claim_token === boundClaimToken;
  return invoice.status === 'sending' || Boolean(invoice.send_claim_token);
}

function hasDeliveryFields(inv) {
  return Boolean(inv && (Object.prototype.hasOwnProperty.call(inv, 'sent_at') || inv.status !== undefined));
}

async function hydrateInvoiceDeliveryMap(database, invoiceIds, invoiceById) {
  const map = new Map(invoiceById || []);
  const missing = invoiceIds.filter((id) => !hasDeliveryFields(map.get(String(id))));
  if (!missing.length || !database) return map;
  const rows = await database('invoices')
    .whereIn('id', missing)
    .select('id', 'status', 'sent_at', 'sms_sent_at', 'email_sent_at', 'send_claim_token');
  for (const row of rows || []) {
    if (row?.id) map.set(String(row.id), row);
  }
  return map;
}

function applyAttemptRow(state, row) {
  const meta = parseJsonObject(row.metadata);
  const attId = typeof meta.attemptId === 'string' && meta.attemptId ? meta.attemptId : null;
  if (!attId) {
    if (!state.legacyAction) state.legacyAction = row.action;
    return;
  }
  if (row.action === CHECKOUT_INVOICE_SENT_SKIP_RELEASE_ACTION) {
    state.releasedIds.add(attId);
  } else if (row.action === CHECKOUT_INVOICE_SENT_SKIP_ACTION) {
    state.skips.push({
      attemptId: attId,
      requireDeliveryOnceIdle: meta.requireDeliveryOnceIdle === true,
      boundClaimToken: typeof meta.boundClaimToken === 'string' && meta.boundClaimToken ? meta.boundClaimToken : null,
    });
  }
}

function collectAttemptStateByInvoice(rows) {
  const byId = new Map();
  for (const row of rows || []) {
    if (!row?.resource_id) continue;
    const id = String(row.resource_id);
    let state = byId.get(id);
    if (!state) {
      state = { releasedIds: new Set(), skips: [], legacyAction: null };
      byId.set(id, state);
    }
    applyAttemptRow(state, row);
  }
  return byId;
}

function attemptEntryIsActive(entry, invoice) {
  if (!entry.requireDeliveryOnceIdle) return true;
  if (!invoice) return true;
  return invoiceHasActiveSendClaim(invoice, entry.boundClaimToken) || invoiceHasDurableDeliveryEvidence(invoice);
}

function activeAttemptIdsForState(state, invoice) {
  const active = new Set();
  for (const entry of state?.skips || []) {
    if (!state.releasedIds.has(entry.attemptId) && attemptEntryIsActive(entry, invoice)) {
      active.add(entry.attemptId);
    }
  }
  return active;
}

function activeCheckoutSkipIdsFromAuditRows(rows, invoiceById = null) {
  const byId = collectAttemptStateByInvoice(rows);
  const active = new Set();
  for (const [id, state] of byId.entries()) {
    const inv = invoiceById ? invoiceById.get(id) : null;
    if (state.legacyAction === CHECKOUT_INVOICE_SENT_SKIP_ACTION || activeAttemptIdsForState(state, inv).size > 0) {
      active.add(id);
    }
  }
  return active;
}

async function loadLatestCheckoutSkipAuditRows(database, invoiceIds) {
  if (!database || !Array.isArray(invoiceIds) || !invoiceIds.length) return [];
  return database('audit_log')
    .where({ resource_type: 'invoice' })
    .whereIn('action', [CHECKOUT_INVOICE_SENT_SKIP_ACTION, CHECKOUT_INVOICE_SENT_SKIP_RELEASE_ACTION])
    .whereIn('resource_id', invoiceIds)
    .orderBy('created_at', 'desc')
    .select('resource_id', 'action', 'metadata', 'created_at');
}

async function loadActiveCheckoutSkipInvoiceIds(database, invoiceIds, invoiceById = null) {
  const rows = await loadLatestCheckoutSkipAuditRows(database, invoiceIds);
  if (!rows.length) return new Set();
  const rowInvIds = [...new Set(rows.map((r) => r?.resource_id && String(r.resource_id)).filter(Boolean))];
  const hydratedMap = await hydrateInvoiceDeliveryMap(database, rowInvIds, invoiceById);
  return activeCheckoutSkipIdsFromAuditRows(rows, hydratedMap);
}

async function hasPersistedCheckoutSendSkipForInvoice(database, invoiceOrId) {
  const invoiceId = typeof invoiceOrId === 'string' ? invoiceOrId : invoiceOrId?.id;
  if (!database || !invoiceId) return false;
  const invMap = typeof invoiceOrId === 'object' ? new Map([[String(invoiceId), invoiceOrId]]) : null;
  const active = await loadActiveCheckoutSkipInvoiceIds(database, [invoiceId], invMap);
  return active.has(String(invoiceId));
}

async function getPersistedCheckoutSendStateForVisit(database, serviceId) {
  if (!database || !serviceId) return { skipped: false, delivered: false };
  const rawInvRows = await database('invoices')
    .where({ scheduled_service_id: serviceId })
    .select('id', 'status', 'sent_at', 'sms_sent_at', 'email_sent_at', 'send_claim_token');
  const invRows = (Array.isArray(rawInvRows) ? rawInvRows : [])
    .filter((row) => row?.id && !DEAD_INVOICE_STATUSES.includes(String(row.status || '').toLowerCase()));
  const invIds = invRows.map((row) => row.id);
  if (!invIds.length) return { skipped: false, delivered: false };
  const invoiceById = new Map(invRows.map((row) => [String(row.id), row]));
  const activeIds = await loadActiveCheckoutSkipInvoiceIds(database, invIds, invoiceById);
  if (!activeIds.size) return { skipped: false, delivered: false };
  const delivered = invRows.some((row) => activeIds.has(String(row.id)) && invoiceHasDurableDeliveryEvidence(row));
  return { skipped: true, delivered };
}

async function hasPersistedCheckoutSendSkipForVisit(database, serviceId) {
  return (await getPersistedCheckoutSendStateForVisit(database, serviceId)).skipped;
}

function invoiceEligibleForCheckoutSendSkip(invoice) {
  if (!invoice || !invoice.scheduled_service_id || invoice.payer_id) return false;
  return !NON_ELIGIBLE_SEND_STATUS_SET.has(String(invoice.status || '').toLowerCase());
}

async function activeCardHoldConflictForVisit(trx, scheduledServiceId) {
  if (!scheduledServiceId) return null;
  const liveHold = await trx('estimate_card_holds')
    .where({ scheduled_service_id: scheduledServiceId })
    .whereRaw("status NOT IN ('released', 'cancelled', 'failed')")
    .first('id');
  if (!liveHold) return null;
  return {
    status: 409,
    body: {
      error: 'Card hold on this visit — office must release before skipping the saved-card charge.',
      code: 'active_card_hold_office_must_release',
    },
  };
}

async function recordCheckoutSendInvoiceSkipInTrx(trx, { invoiceId, actorId = null, recordedByRole = null }) {
  const invoice = await trx('invoices')
    .where({ id: invoiceId })
    .forUpdate()
    .first('id', 'scheduled_service_id', 'status', 'payer_id');
  if (!invoiceEligibleForCheckoutSendSkip(invoice)) {
    return { recorded: false, reason: 'not_eligible_invoice' };
  }
  const visit = await trx('scheduled_services')
    .where({ id: invoice.scheduled_service_id })
    .first('id', 'status');
  // Preserve checkout skips for open AND completed visits (MobilePaymentSheet also opens
  // post-completion; only cancelled / no-show visits are excluded).
  if (!visit || CANCELLED_VISIT_STATUS_SET.has(String(visit.status || '').toLowerCase())) {
    return { recorded: false, reason: 'visit_cancelled' };
  }
  const holdConflict = await activeCardHoldConflictForVisit(trx, invoice.scheduled_service_id);
  if (holdConflict) {
    return { recorded: false, reason: 'active_card_hold', conflict: holdConflict };
  }
  const attemptId = crypto.randomUUID();
  const metadata = {
    reason: 'invoice_already_sent',
    scheduled_service_id: invoice.scheduled_service_id,
    attemptId,
  };
  if (recordedByRole) metadata.recordedByRole = String(recordedByRole);
  await require('./audit-log').recordAuditEvent({
    actor_type: actorId ? 'technician' : 'system',
    actor_id: actorId,
    action: CHECKOUT_INVOICE_SENT_SKIP_ACTION,
    resource_type: 'invoice',
    resource_id: invoice.id,
    metadata,
    critical: true,
    trx,
  });
  return { recorded: true, alreadyRecorded: false, attemptId };
}

async function recordCheckoutSendInvoiceSkipIfEligible(database, { invoiceId, actorId = null, recordedByRole = null } = {}) {
  if (!database || !invoiceId) return { recorded: false, reason: 'missing_args' };
  if (!require('../config/feature-gates').closeoutSkipCardChargeLive()) {
    return { recorded: false, reason: 'gate_off' };
  }
  const run = (trx) => recordCheckoutSendInvoiceSkipInTrx(trx, { invoiceId, actorId, recordedByRole });
  return typeof database.transaction === 'function' && !database.isTransaction
    ? database.transaction(run)
    : run(database);
}

async function releaseCheckoutSendInvoiceSkipInTrx(trx, { invoiceId, attemptId = null, actorId = null, reason = 'send_failed' }) {
  const invoice = await trx('invoices')
    .where({ id: invoiceId })
    .forUpdate()
    .first('id', 'status', 'sent_at', 'sms_sent_at', 'email_sent_at', 'send_claim_token');
  if (!invoice || invoiceHasDurableDeliveryEvidence(invoice)) {
    return { released: false, reason: 'already_delivered' };
  }
  const rows = await loadLatestCheckoutSkipAuditRows(trx, [invoice.id]);
  const state = collectAttemptStateByInvoice(rows).get(String(invoice.id));
  if (attemptId) {
    const activeAttempts = activeAttemptIdsForState(state, invoice);
    if (!activeAttempts.has(attemptId)) return { released: false, reason: 'not_active' };
  } else {
    if (invoiceHasActiveSendClaim(invoice)) return { released: false, reason: 'delivery_in_progress' };
    if (state?.legacyAction !== CHECKOUT_INVOICE_SENT_SKIP_ACTION) return { released: false, reason: 'not_active' };
  }
  await require('./audit-log').recordAuditEvent({
    actor_type: actorId ? 'technician' : 'system',
    actor_id: actorId,
    action: CHECKOUT_INVOICE_SENT_SKIP_RELEASE_ACTION,
    resource_type: 'invoice',
    resource_id: invoice.id,
    metadata: { reason, ...(attemptId ? { attemptId } : {}) },
    critical: true,
    trx,
  });
  return { released: true };
}

async function releaseCheckoutSendInvoiceSkipIfUnsent(database, { invoiceId, attemptId = null, actorId = null, reason = 'send_failed' } = {}) {
  if (!database || !invoiceId) return { released: false };
  const run = (trx) => releaseCheckoutSendInvoiceSkipInTrx(trx, { invoiceId, attemptId, actorId, reason });
  return typeof database.transaction === 'function' && !database.isTransaction
    ? database.transaction(run)
    : run(database);
}

/**
 * Reconcile a checkout request that hit `delivery_in_progress` (lost the send claim to a
 * competing request): release this request's own attempt so a subsequent failure by the
 * competing sender cannot leave an orphaned skip marker behind. If the competing sender is
 * another checkout request, its own attempt still protects the invoice; if it is a non-checkout
 * send currently in flight, attach a claim-scoped marker that stays active while sending or
 * once delivered, and auto-expires if that send fails unsent.
 */
async function reconcileCompetingCheckoutSendSkip(database, { invoiceId, attemptId = null, actorId = null } = {}) {
  if (!database || !invoiceId || !attemptId) return { reconciled: false };
  const run = async (trx) => {
    const invoice = await trx('invoices')
      .where({ id: invoiceId })
      .forUpdate()
      .first('id', 'scheduled_service_id', 'status', 'sent_at', 'sms_sent_at', 'email_sent_at', 'send_claim_token');
    if (!invoice || invoiceHasDurableDeliveryEvidence(invoice)) {
      return { reconciled: false, reason: 'already_delivered' };
    }
    const rows = await loadLatestCheckoutSkipAuditRows(trx, [invoice.id]);
    const state = collectAttemptStateByInvoice(rows).get(String(invoice.id));
    const activeAttempts = activeAttemptIdsForState(state, invoice);
    if (!activeAttempts.has(attemptId)) return { reconciled: false, reason: 'not_active' };
    await require('./audit-log').recordAuditEvent({
      actor_type: actorId ? 'technician' : 'system',
      actor_id: actorId,
      action: CHECKOUT_INVOICE_SENT_SKIP_RELEASE_ACTION,
      resource_type: 'invoice',
      resource_id: invoice.id,
      metadata: { reason: 'delivery_in_progress_ceded', attemptId },
      critical: true,
      trx,
    });
    activeAttempts.delete(attemptId);
    if (activeAttempts.size > 0 || !invoiceHasActiveSendClaim(invoice)) {
      return { reconciled: true, handedOffToOtherCheckout: activeAttempts.size > 0 };
    }
    await require('./audit-log').recordAuditEvent({
      actor_type: actorId ? 'technician' : 'system',
      actor_id: actorId,
      action: CHECKOUT_INVOICE_SENT_SKIP_ACTION,
      resource_type: 'invoice',
      resource_id: invoice.id,
      metadata: {
        reason: 'invoice_already_sent',
        scheduled_service_id: invoice.scheduled_service_id,
        attemptId: crypto.randomUUID(),
        requireDeliveryOnceIdle: true,
        ...(invoice.send_claim_token ? { boundClaimToken: String(invoice.send_claim_token) } : {}),
      },
      critical: true,
      trx,
    });
    return { reconciled: true, boundToCompetingClaim: true };
  };
  return typeof database.transaction === 'function' && !database.isTransaction
    ? database.transaction(run)
    : run(database);
}

async function settleCheckoutSkipOnFirstDeliveryNoop(database, {
  outcome, invoiceId, attemptId, actorId = null, logger = null,
} = {}) {
  if (!attemptId || !outcome || outcome.type !== 'noop') return;
  try {
    if (outcome.settled_zero_due || outcome.voided) {
      await releaseCheckoutSendInvoiceSkipIfUnsent(database, {
        invoiceId,
        attemptId,
        actorId,
        reason: outcome.voided ? 'invoice_visit_terminal' : 'settled_zero_due',
      });
    } else if (outcome.in_progress) {
      await reconcileCompetingCheckoutSendSkip(database, { invoiceId, attemptId, actorId });
    }
  } catch (err) {
    if (logger?.error) {
      logger.error(`[admin-invoices:send] failed to reconcile checkout skip marker for invoice ${invoiceId}: ${err.message}`);
    }
  }
}

async function reconcileAutopayHoldForSkippedInvoice(database, invoice, { skipReason } = {}) {
  if (!database || !invoice?.id || !invoice.customer_id) return { released: false };
  if (!['zelle', 'invoice_already_sent', 'invoice_pending_send'].includes(skipReason)) {
    return { released: false };
  }
  const seq = await database('invoice_followup_sequences')
    .where({ invoice_id: invoice.id, status: 'autopay_hold' })
    .first('id');
  if (!seq) return { released: false };
  const customer = await database('customers').where({ id: invoice.customer_id }).first();
  if (!customer) return { released: false };
  const held = await require('./autopay-invoice-hold').autopayHoldsInvoice(database, invoice, customer, { failClosed: true });
  if (held) return { released: false };
  await require('./invoice-followups').releaseFromAutopayHold(invoice.id);
  return { released: true };
}

async function findRecordSkipForLinks(database, recordIds, serviceIds) {
  if (!recordIds.length && !serviceIds.length) return { skipped: false, reason: null };
  const rows = await database('service_records')
    .where(function matchVisitOrRecord() { applyBatchLinkWhere(this, recordIds, serviceIds); })
    .whereRaw("structured_notes->'cardChargeSkippedAtCloseout' IS NOT NULL")
    .select('structured_notes');
  return strongestSkipFromRows(rows);
}

function resolvePendingOrCheckoutSkipReason({ invoice, hasActiveAudit, hasPendingRecord }) {
  if (!hasActiveAudit && !hasPendingRecord) return null;
  const delivered = invoiceHasDurableDeliveryEvidence(invoice);
  if (hasActiveAudit) return delivered ? 'invoice_already_sent' : 'invoice_pending_send';
  return delivered ? 'invoice_already_sent' : null;
}

/**
 * Check whether an invoice's linked service record(s) — including EVERY billed
 * member of a combined visit packet — or a persisted Checkout -> Send Invoice
 * decision carries a closeout card-charge skip. Zero DB reads when the invoice
 * carries no service/record/packet link.
 *
 * Pending markers (`invoice_pending_send`, written if completion ran while checkout
 * delivery was in flight) are resolved against the invoice's final delivery / active
 * skip state so a failed checkout send never permanently suppresses collection.
 *
 * Fail-closed option (`failClosed: true`, default): rethrows DB read errors so
 * automated charge rails never silently charge past an unreadable skip marker.
 */
async function hydrateSingleInvoiceIfNeeded(database, invoice, needed) {
  if (!needed || !invoice?.id || hasDeliveryFields(invoice)) return invoice;
  const map = await hydrateInvoiceDeliveryMap(database, [invoice.id], new Map([[String(invoice.id), invoice]]));
  return map.get(String(invoice.id)) || invoice;
}

async function isInvoiceCardChargeSkippedAtCloseout(database, invoiceOrId, { failClosed = true } = {}) {
  if (!database || !invoiceOrId) return { skipped: false, reason: null };
  try {
    const invoice = await resolveInvoiceLinks(database, invoiceOrId);
    const hasLink = Boolean(invoice && [invoice.service_record_id, invoice.scheduled_service_id, invoice.visit_completion_packet_id].some(Boolean));
    if (!hasLink) return { skipped: false, reason: null };
    const { recordIds, serviceIds } = await collectPacketMemberLinks(database, invoice);
    const recordSkip = await findRecordSkipForLinks(database, recordIds, serviceIds);
    if (recordSkip.skipped && recordSkip.reason !== 'invoice_pending_send') return recordSkip;
    const hasActiveAudit = await hasPersistedCheckoutSendSkipForInvoice(database, invoice);
    const hydrated = await hydrateSingleInvoiceIfNeeded(database, invoice, hasActiveAudit || recordSkip.skipped);
    const reason = resolvePendingOrCheckoutSkipReason({ invoice: hydrated, hasActiveAudit, hasPendingRecord: recordSkip.skipped });
    return reason ? { skipped: true, reason } : { skipped: false, reason: null };
  } catch (err) {
    if (failClosed) throw err;
    return { skipped: false, reason: null };
  }
}

function indexSkippedRows(rows) {
  const byRecordId = new Map();
  const byServiceId = new Map();
  for (const row of rows || []) {
    const parsed = readCardChargeSkippedAtCloseout(row.structured_notes);
    if (!parsed.skipped) continue;
    if (row.id) {
      const key = String(row.id);
      byRecordId.set(key, pickStrongerSkipReason(byRecordId.get(key), parsed.reason));
    }
    if (row.scheduled_service_id) {
      const key = String(row.scheduled_service_id);
      byServiceId.set(key, pickStrongerSkipReason(byServiceId.get(key), parsed.reason));
    }
  }
  return { byRecordId, byServiceId };
}

async function buildBatchLinkIndex(database, invoices) {
  const byInvoiceId = new Map();
  const allRecordIds = new Set();
  const allServiceIds = new Set();
  const packetIds = new Set();
  const packetInvoiceIds = new Set();
  for (const inv of invoices) {
    if (!inv?.id) continue;
    const entry = { recordIds: [], serviceIds: [] };
    if (inv.service_record_id) { entry.recordIds.push(String(inv.service_record_id)); allRecordIds.add(String(inv.service_record_id)); }
    if (inv.scheduled_service_id) { entry.serviceIds.push(String(inv.scheduled_service_id)); allServiceIds.add(String(inv.scheduled_service_id)); }
    if (inv.visit_completion_packet_id) { packetIds.add(String(inv.visit_completion_packet_id)); packetInvoiceIds.add(String(inv.id)); }
    byInvoiceId.set(String(inv.id), entry);
  }
  if (packetIds.size) {
    const items = await database('visit_completion_packet_items')
      .whereIn('packet_id', [...packetIds])
      .whereIn('invoice_id', [...packetInvoiceIds])
      .select('invoice_id', 'service_record_id', 'scheduled_service_id');
    for (const item of items || []) {
      const entry = item?.invoice_id ? byInvoiceId.get(String(item.invoice_id)) : null;
      if (!entry) continue;
      if (item.service_record_id) { entry.recordIds.push(String(item.service_record_id)); allRecordIds.add(String(item.service_record_id)); }
      if (item.scheduled_service_id) { entry.serviceIds.push(String(item.scheduled_service_id)); allServiceIds.add(String(item.scheduled_service_id)); }
    }
  }
  return { byInvoiceId, recordIds: [...allRecordIds], serviceIds: [...allServiceIds] };
}

function matchInvoiceSkipFromIndex(entry, byRecordId, byServiceId) {
  let skipped = false;
  let reason = null;
  for (const rid of entry.recordIds) {
    if (!byRecordId.has(rid)) continue;
    skipped = true;
    reason = pickStrongerSkipReason(reason, byRecordId.get(rid));
  }
  for (const sid of entry.serviceIds) {
    if (!byServiceId.has(sid)) continue;
    skipped = true;
    reason = pickStrongerSkipReason(reason, byServiceId.get(sid));
  }
  return { skipped, reason };
}

/**
 * Batch lookup for completion-balance-sweep: returns a Map<invoiceId, reason>
 * of every invoice in `invoices` whose linked service record(s) (including all
 * combined-packet billed members) or persisted Checkout -> Send Invoice marker
 * carries a closeout card-charge skip. Zero DB reads when none are visit-linked.
 */
async function loadSkippedInvoiceReasonMap(database, invoices) {
  const result = new Map();
  if (!database || !Array.isArray(invoices) || !invoices.length) return result;
  const { byInvoiceId, recordIds, serviceIds } = await buildBatchLinkIndex(database, invoices);
  if (!recordIds.length && !serviceIds.length) return result;

  const pendingIds = new Set();
  const invoiceById = new Map(invoices.filter((i) => i?.id).map((i) => [String(i.id), i]));
  const rows = await database('service_records')
    .where(function matchAny() { applyBatchLinkWhere(this, recordIds, serviceIds); })
    .whereRaw("structured_notes->'cardChargeSkippedAtCloseout' IS NOT NULL")
    .select('id', 'scheduled_service_id', 'structured_notes');
  const { byRecordId, byServiceId } = indexSkippedRows(rows);
  for (const [invId, entry] of byInvoiceId.entries()) {
    const hit = matchInvoiceSkipFromIndex(entry, byRecordId, byServiceId);
    if (!hit.skipped) continue;
    if (hit.reason === 'invoice_pending_send') pendingIds.add(invId);
    else result.set(invId, hit.reason);
  }
  const auditCheckIds = [...byInvoiceId.entries()]
    .filter(([invId, entry]) => !result.has(invId) && (entry.recordIds.length || entry.serviceIds.length))
    .map(([invId]) => invId);
  const activeAuditIds = await loadActiveCheckoutSkipInvoiceIds(database, auditCheckIds, invoiceById);
  const deliveryHydrateIds = [...new Set([...activeAuditIds, ...pendingIds])];
  const hydratedById = deliveryHydrateIds.length
    ? await hydrateInvoiceDeliveryMap(database, deliveryHydrateIds, invoiceById)
    : invoiceById;
  for (const invId of auditCheckIds) {
    const reason = resolvePendingOrCheckoutSkipReason({
      invoice: hydratedById.get(invId),
      hasActiveAudit: activeAuditIds.has(invId),
      hasPendingRecord: pendingIds.has(invId),
    });
    if (reason) result.set(invId, reason);
  }
  return result;
}

async function refuseConflictingSkipOnCommittedRetry(lockTrx, svc, requestedReason) {
  if (!requestedReason) return null;
  const committedRow = await lockTrx('service_records')
    .where({ scheduled_service_id: svc.id })
    .orderBy('created_at', 'desc')
    .first('structured_notes');
  const committed = readCardChargeSkippedAtCloseout(committedRow?.structured_notes);
  if (committed.skipped && committed.reason === requestedReason) return null;
  return {
    action: 'conflict',
    status: 409,
    payload: {
      error: 'Service completion has committed with a different saved-card skip choice.',
      code: 'completion_resume_payload_mismatch',
    },
  };
}

async function refuseGateOffOrConflictingSkip(lockTrx, svc, parsed, gateOn) {
  if (!parsed.ok || !parsed.reason) return null;
  const alreadyCommitted = svc?.status === 'completed'
    || await require('./completion-attempts').hasCommittedCompletionAttempt(svc.id, lockTrx);
  if (alreadyCommitted) {
    return refuseConflictingSkipOnCommittedRetry(lockTrx, svc, parsed.reason);
  }
  if (gateOn) return null;
  return {
    action: 'conflict',
    status: 400,
    payload: {
      error: 'Skipping the saved-card charge at closeout is not enabled yet.',
      code: 'closeout_skip_card_charge_disabled',
    },
  };
}

function isQuietOrNonChargeableCloseout(body, completionInput) {
  return body.backfill === true
    || completionInput?.systemQuietCloseout === true
    || Boolean(completionInput?.issuedInvoiceCloseout)
    || !isChargeableCloseoutOutcome(body.visitOutcome || 'completed');
}

async function willWriteCloseoutSkip(lockTrx, svc, body, parsed, gateOn) {
  if (parsed.ok && parsed.reason) return true;
  if (gateOn && body.invoiceAlreadySent === true) return true;
  return Boolean(svc?.id && await hasPersistedCheckoutSendSkipForVisit(lockTrx, svc.id));
}

async function refuseCloseoutSkipBeforeClaim(lockTrx, svc, completionInput) {
  const body = completionInput?.body || {};
  const parsed = parseSkipCardChargeReason(body.skipCardCharge, {
    isAdmin: completionInput?.actor?.techRole === 'admin',
  });
  const gateOn = require('../config/feature-gates').closeoutSkipCardChargeLive();
  const skipConflict = await refuseGateOffOrConflictingSkip(lockTrx, svc, parsed, gateOn);
  if (skipConflict) return skipConflict;
  if (svc?.status === 'completed' || isQuietOrNonChargeableCloseout(body, completionInput)) return null;
  if (!(await willWriteCloseoutSkip(lockTrx, svc, body, parsed, gateOn))) return null;
  const liveHold = await lockTrx('estimate_card_holds')
    .where({ scheduled_service_id: svc.id })
    .whereRaw("status NOT IN ('released', 'cancelled', 'failed')")
    .first('id');
  if (!liveHold) return null;
  return {
    action: 'conflict',
    status: 409,
    payload: {
      error: 'Card hold on this visit — office must release before skipping the saved-card charge.',
      code: 'active_card_hold_office_must_release',
    },
  };
}

function validateCloseoutSkipInput({ rawSkipCardCharge, isAdmin, visitOutcome = 'completed', includePayLinkPosted = true }) {
  const parsed = parseSkipCardChargeReason(rawSkipCardCharge, { isAdmin });
  if (!parsed.ok) {
    return { ok: false, response: { status: parsed.status, body: { error: parsed.error, code: parsed.code } } };
  }
  if (parsed.reason && !isChargeableCloseoutOutcome(visitOutcome)) {
    return {
      ok: false,
      response: {
        status: 400,
        body: {
          error: 'Skipping the saved-card charge applies only to performed chargeable visits.',
          code: 'skip_card_charge_non_chargeable_outcome',
        },
      },
    };
  }
  const gateOn = require('../config/feature-gates').closeoutSkipCardChargeLive();
  return {
    ok: true,
    gateOn,
    reason: parsed.reason,
    includePayLink: includePayLinkForSkipReason(parsed.reason, includePayLinkPosted),
  };
}

function resolveSkipNoteReason({
  gateOn, skipCardChargeReason, invoiceAlreadySent,
  persistedCheckoutSendSkip, persistedCheckoutSendDelivered,
}) {
  if (gateOn && skipCardChargeReason) return skipCardChargeReason;
  if (persistedCheckoutSendSkip === true) {
    return persistedCheckoutSendDelivered ? 'invoice_already_sent' : 'invoice_pending_send';
  }
  if (gateOn && invoiceAlreadySent === true) return 'invoice_pending_send';
  return null;
}

function closeoutSkipNoteFragment({
  gateOn, visitOutcome, isBackfillCompletion, systemQuietCloseout, issuedInvoiceCloseout,
  skipCardChargeReason, invoiceAlreadySent, persistedCheckoutSendSkip = false,
  persistedCheckoutSendDelivered = true, recordedByRole,
}) {
  const ineligible = !isChargeableCloseoutOutcome(visitOutcome)
    || [isBackfillCompletion, systemQuietCloseout, issuedInvoiceCloseout].some(Boolean);
  if (ineligible) return {};
  const reason = resolveSkipNoteReason({
    gateOn, skipCardChargeReason, invoiceAlreadySent,
    persistedCheckoutSendSkip, persistedCheckoutSendDelivered,
  });
  return reason ? { cardChargeSkippedAtCloseout: buildCardChargeSkipNote({ reason, recordedByRole: recordedByRole || null }) } : {};
}

async function assertInvoiceNotSkippedAtCloseout(database, invoice, { customerInitiated = false, operatorOverride = false } = {}) {
  if (customerInitiated || operatorOverride) return;
  const skip = await isInvoiceCardChargeSkippedAtCloseout(database, invoice, { failClosed: true });
  if (skip.skipped) throw cardChargeSkippedError(skip.reason);
}

async function beginCheckoutSendInvoiceSkip(database, {
  isCheckoutSendInvoice = false, invoiceId, actorId = null, recordedByRole = null, logger = null,
} = {}) {
  let attemptId = null;
  if (isCheckoutSendInvoice) {
    const prePersist = await recordCheckoutSendInvoiceSkipIfEligible(database, { invoiceId, actorId, recordedByRole });
    if (prePersist?.conflict) return { conflict: prePersist.conflict };
    if (prePersist?.recorded && prePersist.attemptId) attemptId = prePersist.attemptId;
  }
  const release = async (reason) => {
    if (!attemptId) return;
    const idToRelease = attemptId;
    attemptId = null;
    await releaseCheckoutSendInvoiceSkipIfUnsent(database, { invoiceId, attemptId: idToRelease, actorId, reason })
      .catch((err) => logger?.error?.(`[admin-invoices:send] failed to release checkout skip marker for invoice ${invoiceId}: ${err.message}`));
  };
  const onNoop = async (outcome) => {
    const idToSettle = attemptId;
    attemptId = null;
    await settleCheckoutSkipOnFirstDeliveryNoop(database, { outcome, invoiceId, attemptId: idToSettle, actorId, logger });
  };
  return { conflict: null, release, onNoop };
}

const RETRYABLE_SEND_HOLD_CODES = new Set(['deposit_settlement_pending', 'INVOICE_VISIT_TERMINAL_UNVOIDED', 'balance_changed_retry']);

function checkoutSkipReleaseReason(result) {
  if (RETRYABLE_SEND_HOLD_CODES.has(result?.code)) return result.code;
  if (result?.code === 'INVOICE_VISIT_TERMINAL') return 'invoice_visit_terminal';
  if (!result?.ok) return 'send_failed';
  return result?.settled_zero_due ? 'settled_zero_due' : null;
}

async function handleCheckoutSkipSendError(guard, err, firstDeliveryOnly) {
  const outcome = require('./invoice-send-outcome').firstDeliveryOutcome(err, firstDeliveryOnly);
  if (outcome?.type === 'noop') return guard.onNoop(outcome);
  const reason = outcome?.code === 'deposit_settlement_pending' ? 'deposit_settlement_pending' : (err?.code || 'send_error');
  return guard.release(reason);
}

async function sendInvoiceWithCheckoutSkip(database, {
  isCheckoutSendInvoice = false, invoiceId, actorId = null, recordedByRole = null,
  firstDeliveryOnly = false, logger = null, send,
}) {
  const guard = await beginCheckoutSendInvoiceSkip(database, { isCheckoutSendInvoice, invoiceId, actorId, recordedByRole, logger });
  if (guard.conflict) return { conflict: guard.conflict };
  try {
    const result = await send();
    const releaseReason = checkoutSkipReleaseReason(result);
    if (releaseReason) await guard.release(releaseReason);
    return { result };
  } catch (err) {
    await handleCheckoutSkipSendError(guard, err, firstDeliveryOnly);
    throw err;
  }
}

async function attachCloseoutSkipEligibility(database, billingLane, svc) {
  if (!require('../config/feature-gates').closeoutSkipCardChargeLive()) return billingLane;
  if (!svc?.id || !['auto_charge', 'invoice'].includes(billingLane?.prediction?.kind) || !(Number(billingLane?.prediction?.amount) > 0)) return billingLane;
  try {
    const liveHold = await database('estimate_card_holds')
      .where({ scheduled_service_id: svc.id })
      .whereRaw("status NOT IN ('released', 'cancelled', 'failed')")
      .first('id');
    billingLane.activeCardHold = Boolean(liveHold);
    billingLane.canSkipCardCharge = !liveHold && billingLane.prediction.kind === 'auto_charge';
  } catch {
    billingLane.activeCardHold = false;
    billingLane.canSkipCardCharge = false;
  }
  return billingLane;
}

async function filterCloseoutSkippedSweepCandidates(database, candidates, plan, summary) {
  if (!candidates.length) return candidates;
  const skipTargets = candidates.map((inv) => ({
    ...inv,
    id: inv.id,
    service_record_id: inv.service_record_id || null,
    scheduled_service_id: inv.scheduled_service_id || plan.get(String(inv.id))?.visitId || null,
    visit_completion_packet_id: inv.visit_completion_packet_id || null,
  }));
  const closeoutSkipped = await loadSkippedInvoiceReasonMap(database, skipTargets);
  if (!closeoutSkipped.size) return candidates;
  summary.skipped += candidates.filter((inv) => closeoutSkipped.has(String(inv.id))).length;
  return candidates.filter((inv) => !closeoutSkipped.has(String(inv.id)));
}

function isCloseoutSkipChargeError(err) {
  return err?.code === 'CARD_CHARGE_SKIPPED_AT_CLOSEOUT';
}

async function handleVisitCompletionCloseoutSkip(database, invoice, visit) {
  const skip = await isInvoiceCardChargeSkippedAtCloseout(database, invoice, { failClosed: true });
  if (!skip.skipped) return { skipped: false, reason: null };
  if (isPaidAtVisitReason(skip.reason)) {
    await database('service_visits').where({ id: visit.id }).update({ billing_hold: true, updated_at: database.fn.now() });
    return { skipped: true, reason: 'office_required' };
  }
  return { skipped: true, reason: null };
}

async function buildCloseoutSkipRecordContext(trx, {
  svcId, gateOn, visitOutcome, isBackfillCompletion, systemQuietCloseout, issuedInvoiceCloseout,
  skipCardChargeReason, invoiceAlreadySent, includePayLink, recordedByRole,
}) {
  const systemOrBackfill = [isBackfillCompletion, systemQuietCloseout, issuedInvoiceCloseout].some(Boolean);
  const persisted = systemOrBackfill ? { skipped: false, delivered: false } : await getPersistedCheckoutSendStateForVisit(trx, svcId);
  const payLinkOmitted = includePayLink === false && isChargeableCloseoutOutcome(visitOutcome)
    && !systemOrBackfill && !invoiceAlreadySent && !persisted.delivered;
  const skipFragment = closeoutSkipNoteFragment({
    gateOn, visitOutcome, isBackfillCompletion, systemQuietCloseout, issuedInvoiceCloseout,
    skipCardChargeReason, invoiceAlreadySent,
    persistedCheckoutSendSkip: persisted.skipped,
    persistedCheckoutSendDelivered: persisted.delivered,
    recordedByRole,
  });
  return {
    payLinkOmitted,
    cardChargeSkippedAtCloseout: skipFragment.cardChargeSkippedAtCloseout || null,
    invoiceAlreadySent: Boolean(invoiceAlreadySent || persisted.delivered),
  };
}

async function resolveCommittedCloseoutSkip(database, record, invoice) {
  const committed = readCardChargeSkippedAtCloseout(record?.structured_notes);
  if (!committed.skipped || committed.reason !== 'invoice_pending_send') return committed;
  if (!database || !invoice?.id) return { skipped: false, reason: null };
  return isInvoiceCardChargeSkippedAtCloseout(database, invoice.id, { failClosed: true });
}

async function handlePostCompletionCloseoutSkip(database, {
  svc, invoice, source, committedCardChargeSkip, isBackfillCompletion, visitPerformed,
  alreadyPaid, customerAutopayActive, hasChargeLane, logger,
}) {
  if (!committedCardChargeSkip?.skipped || isBackfillCompletion || !visitPerformed || !invoice?.id || alreadyPaid) return;
  if (customerAutopayActive && hasChargeLane) {
    await logCloseoutCardChargeSkipped({ svc, invoice, source, reason: committedCardChargeSkip.reason, logger });
  }
  await reconcileAutopayHoldForSkippedInvoice(database, invoice, { skipReason: committedCardChargeSkip.reason })
    .catch((holdErr) => logger.warn(`[dispatch] autopay-hold reconcile failed for skipped invoice ${invoice.id}: ${holdErr.message}`));
}

function resolveEffectiveIncludePayLink({ committedCardChargeSkip, resumingCommittedCompletion, includePayLinkPosted, includePayLink }) {
  if (committedCardChargeSkip?.skipped) return includePayLinkForSkipReason(committedCardChargeSkip.reason, includePayLinkPosted);
  return resumingCommittedCompletion ? includePayLinkPosted : includePayLink;
}

function resolveSkipCompletionLinkFlags({
  invoiceAlreadySent, committedCardChargeSkip, resumingCommittedCompletion, includePayLinkPosted, includePayLink,
}) {
  return {
    suppressCompletionInvoiceLink: Boolean(invoiceAlreadySent) || committedCardChargeSkip?.reason === 'invoice_already_sent',
    effectiveIncludePayLink: resolveEffectiveIncludePayLink({
      committedCardChargeSkip, resumingCommittedCompletion, includePayLinkPosted, includePayLink,
    }),
  };
}

async function logCloseoutCardChargeSkipped({ svc, invoice, source, reason, logger }) {
  logger.info(`[dispatch] closeout skip (${reason || 'unspecified'}): completion auto-charge skipped for visit ${svc.id} — invoice ${invoice.id} left open`);
  try {
    await require('./autopay-log').logAutopay(svc.customer_id, 'skipped_at_closeout', {
      details: { source, reason, invoice_id: invoice.id, scheduled_service_id: svc.id },
    });
  } catch { /* log-only */ }
}

module.exports = {
  isPaidAtVisitReason,
  SKIP_CARD_CHARGE_REASONS,
  TECH_SKIP_CARD_CHARGE_REASONS,
  STORED_SKIP_CARD_CHARGE_REASONS,
  CHECKOUT_INVOICE_SENT_SKIP_ACTION,
  CHECKOUT_INVOICE_SENT_SKIP_RELEASE_ACTION,
  isChargeableCloseoutOutcome,
  parseSkipCardChargeReason,
  includePayLinkForSkipReason,
  buildCardChargeSkipNote,
  readCardChargeSkippedAtCloseout,
  formatSkipReasonLabel,
  cardChargeSkippedError,
  isInvoiceCardChargeSkippedAtCloseout,
  loadSkippedInvoiceReasonMap,
  recordCheckoutSendInvoiceSkipIfEligible,
  releaseCheckoutSendInvoiceSkipIfUnsent,
  reconcileCompetingCheckoutSendSkip,
  settleCheckoutSkipOnFirstDeliveryNoop,
  reconcileAutopayHoldForSkippedInvoice,
  hasPersistedCheckoutSendSkipForInvoice,
  getPersistedCheckoutSendStateForVisit,
  hasPersistedCheckoutSendSkipForVisit,
  refuseCloseoutSkipBeforeClaim,
  validateCloseoutSkipInput,
  closeoutSkipNoteFragment,
  logCloseoutCardChargeSkipped,
  assertInvoiceNotSkippedAtCloseout,
  beginCheckoutSendInvoiceSkip,
  sendInvoiceWithCheckoutSkip,
  attachCloseoutSkipEligibility,
  filterCloseoutSkippedSweepCandidates,
  isCloseoutSkipChargeError,
  handleVisitCompletionCloseoutSkip,
  buildCloseoutSkipRecordContext,
  resolveCommittedCloseoutSkip,
  handlePostCompletionCloseoutSkip,
  resolveEffectiveIncludePayLink,
  resolveSkipCompletionLinkFlags,
};
