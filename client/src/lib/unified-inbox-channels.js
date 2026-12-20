// Shared read helpers and display formatters for the unified SMS channel bar,
// PortalInboxTabV2, and MessengerTabV2. Kept out of the lazy-loaded tab modules
// so SmsUnifiedChannelsBar does not pull full tab bundles into the initial SMS chunk.
import { adminFetch } from "../utils/admin-fetch";

export const PORTAL_KIND_LABEL = {
  chat: "Chat",
  request: "Request",
  booking: "Booking not finished",
  message: "Message",
};

export function fetchPortalInbox() {
  return adminFetch("/admin/portal-inbox");
}

export function fetchMessengerThreads(cursor) {
  if (!cursor) return adminFetch("/admin/messenger/threads");
  return adminFetch(`/admin/messenger/threads?before=${encodeURIComponent(cursor.before)}&beforeId=${encodeURIComponent(cursor.beforeId)}`);
}

function nextMessengerCursor(page, lastKey) {
  const rows = Array.isArray(page?.threads) ? page.threads : [];
  const tail = page?.hasMore ? rows[rows.length - 1] : null;
  const key = tail?.lastMessageAt && tail?.id ? `${tail.lastMessageAt}|${tail.id}` : "";
  return key && key !== lastKey ? { before: tail.lastMessageAt, beforeId: tail.id, key } : null;
}

export async function fetchUnansweredMessengerPreview(limit, isCurrent) {
  const seen = new Set();
  const matches = [];
  let cursor = null;
  let total = 0;
  while (matches.length < limit) {
    const page = await fetchMessengerThreads(cursor);
    if (isCurrent && !isCurrent()) return null;
    total = Math.max(total, Number(page?.unanswered) || 0);
    for (const t of (page?.threads || [])) {
      if (seen.has(t.id) || (t.answered && !t.unread)) continue;
      seen.add(t.id);
      matches.push(t);
      if (matches.length >= limit) break;
    }
    cursor = nextMessengerCursor(page, cursor?.key);
    if (!cursor) break;
  }
  return { threads: matches, total: Math.max(matches.length, total) };
}

export function portalItemCustomerName(customer) {
  const name = [customer?.firstName, customer?.lastName].filter(Boolean).join(" ");
  return name || "Customer";
}

export function portalItemSnippet(item) {
  if (!item) return "";
  if (item.kind === "request") return [item.subject, item.description].filter(Boolean).join(" — ");
  if (item.kind === "chat") return item.customerMessage || item.summary || "";
  if (item.kind === "message") return item.customerMessage || "";
  return item.service || "";
}

export const CHANNEL_SUMMARIES = [
  { key: "portal", adminOnly: true, summary: "/admin/portal-inbox/summary", countField: "count" },
  { key: "messenger", adminOnly: false, summary: "/admin/messenger/summary", countField: "unanswered" },
];

export function messengerThreadFromHash(hash = window.location.hash) {
  try {
    return new URLSearchParams(String(hash || "").replace(/^#/, "")).get("thread") || "";
  } catch {
    return "";
  }
}

export function resolveMessengerThreadId(routeHash, initialThreadId = "") {
  return messengerThreadFromHash(routeHash) || initialThreadId || messengerThreadFromHash();
}

export function parseInitialSmsHash(hashValue, isAdminRole) {
  const params = new URLSearchParams(String(hashValue || "").replace(/^#/, ""));
  const rawTab = params.get("tab") || "sms";
  const tab = rawTab === "portal" || rawTab === "messenger" ? "sms" : rawTab;
  const channel = rawTab === "portal"
    ? (isAdminRole ? "portal" : "all")
    : rawTab === "messenger"
      ? "messenger"
      : (params.get("channel") === "sms" ? "sms" : "all");
  const messengerThread = rawTab === "messenger" ? (params.get("thread") || "") : "";
  return { tab, channel, messengerThread };
}

export function hashForSmsChannel(nextChannel) {
  const params = new URLSearchParams();
  if (nextChannel === "portal" || nextChannel === "messenger") {
    params.set("tab", nextChannel);
    return `#${params}`;
  }
  params.set("tab", "sms");
  if (nextChannel === "sms") params.set("channel", "sms");
  return `#${params}`;
}
