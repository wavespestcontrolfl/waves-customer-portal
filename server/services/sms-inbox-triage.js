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
const { isAfterDone, loadPendingSmsConversations: defaultLoadPendingSmsConversations } = require('./sms-pending-conversations');
const { phoneIdentityKey } = require('../utils/phone');
const {
  phoneIdentitySql,
  canonicalSmsLegacyLinkSql,
  canonicalSmsAddressProjectionSql,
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
  standaloneOnly = false,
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
  const q = db('messages as m')
    .join('conversations as c', 'c.id', 'm.conversation_id')
    .leftJoin('customers as cu', 'cu.id', 'c.customer_id')
    .joinRaw(`LEFT JOIN LATERAL (${legacyLink}) legacy ON true`)
    .where({ 'm.channel': 'sms', 'm.direction': 'inbound' })
    .where('m.created_at', '<=', readBefore)
    .whereRaw(`${projection.peerSql} = ?`, [peerKey]);
  if (standaloneOnly) {
    q.whereNull('c.customer_id')
      .whereRaw("(COALESCE(c.metadata->>'standalone_contact', 'false') = 'true' OR COALESCE(m.metadata->>'standalone_contact', 'false') = 'true' OR COALESCE(m.metadata->>'onsite_contact', 'false') = 'true')");
  }
  const rows = await q.select('m.id', 'm.conversation_id', 'm.is_read');

  const messageIds = rows.filter((r) => !r.is_read).map((r) => r.id).filter(Boolean);
  const convIds = [...new Set([
    ...explicitConvIds,
    ...rows.map((r) => r.conversation_id).filter(Boolean),
  ])];
  // Every text of this person, read or not: a shared thread also holds other people's.
  return { messageIds, conversationIds: convIds, peerMessageIds: rows.map((r) => r.id) };
}

async function resolvePinnedConversationIdsForPeer(db, peerKey, started, standaloneOnly = false) {
  if (!peerKey) return [];
  const contactKeySql = phoneIdentitySql('c.contact_phone');
  const customerKeySql = phoneIdentitySql('cu.phone');
  const q = db('conversations as c')
    .leftJoin('customers as cu', 'cu.id', 'c.customer_id')
    .where('c.channel', 'sms');
  if (standaloneOnly) q.whereNull('c.customer_id').whereRaw("COALESCE(c.metadata->>'standalone_contact', 'false') = 'true'");
  const rows = await q
    .where((b) => {
      b.where((peer) => {
        peer.whereRaw("jsonb_typeof(c.metadata->'inbox_peer_triage'->?) = 'object'", [peerKey])
          .whereRaw("NULLIF(c.metadata->'inbox_peer_triage'->?->>'pinnedAt', '') IS NOT NULL", [peerKey])
          .whereRaw("(c.metadata->'inbox_peer_triage'->?->>'pinnedAt')::timestamptz <= ?", [peerKey, started]);
      }).orWhere((conv) => {
        conv.whereNotNull('c.inbox_pinned_at')
          .where('c.inbox_pinned_at', '<=', started)
          .where((match) => {
            match.whereRaw(`${contactKeySql} = ?`, [peerKey])
              .orWhereRaw(`${customerKeySql} = ?`, [peerKey]);
          });
      });
    })
    .pluck('c.id');
  return (rows || []).filter(Boolean);
}

async function clearPinsBefore(db, convIds, peerKey, started) {
  if (!convIds.length) return;
  await db('conversations')
    .whereIn('id', convIds)
    .whereNotNull('inbox_pinned_at')
    .where('inbox_pinned_at', '<=', started)
    .update({ inbox_pinned_at: null, updated_at: new Date() });
  if (peerKey) await clearPeerPinBefore(db, convIds, peerKey, started);
}

async function markInboundForHumanReply({ phone, target, targetConvIds, readBefore, actorId, role, markInboundSmsRead }) {
  if (phone) {
    if (!target.messageIds.length) return { updated: 0, notificationsCleared: 0 };
    return markInboundSmsRead({ messageIds: target.messageIds, adminUserId: actorId, role });
  }
  if (!targetConvIds.length) return { updated: 0, notificationsCleared: 0 };
  return markInboundSmsRead({ conversationIds: targetConvIds, readBefore, adminUserId: actorId, role });
}

/**
 * Mark prior inbound messages read and unpin after a confirmed human SMS send.
 * Strictly gated by HUMAN_CLEAR_SOURCES so automated reminders/crons never clear.
 */
async function clearThreadAfterHumanReply(opts = {}) {
  const cfg = {
    conversationIds: [], phone: null, replyToCreatedAt: null,
    sendStartedAt: new Date(), adminUserId: null, role: 'admin', isTechnician: false,
    db: defaultDb, markInboundSmsRead: defaultMarkInboundSmsRead, limitTarget: (_db, target) => target,
    ...opts,
  };
  if (!HUMAN_CLEAR_SOURCES.has(String(cfg.source || ''))) {
    return { cleared: false, reason: 'non_human_source', updated: 0, notificationsCleared: 0 };
  }

  const isTech = cfg.isTechnician === true || cfg.role === 'technician';
  const started = parseBoundaryDate(cfg.sendStartedAt, new Date());
  const readBefore = inclusiveScreenBoundary(cfg.replyToCreatedAt, started);
  const target = await cfg.limitTarget(cfg.db, await resolvePeerInboundTargets(cfg.db, {
    conversationIds: cfg.conversationIds, phone: cfg.phone, readBefore, isTechnician: isTech, standaloneOnly: cfg.standaloneOnly === true,
  }));
  const peerKey = cfg.phone ? phoneIdentityKey(cfg.phone) : '';
  const pinnedConvIds = (!isTech && peerKey)
    ? await resolvePinnedConversationIdsForPeer(cfg.db, peerKey, started, cfg.standaloneOnly === true)
    : [];
  const targetConvIds = [...new Set([...target.conversationIds, ...pinnedConvIds])];
  if (!target.messageIds.length && !targetConvIds.length) {
    return { cleared: false, reason: 'no_conversation', updated: 0, notificationsCleared: 0 };
  }

  const actorId = normalizeUuid(cfg.adminUserId);
  const readRes = await markInboundForHumanReply({
    phone: cfg.phone, target, targetConvIds, readBefore, actorId, role: cfg.role, markInboundSmsRead: cfg.markInboundSmsRead,
  });
  await clearPinsBefore(cfg.db, target.keepPin ? [] : targetConvIds, peerKey, started);

  return {
    cleared: true,
    conversationIds: targetConvIds,
    readBefore: readBefore.toISOString(),
    updated: readRes?.updated || 0,
    notificationsCleared: readRes?.notificationsCleared || 0,
  };
}

function parseMeta(raw) {
  if (raw && typeof raw === 'object') return raw;
  try { return JSON.parse(raw || '{}') || {}; } catch { return {}; }
}

async function clearPeerPinBefore(db, convIds, peerKey, started) {
  await db('conversations')
    .whereIn('id', convIds)
    .whereRaw("jsonb_typeof(metadata->'inbox_peer_triage'->?) = 'object'", [peerKey])
    .whereRaw("NULLIF(metadata->'inbox_peer_triage'->?->>'pinnedAt', '') IS NOT NULL", [peerKey])
    .whereRaw("(metadata->'inbox_peer_triage'->?->>'pinnedAt')::timestamptz <= ?", [peerKey, started])
    .update({
      metadata: db.raw(
        "jsonb_set(metadata, ARRAY['inbox_peer_triage', ?::text, 'pinnedAt'], 'null'::jsonb, true)",
        [peerKey],
      ),
      updated_at: new Date(),
    });
}

async function updatePeerTriageMetadata(db, convIds, peerKey, action, boundary, now, actorId) {
  let entryExpr;
  if (action === 'done') {
    const entry = JSON.stringify({ handledAt: boundary.toISOString(), handledBy: actorId, pinnedAt: null });
    entryExpr = db.raw(
      "jsonb_set(jsonb_set(COALESCE(metadata, '{}'::jsonb), '{inbox_peer_triage}', COALESCE(metadata->'inbox_peer_triage', '{}'::jsonb), true), ARRAY['inbox_peer_triage', ?::text], ?::jsonb, true)",
      [peerKey, entry],
    );
  } else if (action === 'pin') {
    const patch = JSON.stringify({ pinnedAt: now.toISOString(), handledAt: null });
    entryExpr = db.raw(
      "jsonb_set(jsonb_set(COALESCE(metadata, '{}'::jsonb), '{inbox_peer_triage}', COALESCE(metadata->'inbox_peer_triage', '{}'::jsonb), true), ARRAY['inbox_peer_triage', ?::text], COALESCE(metadata->'inbox_peer_triage'->?, '{}'::jsonb) || ?::jsonb, true)",
      [peerKey, peerKey, patch],
    );
  } else {
    entryExpr = db.raw(
      "jsonb_set(jsonb_set(COALESCE(metadata, '{}'::jsonb), '{inbox_peer_triage}', COALESCE(metadata->'inbox_peer_triage', '{}'::jsonb), true), ARRAY['inbox_peer_triage', ?::text], COALESCE(metadata->'inbox_peer_triage'->?, '{}'::jsonb) || '{\"pinnedAt\":null}'::jsonb, true)",
      [peerKey, peerKey],
    );
  }
  await db('conversations')
    .whereIn('id', convIds)
    .where('channel', 'sms')
    .update({ metadata: entryExpr, updated_at: now });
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

async function markInboundReadForDone({ db, ids, msgIds, peerKey, contactPhone, boundary, now, actorId, role, markInboundSmsRead }) {
  if (peerKey) {
    const peerTargets = await resolvePeerInboundTargets(db, {
      conversationIds: ids, phone: contactPhone, readBefore: boundary,
    });
    const pinnedIds = await resolvePinnedConversationIdsForPeer(db, peerKey, now);
    const targetIds = [...new Set([...peerTargets.conversationIds, ...pinnedIds])];
    const allMsgIds = [...new Set([...msgIds, ...peerTargets.messageIds])];
    const readRes = allMsgIds.length
      ? await markInboundSmsRead({ messageIds: allMsgIds, adminUserId: actorId, role })
      : { updated: 0, notificationsCleared: 0 };
    return { readRes, targetIds };
  }
  const readRes = msgIds.length
    ? await markInboundSmsRead({ messageIds: msgIds, adminUserId: actorId, role })
    : await markInboundSmsRead({ conversationIds: ids, readBefore: boundary, adminUserId: actorId, role });
  return { readRes, targetIds: ids };
}

async function persistConversationTriage({ db, ids, peerKey, action, boundary, now, actorId }) {
  if (peerKey) {
    return updatePeerTriageMetadata(db, ids, peerKey, action, boundary, now, actorId);
  }
  return db('conversations')
    .whereIn('id', ids)
    .where('channel', 'sms')
    .update(buildTriagePatch(action, boundary, now, actorId));
}

/**
 * Apply 1-tap Done, Keep on top (pin), or unpin on one or more SMS conversations.
 */
async function setConversationInboxTriage(opts = {}) {
  const cfg = {
    conversationIds: [], messageIds: [], contactPhone: null, readBefore: null, adminUserId: null, role: 'admin',
    db: defaultDb, markInboundSmsRead: defaultMarkInboundSmsRead,
    ...opts,
  };
  if (!VALID_TRIAGE_ACTIONS.has(cfg.action)) throw badRequest('Action must be one of: done, pin, unpin');
  const ids = [...new Set((cfg.conversationIds || []).map(normalizeUuid).filter(Boolean))];
  if (!ids.length) throw badRequest('At least one valid conversationId is required');
  const msgIds = [...new Set((cfg.messageIds || []).map(normalizeUuid).filter(Boolean))];
  const peerKey = cfg.contactPhone ? phoneIdentityKey(cfg.contactPhone) : '';

  const now = new Date();
  const actorId = normalizeUuid(cfg.adminUserId);
  const boundary = inclusiveScreenBoundary(cfg.readBefore, now);

  const { readRes, targetIds } = cfg.action === 'done'
    ? await markInboundReadForDone({
      db: cfg.db, ids, msgIds, peerKey, contactPhone: cfg.contactPhone,
      boundary, now, actorId, role: cfg.role, markInboundSmsRead: cfg.markInboundSmsRead,
    })
    : { readRes: { updated: 0, notificationsCleared: 0 }, targetIds: ids };

  await persistConversationTriage({ db: cfg.db, ids: targetIds, peerKey, action: cfg.action, boundary, now, actorId });

  return {
    action: cfg.action,
    conversationIds: targetIds,
    inboxHandledAt: cfg.action === 'done' ? boundary.toISOString() : null,
    inboxHandledBy: cfg.action === 'done' ? actorId : null,
    inboxPinnedAt: cfg.action === 'pin' ? now.toISOString() : null,
    updated: readRes?.updated || 0,
    notificationsCleared: readRes?.notificationsCleared || 0,
  };
}

function isRowReopenedAfterHandled(row, peerKey = '') {
  const meta = parseMeta(row.metadata);
  const peerEntry = peerKey && meta.inbox_peer_triage?.[peerKey];
  return isAfterDone(row.inbound_at, row.inbox_handled_at, peerEntry);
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

  const pendingPeerByMsgId = new Map(pending.map((r) => [String(r.id), r.peer || '']));
  const pendingConvRows = pendingMsgIds.length
    ? await db('messages as m')
      .join('conversations as c', 'c.id', 'm.conversation_id')
      .whereIn('m.id', pendingMsgIds)
      .select('c.id', 'm.id as message_id', 'm.created_at as inbound_at', 'c.inbox_handled_at', 'c.metadata')
    : [];

  const activePending = pendingConvRows.filter((r) => isRowReopenedAfterHandled(r, pendingPeerByMsgId.get(String(r.message_id)) || ''));
  const activeIds = new Set(activePending.map((r) => r.id));
  const pendingMessageIds = activePending.map((r) => r.message_id).filter(Boolean);

  let pinnedQuery = db('conversations')
    .where('channel', 'sms')
    .where((b) => {
      b.where((c) => c.whereNotNull('inbox_pinned_at').where((d) => d.whereNull('inbox_handled_at').orWhereRaw('inbox_pinned_at > inbox_handled_at')))
        .orWhereRaw("jsonb_typeof(metadata->'inbox_peer_triage') = 'object'");
    });
  if (customerId) pinnedQuery = pinnedQuery.where('customer_id', customerId);
  const pinnedRows = await pinnedQuery.select('id', 'inbox_pinned_at', 'inbox_handled_at', 'metadata');
  const pinnedTargets = collectActivePinTargets(pinnedRows);
  for (const t of pinnedTargets) activeIds.add(t.convId);

  return {
    conversationIds: [...activeIds],
    pendingMessageIds,
    pinnedTargets,
  };
}

function collectActivePinTargets(rows) {
  const targets = [];
  for (const row of rows) {
    if (row.inbox_pinned_at && (!row.inbox_handled_at || new Date(row.inbox_pinned_at) > new Date(row.inbox_handled_at))) {
      targets.push({ convId: row.id, peerKey: null });
    }
    const peerMap = parseMeta(row.metadata).inbox_peer_triage;
    if (!peerMap || typeof peerMap !== 'object') continue;
    for (const [peerKey, entry] of Object.entries(peerMap)) {
      if (entry?.pinnedAt && (!entry.handledAt || new Date(entry.pinnedAt) > new Date(entry.handledAt))) {
        targets.push({ convId: row.id, peerKey });
      }
    }
  }
  return targets;
}

async function loadNeedsReplyConversationIds(opts = {}) {
  const { conversationIds } = await loadNeedsReplyTargets(opts);
  return conversationIds;
}

function rowMatchesPeerTarget(row, target) {
  if (String(row.conversation_id) !== String(target.convId)) return false;
  if (!target.peerKey) return true;
  const contact = row.effective_contact_phone || row.contact_phone || row.customer_phone || '';
  return phoneIdentityKey(contact) === target.peerKey;
}

function triageFieldsForMessage(row, peerKey = '') {
  const meta = parseMeta(row.conv_metadata);
  const peerEntry = peerKey && meta.inbox_peer_triage?.[peerKey];
  if (peerEntry) {
    return {
      inboxHandledAt: peerEntry.handledAt || null,
      inboxHandledBy: peerEntry.handledBy || null,
      inboxPinnedAt: peerEntry.pinnedAt || null,
    };
  }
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
    const { pendingMessageIds, pinnedTargets } = await loadNeedsReplyTargets({ excludePhones, customerId: null });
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

    const projection = canonicalSmsAddressProjectionSql({
      messageAlias: 'messages', conversationAlias: 'conversations', customerAlias: 'customers', legacyAlias: 'sms_response',
    });
    const combined = () => [...pageRows, ...extra];
    for (const target of pinnedTargets.slice(0, 50)) {
      if (combined().some((r) => rowMatchesPeerTarget(r, target))) continue;
      let q = filtered.clone().clearOrder().where('messages.conversation_id', target.convId);
      if (target.peerKey) q = q.whereRaw(`${projection.peerSql} = ?`, [target.peerKey]);
      const rep = await q.orderBy('messages.created_at', 'desc').orderBy('messages.id', 'desc').first();
      if (rep) appendUniqueRows(extra, [rep], loadedMsgIds);
    }

    return extra;
  } catch (err) {
    if (logger) logger.warn(`[admin-communications] needs-reply pile load failed (${safeErrCode(err)})`);
    return [];
  }
}

function nonEmptyStrings(value) {
  return Array.isArray(value) ? value.filter((id) => typeof id === 'string' && id.trim()) : [];
}

async function handleConversationTriagePost(req, res, next) {
  try {
    const body = req.body || {};
    const conversationIds = nonEmptyStrings(body.conversationIds);
    const messageIds = nonEmptyStrings(body.messageIds);
    if (!conversationIds.length) return res.status(400).json({ error: 'conversationIds required' });
    if (messageIds.length) {
      const outside = await defaultDb('messages')
        .whereIn('messages.id', messageIds)
        .whereNotIn('messages.conversation_id', conversationIds)
        .first('messages.id');
      if (outside) return res.status(404).json({ error: 'Message not found' });
    }
    const parsedBoundary = body.readBefore ? new Date(body.readBefore) : null;
    const readBefore = parsedBoundary && !Number.isNaN(parsedBoundary.getTime()) ? parsedBoundary : null;
    const result = await setConversationInboxTriage({
      conversationIds,
      messageIds,
      contactPhone: typeof body.contactPhone === 'string' ? body.contactPhone.trim() : null,
      action: typeof body.action === 'string' ? body.action.trim() : '',
      readBefore,
      adminUserId: req.technicianId || null,
      role: require('./tech-messages').bellRole(req),
    });
    return res.json({ success: true, ...result });
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    return next(err);
  }
}

async function maybeClearInboxAfterRouteSend(req, {
  realProviderSend, likeTarget, barPins, to, customerId, sendStartedAt, isTechnician, standaloneOnly = false, logger,
} = {}) {
  const { readsAllMessages, bellRole, clearedByReply } = require('./tech-messages');
  const officeTechnician = readsAllMessages(req);
  return maybeClearAfterHumanSend({
    realProviderSend: Boolean(realProviderSend && !likeTarget),
    source: barPins ? 'intelligence_bar_comms_send_sms' : 'admin_communications_manual_sms',
    phone: to,
    customerId: customerId || null,
    replyToCreatedAt: req.body?.replyToCreatedAt || null,
    sendStartedAt,
    adminUserId: req.technicianId || null,
    role: bellRole(req),
    // A technician who may use office messages clears as the office does, except for texts they are not shown.
    ...(officeTechnician ? { limitTarget: clearedByReply } : {}),
    isTechnician: Boolean(isTechnician) && !officeTechnician,
    standaloneOnly: Boolean(standaloneOnly),
    logger,
  });
}

async function appendPage1NeedsReplyRows({
  filtered, pageRows, anchorRow, requestedPage, filters = {}, isTechnician = false, excludePhones = [], logger = null,
} = {}) {
  const isPage1PlainInbox = requestedPage === 1
    && !filters.searchTerm && filters.needsResponse !== 'true'
    && filters.contactFilter === undefined && !filters.direction && !filters.messageType && !filters.customerId;
  const pileRows = await loadPage1NeedsReplyPileRows({
    filtered, pageRows, isPage1PlainInbox, isTechnician, excludePhones, logger,
  });
  return [...pageRows, ...(anchorRow ? [anchorRow] : []), ...pileRows];
}

module.exports = {
  INBOX_NEEDS_REPLY_WINDOW_DAYS,
  INBOX_NEEDS_REPLY_SINCE,
  HUMAN_CLEAR_SOURCES,
  effectiveNeedsReplyCutoff,
  resolvePeerInboundTargets,
  clearThreadAfterHumanReply,
  setConversationInboxTriage,
  handleConversationTriagePost,
  loadNeedsReplyConversationIds,
  triageFieldsForMessage,
  maybeClearAfterHumanSend,
  maybeClearInboxAfterRouteSend,
  loadPage1NeedsReplyPileRows,
  appendPage1NeedsReplyRows,
};
