// Pure helpers for the SMS Inbox "Needs reply" pinned pile (owner ruling 2026-12-07):
//   - Keeps unread AND opened-but-unanswered customer threads pinned in one
//     "Needs reply" pile above automated reminders.
//   - Respects 1-tap Done (`inboxHandledAt`) until a newer actionable inbound arrives.
//   - Respects 1-tap "Keep on top" (`inboxPinnedAt`).
//   - Caps at 14 days / ship floor so old thank-yous never flood Day 1.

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
  const pinnedMs = parseMs(thread?.inboxPinnedAt);
  if (pinnedMs == null) return false;
  const handledMs = parseMs(thread?.inboxHandledAt);
  return handledMs == null || pinnedMs > handledMs;
}

export function isThreadNeedsReply(thread, { nowMs = Date.now(), since = INBOX_NEEDS_REPLY_SINCE } = {}) {
  if (!thread || thread.spamTagged) return false;
  if (isThreadPinned(thread)) return true;
  // Honor unansweredSmsReply closure semantics (STOP, courtesy-only closers,
  // reactions, and human replies all retire older unread questions).
  if (!thread.unanswered) return false;

  const latestInMs = latestActionableInboundMs(thread);
  if (latestInMs == null) return false;

  const handledMs = parseMs(thread.inboxHandledAt);
  if (handledMs != null && latestInMs <= handledMs) return false;

  return latestInMs >= effectiveCutoffMs(nowMs, since);
}

function buildNeedsReplyRow(t, nowMs) {
  const latestInMs = latestActionableInboundMs(t);
  const pinnedMs = parseMs(t.inboxPinnedAt);
  const lastMs = parseMs(t.lastTimestamp);
  const waitAnchorMs = latestInMs ?? pinnedMs ?? lastMs;
  return {
    ...t,
    needsReply: true,
    isPinned: isThreadPinned(t),
    waitLabel: formatWaitTime(waitAnchorMs, nowMs),
    _needsReplySortMs: Math.max(latestInMs ?? 0, pinnedMs ?? 0, lastMs ?? 0),
  };
}

export function applyMessageTriageFields(thread, m) {
  if (!m) return;
  // Messages are processed oldest-to-newest; the newest refreshed snapshot
  // carries the conversation's authoritative triage state (including cleared null pins).
  if (Object.prototype.hasOwnProperty.call(m, "inboxHandledAt")) {
    thread.inboxHandledAt = m.inboxHandledAt || null;
    thread.inboxHandledBy = m.inboxHandledBy || null;
  }
  if (Object.prototype.hasOwnProperty.call(m, "inboxPinnedAt")) {
    thread.inboxPinnedAt = m.inboxPinnedAt || null;
  }
}

function messagePeerKey(m) {
  const raw = m?.direction === "outbound" ? m?.to : m?.from;
  const digits = String(raw || "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : digits;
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
