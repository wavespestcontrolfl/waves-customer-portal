// admin-ui-standard: v1
import { X } from "lucide-react";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ActionFeedback, Button, SearchInput, Tab, TabList, Tabs } from "../ui";
import { SmsThreadRowLikeButton } from "./SmsLikeControls";
import useIsMobile from "../../hooks/useIsMobile";
import { useSwipeRow } from "./PageSwipe";
import { SPOKEN_SEARCH_EVENT, spokenChoice } from "../../lib/spokenSearch";

export function SmsTriageActionButton({ thread, spamTagged, disabled = false, onTriageThread, triageBusy = false }) {
  if (!onTriageThread || disabled) return null;
  if (thread.needsReply) {
    return (
      <Button
        size="sm"
        variant="primary"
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
      variant="primary"
      className="flex-1 md:flex-none"
      disabled={triageBusy}
      title="Pin this thread back into Needs reply without texting the customer"
      onClick={() => onTriageThread(thread, "pin")}
    >
      Pin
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
// staffWaiting: technicians already listed above these rows, under a "Needs reply" heading that counts both.
export function SmsThreadSectionHeader({ waiting, index, staffWaiting = 0, updating = false }) {
  if (!(waiting + staffWaiting) || (index !== 0 && index !== waiting)) return null;
  if (staffWaiting && index !== waiting) return null;
  return <div className="staff-inbox-heading">{index < waiting ? `Needs reply (${waiting})` : "Earlier and handled"}{updating && index === 0 && " · Updating…"}</div>;
}

// The piles of the text list. The Log of single texts is for the desktop.
const SMS_PILES = [["all", "All"], ["unanswered", "Unanswered"], ["unread", "Unread"], ["unknown", "Unknown"], ["spam", "Spam"], ["log", "Log"]];

// "Show me the unread texts" said into the search bar opens that pile; any other words search.
function useSpokenPile(piles, onPile) {
  const barRef = useRef(null);
  const latest = useRef({});
  latest.current = { piles, onPile };
  useEffect(() => {
    const bar = barRef.current;
    if (!bar) return undefined;
    const onSpoken = (event) => {
      const pile = spokenChoice(event.detail.words, latest.current.piles);
      if (!pile) return;
      event.preventDefault();
      latest.current.onPile(pile);
    };
    bar.addEventListener(SPOKEN_SEARCH_EVENT, onSpoken);
    return () => bar.removeEventListener(SPOKEN_SEARCH_EVENT, onSpoken);
  });
  return barRef;
}

export function SmsListControls({ view, filter, onPile, search, onRetry, loadError, markAllRead, messageTechnician }) {
  const phone = useIsMobile();
  const piles = phone ? SMS_PILES.slice(0, -1) : SMS_PILES;
  // A swipe goes through the piles, then on to Calls. With a chat open it does nothing.
  useSwipeRow({ sections: piles.map(([key]) => key), active: filter, onSelect: onPile, held: view === "conversation" });
  const barRef = useSpokenPile(view === "conversation" ? [] : piles, onPile);
  // The Log is a desktop view: a window that narrows to a phone while it is open goes back to All.
  useEffect(() => { if (phone && view === "log") onPile("all"); }, [phone, view, onPile]);
  const error = loadError && <ActionFeedback error onRetry={onRetry} className="mb-3">{loadError}</ActionFeedback>;
  const bar = <div ref={barRef} className="mb-2">
    <SearchInput {...search} restHint="Search texts" aria-label="Search texts by name, phone, or message" />
  </div>;
  // An open chat keeps the search: it still filters what the 30-second poll loads.
  if (view === "conversation") return <>{bar}{error}</>;
  return <>
    <div data-swipe-still>{bar}
    {messageTechnician}
    <Tabs variant="section" value={view === "log" ? "log" : filter} onValueChange={onPile} className="mb-3">
      <TabList scrollable aria-label="Conversations">
        {piles.map(([key, label]) => <Tab key={key} value={key} className="min-w-11">{label}</Tab>)}
      </TabList>
    </Tabs></div>
    {error}
    {markAllRead.offered && view !== "log" && <div className="mb-3">
      <Button className="w-full md:w-auto" disabled={markAllRead.busy} onClick={markAllRead.run}>Mark all read</Button>
      <p className="mt-1 text-14 text-ink-secondary">Includes older texts.</p>
    </div>}
  </>;
}

// On a phone the button sits above the tabs, with `beside` next to it. An open chat has its reply box open already.
export function NewTextButton({ slot, forced, open, onToggle, beside }) {
  if (forced) return null;
  const buttons = <>
    <Button variant={open ? "ghost" : "primary"} className="md:hidden staff-inbox-new-text" aria-expanded={open} aria-controls="sms-compose-v2" aria-label={open ? "Close" : undefined} onClick={onToggle}>
      {open ? <X size={20} aria-hidden /> : "Text"}
    </Button>
    {beside}
  </>;
  return slot ? createPortal(buttons, slot) : buttons;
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
      <Button
        size="sm"
        variant="primary"
        disabled={rowBusy}
        onClick={(e) => {
          e.stopPropagation();
          void onDone(thread, "done");
        }}
        aria-label={`Mark ${displayName} done`}
        className="flex-shrink-0 min-h-11"
      >
        Done
      </Button>
      </>
    );
  }
  if (!hasUnseen) return null;
  return (
    <Button
      size="sm"
      variant="primary"
      onClick={(e) => {
        e.stopPropagation();
        onMarkRead(thread);
      }}
      aria-label={`Mark ${displayName} read`}
      className="flex-shrink-0 min-h-11"
    >
      Mark read
    </Button>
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
