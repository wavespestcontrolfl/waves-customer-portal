// The global Messages icon or a customer's Message action: the server-reported
// conversation badge count. Refreshes on the same bounded cadence the
// notification bell uses, when the tab becomes visible again, and immediately
// when message state changes anywhere in the app (UNREAD_CHANGED_EVENT). A
// failed poll keeps the last known number: the badge must never blank or
// inflate because a request dropped.
import { useEffect, useState } from "react";
import { adminFetch } from "../utils/admin-fetch";

export const UNREAD_CHANGED_EVENT = "waves:sms-unread-changed";
const POLL_MS = 30000;
const EMPTY = { unread: 0, needsReply: null };

function conversationCounts(response) {
  const unread = response?.conversations;
  if (!Number.isSafeInteger(unread) || unread < 0) return null;
  const total = response.needsReplyConversations;
  const openUnread = response.unreadNeedsReplyConversations ?? unread;
  const valid = Number.isSafeInteger(total) && Number.isSafeInteger(openUnread)
    && openUnread >= 0 && openUnread <= unread && openUnread <= total;
  const needsReply = valid ? { total, unread: openUnread } : null;
  return { unread, needsReply };
}

export default function useUnreadConversations(enabled = true, customerId = null) {
  return useConversationCounts(enabled, customerId).unread;
}

export function useConversationCounts(enabled = true, customerId = null) {
  const [counts, setCounts] = useState(EMPTY);

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    let request = 0;
    setCounts(EMPTY);
    const load = async () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const currentRequest = ++request;
      try {
        const scope = customerId ? `?customerId=${encodeURIComponent(customerId)}` : "";
        const next = conversationCounts(await adminFetch(`/admin/communications/unread-count${scope}`));
        if (!cancelled && currentRequest === request && next) {
          setCounts(prev => prev.unread === next.unread && prev.needsReply?.total === next.needsReply?.total
            && prev.needsReply?.unread === next.needsReply?.unread ? prev : next);
        }
      } catch {
        /* keep the last known count */
      }
    };
    load();
    const timer = setInterval(load, POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") load();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener(UNREAD_CHANGED_EVENT, load);
    const onPush = (event) => {
      if (event.data?.type === "waves:push-received") load();
    };
    navigator.serviceWorker?.addEventListener("message", onPush);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener(UNREAD_CHANGED_EVENT, load);
      navigator.serviceWorker?.removeEventListener("message", onPush);
    };
  }, [enabled, customerId]);

  return enabled ? counts : EMPTY;
}

export function notifyUnreadChanged() {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(UNREAD_CHANGED_EVENT));
}
