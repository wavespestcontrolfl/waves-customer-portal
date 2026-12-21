import React, { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ActionFeedback, Button, SearchInput, Tab, TabList, Tabs } from "../ui";
import { SmsThreadRowLikeButton } from "./SmsLikeControls";
import useIsMobile from "../../hooks/useIsMobile";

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
    <span className="font-mono text-14 text-ink-secondary flex-shrink-0">
      · {waitLabel}
    </span>
  );
}

// "All" shows the texts that wait for a reply first, under their own heading.
export function SmsThreadSectionHeader({ waiting, index }) {
  if (!waiting || (index !== 0 && index !== waiting)) return null;
  return <div className="staff-inbox-heading">{index === 0 ? `Needs reply (${waiting})` : "Earlier and handled"}</div>;
}

// The piles of the text list. The Log of single texts is for the desktop.
const SMS_PILES = [["all", "All"], ["unanswered", "Unanswered"], ["unread", "Unread"], ["unknown", "Unknown"], ["spam", "Spam"], ["log", "Log"]];

export function SmsListControls({ view, filter, onPile, search, refreshing, onRefresh, loadError, markAllRead, shown }) {
  const phone = useIsMobile();
  // The Log is a desktop view: a window that narrows to a phone while it is open goes back to All.
  useEffect(() => { if (phone && view === "log") onPile("all"); }, [phone, view, onPile]);
  const error = loadError && <ActionFeedback error onRetry={onRefresh} className="mb-3">{loadError}</ActionFeedback>;
  const bar = <div className="mb-2 flex items-center gap-2">
    <SearchInput className="flex-1" {...search} aria-label="Search texts by name, phone, or message" />
    <Button className="shrink-0" disabled={refreshing} onClick={onRefresh}>{refreshing ? "Refreshing…" : "Refresh"}</Button>
  </div>;
  // An open chat keeps both, as before: the search still filters what Refresh and the poll load.
  if (view === "conversation") return <>{bar}{error}</>;
  return <>
    {bar}
    <Tabs variant="section" value={view === "log" ? "log" : filter} onValueChange={onPile} className="mb-3">
      <TabList scrollable aria-label="Conversations">
        {(phone ? SMS_PILES.slice(0, -1) : SMS_PILES).map(([key, label]) => <Tab key={key} value={key} className="min-w-11">{label}</Tab>)}
      </TabList>
    </Tabs>
    {view !== "log" && <p className="mb-2 text-14 text-ink-secondary u-nums">{shown} shown</p>}
    {error}
    {markAllRead.offered && view !== "log" && <div className="mb-3">
      <Button className="w-full md:w-auto" disabled={markAllRead.busy} onClick={markAllRead.run}>Mark all read</Button>
      <p className="mt-1 text-14 text-ink-secondary">Includes older texts.</p>
    </div>}
  </>;
}

// On a phone the button sits above the tabs. An open chat has its reply box open already.
export function NewTextButton({ slot, forced, open, onToggle }) {
  if (forced) return null;
  const button = (
    <Button variant={open ? "ghost" : "primary"} className="md:hidden staff-inbox-new-text" aria-expanded={open} aria-controls="sms-compose-v2" onClick={onToggle}>
      {open ? "Close new text" : "New text"}
    </Button>
  );
  return slot ? createPortal(button, slot) : button;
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
