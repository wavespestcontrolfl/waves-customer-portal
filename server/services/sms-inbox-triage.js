'use strict';

/**
 * SMS Inbox triage helpers (owner ruling 2026-12-07 "build it", Fable 5.2 advised):
 *   - Auto-marks prior inbound texts read up to the sender's screen boundary
 *     (`readBefore`) after a confirmed human SMS reply, clearing the unread bell
 *     and any manual "Keep on top" pin without hiding a text that arrived mid-send.
 *   - Persists 1-tap Done (`inbox_handled_at`, `inbox_handled_by`) and 1-tap
 *     "Keep on top" (`inbox_pinned_at`) on `conversations` without overloading
 *     `conversations.status` (used by merged unknown-contact threads).
 *   - Computes the server-side Needs-reply conversation set (capped at 14 days
 *     and fresh from ship cutoff) so automated reminders never bury unanswered texts
 *     off page 1 of the SMS inbox.
 */

const defaultDb = require('../models/db');
const { markInboundSmsRead: defaultMarkInboundSmsRead } = require('./inbound-sms-read');
const { loadPendingSmsConversations: defaultLoadPendingSmsConversations } = require('./sms-pending-conversations');
const {
  canonicalSmsLegacyLinkSql,
  canonicalSmsAddressProjectionSql,
  phoneIdentityKey,
} = require('./sms-response-policy');

const INBOX_NEEDS_REPLY_WINDOW_DAYS = 14;
// Fresh ship-time floor so pre-launch thank-yous do not flood Day 1.
const INBOX_NEEDS_REPLY_SINCE = '2026-12-08T00:00:00Z';
const VALID_TRIAGE_ACTIONS = new Set(['done', 'pin', 'unpin']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Explicit allowlist of human/manual reply sources allowed to auto-clear unread
// state on send. Automated reminders, visit-move notices, and crons are absent
// by design so a wrong guess leaves a thread visible rather than hiding a lead.
const HUMAN_CLEAR_SOURCES = new Set([
  'admin_communications_manual_sms',
  'intelligence_bar_comms_send_sms',
  'admin_draft_approve',
  'admin_draft_revise',
  'admin_dashboard_ops_inbox_reply',
  'tech_line_text',
]);

function normalizeUuid(value) {
  return UUID_RE.test(String(value || '')) ? String(value) : null;
}

function parseBoundaryDate(value, fallback) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return fallback;
}

// Clamp screen boundary <= ceiling and advance +1ms to cover sub-millisecond
// Postgres timestamptz fractions within the displayed millisecond.
function inclusiveScreenBoundary(requestedValue, ceilingDate) {
  const ceiling = parseBoundaryDate(ceilingDate, new Date());
  const requested = requestedValue ? parseBoundaryDate(requestedValue, ceiling) : ceiling;
  const clamped = requested <= ceiling ? requested : ceiling;
  return new Date(clamped.getTime() + 1);
}

function badRequest(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

function safeErrCode(err) {
  return String(err?.code || err?.name || 'unknown_error');
}

function effectiveNeedsReplyCutoff(now = new Date()) {
  const fourteenDaysAgo = new Date(now.getTime() - INBOX_NEEDS_REPLY_WINDOW_DAYS * 86400 * 1000);
  const shipFloor = new Date(INBOX_NEEDS_REPLY_SINCE);
  return fourteenDaysAgo > shipFloor ? fourteenDaysAgo : shipFloor;
}

async function resolvePeerInboundTargets(db, {
  conversationIds = [],
  phone = null,
  readBefore,
  isTechnician = false,
} = {}) {
  // Office-only triage: technicians have restricted billing/thread visibility
  // and must never auto-clear office inbox state or unread bells.
  if (isTechnician) return { messageIds: [], conversationIds: [] };

  const explicitConvIds = [...new Set((conversationIds || []).map(normalizeUuid).filter(Boolean))];
  const peerKey = phone ? phoneIdentityKey(phone) : '';
  if (!peerKey) {
    return { messageIds: [], conversationIds: explicitConvIds };
  }

  // Scope reads strictly to inbound messages whose immutable canonical peer
  // address matches the recipient (handles multi-contact customers and
  // secondary contact numbers without clearing unrelated contacts on the account).
  const legacyLink = canonicalSmsLegacyLinkSql({ messageAlias: 'm', conversationAlias: 'c' });
  const projection = canonicalSmsAddressProjectionSql({
    messageAlias: 'm', conversationAlias: 'c', customerAlias: 'cu', legacyAlias: 'legacy',
  });
  const rows = await db('messages as m')
    .join('conversations as c', 'c.id', 'm.conversation_id')
    .leftJoin('customers as cu', 'cu.id', 'c.customer_id')
    .joinRaw(`LEFT JOIN LATERAL (${legacyLink}) legacy ON true`)
    .where({ 'm.channel': 'sms', 'm.direction': 'inbound' })
    .where('m.created_at', '<=', readBefore)
    .whereRaw(`${projection.peerSql} = ?`, [peerKey])
    .select('m.id', 'm.conversation_id', 'm.is_read');

  const messageIds = rows.filter((r) => !r.is_read).map((r) => r.id).filter(Boolean);
  const convIds = [...new Set([
    ...explicitConvIds,
    ...rows.map((r) => r.conversation_id).filter(Boolean),
  ])];
  return { messageIds, conversationIds: convIds };
}

/**
 * Mark prior inbound messages read and unpin after a confirmed human SMS send.
 * Strictly gated by HUMAN_CLEAR_SOURCES so automated reminders/crons never clear.
 */
async function clearThreadAfterHumanReply(opts = {}) {
  const {
    source, conversationIds, phone, replyToCreatedAt,
    sendStartedAt, adminUserId, role, isTechnician, db, markInboundSmsRead,
  } = {
    conversationIds: [], phone: null, replyToCreatedAt: null,
    sendStartedAt: new Date(), adminUserId: null, role: 'admin', isTechnician: false,
    db: defaultDb, markInboundSmsRead: defaultMarkInboundSmsRead,
    ...opts,
  };

  if (!HUMAN_CLEAR_SOURCES.has(String(source || ''))) {
    return { cleared: false, reason: 'non_human_source', updated: 0, notificationsCleared: 0 };
  }

  const started = parseBoundaryDate(sendStartedAt, new Date());
  const readBefore = inclusiveScreenBoundary(replyToCreatedAt, started);
  const target = await resolvePeerInboundTargets(db, {
    conversationIds, phone, readBefore, isTechnician: isTechnician === true || role === 'technician',
  });
  if (!target.messageIds.length && !target.conversationIds.length) {
    return { cleared: false, reason: 'no_conversation', updated: 0, notificationsCleared: 0 };
  }

  const actorId = normalizeUuid(adminUserId);
  let readRes = { updated: 0, notificationsCleared: 0 };
  if (phone) {
    if (target.messageIds.length) {
      readRes = await markInboundSmsRead({ messageIds: target.messageIds, adminUserId: actorId, role });
    }
  } else if (target.conversationIds.length) {
    readRes = await markInboundSmsRead({
      conversationIds: target.conversationIds, readBefore, adminUserId: actorId, role,
    });
  }

  // Only clear pins that already existed when the send started so a concurrent
  // "Keep on top" tap during provider dispatch is preserved.
  if (target.conversationIds.length) {
    await db('conversations')
      .whereIn('id', target.conversationIds)
      .whereNotNull('inbox_pinned_at')
      .where('inbox_pinned_at', '<=', started)
      .update({ inbox_pinned_at: null, updated_at: new Date() });
  }

  return {
    cleared: true,
    conversationIds: target.conversationIds,
    readBefore: readBefore.toISOString(),
    updated: readRes?.updated || 0,
    notificationsCleared: readRes?.notificationsCleared || 0,
  };
}

function buildTriagePatch(action, handledBoundary, now, actorId) {
  if (action === 'done') {
    return { inbox_handled_at: handledBoundary, inbox_handled_by: actorId, inbox_pinned_at: null, updated_at: now };
  }
  if (action === 'pin') {
    return { inbox_pinned_at: now, inbox_handled_at: null, updated_at: now };
  }
  return { inbox_pinned_at: null, updated_at: now };
}

/**
 * Apply 1-tap Done, Keep on top (pin), or unpin on one or more SMS conversations.
 * Done stamps the screen boundary (never server `now` ahead of the screen) so a
 * text arriving mid-click stays newer than `inbox_handled_at` and reopens the pile.
 */
async function setConversationInboxTriage(opts = {}) {
  const {
    conversationIds, messageIds, action, readBefore, adminUserId, role, db, markInboundSmsRead,
  } = {
    conversationIds: [], messageIds: [], readBefore: null, adminUserId: null, role: 'admin',
    db: defaultDb, markInboundSmsRead: defaultMarkInboundSmsRead,
    ...opts,
  };

  if (!VALID_TRIAGE_ACTIONS.has(action)) throw badRequest('Action must be one of: done, pin, unpin');
  const ids = [...new Set((conversationIds || []).map(normalizeUuid).filter(Boolean))];
  if (!ids.length) throw badRequest('At least one valid conversationId is required');
  const msgIds = [...new Set((messageIds || []).map(normalizeUuid).filter(Boolean))];

  const now = new Date();
  const actorId = normalizeUuid(adminUserId);
  const boundary = inclusiveScreenBoundary(readBefore, now);

  // Run the retryable read update BEFORE persisting Done so a read failure
  // never leaves the thread hidden from Needs reply while still unread.
  const readScope = msgIds.length
    ? { messageIds: msgIds, adminUserId: actorId, role }
    : { conversationIds: ids, readBefore: boundary, adminUserId: actorId, role };
  const readRes = action === 'done' ? await markInboundSmsRead(readScope) : { updated: 0, notificationsCleared: 0 };

  await db('conversations')
    .whereIn('id', ids)
    .where('channel', 'sms')
    .update(buildTriagePatch(action, boundary, now, actorId));

  return {
    action,
    conversationIds: ids,
    inboxHandledAt: action === 'done' ? boundary.toISOString() : null,
    inboxHandledBy: action === 'done' ? actorId : null,
    inboxPinnedAt: action === 'pin' ? now.toISOString() : null,
    updated: readRes?.updated || 0,
    notificationsCleared: readRes?.notificationsCleared || 0,
  };
}

function isRowReopenedAfterHandled(row) {
  const handledAt = row.inbox_handled_at ? new Date(row.inbox_handled_at) : null;
  if (!handledAt) return true;
  const inboundAt = row.inbound_at ? new Date(row.inbound_at) : null;
  return Boolean(inboundAt && inboundAt > handledAt);
}

/**
 * Load conversation IDs that belong in the pinned "Needs reply" pile so the
 * inbox can fetch them independently of the newest-first paginated message log.
 */
async function loadNeedsReplyTargets({
  excludePhones = [],
  customerId = null,
  now = new Date(),
  db = defaultDb,
  loadPendingSmsConversations = defaultLoadPendingSmsConversations,
} = {}) {
  const cutoff = effectiveNeedsReplyCutoff(now);
  const pending = await loadPendingSmsConversations({ excludePhones, customerId, since: cutoff.toISOString() });
  const pendingMsgIds = pending.filter((r) => r.source === 'canonical' && r.id).map((r) => r.id);

  const pendingConvRows = pendingMsgIds.length
    ? await db('messages as m')
      .join('conversations as c', 'c.id', 'm.conversation_id')
      .whereIn('m.id', pendingMsgIds)
      .select('c.id', 'm.id as message_id', 'm.created_at as inbound_at', 'c.inbox_handled_at')
    : [];

  const activePending = pendingConvRows.filter(isRowReopenedAfterHandled);
  const activeIds = new Set(activePending.map((r) => r.id));
  const pendingMessageIds = activePending.map((r) => r.message_id).filter(Boolean);

  let pinnedQuery = db('conversations')
    .where('channel', 'sms')
    .whereNotNull('inbox_pinned_at')
    .where((b) => b.whereNull('inbox_handled_at').orWhereRaw('inbox_pinned_at > inbox_handled_at'));
  if (customerId) pinnedQuery = pinnedQuery.where('customer_id', customerId);
  const pinnedConvIds = await pinnedQuery.pluck('id');
  for (const id of pinnedConvIds) activeIds.add(id);

  return {
    conversationIds: [...activeIds],
    pendingMessageIds,
    pinnedConvIds,
  };
}

async function loadNeedsReplyConversationIds(opts = {}) {
  const { conversationIds } = await loadNeedsReplyTargets(opts);
  return conversationIds;
}

function triageFieldsForMessage(row) {
  return {
    inboxHandledAt: row.inbox_handled_at || null,
    inboxHandledBy: row.inbox_handled_by || null,
    inboxPinnedAt: row.inbox_pinned_at || null,
  };
}

async function maybeClearAfterHumanSend(opts = {}) {
  if (!opts.realProviderSend) return null;
  try {
    return await clearThreadAfterHumanReply(opts);
  } catch (err) {
    if (opts.logger) opts.logger.warn(`[admin-communications] post-reply unread clear failed (${safeErrCode(err)})`);
    return null;
  }
}

function appendUniqueRows(target, rows, seenIds) {
  for (const r of rows) {
    const key = String(r.id);
    if (seenIds.has(key)) continue;
    seenIds.add(key);
    target.push(r);
  }
}

async function loadPage1NeedsReplyPileRows({
  filtered,
  pageRows,
  isPage1PlainInbox,
  isTechnician = false,
  excludePhones = [],
  logger = null,
} = {}) {
  if (!isPage1PlainInbox || !filtered || isTechnician) return [];
  try {
    const { pendingMessageIds, pinnedConvIds } = await loadNeedsReplyTargets({ excludePhones, customerId: null });
    const loadedMsgIds = new Set(pageRows.map((r) => String(r.id)));
    const extra = [];

    const missingPendingMsgIds = pendingMessageIds.filter((id) => !loadedMsgIds.has(String(id)));
    if (missingPendingMsgIds.length) {
      const pendingRows = await filtered.clone()
        .clearOrder()
        .whereIn('messages.id', missingPendingMsgIds)
        .orderBy('messages.created_at', 'desc')
        .limit(100);
      appendUniqueRows(extra, pendingRows, loadedMsgIds);
    }

    const loadedConvIds = new Set([...pageRows, ...extra].map((r) => String(r.conversation_id)));
    const missingPinnedConvIds = pinnedConvIds.filter((id) => !loadedConvIds.has(String(id)));
    if (missingPinnedConvIds.length) {
      const pinnedRows = await filtered.clone()
        .clearOrder()
        .distinctOn('messages.conversation_id')
        .whereIn('messages.conversation_id', missingPinnedConvIds)
        .orderBy('messages.conversation_id', 'asc')
        .orderBy('messages.created_at', 'desc')
        .orderBy('messages.id', 'desc')
        .limit(100);
      appendUniqueRows(extra, pinnedRows, loadedMsgIds);
    }

    return extra;
  } catch (err) {
    if (logger) logger.warn(`[admin-communications] needs-reply pile load failed (${safeErrCode(err)})`);
    return [];
  }
}

module.exports = {
  INBOX_NEEDS_REPLY_WINDOW_DAYS,
  INBOX_NEEDS_REPLY_SINCE,
  HUMAN_CLEAR_SOURCES,
  effectiveNeedsReplyCutoff,
  clearThreadAfterHumanReply,
  setConversationInboxTriage,
  loadNeedsReplyConversationIds,
  triageFieldsForMessage,
  maybeClearAfterHumanSend,
  loadPage1NeedsReplyPileRows,
};
