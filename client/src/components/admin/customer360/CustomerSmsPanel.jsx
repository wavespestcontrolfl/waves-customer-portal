// The customer's text conversation without leaving the profile. Desktop: a
// side panel on the right edge; phone: a full-height sheet whose composer
// rides above the keyboard. Reuses the existing per-customer thread
// (GET /admin/customers/:id/comms), the canonical read writer
// (POST /admin/communications/messages/read) and the same send route the
// Communications composer uses (POST /admin/communications/sms). Lead
// outreach keeps POST /admin/leads/:id/send-sms for its lifecycle writes.
//
// Read rule: only inbound texts the server returned as unread are marked
// read, only after the thread loaded successfully, and only once the server
// acknowledges — the badge is told to refresh after that acknowledgement.
// Drafts are kept per customer in sessionStorage so switching profiles or
// closing the panel never loses typed text. Sends are single-flight and
// pinned to the customer the panel was opened for.
import { createContext, useContext, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { Button, Textarea } from "../../ui";
import { cn } from "../../ui/cn";
import useModalFocus from "../../../hooks/useModalFocus";
import useIsMobile from "../../../hooks/useIsMobile";
import useLockBodyScroll from "../../../hooks/useLockBodyScroll";
import { syncAdminViewportVars } from "../../../hooks/useAdminViewport";
import { isAcceptedSms } from "../../../utils/sms-delivery";
import { adminFetch } from "../../../utils/admin-fetch";
import { notifyUnreadChanged } from "../../../hooks/useUnreadConversations";
import { getAdminUser } from "../../../lib/adminAuth";
import { appendStaticLinkClause, bodyHasLink, buildCustomerLinkPrefill, combineAppendedDraft, consultationLineOf, removeLink, reviewEmailNote } from "../../../lib/composerLinks";
import { applyQuickReply, quickReplyDraftRows } from "../../../lib/scheduleQuickReplies";
import AuthenticatedCallAudio from "../AuthenticatedCallAudio";
import GreetingNameNote, { useGreetingNameCheck } from "../GreetingNameCheck";
import { deliveryLabel, formatDuration } from "./activity";
import { etDateString, formatETDate, formatETTime } from "../../../lib/timezone";
import { NUMBER_LABEL_MAP } from "../../../constants/phoneNumbers";

const NOOP = () => {};

function normalizeThreadRows(data, onSiteVisitId) {
  const rawRows = [...(data?.comms || (data?.messages || []).map((m) => ({ ...m, channel: "sms", deliveryStatus: m.status })))];
  return (onSiteVisitId ? rawRows.filter((m) => !m.customerId && !m.linkedCustomerId) : rawRows)
    .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
}

function resolveSmsIdentity(customer, useAdminComms, onSiteVisitId) {
  const customerId = !onSiteVisitId && customer?.id ? String(customer.id).trim() : "";
  const phone = customer?.phone || "";
  const phoneDigits = phone.replace(/\D/g, "");
  const phoneIdentity = phoneDigits.length === 10 && !phone.trim().startsWith("+") ? `1${phoneDigits}` : phoneDigits;
  const identity = onSiteVisitId
    ? (useAdminComms && phone ? `onsite:${onSiteVisitId}:${phoneIdentity}` : null)
    : (customerId || (useAdminComms && phone ? `phone:${phoneIdentity}` : null));
  return { customerId, phone, identity };
}

export function canMessageCustomer(customer, isAdmin = false) {
  const phone = String(customer?.phone || "").trim();
  if (!phone) return false;
  const id = customer?.id ? String(customer.id).trim() : "";
  return isAdmin === true || Boolean(id);
}

// Estimate contacts are historical snapshots after acceptance. Resolve the
// account's current phone before opening an account-scoped conversation.
export async function openEstimateMessages(estimate, openMessages) {
  try {
    if (!estimate.customerId) {
      openMessages?.({ firstName: estimate.customerName, phone: estimate.customerPhone });
      return;
    }
    const { customer } = await adminFetch(`/admin/customers/${estimate.customerId}/estimates-summary`);
    if (!customer?.phone) throw new Error("This customer has no current phone number.");
    openMessages?.({ id: customer.id, firstName: customer.first_name, lastName: customer.last_name, phone: customer.phone });
  } catch (err) {
    window.alert(err?.message || "Could not load the customer's current contact.");
  }
}

const REFRESH_MS = 30000;
const NEAR_BOTTOM_PX = 48;

const draftKey = (identity) => {
  const staffId = getAdminUser()?.id;
  return staffId ? `c360:sms-draft:${staffId}:${identity}` : null;
};
function readDraft(customerId) {
  try {
    return sessionStorage.getItem(draftKey(customerId) || "") || "";
  } catch {
    return "";
  }
}
function writeDraft(customerId, value) {
  try {
    const key = draftKey(customerId);
    if (!key) return;
    if (value) sessionStorage.setItem(key, value);
    else sessionStorage.removeItem(key);
  } catch {
    /* storage unavailable — the draft lives in state for this mount */
  }
}

// The exact consultation-invite LINE last inserted for this identity,
// remembered alongside the draft (pre-push Codex P1): every short link
// shares the same host, so combineAppendedDraft below used to sweep ANY
// line on that host — a pasted pay/review/estimate link, not just a prior
// consultation clause. Session-scoped like the draft itself.
const consultationLineKey = (identity) => {
  const staffId = getAdminUser()?.id;
  return staffId ? `c360:sms-consult-line:${staffId}:${identity}` : null;
};
function readConsultationLine(identity) {
  try {
    return sessionStorage.getItem(consultationLineKey(identity) || "") || "";
  } catch {
    return "";
  }
}
function writeConsultationLine(identity, value) {
  try {
    const key = consultationLineKey(identity);
    if (!key) return;
    if (value) sessionStorage.setItem(key, value);
    else sessionStorage.removeItem(key);
  } catch {
    /* storage unavailable — falls back to the wording+host heuristic */
  }
}

// The review request the schedule stop menu put in this draft (Phase 4, owner 2026-12-03): its link, the exact line,
// the inline review row it belongs to, whether the email goes too (Both), and the greeted text when the menu started
// the draft. Kept beside the draft so closing and reopening the sheet keeps it. It counts only while its link is in
// the draft: /sms refuses a reviewRequestId whose link is not in the body.
const reviewAskKey = (identity) => {
  const staffId = getAdminUser()?.id;
  return staffId ? `c360:sms-review-ask:${staffId}:${identity}` : null;
};
function readReviewAsk(identity) {
  try {
    return JSON.parse(sessionStorage.getItem(reviewAskKey(identity) || "") || "null");
  } catch {
    return null;
  }
}
function writeReviewAsk(identity, entry) {
  try {
    const key = reviewAskKey(identity);
    if (!key) return;
    if (entry) sessionStorage.setItem(key, JSON.stringify(entry));
    else sessionStorage.removeItem(key);
  } catch {
    /* storage unavailable — the review request lives in state for this mount */
  }
}
const liveReviewAsk = (entry, body) => (entry?.requestId && bodyHasLink(body, entry.url) ? entry : null);
// The send names the review row only while its link is in the body; Both also asks for the email.
function reviewSendFields(entry, body) {
  const live = liveReviewAsk(entry, body);
  if (!live) return {};
  return live.emailToo ? { reviewRequestId: live.requestId, reviewRequestEmail: true } : { reviewRequestId: live.requestId };
}

// The Email channel sent the review request, so its cooldown has started and /sms would refuse a send that still
// carries the menu's Text or Both link. That link comes out of the saved draft (the sheet is closed while the stop
// menu is open, so storage holds the only copy): the greeted text whole if the menu started the draft and it is
// unchanged, else the menu's line, then the address wherever bodyHasLink finds it, so the person's words stay. While
// the link is somehow still there, its review row stays tracked (without the email), so a send names it and /sms
// refuses it. Returns whether the link came out.
export function dropEmailedReviewLink(identity) {
  const entry = readReviewAsk(identity);
  const draft = readDraft(identity);
  if (!entry?.url || !bodyHasLink(draft, entry.url)) {
    writeReviewAsk(identity, null);
    return false;
  }
  const kept = draft.trim() === entry.prefill ? "" : draft.split(entry.line).join("");
  const next = removeLink(kept, entry.url).replace(/\n{3,}/g, "\n\n").trim();
  writeDraft(identity, next);
  const out = !bodyHasLink(next, entry.url);
  writeReviewAsk(identity, out ? null : { ...entry, emailToo: false });
  return out;
}

function stampLabel(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const day = etDateString(d);
  const today = etDateString();
  const time = formatETTime(d);
  if (day === today) return time;
  return `${formatETDate(d, { month: "short", day: "numeric" })}, ${time}`;
}

function MessageBubble({ m }) {
  const inbound = m.direction === "inbound";
  if (m.channel === "sms") {
    const receipt = inbound ? null : deliveryLabel(m.deliveryStatus);
    return (
      <div className={cn("flex", inbound ? "justify-start" : "justify-end")}>
        <div
          className={cn(
            "max-w-[85%] px-3.5 py-2.5 rounded-md border-hairline text-16 md:text-14 leading-normal",
            inbound ? "bg-zinc-50 text-zinc-900 border-zinc-200 rounded-bl-xs" : "bg-zinc-900 text-white border-zinc-900 rounded-br-xs",
          )}
        >
          <div className="whitespace-pre-wrap break-words">
            {(typeof m.body === "string" && m.body.trim() ? m.body : "") || (Array.isArray(m.media) && m.media.length ? `${m.media.length} photo${m.media.length === 1 ? "" : "s"}` : "")}
          </div>
          <div className={cn("flex items-center gap-2 mt-1 text-14", inbound ? "text-ink-tertiary" : "text-white/70")}>
            <span className="u-nums">{stampLabel(m.createdAt)}</span>
            {receipt ? <span className={cn(receipt.tone === "alert" && "text-red-200")}>{receipt.label}</span> : null}
          </div>
        </div>
      </div>
    );
  }
  const rec = (m.media || []).find((x) => x && x.type === "recording");
  const duration = formatDuration(m.durationSeconds ?? rec?.duration_seconds);
  const summary = m.aiSummary || null;
  return (
    <div className={cn("flex", inbound ? "justify-start" : "justify-end")}>
      <div className="max-w-[90%] px-3.5 py-2.5 bg-zinc-50 border-hairline border-zinc-200 rounded-md text-14">
        <div className="flex items-center gap-2 text-ink-secondary">
          <span className="font-medium text-zinc-900">{inbound ? "Incoming call" : "Outgoing call"}</span>
          {duration ? <span className="u-nums">{duration}</span> : null}
          {m.deliveryStatus && m.deliveryStatus !== "completed" ? <span>{String(m.deliveryStatus).replace(/-/g, " ")}</span> : null}
          {m.answeredBy ? <span>· {m.answeredBy}</span> : null}
        </div>
        {summary ? <div className="text-zinc-900 mt-1 whitespace-pre-wrap break-words">{summary}</div> : null}
        {(rec?.available || m.recordingSid) && (rec?.sid || m.recordingSid) ? (
          <AuthenticatedCallAudio recordingId={rec?.sid || m.recordingSid} className="mt-1.5 w-full h-9" />
        ) : null}
        <div className="u-nums text-14 text-ink-tertiary mt-1">{stampLabel(m.createdAt)}</div>
      </div>
    </div>
  );
}

// firstUrlIn / urlHost / consultationLineOf / combineAppendedDraft live in
// ../../../lib/composerLinks — shared with CommunicationsPageV2.jsx's own
// consultation re-insert handling (Codex #4709 P2). See that module for
// the reasoning (scheme-free links, no regex lookbehind for old Safari,
// the remembered-line/URL/wording+host fallback chain, footer dedup).

// initialDraft only SEEDS an empty draft — an existing per-identity draft
// (sessionStorage) wins over it, same as opening the panel fresh. A caller
// whose text must actually land in the box regardless of what's already
// there (Send consultation link) passes appendDraft instead: joined onto
// whatever draft already exists (existing, matching how the Communications
// composer's own Insert Link actions add a clause to the current body
// rather than silently losing it — CommunicationsPageV2 insertCustomerLinkLine).
//
// A stored draft already carrying an earlier consultation insert (the
// operator collapsed and re-expanded the row, or clicked the button twice)
// must not get a SECOND copy of the same invite appended below it
// (pre-push Codex P2) — this is the only appendDraft caller in this
// component today, so the prior clause is replaced in place rather than
// appended twice. Every short link shares the same short-link host
// (pre-push Codex P1), so "any line whose URL shares the new addition's
// host" is NOT unambiguously the prior consultation clause — it also
// matches a pasted pay/review/estimate link, which this used to silently
// delete. The exact line last inserted is remembered per identity
// (sessionStorage, alongside the draft itself) and only THAT line is
// removed; a wording+host match is a fallback for when nothing is
// remembered yet (a fresh session, or storage unavailable) — narrower than
// "same host alone" so an unrelated short link still survives on a first
// insert.
function resolveThreadUrl({ customerId, phone, isAdmin }) {
  if (customerId) {
    return isAdmin
      ? `/admin/customers/${encodeURIComponent(customerId)}/comms?limit=100`
      : `/admin/communications/log?customerId=${encodeURIComponent(customerId)}&limit=100`;
  }
  return `/admin/communications/log?phone=${encodeURIComponent(phone)}&limit=100`;
}

function buildFullConversationHref(customerId, phone, hasMessages, fromNumber = "") {
  const fromParam = fromNumber ? `&fromNumber=${encodeURIComponent(fromNumber)}` : "";
  if (customerId && hasMessages) {
    return `/admin/communications?thread=${encodeURIComponent(customerId)}${fromParam}#tab=sms`;
  }
  return `/admin/communications?phone=${encodeURIComponent(phone)}${customerId ? `&customerId=${encodeURIComponent(customerId)}` : ""}${fromParam}&action=sms#tab=sms`;
}

function buildHeaderSubtitle(subtitle, fromNumber) {
  if (subtitle) return subtitle;
  if (!fromNumber) return "";
  return `Sending from ${NUMBER_LABEL_MAP[fromNumber] || fromNumber}`;
}

function buildSmsRequestBody({ leadId, body, to, customerId, fromNumber, reviewAsk, onSiteVisitId }) {
  if (leadId) return { message: body, to };
  if (onSiteVisitId) {
    return {
      to,
      body,
      onSiteVisitId,
      ...(fromNumber ? { fromNumber } : {}),
      messageType: "manual",
    };
  }
  return {
    to,
    body,
    ...(customerId ? { customerId } : {}),
    ...(fromNumber ? { fromNumber } : {}),
    messageType: "manual",
    ...reviewSendFields(reviewAsk, body),
  };
}

const COMPOSER_BLUR_DELAY_MS = 150;
const VIEWPORT_RESYNC_DELAY_MS = 120;
const QUICK_REPLY_SCROLL_STEP_PX = 220;

function useComposerFocus(isMobile, open) {
  const [focused, setFocused] = useState(false);
  const blurTimerRef = useRef(null);
  const resyncTimerRef = useRef(null);

  const clearTimers = useCallback(() => {
    clearTimeout(blurTimerRef.current);
    clearTimeout(resyncTimerRef.current);
    blurTimerRef.current = null;
    resyncTimerRef.current = null;
  }, []);

  useEffect(() => {
    if (!open || !isMobile) {
      clearTimers();
      setFocused(false);
    }
    return clearTimers;
  }, [open, isMobile, clearTimers]);

  const onFocus = useCallback(() => {
    if (!isMobile) return;
    clearTimers();
    setFocused(true);
    syncAdminViewportVars();
    resyncTimerRef.current = setTimeout(syncAdminViewportVars, VIEWPORT_RESYNC_DELAY_MS);
  }, [isMobile, clearTimers]);

  const onBlur = useCallback(() => {
    if (!isMobile) return;
    clearTimeout(blurTimerRef.current);
    // Brief delay prevents mid-tap collapse when tapping Send or a chip.
    blurTimerRef.current = setTimeout(() => {
      blurTimerRef.current = null;
      setFocused(false);
    }, COMPOSER_BLUR_DELAY_MS);
  }, [isMobile]);

  const resetFocus = useCallback(() => {
    clearTimers();
    setFocused(false);
  }, [clearTimers]);

  return { focusedAttr: focused ? "true" : undefined, onFocus, onBlur, resetFocus };
}

function panelLayoutConfig(isMobile, layout) {
  const isMobileSheet = isMobile && layout === "sheet";
  if (isMobileSheet) {
    return {
      isMobileSheet: true,
      dataLayout: "sheet",
      panelClassName: "customer-sms-sheet customer-sms-mobile border-0 border-t border-solid border-zinc-200 shadow-xl overflow-hidden",
      panelStyle: undefined,
      backdropClassName: "fixed inset-0 z-[1049] bg-zinc-900/40 touch-none",
    };
  }
  if (isMobile) {
    return {
      isMobileSheet: false,
      dataLayout: "fullscreen",
      panelClassName: "inset-0 customer-sms-fullscreen customer-sms-mobile overflow-hidden",
      panelStyle: undefined,
      backdropClassName: null,
    };
  }
  return {
    isMobileSheet: false,
    dataLayout: "side-panel",
    panelClassName: "top-0 right-0 bottom-0 w-[420px] max-w-full border-0 border-l border-solid border-zinc-300 shadow-lg",
    panelStyle: undefined,
    backdropClassName: "fixed inset-0 z-[1049] bg-zinc-900/20",
  };
}

function CustomerSmsHeader({ name, phone, subtitle, fullConversationHref, sending, onLinkClick, onClose }) {
  return (
    <div className="customer-sms-header touch-none px-4 py-3 border-0 border-b border-solid border-zinc-200 shrink-0">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-16 font-medium text-zinc-900 truncate">{name}</div>
          <div className="customer-sms-header-meta u-nums text-14 text-ink-secondary truncate">{phone || "No mobile number on file"}</div>
        </div>
        <Link
          to={fullConversationHref}
          aria-disabled={sending || undefined}
          onClick={onLinkClick}
          className="text-14 text-zinc-900 underline underline-offset-2 whitespace-nowrap u-focus-ring rounded-xs"
        >
          Open full conversation
        </Link>
        <button
          type="button"
          onClick={onClose}
          disabled={sending}
          aria-label="Close messages"
          className="inline-flex items-center justify-center h-11 w-11 rounded-sm border-0 bg-transparent text-zinc-900 hover:bg-zinc-50 u-focus-ring"
        >
          <X size={20} strokeWidth={1.75} aria-hidden />
        </button>
      </div>
      {subtitle ? <div className="customer-sms-header-meta u-nums text-14 text-ink-secondary truncate mt-1">{subtitle}</div> : null}
    </div>
  );
}

function blurContainedFocus(container) {
  const activeEl = document.activeElement;
  if (activeEl instanceof HTMLElement && container?.contains(activeEl)) {
    activeEl.blur();
  }
}

function useKeepListAtBottom(open, identity) {
  const listRef = useRef(null);
  const nearBottomRef = useRef(true);
  const isNearBottom = () => {
    const el = listRef.current;
    if (!el) return true;
    return el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_BOTTOM_PX;
  };
  const scrollToBottom = () => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    nearBottomRef.current = true;
  };
  const onListScroll = () => {
    nearBottomRef.current = isNearBottom();
  };
  useEffect(() => {
    if (!open || typeof ResizeObserver !== "function") return undefined;
    const el = listRef.current;
    if (!el) return undefined;
    let prevHeight = el.clientHeight;
    const observer = new ResizeObserver(() => {
      const nextHeight = el.clientHeight;
      if (nextHeight < prevHeight && nearBottomRef.current) el.scrollTop = el.scrollHeight;
      prevHeight = nextHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [open, identity]);
  return { listRef, isNearBottom, scrollToBottom, onListScroll };
}

function useQuickReplyScroll(hasChips, chips, resetKey) {
  const stripRef = useRef(null);
  const [edges, setEdges] = useState({ left: false, right: false });
  const updateEdges = useCallback(() => {
    const el = stripRef.current;
    if (!el) return;
    const left = el.scrollLeft > 2;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setEdges((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);

  useEffect(() => {
    const el = stripRef.current;
    if (!el || !hasChips) return undefined;
    el.scrollLeft = 0;
    updateEdges();
    const onWheel = (event) => {
      if (event.shiftKey || el.scrollWidth <= el.clientWidth) return;
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      const before = el.scrollLeft;
      el.scrollLeft += event.deltaY;
      if (el.scrollLeft !== before) event.preventDefault();
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(updateEdges) : null;
    observer?.observe(el);
    return () => {
      el.removeEventListener("wheel", onWheel);
      observer?.disconnect();
    };
  }, [hasChips, chips, resetKey, updateEdges]);

  const scrollStep = (dir) => {
    const el = stripRef.current;
    if (!el) return;
    if (typeof el.scrollBy === "function") el.scrollBy({ left: dir * QUICK_REPLY_SCROLL_STEP_PX, behavior: "smooth" });
    else el.scrollLeft += dir * QUICK_REPLY_SCROLL_STEP_PX;
    updateEdges();
  };
  return { stripRef, edges, updateEdges, scrollStep };
}

function QuickReplyArrow({ direction, onStep }) {
  const isLeft = direction < 0;
  const Icon = isLeft ? ChevronLeft : ChevronRight;
  return (
    <button
      type="button"
      tabIndex={-1}
      aria-label={isLeft ? "Scroll quick replies left" : "Scroll quick replies right"}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => onStep(direction)}
      className={cn(
        "hidden md:inline-flex items-center justify-center absolute top-1/2 -translate-y-1/2 z-[2] h-8 w-8 rounded-full border-hairline border-zinc-300 bg-white text-zinc-900 shadow-sm hover:bg-zinc-50",
        isLeft ? "-left-2" : "-right-2",
      )}
    >
      <Icon size={16} aria-hidden />
    </button>
  );
}

function QuickReplyStrip({ chips, draft, sending, resetKey, onSelect }) {
  const hasChips = Array.isArray(chips) && chips.length > 0;
  const { stripRef, edges, updateEdges, scrollStep } = useQuickReplyScroll(hasChips, chips, resetKey);
  if (!hasChips) return null;
  const trimmedDraft = draft.trim();
  const twoRow = chips.length > 6;
  return (
    <div className="quick-reply-strip-wrap mb-2">
      {edges.left ? <div className="quick-reply-fade-left" aria-hidden="true" /> : null}
      {edges.right ? <div className="quick-reply-fade-right" aria-hidden="true" /> : null}
      {edges.left ? <QuickReplyArrow direction={-1} onStep={scrollStep} /> : null}
      {edges.right ? <QuickReplyArrow direction={1} onStep={scrollStep} /> : null}
      <div
        ref={stripRef}
        role="group"
        aria-label="Quick replies"
        onScroll={updateEdges}
        className={cn(
          "quick-reply-strip flex flex-nowrap items-center gap-2 overflow-x-auto -mx-4 px-4 py-1",
          twoRow && "quick-reply-strip--two-row",
        )}
      >
        {chips.map((chip) => {
          const active = trimmedDraft === chip.fullText;
          return (
            <button
              key={chip.id || chip.label}
              type="button"
              disabled={sending}
              aria-pressed={active}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onSelect(chip)}
              className={cn(
                "min-h-[44px] shrink-0 whitespace-nowrap rounded-full border-hairline px-3.5 text-14 font-medium transition-colors u-focus-ring disabled:opacity-50",
                active
                  ? "bg-zinc-900 border-zinc-900 text-white"
                  : "bg-zinc-50 border-zinc-300 text-zinc-900 hover:bg-zinc-100 active:bg-zinc-200",
              )}
            >
              {chip.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function CustomerSmsComposer({
  customerId,
  name,
  phone,
  draft,
  sending,
  sendError,
  sentNote,
  nameCheck,
  quickReplies,
  quickReplyResetKey,
  review,
  onDontEmail,
  onDraftChange,
  onQuickReplySelect,
  onComposerFocus,
  onComposerBlur,
  onSend,
  sendOnEnter,
}) {
  return (
    <div className="customer-sms-composer shrink-0 border-0 border-t border-solid border-zinc-200 px-4 pt-3">
      {phone ? (
        <>
          <QuickReplyStrip chips={quickReplies} draft={draft} sending={sending} resetKey={quickReplyResetKey} onSelect={onQuickReplySelect} />
          <label htmlFor="c360-sms-draft" className="sr-only">Message to {name}</label>
          <Textarea
            id="c360-sms-draft"
            data-dictation-channel="sms"
            data-dictation-customer-id={customerId || undefined}
            data-dictation-phone={phone || undefined}
            rows={quickReplyDraftRows(quickReplies, draft)}
            value={draft}
            onChange={(e) => onDraftChange(e.target.value)}
            onFocus={onComposerFocus}
            onBlur={onComposerBlur}
            onKeyDown={(e) => {
              // A phone keyboard has no Shift+Enter: Return adds a line there, and only the button sends.
              if (sendOnEnter && e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                onSend();
              }
            }}
            placeholder={sendOnEnter ? "Type a message… (Enter to send, Shift+Enter for a new line)" : "Type a message…"}
            className="text-16 customer-sms-textarea"
            disabled={sending}
          />
          <GreetingNameNote check={nameCheck} disabled={sending} />
          {review?.emailToo ? (
            <div role="status" className="flex items-center justify-between gap-3 mt-2 text-14 text-zinc-700">
              <span>Review email also goes out when you send.</span>
              <Button size="sm" variant="secondary" onMouseDown={(e) => e.preventDefault()} onClick={onDontEmail} disabled={sending} className="shrink-0">
                Don't email
              </Button>
            </div>
          ) : null}
          <div className="flex items-center justify-between gap-3 mt-2">
            <div className="min-w-0 text-14" aria-live="polite">
              {sendError ? <span className="text-alert-fg">{sendError}</span> : null}
              {!sendError && sentNote ? <span className="text-ink-secondary">{sentNote}</span> : null}
            </div>
            <Button onMouseDown={(e) => e.preventDefault()} onClick={onSend} disabled={sending || !draft.trim()} className="shrink-0">
              {sending ? "Sending…" : "Send text"}
            </Button>
          </div>
        </>
      ) : (
        <div className="text-14 text-ink-secondary">This customer has no mobile number on file, so a text cannot be sent.</div>
      )}
    </div>
  );
}

export default function CustomerSmsPanel({
  customer,
  open,
  onClose,
  onSent,
  onSendingChange,
  leadId,
  initialDraft = "",
  appendDraft = "",
  layout = "default",
  markReadOnOpen = true,
  isAdmin = true,
  subtitle = "",
  fromNumber,
  quickReplies = null, onSiteVisitId, link,
}) {
  const isMobile = useIsMobile();
  const useAdminComms = isAdmin === true;
  const notifySending = onSendingChange || NOOP;
  const layoutConfig = panelLayoutConfig(isMobile, layout);
  const { customerId, phone, identity } = resolveSmsIdentity(customer, useAdminComms, onSiteVisitId);
  useLockBodyScroll(open && Boolean(identity) && layoutConfig.isMobileSheet);
  const name = `${customer?.firstName || ""} ${customer?.lastName || ""}`.trim() || "Customer";

  const [messages, setMessages] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [draft, setDraft] = useState(() => (identity ? combineAppendedDraft(readDraft(identity) || initialDraft, appendDraft, readConsultationLine(identity)) : ""));
  // The latest draft, for the appendDraft effect to build on without a
  // setState updater (see that effect).
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState("");
  const [sentNote, setSentNote] = useState("");
  const [reviewAsk, setReviewAsk] = useState(() => (identity ? readReviewAsk(identity) : null));
  const [pendingNew, setPendingNew] = useState(0);
  const [liveNote, setLiveNote] = useState("");
  const nameCheck = useGreetingNameCheck({ customerId, text: draft, setText: (value) => onDraftChange(value) });

  const seqRef = useRef(0);
  const customerRef = useRef(identity);
  customerRef.current = identity;
  const sendingRef = useRef(false);
  const { listRef, isNearBottom, scrollToBottom, onListScroll } = useKeepListAtBottom(open, identity);
  const knownIdsRef = useRef(new Set());
  const composerFocus = useComposerFocus(isMobile, open);
  const panelRefHolder = useRef(null);
  const { resetFocus } = composerFocus;
  const close = useCallback(() => {
    if (sendingRef.current) return;
    blurContainedFocus(panelRefHolder.current); resetFocus(); onClose();
  }, [onClose, resetFocus]);
  const panelRef = useModalFocus(open, close);
  const bindPanelRef = (node) => { panelRef.current = node; panelRefHolder.current = node; };

  // Drop everything that belonged to the previous customer the moment the
  // id changes — a late response for the old customer is discarded by seq.
  useEffect(() => {
    seqRef.current += 1;
    setMessages([]);
    setLoaded(false);
    setLoadError("");
    setSendError("");
    setSentNote("");
    setPendingNew(0);
    setLiveNote("");
    setReviewAsk(identity ? readReviewAsk(identity) : null);
    knownIdsRef.current = new Set();
    const base = identity ? readDraft(identity) || initialDraft : "";
    draftRef.current = base;
    setDraft(base);
  }, [identity, initialDraft]);

  // appendDraft joins onto the draft the panel already holds — including
  // whatever the operator may have typed already, or an appendDraft-aware
  // mount the reset effect above (which does not know about appendDraft)
  // would otherwise clobber back to the plain seeded value in the SAME
  // post-mount effect flush. Started at a sentinel that never equals a
  // real appendDraft value, so this DOES fire on mount too — after the
  // reset effect's setDraft — and is guarded only against re-applying the
  // SAME value again on a later re-render that does not change it.
  const appliedAppendDraftRef = useRef(undefined);
  useEffect(() => {
    if (appendDraft && appendDraft !== appliedAppendDraftRef.current) {
      // No setState updater here (Codex #4709 P1): the next draft is
      // computed once from draftRef, then set and persisted synchronously,
      // so StrictMode's double-invoked updaters and re-run mount effects
      // can neither strip the wrong line nor lose an unpersisted append.
      const remembered = identity ? readConsultationLine(identity) : "";
      const next = combineAppendedDraft(draftRef.current, appendDraft, remembered);
      draftRef.current = next;
      setDraft(next);
      if (identity) {
        writeDraft(identity, next);
        writeConsultationLine(identity, consultationLineOf(appendDraft));
      }
    }
    appliedAppendDraftRef.current = appendDraft;
  }, [appendDraft, identity]);

  // A schedule stop-menu Quick link joins the draft once (same no-updater pattern as appendDraft). A newer link of a
  // kind the menu put in earlier takes the old one's place and keeps words the person added: the whole line while it
  // is untouched, else only the address, so picking the same link again changes nothing. Otherwise an empty draft
  // gets the greeted line, and typed text is kept with the line under it.
  const appliedLinkRef = useRef(null);
  useEffect(() => {
    if (!link || !identity) return;
    if (link !== appliedLinkRef.current) {
      appliedLinkRef.current = link;
      const old = link.replace;
      const current = draftRef.current;
      let next;
      if (old && current.includes(old.line)) next = current.split(old.line).join(link.line);
      else if (old && current.includes(old.url)) next = current.split(old.url).join(link.url);
      else if (current.trim()) next = appendStaticLinkClause(current, { url: link.url, clause: link.line });
      else next = buildCustomerLinkPrefill({ firstName: link.firstName, clause: link.line }) || link.line;
      draftRef.current = next;
      setDraft(next);
      writeDraft(identity, next);
      if (link.kind === "review_request") {
        const entry = { url: link.url, line: link.line, requestId: link.requestId, emailToo: link.emailToo, prefill: current.trim() ? null : next };
        setReviewAsk(entry);
        writeReviewAsk(identity, entry);
      }
    }
    // Every run: the reset effect above clears the note when StrictMode re-runs mount effects.
    setSentNote(link.note);
  }, [link, identity]);

  const markRead = useCallback(async (rows, forCustomerId, seq) => {
    if (!markReadOnOpen) return;
    const unreadIds = rows
      .filter((m) => m.channel === "sms" && m.direction === "inbound" && !m.isRead && m.id)
      .map((m) => m.id);
    if (!unreadIds.length) return;
    try {
      await adminFetch("/admin/communications/messages/read", {
        method: "POST",
        body: JSON.stringify({ messageIds: unreadIds }),
      });
      if (seq !== seqRef.current || customerRef.current !== forCustomerId) return;
      setMessages((prev) => prev.map((m) => (unreadIds.includes(m.id) ? { ...m, isRead: true } : m)));
      notifyUnreadChanged();
    } catch {
      /* unread stays unread; the next load or the inbox can mark it */
    }
  }, [markReadOnOpen]);

  const load = useCallback(async ({ silent = false } = {}) => {
    if (!identity) return;
    const seq = ++seqRef.current;
    const forCustomerId = identity;
    if (!silent) {
      setLoading(true);
      setLoadError("");
    }
    try {
      const data = await adminFetch(resolveThreadUrl({ customerId, phone, isAdmin: useAdminComms }));
      if (seq !== seqRef.current || customerRef.current !== forCustomerId) return;
      const rows = normalizeThreadRows(data, onSiteVisitId);
      const wasNearBottom = isNearBottom();
      const fresh = rows.filter((m) => m.id && !knownIdsRef.current.has(m.id));
      const hadAny = knownIdsRef.current.size > 0;
      knownIdsRef.current = new Set(rows.map((m) => m.id).filter(Boolean));
      setMessages(rows);
      setLoaded(true);
      setLoadError("");
      if (hadAny && fresh.length) {
        const inboundFresh = fresh.filter((m) => m.direction === "inbound").length;
        if (inboundFresh) setLiveNote(`${inboundFresh} new message${inboundFresh === 1 ? "" : "s"} from ${name}`);
        if (!wasNearBottom) setPendingNew((n) => n + fresh.length);
      }
      if (!hadAny || wasNearBottom) {
        requestAnimationFrame(scrollToBottom);
      }
      await markRead(rows, forCustomerId, seq);
    } catch (err) {
      if (seq !== seqRef.current || customerRef.current !== forCustomerId) return;
      setLoadError(err?.message || "Could not load messages");
    } finally {
      if (seq === seqRef.current && customerRef.current === forCustomerId) setLoading(false);
    }
  }, [identity, customerId, phone, useAdminComms, markRead, name, onSiteVisitId]);

  // Load on open; refresh on the bell's bounded cadence while open and
  // visible; refresh again when the tab regains focus. All listeners go
  // away on close or customer switch.
  useEffect(() => {
    if (!open || !identity) return undefined;
    load();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") load({ silent: true });
    }, REFRESH_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") load({ silent: true });
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      seqRef.current += 1; // any in-flight response is discarded
    };
  }, [open, identity, load]);

  const onDraftChange = (value) => {
    draftRef.current = value;
    setDraft(value);
    if (identity) writeDraft(identity, value);
    if (sendError) setSendError("");
    if (sentNote) setSentNote("");
  };

  const handleQuickReplyTap = (chip) => {
    if (sendingRef.current) return;
    const next = applyQuickReply(draftRef.current, chip, quickReplies);
    onDraftChange(next);
    setLiveNote(`${chip.label} reply inserted.`);
  };

  const dontEmailReview = () => {
    const entry = { ...reviewAsk, emailToo: false };
    setReviewAsk(entry);
    writeReviewAsk(identity, entry);
  };

  const send = async () => {
    const body = draft.trim();
    if (sendingRef.current || !body || !phone || !identity) return;
    const forCustomerId = identity;
    const to = phone;
    let sent = false;
    sendingRef.current = true;
    notifySending(true);
    setSending(true);
    setSendError("");
    setSentNote("");
    try {
      const result = await adminFetch(leadId ? `/admin/leads/${leadId}/send-sms` : "/admin/communications/sms", {
        method: "POST",
        body: JSON.stringify(buildSmsRequestBody({ leadId, body, to, customerId, fromNumber, reviewAsk, onSiteVisitId })),
      });
      if (!isAcceptedSms(result)) {
        throw new Error(result?.reason || result?.error || "Text was not handed to the provider. Your draft is retained.");
      }
      sent = true;
      if (customerRef.current === forCustomerId) {
        setDraft("");
        setReviewAsk(null);
        setSentNote(`Provider accepted; delivery is not yet confirmed.${reviewEmailNote(result.reviewEmail)}`);
      }
      writeDraft(forCustomerId, "");
      writeReviewAsk(forCustomerId, null);
      notifyUnreadChanged();
      onSent?.();
      if (customerRef.current === forCustomerId) await load({ silent: true });
    } catch (err) {
      if (customerRef.current === forCustomerId) setSendError(err?.message || "Text failed to send");
    } finally {
      sendingRef.current = false;
      notifySending(false, { sent });
      if (customerRef.current === forCustomerId) setSending(false);
    }
  };

  if (!open || !identity) return null;

  const fullConversationHref = buildFullConversationHref(customerId, phone, messages.length > 0, fromNumber);
  const headerSubtitle = buildHeaderSubtitle(subtitle, fromNumber);

  const panel = (
    <div
      ref={bindPanelRef}
      role="dialog"
      aria-modal="true"
      aria-label={`Messages with ${name}`}
      data-layout={layoutConfig.dataLayout}
      data-composer-focused={composerFocus.focusedAttr}
      tabIndex={-1}
      className={cn(
        "admin-shell-v2 fixed z-[1050] bg-white flex flex-col outline-none text-zinc-900",
        layoutConfig.panelClassName,
      )}
      style={layoutConfig.panelStyle}
    >
      <CustomerSmsHeader
        name={name}
        phone={phone}
        subtitle={headerSubtitle}
        fullConversationHref={fullConversationHref}
        sending={sending}
        onLinkClick={(event) => {
          if (sendingRef.current) {
            event.preventDefault();
            return;
          }
          close();
        }}
        onClose={close}
      />

      <div ref={listRef} onScroll={onListScroll} className="customer-sms-list flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 py-3 flex flex-col gap-2" aria-busy={loading}>
        {loading && !loaded ? <div className="text-14 text-ink-secondary text-center py-6" role="status">Loading messages…</div> : null}
        {loadError ? (
          <div role="alert" className="flex items-center justify-between gap-3 px-3 py-2 rounded-sm border-hairline border-zinc-300 bg-zinc-50 text-14">
            <span>{loaded ? "Could not refresh — showing the last loaded messages." : loadError}</span>
            <Button size="sm" variant="secondary" onClick={() => load()}>Retry</Button>
          </div>
        ) : null}
        {loaded && !messages.length && !loadError ? <div className="text-14 text-ink-secondary text-center py-6">No messages yet.</div> : null}
        {messages.map((m, i) => <MessageBubble key={m.id || i} m={m} />)}
      </div>

      {pendingNew > 0 ? (
        <div className="px-4 pb-2 shrink-0">
          <Button
            size="sm"
            variant="secondary"
            className="w-full"
            onClick={() => {
              setPendingNew(0);
              scrollToBottom();
            }}
          >
            {pendingNew} new message{pendingNew === 1 ? "" : "s"} — jump to latest
          </Button>
        </div>
      ) : null}
      <div role="status" aria-live="polite" className="sr-only">{liveNote}</div>

      <CustomerSmsComposer
        customerId={customerId} name={name}
        phone={phone}
        draft={draft}
        sending={sending}
        sendError={sendError}
        sentNote={sentNote}
        nameCheck={nameCheck}
        quickReplies={quickReplies} quickReplyResetKey={identity}
        review={liveReviewAsk(reviewAsk, draft)} onDontEmail={dontEmailReview}
        onDraftChange={onDraftChange} onQuickReplySelect={handleQuickReplyTap}
        onComposerFocus={composerFocus.onFocus} onComposerBlur={composerFocus.onBlur}
        onSend={send} sendOnEnter={!isMobile}
      />
    </div>
  );

  return createPortal(
    <>
      {layoutConfig.backdropClassName ? <div className={layoutConfig.backdropClassName} onClick={close} aria-hidden /> : null}
      {panel}
    </>,
    document.body,
  );
}


const ConversationContext = createContext(null);
export function useCustomerSms() { return useContext(ConversationContext); }

// Shared in-place SMS host mounted once in AdminLayoutV2 so opening a thread
// leaves page state mounted. Fails closed on role and closes cleanly on route
// transitions (deferring while a send is in flight so a text cannot double-send).
export function CustomerSmsProvider({
  children,
  isAdmin = false,
  markReadOnOpen,
  userId = null,
  routePathname = null,
  routeKey = null,
  navigationType = null,
}) {
  const effectiveIsAdmin = isAdmin === true;
  const effectiveMarkRead = markReadOnOpen !== undefined ? (effectiveIsAdmin && markReadOnOpen === true) : effectiveIsAdmin;
  const currentUserId = userId == null ? null : String(userId);
  const [conversation, setConversation] = useState(null);
  const sendingRef = useRef(false);
  const pendingRouteCloseRef = useRef(false);
  const prevRouteRef = useRef({ pathname: routePathname, key: routeKey });

  const open = useCallback((customer, options = {}) => {
    if (!canMessageCustomer(customer, effectiveIsAdmin)) return;
    const phone = String(customer.phone).trim();
    const id = customer.id ? String(customer.id).trim() : null;
    pendingRouteCloseRef.current = false;
    setConversation({
      ...options,
      customer: { ...customer, id, phone },
      openedByUserId: currentUserId,
    });
  }, [effectiveIsAdmin, currentUserId]);

  useEffect(() => {
    if (!conversation) return;
    if (conversation.openedByUserId !== currentUserId) {
      sendingRef.current = false;
      pendingRouteCloseRef.current = false;
      setConversation(null);
    }
  }, [conversation, currentUserId]);

  useEffect(() => {
    const prev = prevRouteRef.current;
    prevRouteRef.current = { pathname: routePathname, key: routeKey };
    if (!conversation) return;
    const pathnameChanged = routePathname !== null
      && prev.pathname !== null
      && routePathname !== prev.pathname;
    const popped = navigationType === "POP"
      && routeKey !== null
      && prev.key !== null
      && routeKey !== prev.key;
    if (!pathnameChanged && !popped) return;
    if (sendingRef.current) {
      pendingRouteCloseRef.current = true;
      return;
    }
    setConversation(null);
  }, [conversation, routePathname, routeKey, navigationType]);

  const handleSendingChange = useCallback((isSending, { sent = false } = {}) => {
    sendingRef.current = isSending;
    if (!isSending && pendingRouteCloseRef.current) {
      pendingRouteCloseRef.current = false;
      if (sent) setConversation(null);
    }
  }, []);

  const handleClose = useCallback(() => {
    pendingRouteCloseRef.current = false;
    setConversation(null);
  }, []);

  const active = conversation && conversation.openedByUserId === currentUserId ? conversation : null;
  let panel = null;
  if (active) {
    const { openedByUserId: _openedByUserId, ...panelProps } = active;
    panel = (
      <CustomerSmsPanel
        key={active.customer.id || active.customer.phone}
        {...panelProps}
        isAdmin={effectiveIsAdmin}
        markReadOnOpen={effectiveMarkRead}
        open
        onSendingChange={handleSendingChange}
        onClose={handleClose}
      />
    );
  }

  return (
    <ConversationContext.Provider value={open}>
      {children}
      {panel}
    </ConversationContext.Provider>
  );
}
