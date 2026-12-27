'use strict';

// Automatic rich cross-channel SMS drafting for inbound new leads on eligible
// Waves lines (hub/main/office/GBP/ad) behind dark GATE_SMS_RICH_LEAD_DRAFTS.
// NEVER auto-sends: reserves daily capacity atomically before calling the LLM
// and publishes at most one pending_review agent_decisions row per lead phone.

const db = require('../models/db');
const logger = require('./logger');
const TWILIO_NUMBERS = require('../config/twilio-numbers');
const { KNOWN_CALLER_PHONE_COLS } = require('../utils/known-caller-phone');
const { phoneMatchDigits, phoneIdentityKey } = require('../utils/phone');
const { isRecruitingPhone, excludeRecruitingSmsLog } = require('../utils/recruiting-thread-scope');
const { etDateString, parseETDateTime } = require('../utils/datetime-et');
const { loadSuppressionState, checkSuppression } = require('./messaging/validators/suppression');
const { buildRichSmsContext, classifyActiveLine } = require('./sms-rich-context');
const { draftRichSmsReply } = require('./sms-rich-drafter');
const { lockSuggestThread, supersedeStaleDecision, threadHasLiveAnswer } = require('./sms-suggest-mode');

const WORKFLOW = 'sms_rich_lead_draft';
const AGENT_NAME = 'sms_rich_lead_drafter';
const DECISION_VERSION = 'v1';
const PROMPT_VERSION = 'sms_rich_lead_v1';
const CAP_LOCK_NS = 'sms-rich-lead-cap';
const DEFAULT_DEBOUNCE_MS = 90_000;
const DEFAULT_DAILY_CAP = 25;
const DEFAULT_PHONE_DAILY_CAP = 3;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const pendingTimers = new Map();

// Read GATE_SMS_RICH_LEAD_DRAFTS at call time (strict 'true', dark by default;
// mirrors feature-gates.js smsRichLeadDraftsLive() without requiring test mocks of feature-gates).
function isLeadDraftsGateLive() {
  return String(process.env.GATE_SMS_RICH_LEAD_DRAFTS || '').trim().toLowerCase() === 'true';
}
function isEligibleLeadLine(lineNumber) {
  return Boolean(lineNumber) && !TWILIO_NUMBERS.isTechLine(lineNumber) && classifyActiveLine(lineNumber).eligible === true;
}
function readPositiveInt(envVal, fallback, min, max) {
  const n = Number(envVal);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : fallback;
}
function exactPhoneSql(col, n, isIntl) {
  const prefix = isIntl ? `LTRIM(COALESCE(${col}, '')) LIKE '+%'` : `NOT (LTRIM(COALESCE(${col}, '')) LIKE '+%' AND LTRIM(COALESCE(${col}, '')) NOT LIKE '+1%')`;
  return `(${prefix} AND REGEXP_REPLACE(COALESCE(${col}, ''), '[^0-9]', '', 'g') IN (${Array(n).fill('?').join(', ')}))`;
}
function parseSnapshot(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw) || {}; } catch { return {}; }
}
// Anchors daily spend caps at Eastern midnight (DST-aware: EST -05:00 / EDT -04:00).
function etDayStartUtc(now = new Date()) {
  const day = etDateString(now);
  return parseETDateTime(`${day}T00:00`) || new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}
async function isLeadPhoneOptedOut(rawPhone, dbi = db) {
  const state = await loadSuppressionState({ to: rawPhone }, {}, dbi);
  if (state.suppressionLoaded !== true) return true;
  return !(await checkSuppression({ channel: 'sms', to: rawPhone }, null, state)).ok;
}
async function hasActiveCustomerForPhone(dbi, rawPhone) {
  const variants = phoneMatchDigits(rawPhone);
  const key = phoneIdentityKey(rawPhone);
  if (!variants.length || !key) return true;
  const isIntl = key.startsWith('+');
  const slotMatch = KNOWN_CALLER_PHONE_COLS.map((col) => exactPhoneSql(col, variants.length, isIntl)).join(' OR ');
  const row = await dbi('customers').whereNull('deleted_at').where({ active: true })
    .whereRaw(`(${slotMatch})`, KNOWN_CALLER_PHONE_COLS.flatMap(() => variants)).first('id');
  return Boolean(row && row.id);
}
// Counts ALL workflow attempts since ET midnight (pending_review, drafting, withheld, accepted, superseded).
async function countTodayLeadDraftAttempts(dbi, phoneKey, clock) {
  const rows = await dbi('agent_decisions').where({ workflow: WORKFLOW })
    .where('created_at', '>=', etDayStartUtc(clock)).select(dbi.raw("input_snapshot->>'phone_key' as phone_key"));
  return { total: rows.length, forPhone: rows.filter((r) => String(r.phone_key || '') === phoneKey).length };
}

async function readFreshAnchor(dbi, { smsLogId, fromPhone }) {
  const anchor = await dbi('sms_log').where({ id: smsLogId }).first('id', 'created_at');
  if (!anchor || !anchor.created_at) return null;
  const variants = phoneMatchDigits(fromPhone);
  const isIntl = phoneIdentityKey(fromPhone).startsWith('+');
  const newerIn = await excludeRecruitingSmsLog(dbi('sms_log'), 'message_type').where({ direction: 'inbound' })
    .whereRaw(exactPhoneSql('from_phone', variants.length, isIntl), variants)
    .where('created_at', '>', anchor.created_at).whereNot('id', smsLogId).first('id');
  if (newerIn) return null;
  const { HUMAN_REPLY_TYPES, SENT_STATUSES } = require('./sms-suggest-mode');
  const humanOut = await dbi('sms_log').where({ direction: 'outbound' })
    .whereIn('message_type', HUMAN_REPLY_TYPES)
    .whereIn('status', [...SENT_STATUSES, 'queued', 'scheduled', 'sending'])
    .whereRaw(exactPhoneSql('to_phone', variants.length, isIntl), variants)
    .where('created_at', '>', anchor.created_at).first('id');
  return humanOut ? null : anchor;
}

// Supersedes pending lead drafts whose inbound anchor is <= cutoff (or strictly older when strict=true).
async function supersedeOlderPendingLeadDrafts(trx, { phoneKey, anchorCreatedAt = null, strict = false, excludeDecisionId = null, note }) {
  const pending = await trx('agent_decisions as ad')
    .leftJoin('sms_log as s', 'ad.sms_log_id', 's.id')
    .where({ 'ad.workflow': WORKFLOW, 'ad.status': 'pending_review' })
    .whereRaw("ad.input_snapshot->>'phone_key' = ?", [phoneKey])
    .select('ad.id', 's.created_at as inbound_at');
  const cutoffMs = anchorCreatedAt ? new Date(anchorCreatedAt).getTime() : null;
  const targets = pending.filter((row) => {
    if (excludeDecisionId && String(row.id) === String(excludeDecisionId)) return false;
    if (!Number.isFinite(cutoffMs)) return true;
    const rowMs = row.inbound_at ? new Date(row.inbound_at).getTime() : 0;
    return strict ? rowMs < cutoffMs : rowMs <= cutoffMs;
  });
  if (!targets.length) return 0;
  return trx('agent_decisions').whereIn('id', targets.map((r) => r.id)).where({ status: 'pending_review' })
    .update({ status: 'superseded', correction_note: note, updated_at: new Date() });
}
function isInboundEligibleForRichLeadDraft(ctx) {
  if (!isLeadDraftsGateLive()) return false;
  if (!ctx || ctx.customer || ctx.staffSender || ctx.smsReaction || ctx.courtesyOnly || ctx.isAiNumber) return false;
  if (!String(ctx.Body || '').trim() || !ctx.smsLogEntry?.id || !phoneIdentityKey(ctx.From)) return false;
  return isEligibleLeadLine(ctx.To);
}
function buildReasoningSummary(result) {
  const parts = [];
  if (result.mismatchWarning) parts.push(result.mismatchWarning);
  for (const note of (result.ownerContext || []).slice(0, 3)) parts.push(note);
  return parts.join(' | ').slice(0, 300) || 'Rich cross-channel lead draft ready for review.';
}
function buildSnapshotJson({ phoneKey, ctx, result, leadUuid }) {
  const mismatch = result ? (result.mismatchWarning || null) : null;
  return JSON.stringify({
    phone_key: phoneKey, from_number: ctx.activeLine.number, line_label: ctx.activeLine.label, lead_id: leadUuid,
    sources_used: result ? (result.sourcesUsed || []) : [],
    owner_context: result ? (result.ownerContext || []) : (ctx.ownerContext || []),
    mismatch_warning: mismatch,
    comms_lint: mismatch ? [{ rule: 'service_mismatch', reason: mismatch }] : [],
    suggested_actions: result && Array.isArray(result.suggestedActions) ? result.suggestedActions : [],
    sms: { body: ctx.inboundText || '' },
  });
}
async function checkLeadEligibilityGuards({ from, to, dbi, deps }) {
  if (!isLeadDraftsGateLive()) return 'gate_off';
  if (!isEligibleLeadLine(to)) return 'line_ineligible';
  const optOutCheck = deps.isOptedOut || isLeadPhoneOptedOut;
  const recruitingCheck = deps.isRecruitingPhone || isRecruitingPhone;
  try {
    if (await optOutCheck(from, dbi)) return 'opted_out';
    if (await recruitingCheck(from, dbi)) return 'recruiting';
  } catch { return 'guard_error'; }
  return null;
}

async function reserveLeadDraftAttempt({ dbi, from, smsLogId, phoneKey, ctx, clock, dailyCap, phoneCap }) {
  const etDay = etDateString(clock);
  const lockKey = phoneKey.replace(/\D/g, '').slice(-10) || phoneKey;
  const idempotencyKey = `${WORKFLOW}:${smsLogId}`;
  const leadUuid = ctx.primaryLeadId && UUID_RE.test(String(ctx.primaryLeadId)) ? String(ctx.primaryLeadId) : null;
  return dbi.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', [CAP_LOCK_NS, etDay]);
    await lockSuggestThread(trx, lockKey);
    if (!isLeadDraftsGateLive()) return { reserved: false, reason: 'gate_off' };
    if (await hasActiveCustomerForPhone(trx, from)) {
      await supersedeOlderPendingLeadDrafts(trx, { phoneKey, note: 'Lead converted to customer.' });
      return { reserved: false, reason: 'converted_customer' };
    }
    const existing = await trx('agent_decisions').where({ idempotency_key: idempotencyKey }).first('id');
    if (existing) return { reserved: false, reason: 'already_attempted' };
    const anchor = await readFreshAnchor(trx, { smsLogId, fromPhone: from });
    if (!anchor) return { reserved: false, reason: 'stale_or_answered' };
    const counts = await countTodayLeadDraftAttempts(trx, phoneKey, clock);
    if (counts.total >= dailyCap) return { reserved: false, reason: 'daily_cap' };
    if (counts.forPhone >= phoneCap) return { reserved: false, reason: 'phone_daily_cap' };
    const [row] = await trx('agent_decisions').insert({
      workflow: WORKFLOW, agent_name: AGENT_NAME, decision_version: DECISION_VERSION,
      mode: 'suggest', status: 'drafting', entity_type: 'sms_log',
      entity_id: UUID_RE.test(String(smsLogId)) ? String(smsLogId) : null,
      customer_id: null, lead_id: leadUuid, source_channel: 'sms', sms_log_id: smsLogId,
      detected_intent: 'LEAD_INBOUND', suggested_message: null, prompt_version: PROMPT_VERSION,
      idempotency_key: idempotencyKey, input_snapshot: buildSnapshotJson({ phoneKey, ctx, result: null, leadUuid }),
    }).returning('id');
    return { reserved: true, decisionId: row?.id || row, anchorCreatedAt: anchor.created_at, leadUuid };
  });
}

// Lead drafts have customer_id=null so dollar-bearing replies would fail the
// send-time billing guard; withhold those for manual quote/link handling.
function isPublishableLeadDraftResult(result) {
  return Boolean(result && !result.sensitiveHold && result.ok && result.draft && !/\$\s*\d/.test(String(result.draft)));
}
function buildWithholdDiagnostics(result) {
  if (!result) return { reason: 'dispatch_error', flags: ['dispatch_error'], note: 'Draft withheld (dispatch_error) — reply manually.' };
  if (result.sensitiveHold) {
    const cat = String(result.holdCategory || 'sensitive').trim();
    return { reason: 'sensitive_hold', flags: [`sensitive_hold:${cat}`], note: `Draft withheld (sensitive_hold:${cat}) — reply manually.` };
  }
  if (Array.isArray(result.violations) && result.violations.length) {
    const flags = result.violations.map((v) => String(v)).slice(0, 6);
    return { reason: 'draft_held', flags, note: `Draft withheld (${flags.join(', ')}) — reply manually.` };
  }
  if (result.ok && result.draft && /\$\s*\d/.test(String(result.draft))) {
    return { reason: 'draft_held', flags: ['lead_dollar_amount'], note: 'Draft withheld (lead_dollar_amount) — reply manually.' };
  }
  return { reason: 'draft_held', flags: ['unpublishable_draft'], note: 'Newer inbound held or unpublishable — reply manually.' };
}
async function withholdReservedLeadDraft(trx, { decisionId, phoneKey, anchorCreatedAt, note, diagnostics = null, ctx = null, result = null, leadUuid = null }) {
  const patch = { status: 'withheld', correction_note: note, updated_at: new Date() };
  if (diagnostics && Array.isArray(diagnostics.flags) && diagnostics.flags.length) {
    patch.safety_flags = JSON.stringify(diagnostics.flags);
  }
  if (result && result.model) patch.model = result.model;
  if (ctx && result) patch.input_snapshot = buildSnapshotJson({ phoneKey, ctx, result, leadUuid });
  await trx('agent_decisions').where({ id: decisionId, status: 'drafting' }).update(patch);
  await supersedeOlderPendingLeadDrafts(trx, { phoneKey, anchorCreatedAt, strict: false, excludeDecisionId: decisionId, note });
}

async function finalizeLeadDraftAttempt({ dbi, decisionId, anchorCreatedAt, leadUuid, from, smsLogId, phoneKey, ctx, result }) {
  const lockKey = phoneKey.replace(/\D/g, '').slice(-10) || phoneKey;
  return dbi.transaction(async (trx) => {
    await lockSuggestThread(trx, lockKey);
    if (!isLeadDraftsGateLive()) {
      await withholdReservedLeadDraft(trx, { decisionId, phoneKey, anchorCreatedAt, note: 'Gate switched off before publish.' });
      return { published: false, reason: 'gate_off' };
    }
    if (!isPublishableLeadDraftResult(result)) {
      const diagnostics = buildWithholdDiagnostics(result);
      await withholdReservedLeadDraft(trx, { decisionId, phoneKey, anchorCreatedAt, note: diagnostics.note, diagnostics, ctx, result, leadUuid });
      return { published: false, reason: diagnostics.reason };
    }
    if (await hasActiveCustomerForPhone(trx, from)) {
      await withholdReservedLeadDraft(trx, { decisionId, phoneKey, anchorCreatedAt, note: 'Lead converted to customer.' });
      return { published: false, reason: 'converted_customer' };
    }
    if (!(await readFreshAnchor(trx, { smsLogId, fromPhone: from }))) {
      await trx('agent_decisions').where({ id: decisionId, status: 'drafting' }).update({ status: 'superseded', correction_note: 'Thread answered or moved on before draft finished.', updated_at: new Date() });
      return { published: false, reason: 'stale_or_answered' };
    }
    await supersedeOlderPendingLeadDrafts(trx, { phoneKey, anchorCreatedAt, strict: true, excludeDecisionId: decisionId, note: 'Replaced by rich lead draft for a newer inbound message.' });
    await trx('agent_decisions').where({ id: decisionId, status: 'drafting' }).update({
      status: 'pending_review', suggested_message: result.draft, reasoning_summary: buildReasoningSummary(result),
      model: result.model || null, input_snapshot: buildSnapshotJson({ phoneKey, ctx, result, leadUuid }), updated_at: new Date(),
    });
    return { published: true, decisionId };
  });
}

function isEligibleLeadContext(ctx) {
  return Boolean(ctx && !ctx.blocked && !ctx.ambiguousSharedPhone && ctx.identity && ctx.identity.status === 'lead');
}
function invokeLeadDrafter(ctx, deps) {
  const draftFn = deps.draftRichSmsReply || draftRichSmsReply;
  const opts = { laneId: 'sms_rich_lead_draft', leadAutoDraft: true };
  if (deps.dispatchWithFallback) opts.dispatchWithFallback = deps.dispatchWithFallback;
  return draftFn(ctx, opts);
}

async function runRichLeadDraftForInbound({ from, to, smsLogId, body, db: dbi = db, now, deps = {} }) {
  const phoneKey = phoneIdentityKey(from);
  if (!phoneKey || !smsLogId) return { published: false, reason: 'invalid_input' };
  const guardReason = await checkLeadEligibilityGuards({ from, to, dbi, deps });
  if (guardReason) return { published: false, reason: guardReason };
  const clock = now || new Date();
  const buildCtx = deps.buildRichSmsContext || buildRichSmsContext;
  const ctx = await buildCtx({ phone: from, fromNumber: to, messageId: smsLogId, lastMessage: body, db: dbi, now: clock });
  if (!isEligibleLeadContext(ctx)) return { published: false, reason: (ctx && ctx.code) || 'not_lead' };
  const dailyCap = readPositiveInt(process.env.SMS_RICH_LEAD_DAILY_CAP, DEFAULT_DAILY_CAP, 1, 200);
  const phoneCap = readPositiveInt(process.env.SMS_RICH_LEAD_PHONE_DAILY_CAP, DEFAULT_PHONE_DAILY_CAP, 1, 20);
  const slot = await reserveLeadDraftAttempt({ dbi, from, smsLogId, phoneKey, ctx, clock, dailyCap, phoneCap });
  if (!slot.reserved) return { published: false, reason: slot.reason };
  let result = null;
  try {
    result = await invokeLeadDrafter(ctx, deps);
  } catch (err) {
    logger.warn(`[sms-rich-lead-drafter] model dispatch threw (${err.code || err.name || 'error'})`);
  }
  return finalizeLeadDraftAttempt({ dbi, decisionId: slot.decisionId, anchorCreatedAt: slot.anchorCreatedAt, leadUuid: slot.leadUuid, from, smsLogId, phoneKey, ctx, result });
}

function maybeScheduleRichLeadDraft(ctx, deps = {}) {
  if (!isInboundEligibleForRichLeadDraft(ctx)) return false;
  const phoneKey = phoneIdentityKey(ctx.From);
  const lineKey = phoneIdentityKey(ctx.To) || 'main';
  const timerKey = `${phoneKey}|${lineKey}`;
  const incomingMs = ctx.smsLogEntry.created_at ? new Date(ctx.smsLogEntry.created_at).getTime() : Date.now();
  const prev = pendingTimers.get(timerKey);
  if (prev) {
    if (Number.isFinite(incomingMs) && Number.isFinite(prev.createdAtMs) && incomingMs < prev.createdAtMs) return false;
    clearTimeout(prev.handle);
  }
  const debounceMs = readPositiveInt(process.env.SMS_RICH_LEAD_DEBOUNCE_MS, DEFAULT_DEBOUNCE_MS, 0, 300_000);
  const payload = { from: ctx.From, to: ctx.To, smsLogId: ctx.smsLogEntry.id, body: String(ctx.Body || ''), deps };
  const handle = setTimeout(() => {
    pendingTimers.delete(timerKey);
    runRichLeadDraftForInbound(payload).catch((err) => {
      logger.warn(`[sms-rich-lead-drafter] run failed (${err.code || err.name || 'error'})`);
    });
  }, debounceMs);
  if (handle.unref) handle.unref();
  pendingTimers.set(timerKey, { handle, createdAtMs: Number.isFinite(incomingMs) ? incomingMs : Date.now() });
  return true;
}

function clearPendingLeadDraftTimers() {
  for (const entry of pendingTimers.values()) clearTimeout(entry.handle);
  pendingTimers.clear();
}
function excludeGatedRichLeadDrafts(query, alias = 'ad', forceExclude = false) {
  if (!forceExclude && isLeadDraftsGateLive()) return query;
  if (!/^[a-z_][a-z0-9_]*$/i.test(alias)) throw new Error('excludeGatedRichLeadDrafts: bad alias');
  return query.whereRaw(`${alias}.workflow <> ?`, [WORKFLOW]);
}
async function resolveOutboundSenderForCheck(fromNumber, resolveSender) {
  if (fromNumber) return fromNumber;
  return resolveSender ? resolveSender(null) : TWILIO_NUMBERS.getOutboundNumber();
}
function extractAnchorEndpoints(row) {
  const snap = parseSnapshot(row && row.input_snapshot);
  return {
    leadPhone: (row && (row.sms_from_phone || row.from_phone)) || snap.phone_key || '',
    anchorLine: (row && (row.sms_to_phone || row.to_phone)) || snap.from_number || '',
  };
}
function anchorMatchesRecipient(to, leadPhone, anchorLine) {
  const toKey = phoneIdentityKey(to);
  const anchorKey = phoneIdentityKey(leadPhone);
  return Boolean(toKey && anchorKey && toKey === anchorKey && isEligibleLeadLine(anchorLine));
}
async function senderAndOptOutPass(to, anchorLine, fromNumber, resolveSender, dbi, deps) {
  const optOutCheck = (deps && deps.isOptedOut) || isLeadPhoneOptedOut;
  const recruitingCheck = (deps && deps.isRecruitingPhone) || isRecruitingPhone;
  try {
    const actualFrom = await resolveOutboundSenderForCheck(fromNumber, resolveSender);
    if (phoneIdentityKey(actualFrom || '') !== phoneIdentityKey(anchorLine)) return false;
    if (await optOutCheck(to, dbi)) return false;
    return !(await recruitingCheck(to, dbi));
  } catch { return false; }
}

async function verifyLeadDecisionForSend({ decision, to, trustedCustomerId, fromNumber = null, resolveSender = null, dbi = db, deps = {} }) {
  if (!isLeadDraftsGateLive() || !decision || trustedCustomerId || decision.customer_id != null) return false;
  const { leadPhone, anchorLine } = extractAnchorEndpoints(decision);
  if (!anchorMatchesRecipient(to, leadPhone, anchorLine)) return false;
  if (!(await senderAndOptOutPass(to, anchorLine, fromNumber, resolveSender, dbi, deps))) return false;
  if (await hasActiveCustomerForPhone(dbi, to)) {
    await supersedeStaleDecision({ decisionId: decision.id, note: 'Lead converted to customer — rich lead draft superseded.', dbi });
    return false;
  }
  return true;
}

async function queuedSmsMatchesAnchor(dbi, queuedSmsLogId, leadPhone, anchorLine) {
  if (!queuedSmsLogId) return true;
  const queued = await dbi('sms_log').where({ id: queuedSmsLogId }).first('from_phone', 'to_phone');
  if (!queued) return false;
  return phoneIdentityKey(queued.to_phone || '') === phoneIdentityKey(leadPhone)
    && phoneIdentityKey(queued.from_phone || '') === phoneIdentityKey(anchorLine);
}

async function leadContactBlockedAtFire(leadPhone, dbi, deps) {
  const optOutCheck = (deps && deps.isOptedOut) || isLeadPhoneOptedOut;
  const recruitingCheck = (deps && deps.isRecruitingPhone) || isRecruitingPhone;
  if (await optOutCheck(leadPhone, dbi)) return true;
  if (await recruitingCheck(leadPhone, dbi)) return true;
  return hasActiveCustomerForPhone(dbi, leadPhone);
}

// Fire-time revalidation for scheduled SMS backed by a rich lead draft: blocks
// and retires if the gate rolled back, anchor vanished, lead converted/recruiting/opted-out,
// or the queued row's sender/recipient no longer matches the anchor thread.
async function isRichLeadDecisionUnusableAtFire({ row, queuedSmsLogId = null, dbi = db, deps = {} }) {
  if (!row || row.workflow !== WORKFLOW) return false;
  if (!isLeadDraftsGateLive() || !row.sms_log_id || !row.inbound_at) return true;
  const { leadPhone, anchorLine } = extractAnchorEndpoints(row);
  if (!phoneIdentityKey(leadPhone) || !isEligibleLeadLine(anchorLine)) return true;
  try {
    if (await leadContactBlockedAtFire(leadPhone, dbi, deps)) return true;
    return !(await queuedSmsMatchesAnchor(dbi, queuedSmsLogId, leadPhone, anchorLine));
  } catch {
    return true;
  }
}

async function filterConvertedLeadDraft(row, { phone, customerId, dbi = db } = {}) {
  if (!row || row.workflow !== WORKFLOW) return row;
  if (!isLeadDraftsGateLive()) return null;
  const snap = parseSnapshot(row.input_snapshot);
  const phoneKey = phone ? phoneIdentityKey(phone) : '';
  if (phoneKey && snap.phone_key && phoneKey !== snap.phone_key) return null;
  if (customerId || (phone && await hasActiveCustomerForPhone(dbi, phone))) {
    await supersedeStaleDecision({ decisionId: row.id, note: 'Lead converted to customer — rich lead draft superseded.', dbi });
    return null;
  }
  return row;
}

function suppressOverlappingEstimateClarify(pendingDrafts, activeDraft) {
  if (!Array.isArray(pendingDrafts) || !activeDraft || activeDraft.workflow !== WORKFLOW) return pendingDrafts || [];
  return pendingDrafts.filter((d) => !d || d.intent !== 'estimate_clarify');
}

function extractDraftSnapshotExtras(input) {
  const safe = input || {};
  const extras = {};
  if (Array.isArray(safe.owner_context)) extras.ownerContext = safe.owner_context;
  if (safe.mismatch_warning) extras.mismatchWarning = safe.mismatch_warning;
  if (Array.isArray(safe.suggested_actions)) extras.suggestedActions = safe.suggested_actions;
  return {
    scenarioLabel: (safe.reply_training_hint && safe.reply_training_hint.scenarioLabel) || null,
    inboundMessage: (safe.sms && safe.sms.body) || null,
    lintFailures: Array.isArray(safe.comms_lint) ? safe.comms_lint : [],
    intendedActions: Array.isArray(safe.intended_actions) ? safe.intended_actions : [],
    ...extras,
  };
}

function formatAgentDraftRow(row, parseJson) {
  const input = parseJson ? parseJson(row.input_snapshot, {}) : parseSnapshot(row.input_snapshot);
  return {
    decisionId: row.id, workflow: row.workflow, detectedIntent: row.detected_intent,
    confidence: row.confidence == null ? null : Number(row.confidence),
    confidenceLabel: row.confidence_label || null, suggestedMessage: row.suggested_message,
    reasoningSummary: row.reasoning_summary || null,
    ...extractDraftSnapshotExtras(input),
    createdAt: row.created_at,
  };
}

async function resolveVisibleAgentDraft({ row, phone, customerId, pendingDrafts, parseJson, dbi = db }) {
  const visible = await filterConvertedLeadDraft(row, { phone, customerId, dbi });
  if (!visible) return { draft: null, pendingDrafts };
  // A card is for the customer's latest unanswered text. A staff reply or a newer text ends it here, for every
  // drafting lane; the row itself stays pending because reply training still pairs it with the staff reply.
  if (visible.sms_log_id && await threadHasLiveAnswer(dbi, {
    threadLast10: String(visible.inbound_from_phone || '').replace(/\D/g, '').slice(-10) || null,
    customerId: visible.customer_id, inboundSmsLogId: visible.sms_log_id,
  })) return { draft: null, pendingDrafts };
  const draft = formatAgentDraftRow(visible, parseJson);
  return { draft, pendingDrafts: suppressOverlappingEstimateClarify(pendingDrafts, draft) };
}

module.exports = {
  WORKFLOW, etDayStartUtc, isLeadPhoneOptedOut, isInboundEligibleForRichLeadDraft,
  maybeScheduleRichLeadDraft, runRichLeadDraftForInbound, clearPendingLeadDraftTimers,
  excludeGatedRichLeadDrafts, verifyLeadDecisionForSend, isRichLeadDecisionUnusableAtFire,
  filterConvertedLeadDraft, suppressOverlappingEstimateClarify, resolveVisibleAgentDraft,
  hasActiveCustomerForPhone,
};
