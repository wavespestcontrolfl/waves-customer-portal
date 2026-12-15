'use strict';

/**
 * 1-tap "Approve & send" button on GREEN held AI estimate draft bells
 * (owner 2026-12-14 "ok do your rec"). Kind `estimate_draft_send` in
 * admin-alert-buttons.js. Strict green-only, ungrouped, version-pinned,
 * preference- and timing-aware, fenced on `claimedVersion`, canonical send
 * handler without `acknowledgeEngineReview`.
 */

const db = require('../models/db');
const logger = require('./logger');
const NotificationService = require('./notification-service');
const { isEnabled } = require('../config/feature-gates');
const { isValidNanpNumber } = require('../utils/phone');
const { estimateEditVersion } = require('./admin-estimate-persistence');
const { isCommercialProposalEstimate } = require('./estimate-manual-acceptance');
const { buttonViolations, MAX_WHY_CHARS } = require('./admin-alert-compose');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX64_RE = /^[0-9a-f]{64}$/i;
const VALID_SEND_METHODS = new Set(['sms', 'email', 'both']);
const IN_FLIGHT_STATUSES = new Set(['sending', 'scheduled']);
const TERMINAL_HANDLED_STATUSES = new Set(['sent', 'accepted', 'declined', 'expired', 'cancelled', 'archived']);
const APPROVE_LABEL = 'Approve & send';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const parseEstimateData = (raw) => {
  if (raw && typeof raw === 'object') return raw;
  try { return JSON.parse(raw || '{}') || {}; } catch { return {}; }
};
const hasPositiveTotal = (est) => Number(est?.monthly_total || 0) > 0 || Number(est?.annual_total || 0) > 0 || Number(est?.onetime_total || 0) > 0;
const validContactFlags = (est) => ({ hasPhone: isValidNanpNumber(est?.customer_phone), hasEmail: EMAIL_RE.test(String(est?.customer_email || '').trim()) });
const flagNameOf = (entry) => (typeof entry === 'string' ? entry : (entry && typeof entry.flag === 'string' ? entry.flag : ''));
const callLogIdOf = (est) => (est ? parseEstimateData(est.estimate_data).estimatorEngine?.callLogId || null : null);

function methodHasValidContacts(est, sendMethod) {
  const { hasPhone, hasEmail } = validContactFlags(est);
  if (sendMethod === 'sms') return hasPhone;
  if (sendMethod === 'email') return hasEmail;
  return sendMethod === 'both' ? (hasPhone && hasEmail) : false;
}

function engineTextOnlyRequested(est) {
  const engine = parseEstimateData(est?.estimate_data).estimatorEngine || {};
  const list = [...(engine.operationalNotes || []), ...(engine.constraintFlags || [])];
  return list.some((v) => flagNameOf(v).trim().toLowerCase() === 'text_only_contact');
}

function commitmentFloorReady(row, now) {
  const dueType = String(row?.due_type || '').toLowerCase();
  if (dueType === 'deadline') return true;
  if (!row?.due_at) return dueType !== 'floor';
  const floorMs = new Date(row.due_at).getTime();
  return Number.isFinite(floorMs) && floorMs <= now.getTime();
}

function resolveCommitmentChannelPref(commitments, now) {
  const rows = Array.isArray(commitments) ? commitments : [];
  const prefs = new Set();
  for (const row of rows) {
    if (!commitmentFloorReady(row, now)) return { blocked: true };
    const ch = String(row?.channel || '').trim().toLowerCase();
    if (!ch || ch === 'unknown') continue;
    if (!VALID_SEND_METHODS.has(ch)) return { blocked: true };
    prefs.add(ch);
  }
  return { blocked: false, prefs: [...prefs] };
}

function pickPreferredSendMethod(est, commitments = [], now = new Date()) {
  const { hasPhone, hasEmail } = validContactFlags(est);
  const { blocked, prefs } = resolveCommitmentChannelPref(commitments, now);
  if (blocked) return null;
  if (engineTextOnlyRequested(est)) {
    if (prefs.some((c) => c === 'email' || c === 'both')) return null;
    return hasPhone ? 'sms' : null;
  }
  if (prefs.length > 0) {
    const target = prefs.length === 1 ? prefs[0] : 'both';
    return methodHasValidContacts(est, target) ? target : null;
  }
  if (hasPhone && hasEmail) return 'both';
  if (hasPhone) return 'sms';
  return hasEmail ? 'email' : null;
}

const maskPhone = (raw) => {
  const d = String(raw || '').replace(/\D/g, '');
  return d.length >= 4 ? `***${d.slice(-4)}` : '***';
};

function maskEmail(raw) {
  const clean = String(raw || '').trim();
  const at = clean.indexOf('@');
  if (at <= 0 || at === clean.length - 1) return 'email on file';
  const domain = clean.slice(at + 1).toLowerCase();
  const dot = domain.lastIndexOf('.');
  const host = dot > 0 ? domain.slice(0, dot) : domain;
  const tld = dot > 0 ? domain.slice(dot) : '';
  const leadLocal = /[a-z0-9]/i.test(clean[0]) ? clean[0] : 'c';
  const safeHost = /^[a-z0-9-]+$/i.test(host) && host.length <= 16 && !/[0-9a-f]{12,}/i.test(host)
    ? host
    : `${/[a-z0-9]/i.test(host[0]) ? host[0] : 'e'}***`;
  return `${leadLocal}***@${safeHost}${tld}`;
}

function buildApprovePrompt(est, sendMethod) {
  const phone = maskPhone(est?.customer_phone);
  const email = maskEmail(est?.customer_email);
  if (sendMethod === 'both') {
    const full = `Send this estimate by text (${phone}) and email (${email}) now?`;
    return full.length <= MAX_WHY_CHARS ? full : `Send this estimate by text (${phone}) and email now?`;
  }
  if (sendMethod === 'email') {
    const full = `Send this estimate by email (${email}) now?`;
    return full.length <= MAX_WHY_CHARS ? full : 'Send this estimate by email on file now?';
  }
  return `Send this estimate by text (${phone}) now?`;
}

function isHandledEstimate(est) {
  return Boolean(est.sent_at || est.archived_at || est.accepted_at || est.declined_at
    || TERMINAL_HANDLED_STATUSES.has(String(est.status || '')));
}

function hasEngineEditorBlocker(est) {
  const data = parseEstimateData(est.estimate_data);
  const engine = data.estimatorEngine || {};
  if (engine.lane !== 'green' || est.estimate_group_id || est.price_locked_at) return true;
  if (isCommercialProposalEstimate(est)) return true;
  return Boolean(data.commercialProposal || engine.linkage_invalidated_at || engine.quarantined_at || engine.reprice_pending_at);
}

function draftBlockedReason(est) {
  if (!est) return 'not_found';
  if (IN_FLIGHT_STATUSES.has(String(est.status || '')) || est.scheduled_at) return 'in_flight';
  if (isHandledEstimate(est)) return 'already_handled';
  if (est.status !== 'draft' || hasEngineEditorBlocker(est)) return 'needs_editor';
  return hasPositiveTotal(est) ? null : 'no_price';
}

function parsePinArgs(args) {
  if (!args || typeof args !== 'object') return null;
  const estimateId = String(args.estimateId || '').trim().toLowerCase();
  const expectedEditVersion = String(args.expectedEditVersion || '').trim();
  const messageVersion = String(args.messageVersion || '').trim();
  const sendMethod = String(args.sendMethod || '').trim();
  const ok = UUID_RE.test(estimateId) && HEX64_RE.test(expectedEditVersion)
    && HEX64_RE.test(messageVersion) && VALID_SEND_METHODS.has(sendMethod);
  return ok ? { estimateId, expectedEditVersion, messageVersion, sendMethod } : null;
}

function draftSendButtons({ estimateId, expectedEditVersion, messageVersion, sendMethod, prompt, callSid, leadId, customerId, includeCall = true } = {}) {
  const args = parsePinArgs({ estimateId, expectedEditVersion, messageVersion, sendMethod });
  if (!args) return null;
  const items = [{ id: 'approve_send', label: APPROVE_LABEL, prompt: String(prompt || '').trim(), args }];
  if (includeCall) {
    const callItem = require('./alert-call-button').callButtons({ callSid, leadId, customerId })?.items?.find((i) => i.id === 'call');
    if (callItem) items.push(callItem);
  }
  const candidate = { kind: 'estimate_draft_send', items };
  return buttonViolations(candidate).length === 0 ? candidate : null;
}

function callCommitmentsSettled(callRow) {
  if (!isEnabled('callCommitments')) return true;
  if (!callRow || callRow.processing_token != null || !callRow.processed_at) return false;
  const isVoicemail = callRow.call_outcome === 'voicemail' || callRow.answered_by === 'voicemail';
  if (isVoicemail) return true;
  const meta = parseEstimateData(callRow.metadata);
  if (!meta.commitments_recorded_at) return false;
  if (callRow.processing_generation != null) {
    return Number(meta.commitments_recorded_generation) === Number(callRow.processing_generation);
  }
  return true;
}

async function readEstimateCommitmentsState(callLogIds) {
  const ids = [...new Set(callLogIds.filter(Boolean).map(String))];
  const state = new Map();
  if (!ids.length) return state;
  const { staleAiRowSql } = require('./call-commitments');
  const [rows, callRows] = await Promise.all([
    db('call_commitments as cc')
      .whereIn('cc.call_log_id', ids)
      .where({ 'cc.party': 'waves', 'cc.kind': 'send_estimate', 'cc.status': 'open' })
      .whereRaw(`NOT ${staleAiRowSql('cc')}`)
      .select('cc.call_log_id', 'cc.channel', 'cc.due_type', 'cc.due_at'),
    db('call_log')
      .whereIn('id', ids)
      .select('id', 'processing_token', 'processing_generation', 'processed_at', 'call_outcome', 'answered_by', 'metadata'),
  ]);
  const rowsByCall = new Map();
  for (const r of (Array.isArray(rows) ? rows : [])) {
    if (!r?.call_log_id) continue;
    const key = String(r.call_log_id);
    rowsByCall.set(key, [...(rowsByCall.get(key) || []), r]);
  }
  const callsById = new Map((Array.isArray(callRows) ? callRows : []).filter((c) => c?.id).map((c) => [String(c.id), c]));
  for (const id of ids) {
    const list = rowsByCall.get(id) || [];
    state.set(id, { rows: list, ready: callCommitmentsSettled(callsById.get(id)) });
  }
  return state;
}

const previewHasRequestedChannels = (messages, sendMethod) => Boolean(
  messages && typeof messages === 'object'
  && (sendMethod === 'both' ? (messages.sms && messages.email) : messages[sendMethod]),
);

const previewIsGrouped = (preview) => Boolean(
  preview?.groupVersions && typeof preview.groupVersions === 'object' && Object.keys(preview.groupVersions).length > 0,
);

const previewHasBlocker = (preview, sendMethod) => Boolean(
  preview?.blockReason
  || preview?.uncertainAttempt
  || preview?.satellitePalmCount != null
  || ((sendMethod === 'sms' || sendMethod === 'both') && preview?.smsBlockReason),
);

async function loadGreenDraftPlan(estId) {
  const est = await db('estimates').where({ id: estId }).first();
  if (draftBlockedReason(est) !== null) return null;
  const callId = callLogIdOf(est);
  const stateMap = await readEstimateCommitmentsState([callId]);
  const callState = callId ? stateMap.get(String(callId)) : { rows: [], ready: true };
  if (!callState?.ready) return null;
  const sendMethod = pickPreferredSendMethod(est, callState.rows);
  if (!sendMethod) return null;
  const { estimateSendPreviewForBar } = require('../routes/admin-estimates');
  const previewRes = await estimateSendPreviewForBar({ estimateId: est.id });
  const preview = previewRes?.status === 200 ? previewRes.json : null;
  const editVersion = estimateEditVersion(est);
  if (!preview || preview.editVersion !== editVersion || previewIsGrouped(preview)
    || previewHasBlocker(preview, sendMethod) || !previewHasRequestedChannels(preview.messages, sendMethod)) {
    return null;
  }
  return { estimateId: est.id, expectedEditVersion: editVersion, messageVersion: preview.messageVersion, sendMethod, prompt: buildApprovePrompt(est, sendMethod) };
}

async function buildDraftSendButtonField({ estimateId, lane, callSid, leadId, customerId, includeCall = true } = {}) {
  const estId = String(estimateId || '').trim();
  if (lane !== 'green' || !UUID_RE.test(estId)) return {};
  try {
    const plan = await loadGreenDraftPlan(estId);
    const buttons = plan ? draftSendButtons({ ...plan, callSid, leadId, customerId, includeCall }) : null;
    return buttons ? { buttons } : {};
  } catch (err) {
    logger.warn(`[estimate-draft-send-button] skipping quick-approve button for ${estId}: ${err?.code || err?.name || 'error'}`);
    return {};
  }
}

function isRowDraftStillPinned(est, args, callState) {
  if (!est || !args || !callState?.ready || draftBlockedReason(est) !== null) return false;
  return estimateEditVersion(est) === args.expectedEditVersion && pickPreferredSendMethod(est, callState.rows) === args.sendMethod;
}

function visibleIdsForRow(row, args, byId, stateMap) {
  const items = row?.metadata?.buttons?.items || [];
  const est = args ? byId.get(args.estimateId) : null;
  const callId = callLogIdOf(est);
  const callState = callId ? stateMap.get(String(callId)) : { rows: [], ready: true };
  const canApprove = Boolean(args) && isRowDraftStillPinned(est, args, callState);
  return items.filter((item) => item.id !== 'approve_send' || canApprove).map((item) => item.id);
}

async function visibleItems(rows) {
  const rowArgs = new Map();
  for (const row of rows) {
    const parsed = parsePinArgs((row?.metadata?.buttons?.items || []).find((i) => i && i.id === 'approve_send')?.args);
    if (parsed) rowArgs.set(row.id, parsed);
  }
  const estIds = [...new Set([...rowArgs.values()].map((a) => a.estimateId))];
  const estimates = estIds.length ? await db('estimates').whereIn('id', estIds).select('*') : [];
  const byId = new Map(estimates.map((e) => [String(e.id).toLowerCase(), e]));
  const stateMap = await readEstimateCommitmentsState(estimates.map(callLogIdOf));
  const result = new Map();
  for (const row of rows) result.set(row.id, visibleIdsForRow(row, rowArgs.get(row.id), byId, stateMap));
  return result;
}

function failedAndUncertainChannels(json, channels) {
  const failed = new Set(Array.isArray(json?.failedChannels) ? json.failedChannels : []);
  let hasUncertain = json?.code === 'SEND_OUTCOME_UNCERTAIN';
  for (const [ch, outcome] of Object.entries(channels)) {
    if (outcome?.uncertain === true) { hasUncertain = true; failed.add(ch); }
    if (outcome?.sent === false) failed.add(ch);
  }
  return { failedList: [...failed], hasUncertain };
}

function summarizeDeliveryOutcome(json) {
  const channels = json?.channels && typeof json.channels === 'object' ? json.channels : {};
  const sentList = Array.isArray(json?.sentChannels) && json.sentChannels.length
    ? json.sentChannels
    : Object.entries(channels).filter(([, v]) => v?.sent === true && !v?.uncertain).map(([k]) => k);
  const { failedList, hasUncertain } = failedAndUncertainChannels(json, channels);
  return { incomplete: json?.partialFailure === true || failedList.length > 0, hasUncertain, sentList, failedList };
}

function validatePinnedDraftForTap(est, args, callState) {
  const blocked = draftBlockedReason(est);
  if (blocked === 'already_handled') return { ok: false, code: 'already_handled', message: 'This estimate was already sent or closed.' };
  if (blocked === 'in_flight') return { ok: false, code: 'in_flight', message: 'This estimate is currently sending or scheduled. Wait a moment and refresh.' };
  if (blocked) return { ok: false, code: blocked, message: 'Open this estimate in the editor to review and send it.' };
  if (!callState?.ready) return { ok: false, code: 'commitments_pending', message: 'Call details are still finishing. Wait a moment or open the estimate to send it.' };
  if (estimateEditVersion(est) !== args.expectedEditVersion) return { ok: false, code: 'stale_draft', message: 'This estimate changed since the alert was raised. Open the estimate to review and send it.' };
  if (pickPreferredSendMethod(est, callState.rows) !== args.sendMethod) return { ok: false, code: 'preference_changed', message: 'Delivery preference or timing changed. Open the estimate to review and send it.' };
  return null;
}

async function markPartialDeliveryPending(rowId, claimedVersion) {
  const versionSql = NotificationService._private?.NOTIFICATION_VERSION_SQL;
  const query = db('notifications').where({ id: rowId, recipient_type: 'admin' }).whereNull('done_at');
  if (claimedVersion && versionSql) query.whereRaw(`${versionSql} = ?`, [claimedVersion]);
  await query.update({
    metadata: db.raw(
      "COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('partialDeliveryPending', true, 'partialDeliveryAt', ?::text)",
      [new Date().toISOString()],
    ),
  }).catch((err) => logger.warn(`[estimate-draft-send-button] partialDeliveryPending stamp failed: ${err?.code || err?.name || 'error'}`));
}

async function closeFencedApproval(rowId, technicianId, claimedVersion) {
  if (!claimedVersion || typeof NotificationService.markAdminDone !== 'function') {
    return { ok: true, message: 'Estimate approved and sent.', resolution: 'Approved and sent estimate' };
  }
  await NotificationService.markAdminDone([rowId], {
    by: String(technicianId || 'admin'), resolution: 'Approved and sent estimate', role: 'admin', expectedVersion: claimedVersion,
  });
  return { ok: true, closed: true, message: 'Estimate approved and sent.', resolution: 'Approved and sent estimate' };
}

function partialOrUncertainReply(sentOk, outcome) {
  if (!sentOk) {
    return { ok: false, code: 'SEND_OUTCOME_UNCERTAIN', message: 'Delivery outcome is uncertain. Check delivery records on the estimate before retrying.' };
  }
  const sentPart = outcome.sentList.length ? `Sent via ${outcome.sentList.join(', ')}` : 'Delivery incomplete';
  const failPart = outcome.failedList.length ? outcome.failedList.join(', ') : 'one channel';
  return { ok: true, keepOpen: true, message: `${sentPart}, but ${failPart} did not confirm. Open the estimate to follow up.`, resolution: 'Partial estimate send' };
}

async function formatSendResponse({ rowId, technicianId, claimedVersion }, { status, json }) {
  const outcome = summarizeDeliveryOutcome(json);
  const sentOk = status === 200 && json?.sent === true;
  if (sentOk && !outcome.incomplete) return closeFencedApproval(rowId, technicianId, claimedVersion);
  if (outcome.hasUncertain || sentOk) {
    await markPartialDeliveryPending(rowId, claimedVersion);
    return partialOrUncertainReply(sentOk, outcome);
  }
  const errMsg = typeof json?.error === 'string' ? json.error.trim() : '';
  return { ok: false, code: json?.code || 'refused', message: errMsg || 'Could not send from the alert. Open the estimate to review and send.' };
}

async function runApproveSend({ row, item, technicianId, claimedVersion }) {
  const args = parsePinArgs(item?.args);
  if (!args) return { ok: false, code: 'invalid_args', message: 'Estimate version info is missing. Open the estimate to send it.' };
  const est = await db('estimates').where({ id: args.estimateId }).first();
  const callId = callLogIdOf(est);
  const stateMap = await readEstimateCommitmentsState([callId]);
  const callState = callId ? stateMap.get(String(callId)) : { rows: [], ready: true };
  const refusal = validatePinnedDraftForTap(est, args, callState);
  if (refusal) {
    if (refusal.code === 'already_handled' && claimedVersion && typeof NotificationService.markAdminDone === 'function') {
      await NotificationService.markAdminDone([row.id], {
        by: 'alert-button', resolution: 'Estimate already sent', role: 'admin', expectedVersion: claimedVersion,
      });
    }
    return refusal;
  }
  const { sendEstimateFromBar } = require('../routes/admin-estimates');
  const sendRes = await sendEstimateFromBar({
    estimateId: est.id,
    body: { sendMethod: args.sendMethod, expectedEditVersion: args.expectedEditVersion, messageVersion: args.messageVersion, idempotencyKey: `bell-approve-${row.id}` },
  });
  return formatSendResponse({ rowId: row.id, technicianId, claimedVersion }, sendRes);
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

function existingCallArgs(meta) {
  const items = Array.isArray(meta.buttons?.items) ? meta.buttons.items : [];
  const callItem = items.find((i) => i && i.id === 'call');
  return callItem?.args || {};
}

// After recordCallCommitments finishes, attach Approve & send to an open GREEN
// held-draft alert for this call if early drafting omitted it while commitments
// were still in flight. Never reopens done alerts or overwrites existing buttons.
async function refreshOpenCallDraftAlert(conn, callLogId) {
  if (!callLogId) return false;
  const callRow = await conn('call_log').where({ id: callLogId }).first('twilio_call_sid');
  const callSid = String(callRow?.twilio_call_sid || '').trim();
  if (!callSid) return false;
  const alert = await conn('notifications')
    .where({ recipient_type: 'admin', category: 'lead' })
    .whereNull('done_at')
    .whereRaw("metadata->>'estimator_engine' = 'true'")
    .whereRaw("metadata->>'lane' = 'green'")
    .whereRaw("metadata->>'callSid' = ?", [callSid])
    .first('id', 'metadata');
  const meta = alert ? parseEstimateData(alert.metadata) : null;
  if (!meta || meta.quiet === true || meta.feed === 'activity' || meta.buttons?.kind === 'estimate_draft_send') {
    return false;
  }
  const { leadId = null, customerId = null } = existingCallArgs(meta);
  const draftField = await buildDraftSendButtonField({
    estimateId: meta.estimateId, lane: 'green', callSid, leadId, customerId, includeCall: true,
  });
  if (!draftField.buttons) return false;
  const updated = await conn('notifications')
    .where({ id: alert.id, recipient_type: 'admin' })
    .whereNull('done_at')
    .whereRaw("metadata->>'estimateId' = ?", [String(meta.estimateId)])
    .update({
      metadata: conn.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('buttons', ?::jsonb)", [JSON.stringify(draftField.buttons)]),
    });
  return updated > 0;
}

module.exports = {
  draftSendButtons,
  buildDraftSendButtonField,
  refreshOpenCallDraftAlert,
  buttonHandler,
  _private: { pickPreferredSendMethod, draftBlockedReason, hasPositiveTotal, maskPhone, maskEmail, buildApprovePrompt, summarizeDeliveryOutcome, commitmentFloorReady, callCommitmentsSettled, APPROVE_LABEL },
};
