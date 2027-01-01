// admin-ui-standard: v1
import React, { useState, useEffect, useCallback, useRef } from "react";
import { Link, useNavigate } from "react-router-dom";
import { swipeHold } from "../../components/admin/PageSwipe";
import { ActionFeedback, Badge, Button, buttonStyles, Card, CardBody, Textarea, useConfirmDialog } from "../../components/ui";
import { adminFetch, isRateLimitError } from "../../utils/admin-fetch";
import { uuid } from "../../utils/ibSession";
import { formatETDateTime } from "../../lib/timezone";
import { useIsTechnicianLogin } from "../../hooks/useStaffCallAccess";
import CallBridgeLink from "../../components/admin/CallBridgeLink";
import { MessageMediaV2 } from "../../components/admin/MessageMediaV2";

// Communications -> Portal tab. Lists what customers asked
// for inside the customer portal and nobody answered: portal chat hand-offs and
// customer service requests, plus visitors who started to book and left. The last 14 days come first; open items older than
// that are listed one by one under the "Older than 14 days" line. Mark handled
// works on both. "Close all older" closes every older item and sends nothing to
// a customer. A call request on an estimate is worked from its admin notification (owner 2026-12-22); the server lists one
// here only when it has no open notification.
//
// GATE_PORTAL_MESSAGES (the server says `replies: true`): "Reply in portal"
// answers a chat, a request or a customer's portal message inside the customer
// portal, and a customer's own portal message is a fourth kind of item.

const KIND_LABEL = { chat: "Chat", request: "Request", booking: "Booking not finished", message: "Message" };
const HANDLED_NOTE = "Handled in Communications → Portal";
const RATE_LIMITED = "You're going too fast. Try again in a few seconds.";
const REPLY_KINDS = ["chat", "request", "message"];
const REPLY_MAX = 2000;

function customerName(customer) {
  const name = [customer?.firstName, customer?.lastName].filter(Boolean).join(" ");
  return name || "Customer";
}

function formatWhen(value) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return formatETDateTime(d, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

const DONE_STATUSES = { chat: ["resolved", "dismissed"], request: ["resolved", "closed", "cancelled"], booking: ["done"], message: ["done"] };

// Did the update route really finish the item? A request PATCH that lost a race
// answers 200 with the still-open row (statusChanged: false); keep it then. A booking item is a bell: its Done
// route answers { updated: true } only when this call closed it (false = someone else did, or it changed).
// A portal message is done once nothing in its thread is left open (open: true =
// the customer wrote again after the message this screen showed).
function handledStatus(item, res) {
  if (item.kind === "booking") return res?.updated === true ? "done" : "";
  if (item.kind === "message") return res?.open === false ? "done" : "";
  return item.kind === "chat" ? res?.escalation?.status : res?.request?.status;
}

// Mark handled uses the existing update routes: chat -> the escalation PUT,
// request -> the request PATCH, booking -> the bell's own Done. `quiet` asks that PATCH not to email the customer "Resolved"
// (the server honors it for admins only; Customer 360 keeps its email).
function markHandled(item) {
  if (item.kind === "message") {
    // Through the newest customer message this screen showed, so a newer one keeps the item open.
    return adminFetch(`/admin/portal-inbox/messages/${item.id}/handled`, {
      method: "POST",
      body: JSON.stringify({ throughId: item.throughId }),
    });
  }
  if (item.kind === "booking") {
    return adminFetch(`/admin/notifications/${item.id}/done`, {
      method: "PUT",
      body: JSON.stringify({ version: item.version, resolution: HANDLED_NOTE }),
    });
  }
  if (item.kind === "chat") {
    return adminFetch(`/ai/admin/escalations/${item.id}`, {
      method: "PUT",
      body: JSON.stringify({ status: "resolved", resolution_notes: HANDLED_NOTE }),
    });
  }
  return adminFetch(`/admin/requests/${item.id}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "resolved", quiet: true }),
  });
}

// Reply by text: open the customer's SMS thread when one exists, else a new
// text to their phone (the Customer 360 SMS panel picks the same way).
function replyHref(customer) {
  if (customer?.id && customer.hasTexts) return `/admin/communications?thread=${encodeURIComponent(customer.id)}#tab=sms`;
  if (customer?.phone) return `/admin/communications?phone=${encodeURIComponent(customer.phone)}&action=sms#tab=sms`;
  return null;
}

// Where a request came from, in staff words. A source listed here files text our server wrote, not the
// customer's own words, so its text shows without quote marks.
const REQUEST_ORIGIN = {
  public_estimate: "From their online estimate",
  service_report_cta: "From their service report",
  portal_chat: "From the portal chat",
  customer_portal_reschedule: "From the customer portal",
};
const inWords = (code) => String(code || "").replace(/_/g, " ");
const isPhoneAsk = (item) => item.kind === "request" && item.requestedService === "estimate_callback_request";
const rowLabel = (item) => (isPhoneAsk(item) ? "Call requested" : KIND_LABEL[item.kind]);

// The customer pressed "call me" on an estimate: there is no message to quote.
function CallRequestDetails({ item }) {
  const number = item.subject.match(/EST-[\d-]*\d/)?.[0];
  return (
    <>
      <div className="text-14 font-medium text-zinc-900 mt-1">Wants a phone call about {number ? `estimate ${number}` : "their estimate"}</div>
      <div className="text-14 text-ink-secondary mt-1">They asked from their online estimate and did not write a message.</div>
    </>
  );
}

function RequestDetails({ item }) {
  if (isPhoneAsk(item)) return <CallRequestDetails item={item} />;
  const origin = REQUEST_ORIGIN[item.source];
  const meta = [origin || (item.source && `From ${inWords(item.source)}`), inWords(item.category), item.urgency === "urgent" && "urgent"]
    .filter(Boolean)
    .join(" · ");
  return (
    <>
      {item.subject && <div className="text-14 font-medium text-zinc-900 mt-1">{item.subject}</div>}
      {item.property?.address && (
        <div className="text-14 text-ink-secondary mt-1" data-testid="request-property">
          {item.property.label ? `${item.property.label} · ` : ""}{item.property.address}
          {item.property.isPrimary ? "" : " (secondary property)"}
        </div>
      )}
      {item.description && (origin
        ? <div className="text-14 text-zinc-800 mt-1">{item.description}</div>
        : <blockquote className="text-14 text-zinc-800 mt-1 border-l-2 border-zinc-300 pl-3">&ldquo;{item.description}&rdquo;</blockquote>)}
      {meta && <div className="text-14 text-ink-secondary mt-1">{meta}</div>}
    </>
  );
}

function BookingDetails({ item }) {
  return (
    <>
      {item.service && <div className="text-14 font-medium text-zinc-900 mt-1" data-testid="booking-service">{item.service}</div>}
      <div className="text-14 text-ink-secondary mt-1" data-testid="booking-where">
        They left at the card step of an estimate without finishing.
      </div>
    </>
  );
}

function ChatDetails({ item }) {
  return (
    <>
      <blockquote className="text-14 text-zinc-800 mt-1 border-l-2 border-zinc-300 pl-3 whitespace-pre-wrap break-words">
        &ldquo;{item.customerMessage}&rdquo;
      </blockquote>
      {item.summary && item.summary.trim() !== item.customerMessage.trim() && (
        <div className="text-14 text-zinc-800 mt-2 whitespace-pre-wrap break-words" data-testid="chat-summary">
          <span className="font-medium">What they asked for:</span> {item.summary}
        </div>
      )}
      {item.assistantReply && (
        <div className="text-14 text-ink-secondary mt-2">
          <span className="font-medium">Assistant replied:</span> {item.assistantReply}
        </div>
      )}
    </>
  );
}

// The whole portal thread behind a message item (the item's text is a cut
// preview), newest 50 first loaded, oldest at the top.
function WholeThread({ threadId }) {
  const [thread, setThread] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const load = async (before) => {
    setLoading(true);
    setError("");
    try {
      const page = await adminFetch(`/admin/portal-inbox/messages/${threadId}${before ? `?before=${encodeURIComponent(before)}` : ""}`);
      const messages = Array.isArray(page?.messages) ? page.messages : [];
      setThread((prev) => ({ messages: before && prev ? [...messages, ...prev.messages] : messages, hasMore: page?.hasMore === true }));
    } catch (err) {
      setError(isRateLimitError(err) ? RATE_LIMITED : "Could not load the thread. Try again.");
    } finally {
      setLoading(false);
    }
  };

  if (!thread) {
    return (
      <div className="mt-2">
        <Button type="button" density="comfortable" variant="ghost" disabled={loading} onClick={() => load()}>
          {loading ? "Loading…" : "Show whole thread"}
        </Button>
        {error && <div role="alert" className="text-14 text-alert-fg mt-1">{error}</div>}
      </div>
    );
  }
  return (
    <div className="mt-3 space-y-2 border-l-2 border-zinc-200 pl-3" data-testid={`portal-thread-${threadId}`}>
      {thread.hasMore && (
        <Button type="button" density="comfortable" variant="ghost" disabled={loading} onClick={() => load(thread.messages[0]?.createdAt)}>
          {loading ? "Loading…" : "Show earlier messages"}
        </Button>
      )}
      {thread.messages.map((m) => (
        <div key={m.id}>
          <div className="text-14 text-ink-tertiary">{m.direction === "outbound" ? (m.ai ? "Waves AI" : "Waves") : "Customer"} · {formatWhen(m.createdAt)}</div>
          <div className="text-14 text-zinc-900 whitespace-pre-wrap break-words">{m.body}</div>
          <MessageMediaV2 media={m.photos} />
        </div>
      ))}
      {error && <div role="alert" className="text-14 text-alert-fg">{error}</div>}
    </div>
  );
}

function MessageDetails({ item }) {
  return (
    <>
      <blockquote className="text-14 text-zinc-800 mt-1 border-l-2 border-zinc-300 pl-3 whitespace-pre-wrap break-words">
        &ldquo;{item.customerMessage}&rdquo;
      </blockquote>
      {item.lastAnswer && (
        <div className="text-14 text-ink-secondary mt-2">
          <span className="font-medium">Last answer:</span> {item.lastAnswer}
        </div>
      )}
      {item.aiReply && (
        <div className="text-14 text-ink-secondary mt-2" data-testid={`portal-ai-reply-${item.id}`}>
          {item.aiReply.handOff
            ? <span className="font-medium">Waves AI told them the team will answer after 8 AM.</span>
            : (<><span className="font-medium">Waves AI answered:</span> {item.aiReply.body}</>)}
        </div>
      )}
      <WholeThread threadId={item.id} />
    </>
  );
}

// How the customer was told about an answer saved in the portal.
function noticeLine(name, notice) {
  if (Number(notice?.pushAccepted) > 0) return `Sent to ${name} in the portal. They got a notice in the Waves app.`;
  if (notice?.text === "sent") return `Sent to ${name} in the portal. We texted them your answer.`;
  // The text may or may not have gone out (a provider timeout, a stop mid-send): no second text goes.
  if (notice?.text === "uncertain") return `Sent to ${name} in the portal. We could not confirm the text went out. Check their texts in Communications before you send another.`;
  // A retried click while the first try is still sending the text.
  if (notice?.text === "sending") return `Sent to ${name} in the portal. A text with your answer may be going out now. Check their texts in Communications before you send another.`;
  if (notice?.email === "sent") return `Sent to ${name} in the portal. We emailed them your answer.`;
  if (notice?.pending) return `Sent to ${name} in the portal. Their notice did not go out yet; we try again in a few minutes.`;
  if (notice?.text) return `Sent to ${name} in the portal, but we could not reach them by text or email.`;
  return `Sent to ${name} in the portal, but we could not reach them by app or email. Reply by text too.`;
}

// The answer box under a row. A request id belongs to the exact text it was
// made for: Send again after a failure, with the same text, is one answer (the
// server replays it); changed text gets a new id. The box is read-only while it
// sends.
// `onSending` tells the screen around it to leave this box open: its request id is what stops a second answer.
export function PortalReply({ item, answerByText, onSent, onCancel, onSending }) {
  const [draft, setDraft] = useState("");
  // GATE_PORTAL_ANSWER_TEXT: the way this form shows, sent with the answer only when it is the text way (none = the
  // push way, so a server without the field still takes the answer). The server refuses a new answer whose way
  // changed since (notice_way_changed); the form then shows the new way, and the staff press Send again.
  const [shownByText, setShownByText] = useState(Boolean(answerByText));
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  const requestRef = useRef(null);
  useEffect(() => {
    onSending?.(sending);
    return () => onSending?.(false);
  }, [sending, onSending]);

  const send = async () => {
    const text = draft.trim();
    if (!text || sending || inFlight.current) return;
    inFlight.current = true;
    if (requestRef.current?.text !== text) requestRef.current = { id: uuid(), text };
    setSending(true);
    setError("");
    try {
      const res = await adminFetch("/admin/portal-inbox/reply", {
        method: "POST",
        body: JSON.stringify({ kind: item.kind, id: item.id, body: text, requestId: requestRef.current.id, ...(shownByText ? { answerByText: true } : {}) }),
      });
      onSent(item, res);
    } catch (err) {
      if (err?.code === "notice_way_changed") setShownByText((shown) => !shown);
      // The service's refusals carry a code and words for staff (gone, inactive customer, empty, a changed way).
      setError(isRateLimitError(err) ? RATE_LIMITED : err?.code && err.message ? err.message : "Could not send. Try again.");
      inFlight.current = false;
      setSending(false);
    }
  };

  return (
    <div {...swipeHold(draft)} className="mt-3 space-y-2" data-testid={`portal-reply-${item.kind}-${item.id}`}>
      <Textarea
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        readOnly={sending}
        maxLength={REPLY_MAX}
        rows={4}
        density="comfortable"
        aria-label="Answer in the portal"
      />
      <div className="text-14 text-ink-secondary">
        {/* GATE_PORTAL_ANSWER_TEXT (the server's answerByText): where the answer's words go, before Send. */}
        {shownByText
          ? "We text them your answer as soon as you send it, at any hour. If no text can go, we email it."
          : "They get a notice in the Waves app, or an email with your answer when they don't have the app."}
      </div>
      <div className="grid grid-cols-2 gap-2 sm:flex">
        <Button type="button" density="comfortable" variant="ghost" disabled={sending} onClick={onCancel}>
          Cancel
        </Button>
        <Button type="button" density="comfortable" variant="primary" disabled={sending || !draft.trim()} onClick={send}>
          {sending ? "Sending…" : "Send in portal"}
        </Button>
      </div>
      {error && <ActionFeedback error>{error}</ActionFeedback>}
    </div>
  );
}

const DETAILS = { chat: ChatDetails, request: RequestDetails, booking: BookingDetails, message: MessageDetails };

function InboxRow({ item, busy, error, replies, answerByText, onHandled, onReply, onOpenCustomer, onSent }) {
  const Details = DETAILS[item.kind];
  const hasCustomer = Boolean(item.customer?.id);
  const canReply = Boolean(replyHref(item.customer));
  // They asked for a call and wrote nothing in the portal: Call takes the place of Reply in portal.
  const wantsCall = isPhoneAsk(item);
  const canPortalReply = replies && hasCustomer && !wantsCall && REPLY_KINDS.includes(item.kind);
  const [replying, setReplying] = useState(false);
  return (
    <div className="py-4 first:pt-0 last:pb-0" data-testid={`portal-row-${item.kind}-${item.id}`}>
      <div className="flex items-center gap-2 flex-wrap">
        <Badge tone="neutral">{rowLabel(item)}</Badge>
        <span className="text-14 font-medium text-zinc-900">{customerName(item.customer)}</span>
        <span className="text-14 text-ink-tertiary">{formatWhen(item.createdAt)}</span>
      </div>
      <Details item={item} />
      <div className="u-mobile-slider u-action-row mt-3 flex gap-2 md:flex-wrap">
        {wantsCall && (
          <CallBridgeLink styledButton className={buttonStyles({ density: "comfortable", variant: "primary" })} phone={item.customer.phone} customerName={customerName(item.customer)} customerIdHint={item.customer.id}>
            Call
          </CallBridgeLink>
        )}
        {canPortalReply && !replying && (
          <Button type="button" density="comfortable" variant="primary" onClick={() => setReplying(true)}>
            Reply in portal
          </Button>
        )}
        <Button type="button" density="comfortable" variant="primary" disabled={!canReply} title={canReply ? undefined : "No phone on file"} onClick={() => onReply(item)}>
          Reply by text
        </Button>
        <Button type="button" density="comfortable" variant="primary" disabled={busy} onClick={() => onHandled(item)}>
          {busy ? "Saving…" : "Done"}
        </Button>
        {item.kind === "booking" && item.estimateId && (
          <Link className={buttonStyles({ density: "comfortable", className: "no-underline" })} to={`/admin/estimates?estimateId=${encodeURIComponent(item.estimateId)}`}>Open the estimate</Link>
        )}
        <Button type="button" density="comfortable" variant="primary" disabled={!hasCustomer || item.customer.profileClosed} onClick={() => onOpenCustomer(item)}>
          Open customer
        </Button>
      </div>
      {replying && <PortalReply item={item} answerByText={answerByText} onSent={onSent} onCancel={() => setReplying(false)} />}
      {error && <ActionFeedback error className="mt-2">{error}</ActionFeedback>}
    </div>
  );
}

const olderTotal = (older) => older.chats + older.requests + (older.bookings || 0) + (older.messages || 0);
const OLDER_FIELD = { chat: "chats", request: "requests", booking: "bookings", message: "messages" };

function OlderLine({ older, cutoff, onClosed, children }) {
  // Closing everything at once stays with an admin.
  const isAdmin = !useIsTechnicianLogin();
  const total = olderTotal(older);
  const [confirm, confirmDialog] = useConfirmDialog();
  const [closing, setClosing] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");

  if (!total && !done) return null;

  const closeThem = async () => {
    if (!(await confirm("Close all older items? Complaints and cancellations stay open. Customers get no message.", { confirmLabel: "Close them" }))) return;
    setClosing(true);
    setError("");
    try {
      const res = await adminFetch("/admin/portal-inbox/close-older", {
        method: "POST",
        body: JSON.stringify({ cutoff }),
      });
      const closed = olderTotal({ chats: 0, requests: 0, ...res?.closed });
      setDone(`Closed ${plural(closed, "item", "items")}.`);
      onClosed();
    } catch (err) {
      setError(isRateLimitError(err) ? RATE_LIMITED : "Could not close them. Nothing changed.");
    } finally {
      setClosing(false);
    }
  };

  return (
    <div className="mt-4 pt-4 border-t border-zinc-200">
      {done && <div className="text-14 text-ink-secondary mb-2" role="status">{done}</div>}
      {total > 0 && (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-14 text-zinc-900">
              Older than 14 days: {plural(older.chats, "chat hand-off", "chat hand-offs")} and {plural(older.requests, "request", "requests")}
              {older.bookings > 0 && <>{" "}and {plural(older.bookings, "booking not finished", "bookings not finished")}</>}
              {older.messages > 0 && <>{" "}and {plural(older.messages, "portal message", "portal messages")}</>}
            </span>
            {isAdmin && <Button type="button" density="comfortable" variant="ghost" className="w-full sm:w-auto" disabled={closing} onClick={closeThem}>
              {closing ? "Closing…" : "Close all older"}
            </Button>}
          </div>
          {error && <ActionFeedback error className="mt-2">{error}</ActionFeedback>}
          {children}
        </>
      )}
      {confirmDialog}
    </div>
  );
}

// onCount(n): tells the page how many items are open in the last 14 days, so
// the tab label stays in step as rows are handled. onMutate: refreshes cross-tab badges after mutations.
export default function PortalInboxTabV2({ onCount, onMutate }) {
  const navigate = useNavigate();
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState("");
  // Rows with a Mark handled in flight. The ref guards a second click on the
  // same row synchronously; the state drives each row's busy button.
  const pendingKeys = useRef(new Set());
  const [busyKeys, setBusyKeys] = useState(() => new Set());
  const [rowErrors, setRowErrors] = useState({});
  // The last portal answer sent from this tab: how the customer was told.
  const [sentNote, setSentNote] = useState("");
  // Rows handled since the last load: when they empty a capped list that still
  // has more open items (total), the tab loads the next ones once.
  const handledSinceLoad = useRef(0);

  const loadSeq = useRef(0);
  const load = useCallback(() => {
    const seq = ++loadSeq.current;
    handledSinceLoad.current = 0;
    setLoadError("");
    return adminFetch("/admin/portal-inbox")
      .then((d) => {
        if (seq !== loadSeq.current) return;
        const items = d.items || [];
        setData({
          cutoff: d.cutoff,
          items,
          olderItems: d.olderItems || [],
          total: Number.isFinite(d.total) ? d.total : items.length,
          older: d.older || { chats: 0, requests: 0 },
          replies: d.replies === true, answerByText: d.answerByText === true,
        });
      })
      .catch((err) => { if (seq === loadSeq.current) setLoadError(isRateLimitError(err) ? RATE_LIMITED : "Could not load this list."); });
  }, []);

  useEffect(() => { load(); }, [load]);

  const openCount = data ? data.total : null;
  useEffect(() => { if (openCount !== null) onCount?.(openCount); }, [openCount, onCount]);
  useEffect(() => {
    if (!data || handledSinceLoad.current === 0) return;
    const recentOut = data.items.length === 0 && data.total > 0;
    // The older list is capped too: once its listed rows are all handled, load the next ones.
    const olderOut = data.olderItems.length === 0 && olderTotal(data.older) > 0;
    if (recentOut || olderOut) load();
  }, [data, load]);

  const rowKey = (item) => `${item.kind}:${item.id}`;

  const setBusy = (key, on) => setBusyKeys((prev) => {
    const next = new Set(prev);
    if (on) next.add(key); else next.delete(key);
    return next;
  });

  // A handled or answered row leaves the list once. When a portal reply answers a chat or request,
  // it also closes any sibling open portal message row for that customer server-side; drop those too.
  const dropRow = (item, { dropCustomerMessages = false } = {}) => {
    const key = rowKey(item);
    const customerId = dropCustomerMessages ? item.customer?.id : null;
    const matches = (row) => rowKey(row) === key || (customerId && row.kind === "message" && row.customer?.id === customerId);
    handledSinceLoad.current += 1;
    setData((prev) => {
      if (!prev) return prev;
      const nextItems = prev.items.filter((row) => !matches(row));
      const droppedRecent = prev.items.length - nextItems.length;
      const droppedOlder = prev.olderItems.filter(matches);
      if (!droppedRecent && !droppedOlder.length) return prev;
      const nextOlder = { ...prev.older };
      for (const row of droppedOlder) {
        const field = OLDER_FIELD[row.kind];
        nextOlder[field] = Math.max(0, (nextOlder[field] || 0) - 1);
      }
      return {
        ...prev,
        items: nextItems,
        total: Math.max(0, prev.total - droppedRecent),
        olderItems: droppedOlder.length ? prev.olderItems.filter((row) => !matches(row)) : prev.olderItems,
        older: nextOlder,
      };
    });
  };

  const handle = async (item) => {
    const key = rowKey(item);
    if (pendingKeys.current.has(key)) return;
    pendingKeys.current.add(key);
    setBusy(key, true);
    setRowErrors((prev) => ({ ...prev, [key]: "" }));
    try {
      const res = await markHandled(item);
      if (!DONE_STATUSES[item.kind].includes(handledStatus(item, res))) {
        // The customer wrote again after the message this row showed: reload, so the row carries their new
        // words and its next Mark handled covers them.
        const wroteAgain = item.kind === "message" && res?.open === true;
        setRowErrors((prev) => ({
          ...prev,
          [key]: wroteAgain ? "They wrote again after this. Their new words are shown now." : "This changed before you could mark it handled. It is still open.",
        }));
        if (wroteAgain) load();
        return;
      }
      dropRow(item);
      onMutate?.();
    } catch (err) {
      // A booking bell's Done answers 409 when the bell changed after this list loaded.
      const changed = item.kind === "booking" && err?.status === 409;
      const message = isRateLimitError(err)
        ? RATE_LIMITED
        : changed ? "This changed before you could mark it handled. It is still open." : "Could not mark this handled. Try again.";
      setRowErrors((prev) => ({ ...prev, [key]: message }));
    } finally {
      pendingKeys.current.delete(key);
      setBusy(key, false);
    }
  };

  const reply = (item) => {
    const href = replyHref(item.customer);
    if (href) navigate(href);
  };
  const openCustomer = (item) => navigate(`/admin/customers?customerId=${encodeURIComponent(item.customer.id)}`);
  // An answer saved in the portal closes the item it answers and any sibling open portal message for that customer.
  const sent = (item, res) => {
    dropRow(item, { dropCustomerMessages: item.kind !== "message" });
    setSentNote(noticeLine(customerName(item.customer), res?.notice));
    onMutate?.();
  };

  return (
    <div className="space-y-4">
      {data && data.total > data.items.length && (
        <p className="text-14 text-ink-secondary" role="status">
          Showing {data.items.length} of {data.total}.
        </p>
      )}
      {sentNote && (
        <p className="text-14 text-zinc-900" role="status" data-testid="portal-sent-note">{sentNote}</p>
      )}
      {loadError && <ActionFeedback error onRetry={load}>{loadError}</ActionFeedback>}
      <Card>
        <CardBody>
          {!data && !loadError ? (
            <div className="p-8 text-center text-ink-tertiary text-14">Loading&hellip;</div>
          ) : data && data.items.length === 0 ? (
            <div className="p-8 text-center text-14 text-ink-secondary">Nothing open from the last 14 days.</div>
          ) : data ? (
            <div className="divide-y divide-zinc-200">
              {data.items.map((item) => (
                <InboxRow
                  key={rowKey(item)}
                  item={item}
                  busy={busyKeys.has(rowKey(item))}
                  error={rowErrors[rowKey(item)]}
                  replies={data.replies}
                  answerByText={data.answerByText}
                  onHandled={handle}
                  onReply={reply}
                  onOpenCustomer={openCustomer}
                  onSent={sent}
                />
              ))}
            </div>
          ) : null}
          {data && (
            <OlderLine older={data.older} cutoff={data.cutoff} onClosed={() => { load(); onMutate?.(); }}>
              {data.olderItems.length > 0 && (
                <div className="mt-4">
                  {olderTotal(data.older) > data.olderItems.length && (
                    <p className="text-14 text-ink-secondary mb-3" role="status">
                      Showing {data.olderItems.length} of {olderTotal(data.older)} older items, newest first.
                    </p>
                  )}
                  <div className="divide-y divide-zinc-200" data-testid="portal-older-list">
                    {data.olderItems.map((item) => (
                      <InboxRow
                        key={rowKey(item)}
                        item={item}
                        busy={busyKeys.has(rowKey(item))}
                        error={rowErrors[rowKey(item)]}
                        replies={data.replies}
                        answerByText={data.answerByText}
                        onHandled={handle}
                        onReply={reply}
                        onOpenCustomer={openCustomer}
                        onSent={sent}
                      />
                    ))}
                  </div>
                </div>
              )}
            </OlderLine>
          )}
        </CardBody>
      </Card>
    </div>
  );
}
