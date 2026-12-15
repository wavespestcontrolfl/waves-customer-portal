'use strict';

/**
 * 1-tap "Approve & send" button on held AI estimate draft bells
 * (owner 2026-12-14 "ok do your rec"). Kind `estimate_draft_send` in
 * admin-alert-buttons.js.
 *
 * Runs the canonical POST /api/admin/estimates/:id/send handler in-process
 * (sendEstimateFromBar with acknowledgeEngineReview: true and a row-scoped
 * idempotencyKey) after re-reading the estimate from Postgres. Preserves the
 * existing Call button alongside Approve & send by delegating `call` taps to
 * alert-call-button.js.
 */

const db = require('../models/db');
const { isValidNanpNumber } = require('../utils/phone');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const APPROVE_LABEL = 'Approve & send';
const APPROVE_PROMPT = 'Send this drafted estimate to the customer now?';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function parseEstimateData(raw) {
  if (raw && typeof raw === 'object') return raw;
  try { return JSON.parse(raw || '{}') || {}; } catch { return {}; }
}

function hasPositiveTotal(est) {
  return Number(est?.monthly_total || 0) > 0
    || Number(est?.annual_total || 0) > 0
    || Number(est?.onetime_total || 0) > 0;
}

function pickSendMethod(est) {
  const hasPhone = isValidNanpNumber(est?.customer_phone);
  const hasEmail = EMAIL_RE.test(String(est?.customer_email || '').trim());
  if (hasPhone && hasEmail) return 'both';
  if (hasPhone) return 'sms';
  if (hasEmail) return 'email';
  return null;
}

function draftBlockedReason(est) {
  if (!est) return 'not_found';
  if (est.archived_at || est.accepted_at || est.declined_at || est.sent_at || est.status !== 'draft') {
    return 'already_handled';
  }
  const data = parseEstimateData(est.estimate_data);
  const engine = data.estimatorEngine || {};
  if (data.commercialProposal || engine.linkage_invalidated_at || engine.quarantined_at || engine.reprice_pending_at) {
    return 'needs_editor';
  }
  if (!hasPositiveTotal(est)) return 'no_price';
  if (!pickSendMethod(est)) return 'no_contact';
  return null;
}

function draftSendButtons({ estimateId, callSid, leadId, customerId, includeCall = true } = {}) {
  const estId = String(estimateId || '').trim();
  if (!UUID_RE.test(estId)) return null;
  const items = [
    { id: 'approve_send', label: APPROVE_LABEL, prompt: APPROVE_PROMPT, args: { estimateId: estId } },
  ];
  if (includeCall) {
    const callField = require('./alert-call-button').callButtons({ callSid, leadId, customerId });
    const callItem = callField?.items?.find((item) => item.id === 'call');
    if (callItem) items.push(callItem);
  }
  return { kind: 'estimate_draft_send', items };
}

function draftSendButtonField(opts) {
  const buttons = draftSendButtons(opts);
  return buttons ? { buttons } : {};
}

function extractRowApproveEstimateId(items) {
  const approve = items.find((i) => i && i.id === 'approve_send');
  const raw = approve && approve.args ? approve.args.estimateId : '';
  const id = String(raw || '').trim().toLowerCase();
  return UUID_RE.test(id) ? id : null;
}

async function visibleItems(rows) {
  const rowToEstId = new Map();
  for (const row of rows) {
    const items = (row && row.metadata && row.metadata.buttons && row.metadata.buttons.items) || [];
    const id = extractRowApproveEstimateId(items);
    if (id) rowToEstId.set(row.id, id);
  }
  const estIds = [...new Set(rowToEstId.values())];
  const estimates = estIds.length
    ? await db('estimates')
      .whereIn('id', estIds)
      .select('id', 'status', 'sent_at', 'archived_at', 'accepted_at', 'declined_at',
        'monthly_total', 'annual_total', 'onetime_total', 'customer_phone', 'customer_email', 'estimate_data')
    : [];
  const byId = new Map(estimates.map((e) => [String(e.id).toLowerCase(), e]));
  const result = new Map();
  for (const row of rows) {
    const items = (row && row.metadata && row.metadata.buttons && row.metadata.buttons.items) || [];
    const est = byId.get(rowToEstId.get(row.id)) || null;
    const canApprove = Boolean(est) && draftBlockedReason(est) === null;
    result.set(row.id, items.filter((item) => item.id !== 'approve_send' || canApprove).map((item) => item.id));
  }
  return result;
}

async function runApproveSend({ row, item }) {
  const estimateId = String(item?.args?.estimateId || '').trim();
  if (!UUID_RE.test(estimateId)) {
    return { ok: false, code: 'invalid_args', message: 'Estimate reference is missing. Open the estimate to send it.' };
  }
  const est = await db('estimates')
    .where({ id: estimateId })
    .first('id', 'status', 'sent_at', 'archived_at', 'accepted_at', 'declined_at',
      'monthly_total', 'annual_total', 'onetime_total', 'customer_phone', 'customer_email', 'estimate_data');
  const blocked = draftBlockedReason(est);
  if (blocked === 'already_handled') {
    return { ok: false, code: 'already_handled', message: 'This estimate was already sent or closed.', close: 'Estimate already sent' };
  }
  if (blocked) {
    return { ok: false, code: blocked, message: 'Open this estimate in the editor to review and send it.' };
  }
  const sendMethod = pickSendMethod(est);
  const { sendEstimateFromBar } = require('../routes/admin-estimates');
  const { status, json } = await sendEstimateFromBar({
    estimateId: est.id,
    body: {
      sendMethod,
      acknowledgeEngineReview: true,
      idempotencyKey: `bell-approve-${row.id}`,
    },
  });
  if (status === 200 && json?.sent === true) {
    return { ok: true, message: 'Estimate approved and sent.', resolution: 'Approved and sent estimate' };
  }
  return {
    ok: false,
    code: json?.code || 'refused',
    message: (typeof json?.error === 'string' && json.error.trim())
      || 'Could not send from the alert. Open the estimate to review and send.',
  };
}

const buttonHandler = {
  live: () => true,
  visibleItems,
  async run(tap) {
    if (tap.item.id === 'call') return require('./alert-call-button').buttonHandler.run(tap);
    if (tap.item.id === 'approve_send') return runApproveSend(tap);
    return { ok: false, code: 'unknown_action', message: 'Unknown button action.' };
  },
};

module.exports = {
  draftSendButtons,
  draftSendButtonField,
  buttonHandler,
  _private: { pickSendMethod, draftBlockedReason, hasPositiveTotal, APPROVE_LABEL, APPROVE_PROMPT },
};
