import React, { useCallback, useState } from "react";
import { Button } from "../ui";
import { SmsThreadRowLikeButton } from "./SmsLikeControls";

export function SmsTriageActionButton({ thread, spamTagged, disabled = false, onTriageThread, triageBusy = false }) {
  if (!onTriageThread || disabled) return null;
  if (thread.needsReply) {
    return (
      <Button
        size="sm"
        variant="secondary"
        className="flex-1 md:flex-none"
        disabled={triageBusy}
        title="Mark this thread done and move it out of Needs reply"
        onClick={() => onTriageThread(thread, "done")}
      >
        Done
      </Button>
    );
  }
  // An older spam verdict still prevents pinning, even after a legitimate new question.
  if (spamTagged) return null;
  return (
    <Button
      size="sm"
      variant="secondary"
      className="flex-1 md:flex-none"
      disabled={triageBusy}
      title="Pin this thread back into Needs reply without texting the customer"
      onClick={() => onTriageThread(thread, "pin")}
    >
      Keep on top
    </Button>
  );
}

export function SmsWaitBadge({ waitLabel }) {
  if (!waitLabel) return null;
  return (
    <span className="font-mono text-12 md:text-11 text-ink-secondary flex-shrink-0">
      · {waitLabel}
    </span>
  );
}

export function SmsThreadSectionHeader({ statusFilter, threads, index }) {
  if (statusFilter !== "all") return null;
  const needsReplyCount = Array.isArray(threads) ? threads.filter((t) => t.needsReply).length : 0;
  if (needsReplyCount <= 0) return null;
  if (index === 0) {
    return (
      <div className="px-3.5 py-2 bg-zinc-100 border-b border-hairline border-zinc-200 flex items-center justify-between">
        <span className="text-12 font-medium uppercase tracking-label text-zinc-900">
          Needs reply ({needsReplyCount})
        </span>
        <span className="text-12 text-ink-secondary">Pinned on top</span>
      </div>
    );
  }
  if (index === needsReplyCount) {
    return (
      <div className="px-3.5 py-2 bg-zinc-50 border-b border-hairline border-zinc-200">
        <span className="text-12 uppercase tracking-label text-ink-secondary">
          Earlier &amp; handled
        </span>
      </div>
    );
  }
  return null;
}

export function SmsThreadRowTriageButton({
  thread,
  displayName,
  hasUnseen,
  rowBusy,
  isTechnician = false,
  onDone,
  onMarkRead,
  onLiked,
  onLikeError,
}) {
  if (thread.needsReply && onDone && !isTechnician) {
    return (
      <>
      <SmsThreadRowLikeButton thread={thread} displayName={displayName} onDone={onDone} onLiked={onLiked} onError={onLikeError} />
      <button
        type="button"
        disabled={rowBusy}
        onClick={(e) => {
          e.stopPropagation();
          void onDone(thread, "done");
        }}
        aria-label={`Mark ${displayName} done`}
        className="flex-shrink-0 u-focus-ring rounded-sm border-hairline border-zinc-300 bg-white px-3 min-h-[44px] md:min-h-[32px] text-14 text-zinc-900 hover:bg-zinc-100 disabled:opacity-50"
      >
        Done
      </button>
      </>
    );
  }
  if (!hasUnseen) return null;
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onMarkRead(thread);
      }}
      aria-label={`Mark ${displayName} read`}
      className="flex-shrink-0 u-focus-ring rounded-sm border-hairline border-zinc-300 bg-white px-3 min-h-[44px] md:min-h-[32px] text-14 text-zinc-900 hover:bg-zinc-100"
    >
      Mark read
    </button>
  );
}

function patchMessageForTriage(m, action, res, readBeforeMs) {
  if (action === "done") {
    const msgMs = Date.parse(m.createdAt);
    const coveredByBoundary = !Number.isNaN(msgMs) && readBeforeMs != null && msgMs <= readBeforeMs;
    return {
      ...m,
      isRead: m.direction === "inbound" && coveredByBoundary ? true : m.isRead,
      inboxHandledAt: res.inboxHandledAt || new Date().toISOString(),
      inboxHandledBy: res.inboxHandledBy || null,
      inboxPinnedAt: null,
    };
  }
  if (action === "pin") {
    return { ...m, inboxPinnedAt: res.inboxPinnedAt || new Date().toISOString(), inboxHandledAt: null };
  }
  return { ...m, inboxPinnedAt: null };
}

const UNREAD_TRIAGE_ACTIONS = new Set(["done", "pin", "unpin"]);

export function useSmsInboxTriage({ adminFetch, smsThreadKey, newestCreatedAt, setMessages, setListReadError, notifyUnreadChanged }) {
  const [triageBusyKey, setTriageBusyKey] = useState(null);

  const handleTriageThread = useCallback(async (thread, action) => {
    const conversationIds = [...new Set((thread?.messages || []).map((m) => m.conversationId).filter(Boolean))];
    if (!conversationIds.length) return;
    const messageIds = (thread?.messages || [])
      .filter((m) => m?.direction === "inbound" && m?.id)
      .map((m) => m.id);
    const key = smsThreadKey(thread.contactPhone);
    setTriageBusyKey(key);
    try {
      const readBefore = thread.lastTimestamp || newestCreatedAt(thread.messages || []);
      const readBeforeMs = readBefore ? Date.parse(readBefore) : null;
      const res = await adminFetch("/admin/communications/conversations/triage", {
        method: "POST",
        body: JSON.stringify({
          conversationIds,
          messageIds,
          contactPhone: thread.contactPhone || undefined,
          action,
          readBefore,
        }),
      });
      setMessages((prev) => prev.map((m) => {
        const peerPhone = m.direction === "outbound" ? m.to : m.from;
        return smsThreadKey(peerPhone) === key ? patchMessageForTriage(m, action, res, readBeforeMs) : m;
      }));
      if (UNREAD_TRIAGE_ACTIONS.has(action)) notifyUnreadChanged();
    } catch (err) {
      setListReadError(err?.message || "Could not update conversation.");
    } finally {
      setTriageBusyKey(null);
    }
  }, [adminFetch, newestCreatedAt, notifyUnreadChanged, setListReadError, setMessages, smsThreadKey]);

  return { triageBusyKey, handleTriageThread };
}
