// Pure helpers for the SMS Inbox "Needs reply" pinned pile (owner ruling 2026-12-07):
//   - Keeps unread AND opened-but-unanswered customer threads pinned in one
//     "Needs reply" pile above automated reminders.
//   - Respects 1-tap Done (`inboxHandledAt`) until a newer actionable inbound arrives.
//   - Respects 1-tap "Keep on top" (`inboxPinnedAt`).
//   - Caps at 14 days / ship floor so old thank-yous never flood Day 1.

import { unansweredSmsReply } from "../utils/sms-delivery";

export const INBOX_NEEDS_REPLY_WINDOW_DAYS = 14;
export const INBOX_NEEDS_REPLY_SINCE = "2026-12-08T00:00:00Z";

const NON_ACTIONABLE_INBOUND_TYPES = new Set([
  "opt_out",
  "opt_in",
  "sms_reaction",
  "help_request",
  "reschedule_reply",
  "mail_home_text_to_book",
]);

function parseMs(value) {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

export function effectiveCutoffMs(nowMs = Date.now(), since = INBOX_NEEDS_REPLY_SINCE) {
  const windowMs = nowMs - INBOX_NEEDS_REPLY_WINDOW_DAYS * 86400 * 1000;
  const floorMs = parseMs(since) ?? 0;
  return Math.max(windowMs, floorMs);
}

function isActionableInboundMessage(m) {
  if (!m || m.direction !== "inbound") return false;
  const type = m.responseMessageType || m.messageType || "";
  if (NON_ACTIONABLE_INBOUND_TYPES.has(type) || type.startsWith("job_")) return false;
  const hasMedia = Array.isArray(m.media) && m.media.length > 0;
  return hasMedia || (m.courtesyOnly !== true && m.spamEnforced !== true);
}

export function latestActionableInboundMs(thread) {
  if (!thread || !Array.isArray(thread.messages)) return null;
  let latest = null;
  for (const m of thread.messages) {
    if (!isActionableInboundMessage(m)) continue;
    const ms = parseMs(m.createdAt);
    if (ms != null && (latest == null || ms > latest)) latest = ms;
  }
  return latest;
}

export function formatWaitTime(timestampMs, nowMs = Date.now()) {
  if (timestampMs == null || Number.isNaN(timestampMs)) return "";
  const diffMin = Math.max(0, Math.floor((nowMs - timestampMs) / 60000));
  if (diffMin < 1) return "just now";
  if (diffMin < 60) return `waiting ${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `waiting ${diffHr}h`;
  return `waiting ${Math.floor(diffHr / 24)}d`;
}

export function isThreadPinned(thread) {
  const byConv = thread?._triageByConv;
  if (byConv && typeof byConv === "object") {
    return Object.values(byConv).some((e) => {
      const pMs = parseMs(e?.pinnedAt);
      const hMs = parseMs(e?.handledAt);
      return pMs != null && (hMs == null || pMs > hMs);
    });
  }
  const pinnedMs = parseMs(thread?.inboxPinnedAt);
  if (pinnedMs == null) return false;
  const handledMs = parseMs(thread?.inboxHandledAt);
  return handledMs == null || pinnedMs > handledMs;
}

function isMessageHandled(thread, m) {
  if (!m || m.direction !== "inbound") return false;
  const ms = parseMs(m.createdAt);
  const handledMs = handledMsForThread(thread, m.conversationId);
  return ms != null && handledMs != null && ms <= handledMs;
}

// A successful Done patches local triage before the next server refresh.
// Keep an open question on another line or after the handled boundary.
export function matchesReplyFilter(thread, officePhone) {
  if (!officePhone || !thread.unanswered || !thread.inboxHandledAt) return thread.unanswered;
  return Boolean(unansweredSmsReply(thread.messages.filter((m) => !isMessageHandled(thread, m))));
}

function unansweredInboundInfo(thread) {
  if (!thread || !Array.isArray(thread.messages)) return { ms: null, conversationId: null };
  // Exclude inbound messages already covered by their own conversation's Done
  // boundary so an unhandled question on another business line still surfaces.
  const remaining = thread.messages.filter((m) => !isMessageHandled(thread, m));
  const pending = unansweredSmsReply(remaining);
  if (pending?.messageId) {
    const matched = remaining.find((m) => m && m.id === pending.messageId);
    const ms = parseMs(matched?.createdAt);
    if (ms != null) return { ms, conversationId: matched.conversationId || null };
  }
  return { ms: latestActionableInboundMs({ messages: remaining }), conversationId: null };
}

function handledMsForThread(thread, conversationId) {
  const byConv = thread?._triageByConv;
  if (conversationId && byConv && Object.prototype.hasOwnProperty.call(byConv, conversationId)) {
    return parseMs(byConv[conversationId]?.handledAt);
  }
  return parseMs(thread?.inboxHandledAt);
}

export function isThreadNeedsReply(thread, { nowMs = Date.now(), since = INBOX_NEEDS_REPLY_SINCE } = {}) {
  if (!thread || thread.spamTagged) return false;
  if (isThreadPinned(thread)) return true;
  // Honor unansweredSmsReply closure semantics (STOP, courtesy-only closers,
  // reactions, and human replies all retire older unread questions).
  if (!thread.unanswered) return false;

  const { ms: targetMs, conversationId } = unansweredInboundInfo(thread);
  if (targetMs == null) return false;

  const handledMs = handledMsForThread(thread, conversationId);
  if (handledMs != null && targetMs <= handledMs) return false;

  return targetMs >= effectiveCutoffMs(nowMs, since);
}

function buildNeedsReplyRow(t, nowMs) {
  const { ms: targetMs } = unansweredInboundInfo(t);
  const pinnedMs = parseMs(t.inboxPinnedAt);
  const lastMs = parseMs(t.lastTimestamp);
  const waitAnchorMs = targetMs ?? pinnedMs ?? lastMs;
  return {
    ...t,
    needsReply: true,
    isPinned: isThreadPinned(t),
    waitLabel: formatWaitTime(waitAnchorMs, nowMs),
    _needsReplySortMs: Math.max(targetMs ?? 0, pinnedMs ?? 0, lastMs ?? 0),
  };
}

function summarizeConvTriage(byConv) {
  let bestPinned = null;
  let bestHandled = null;
  let bestHandledBy = null;
  for (const entry of Object.values(byConv)) {
    const pMs = parseMs(entry.pinnedAt);
    const hMs = parseMs(entry.handledAt);
    const pinActive = pMs != null && (hMs == null || pMs > hMs);
    if (pinActive && (bestPinned == null || pMs > parseMs(bestPinned))) bestPinned = entry.pinnedAt;
    if (hMs != null && (bestHandled == null || hMs > parseMs(bestHandled))) {
      bestHandled = entry.handledAt;
      bestHandledBy = entry.handledBy || null;
    }
  }
  return { bestPinned, bestHandled, bestHandledBy };
}

export function applyMessageTriageFields(thread, m) {
  if (!m) return;
  const hasHandled = Object.prototype.hasOwnProperty.call(m, "inboxHandledAt");
  const hasPinned = Object.prototype.hasOwnProperty.call(m, "inboxPinnedAt");
  if (!hasHandled && !hasPinned) return;

  if (!thread._triageByConv) thread._triageByConv = {};
  const convKey = m.conversationId || "__default__";
  const prev = thread._triageByConv[convKey] || { handledAt: null, handledBy: null, pinnedAt: null };
  thread._triageByConv[convKey] = {
    handledAt: hasHandled ? (m.inboxHandledAt || null) : prev.handledAt,
    handledBy: hasHandled ? (m.inboxHandledBy || null) : prev.handledBy,
    pinnedAt: hasPinned ? (m.inboxPinnedAt || null) : prev.pinnedAt,
  };

  const { bestPinned, bestHandled, bestHandledBy } = summarizeConvTriage(thread._triageByConv);
  thread.inboxPinnedAt = bestPinned;
  thread.inboxHandledAt = bestHandled;
  thread.inboxHandledBy = bestHandledBy;
}

function messagePeerKey(m) {
  const raw = String((m?.direction === "outbound" ? m?.to : m?.from) || "").trim();
  const digits = raw.replace(/\D/g, "");
  if (!digits) return "";
  const isNanp = /^1\d{10}$/.test(digits) || (!raw.startsWith("+") && digits.length === 10);
  return isNanp ? digits.slice(-10) : `+${digits}`;
}

// When refreshed rows arrive for a conversation, propagate their authoritative
// triage snapshot (including cleared null pins) onto retained older rows of the
// SAME canonical peer (never across different contacts sharing a conversation).
export function reconcileIncomingTriageFields(merged, incoming) {
  const latestByKey = new Map();
  for (const m of incoming || []) {
    if (!m?.conversationId) continue;
    if (!Object.prototype.hasOwnProperty.call(m, "inboxPinnedAt") && !Object.prototype.hasOwnProperty.call(m, "inboxHandledAt")) continue;
    const key = `${m.conversationId}|${messagePeerKey(m)}`;
    latestByKey.set(key, {
      inboxHandledAt: m.inboxHandledAt || null,
      inboxHandledBy: m.inboxHandledBy || null,
      inboxPinnedAt: m.inboxPinnedAt || null,
    });
  }
  if (!latestByKey.size) return merged;
  return merged.map((m) => {
    const patch = m?.conversationId ? latestByKey.get(`${m.conversationId}|${messagePeerKey(m)}`) : null;
    return patch ? { ...m, ...patch } : m;
  });
}

export function latestInboundCreatedAt(thread) {
  const inbound = (thread?.messages || []).find((m) => m?.direction === "inbound");
  return inbound?.createdAt || undefined;
}

export function resolveReplyToCreatedAt(replyContext, activeThread) {
  return replyContext?.createdAt || latestInboundCreatedAt(activeThread);
}

export function orderVisibleSmsThreads(threadList, blocked, smsThreadKey, officeReplies = false) {
  const visibleThreads = blocked.size
    ? threadList.filter((t) => !blocked.has(smsThreadKey(t.contactPhone)))
    : threadList;
  const { needsReply, rest } = partitionAndSortSmsThreads(visibleThreads);
  // The filtered inbox spans older questions than the pinned section on
  // All. Offer Done in the row and reader without pinning or reordering.
  if (officeReplies) {
    for (const thread of rest) {
      const confirmed = thread.messages.some((m) => m.responseNeedsResponse === true && !isMessageHandled(thread, m));
      thread.needsReply = confirmed && !thread.spamTagged && matchesReplyFilter(thread, true);
    }
  }
  return [...needsReply, ...rest];
}

export function partitionAndSortSmsThreads(threads, { nowMs = Date.now(), since = INBOX_NEEDS_REPLY_SINCE } = {}) {
  const needsReply = [];
  const rest = [];

  for (const t of threads || []) {
    if (isThreadNeedsReply(t, { nowMs, since })) {
      needsReply.push(buildNeedsReplyRow(t, nowMs));
    } else {
      rest.push({ ...t, needsReply: false, isPinned: false, waitLabel: "" });
    }
  }

  needsReply.sort((a, b) => b._needsReplySortMs - a._needsReplySortMs);
  rest.sort((a, b) => (parseMs(b.lastTimestamp) ?? 0) - (parseMs(a.lastTimestamp) ?? 0));

  return { needsReply, rest };
}
