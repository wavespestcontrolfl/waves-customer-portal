import { usePhoneInbox, useReplyPages, useReplyLayout, requestInboxPreview, unpackInboxPage } from "../../hooks/usePhoneInbox";
import { usePhoneListReturn, usePhoneListPosition, PhoneListPreview, PhoneListLoading } from "../../hooks/usePhoneListReturn";
import { useTabReady } from "../../hooks/useMobileTabTiming";
// client/src/pages/admin/CommunicationsPageV2.jsx
// Monochrome V2 of CommunicationsPage. Strict 1:1 on endpoints, payloads,
// state shape, threading logic, unread tracking, and AI-draft flow.
//
// Endpoints preserved:
//   GET  /admin/communications/log[?search=...]
//   GET  /admin/communications/stats
//   POST /admin/communications/sms
//   POST /admin/communications/ai-draft
//   POST /admin/communications/rewrite-sms
//   GET  /admin/customers?search=...
//
// Scope: Full V2 redesign of all tabs. CallLogTabV2, SmsTemplatesTabV2,
// CSRCoachTabV2, EmailAutomationsPanelV2, and PushSettingsV2 each
// render here. The comms-v2 flag and V1 CommunicationsPage were
// retired; shared Twilio business-number constants (ALL_NUMBERS,
// REPLY_LINE_NUMBERS, NUMBER_LABEL_MAP) live in
// client/src/constants/phoneNumbers.js.
//
// Daily driver: Virginia (CSR) — 8 hrs/day. SMS thread view + outbound
// composer + AI-draft suggestion is the primary workflow. Unread tracking
// drives the inbox badge.
//
// Audit focus:
// - Threading logic: messages keyed by (customer phone, business
//   number) tuple. Confirm a customer texting from a new number doesn't
//   silently merge into a different customer's thread, and that a
//   customer with multiple historical numbers shows all threads.
// - Unread tracking: stats endpoint returns counts; client maintains
//   local optimistic decrement on view. Race with inbound webhook
//   (new SMS arrives while operator is reading) — does the badge get
//   stuck or double-count?
// - AI-draft (POST /ai-draft): how is the operator-edit-then-send flow
//   handled? If the operator edits the draft, do we still send the
//   edited version (not the AI's original)? Single-flight on send?
// - SMS send (POST /sms): single-flight against double-click. Empty /
//   whitespace-only body must not submit unless image attachments are ready.
//   mediaUrls path needs the attach endpoint to complete first
//   (multipart upload race).
// - AI auto-reply toggle: server-side state; if a customer replies
//   while toggling, who handles it? Confirm the toggle flips
//   atomically and the UI reflects the actual server state on
//   refresh.
// - Search bar query against /log?search=: debounce + abort to avoid
//   stale results on a fast typer.
// - Unicode / SMS segment counting: a long SMS or one with emojis
//   crosses a 160-char (GSM-7) or 70-char (UCS-2) boundary and gets
//   split + billed per segment. Worth checking the composer warns.
// - Twilio inbound webhook (server-side via twilio-webhook.js): spam
//   block + STOP/UNSUBSCRIBE handling + dual-write to legacy + unified
//   messages. This is the untrusted-input boundary — flag any
//   missing signature verification or path that creates customers
//   from arbitrary inbound numbers without rate-limiting.
import { renderWithDidYouMean } from "../../components/admin/DidYouMean";
import AiDraftMetaPanel, {
  AgentDraftRichExtras,
  buildCustomerLinkRequestBody,
  dispatchSuggestedAction,
  useRichAiDraft,
} from "./AiDraftMetaPanel";
import {
  describeMatchedRecipient,
  fetchRecipientMatches,
  isPhoneLikeRecipient,
  normalizeDirectPhoneInput,
  recipientSearchQuery,
  resolveRecipientSelection,
} from "../../lib/comms-recipient-search";
import ConversationRecords from "../../components/admin/ConversationRecords";
import GreetingNameNote, { useGreetingNameCheck } from "../../components/admin/GreetingNameCheck";
import {
  EMPTY_THREAD_ASSIST,
  SmsCustomerContextStrip,
  SmsInlinePendingDrafts,
  applyInlineDraftOutcome,
  extractThreadAssist,
  useThreadAssistRefresh,
} from "../../components/admin/SmsThreadAssistPanels";
import { isBrowserOffline, offlineBlockMessage } from "../../lib/adminOfflineCore";
import { isAcceptedSms, unansweredSmsReply } from "../../utils/sms-delivery";
import {
  applyMessageTriageFields,
  matchesReplyFilter,
  orderVisibleSmsThreads,
  reconcileIncomingTriageFields,
  resolveReplyToCreatedAt,
} from "../../lib/sms-inbox-order";
import {
  SmsTriageActionButton,
  SmsThreadSectionHeader,
  SmsThreadRowTriageButton,
  SmsWaitBadge,
  useSmsInboxTriage,
} from "../../components/admin/SmsInboxTriageControls";
import PhoneInboxControls, { phoneInboxSections } from "../../components/admin/PhoneInboxControls";
import PartnerHeadsUpBar, { usePartnerReferralHeadsUp } from "../../components/admin/PartnerHeadsUpBar";
const LINK_SHEET_GROUP_CAPTIONS = {
  customer: "Personal links — each one is looked up for this recipient",
  partners: "Local pros you refer out — inserts name, phone, and optional link",
  howto: HOW_TO_CAPTION,
  website: "Every wavespestcontrol.com page, synced nightly from the sitemap",
};
import "./staffInbox.css";
import React, {
  Suspense,
  useState,
  useEffect,
  useCallback,
  useMemo,
  useRef,
} from "react";
import { createPortal } from "react-dom";
import { lazyPanel } from "../../components/LazyPanel";
import useLinkLibrary from "../../hooks/useLinkLibrary";
import { STATIC_COMPOSER_LINKS, STATIC_BOOKING_LINKS, appendStaticLinkClause, staticLinkPresent, libraryLinkClause, combineAppendedDraft, consultationLineOf, removeConsultationClause, bodyHasLink, stripLinkLines, buildCustomerLinkPrefill, CUSTOMER_LINK_NOTES, reviewEmailNote } from "../../lib/composerLinks";
import {
  Bot,
  FileText,
  Inbox,
  Loader2,
  Link2,
  Mail,
  MessageSquare,
  MessagesSquare,
  Ban,
  Mic,
  MicOff,
  PhoneCall,
  ScanSearch,
  Sparkles,
  Zap,
  ClipboardList,
} from "lucide-react";
import { useLocation, useNavigate, useOutletContext } from "react-router-dom";
import { ALL_NUMBERS, NUMBER_LABEL_MAP, REPLY_LINE_NUMBERS } from "../../constants/phoneNumbers";
import LiveCallPanelV2 from "./LiveCallPanelV2";
import { MessageMediaV2 } from "../../components/admin/MessageMediaV2";
import { SmsTemplatesTabV2 } from "./CommunicationsTabsV2";
import { callViaBridge } from "../../components/admin/CallBridgeLink";
import InsertLinkSheet from "../../components/admin/InsertLinkSheet";
import HouseholdLinkStrip from "../../components/admin/HouseholdLinkStrip";

// Secondary channel tabs and the Customer 360 sheet stay out of the initial
// SMS bundle so texting opens without loading Email, Calls, or Customer 360.
const EmailPage = lazyPanel(() => import("./EmailPage"));
const WorkQueue = lazyPanel(() => import("./WorkQueue"));
const CallLogTabV2 = lazyPanel(() => import("./CallLogTabV2"));
const TriageInboxTabV2 = lazyPanel(() => import("./TriageInboxTabV2"));
const PortalInboxTabV2 = lazyPanel(() => import("./PortalInboxTabV2"));
const MessengerTabV2 = lazyPanel(() => import("./MessengerTabV2"));
const OwedTabV2 = lazyPanel(() => import("./OwedTabV2"));
const EmailTemplatesPanelV2 = lazyPanel(() => import("./EmailTemplatesPanelV2"));
const NotificationEventsTabV2 = lazyPanel(() => import("./NotificationEventsTabV2"));
const CallRoutingSettingsV2 = lazyPanel(() => import("../../components/admin/CallRoutingSettingsV2"));
const Customer360ProfileV2 = lazyPanel(
  () => import("../../components/admin/Customer360ProfileV2"),
  { dialog: "Customer profile" },
);
import { HOW_TO_CAPTION, HOW_TO_GUIDE_LINKS } from "../../lib/howToGuides";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import EmergencyContactsView from "../../components/tech/EmergencyContactsView";
import {
  Badge,
  Button,
  buttonStyles,
  Card,
  Checkbox,
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogFooter,
  Field,
  Input,
  Textarea,
  Select,
  cn,
} from "../../components/ui";
import { useCanAccessCalls } from "../../hooks/useStaffCallAccess";
import useRenderedTabBeacon from "../../hooks/useRenderedTabBeacon";
import SmsDictationAssist, { useSmsComposerDictation } from "../../components/admin/SmsDictationAssist";
import ReviewPraiseCardInline from "../../components/admin/ReviewPraiseCardInline";
import useSmsDraft from "../../hooks/useSmsDraft";
import { holdReloadWhileSending } from "../../lib/reloadHolds";
import { ActionFeedback } from "../../components/ui/ActionFeedback";
import { OfficeLikeButton, SmsLikeBadges } from "../../components/admin/SmsLikeControls";
import { smsLikeThread } from "../../lib/smsLikes";
import { notifyUnreadChanged } from "../../hooks/useUnreadConversations";
import {
  MMS_TOTAL_BUDGET_BYTES,
  fitImagesToBudget,
  formatBytes,
} from "../../utils/imageCompression";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

// Home-line PR 3: whether the composer may take the server's sender for a
// fresh text — no draft in progress (body, attachments, or a loaded draft)
// and no staff pick since the request: the line is still the one the
// request was made with, or the one the automatic customer-sender effect set
// (state.autoLine), which is initialization, not a staff choice.
// replaceableLines (from the server's answer) bounds it further: a current
// line that is not an office/main line — recruiting, tech, tracking — stays.
export function composerAcceptsServerSender(state, requestedLine, replaceableLines = null) {
  if (!state) return false;
  const line = state.line || "";
  if (state.explicitLine && line === state.explicitLine) return false;
  if (replaceableLines && line && !replaceableLines.includes(line)) return false;
  return !state.loadedDraft && !String(state.body || "").trim() && !state.attachmentCount
    && (line === (requestedLine || "") || (!!state.autoLine && line === state.autoLine));
}

function explicitLineForPhone(entry, phone) {
  if (!entry?.fromNumber || phoneKey(entry.phone) !== phoneKey(phone)) return "";
  return entry.fromNumber;
}

export function resolveThreadDeepLinkSender(search, fallbackNumber = "") {
  const explicit = findKnownWavesNumber(new URLSearchParams(search || "").get("fromNumber"));
  return { explicit, chosen: explicit || fallbackNumber };
}

function adminFetch(path, options = {}) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
    ...options,
  }).then(async (r) => {
    if (!r.ok) {
      let serverMsg = "";
      try {
        const body = await r.clone().json();
        serverMsg =
          body?.error || body?.reason || body?.message || body?.code || "";
      } catch {
        try {
          serverMsg = (await r.text()).trim();
        } catch {
          /* ignore */
        }
      }
      const err = new Error(serverMsg || `HTTP ${r.status}`);
      err.status = r.status;
      throw err;
    }
    if (r.status === 204) return null;
    return r.json();
  });
}

function timeAgo(dateStr) {
  if (!dateStr) return "";
  const d = new Date(dateStr);
  const mins = Math.floor((Date.now() - d) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days === 1) return "yesterday";
  if (days < 30) return `${days}d ago`;
  return d.toLocaleDateString();
}

function formatTimestamp(dateStr) {
  if (!dateStr) return "";
  const d = new Date(dateStr);
  const now = new Date();
  const isToday = d.toDateString() === now.toDateString();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const isYesterday = d.toDateString() === yesterday.toDateString();
  if (isToday)
    return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (isYesterday)
    return (
      "Yesterday " +
      d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    );
  return (
    d.toLocaleDateString([], { month: "short", day: "numeric" }) +
    " " +
    d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
  );
}

function phoneKey(value) {
  return String(value || "").replace(/\D/g, "").slice(-10);
}

// What reading a thread covers: its unread inbound texts, its conversations,
// and the newest loaded text as the boundary, so a text that lands after it
// stays unread.
function threadReadScope(thread) {
  const threadMessages = Array.isArray(thread?.messages)
    ? thread.messages
    : Array.isArray(thread?.messagesList)
      ? thread.messagesList
      : [];
  const unreadIds = threadMessages
    .filter((m) => m.direction === "inbound" && !m.isRead)
    .map((m) => m.id)
    .filter(Boolean);
  const conversationIds = [
    ...new Set([...(thread?.conversationIds || []), ...threadMessages.map((m) => m.conversationId)].filter(Boolean)),
  ];
  const readBefore = thread?.lastTimestamp || newestCreatedAt(threadMessages);
  return { unreadIds, conversationIds, readBefore };
}

function newestCreatedAt(list) {
  return list.reduce(
    (latest, m) => (!latest || new Date(m.createdAt) > new Date(latest) ? m.createdAt : latest),
    null,
  );
}

// A list Mark read waits this long so its Undo can take it back.
const LIST_READ_UNDO_MS = 5000;
// Message ids per request (about 8 KB of JSON).
const LIST_READ_ID_BATCH = 200;
// The browser gives all keepalive requests in flight one shared 64 KiB of
// body; list reads stay under this part of it.
const LIST_READ_KEEPALIVE_BUDGET = 48 * 1024;
// True when this body fits the keepalive budget, and then counts it in.
function takeKeepaliveBudget(bytesRef, body) {
  if (bytesRef.current + body.length > LIST_READ_KEEPALIVE_BUDGET) return false;
  bytesRef.current += body.length;
  return true;
}

// Does a list read cover this loaded text? Mark all read covers every inbound
// text up to its boundary except recruiting replies and blocked senders (the
// server leaves both unread); a row's Mark read covers that sender's texts up
// to the row's newest one (a row with no phone: its loaded texts).
function pendingReadCovers(pending, m) {
  if (!pending || m.direction !== "inbound") return false;
  if (pending.senderKey) {
    return smsMessageThreadKey(m) === pending.senderKey && new Date(m.createdAt) <= new Date(pending.readBefore);
  }
  if (pending.all) {
    return !String(m.messageType || "").startsWith("job_")
      && !pending.blockedKeys?.has(smsMessageThreadKey(m))
      && new Date(m.createdAt) <= new Date(pending.readBefore);
  }
  return pending.messageIds.includes(m.id);
}

function getInitials(nameOrPhone) {
  if (!nameOrPhone) return "?";
  const trimmed = String(nameOrPhone).trim();
  if (!trimmed) return "?";
  const hasLetters = /\p{L}/u.test(trimmed);
  if (!hasLetters) {
    const digits = trimmed.replace(/\D/g, "");
    return digits.slice(-2) || "#";
  }
  const parts = trimmed.split(/\s+/).filter(Boolean);
  const first = parts[0]?.[0] || "";
  const last = parts.length > 1 ? parts[parts.length - 1][0] : "";
  return (first + last).toUpperCase() || trimmed[0].toUpperCase();
}

function getCustomerOptionName(customer) {
  if (!customer) return "Customer";
  const first = customer.firstName || customer.first_name || "";
  const last = customer.lastName || customer.last_name || "";
  return (
    [first, last].filter(Boolean).join(" ") ||
    customer.name ||
    customer.phone ||
    "Customer"
  );
}

// Every Waves line a thread can be on: the picker's lines plus the reply-only
// lines (REPLY_LINE_NUMBERS), so a Text back or a thread on one of those
// replies from that same line.
const KNOWN_WAVES_NUMBERS = [...ALL_NUMBERS.flatMap((group) => group.numbers), ...REPLY_LINE_NUMBERS].map((n) => n.number);

function findKnownWavesNumber(value) {
  if (!value) return "";
  return KNOWN_WAVES_NUMBERS.find((number) => phoneKey(number) === phoneKey(value)) || "";
}

function EmergencyTabPanel() {
  const outletContext = useOutletContext();
  return (
    <EmergencyContactsView
      variant="communications"
      active
      reporterId={outletContext?.user?.id || null}
    />
  );
}

const SIMPLE_TABS = { queue: WorkQueue, owed: OwedTabV2, emergency: EmergencyTabPanel };

function ConversationReadError({ error }) {
  if (!error) return null;
  return <ActionFeedback error className="mb-3">{error}</ActionFeedback>;
}

function useVisitedTabs(initialTab, activeTab) {
  const [visited, setVisited] = useState(() => new Set([initialTab]));
  useEffect(() => {
    setVisited((prev) => (prev.has(activeTab) ? prev : new Set(prev).add(activeTab)));
  }, [activeTab]);
  return visited;
}

function CallsPanelMount({ isAdmin, visited, active, mobileActionTarget }) {
  if (!isAdmin || !visited) return null;
  return <div hidden={!active}><CallLogTabV2 active={active} mobileActionTarget={active ? mobileActionTarget : null} /></div>;
}
const TABS = [
  // Only show primary tabs allowed by the verified role.
  { key: "sms", label: "SMS", Icon: MessageSquare },
  // Non-customer field emergency contact book (owner 2026-12-19): primary tab
  // beside SMS for technicians, inside More for admins so the 4-tab admin bar
  // stays uncrowded. Strictly isolated from customers, SMS search, and Twilio.
  { key: "emergency", label: "Emergency", Icon: PhoneCall },
  { key: "queue", label: "Queue", Icon: Inbox, adminOnly: true },
  // Calls are owner-only (2026-10-02): a technician login gets no customer
  // calls — no call list, audio or transcript. The server refuses the reads.
  { key: "calls", label: "Calls", Icon: PhoneCall, adminOnly: true },
  { key: "email", label: "Email", Icon: Mail, adminOnly: true },
  // Open promises across calls (call_commitments) — staff-wide.
  { key: "owed", label: "Promises", Icon: ClipboardList },
  // Triage stays routable via #tab=triage for future office staff & alerts,
  // but hidden from the visible menu strip (owner 2026-12-01).
  { key: "triage", label: "Triage", Icon: Inbox, adminOnly: true, hiddenFromNav: true },
  // Management tabs below are owner-only (2026-08-25 role lockdown).
  {
    key: "templates",
    label: "Templates",
    Icon: FileText,
    adminOnly: true,
  },
  {
    key: "call_routing",
    label: "Routing",
    Icon: Bot,
    adminOnly: true,
  },
  {
    key: "events",
    label: "Automations",
    Icon: Zap,
    adminOnly: true,
  },
];
const PRIMARY_TAB_KEYS = new Set(["sms", "queue", "calls", "email"]);
function isPrimaryCommunicationsTab(item, isAdminRole) {
  return PRIMARY_TAB_KEYS.has(item.key) || (!isAdminRole && item.key === "emergency");
}
function parseCommunicationsHashTab(hashValue, tabs) {
  const raw = String(hashValue || "").replace(/^#/, "");
  if (!raw) return { nextTab: "sms", templateKind: null };
  const nextTab = new URLSearchParams(raw).get("tab");
  if (!nextTab) return null;
  if (nextTab === "email_templates") return { nextTab: "templates", templateKind: "email" };
  return {
    nextTab: tabs.some((item) => item.key === nextTab) ? nextTab : "sms",
    templateKind: nextTab === "templates" ? "sms" : null,
  };
}
// The Portal and Messenger tabs. Each summary endpoint's count rides in the tab label. Listed in
// nav-insertion order: `after` names the anchor tabs, the first one present wins.
//  - Portal: what customers asked for inside the customer portal and nobody answered.
//    Owner-only, right after Triage.
//  - Messenger: the Facebook page's Messenger threads. Every staff role (the server
//    scopes a technician to their own customers); right after Portal, else Triage, else SMS.
const INBOX_TABS = [
  { tab: { key: "portal", label: "Portal", Icon: MessagesSquare, adminOnly: true }, Component: PortalInboxTabV2, summary: "/admin/portal-inbox/summary", countField: "count", after: ["triage"] },
  { tab: { key: "messenger", label: "Messenger", Icon: MessagesSquare }, Component: MessengerTabV2, summary: "/admin/messenger/summary", countField: "unanswered", after: ["portal", "triage", "sms"] },
];
// A tab placed right after the first of `anchors` that is in the nav.
function insertTabAfter(tabs, tab, anchors) {
  const index = anchors.map((key) => tabs.findIndex((t) => t.key === key)).find((i) => i >= 0);
  const at = index === undefined ? 0 : index + 1;
  return [...tabs.slice(0, at), tab, ...tabs.slice(at)];
}
const SMS_LOG_PAGE_SIZE = 500;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Short reviewer-facing labels for an Agent Review draft's intended_actions
// (Codex r3 P1) — the promise a reviewer must see BEFORE sending copy that
// commits to it. "none" carries no promise and is never shown; an unknown
// type (a future action the drafter added) falls back to its raw string
// rather than disappearing silently.
const INTENDED_ACTION_LABELS = {
  escalate: "escalate to staff",
  book_appointment: "book appointment",
  send_payment_link: "send payment link",
  send_portal_link: "send portal link",
  send_estimate_link: "send estimate link",
};
// An escalation's note names the actual work the outgoing copy promises, so
// the reviewer sees it (Codex r7): known notes get their own instruction,
// any other note is shown as written.
const INTENDED_ACTION_NOTE_LABELS = {
  send_reservice_link: "text their free re-service booking link",
  cancel_request: "process the cancellation request",
  followup_promised: "own the promised follow-up",
};
function intendedActionLabel(action) {
  const type = typeof action === "string" ? action : action?.type;
  const note = typeof action === "string" ? "" : String(action?.note || "").trim();
  const base = INTENDED_ACTION_LABELS[type] || type;
  if (!note) return base;
  return `${base}: ${INTENDED_ACTION_NOTE_LABELS[note] || note}`;
}

// ── V2 helpers ────────────────────────────────────────────────

function smsThreadKey(phone) {
  const value = String(phone || "").trim();
  const digits = value.replace(/\D/g, "");
  if (!digits) return "unknown";
  return /^1\d{10}$/.test(digits) || (!value.startsWith("+") && digits.length === 10)
    ? digits.slice(-10)
    : `+${digits}`;
}

// The visit ids of the tracked reschedule / appointment links that are still IN the body. Judged at the
// synchronous send boundary (the cleanup effects run after render): a link the operator deleted no longer
// carries its visit id. The server also resolves the body itself; this is the additional input.
export function trackedVisitIdsInBody(body, resched, customerLinks) {
  const appointment = customerLinks?.appointment;
  return [
    resched && bodyHasLink(body, resched.url) ? resched.visitId : null,
    appointment && bodyHasLink(body, appointment.url) ? appointment.visitId : null,
  ].filter(Boolean);
}

function smsMessageMatchesLine(message, lineNumber) {
  const lineKey = phoneKey(lineNumber);
  if (!lineKey || !message) return false;
  const messageLine = message.direction === "inbound" ? message.to : message.from;
  return phoneKey(messageLine) === lineKey;
}

function validLogPage(data) {
  return Array.isArray(data?.messages) && !data.error;
}

function shouldClosePendingThread(logData, openPhone) {
  if (!openPhone) return false;
  const openKey = smsThreadKey(openPhone);
  if (!openKey || (logData.hasMore && logData.confirmedAbsentPeerKey !== openKey)) return false;
  return !logData.messages.some((message) => smsMessageThreadKey(message) === openKey);
}

// The extra row from the log's existing hasMore check anchors the next page.
function consecutivePages(previous, next) {
  return previous.replyVersion === next.replyVersion
    && (previous.replyNextId === undefined || previous.replyNextId === (next.messages[0]?.id ?? null));
}

// One log response from several refreshed pages.
export function mergeRefreshedLogPages(pages, loadedPageCount) {
  if (pages.some((data, i) => !validLogPage(data) || (i > 0 && !consecutivePages(pages[i - 1], data)))) {
    return { error: "One or more message pages could not be refreshed." };
  }
  return {
    replyVersion: pages[0]?.replyVersion, replyNextId: pages.at(-1)?.replyNextId,
    messages: mergeSmsMessages([], pages.flatMap((pageData) => pageData.messages)),
    hasMore: !!pages.at(-1)?.hasMore,
    page: pages.at(-1)?.page || loadedPageCount,
  };
}

// Reuse the new page when a shift requires reloading earlier pages.
async function loadLogPages({ requested, pageAt, page, count, previous }) {
  const refresh = async (last) => {
    const pages = await Promise.all(Array.from({ length: count }, (_, i) =>
      last && i + 1 === count ? last : pageAt(i)));
    return mergeRefreshedLogPages(pages, count);
  };
  if (count > page) return refresh();
  const next = await requested();
  if (!previous || !validLogPage(next) || consecutivePages(previous, next)) return next;
  return { ...await refresh(next), replacePages: true };
}

function latestIncomingByThreadKey(incoming) {
  const byKey = new Map();
  for (const m of incoming) {
    if (!m || m.customerId || m.linkedCustomerId) continue;
    const key = smsMessageThreadKey(m);
    const prev = byKey.get(key);
    if (!prev || (Date.parse(m.createdAt) || 0) >= (Date.parse(prev.createdAt) || 0)) byKey.set(key, m);
  }
  return byKey;
}

function reconcileHouseholdFromIncoming(merged, incoming) {
  const byKey = latestIncomingByThreadKey(incoming);
  if (!byKey.size) return merged;
  return merged.map((m) => {
    if (!m || m.customerId || m.linkedCustomerId) return m;
    const fresh = byKey.get(smsMessageThreadKey(m));
    if (!fresh) return m;
    const nextHc = fresh.householdContact || null;
    if (!m.householdContact && !nextHc) return m;
    return {
      ...m,
      householdContact: nextHc,
      customerName: nextHc ? (fresh.customerName || m.customerName) : (fresh.customerName || null),
    };
  });
}

function mergeSmsMessages(existing, incoming, { reconcileHousehold = false } = {}) {
  const merged = [...new Map([...existing, ...incoming].map((message) => [message.id, message])).values()]
    .sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0));
  const triaged = reconcileIncomingTriageFields(merged, incoming);
  return reconcileHousehold ? reconcileHouseholdFromIncoming(triaged, incoming) : triaged;
}

function smsMessageThreadKey(message) {
  const contactPhone = message?.direction === "outbound" ? message.to : message?.from;
  return smsThreadKey(contactPhone);
}

function StatCardV2({ label, value, sub, active, alert, onClick }) {
  const clickable = typeof onClick === "function";
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={!clickable}
      aria-pressed={clickable ? Boolean(active) : undefined}
      className={cn(
        "min-h-[44px] inline-flex items-center gap-2 px-3 py-2 rounded-[10px] border text-left text-14 transition-colors",
        clickable && "cursor-pointer",
        !clickable && "cursor-default",
        active
          ? "bg-[color:var(--waves-ice)] border-[color:var(--waves-ice-border)] text-[color:var(--waves-ocean)] font-semibold"
          : alert
            ? "bg-[color:var(--waves-tint-alert-bg)] border-[color:var(--waves-tint-alert-border)] text-ink-primary hover:bg-[color:var(--surface-hover)]"
            : "bg-[color:var(--surface-primary)] border-[color:var(--border-default)] text-ink-secondary hover:bg-[color:var(--surface-hover)]",
      )}
    >
      <span className="min-w-0 break-words">{label}</span>
      <span
        className={cn(
          "u-nums font-semibold shrink-0",
          alert ? "text-alert-fg" : active ? "text-[color:var(--waves-ocean)]" : "text-ink-primary",
        )}
      >
        {value}
      </span>
      {sub && <span className="text-14 text-ink-tertiary">{sub}</span>}
    </button>
  );
}

function StatusBadgeV2({ status }) {
  if (!status) return null;
  const strong = status === "delivered" || status === "received";
  const alert = status === "failed";
  return (
    <Badge tone={alert ? "alert" : strong ? "strong" : "neutral"}>
      {status}
    </Badge>
  );
}

function SmsDeliveryReceiptV2({ status, readAt }) {
  const normalized = String(status || "").toLowerCase();
  if (readAt) {
    return `Read internally ${formatTimestamp(readAt)}`;
  }
  if (!normalized) return null;
  if (normalized === "delivered") return "Delivered";
  if (normalized === "sent") return "Sent to carrier";
  if (normalized === "queued" || normalized === "accepted") return "Queued";
  if (normalized === "undelivered") return "Undelivered";
  if (normalized === "failed") return "Failed";
  return normalized.replace(/_/g, " ");
}

function TypeBadgeV2({ type }) {
  if (!type) return null;
  return <Badge tone="neutral">{type.replace(/_/g, " ")}</Badge>;
}

// The newest inbound row of a thread, as the reply context a thread-level
// "Text back" carries.
function latestInboundContext(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const unansweredReply = unansweredSmsReply(messages);
  if (unansweredReply) {
    const matched = list.find((m) => m && m.id === unansweredReply.messageId);
    return {
      messageId: unansweredReply.messageId,
      messageType: unansweredReply.messageType,
      createdAt: matched?.createdAt || null,
    };
  }
  const inbound = list.filter((m) => m && m.direction === "inbound");
  if (!inbound.length) return null;
  const latest = inbound.reduce((a, b) => (new Date(b.createdAt || 0) > new Date(a.createdAt || 0) ? b : a));
  return { messageId: latest.id, messageType: latest.messageType, createdAt: latest.createdAt || null };
}

function SmsLogItemV2({ msg: m, onReply }) {
  // "Call back" rides the owner-only call bridge: a technician gets no button.
  const canCall = useCanAccessCalls();
  const [expanded, setExpanded] = useState(false);
  const isLong = m.body && m.body.length > 80;
  const hasMedia = Array.isArray(m.media) && m.media.length > 0;
  const contactPhone = m.direction === "outbound" ? m.to : m.from;
  const ourNumber = m.direction === "outbound" ? m.from : m.to;
  const contactLabel = m.customerName || contactPhone;
  return (
    <div
      className="py-2.5 border-b border-hairline border-zinc-200 cursor-pointer"
      onClick={() => setExpanded(!expanded)}
    >
      {" "}
      <div className="flex items-start gap-2.5">
        {" "}
        <span
          className={cn(
            "text-14 leading-5 flex-shrink-0 w-5 text-center",
            m.direction === "outbound" ? "text-zinc-900" : "text-ink-secondary",
          )}
          aria-hidden
        >
          {m.direction === "outbound" ? "↑" : "↓"}
        </span>{" "}
        <div className="flex-1 min-w-0">
          {" "}
          <div className="flex items-center gap-2 flex-wrap mb-0.5">
            {" "}
            <span className="font-mono text-ui-body text-ink-secondary u-nums">
              {m.from} → {m.to}
            </span>
            {m.customerName && (
              <span className="text-ui-body text-zinc-900">({m.customerName})</span>
            )}
          </div>{" "}
          <div
            className={cn(
              "text-ui-body leading-normal break-words",
              expanded
                ? "whitespace-pre-wrap text-zinc-900"
                : "text-ink-secondary",
            )}
          >
            {m.body
              ? expanded
                ? m.body
                : isLong
                  ? m.body.slice(0, 80) + "…"
                  : m.body
              : hasMedia
                ? `${m.media.length} photo${m.media.length === 1 ? "" : "s"}`
                : ""}
          </div>
          {expanded && <MessageMediaV2 media={m.media} />}
        </div>{" "}
        <div className="flex flex-col items-end gap-1 flex-shrink-0">
          {" "}
          <div className="flex gap-1">
            {" "}
            <StatusBadgeV2 status={m.status} />{" "}
            <TypeBadgeV2 type={m.messageType} />{" "}
          </div>{" "}
          <span className="font-mono text-ui-body text-ink-tertiary">
            {timeAgo(m.createdAt)}
          </span>{" "}
        </div>{" "}
      </div>
      {expanded && (
        <div className="mt-2 ml-7 flex flex-wrap gap-2">
          {contactPhone && canCall && (
            <Button
              size="sm"
              variant="secondary"
              onClick={(e) => {
                e.stopPropagation();
                callViaBridge(contactPhone, contactLabel, ourNumber, m.linkedCustomerId || m.customerId);
              }}
            >
              <PhoneCall size={13} strokeWidth={1.75} className="mr-1.5" aria-hidden />
              Call back
            </Button>
          )}
          {contactPhone && (
            <Button
              size="sm"
              variant="primary"
              onClick={(e) => {
                e.stopPropagation();
                onReply(contactPhone, ourNumber, m.customerId, { messageId: m.id, messageType: m.messageType, createdAt: m.createdAt || null });
              }}
            >
              <MessageSquare size={13} strokeWidth={1.75} className="mr-1.5" aria-hidden />
              Text back
            </Button>
          )}
          <Button
            size="sm"
            variant="secondary"
            onClick={(e) => {
              e.stopPropagation();
              navigator.clipboard.writeText(m.body || "");
            }}
          >
            Copy
          </Button>{" "}
        </div>
      )}
    </div>
  );
}

// A thread whose inbound texts carry an enforced spam
// verdict (tagged here, or silenced by the auto screen) offers "Not spam"
// instead of "Mark spam"; the tag keeps the texts and only silences alerts.
// A tagged sender counts even when no text carries a verdict (a photo-only
// thread: photos are never stamped), so the tag can always be undone.
function spamTagState(thread, { canAct }) {
  const spamTagged = Array.isArray(thread.messages)
    && thread.messages.some((m) => m.senderSpamTagged === true
      || (m.direction === "inbound" && m.spamEnforced === true));
  // Not spam is offered even once the number belongs to a customer (Codex P2 on
  // #7457): the webhook stops silencing a customer's new texts, but texts
  // silenced before the link stay silenced until someone undoes them. Only
  // Mark spam is limited to threads with no customer.
  return { spamTagged, canNotSpam: spamTagged && canAct };
}

// The label on a received text the spam check or a tag
// silenced (display only; any enforced verdict sets it).
function SpamLabel({ message }) {
  if (message.direction === "outbound" || message.spamEnforced !== true) return null;
  return (
    <span className="text-ui-body uppercase tracking-label text-ink-tertiary">
      Spam · no alert sent
    </span>
  );
}

function mergeThreadIdentity(thread, m) {
  const directId = m.linkedCustomerId || m.customerId;
  const matchedHousehold = m.householdContact && (!directId || String(m.householdContact.customerId) === String(directId))
    ? m.householdContact
    : null;
  if (directId || matchedHousehold) {
    thread.customerId = m.customerId || null;
    thread.linkedCustomerId = m.linkedCustomerId || null;
    thread.householdContact = matchedHousehold;
    thread.profileCustomerId = directId || matchedHousehold.customerId;
    if (m.customerName) thread.customerName = m.customerName;
    return;
  }
  if (thread.householdContact) {
    thread.householdContact = null;
    thread.profileCustomerId = null;
    thread.customerName = m.customerName || null;
  } else if (m.customerName) {
    thread.customerName = m.customerName;
  }
}
const profileCustomerIdOf = (t) => t.profileCustomerId || t.linkedCustomerId || t.customerId || t.householdContact?.customerId || null;
function applyRefreshedHouseholdMessages(refreshedMessages, setMessages, loadData, searchRef) {
  if (Array.isArray(refreshedMessages) && refreshedMessages.length) {
    setMessages((prev) => mergeSmsMessages(prev, refreshedMessages, { reconcileHousehold: true }));
  }
  void loadData(searchRef.current, { refresh: true });
}

function ThreadLockNotice({ threadLock, onOverride }) {
  if (!threadLock) return null;
  return (
    <div className="grid grid-cols-[1fr_auto] md:flex items-center gap-x-2 px-3 py-2 bg-zinc-50 border-hairline border-zinc-900 rounded-sm mb-3">
      <Badge tone="strong" className="justify-self-start">Locked</Badge>
      <span className="col-span-2 row-start-2 text-ui-label text-zinc-900 flex-1 min-w-0 break-words">
        Replying from <strong>{threadLock.label}</strong>{" "}to continue
        thread with {threadLock.contactPhone}
      </span>
      <Button
        variant="ghost"
        onClick={onOverride}
        className="text-ui-body md:text-ui-caption min-h-[44px] md:min-h-0 inline-flex items-center px-2 text-ink-secondary underline hover:text-zinc-900 u-focus-ring"
      >
        Override
      </Button>
    </div>
  );
}

// A phone thread can cover several accounts. Never seed a booking from
// the displayed name, a household guess or only the newest message.
function threadCustomerMatches({ thread, isAdmin, toNumber, selectedCustomerId }) {
  const id = thread?.customerId;
  if (!isAdmin || !id || !thread.customerName || !Array.isArray(thread.messages) || !thread.messages.length) return false;
  if (!/^[A-Za-z0-9_-]+$/.test(id) || spamTagState(thread, { canAct: false }).spamTagged) return false;
  if (selectedCustomerId && selectedCustomerId !== id) return false;
  if (toNumber && smsThreadKey(toNumber) !== smsThreadKey(thread.contactPhone)) return false;
  if (!thread.messages.every((message) => message.customerId === id
    && (!message.linkedCustomerId || message.linkedCustomerId === id)
    && (!message.householdContact || message.householdContact.customerId === id))) return false;
  return true;
}

function threadBookingHref({ thread, ...identity }) {
  if (!threadCustomerMatches({ thread, ...identity })) return null;
  if (!thread.messages.some((message) => message.direction === "inbound")) return null;
  const id = thread.customerId;
  return `/admin/dispatch?tab=schedule&customer=${encodeURIComponent(id)}&chooseTime=1`;
}

// The composer can outlive the open conversation. Recheck the phone thread
// after Text back as well, including other accounts on a shared number.
function conversationLinks({ active, customer, isAdmin, thread, threads, toNumber, selectedCustomerId, recipient, context, busy }) {
  const fallback = { composer: <SmsCustomerContextStrip threadContext={context} /> };
  if (!active || customer || !isAdmin || !selectedCustomerId || !context || busy) return fallback;
  const phone = phoneKey(toNumber);
  if (phone.length !== 10 || recipient !== [selectedCustomerId, phone].join("|")) return {};
  const match = thread || threads.find((item) => smsThreadKey(item.contactPhone) === smsThreadKey(toNumber));
  if (!threadCustomerMatches({ thread: match, isAdmin, toNumber, selectedCustomerId })) return fallback;
  if (match.messages.some((message) => message.inboxPreview)) return fallback;
  const links = <ConversationRecords key={recipient} customerId={selectedCustomerId} context={context} />;
  return thread ? { ...fallback, header: links } : { composer: <div className="mb-3">{links}</div> };
}

function BookVisitAction({ href, name }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" onClick={(event) => event.stopPropagation()}
      className={buttonStyles({ variant: "primary", density: "comfortable", className: "min-h-11 shrink-0 no-underline" })}>
      Book visit<span className="sr-only"> for {name} in a new tab</span>
    </a>
  );
}

function ThreadBookingLink({ view, ...identity }) {
  if (view !== "conversation") return null;
  const href = threadBookingHref(identity);
  if (!href) return null;
  const { customerName } = identity.thread;
  return (
    <div className="mb-3 flex min-w-0 items-center justify-between gap-2 rounded-md border border-hairline border-zinc-200 bg-white p-2 pl-3">
      <div className="min-w-0 break-words text-14 font-medium text-ink-primary">{customerName}</div>
      <BookVisitAction href={href} name={customerName} />
    </div>
  );
}

function InboxRowActions({ thread, booking, displayName, children }) {
  const href = booking && threadBookingHref({ ...booking, thread });
  const preview = thread.lastMessage.length > 60 ? thread.lastMessage.slice(0, 60) + "…" : thread.lastMessage;
  return (
    <div className={cn("flex items-center gap-2", href && "flex-wrap")}>
      <div className={cn("min-w-0 text-16 md:text-12 truncate leading-snug", href ? "basis-full" : "flex-1",
        thread.unread ? "text-zinc-900" : "text-ink-secondary")}>
        {preview || <span className="text-ink-tertiary italic">No messages</span>}
      </div>
      {href && <BookVisitAction href={href} name={displayName} />}
      {children}
    </div>
  );
}

const PHONE_MESSAGE_BATCH = 24;

function phoneReadingTarget(thread, compact) {
  if (!compact) return null;
  const visible = smsLikeThread(thread.messages.slice().reverse()).visible;
  return (visible.find((m) => m.direction === "inbound" && !m.isRead) || visible.at(-1))?.id;
}

// Keep the whole thread for read status, replies and reactions. Anchor on an
// ID so a background refresh cannot push a message off the top mid-read.
function useConversationView(messages, compact, highlight, unread, olderHistory) {
  const likeView = smsLikeThread(messages);
  const { visible } = likeView;
  const [firstId, setFirstId] = useState(() => {
    // Opening marks rows read in the same render. The thread still has the original flag.
    if (!compact || highlight || unread) return null;
    return visible.length > PHONE_MESSAGE_BATCH ? visible.at(-PHONE_MESSAGE_BATCH).id : null;
  });
  useEffect(() => {
    if (highlight || !compact) setFirstId(null);
  }, [highlight, compact]);
  const start = compact && !highlight && firstId != null ? visible.findIndex((m) => m.id === firstId) : 0;
  if (start <= 0) return { ...likeView, olderHistory };
  const count = Math.min(start, PHONE_MESSAGE_BATCH);
  return {
    ...likeView, visible: visible.slice(start),
    earlier: (
      <Button type="button" variant="secondary" className="staff-earlier min-h-11"
        onClick={() => setFirstId(start === count ? null : visible[start - count].id)}>
        Show {count} earlier {count === 1 ? "message" : "messages"}
      </Button>
    ),
  };
}

function ConversationViewV2({
  thread, messages, highlightMessageId, onReply, onBack, onOpenProfile, compact, olderHistory, shortcuts,
  onMarkSpam, onNotSpam, onLiked, onTriageThread, triageDisabled, triageBusy, isAdmin, onHouseholdChanged,
}) {
  // "Call back" rides the owner-only call bridge: a technician gets no button.
  const canCall = useCanAccessCalls();
  const contactPhone = thread.contactPhone;
  const contactName = thread.customerName || contactPhone;
  const profileCustomerId = profileCustomerIdOf(thread);
  const canOpenProfile = !!(thread.customerName && profileCustomerId);
  const hasInbound = Array.isArray(thread.messages) && thread.messages.some((m) => m.direction === "inbound");
  const canMarkSpam = !profileCustomerId && !thread.customerName && !!contactPhone && hasInbound && typeof onMarkSpam === "function";
  const { spamTagged, canNotSpam } = spamTagState(thread, { canAct: !!contactPhone && typeof onNotSpam === "function" });
  // Customer likes become badges on our quoted text, and the
  // customer's newest text gets the like button.
  const likeView = useConversationView(messages, compact, highlightMessageId, thread.unread, olderHistory);
  return (
    <div className="flex flex-col h-full">
      <div className="staff-conversation-header flex flex-col md:flex-row md:flex-wrap md:items-center gap-2 md:gap-3 mb-4 pb-3 border-b border-hairline border-zinc-200">
        <div className="flex items-center gap-2 min-w-0 md:flex-1">
          <Button size="sm" variant="secondary" onClick={onBack}>Back</Button>
          <div className="min-w-0 flex-1">
            {canOpenProfile ? (
              <button type="button" onClick={() => onOpenProfile(profileCustomerId)}
                className="text-14 font-medium text-zinc-900 truncate hover:underline text-left block max-w-full"
                title="Open customer profile"
              >
                {contactName}
              </button>
            ) : (
              <div className="text-14 font-medium text-zinc-900 truncate">
                {contactName}
              </div>
            )}
            <div className="font-mono text-ui-body text-ink-secondary truncate">
              {contactPhone}
            </div>{" "}
          </div>{" "}
        </div>{" "}
        <div className="flex items-center gap-2 md:gap-3 shrink-0 flex-wrap">
          <SmsTriageActionButton thread={thread} spamTagged={spamTagged} disabled={triageDisabled} onTriageThread={onTriageThread} triageBusy={triageBusy} />
          {canNotSpam ? (
            <Button
              size="sm"
              variant="secondary"
              className="flex-1 md:flex-none"
              title="Bring this number's texts back as needing a reply"
              onClick={() => onNotSpam(thread)}
            >
              <Ban size={13} strokeWidth={1.75} className="mr-1.5" aria-hidden />
              Not spam
            </Button>
          ) : canMarkSpam && !spamTagged ? (
            <Button
              size="sm"
              variant="secondary"
              className="flex-1 md:flex-none"
              title="Tag this number as spam: its texts stay here, marked read, with no alerts"
              onClick={() => onMarkSpam(thread)}
            >
              <Ban size={13} strokeWidth={1.75} className="mr-1.5" aria-hidden />
              Mark spam
            </Button>
          ) : null}
          {canCall && (
            <Button
              size="sm"
              variant="secondary"
              className="flex-1 md:flex-none"
              onClick={() => callViaBridge(contactPhone, contactName, thread.ourNumber, thread.linkedCustomerId || thread.customerId)}
            >
              <PhoneCall size={13} strokeWidth={1.75} className="mr-1.5" aria-hidden />
              Call back
            </Button>
          )}{" "}
          <Button
            size="sm"
            variant="primary"
            className="flex-1 md:flex-none"
            onClick={() =>
              onReply(contactPhone, thread.ourNumber, thread.customerId, latestInboundContext(thread.messages))
            }
          >
            <MessageSquare size={13} strokeWidth={1.75} className="mr-1.5" aria-hidden />
            Text back
          </Button>{" "}
        </div>{" "}
        {shortcuts}
      </div>{" "}
      <HouseholdLinkStrip thread={thread} isAdmin={isAdmin} hasInbound={hasInbound} adminFetch={adminFetch} onChanged={onHouseholdChanged} />
      <div className="flex-1 md:max-h-[500px] md:overflow-y-auto flex flex-col gap-2">
        {likeView.earlier}
        {likeView.visible.map((m) => {
          const isOut = m.direction === "outbound";
          const receipt = isOut
            ? SmsDeliveryReceiptV2({ status: m.status })
            : SmsDeliveryReceiptV2({ readAt: m.readAt });
          return (
            <React.Fragment key={m.id}>
            <div
              id={`sms-message-${m.id}`}
              className={cn("flex", isOut ? "justify-end" : "justify-start")}
            >
              {" "}
              <div
                className={cn(
                  "max-w-[75%] px-3.5 py-2.5 rounded-md border-hairline",
                  m.id === highlightMessageId && "ring-2 ring-zinc-900",
                  isOut
                    ? "bg-zinc-900 text-white border-zinc-900 rounded-br-xs"
                    : "bg-zinc-50 text-zinc-900 border-zinc-200 rounded-bl-xs",
                )}
              >
                {" "}
                <div className="text-ui-body leading-normal whitespace-pre-wrap break-words">
                  {/* a whitespace-only body (stray newlines) rendered as a
                      giant empty bubble under whitespace-pre-wrap — blank it;
                      bodies with content render verbatim */}
                  {(typeof m.body === "string" && m.body.trim()
                    ? m.body
                    : "") ||
                    (Array.isArray(m.media) && m.media.length ? "Photo" : "")}
                </div>{" "}
                <MessageMediaV2 media={m.media} inverted={isOut} />{" "}
                <div
                  className={cn(
                    "flex flex-wrap items-center gap-1.5 mt-1",
                    isOut ? "justify-end" : "justify-start",
                  )}
                >
                  {" "}
                  <span
                    className={cn(
                      "text-ui-body",
                      isOut ? "text-white/70" : "text-ink-tertiary",
                    )}
                  >
                    {formatTimestamp(m.createdAt)}
                  </span>
                  {m.messageType && (
                    <span
                      className={cn(
                        "text-ui-body uppercase tracking-label",
                        isOut ? "text-white/70" : "text-ink-tertiary",
                      )}
                    >
                      {m.messageType.replace(/_/g, " ")}
                    </span>
                  )}
                  <SpamLabel message={m} />
                  {receipt && (
                    <span
                      className={cn(
                        "text-ui-body",
                        isOut
                          ? m.status === "failed" || m.status === "undelivered"
                            ? "text-red-200"
                            : "text-white/70"
                          : "text-ink-tertiary",
                      )}
                    >
                      {receipt}
                    </span>
                  )}
                  <SmsLikeBadges message={m} badges={likeView.badges} />
                </div>{" "}
              </div>{" "}
            </div>
            {m.id === likeView.likeMessageId ? (
              <OfficeLikeButton messageId={m.id} customerName={contactName} onLiked={onLiked} />
            ) : null}
            </React.Fragment>
          );
        })}
      </div>{" "}
      {likeView.olderHistory}
    </div>
  );
}

// ── SMS tab ───────────────────────────────────────────────────

// Personalized compose prefill for the link-insert buttons. Only used when
// the composer is EMPTY — an operator-typed draft gets the bare server
// clause appended instead, so the greeting never lands mid-message. Returns
// null when there is no first name to greet with (fall back to the clause).
// The TEMPLATE copy stays plain ASCII on purpose — an em dash or curly
// quote silently flips the SMS to UCS-2 and cuts each segment from 160 to
// 70 chars. Dynamic values (name, service type) pass through untouched: a
// customer named José still gets greeted correctly, and the operator sees
// the resulting body (and char count) before sending.
// Say "Waves" once (owner ruling 2026-09-28). These bodies send as custom
// copy, so the server's template brand dedupe never sees them: a service
// name that itself starts with "Waves " (the catalog's "Waves Assessment")
// drops the prefix, and a clause that already names Waves skips the
// "it's Waves." intro (buildCustomerLinkPrefill, lib/composerLinks.js).
function withoutBrandPrefix(value) {
  return String(value || "").replace(/^Waves\s+/, "");
}

export function buildReschedulePrefill({ firstName, day, serviceType, url }) {
  const first = String(firstName || "").trim();
  if (!first || !url) return null;
  const service = withoutBrandPrefix(serviceType);
  return `Hi ${first}, it's Waves. Reschedule your ${day}${
    service ? ` ${service}` : ""
  } visit here: ${url}`;
}

export function buildReservicePrefill({ firstName, laneLabel, url }) {
  const first = String(firstName || "").trim();
  if (!first || !url) return null;
  const lane = withoutBrandPrefix(laneLabel);
  return `Hi ${first}, it's Waves. Book your free${
    lane ? ` ${lane}` : ""
  } re-service here: ${url}`;
}

// Moving link text (owner 2026-11-02): fixed words, no price.
export function buildMovingPrefill({ firstName, url }) {
  const first = String(firstName || "").trim();
  if (!first || !url) return null;
  return `Hi ${first}, it's Waves. Moving? Tell us your new address and move dates here: ${url}`;
}

// The Quick Links sheet's "For this customer" rows. reschedule/reservice
// keep their dedicated endpoints; the other minted kinds go through
// POST /admin/communications/customer-link. portal_login is the one static
// row in the group — same link for everyone, scheme-less per the SMS
// link policy for portal hosts. Keywords feed the sheet's search.
export const CUSTOMER_COMPOSER_LINKS = [
  { key: "reschedule", name: "Reschedule link", keywords: "appointment move change visit time", dynamic: true },
  { key: "reservice", name: "Re-service link", keywords: "free callback between visit retreat", dynamic: true },
  { key: "moving", name: "Moving link", keywords: "moving move relocating new address new home moved", dynamic: true },
  // channels: picking the row asks Text / Email / Both (owner ruling
  // 2026-09-03) — Text inserts the link, Email sends the review email now,
  // Both inserts the link and emails when the text is sent.
  { key: "review_request", name: "Review request", keywords: "rate rating feedback stars ask google email", dynamic: true, channels: true },
  { key: "pay_balance", name: "Pay balance link", keywords: "pay payment invoice bill billing owe money", dynamic: true },
  { key: "estimate", name: "Latest estimate link", keywords: "estimate proposal open pending price quote", dynamic: true },
  { key: "referral", name: "Referral link", keywords: "refer friend neighbor share reward", dynamic: true },
  { key: "consultation", name: "Free consultation", description: "Pick a time page for this lead. 14-day link.", keywords: "consultation inspection lead book adam free visit assessment", dynamic: true },
  { key: "autopay_setup", name: "Auto Pay setup link", keywords: "autopay auto pay card on file save payment method bank ach enroll secure", dynamic: true },
  { key: "appointment", name: "Appointment page link", keywords: "appointment visit details confirm calendar upcoming next", dynamic: true },
  { key: "card_request", name: "Card request link", keywords: "card request secure appointment hold card on file first visit", dynamic: true },
  { key: "prep_guide", name: "Upcoming visit prep link", category: "guides", description: "Insert the prep link for this customer's upcoming visit", keywords: "prep prepare checklist flea bed bug cockroach roach treatment", dynamic: true },
  { key: "service_report", name: "Latest service report link", keywords: "report service report visit summary last recap", dynamic: true },
  { key: "contract", name: "Contract signing link", keywords: "contract sign signature agreement document esign", dynamic: true },
  { key: "statement", name: "Statement pay link", keywords: "statement payer bill-to property manager builder net30 pay", dynamic: true },
  { key: "receipt", name: "Latest receipt link", keywords: "receipt paid payment record proof bookkeeping refund", dynamic: true },
  { key: "project_report", name: "Project report link", keywords: "project report wdo termite inspection specialty findings pdf", dynamic: true },
  ...STATIC_COMPOSER_LINKS,
].map((l) => ({ category: "customer", ...l }));


const ANALYZE_PHOTOS_MAX = 5;
// Mirrors MESSAGE_PHOTO_ALLOWED_MIME in server/services/photo-assessment-create.js
// — only these get resized+analyzed server-side; a non-image MMS (video,
// audio, vcard) must never appear in the picker or count toward "has photos".
const ANALYZE_PHOTOS_ALLOWED_MIME = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

// Pure: flat, newest-first list of every inbound photo in `messages`,
// filtered to `allowedMime` — one entry per media item, not per message,
// since one MMS can carry several photos. Module-level (not a SmsTab
// closure) so it is unit-testable on its own and SmsTab's own body gains
// only the one useMemo call site below, not this function's branching.
// Shared by the general inbox (activeThread.messages) and the Customer
// 360-embedded composer (customerMessages) — see AnalyzePhotosAction below.
export function collectAnalyzablePhotos(messages, allowedMime) {
  if (!Array.isArray(messages)) return [];
  const items = [];
  for (const m of messages) {
    if (m.direction !== "inbound" || !Array.isArray(m.media)) continue;
    for (const media of m.media) {
      if (!media?.url || !media?.key) continue;
      const mime = String(media.contentType || media.mimeType || "").toLowerCase();
      if (!allowedMime.has(mime)) continue;
      items.push({ messageId: m.id, key: media.key, url: media.url, createdAt: m.createdAt, customerId: m.customerId || null });
    }
  }
  items.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  return items;
}

// "Analyze photos" — pulls inbound MMS photos from the open thread straight
// into the photo-assessment pipeline (POST /admin/photo-assessments/:type
// with message_photos, same server-side analysis lawn/pest funnel rows use).
// `photos` is a flat, newest-first list of { messageId, key, url, customerId }
// built from the active thread's inbound messages — one entry per media
// item, not per message, since one MMS can carry several photos.
// `fixedCustomerId`/`fixedCustomerName` are set ONLY for the Customer 360-
// embedded composer, where the customer is the mount's own prop, not a
// thread-derived guess — see the general-inbox note on AnalyzePhotosAction.
function AnalyzePhotosDialog({ open, onClose, photos, fixedCustomerId, fixedCustomerName, onCreated, layer }) {
  const [type, setType] = useState("lawn");
  // Selections are keyed by the photo's own S3 key (globally unique), NOT
  // array index — the inbox polls every ~30s and can replace `photos` with a
  // new array (a fresh inbound MMS shifts everything newest-first) while
  // this dialog sits open. Index-based selection would then silently submit
  // whatever photo happened to land on the same position instead of what the
  // operator actually checked.
  const [selectedKeys, setSelectedKeys] = useState(() => new Set());
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    setType("lawn");
    // Most recent photo (index 0 — the list is already newest-first) starts checked.
    setSelectedKeys(new Set(photos.length ? [photos[0].key] : []));
    setNote("");
    setError("");
    setBusy(false);
    // Only reset when the dialog opens — re-running on every `photos`
    // recompute would clobber the operator's picks mid-edit. `photos` is
    // deliberately left out of the deps for that reason.
  }, [open]);

  const toggle = (key) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else if (next.size < ANALYZE_PHOTOS_MAX) {
        next.add(key);
      }
      return next;
    });
  };

  const submit = async () => {
    if (busy) return;
    const selected = photos.filter((p) => selectedKeys.has(p.key));
    if (!selected.length) {
      setError("Select at least one photo.");
      return;
    }
    // General inbox: thread membership is keyed by phone, and a shared or
    // reassigned number can hold messages from more than one customer — the
    // open thread's own customerId is not trustworthy enough to attribute a
    // submission. Derive it from the SELECTED photos' own messages instead,
    // and refuse to guess when they disagree. Mirrors the server's
    // resolveMessagePhotos: null (an unlinked message) is a DISTINCT
    // ownership state, not "no opinion" — filtering it out first would let
    // a customer-linked photo mixed with an unlinked one silently pass as
    // "one distinct customer". The Customer 360-embedded composer is
    // exempt: fixedCustomerId there is the mount's own prop, not a thread
    // guess.
    if (!fixedCustomerId) {
      const distinctCustomerIds = new Set(selected.map((p) => p.customerId || null));
      if (distinctCustomerIds.size > 1) {
        setError("Selected photos belong to different customers — pick photos from one customer.");
        return;
      }
    }
    setBusy(true);
    setError("");
    try {
      const data = await adminFetch(`/admin/photo-assessments/${type}`, {
        method: "POST",
        body: JSON.stringify({
          message_photos: selected.map((p) => ({ message_id: p.messageId, key: p.key })),
          // Only the Customer 360-embedded mode passes customer_id — general
          // inbox submissions let the server default it from the selected
          // messages' own conversation (same "first rung wins" rule the
          // admin-created path already uses), never a thread-level guess.
          customer_id: fixedCustomerId || undefined,
          note: note.trim() || undefined,
        }),
      });
      onClose();
      onCreated(type, data.id);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} aria-label="Analyze photos from this thread" layer={layer}>
      <DialogHeader>
        <DialogTitle>Analyze photos from this thread</DialogTitle>
      </DialogHeader>
      <DialogBody className="space-y-3">
        <div>
          <label className="block text-14 text-zinc-500 mb-1">Type</label>
          <Select value={type} onChange={(e) => setType(e.target.value)} disabled={busy}>
            <option value="lawn">Lawn assessment</option>
            <option value="pest">Pest identification</option>
            <option value="tree_shrub">Tree &amp; shrub assessment</option>
          </Select>
        </div>
        {fixedCustomerId ? (
          <div>
            <label className="block text-14 text-zinc-500 mb-1">Customer</label>
            <div className="text-14 text-zinc-900">{fixedCustomerName || "Linked customer"}</div>
          </div>
        ) : null}
        <div>
          <label className="block text-14 text-zinc-500 mb-1">
            Photos ({selectedKeys.size}/{ANALYZE_PHOTOS_MAX} selected)
          </label>
          {photos.length === 0 ? (
            <div className="text-14 text-zinc-500">No inbound photos in this thread.</div>
          ) : (
            <div className="grid grid-cols-3 gap-2">
              {photos.map((p) => {
                const checked = selectedKeys.has(p.key);
                const capped = !checked && selectedKeys.size >= ANALYZE_PHOTOS_MAX;
                return (
                  <label
                    key={p.key}
                    className={cn(
                      "relative block rounded-sm border-hairline overflow-hidden cursor-pointer",
                      checked ? "border-zinc-900" : "border-zinc-300",
                      capped && "opacity-40 cursor-not-allowed",
                    )}
                    style={{ aspectRatio: "1 / 1" }}
                  >
                    <img
                      src={p.url}
                      alt="Inbound MMS attachment"
                      className="absolute inset-0 w-full h-full object-cover"
                    />
                    <div className="absolute top-1 left-1">
                      <Checkbox
                        checked={checked}
                        disabled={capped || busy}
                        onChange={() => toggle(p.key)}
                      />
                    </div>
                  </label>
                );
              })}
            </div>
          )}
        </div>
        <div>
          <label className="block text-14 text-zinc-500 mb-1">Note (optional)</label>
          <Textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} disabled={busy} />
        </div>
        {error ? <div className="text-14 text-alert-fg">{error}</div> : null}
      </DialogBody>
      <DialogFooter>
        <Button variant="secondary" onClick={onClose} disabled={busy}>Cancel</Button>
        <Button onClick={submit} disabled={busy || !selectedKeys.size}>{busy ? "Analyzing…" : "Run analysis"}</Button>
      </DialogFooter>
    </Dialog>
  );
}

// Analyze photos — the toolbar affordance + its dialog, owned together so
// SmsTab carries none of the feature's decisions: this component derives the
// open thread's inbound MMS photos (general inbox → activeThread.messages;
// Customer 360-embedded composer → customerMessages), renders nothing for a
// technician (the endpoint is requireAdmin — a tech would get a 403) or a
// photo-less thread, and otherwise renders the button and the (portaled)
// dialog. Only the Customer 360 mount has a trustworthy fixed customer (its
// own prop) — the general inbox's activeThread is keyed by phone, which a
// shared/reassigned number can hold messages from more than one customer
// under, so the dialog derives the customer per-selection there instead.
// Customer 360's overlay is z-[1000] (CustomerOverlayPresentation), so the
// dialog is raised to 1120 there, same as CancelPlanDialog and its siblings.
function AnalyzePhotosAction({ active, isAdmin, activeThread, customerMessages, customer, onCreated }) {
  const [open, setOpen] = useState(false);
  const photos = useMemo(
    () => collectAnalyzablePhotos(customer ? customerMessages : activeThread?.messages, ANALYZE_PHOTOS_ALLOWED_MIME),
    [customer, customerMessages, activeThread],
  );
  if (!isAdmin || photos.length === 0) return null;
  return (
    <>
      <Button
        variant="secondary"
        onClick={() => setOpen(true)}
        title="Run a lawn, pest, or tree & shrub assessment on photos from this thread"
        aria-label="Analyze photos"
        className="sms-writing-tool ui-icon-action"
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        <ScanSearch size={16} strokeWidth={2.2} aria-hidden />
      </Button>
      <AnalyzePhotosDialog
        open={active && open}
        onClose={() => setOpen(false)}
        photos={photos}
        fixedCustomerId={customer?.id || null}
        fixedCustomerName={customer ? getCustomerOptionName(customer) : null}
        layer={customer ? 1120 : undefined}
        onCreated={onCreated}
      />
    </>
  );
}

// With a customer, render the same composer used by Messages, locked to that
// profile. The caller keys it by customer id/phone to discard another person's
// draft, attachments, and minted links when the selected record changes.
function preSendSmsBlockReason({ customer, selectedCustomerId }) {
  if (isBrowserOffline()) return offlineBlockMessage("sms");
  if (customer && selectedCustomerId !== customer.id) {
    return "This saved draft belongs to a different customer. Reopen the correct customer before sending.";
  }
  return null;
}

function hasFocusReplyQuery() {
  return typeof window !== "undefined" && new URLSearchParams(window.location.search).get("focus") === "reply";
}

function stripFocusReplyQuery() {
  try {
    const url = new URL(window.location.href);
    if (url.searchParams.get("focus") !== "reply") return;
    url.searchParams.delete("focus");
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  } catch { /* ignore malformed URL */ }
}

const COMPOSER_QUERY_KEYS = ["phone", "draftId", "draft", "thread", "message", "fromNumber"];
function hasComposerDeepLink(search) {
  const query = new URLSearchParams(search);
  return COMPOSER_QUERY_KEYS.some((key) => query.get(key)) || query.get("focus") === "reply";
}

export function isStaffComposerActive(s) {
  return [
    s.customer, s.activeThread, s.smsView === "conversation", s.deepLinkThreadKey, s.toNumber?.trim(),
    s.toSearch?.trim(), s.toResults?.length, s.msgBody?.trim(), s.attachments?.length, s.loadedMessageDraft,
    s.selectedAgentDraft, s.agentDraft, s.agentDraftLoading, s.translationAssist,
    s.threadAssistDrafts?.length, s.recoveryWarning, s.sendResult, s.sending, s.uploading, s.compressing,
    s.rewritingSms, s.aiDrafting, s.hearing, s.insertingResched, s.insertingReservice, s.insertingMoving,
    s.insertingCustomerLink, s.showLinkSheet, s.showAttachSheet, s.threadLock, s.replyContext, s.sendTiming
    && s.sendTiming !== "now", s.sendCustomAt, s.fromNumber?.trim(), s.selectedCustomerId,
    s.insertedResched, s.insertedReservice, s.insertedMoving, Object.keys(s.insertedCustomerLinks ||
    {}).length, hasComposerDeepLink(s.search), hasComposerDeepLink(typeof window !== "undefined" ?
    window.location.search : ""),
  ].some(Boolean);
}
// Activity counts should never hold up the inbox. Keep blocked numbers in the main request.
async function startOptionalSmsStats({ abortRef, skip, isCurrent, loadStats, onResult }) {
  if (skip) return;
  abortRef.current?.abort();
  const controller = new AbortController();
  abortRef.current = controller;
  const data = await loadStats(controller).catch(() => null);
  if (abortRef.current === controller) abortRef.current = null;
  if (!controller.signal.aborted && isCurrent()) onResult(data && !data.error ? data : null);
}

// Mark all read covers older texts too. Both layouts require a whole-list
// snapshot, even when the current filter already changed during a refresh.
function canMarkInboxRead({ smsIsTechnicianRole, hasMessages, smsSearch, smsFilter, statusFilter, smsLoadedScope }) {
  return !smsIsTechnicianRole && hasMessages && !smsSearch.trim() && smsFilter === "all"
    && (statusFilter === "all" || statusFilter === "unread")
    && smsLoadedScope?.search === "" && smsLoadedScope.statusFilter !== "unanswered";
}

function SmsInboxToolbar({ active, mobileActionTarget, phone, filters, search, composerForcedOpen, composerOpen, onToggleCompose, refreshing, onRefresh, loadError, statsError }) {
  const toggle = <Button variant="primary" className="md:hidden staff-inbox-new-text" aria-expanded={composerOpen} aria-controls="sms-compose-v2" onClick={onToggleCompose}>
    {composerForcedOpen ? "View composer" : composerOpen ? "Hide composer" : "New text"}
  </Button>;
  const compose = active && mobileActionTarget ? createPortal(toggle, mobileActionTarget) : toggle;
  const feedback = <>
    {loadError && <ActionFeedback error onRetry={onRefresh}>{loadError}</ActionFeedback>}
    {statsError && <ActionFeedback error>Activity counts are unavailable. Previously loaded counts may be out of date.</ActionFeedback>}
  </>;
  if (phone) return <>
    <PhoneInboxControls compose={compose} search={search} filters={filters} refreshing={refreshing} onRefresh={onRefresh} />
    {feedback}
    {filters.listReadError && <ActionFeedback error className="mb-3">{filters.listReadError}</ActionFeedback>}
  </>;
  return <div className="mb-3 flex flex-wrap items-center gap-3 staff-inbox-toolbar">
    {compose}
    <Button variant="secondary" disabled={refreshing} onClick={onRefresh}>{refreshing ? "Refreshing…" : "Refresh messages"}</Button>
    <span className="hidden md:inline text-14 text-ink-secondary">Updates automatically while this inbox is open.</span>
    {feedback}
  </div>;
}

function ConversationFilters({ count, canMarkAllRead, statusFilter, chipCounts, markAllReadFromList, bulkReadBusy, listReadError, onFilter }) {
  return (
    <>
      <div className="flex items-center justify-between mb-3">
        <div className="text-14 md:text-11 font-medium md:font-normal md:uppercase tracking-normal md:tracking-label text-zinc-900 md:text-ink-secondary">
          Conversations
          <span className="ml-2 u-nums">
            ({count})
          </span>{" "}
        </div>{" "}
        {canMarkAllRead && (
          <button
            type="button"
            onClick={markAllReadFromList}
            disabled={bulkReadBusy}
            className="u-focus-ring rounded-sm border-hairline border-zinc-300 bg-white px-3 min-h-[44px] md:min-h-[32px] text-14 text-zinc-900 hover:bg-zinc-50 disabled:opacity-50 disabled:hover:bg-white"
          >
            Mark all read
          </button>
        )}
      </div>
      {listReadError && <ActionFeedback error className="mb-3">{listReadError}</ActionFeedback>}
      <div className="mb-3">
        <label htmlFor="sms-thread-filter" className="sr-only">
          Filter conversations
        </label>
        <Select
          id="sms-thread-filter"
          value={statusFilter}
          onChange={(e) => onFilter(e.target.value)}
        >
          {[
            { key: "all", label: "All", count: chipCounts.all },
            { key: "unread", label: "Unread", count: chipCounts.unread },
            {
              key: "unanswered",
              label: "Unanswered",
              count: chipCounts.unanswered,
            },
            { key: "unknown", label: "Unknown", count: chipCounts.unknown },
            { key: "spam", label: "Spam", count: chipCounts.spam },
          ].map((opt) => (
            <option key={opt.key} value={opt.key}>
              {opt.label} ({opt.count})
            </option>
          ))}
        </Select>
      </div>
    </>
  );
}

function inboxLayout({ outlet, customer, smsView, threads, search, ...options }) {
  const phone = outlet?.phoneLists && outlet.user?.role === "admin" && !customer && smsView === "threads";
  const filters = { ...options, count: threads.length, canMarkAllRead: canMarkInboxRead(options) };
  const sections = phone ? phoneInboxSections(threads, options.statusFilter) : null;
  return {
    toolbar: { phone, filters, search },
    search: !phone && <div className="mb-3">
      <input {...search} type="text" placeholder="Search all SMS by name, phone, or message text…"
        className="w-full bg-white border-hairline border-zinc-300 rounded-sm py-2 px-3 text-16 md:text-13 text-zinc-900 min-h-[44px] md:min-h-0 focus:outline-none focus:ring-2 focus:ring-zinc-900 focus:border-zinc-900" />
    </div>,
    listClass: phone ? "phone-inbox-list" : "p-5",
    filters: phone ? !threads.length && sections[0] : <ConversationFilters {...filters} />,
    section: (index) => phone ? sections[index] : <SmsThreadSectionHeader statusFilter={options.statusFilter} threads={threads} index={index} />,
  };
}

function useInboxPosition({ outlet, place, inboxReady, smsView, smsLoadedScope, smsSearch, statusFilter, smsPage }) {
  const ready = inboxReady && smsView === "threads" && smsLoadedScope?.search === smsSearch.trim()
    && smsLoadedScope.statusFilter === statusFilter;
  const rememberList = usePhoneListPosition(outlet, "communications", place, ready,
    { statusFilter, search: smsSearch, pages: Math.min(3, smsPage) });
  const compact = outlet?.phoneLists && !smsSearch.trim();
  const showInboxBooking = ready && compact && statusFilter === "unanswered";
  return { rememberList, showInboxBooking, compact };
}

// The list may show previews. Only complete threads can enter the reader.
function useInboxThreads(inboxRows, blocked, hiddenReads, officeReplies) {
  const threads = useMemo(() => {
    const threadMap = {};
    const sorted = [...inboxRows].sort(
      (a, b) => new Date(a.createdAt) - new Date(b.createdAt),
    );
    const allNums = new Set(KNOWN_WAVES_NUMBERS);
    sorted.forEach((m) => {
      let contactPhone, ourNumber;
      if (m.direction === "inbound") {
        contactPhone = m.from;
        ourNumber = m.to;
      } else {
        contactPhone = m.to;
        ourNumber = m.from;
      }
      const key = smsThreadKey(contactPhone);
      if (!threadMap[key]) {
        threadMap[key] = {
          contactPhone,
          ourNumber,
          customerName: m.customerName || null,
          customerId: m.customerId || null,
          linkedCustomerId: m.linkedCustomerId || null,
          householdContact: m.householdContact || null,
          messages: [],
          lastMessage: null,
          lastTimestamp: null,
          lastDirection: null,
          unread: false, inboxHandledAt: null, inboxHandledBy: null, inboxPinnedAt: null,
        };
      }
      const thread = threadMap[key];
      thread.messages.push(m);
      mergeThreadIdentity(thread, m);
      applyMessageTriageFields(thread, m);
      if (ourNumber && allNums.has(ourNumber)) thread.ourNumber = ourNumber;
      thread.lastMessage =
        m.previewText || m.body ||
        (Array.isArray(m.media) && m.media.length
          ? `${m.media.length} photo${m.media.length === 1 ? "" : "s"}`
          : "");
      thread.lastTimestamp = m.createdAt;
      thread.lastDirection = m.direction;
    });
    const threadList = Object.values(threadMap).map((t) => {
      t.messages.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
      const unansweredReply = unansweredSmsReply(t.messages);
      t.unanswered = Boolean(unansweredReply);
      if (unansweredReply) {
        t.ourNumber = unansweredReply.businessLine;
      }
      t.unread = t.messages.some((m) => m.direction === "inbound" && !m.isRead && !hiddenReads.some((read) => pendingReadCovers(read, m)));
      t.spamTagged = spamTagState(t, { canAct: false }).spamTagged;
      return t;
    });
    threadList.sort(
      (a, b) => new Date(b.lastTimestamp) - new Date(a.lastTimestamp),
    );
    return orderVisibleSmsThreads(threadList, blocked, smsThreadKey, officeReplies);
  }, [inboxRows, blocked, hiddenReads, officeReplies]);
  const completeThreads = useMemo(() => threads.filter((t) => !t.messages.some((m) => m.inboxPreview)), [threads]);
  return { threads, completeThreads };
}

function OpeningConversation({ thread, active, route, onBack }) {
  if (!active || route !== thread.route) return null;
  const snippet = thread.lastMessage || "";
  const inbound = thread.lastDirection === "inbound";
  return (
    <div className="space-y-3">
      <Button variant="secondary" onClick={onBack}>Back to conversations</Button>
      <section aria-busy="true" aria-label="Conversation preview" className="admin-waves-panel p-4">
        <div className="flex items-center gap-3">
          <span aria-hidden className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-sky-50 text-sky-700">{getInitials(thread.name)}</span>
          <div className="min-w-0">
            <h2 className="m-0 text-16 font-medium text-ink-primary [overflow-wrap:anywhere]">{thread.name}</h2>
            <span className="text-14 text-ink-secondary">{inbound ? "Received" : "Outgoing"} · {timeAgo(thread.lastTimestamp)}</span>
          </div>
        </div>
        {snippet && <p className="my-4 rounded-xl bg-zinc-50 p-3 text-16 text-ink-primary whitespace-pre-wrap [overflow-wrap:anywhere]">
          {snippet.slice(0, 60)}{snippet.length > 60 ? "…" : ""}
        </p>}
        <div role="status" className="mt-3 text-14 text-ink-secondary">Opening conversation…</div>
      </section>
    </div>
  );
}

function openingPreview(thread, route) {
  const { lastMessage, lastDirection, lastTimestamp, contactPhone, customerName } = thread;
  return { id: thread.messages[0].id, key: smsThreadKey(contactPhone), route,
    name: customerName || contactPhone, lastMessage, lastDirection, lastTimestamp };
}

export function SmsTab({
  active, mobileActionTarget,
  customer = null,
  customerMessages = [],
  customerReadScope = null,
  customerHistoryPreview,
  customerHistoryError = "",
  feedbackEnabled = false,
  onRetryCustomerHistory,
  onSent,
  linkRequest = 0,
}) {
  // Server-verified role: draft APPROVAL is owner-only (PUT /approve and
  // /revise 403 for technicians). A tech following a draftId deep link
  // still gets the prefilled text/recipient, but sends as a plain manual
  // SMS — the AI draft stays pending for the owner (codex P2).
  const smsOutletContext = useOutletContext();
  const place = usePhoneListReturn(smsOutletContext, "communications", !customer);
  const location = useLocation();
  const routeNeedsResponse = new URLSearchParams(location.search).get("needsResponse") === "true";
  const staff = smsOutletContext?.user || {};
  const smsIsAdminRole = staff.role === "admin";
  // Deferred sends are office-only: the server replays a queued text later with
  // no re-check of the sender's route, so a technician login only sends now.
  const smsIsTechnicianRole = smsOutletContext?.user?.role === "technician";
  const navigate = useNavigate();
  const [inboxRows, setMessages] = useState([]);
  const messages = useMemo(() => inboxRows.filter((m) => !m.inboxPreview), [inboxRows]);
  const [opening, setOpening] = useState(null);
  const [readyToOpen, setReadyToOpen] = useState(null);
  const [stats, setStats] = useState(null);
  const [loading, setLoading] = useState(!customer);
  const [smsLoadError, setSmsLoadError] = useState("");
  const [smsStatsError, setSmsStatsError] = useState(false);
  const [smsRefreshing, setSmsRefreshing] = useState(false);
  const [smsFilter, setSmsFilter] = useState("all");

  // Compose
  const [toNumber, setToNumber] = useState(() =>
    customer
      ? customer.phone || ""
      : normalizeDirectPhoneInput(new URLSearchParams(window.location.search).get("phone") || ""),
  );
  const [toSearch, setToSearch] = useState("");
  const [toResults, setToResults] = useState([]);
  const previousSenderRef = useRef(null);
  const automaticCustomerSenderRef = useRef(null);
  // The inbox row a "Text back" answers — sent as replyToMessageId so the
  // server routes a recruiting reply onto the recruiting rail (Codex r25 P1).
  // Carries the recipient (normalized phone) and customerId it was minted
  // for; a divergence between them and the live compose target invalidates
  // it (Codex #4623 P1) rather than riding along onto a different send.
  const smsDraftOwnerId = staff.id;
  const smsDraftRecipientKey = customer ? JSON.stringify([customer.id, smsThreadKey(toNumber)]) : toNumber.trim() ? smsThreadKey(toNumber) : "";
  const {
    selectedCustomerId, setSelectedCustomerId, fromNumber, setFromNumber, threadLock, setThreadLock,
    msgBody, setMsgBody, attachments, setAttachments,
    insertedResched, setInsertedResched, insertedReservice, setInsertedReservice,
    insertedCustomerLinks, setInsertedCustomerLinks,
    loadedMessageDraft, setLoadedMessageDraft, selectedAgentDraft, setSelectedAgentDraft,
    replyContext, setReplyContext, sendTiming, setSendTiming, sendCustomAt, setSendCustomAt,
    clearDraft, setDraftForRecipient, recoveryWarning, draftRevision,
  } = useSmsDraft({
    ownerId: smsDraftOwnerId,
    // A fixed customer-profile composer cannot inherit another record's
    // identity from the phone-only inbox (contacts can share a phone).
    recipientKey: smsDraftRecipientKey,
    initialDraft: customer ? { selectedCustomerId: customer.id } : previousSenderRef.current ? { fromNumber: previousSenderRef.current } : undefined,
  });
  previousSenderRef.current = fromNumber;
  // A restored draft cannot leave a technician on a hidden deferred timing.
  useEffect(() => {
    if (smsIsTechnicianRole && sendTiming !== "now") setSendTiming("now");
  }, [smsIsTechnicianRole, sendTiming, setSendTiming]);
  const nameCheck = useGreetingNameCheck({ customerId: selectedCustomerId, text: msgBody, setText: setMsgBody });
  const [sending, setSending] = useState(false);
  // Mirrors `sending` for async code that must not act mid-send: canceling
  // a review row while its /sms is in flight can land before the server's
  // delivered-marking and suppress an ask the customer actually received.
  const sendInFlightRef = useRef(false);
  const [sendResult, setSendResult] = useState(null);
  const { aiDrafting, aiDraftMeta, runAiDraft } = useRichAiDraft({
    ownerId: smsDraftOwnerId, draftRecipientKey: smsDraftRecipientKey, customer, customerMessages, messages,
    toNumber, fromNumber, selectedCustomerId, replyContext, isTechnician: smsIsTechnicianRole,
    msgBody, setMsgBody, setDraftForRecipient, phoneKey, smsThreadKey,
  });
  const handleAiDraft = () => runAiDraft((payload) => adminFetch("/admin/communications/ai-draft", { method: "POST", body: JSON.stringify(payload) }));
  const [insertingResched, setInsertingResched] = useState(false);
  // The last inserted reschedule link and the recipient it was minted for:
  // { url, recipientKey, customerId }. The bearer link must not outlive its
  // recipient — the effect below strips it from the body if To changes.
  const [insertingReservice, setInsertingReservice] = useState(false);
  // Same contract for the standing re-service link (free between-visit
  // callback booking) — a bearer credential tracked per recipient.
  // The moving link: same contract as the re-service link, with local state.
  const [insertingMoving, setInsertingMoving] = useState(false);
  const [insertedMoving, setInsertedMoving] = useState(null);
  const [rewritingSms, setRewritingSms] = useState(false);
  const [agentDraft, setAgentDraft] = useState(null);
  const [agentDraftLoading, setAgentDraftLoading] = useState(false);
  // Inbox assist for a text in another language: its English translation and the
  // checked reply in the customer's language (null when off or nothing to show).
  const [translationAssist, setTranslationAssist] = useState(null);
  const [threadAssist, setThreadAssist] = useState(EMPTY_THREAD_ASSIST);
  const translationRecipientRef = useRef("");
  const [assistRetry, setAssistRetry] = useState(0);
  useThreadAssistRefresh({
    active,
    toNumber,
    selectedCustomerId,
    onRefresh: () => setAssistRetry((n) => n + 1),
  });
  // Changes whenever the loaded thread does (a new text in, a reply out), so the
  // translation card is re-read and never outlives the text it answers.
  const threadMessages = customer ? customerMessages : messages;
  const threadVersion = `${threadMessages.length}:${threadMessages[0]?.id || ""}:${threadMessages[threadMessages.length - 1]?.id || ""}`;
  // MMS attachments: [{ url, key, fileName, size, mimeType, previewUrl }, ...]
  const [uploading, setUploading] = useState(false);
  // Purely a label distinction — `uploading` gates the controls for the whole
  // compress-then-upload span. Downscaling several phone photos takes a beat,
  // and "Uploading…" while the network is still idle reads as a stall.
  const [compressing, setCompressing] = useState(false);
  // Delayed send: 'now' | 'tomorrow_8' | 'custom'. Mirrors invoice builder pattern.
  // Scheduled rows land in sms_log with status='scheduled' and are picked up by
  // the /5min cron in server/services/scheduler.js.
  const smsComposerRef = useRef(null);
  const smsDict = useSmsComposerDictation({ selectedCustomerId, toNumber, msgBody, smsComposerRef, setMsgBody, disabled: sending });
  const { listening, supported: dictationSupported, toggle: toggleDictation, cancel: cancelDictation, starting: dictationStarting } = smsDict.dictation;
  // The mic is open, opening or its clip is being transcribed: words are on the way, so Send waits.
  const hearing = listening || dictationStarting || smsDict.dictation.uploading;
  // Leaving the tab ends the mic: a recording stops (its words still land), and
  // a mic still waiting for the permission prompt never starts in the hidden tab.
  useEffect(() => {
    if (active) return;
    if (listening) toggleDictation();
    else if (dictationStarting) cancelDictation();
  }, [active, listening, dictationStarting, toggleDictation, cancelDictation]);
  const fileInputRef = useRef(null);
  const cameraInputRef = useRef(null);
  const [showAttachSheet, setShowAttachSheet] = useState(false);
  // Insert Link sheet — the searchable link library (customer links +
  // reviews + the whole website + app stores + socials).
  const [showLinkSheet, setShowLinkSheet] = useState(false);
  useEffect(() => { if (linkRequest > 0) setShowLinkSheet(true); }, [linkRequest]);
  const { links: libraryLinks, referralPartners, partnerNotifySmsEnabled, loading: libraryLoading, error: libraryError, retry: loadLinkLibrary, receiptLinksEnabled, consultationLinksEnabled } = useLinkLibrary(active && showLinkSheet);
  // Which minted customer link is mid-lookup ('reschedule' | 'reservice' |
  // a /customer-link kind), and the inserted minted links being tracked per
  // kind: { url, recipientKey, customerId, requestId?, contractId? }. Same bearer-link
  // strip contract as insertedResched/insertedReservice above.
  const [insertingCustomerLink, setInsertingCustomerLink] = useState(null);
  // The last "Free consultation" clause inserted into THIS draft — kept
  // separately from insertedCustomerLinks so an operator's edit to the
  // inserted link (which makes that kind's tracked url unrecognizable)
  // doesn't lose the memory a repeat insert needs to find and replace it.
  // { line, recipientKey, customerId } | null. See insertCustomerLinkLine.
  const consultationLineRef = useRef(null);

  // Filters
  const [dirFilter, setDirFilter] = useState("all");
  const [typeFilter, setTypeFilter] = useState("all");

  // Threading
  const [smsView, setSmsView] = useState("threads");
  const phoneInbox = usePhoneInbox(smsOutletContext, location, smsView, inboxRows, customer);
  const [activeThread, setActiveThread] = useState(null);
  const partnerHeadsUp = usePartnerReferralHeadsUp(customer, activeThread);
  const returnToThreads = useCallback(() => {
    setSmsView("threads");
    setActiveThread(null);
  }, []);
  const [smsSearch, setSmsSearch] = useState(place?.options.search ?? "");
  // Blocked senders (blocked_numbers). /log does not exclude them, so a
  // just-blocked thread would otherwise be rebuilt on reload and keep
  // counting in All / Unknown / Unanswered (codex #4213). A NANP block is
  // keyed like threads (last 10 digits); any other country code keeps its
  // full digits so a foreign block can never hide a NANP thread sharing
  // its suffix (the server enforces the same split).
  const [blocked, setBlocked] = useState(() => new Set());
  const blockedFromNumbers = (numbers) => {
    return new Set(numbers.map(smsThreadKey).filter((key) => key !== "unknown"));
  };
  // PR 4 — status filter chips, reply-from lock.
  const initialStatusFilter = routeNeedsResponse ? "unanswered" : place?.options.statusFilter ?? "all";
  const [statusFilter, setStatusFilter] = useState(initialStatusFilter);
  const statusFilterRef = useRef(initialStatusFilter);
  const routeLocationKeyRef = useRef(location.key);
  const [selected360Id, setSelected360Id] = useState(null);
  const [smsPage, setSmsPage] = useState(1);
  // What the shown messages were loaded for: Mark all read waits for the whole list to load.
  const [smsLoadedScope, setSmsLoadedScope] = useState(null);
  // List reads the server confirmed, numbered, so an inbox load that started
  // before a confirmation cannot bring its dots back with stale rows.
  const readCommitSeqRef = useRef(0);
  const confirmedReadsRef = useRef([]);
  const [smsHasMore, setSmsHasMore] = useState(false);
  const [smsLoadingMore, setSmsLoadingMore] = useState(false);
  const smsSearchRef = useRef(smsSearch.trim());
  const smsLoadSeqRef = useRef(0);
  // Latest "To" box action: a search reply applies only if no keystroke or pick came after it.
  const toSearchSeqRef = useRef(0);
  const toSearchAbortRef = useRef(null);
  useEffect(() => () => toSearchAbortRef.current?.abort(), []);
  const smsRequestRef = useRef(null);
  const smsStatsAbortRef = useRef(null);
  const composerRef = useRef(null);
  const [composeOpen, setComposeOpen] = useState(false);
  const activeThreadRef = useRef(activeThread);
  activeThreadRef.current = activeThread;
  // The activity counts are office-wide and admin-only on the server, so a
  // technician login never asks for them (it would only get a 403).
  const smsSkipsStatsRef = useRef(smsIsTechnicianRole);
  smsSkipsStatsRef.current = smsIsTechnicianRole;
  const approvalDraftRequestRef = useRef(0);
  const smsPageRef = useRef(1);
  const returnPages = useRef(place?.options.pages);
  const replyPages = useReplyPages({ inbox: phoneInbox, filter: statusFilterRef, search: smsSearchRef,
    request: smsRequestRef, loadSeq: smsLoadSeqRef });
  const rewriteContextRef = useRef({
    toNumber: "",
    selectedCustomerId: null,
    fromNumber: "",
    activeThreadKey: "",
  });
  rewriteContextRef.current = {
    toNumber,
    selectedCustomerId,
    fromNumber,
    activeThreadKey: activeThread?.contactPhone ? smsThreadKey(activeThread.contactPhone) : "",
  };

  const selectSmsRecipient = (contactPhone, ourNumber, customerId, replyTo) => {
    if (sending || uploading || hearing) return;
    toSearchAbortRef.current?.abort();
    toSearchSeqRef.current += 1;
    const selectedDraft = setDraftForRecipient(contactPhone ? smsThreadKey(contactPhone) : "", (draft) => {
      const hasDraft = draft.msgBody.trim() || draft.attachments.length || draft.loadedMessageDraft;
      if (hasDraft && (draft.selectedCustomerId || null) !== (customerId || null)) {
        setSendResult({ ok: false, text: "Saved draft kept with its original customer. This phone number is shared with another customer." });
        return {};
      }
      if (hasDraft && draft.fromNumber && ourNumber
        && phoneKey(draft.fromNumber) !== phoneKey(ourNumber)
        && (replyTo === undefined || (replyTo?.messageId && replyTo.messageId !== draft.replyContext?.messageId))) {
        setSendResult({ ok: false, text: "Saved draft kept on its original sending number and reply target. Clear it or change the sending number before replying to this message." });
        return {};
      }
      const line = hasDraft ? draft.fromNumber : ourNumber || fromNumber;
      return {
        selectedCustomerId: draft.loadedMessageDraft ? draft.selectedCustomerId : (customerId || null),
        fromNumber: line,
        threadLock: hasDraft ? draft.threadLock : line ? { contactPhone, ourNumber: line, label: NUMBER_LABEL_MAP[line] || line } : null,
        ...(replyTo === undefined ? {} : { replyContext: replyTo ? { ...replyTo, phone: phoneKey(contactPhone), customerId: customerId || null } : null }),
      };
    });
    setToNumber(contactPhone);
    setToSearch("");
    return selectedDraft;
  };

  const customerSender = customer && customerMessages.find((message) => message.channel === "sms"
    && message.ourEndpointId?.trim()
    && smsThreadKey(message.contactPhone) === smsThreadKey(customer.phone));
  const customerSenderNumber = customerSender?.ourEndpointId;
  const customerSenderLabel = customerSender?.ourEndpointLabel || customerSenderNumber;
  useEffect(() => {
    if (!customer) return;
    if (!loadedMessageDraft) setSelectedCustomerId(customer.id);
    const automatic = automaticCustomerSenderRef.current;
    const stillAutomatic = automatic?.customerId === customer.id
      && automatic?.phone === smsThreadKey(customer.phone)
      && automatic?.number === fromNumber && threadLock?.ourNumber === fromNumber;
    if (customerSenderNumber && !loadedMessageDraft && (!fromNumber || stillAutomatic)) {
      automaticCustomerSenderRef.current = { customerId: customer.id, phone: smsThreadKey(customer.phone), number: customerSenderNumber };
      setFromNumber(customerSenderNumber);
      setThreadLock({ contactPhone: customer.phone, ourNumber: customerSenderNumber, label: customerSenderLabel });
    }
  }, [customer?.id, customer?.phone, customerSenderNumber, customerSenderLabel, fromNumber, threadLock?.ourNumber, loadedMessageDraft]);

  // GATE_HOME_LINE (home-line PR 3): for a fresh text the server picks the
  // line — the one they texted within 30 days, else their home line, else
  // main. It answers null while the gate is off or the thread is on a
  // non-customer line (recruiting, tech), leaving the thread-line choice
  // above untouched. Never overrides a draft in progress.
  const explicitQueryFromRef = useRef(null);
  const composerStateRef = useRef(null);
  composerStateRef.current = {
    line: fromNumber || "", body: msgBody, attachmentCount: attachments.length, loadedDraft: !!loadedMessageDraft,
    autoLine: automaticCustomerSenderRef.current?.number || "",
    explicitLine: explicitLineForPhone(explicitQueryFromRef.current, toNumber),
  };
  useEffect(() => {
    const phone = toNumber.trim();
    const requested = composerStateRef.current;
    if (phone.replace(/\D/g, "").length < 10 || !composerAcceptsServerSender(requested, requested.line)) return undefined;
    let cancelled = false;
    const params = new URLSearchParams({ phone });
    if (selectedCustomerId) params.set("customerId", selectedCustomerId);
    if (requested.line) params.set("currentLine", requested.line);
    adminFetch(`/admin/communications/sender?${params.toString()}`)
      .then((r) => {
        // Re-read the composer at response time: a line staff picked, or a
        // draft started, while the request was in flight must stand.
        if (cancelled || !r?.fromNumber
          || !composerAcceptsServerSender(composerStateRef.current, requested.line, Array.isArray(r.replaceableLines) ? r.replaceableLines : [])) return;
        setFromNumber(r.fromNumber);
        // Only a live conversation locks the picker ("Replying from … to
        // continue thread"); a home-line / main default is a preselect staff
        // can change.
        setThreadLock(r.reason === "conversation"
          ? { contactPhone: phone, ourNumber: r.fromNumber, label: NUMBER_LABEL_MAP[r.fromNumber] || r.label || r.fromNumber }
          : null);
      })
      .catch(() => {});
    return () => { cancelled = true; };
    // Recipient changes only: a later staff pick of a line must stand.
  }, [toNumber, selectedCustomerId, loadedMessageDraft]);

  const loadData = useCallback((search = "", options = {}) => {
    if (customer) return Promise.resolve();
    const normalizedSearch = search.trim();
    const requestedStatusFilter = options.statusFilter || statusFilterRef.current;
    const page = options.page || 1;
    const append = !!options.append;
    if (options.background && smsRequestRef.current) return Promise.resolve();
    smsRequestRef.current?.abort();
    const controller = new AbortController();
    smsRequestRef.current = controller;
    setOpening(options.open || null);
    setReadyToOpen(null);
    setSmsRefreshing(true);
    const requestSeq = ++smsLoadSeqRef.current;
    const readSeqAtStart = readCommitSeqRef.current;
    const params = new URLSearchParams({
      limit: String(SMS_LOG_PAGE_SIZE),
      page: String(page),
    });
    if (normalizedSearch) params.set("search", normalizedSearch);
    const scope = replyPages.begin(params, normalizedSearch, requestedStatusFilter, options);
    const preview = requestInboxPreview(params, phoneInbox.current.enabled && requestedStatusFilter === "all",
      options, replyPages.loaded.current == null || (options.background && phoneInbox.current.previewsOnly));
    const logUrl = `/admin/communications/log?${params.toString()}`;
    const refreshesLoadedDataset = options.refresh && replyPages.isLoaded(scope);
    const refreshPendingPages = refreshesLoadedDataset && requestedStatusFilter === "unanswered";
    const loadedPageCount = refreshPendingPages
      ? Math.max(page, smsPageRef.current)
      : options.returnPages || page;
    const loadedPagesRequest = loadLogPages({
      page, count: loadedPageCount,
      pageAt: (index) => {
        const pageParams = new URLSearchParams(params);
        pageParams.set("page", String(index + 1));
        return adminFetch(`/admin/communications/log?${pageParams.toString()}`, { signal: controller.signal });
      },
      requested: () => adminFetch(logUrl, { signal: controller.signal }),
      previous: append && scope.excludeHandled && replyPages.loaded.current,
    });
    // Every replacement can displace the open chat, including a layout change.
    const replacesPending = (data) => requestedStatusFilter === "unanswered" && (!append || data?.replacePages);
    const logRequest = Promise.resolve(loadedPagesRequest).then(async (logData) => {
      if (
        !replacesPending(logData)
        || !logData?.hasMore
        || !validLogPage(logData)
      ) {
        return logData;
      }
      const openPhone = activeThreadRef.current?.contactPhone;
      const openKey = openPhone ? smsThreadKey(openPhone) : "";
      if (!openKey || logData.messages.some((message) => smsMessageThreadKey(message) === openKey)) {
        return logData;
      }

      // A newer pending peer can push the open conversation just beyond the
      // loaded page boundary. Confirm that peer directly before closing it.
      // Reuse the active search/filter scope so this check answers the same
      // question as the refreshed inbox.
      const peerParams = new URLSearchParams(params);
      peerParams.set("page", "1");
      peerParams.set("phone", openPhone);
      const peerData = await adminFetch(`/admin/communications/log?${peerParams.toString()}`, { signal: controller.signal });
      if (!validLogPage(peerData)) {
        throw new Error("The open conversation could not be confirmed.");
      }
      const hasUnexpectedPeer = peerData.messages.some((message) => smsMessageThreadKey(message) !== openKey);
      if (hasUnexpectedPeer) {
        throw new Error("The open conversation returned mismatched history.");
      }
      if (peerData.messages.length && !peerData.messages.some((message) => message.responseNeedsResponse === true)) {
        throw new Error("The open conversation returned incomplete pending state.");
      }
      return {
        ...logData,
        messages: mergeSmsMessages(logData.messages, peerData.messages),
        confirmedAbsentPeerKey: peerData.messages.length ? null : openKey,
      };
    });
    const isCurrent = () => requestSeq === smsLoadSeqRef.current && replyPages.isCurrent(scope);
    void startOptionalSmsStats({
      abortRef: smsStatsAbortRef, skip: options.background || smsSkipsStatsRef.current, isCurrent,
      loadStats: (controller) => adminFetch("/admin/communications/stats", { signal: controller.signal }),
      onResult: (d) => { setSmsStatsError(!d); if (d) setStats(d); },
    });
    return Promise.allSettled([
      logRequest,
      options.background ? null : adminFetch("/admin/communications/blocked-numbers", { signal: controller.signal }),
    ]).then(([logResult, blockedResult]) => {
      if (controller.signal.aborted || !isCurrent()) return;
      const logData = unpackInboxPage(logResult.value, preview);
      if (validLogPage(logData)) {
        const retainHistory = refreshesLoadedDataset && requestedStatusFilter !== "unanswered";
        // Reads confirmed after this load started still hold on its rows.
        const laterReads = confirmedReadsRef.current.filter((read) => read.seq > readSeqAtStart);
        confirmedReadsRef.current = laterReads;
        const loaded = laterReads.length
          ? logData.messages.map((m) => (!m.isRead && laterReads.some((read) => pendingReadCovers(read.pending, m)) ? { ...m, isRead: true } : m))
          : logData.messages;
        setMessages((prev) => (append && !logData.replacePages) || retainHistory
          ? mergeSmsMessages(prev.filter((m) => !m.inboxPreview), loaded, { reconcileHousehold: !append })
          : loaded);
        if (options.open) setReadyToOpen(options.open);
        if (replacesPending(logData) && shouldClosePendingThread(logData, activeThreadRef.current?.contactPhone)) {
          setActiveThread(null);
          setSmsView("threads");
        }
        replyPages.commit(scope, logData);
        smsPageRef.current = logData.page || page;
        setSmsPage(smsPageRef.current);
        setSmsHasMore(!!logData.hasMore);
        setSmsLoadedScope(scope);
        setSmsLoadError("");
      } else {
        setSmsLoadError("Messages could not be refreshed. Any messages shown are from the last successful load.");
      }
      if (!options.background) {
        const blockedData = blockedResult.value;
        if (Array.isArray(blockedData?.numbers)) {
          setBlocked(blockedFromNumbers(blockedData.numbers.filter((b) => b.blockType !== "silent_voicemail").map((b) => b.number)));
        }
      }
      setLoading(false);
    }).finally(() => {
      if (smsRequestRef.current !== controller) return;
      smsRequestRef.current = null;
      setOpening(null);
      setSmsRefreshing(false);
    });
  }, [customer?.id]);

  useReplyLayout(active, phoneInbox.current.office, statusFilterRef, smsSearchRef, loadData);
  useEffect(() => {
    if (!active || customer || routeLocationKeyRef.current === location.key) return;
    routeLocationKeyRef.current = location.key;
    const nextFilter = routeNeedsResponse ? "unanswered" : "all";
    statusFilterRef.current = nextFilter;
    setStatusFilter(nextFilter);
    returnToThreads();
    void loadData(smsSearchRef.current, { statusFilter: nextFilter });
  }, [active, customer, loadData, location.key, routeNeedsResponse, returnToThreads]);

  useEffect(() => {
    smsSearchRef.current = smsSearch.trim();
    if (!active || customer) return;
    const t = setTimeout(() => {
      loadData(smsSearch.trim(), { refresh: true, returnPages: returnPages.current });
      returnPages.current = null;
    }, smsSearch.trim() && !returnPages.current ? 300 : 0);
    return () => clearTimeout(t);
  }, [active, smsSearch, loadData]);

  useEffect(() => {
    if (!active || customer) return undefined;
    const refresh = () => {
      if (document.visibilityState === "hidden") return;
      void loadData(smsSearchRef.current, { refresh: true, background: true });
    };
    const timer = window.setInterval(refresh, 30000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
      smsRequestRef.current?.abort();
      smsStatsAbortRef.current?.abort();
    };
  }, [active, customer?.id, loadData]);

  const markMessagesRead = useCallback(
    async (thread) => {
      const { unreadIds, conversationIds, readBefore } = threadReadScope(thread);
      if (!unreadIds.length && !conversationIds.length) return;

      const readAt = new Date().toISOString();
      setMessages((prev) =>
        prev.map((m) =>
          unreadIds.includes(m.id) ? { ...m, isRead: true, readAt } : m,
        ),
      );
      setActiveThread((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          messages: prev.messages.map((m) =>
            unreadIds.includes(m.id) ? { ...m, isRead: true, readAt } : m,
          ),
        };
      });

      try {
        await adminFetch("/admin/communications/messages/read", {
          method: "POST",
          body: JSON.stringify({
            messageIds: unreadIds,
            conversationIds,
            readBefore,
          }),
        });
        notifyUnreadChanged();
      } catch {
        loadData(smsSearch.trim());
      }
    },
    [loadData, smsSearch],
  );

  // Mark read from the list (owner 2026-11-19): the dot clears at once and the
  // write waits LIST_READ_UNDO_MS so Undo can take it back. One list read waits
  // at a time; a second tap, leaving the page or the timer sends it. Undo ends
  // when the write starts; the dot stays hidden until the server answers.
  const [pendingRead, setPendingRead] = useState(null);
  const [sendingReads, setSendingReads] = useState([]);
  const hiddenReads = useMemo(() => (pendingRead ? [pendingRead, ...sendingReads] : sendingReads), [pendingRead, sendingReads]);
  // Mark all read waits until its first one is sent and answered.
  const bulkReadBusy = !!pendingRead?.all || sendingReads.some((read) => read.all);
  const [listReadError, setListReadError] = useState("");
  const pendingReadRef = useRef(null);
  const pendingReadTimerRef = useRef(null);
  // A list read goes out with keepalive while the shared keepalive budget has
  // room, so a tab that closes while it is in flight (after Undo is gone)
  // still delivers it. A request past the budget goes out as a normal one:
  // it still lands while the page stays open.
  const keepaliveBytesRef = useRef(0);
  const commitPendingRead = useCallback(async () => {
    const pending = pendingReadRef.current;
    window.clearTimeout(pendingReadTimerRef.current);
    pendingReadRef.current = null;
    if (!pending) return;
    setSendingReads((prev) => [...prev, pending]);
    setPendingRead((current) => (current === pending ? null : current));
    // The read the server took: all of `pending`, or only the batches that landed.
    let confirmed = pending;
    try {
      if (pending.all || pending.senderKey) {
        // A row's sender read covers that sender's older texts on pages not loaded.
        const body = JSON.stringify(pending.senderKey
          ? { readBefore: pending.readBefore, contactPhone: pending.contactPhone }
          : { readBefore: pending.readBefore });
        const keepalive = takeKeepaliveBudget(keepaliveBytesRef, body);
        try {
          await adminFetch("/admin/communications/messages/read-all", { method: "POST", keepalive, body });
        } finally {
          if (keepalive) keepaliveBytesRef.current -= body.length;
        }
      } else {
        // A row with no phone, or a technician's row: its loaded texts, in
        // batches all started at once so a tab that closes cannot stop the
        // later ones.
        const batches = [];
        for (let i = 0; i < pending.messageIds.length; i += LIST_READ_ID_BATCH) {
          batches.push(pending.messageIds.slice(i, i + LIST_READ_ID_BATCH));
        }
        // Every batch settles before the page is updated, so a failed one
        // cannot hide the ones that landed.
        const results = await Promise.allSettled(batches.map(async (messageIds) => {
          const body = JSON.stringify({ messageIds });
          const keepalive = takeKeepaliveBudget(keepaliveBytesRef, body);
          try {
            await adminFetch("/admin/communications/messages/read", { method: "POST", keepalive, body });
          } finally {
            if (keepalive) keepaliveBytesRef.current -= body.length;
          }
        }));
        const landed = batches.filter((_, i) => results[i].status === "fulfilled").flat();
        if (landed.length < pending.messageIds.length) confirmed = { ...pending, messageIds: landed, partial: true };
      }
      const readAt = new Date().toISOString();
      readCommitSeqRef.current += 1;
      confirmedReadsRef.current = [...confirmedReadsRef.current, { seq: readCommitSeqRef.current, pending: confirmed }];
      setMessages((prev) => prev.map((m) => (!m.isRead && pendingReadCovers(confirmed, m) ? { ...m, isRead: true, readAt } : m)));
      notifyUnreadChanged();
      if (confirmed.partial) throw new Error("Some read batches failed");
    } catch {
      setListReadError("The texts were not marked read. Try again.");
      loadData(smsSearchRef.current, { refresh: true });
    } finally {
      setSendingReads((prev) => prev.filter((read) => read !== pending));
    }
  }, [loadData]);
  const commitPendingReadRef = useRef(commitPendingRead);
  commitPendingReadRef.current = commitPendingRead;
  // Leaving the inbox sends a waiting read; closing or reloading the tab does
  // too (pagehide).
  useEffect(() => {
    const onPageHide = () => { void commitPendingReadRef.current(); };
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      void commitPendingReadRef.current();
    };
  }, []);
  const startListRead = (next) => {
    if (pendingReadRef.current) void commitPendingRead();
    setListReadError("");
    pendingReadRef.current = next;
    setPendingRead(next);
    pendingReadTimerRef.current = window.setTimeout(() => { void commitPendingRead(); }, LIST_READ_UNDO_MS);
  };
  const undoListRead = () => {
    window.clearTimeout(pendingReadTimerRef.current);
    pendingReadRef.current = null;
    setPendingRead(null);
  };
  const markThreadReadFromList = (thread) => {
    const { unreadIds, readBefore } = threadReadScope(thread);
    if (!unreadIds.length) return;
    // The row is one sender: read by that phone (not the conversation, which a
    // customer's second phone can share), up to the row's newest text. A
    // technician reads the row's loaded texts through the scoped id read.
    const senderKey = smsThreadKey(thread.contactPhone);
    if (!smsIsTechnicianRole && senderKey !== "unknown" && readBefore) {
      startListRead({ senderKey, contactPhone: thread.contactPhone, readBefore, label: "Marked read" });
    } else {
      startListRead({ messageIds: unreadIds, label: "Marked read" });
    }
  };
  const markAllReadFromList = () => {
    // A second tap while one waits or is out would send or repeat the first and leave Undo nothing to take back.
    if (bulkReadBusy) return;
    // The cutoff comes from the whole list only, never from search or Unanswered results still on screen.
    if (replyPages.loaded.current?.search !== "" || replyPages.loaded.current.statusFilter === "unanswered") return;
    const readBefore = newestCreatedAt(inboxRows);
    if (!readBefore) return;
    startListRead({ all: true, readBefore, blockedKeys: blocked, label: "Marked all texts read" });
  };

  const lastCustomerReadKeyRef = useRef(null);
  useEffect(() => {
    if (!active || !customer || customerHistoryPreview) return;
    const messages = customerMessages.filter((message) => message.channel === "sms");
    const hasUnreadSms = messages.some((m) => m.direction === "inbound" && !m.isRead);
    const readKey = `${customer.id}|${customerReadScope?.readBefore || ""}|${(customerReadScope?.conversationIds || []).join(",")}`;
    if (!hasUnreadSms && lastCustomerReadKeyRef.current === readKey) return;
    // The read boundary comes from the loaded customer thread, including its
    // older conversations; SMS arriving after that snapshot remain unread.
    if (messages.length || customerReadScope?.conversationIds?.length) {
      void Promise.resolve(markMessagesRead({
        messages,
        conversationIds: customerReadScope?.conversationIds,
        lastTimestamp: customerReadScope?.readBefore,
      })).then(() => {
        lastCustomerReadKeyRef.current = readKey;
      });
    }
  }, [active, customer?.id, customerMessages, customerReadScope, customerHistoryPreview, markMessagesRead]);

  useEffect(() => {
    if (!active) return undefined;
    const phone = toNumber.trim();
    if (!phone && !selectedCustomerId) {
      setAgentDraft(null);
      setAgentDraftLoading(false);
      setSelectedAgentDraft(null);
      setTranslationAssist(null);
      setThreadAssist(EMPTY_THREAD_ASSIST);
      return;
    }

    // The recipient changed: the previous customer's translation card (and its
    // Use Reply) must not stay on screen while the new one loads. A message
    // refresh for the same recipient re-reads it in place.
    const assistRecipient = `${selectedCustomerId || ""}|${phoneKey(phone)}`;
    if (translationRecipientRef.current !== assistRecipient) {
      setTranslationAssist(null);
      setThreadAssist(EMPTY_THREAD_ASSIST);
    }
    translationRecipientRef.current = assistRecipient;
    let cancelled = false;
    let retry = null;
    const t = setTimeout(() => {
      const params = new URLSearchParams();
      if (selectedCustomerId) params.set("customerId", selectedCustomerId);
      if (phone) params.set("phone", phone);
      setAgentDraftLoading(true);
      adminFetch(`/admin/communications/agent-draft?${params.toString()}`)
        .then((d) => {
          if (!cancelled) {
            setAgentDraft(d?.draft || null);
            setThreadAssist(extractThreadAssist(d));
            // (a translation card's Use Reply anchor has no decisionId: it stays with the draft and is re-checked at send)
            setSelectedAgentDraft((current) => current?.translationTrialId || current?.decisionId === d?.draft?.decisionId ? current : null);
            // only for the customer it was read for (a phone-only lookup carries none)
            const translation = d?.translation && d.translation.customerId === selectedCustomerId ? d.translation : null;
            setTranslationAssist(translation && !translation.pending ? translation : null);
            // the translation of a text that just arrived is still being checked: ask again shortly
            // (the server says how soon, and stops saying so once a trial can no longer be running)
            if (translation?.pending) retry = setTimeout(() => setAssistRetry((n) => n + 1), Math.max(Number(translation.retryInMs) || 15000, 5000));
          }
        })
        .catch(() => {
          if (!cancelled) {
            setAgentDraft(null);
            setSelectedAgentDraft((current) => current?.translationTrialId ? current : null);
            setTranslationAssist(null);
            // Keep the last loaded threadAssist for the same recipient so a
            // transient background refresh error does not unmount inline draft
            // cards and wipe an in-progress revision. Recipient switches and
            // cleared recipients already reset threadAssist above.
          }
        })
        .finally(() => {
          if (!cancelled) setAgentDraftLoading(false);
        });
    }, 200);

    return () => {
      cancelled = true;
      clearTimeout(t);
      clearTimeout(retry);
    };
  }, [active, toNumber, selectedCustomerId, threadVersion, assistRetry]);

  // The suggested reply is good until the server's stated moment (a day after
  // the text): drop it then, keep the translation.
  useEffect(() => {
    if (!translationAssist?.replyTranslated || !translationAssist.replyExpiresAt) return undefined;
    const { trialId } = translationAssist;
    const expire = () => setTranslationAssist((current) => current?.trialId === trialId
      ? { ...current, replyEnglish: null, replyTranslated: null, replyExpiresAt: null, heldReason: "The suggested reply is out of date." }
      : current);
    const t = setTimeout(expire, Math.min(Math.max(new Date(translationAssist.replyExpiresAt).getTime() - Date.now(), 0), 2 ** 31 - 1));
    return () => clearTimeout(t);
  }, [translationAssist]);

  // Any edit makes the text the staff member's own: only the checked translation itself rides with its trial
  // (the server refuses an edited body under a trial id). While it rides, the send is immediate.
  useEffect(() => {
    if (!selectedAgentDraft?.translationTrialId) return;
    if (msgBody.trim() !== String(selectedAgentDraft.suggestedMessage || "").trim()) setSelectedAgentDraft(null);
    else if (sendTiming !== "now") setSendTiming("now");
  }, [msgBody, selectedAgentDraft, setSelectedAgentDraft, sendTiming, setSendTiming]);

  // Prefill compose from deep links (Estimates/Customers SMS button, Agent Ops drafts).
  useEffect(() => {
    if (customer) return;
    const params = new URLSearchParams(window.location.search);
    const phone = params.get("phone");
    const queryFromNumber = findKnownWavesNumber(params.get("fromNumber"));
    // A technician's Text link names the customer too: the server refuses a technician's text with no customer.
    const linkedCustomerId = params.get("customerId");
    if (phone) {
      setToNumber(phone);
      setToSearch("");
      const nextCustomerId = selectedCustomerId || (linkedCustomerId && UUID_PATTERN.test(linkedCustomerId) ? linkedCustomerId : null);
      if (nextCustomerId && !selectedCustomerId) setSelectedCustomerId(nextCustomerId);
      if (queryFromNumber && !loadedMessageDraft) {
        explicitQueryFromRef.current = { phone, fromNumber: queryFromNumber };
        selectSmsRecipient(phone, queryFromNumber, nextCustomerId);
      }
    }
    const draftId = params.get("draftId");
    if (draftId) {
      let cancelled = false;
      const request = ++approvalDraftRequestRef.current;
      adminFetch(`/admin/drafts/${encodeURIComponent(draftId)}`)
        .then((draft) => {
          if (cancelled || request !== approvalDraftRequestRef.current || phoneKey(rewriteContextRef.current.toNumber) !== phoneKey(phone)) return;
          const draftPhone = draft?.recipientPhone || draft?.customerPhone || "";
          let finalPhone = phone || draftPhone;
          if (draftPhone && (!phone || phoneKey(phone) !== phoneKey(draftPhone))) {
            setToNumber(draftPhone);
            finalPhone = draftPhone;
          }
          // The draft payload carries the CONFIG-resolved From
          // (resolvedFromNumber/-Label come from TWILIO_NUMBERS on the
          // server — the same authority the send path uses), so the
          // composer thread-locks to the conversation's own line without
          // consulting the client's hardcoded list; a GBP-tracking-anchored
          // thread would otherwise fall to the composer default and split
          // (Codex #3700 r6 P1). This also records the from-number the
          // STATE is becoming, not the initial closure value — a stale
          // capture would trip the mismatch effect below and silently
          // detach the draft (r2 P1).
          const draftFrom = draft?.resolvedFromNumber || queryFromNumber || null;
          const draftCustomerId = draft?.customerId && draft?.customerPhone && phoneKey(finalPhone) === phoneKey(draft.customerPhone) ? draft.customerId : null;
          setDraftForRecipient(finalPhone ? smsThreadKey(finalPhone) : "", (saved) => {
            const sameApproval = saved.loadedMessageDraft?.id === draft?.id;
            if (!sameApproval && (saved.msgBody.trim() || saved.attachments.length || saved.loadedMessageDraft)) {
              setSendResult({ ok: false, text: "Your saved draft was kept. Clear it before reopening this approval link." });
              return {};
            }
            return {
            ...(!sameApproval ? { attachments: [], insertedResched: null, insertedReservice: null, insertedCustomerLinks: {}, selectedAgentDraft: null, replyContext: null, sendTiming: "now", sendCustomAt: "" } : {}),
            msgBody: saved.loadedMessageDraft?.id === draft?.id ? saved.msgBody : (draft?.draftResponse || "").slice(0, 1000),
            fromNumber: draftFrom || saved.fromNumber,
            selectedCustomerId: draftCustomerId,
            threadLock: draftFrom ? { contactPhone: finalPhone, ourNumber: draftFrom, label: draft?.resolvedFromLabel || NUMBER_LABEL_MAP[draftFrom] || draftFrom } : saved.threadLock,
            loadedMessageDraft: smsIsAdminRole && draft?.id ? {
              id: draft.id,
              draftResponse: draft.draftResponse || "",
              recipientPhone: finalPhone,
              fromNumber: draftFrom || saved.fromNumber,
            } : null,
            };
          });
        })
        .catch(() => {
          if (!cancelled) setSendResult({ ok: false, text: "The approval draft could not be refreshed. Your saved text is retained." });
        });
      return () => { cancelled = true; };
    }
    const draft = params.get("draft");
    if (draft && !msgBody && !loadedMessageDraft) setMsgBody(draft.slice(0, 1000));
  }, []);

  useEffect(() => {
    if (!loadedMessageDraft?.id) return;
    if (
      phoneKey(toNumber) !== phoneKey(loadedMessageDraft.recipientPhone) ||
      fromNumber !== loadedMessageDraft.fromNumber
    ) {
      setLoadedMessageDraft(null);
    }
  }, [fromNumber, loadedMessageDraft, toNumber]);

  // Invalidate a stale "Text back" context the moment the compose target no
  // longer matches the row it was minted for — an edited recipient number,
  // a different picked customer, or opening another thread. Without this a
  // recruiting inbox row's messageId could ride onto an unrelated send and
  // get routed onto the recruiting rail server-side (Codex #4623 P1).
  useEffect(() => {
    if (!replyContext) return;
    if (
      phoneKey(toNumber) !== replyContext.phone ||
      (selectedCustomerId || null) !== (replyContext.customerId || null)
    ) {
      setReplyContext(null);
    }
  }, [toNumber, selectedCustomerId]);

  // Compute the scheduled-for value as an ET-naive wall-clock string
  // (YYYY-MM-DDTHH:MM) or null if "now". The server parses ET-naive strings
  // via parseETDateTime() — emitting ISO/UTC here would lose the ET intent
  // when the admin browser isn't on America/New_York. Mirrors the invoice
  // builder's invoiceScheduledFor() pattern.
  const etDateOnly = (date) => {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(date);
    const get = (t) => parts.find((p) => p.type === t)?.value;
    return `${get("year")}-${get("month")}-${get("day")}`;
  };
  const resolveScheduledFor = () => {
    if (sendTiming === "now") return { value: null, error: null };
    if (smsIsTechnicianRole) return { value: null, error: "Scheduled sends are office-only. Send now instead." };
    if (sendTiming === "tomorrow_8") {
      const [y, m, d] = etDateOnly(new Date()).split("-").map(Number);
      // Build "tomorrow in ET" by adding 1 day at UTC noon (collision-free
      // around DST boundaries), then re-format in ET.
      const tomorrow = new Date(Date.UTC(y, m - 1, d + 1, 12, 0, 0));
      return { value: `${etDateOnly(tomorrow)}T08:00`, error: null };
    }
    if (!sendCustomAt) return { value: null, error: "Pick a date and time" };
    return { value: sendCustomAt, error: null };
  };
  // Format the ET-naive string for the confirmation toast without
  // routing through `new Date(etNaive)`, which would interpret the
  // wall-clock parts in the admin browser's timezone. Stuffing the ET
  // parts into a UTC instant and formatting in UTC reproduces the
  // intended ET wall-clock 1:1.
  const formatScheduledForToast = (etNaive) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(etNaive);
    if (!m) return etNaive;
    const utc = new Date(
      Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])),
    );
    return utc.toLocaleString("en-US", {
      timeZone: "UTC",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  };

  const handleSend = async () => {
    const preSendBlock = preSendSmsBlockReason({ customer, selectedCustomerId });
    if (preSendBlock) {
      setSendResult({ ok: false, text: preSendBlock });
      return;
    }
    // The inbox row this send answers — only when the retained "Text back"
    // context still matches the live compose target (Codex #4623 P1); a
    // diverged recipient/customer sends `undefined`, never a stale id. The
    // same value rides BOTH the immediate and the scheduled send (r30 P1):
    // the server routes an immediate recruiting reply onto the recruiting
    // rail and refuses to schedule one at all.
    const carriedReplyToMessageId =
      replyContext &&
      phoneKey(toNumber) === replyContext.phone &&
      (selectedCustomerId || null) === (replyContext.customerId || null)
        ? replyContext.messageId
        : undefined;
    if (sendInFlightRef.current || uploading || rewritingSms || aiDrafting || hearing) return;
    if (!toNumber.trim() || (!msgBody.trim() && attachments.length === 0))
      return;
    const { value: scheduledFor, error: scheduleErr } = resolveScheduledFor();
    if (scheduleErr) {
      setSendResult({ ok: false, text: scheduleErr });
      return;
    }
    if (scheduledFor && attachments.length > 0) {
      setSendResult({
        ok: false,
        text: "Attachments aren't supported on scheduled sends yet — send now, or remove attachments.",
      });
      return;
    }
    if (loadedMessageDraft?.id && scheduledFor) {
      setSendResult({ ok: false, text: "Approval drafts must be sent immediately and cannot be scheduled." });
      return;
    }
    if (loadedMessageDraft?.id && attachments.length > 0) {
      setSendResult({ ok: false, text: "Draft approval does not support attachments. Remove attachments or start a new SMS." });
      return;
    }
    // A composer-inserted review link is marked delivered by the immediate
    // /sms send. The scheduled and draft-approval paths can't do that yet,
    // so a review ask riding them would go out untracked — invisible to the
    // 3-in-180d cap and cooldown — and could double-ask later. Block instead.
    if (insertedCustomerLinks.review_request && (scheduledFor || loadedMessageDraft?.id)) {
      setSendResult({
        ok: false,
        text: "Review request links can only go on an immediate send — send now, or remove the review link first.",
      });
      return;
    }
    // A per-row bearer credential (Auto Pay setup, contract signing, prep
    // guide — anything the server minted with an expiresAt — plus the
    // kinds it flags immediateOnly: card request, statement pay, appointment
    // page, service report, project report) is only
    // re-checked at delivery on the immediate send; the schedule picker has
    // no upper bound and a draft dispatches without a re-check. Immediate
    // sends only, same rule as review links (the server re-fences).
    {
      const bearer = Object.entries(insertedCustomerLinks).find(([, entry]) => entry?.expiresAt || entry?.immediateOnly);
      if (bearer && (scheduledFor || loadedMessageDraft?.id)) {
        const name = CUSTOMER_COMPOSER_LINKS.find((l) => l.key === bearer[0])?.name || "This";
        setSendResult({
          ok: false,
          text: `${name}s are re-checked at delivery — send now, or remove that link first.`,
        });
        return;
      }
    }
    // SYNCHRONOUS bearer-link check at the send boundary: the recipient-
    // change strip runs in an effect (and defers while `sending`), so a
    // recipient edit followed immediately by Send can race it and transmit
    // the PREVIOUS customer's tokenized pay/estimate/review URL. Re-verify
    // every tracked link still in the body against the current recipient
    // right now; any mismatch refuses the send — the effect strips the
    // stale line as soon as it runs.
    {
      const trimmedTo = toNumber.trim();
      const recipientKey = trimmedTo ? smsThreadKey(trimmedTo) : "";
      const staleLink = Object.values(insertedCustomerLinks).some(
        (entry) =>
          bodyHasLink(msgBody, entry.url) &&
          (entry.recipientKey !== recipientKey ||
            (selectedCustomerId || null) !== entry.customerId),
      );
      if (staleLink) {
        setSendResult({
          ok: false,
          text: "A customer link in this message was minted for a different recipient — remove it and re-insert before sending.",
        });
        return;
      }
    }
    if (!fromNumber.trim()) {
      setSendResult({ ok: false, text: "Choose a sending number before sending this message." });
      return;
    }
    // Upload keys contain their creation time; the attachment route signs URLs for 24 hours.
    const expiredAttachment = attachments.some(({ key }) => {
      const uploadedAt = /^sms-attachments\/(\d+)-/.exec(key || "")?.[1];
      return uploadedAt && Number(uploadedAt) + 24 * 60 * 60 * 1000 <= Date.now();
    });
    if (expiredAttachment) {
      setSendResult({ ok: false, text: "An attachment has expired. Remove it and attach it again before sending." });
      return;
    }
    const linkedVisitIds = trackedVisitIdsInBody(msgBody, insertedResched, insertedCustomerLinks);
    setSending(true);
    sendInFlightRef.current = true;
    setSendResult(null);
    try {
      if (loadedMessageDraft?.id) {
        const original = String(loadedMessageDraft.draftResponse || "").trim();
        const revised = msgBody.trim();
        if (revised === original) {
          await adminFetch(`/admin/drafts/${encodeURIComponent(loadedMessageDraft.id)}/approve`, {
            method: "PUT",
            body: JSON.stringify({ fromNumber }),
          });
        } else {
          await adminFetch(`/admin/drafts/${encodeURIComponent(loadedMessageDraft.id)}/revise`, {
            method: "PUT",
            body: JSON.stringify({ revisedResponse: revised, fromNumber, linkedVisitIds: linkedVisitIds.length ? linkedVisitIds : undefined }),
          });
        }
        setSendResult({ ok: true, text: "Draft sent." });
      } else if (scheduledFor) {
        await adminFetch("/admin/communications/schedule-sms", {
          method: "POST",
          body: JSON.stringify({
            to: toNumber.trim(),
            body: msgBody.trim(),
            customerId: selectedCustomerId || undefined,
            // The scheduled send carries the same context (Codex #4623 r30
            // P1): the server refuses to schedule an applicant reply, so a
            // retained recruiting context can never become a queued
            // customer text on a shared phone.
            replyToMessageId: carriedReplyToMessageId,
            messageType: "manual",
            fromNumber,
            scheduledFor,
            linkedVisitIds: linkedVisitIds.length ? linkedVisitIds : undefined,
            agentDecisionId: selectedAgentDraft?.decisionId || undefined,
            agentDraft: selectedAgentDraft?.decisionId ? selectedAgentDraft.suggestedMessage || undefined : undefined,
            // Use Reply on the translation card: the server re-checks the reply is still current
            translationTrialId: selectedAgentDraft?.translationTrialId || undefined,
          }),
        });
        setSendResult({
          ok: true,
          text: `Scheduled for ${formatScheduledForToast(scheduledFor)}.`,
        });
      } else {
        // Consultation can resolve to a lead with no customer row at all —
        // the resolved lead rides on the inserted link (server: the
        // lead-only fallback in /customer-link). The send stays on THIS
        // route (pre-push Codex P1) — rerouting it to POST
        // /admin/leads/:id/send-sms, as an earlier round did, bypasses this
        // route's own interlocks (the Agent Review draft's atomic claim,
        // pending-suggestion thread parking, the active auto-send check).
        // leadId rides in the body instead; the server records the lead
        // audit trail (mirroring /admin/leads/:id/send-sms's own via a
        // shared function) when no customer resolved.
        // Sent with or without a selected customer, so the server binds the
        // link to its lead and records the outreach (Codex #4709 r9 P1).
        const consultationLeadId = insertedCustomerLinks.consultation?.leadId || null;
        const sent = await adminFetch("/admin/communications/sms", {
          method: "POST",
          body: JSON.stringify({
            to: toNumber.trim(),
            body: msgBody.trim(),
            customerId: selectedCustomerId || undefined,
            leadId: consultationLeadId || undefined,
            // The inbox row this answers: a recruiting row keeps the reply on the
            // recruiting rail even when the shared phone is a linked customer's.
            replyToMessageId: carriedReplyToMessageId, replyToCreatedAt: resolveReplyToCreatedAt(replyContext, activeThread),
            messageType: "manual",
            fromNumber,
            mediaUrls:
              attachments.length > 0
                ? attachments.map((a) => a.url)
                : undefined,
            mediaAttachments:
              attachments.length > 0
                ? attachments.map(({ previewUrl, ...a }) => a)
                : undefined,
            agentDecisionId: selectedAgentDraft?.decisionId || undefined,
            agentDraft: selectedAgentDraft?.decisionId ? selectedAgentDraft.suggestedMessage || undefined : undefined,
            // Use Reply on the translation card: the server re-checks the reply is still current
            translationTrialId: selectedAgentDraft?.translationTrialId || undefined,
            // The send that just left IS the review ask — the server marks
            // the inline review_requests row delivered (see /sms route).
            reviewRequestId: insertedCustomerLinks.review_request?.requestId || undefined,
            // Both: email the same ask once the text has really sent.
            reviewRequestEmail: insertedCustomerLinks.review_request?.emailToo ? true : undefined,
            // A freshly inserted contract signing link is unwritten until
            // this send activates it — the server needs the contract it names.
            contractId: insertedCustomerLinks.contract?.contractId || undefined,
            // The visits the draft's reschedule / appointment links point at: the server's shared send
            // step holds the text while one of them is a street-level address hold.
            linkedVisitIds: linkedVisitIds.length ? linkedVisitIds : undefined,
          }),
        });
        if (!isAcceptedSms(sent)) {
          throw new Error(sent?.reason || sent?.error || "Text was not handed to the provider. Your draft is retained.");
        }
        setSendResult({ ok: true, text: `Provider accepted; delivery is not yet confirmed.${reviewEmailNote(sent?.reviewEmail)}` }); partnerHeadsUp.recordAcceptedSend(msgBody, sent);
      }
      // the text the translation card answered has now been answered
      setTranslationAssist(null);
      notifyUnreadChanged();
      const { cleared, persisted } = clearDraft(draftRevision);
      if (cleared && persisted) {
        toSearchAbortRef.current?.abort();
        toSearchSeqRef.current += 1;
        setToResults([]);
        setToNumber(customer?.phone || "");
        setToSearch("");
        if (customer) setSelectedCustomerId(customer.id);
      }
      if (!persisted) {
        setSendResult((result) => ({ ...result, text: `${result.text} Recovery storage could not be cleared. Check message history before resending any draft recovered after a reload.` }));
      }
      setAgentDraft(null);
      // Release blob preview URLs before clearing so we don't leak them.
      for (const a of cleared ? attachments : []) {
        if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
      }
      if (customer) await onSent?.();
      else await loadData(smsSearch.trim(), { refresh: true });
    } catch (e) {
      setSendResult({ ok: false, text: `Failed: ${e.message}` });
    } finally {
      sendInFlightRef.current = false;
      setSending(false);
    }
  };

  const leaveApprovalDraft = () => {
    approvalDraftRequestRef.current += 1;
    const { cleared, persisted } = clearDraft(draftRevision);
    if (!cleared) return;
    for (const attachment of attachments) {
      if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
    }
    const url = new URL(window.location.href);
    url.searchParams.delete("draftId");
    url.searchParams.delete("draft");
    window.history.replaceState(window.history.state, "", url);
    setSendResult({
      ok: persisted,
      text: persisted
        ? "Approval draft closed."
        : "Approval draft closed here, but recovery storage could not be updated. It may return after a reload.",
    });
  };

  const discardAgentDraft = () => {
    setMsgBody("");
    setSelectedAgentDraft(null);
    setSendResult({ ok: true, text: "Agent draft discarded." });
  };

  // Upload one-or-more image files → S3 → mediaUrls. Called from the hidden
  // <input type="file">triggered by the + button.
  const uploadAttachments = async (fileList) => {
    const files = Array.from(fileList || []);
    if (files.length === 0) return;
    const remaining = 10 - attachments.length;
    if (remaining <= 0) {
      alert("Max 10 attachments per message");
      return;
    }
    const queue = files.slice(0, remaining);
    // Twilio rejects an MMS whose body + all media exceeds 5MB total, so the
    // per-file 5MB cap isn't enough once several images are attached. Rather
    // than refuse the batch, shrink it to fit: a batch that already fits
    // uploads untouched, and one that doesn't sheds the least quality that
    // gets it under budget. Compressing HERE — before the upload — means the
    // multer per-file cap, the attachment token's bound size, and the
    // send-time aggregate check all see the final bytes.
    const existingBytes = attachments.reduce((s, a) => s + (a.size || 0), 0);
    setUploading(true);
    setCompressing(true);
    try {
      const fit = await fitImagesToBudget(queue, {
        availableBytes: MMS_TOTAL_BUDGET_BYTES - existingBytes,
      });
      if (!fit.ok) {
        // Report the whole tray, not just this selection, and name the target
        // we actually enforce — a 4.7MB uncompressible file is over our 4.5MB
        // safety budget while still under Twilio's 5MB ceiling.
        alert(
          `Attachments would total ${
            fit.bestBytesIsFloor ? "at least " : ""
          }${formatBytes(
            existingBytes + fit.bestBytes,
          )} even after compression, over the ${formatBytes(
            MMS_TOTAL_BUDGET_BYTES,
          )} per-message budget. Remove an image and try again.`,
        );
        return;
      }
      setCompressing(false);
      const fd = new FormData();
      for (const f of fit.files) fd.append("attachments", f);
      const token = localStorage.getItem("waves_admin_token");
      const r = await fetch(`${API_BASE}/admin/communications/attach`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: fd,
      });
      if (!r.ok) {
        const err = await r.json().catch(() => ({}));
        throw new Error(err.error || `Upload failed (${r.status})`);
      }
      const d = await r.json();
      const withPreview = d.attachments.map((a, idx) => ({
        ...a,
        previewUrl: URL.createObjectURL(fit.files[idx]),
      }));
      setAttachments((prev) => [...prev, ...withPreview]);
    } catch (e) {
      alert(`Upload failed: ${e.message}`);
    } finally {
      setCompressing(false);
      setUploading(false);
    }
  };

  // Photos are compressed before their upload starts, so no save is open yet,
  // and the upload lands in the stored text draft even after a page move. Each
  // upload holds an out-of-date tab's reload until it settles
  // (lib/reloadHolds.js).
  const handleUpload = (fileList) => holdReloadWhileSending("text-attachment", () => uploadAttachments(fileList));

  const removeAttachment = (idx) => {
    setAttachments((prev) => {
      const next = [...prev];
      const [removed] = next.splice(idx, 1);
      if (removed?.previewUrl) URL.revokeObjectURL(removed.previewUrl);
      return next;
    });
  };

  // Insert the recipient's self-serve reschedule link (their next upcoming
  // visit's tokened /reschedule page) into the message body. The server
  // resolves WHICH visit; feedback lands in the sendResult line under the
  // buttons so the operator can see what the link points to before sending.
  const handleInsertRescheduleLink = async () => {
    const requestRecipient = toNumber.trim();
    if (!requestRecipient || insertingResched) return;
    const requestRecipientKey = smsThreadKey(requestRecipient);
    const requestCustomerId = selectedCustomerId || null;
    const requestThreadKey = activeThread?.contactPhone
      ? smsThreadKey(activeThread.contactPhone)
      : "";
    // Stale-response guard (mirrors handleRewriteSms): the operator may
    // switch threads or edit the recipient while the request is in flight —
    // applying the response then would drop THIS customer's bearer link (or
    // its error) into a message addressed to someone else. Discard silently.
    const rescheduleContextChanged = () => {
      const latest = rewriteContextRef.current;
      const latestRecipient = latest.toNumber.trim();
      const latestRecipientKey = latestRecipient
        ? smsThreadKey(latestRecipient)
        : "";
      return (
        latestRecipientKey !== requestRecipientKey ||
        (latest.selectedCustomerId || null) !== requestCustomerId ||
        latest.activeThreadKey !== requestThreadKey
      );
    };
    setInsertingResched(true);
    setSendResult(null);
    try {
      // POST body, never a query string — the request logger's redacted-url
      // does not treat `phone` as sensitive, so a GET would write the
      // customer's number to the request logs on every click.
      const d = await adminFetch("/admin/communications/reschedule-link", {
        method: "POST",
        body: JSON.stringify({
          phone: requestRecipient,
          customerId: requestCustomerId || undefined,
        }),
      });
      if (rescheduleContextChanged()) return;
      const clause = (d.line || "").trim() || `Reschedule online: ${d.url}`;
      // Noon anchor keeps the Y-M-D string on its own calendar day in every
      // US zone (same idiom as the server's reschedule confirmation copy).
      const day = new Date(
        `${d.appointment.scheduledDate}T12:00:00`,
      ).toLocaleDateString("en-US", {
        weekday: "short",
        month: "short",
        day: "numeric",
      });
      // Empty composer → prefill a full greeting message (recipient first
      // name + the visit the link points to); anything already typed keeps
      // the bare clause-append behavior.
      const prefill = buildReschedulePrefill({
        firstName: d.firstName,
        day,
        serviceType: d.appointment.serviceType,
        url: d.url,
      });
      // Replace-don't-stack: every lookup mints a FRESH short code, and the
      // strip-on-recipient-change effect only knows the one tracked URL — a
      // second click stacking a second clause would leave the first link
      // unstrippable. Drop any line carrying the previously tracked URL
      // before appending. (Inserts are serialized by the insertingResched
      // guard, so the click-time snapshot of insertedResched is current; if
      // the operator already deleted that line, the filter is a no-op.)
      const prevUrl = insertedResched?.url || null;
      setMsgBody((b) => {
        const base = prevUrl
          ? b
              .split("\n")
              .filter((l) => !l.includes(prevUrl))
              .join("\n")
              .replace(/\n{3,}/g, "\n\n")
              .trim()
          : b;
        return base.trim()
          ? `${base.replace(/\s+$/, "")}\n\n${clause}`
          : prefill || clause;
      });
      setInsertedResched({
        url: d.url,
        recipientKey: requestRecipientKey,
        customerId: requestCustomerId,
        // The visit the link points at: the send carries it so a street-level address hold blocks the text.
        visitId: d.appointment?.id || null,
      });
      setSendResult({
        ok: true,
        text: `Reschedule link added — points to the ${day}${
          d.appointment.serviceType ? ` ${d.appointment.serviceType}` : ""
        } visit.`,
      });
    } catch (e) {
      if (!rescheduleContextChanged()) {
        setSendResult({ ok: false, text: e.message });
      }
    } finally {
      setInsertingResched(false);
    }
  };

  // An inserted reschedule link is a bearer credential for ONE customer's
  // visit — it must not survive a recipient change. If To (or the selected
  // customer) no longer matches what the link was minted for, strip the
  // link's line from the body and say so. Also forgets the tracked link once
  // the operator deletes it (or the body clears on send).
  useEffect(() => {
    if (!insertedResched) return;
    // Canonical presence (bodyHasLink): a harmless edit such as a hostname case change leaves the same live
    // link in the body, so its tracking — and the visit id the send carries — must stay.
    if (!bodyHasLink(msgBody, insertedResched.url)) {
      setInsertedResched(null);
      return;
    }
    const currentRecipient = toNumber.trim();
    const currentRecipientKey = currentRecipient
      ? smsThreadKey(currentRecipient)
      : "";
    if (
      currentRecipientKey !== insertedResched.recipientKey ||
      (selectedCustomerId || null) !== insertedResched.customerId
    ) {
      setMsgBody((b) => stripLinkLines(b, insertedResched.url));
      setInsertedResched(null);
      setSendResult({
        ok: true,
        text: "Reschedule link removed — the recipient changed.",
      });
    }
  }, [insertedResched, msgBody, toNumber, selectedCustomerId]);

  // Insert the recipient's standing self-serve re-service link (their free
  // between-visit callback booking page) into the message body. The server
  // resolves eligibility from LIVE plan state (active recurring / WaveGuard
  // only) and answers 404 with a plain reason when there is no lane.
  const handleInsertReserviceLink = async () => {
    const requestRecipient = toNumber.trim();
    if (!requestRecipient || insertingReservice) return;
    const requestRecipientKey = smsThreadKey(requestRecipient);
    const requestCustomerId = selectedCustomerId || null;
    const requestThreadKey = activeThread?.contactPhone
      ? smsThreadKey(activeThread.contactPhone)
      : "";
    // Stale-response guard (same contract as handleInsertRescheduleLink):
    // discard the response if the operator moved on mid-flight.
    const reserviceContextChanged = () => {
      const latest = rewriteContextRef.current;
      const latestRecipient = latest.toNumber.trim();
      const latestRecipientKey = latestRecipient
        ? smsThreadKey(latestRecipient)
        : "";
      return (
        latestRecipientKey !== requestRecipientKey ||
        (latest.selectedCustomerId || null) !== requestCustomerId ||
        latest.activeThreadKey !== requestThreadKey
      );
    };
    setInsertingReservice(true);
    setSendResult(null);
    try {
      // POST body, never a query string — same request-log redaction reason
      // as the reschedule lookup.
      const d = await adminFetch("/admin/communications/reservice-link", {
        method: "POST",
        body: JSON.stringify({
          phone: requestRecipient,
          customerId: requestCustomerId || undefined,
        }),
      });
      if (reserviceContextChanged()) return;
      const clause = (d.line || "").trim() || `Book your free re-service: ${d.url}`;
      const laneLabel =
        Array.isArray(d.lanes) && d.lanes.length
          ? d.lanes
              .map((l) => (l === "pest" ? "pest" : l === "lawn" ? "lawn" : l))
              .join(" + ")
          : null;
      // Empty composer → full greeting message; typed draft → clause append
      // (same contract as the reschedule insert).
      const prefill = buildReservicePrefill({
        firstName: d.firstName,
        laneLabel,
        url: d.url,
      });
      // Replace-don't-stack, same as the reschedule insert: drop any line
      // carrying the previously tracked URL before appending the fresh one.
      const prevUrl = insertedReservice?.url || null;
      setMsgBody((b) => {
        const base = prevUrl
          ? b
              .split("\n")
              .filter((l) => !l.includes(prevUrl))
              .join("\n")
              .replace(/\n{3,}/g, "\n\n")
              .trim()
          : b;
        return base.trim()
          ? `${base.replace(/\s+$/, "")}\n\n${clause}`
          : prefill || clause;
      });
      setInsertedReservice({
        url: d.url,
        recipientKey: requestRecipientKey,
        customerId: requestCustomerId,
      });
      setSendResult({
        ok: true,
        text: `Re-service link added${laneLabel ? ` — covers the ${laneLabel} plan` : ""}.`,
      });
    } catch (e) {
      if (!reserviceContextChanged()) {
        setSendResult({ ok: false, text: e.message });
      }
    } finally {
      setInsertingReservice(false);
    }
  };

  // Same bearer-credential rule as the reschedule link: an inserted
  // re-service link must not survive a recipient change, and the tracked
  // link is forgotten once the operator deletes it from the body.
  useEffect(() => {
    if (!insertedReservice) return;
    if (!msgBody.includes(insertedReservice.url)) {
      setInsertedReservice(null);
      return;
    }
    const currentRecipient = toNumber.trim();
    const currentRecipientKey = currentRecipient
      ? smsThreadKey(currentRecipient)
      : "";
    if (
      currentRecipientKey !== insertedReservice.recipientKey ||
      (selectedCustomerId || null) !== insertedReservice.customerId
    ) {
      setMsgBody((b) =>
        b
          .split("\n")
          .filter((l) => !l.includes(insertedReservice.url))
          .join("\n")
          .replace(/\n{3,}/g, "\n\n")
          .trim(),
      );
      setInsertedReservice(null);
      setSendResult({
        ok: true,
        text: "Re-service link removed — the recipient changed.",
      });
    }
  }, [insertedReservice, msgBody, toNumber, selectedCustomerId]);

  // Insert the selected customer's moving link. The server opens the
  // customer's move if there is none. Nothing is sent: the operator's own send
  // is the only text.
  const handleInsertMovingLink = async () => {
    const requestRecipient = toNumber.trim();
    if (!requestRecipient || insertingMoving) return;
    const requestRecipientKey = smsThreadKey(requestRecipient);
    const requestCustomerId = selectedCustomerId || null;
    const requestThreadKey = activeThread?.contactPhone
      ? smsThreadKey(activeThread.contactPhone)
      : "";
    const movingContextChanged = () => {
      const latest = rewriteContextRef.current;
      const latestRecipient = latest.toNumber.trim();
      const latestRecipientKey = latestRecipient
        ? smsThreadKey(latestRecipient)
        : "";
      return (
        latestRecipientKey !== requestRecipientKey ||
        (latest.selectedCustomerId || null) !== requestCustomerId ||
        latest.activeThreadKey !== requestThreadKey
      );
    };
    setInsertingMoving(true);
    setSendResult(null);
    try {
      const d = await adminFetch("/admin/communications/moving-link", {
        method: "POST",
        body: JSON.stringify({
          phone: requestRecipient,
          customerId: requestCustomerId || undefined,
        }),
      });
      if (movingContextChanged()) return;
      // A new text by phone has no selected customer: take the one the server
      // resolved (same as the other minted links).
      adoptResolvedOwner(d, requestCustomerId, requestRecipientKey);
      const clause = `Moving? Tell us your new address and move dates here: ${d.url}`;
      const prefill = buildMovingPrefill({ firstName: d.firstName, url: d.url });
      const prevUrl = insertedMoving?.url || null;
      setMsgBody((b) => {
        const base = prevUrl
          ? b
              .split("\n")
              .filter((l) => !l.includes(prevUrl))
              .join("\n")
              .replace(/\n{3,}/g, "\n\n")
              .trim()
          : b;
        return base.trim()
          ? `${base.replace(/\s+$/, "")}\n\n${clause}`
          : prefill || clause;
      });
      setInsertedMoving({
        url: d.url,
        recipientKey: requestRecipientKey,
        customerId: d.customerId || requestCustomerId,
      });
      setSendResult({ ok: true, text: "Moving link added." });
    } catch (e) {
      if (!movingContextChanged()) {
        setSendResult({ ok: false, text: e.message });
      }
    } finally {
      setInsertingMoving(false);
    }
  };

  // Same bearer-credential rule as the re-service link: an inserted moving link
  // must not survive a recipient change, and the tracked link is forgotten once
  // the operator deletes it from the body.
  useEffect(() => {
    if (!insertedMoving) return;
    if (!msgBody.includes(insertedMoving.url)) {
      setInsertedMoving(null);
      return;
    }
    const currentRecipient = toNumber.trim();
    const currentRecipientKey = currentRecipient
      ? smsThreadKey(currentRecipient)
      : "";
    if (
      currentRecipientKey !== insertedMoving.recipientKey ||
      (selectedCustomerId || null) !== insertedMoving.customerId
    ) {
      setMsgBody((b) =>
        b
          .split("\n")
          .filter((l) => !l.includes(insertedMoving.url))
          .join("\n")
          .replace(/\n{3,}/g, "\n\n")
          .trim(),
      );
      setInsertedMoving(null);
      setSendResult({
        ok: true,
        text: "Moving link removed — the recipient changed.",
      });
    }
  }, [insertedMoving, msgBody, toNumber, selectedCustomerId]);

  const openLinkSheet = () => setShowLinkSheet(true);

  // Insert a static library row (or the portal-login customer row). No
  // bearer-link machinery — append once, confirm in the result line, and
  // refuse to stack a duplicate.
  const handleInsertLibraryLink = (link) => {
    if (staticLinkPresent(msgBody, link)) {
      setSendResult({ ok: true, text: `${link.name} is already in the message.` });
      return;
    }
    setMsgBody((b) => appendStaticLinkClause(b, { url: link.url, clause: libraryLinkClause(link), category: link.category, phone: link.phone, guide: Array.isArray(link.steps) ? link : null }));
    partnerHeadsUp.trackInsert(link);
    setSendResult({ ok: true, text: `${link.name} added.` });
  };

  // Insert one of the generic minted per-customer links (review request /
  // pay balance / latest estimate / referral) via POST /customer-link. Same
  // three invariants as the reschedule/re-service handlers above: stale-
  // response guard, replace-don't-stack per kind, and the strip-on-
  // recipient-change effect below.
  // Withdrawal is NON-destructive: the pending review row is SHARED — every
  // composer inserting for the same customer holds the same row (createInline
  // reuse), so canceling it here would 409 another operator's valid in-flight
  // send. Forgetting the local entry is enough: the row is unscheduled (never
  // auto-sends), the customer's next insert reuses it, and only a claimed
  // /sms send delivers it.

  // Email channel: the server sent the review email — nothing to insert,
  // and a Text/Both review link still in the draft comes OUT: the email
  // started the ask's cooldown, so the composer send would be refused for
  // the stale reviewRequestId (GH Codex #3856 r2 P2).
  const applyEmailedReviewAsk = (kind, d) => {
    const staleUrl = insertedCustomerLinks[kind]?.url || null;
    if (staleUrl) {
      setMsgBody((b) => stripLinkLines(b, staleUrl));
      setInsertedCustomerLinks((m) => {
        const { [kind]: _dropped, ...rest } = m;
        return rest;
      });
    }
    setSendResult({
      ok: true,
      text: `Review request emailed${d.firstName ? ` to ${d.firstName}` : ""}.${staleUrl ? " The review link was removed from the text." : ""}`,
    });
  };

  // Owner-bound kinds (Auto Pay, prep guide, appointment page, service
  // report) hand back the resolved owner: adopt it as the selected customer
  // when none was picked, so the send carries customerId and the
  // recipient's own consent policy applies (the server refuses the strict-
  // owner kinds otherwise). The phone did
  // not change — links already minted for this recipient with no selected
  // customer adopt the resolved owner too, or the recipient-change effects
  // would strip them (r4 P2).
  const adoptResolvedOwner = (d, requestCustomerId, requestRecipientKey) => {
    if (requestCustomerId || !d.customerId) return;
    const adopt = (e) => (
      e && e.recipientKey === requestRecipientKey && e.customerId == null
        ? { ...e, customerId: d.customerId }
        : e
    );
    setSelectedCustomerId(d.customerId);
    setInsertedResched(adopt);
    setInsertedReservice(adopt);
    setInsertedCustomerLinks((m) => Object.fromEntries(Object.entries(m).map(([k, e]) => [k, adopt(e)])));
  };

  // The minted line goes into the draft. Replace-don't-stack per kind (same
  // rule as the reschedule insert): a replaced review link's row is NOT
  // canceled — reuse means the fresh insert hands back the same shared row
  // anyway. A standalone line (Auto Pay: the reviewed SMS template, already
  // greeted) goes in as-is; the generic prefill wraps the others.
  //
  // Consultation is a special case (Codex #4709 P2): its short link mints a
  // FRESH short code on every insert (a new 14-day token), so prevUrl above
  // never matches a repeat insert's literal URL the way a static link does
  // — and an operator edit to even one character of the inserted URL makes
  // that insert's OWN url unrecognizable too, so the recipient-change
  // effect below silently forgets the tracked entry and a re-insert then
  // has nothing to strip: the edited dead link stays AND a second full
  // invitation (with its own STOP disclosure) gets appended. Reuses
  // CustomerSmsPanel's already-reviewed merge (composerLinks.js): exact
  // remembered line → remembered line's URL still present → wording+host
  // heuristic, with the replaced invite's own footer lines dropped so
  // they're never doubled. consultationLineRef survives independently of
  // insertedCustomerLinks so an edit that makes bodyHasLink(url) false
  // doesn't lose the memory needed to find and replace it.
  const insertCustomerLinkLine = ({ kind, channel, d, requestRecipientKey, linkCustomerId }) => {
    const clause = String(d.line || "").trim() || `${d.url}`;
    const prefill = d.standalone ? clause : buildCustomerLinkPrefill({ firstName: d.firstName, clause });
    if (kind === "consultation") {
      const addition = prefill || clause;
      const remembered = consultationLineRef.current
        && consultationLineRef.current.recipientKey === requestRecipientKey
        && consultationLineRef.current.customerId === (linkCustomerId || null)
        ? consultationLineRef.current.line
        : null;
      setMsgBody((b) => combineAppendedDraft(b, addition, remembered));
      consultationLineRef.current = {
        line: consultationLineOf(addition),
        recipientKey: requestRecipientKey,
        customerId: linkCustomerId || null,
      };
    } else {
      const prevUrl = insertedCustomerLinks[kind]?.url || null;
      setMsgBody((b) => {
        const base = prevUrl ? stripLinkLines(b, prevUrl) : b;
        return base.trim()
          ? `${base.replace(/\s+$/, "")}\n\n${clause}`
          : prefill || clause;
      });
    }
    setInsertedCustomerLinks((m) => ({
      ...m,
      [kind]: {
        url: d.url,
        recipientKey: requestRecipientKey,
        customerId: linkCustomerId,
        requestId: d.requestId || null,
        contractId: d.contract?.id || null,
        // Consultation's lead-only fallback (no customer row yet): the
        // resolved lead id, so the send can route through the leads-page
        // send route and get its audit trail (pre-push Codex P2).
        leadId: d.leadId || null,
        // The appointment-page link's visit: carried through the send (see insertedResched).
        visitId: d.appointment?.id || null,
        // Both: the send posts reviewRequestEmail so the same ask is
        // emailed once the text has really gone out.
        emailToo: channel === "both",
        // Expiring / immediate-only bearer links refuse scheduled and
        // draft sends (see the send boundary) — the server says which.
        expiresAt: d.expiresAt || null,
        immediateOnly: !!d.immediateOnly,
      },
    }));
    setSendResult({ ok: true, text: (CUSTOMER_LINK_NOTES[kind] || (() => "Link added."))({ ...d, channel }) });
  };

  const handleInsertCustomerLink = async (kind, channel = null, extra = null) => {
    const requestRecipient = toNumber.trim();
    if (!requestRecipient || insertingCustomerLink) return;
    const requestRecipientKey = smsThreadKey(requestRecipient);
    const requestCustomerId = selectedCustomerId || null;
    const requestThreadKey = activeThread?.contactPhone
      ? smsThreadKey(activeThread.contactPhone)
      : "";
    const contextChanged = () => {
      const latest = rewriteContextRef.current;
      const latestRecipient = latest.toNumber.trim();
      const latestRecipientKey = latestRecipient ? smsThreadKey(latestRecipient) : "";
      return (
        latestRecipientKey !== requestRecipientKey ||
        (latest.selectedCustomerId || null) !== requestCustomerId ||
        latest.activeThreadKey !== requestThreadKey
      );
    };
    setInsertingCustomerLink(kind);
    setSendResult(null);
    try {
      // POST body, never a query string — same request-log redaction reason
      // as the reschedule/re-service lookups.
      const d = await adminFetch("/admin/communications/customer-link", {
        method: "POST",
        body: JSON.stringify(buildCustomerLinkRequestBody({
          phone: requestRecipient,
          customerId: requestCustomerId,
          kind,
          channel,
          extra,
        })),
      });
      if (contextChanged()) {
        // The mint landed after the operator moved on — just drop it. The
        // shared pending row stays reusable (see the withdrawal note above).
        // (An Email-channel review ask has already been sent by the server;
        // the toast is the only thing dropped.)
        return;
      }
      if (d.sent && channel === "email") {
        applyEmailedReviewAsk(kind, d);
        return;
      }
      if (d.autoSecured) {
        // A consented saved card covered the ask (Auto Pay enrolled, or the
        // appointment secured) — a successful outcome with nothing to insert.
        setSendResult({
          ok: true,
          text: kind === "card_request"
            ? "A consented card was already on file — the appointment is secured, no link needed."
            : "A consented card was already on file — Auto Pay is now enrolled, no link needed.",
        });
        return;
      }
      adoptResolvedOwner(d, requestCustomerId, requestRecipientKey);
      insertCustomerLinkLine({ kind, channel, d, requestRecipientKey, linkCustomerId: d.customerId || requestCustomerId });
    } catch (e) {
      if (!contextChanged()) {
        setSendResult({ ok: false, text: e.message });
      }
    } finally {
      setInsertingCustomerLink(null);
    }
  };

  // Same bearer-credential rule as the reschedule/re-service links: a minted
  // customer link must not survive a recipient change, and the tracked entry
  // is forgotten once the operator deletes it from the body (presence is
  // checked canonically — bodyHasLink — so a case/scheme edit of a still-
  // live URL never sheds tracking). Withdrawal never cancels the shared
  // review row (see the note above handleInsertCustomerLink).
  useEffect(() => {
    const entries = Object.entries(insertedCustomerLinks);
    if (!entries.length) return;
    // Defer while a send is in flight — the effect re-runs when `sending`
    // settles: a successful send has already forgotten the links (cleared
    // with the body), a failed one re-evaluates then.
    if (sending) return;
    const currentRecipient = toNumber.trim();
    const currentRecipientKey = currentRecipient ? smsThreadKey(currentRecipient) : "";
    let removedForRecipient = false;
    const kept = {};
    for (const [kind, entry] of entries) {
      if (!bodyHasLink(msgBody, entry.url)) {
        // Operator deleted the line (or the body cleared) — forget it.
        continue;
      }
      if (
        currentRecipientKey !== entry.recipientKey ||
        (selectedCustomerId || null) !== entry.customerId
      ) {
        setMsgBody((b) => stripLinkLines(b, entry.url));
        removedForRecipient = true;
        continue;
      }
      kept[kind] = entry;
    }
    if (Object.keys(kept).length !== entries.length) {
      setInsertedCustomerLinks(kept);
      if (removedForRecipient) {
        setSendResult({ ok: true, text: "Customer link removed — the recipient changed." });
      }
    }
  }, [insertedCustomerLinks, msgBody, toNumber, selectedCustomerId, sending]);

  // The remembered consultation clause follows the same recipient rule even
  // after an edit made its tracked URL unrecognizable (Codex #4709 r20 P2):
  // a recipient/customer change strips it and forgets it.
  useEffect(() => {
    const remembered = consultationLineRef.current;
    if (!remembered || sending) return;
    const currentRecipient = toNumber.trim();
    const currentRecipientKey = currentRecipient ? smsThreadKey(currentRecipient) : "";
    if (currentRecipientKey === remembered.recipientKey && (selectedCustomerId || null) === remembered.customerId) return;
    consultationLineRef.current = null;
    const stripped = removeConsultationClause(msgBody, remembered.line);
    if (stripped !== msgBody) {
      setMsgBody(stripped);
      setSendResult({ ok: true, text: "Customer link removed — the recipient changed." });
    }
  }, [msgBody, toNumber, selectedCustomerId, sending]);

  // The sheet's full list: the customer group first, then the library rows.
  // Every dynamic row dispatches to a requireAdmin endpoint (reschedule-link,
  // reservice-link, customer-link) — a technician selecting one would only
  // get a 403, so those rows are admin-only; the static rows stay staff-wide.
  const insertSheetLinks = useMemo(
    () => [
      ...CUSTOMER_COMPOSER_LINKS.filter((l) => (!l.dynamic || (smsIsAdminRole && toNumber.trim()))
        && (l.key !== "receipt" || receiptLinksEnabled)
        && (l.key !== "consultation" || consultationLinksEnabled)),
      ...referralPartners,
      ...STATIC_BOOKING_LINKS,
      ...HOW_TO_GUIDE_LINKS,
      ...(libraryLinks || []),
    ],
    [libraryLinks, referralPartners, smsIsAdminRole, toNumber, receiptLinksEnabled, consultationLinksEnabled],
  );

  const handleInsertSheetPick = (link, channel = null) => {
    setShowLinkSheet(false);
    if (link.key === "reschedule") return handleInsertRescheduleLink();
    if (link.key === "reservice") return handleInsertReserviceLink();
    if (link.key === "moving") return handleInsertMovingLink();
    if (link.dynamic) return handleInsertCustomerLink(link.key, channel);
    return handleInsertLibraryLink(link);
  };

  const handleRewriteSms = async () => {
    const cleanBody = msgBody.trim();
    if (!cleanBody || rewritingSms) return;
    const requestRecipient = toNumber.trim();
    const requestRecipientKey = requestRecipient ? smsThreadKey(requestRecipient) : "";
    const requestCustomerId = selectedCustomerId || null;
    const requestFromNumber = fromNumber;
    const requestFromNumberKey = phoneKey(requestFromNumber);
    const activeThreadMatchesRecipient =
      requestRecipientKey &&
      activeThread?.contactPhone &&
      smsThreadKey(activeThread.contactPhone) === requestRecipientKey;
    const requestActiveThreadKey = activeThreadMatchesRecipient
      ? smsThreadKey(activeThread.contactPhone)
      : "";
    const recentNewestMessages = customer
      ? customerMessages.filter((message) => message.channel === "sms"
          && smsThreadKey(message.contactPhone) === requestRecipientKey
          && phoneKey(message.ourEndpointId) === requestFromNumberKey).slice(0, 8)
      : activeThreadMatchesRecipient && Array.isArray(activeThread?.messages)
        ? activeThread.messages
            .filter((m) => smsMessageMatchesLine(m, requestFromNumber))
            .slice(0, 8)
      : [];
    const lastInbound = recentNewestMessages.find((m) => m.direction === "inbound");
    const recentMessages = [...recentNewestMessages].reverse().map((m) => ({
      direction: m.direction,
      body: m.body,
      createdAt: m.createdAt,
    }));

    setRewritingSms(true);
    setSendResult(null);
    try {
      const d = await adminFetch("/admin/communications/rewrite-sms", {
        method: "POST",
        body: JSON.stringify({
          body: cleanBody,
          customerId: requestCustomerId || undefined,
          customerPhone: requestRecipient || undefined,
          lastInboundMessage: lastInbound?.body || "",
          recentMessages,
        }),
      });
      if (d?.body) {
        setMsgBody((current) => {
          const latestContext = rewriteContextRef.current;
          const latestRecipient = latestContext.toNumber.trim();
          const latestRecipientKey = latestRecipient ? smsThreadKey(latestRecipient) : "";
          const latestCustomerId = latestContext.selectedCustomerId || null;
          const latestFromNumberKey = phoneKey(latestContext.fromNumber);
          if (
            latestRecipientKey !== requestRecipientKey ||
            latestCustomerId !== requestCustomerId ||
            latestFromNumberKey !== requestFromNumberKey ||
            latestContext.activeThreadKey !== requestActiveThreadKey
          ) {
            return current;
          }
          return current.trim() === cleanBody ? d.body : current;
        });
      }
    } catch (e) {
      setSendResult({ ok: false, text: `Rewrite failed: ${e.message}` });
    } finally {
      setRewritingSms(false);
    }
  };

  const officeReplies = replyPages.isOfficeList(smsLoadedScope, smsSearch.trim(), statusFilter);
  const { threads, completeThreads } = useInboxThreads(inboxRows, blocked, hiddenReads, officeReplies);
  const { triageBusyKey, handleTriageThread } = useSmsInboxTriage({ adminFetch, smsThreadKey, newestCreatedAt, setMessages, setListReadError, notifyUnreadChanged: () => {
    replyPages.onDone(loadData);
    notifyUnreadChanged();
  } });

  useEffect(() => {
    if (!activeThread) return;
    const nextThread = completeThreads.find(
      (t) => smsThreadKey(t.contactPhone) === smsThreadKey(activeThread.contactPhone),
    );
    if (nextThread && nextThread !== activeThread) {
      setActiveThread(nextThread);
    } else if (!nextThread && statusFilter === "unanswered" && !smsHasMore) {
      // A reply can remove the peer from the server-backed pending result.
      // Do not leave the operator inside a stale unanswered conversation.
      setActiveThread(null);
      setSmsView("threads");
    }
  }, [completeThreads, activeThread?.contactPhone, statusFilter, smsHasMore]);

  // Deep-link from a notification: /admin/communications?thread=<customerId>
  // (a known sender; the sms_reply bell carries the customer id as its thread
  // id, see notification-triggers.js) and/or ?message=<Twilio MessageSid> (the
  // message the alert is about; alone, an unknown sender, named by the message
  // because a link must not carry their number). The conversation opens even
  // when it is not in the loaded page of the log, and so does the alerted
  // message when it is older than that page: the log is asked for the customer
  // and/or the sid (the server always includes the anchor row) and the result
  // is merged into, never over, what is loaded. Runs once, after the first load.
  // A second explicit selection can point to the same message after Back.
  // Ordinary tab switches must not reopen a dismissed conversation.
  const threadDeepLinkDone = useRef(null);
  const focusReplyPendingRef = useRef(hasFocusReplyQuery());
  const [deepLinkThreadKey, setDeepLinkThreadKey] = useState(null);
  useEffect(() => {
    if (!active || customer || loading || (threadDeepLinkDone.current &&
      (!location.state?.fromWorkQueue || location.key === threadDeepLinkDone.current))) return;
    threadDeepLinkDone.current = location.key;
    const params = new URLSearchParams(window.location.search);
    const [threadCustomerId, messageSid] = [params.get("thread"), params.get("message")];
    if (!threadCustomerId && !messageSid) return;
    const ofCustomer = (t) => !threadCustomerId || (t.customerId && String(t.customerId) === String(threadCustomerId));
    const hasAnchor = (t) => t.messages.some((m) => m.twilioSid === messageSid);
    // The thread that holds the alerted message wins over the customer's
    // newest thread (a customer can text from more than one number).
    const loaded = (messageSid && completeThreads.find((t) => ofCustomer(t) && hasAnchor(t)))
      || (threadCustomerId && completeThreads.find(ofCustomer));
    if (loaded && (!messageSid || hasAnchor(loaded))) {
      setDeepLinkThreadKey(smsThreadKey(loaded.contactPhone));
      return;
    }
    const scope = [
      threadCustomerId && `customerId=${encodeURIComponent(threadCustomerId)}`,
      messageSid && `twilioSid=${encodeURIComponent(messageSid)}`,
    ].filter(Boolean).join("&");
    adminFetch(`/admin/communications/log?limit=${SMS_LOG_PAGE_SIZE}&${scope}`)
      .then((data) => {
        if (!Array.isArray(data?.messages) || data.error || !data.messages.length) {
          if (loaded) setDeepLinkThreadKey(smsThreadKey(loaded.contactPhone)); // the anchor is gone; the thread still opens
          return; // else stay on the list
        }
        setMessages((prev) => mergeSmsMessages(prev, data.messages));
        const anchor = messageSid && data.messages.find((m) => m.twilioSid === messageSid);
        setDeepLinkThreadKey(anchor ? smsMessageThreadKey(anchor)
          : loaded ? smsThreadKey(loaded.contactPhone) : smsMessageThreadKey(data.messages[0]));
      })
      .catch(() => { if (loaded) setDeepLinkThreadKey(smsThreadKey(loaded.contactPhone)); }); // the list is still there
  }, [active, customer, loading, completeThreads, location.key, location.state]);
  // Open the thread once it is among the loaded ones, and bring the message
  // the alert was about (?message=<sid>) into view and briefly mark it; with
  // no sid, or one not in the thread, the newest message.
  const scrollTargetRef = useRef(null);
  const [highlightMessageId, setHighlightMessageId] = useState(null);
  useEffect(() => {
    if (!deepLinkThreadKey) return;
    const match = completeThreads.find((t) => smsThreadKey(t.contactPhone) === deepLinkThreadKey);
    if (!match) return;
    setDeepLinkThreadKey(null);
    const openedThread = { ...match };
    const sid = new URLSearchParams(window.location.search).get("message");
    const sender = resolveThreadDeepLinkSender(window.location.search, match.ourNumber);
    if (sender.explicit) explicitQueryFromRef.current = { phone: match.contactPhone, fromNumber: sender.explicit };
    const alerted = sid ? openedThread.messages.find((m) => m.twilioSid === sid) : null;
    scrollTargetRef.current = (alerted || openedThread.messages[0])?.id || null;
    if (alerted) setHighlightMessageId(alerted.id);
    setActiveThread(openedThread);
    setSmsView("conversation");
    selectSmsRecipient(match.contactPhone, sender.chosen, match.customerId);
    // Opening reads the thread now, so a waiting list read of it can no longer be undone: send it.
    if (openedThread.messages.some((m) => pendingReadCovers(pendingReadRef.current, m))) void commitPendingReadRef.current();
    markMessagesRead(openedThread);
  }, [deepLinkThreadKey, completeThreads, markMessagesRead]);
  useEffect(() => {
    if (!scrollTargetRef.current || smsView !== "conversation" || !activeThread) return;
    document.getElementById(`sms-message-${scrollTargetRef.current}`)?.scrollIntoView?.({ block: "center", behavior: "instant" });
    scrollTargetRef.current = null;
  }, [smsView, activeThread]);
  useEffect(() => {
    if (!focusReplyPendingRef.current || smsView !== "conversation" || !activeThread) return;
    focusReplyPendingRef.current = false;
    stripFocusReplyQuery();
    smsComposerRef.current?.focus?.();
  }, [smsView, activeThread]);
  useEffect(() => {
    if (!highlightMessageId) return undefined;
    const timer = setTimeout(() => setHighlightMessageId(null), 3000);
    return () => clearTimeout(timer);
  }, [highlightMessageId]);

  const filteredThreads = threads.filter((t) => {
    // PR 4 — status filter chips (stacked on top of message-type smsFilter).
    if (statusFilter !== "all") {
      const hasUnseen = t.unread;
      if (statusFilter === "unread" && !hasUnseen) return false;
      if (statusFilter === "unanswered" && !matchesReplyFilter(t, phoneInbox.current.office)) return false;
      if (statusFilter === "unknown" && t.customerName) return false;
      if (statusFilter === "spam" && !t.spamTagged) return false;
    }
    if (smsFilter === "all") return true;
    if (smsFilter === "sent")
      return t.messages.some((m) => m.direction === "outbound");
    if (smsFilter === "received")
      return t.messages.some((m) => m.direction === "inbound");
    if (smsFilter === "auto_reply")
      return t.messages.some(
        (m) => m.messageType === "auto_reply" || m.messageType === "ai_draft",
      );
    if (smsFilter === "reminder")
      return t.messages.some((m) =>
        ["reminder", "confirmation", "appointment_confirmation"].includes(
          m.messageType,
        ),
      );
    if (smsFilter === "review_request")
      return t.messages.some((m) => m.messageType === "review_request");
    if (smsFilter === "estimate")
      return t.messages.some((m) => m.messageType === "estimate");
    return true;
  });

  const chipCounts = useMemo(() => {
    let unread = 0,
      unanswered = 0,
      unknown = 0,
      spam = 0;
    threads.forEach((t) => {
      if (t.unread) unread++;
      if (matchesReplyFilter(t, true)) unanswered++;
      if (!t.customerName) unknown++;
      if (t.spamTagged) spam++;
    });
    return { all: threads.length, unread, unanswered, unknown, spam };
  }, [threads]);

  // Mark spam: tag the sender. Nothing is removed: its texts stay in the
  // inbox, marked read with a Spam tag and no alerts, and calls still ring.
  // Only offered on threads with no customer behind them; the server refuses a
  // customer's or an open lead's number.
  const handleTagSpam = async (thread) => {
    const number = thread?.contactPhone;
    if (!number) return;
    if (!window.confirm(`Mark ${number} as spam? Its texts stay in the inbox with a Spam tag and no alerts. Calls are not blocked.`)) return;
    try {
      const result = await adminFetch(`/admin/communications/spam-senders`, {
        method: "POST",
        body: JSON.stringify({ number, reason: "Marked spam from the SMS inbox" }),
      });
      if (result?.readFailed) {
        alert(`${number} is tagged as spam, but marking its texts read failed. They may still show as unread.`);
      }
    } catch (e) {
      alert(`Could not mark spam: ${e.message}`);
      return;
    }
    returnToThreads();
    notifyUnreadChanged();
    loadData(smsSearch);
  };

  // Undo the tag. The number's texts come back as needing a reply.
  const handleNotSpam = async (thread) => {
    const number = thread?.contactPhone;
    if (!number) return;
    if (!window.confirm(`Bring ${number}'s texts back as needing a reply?`)) return;
    try {
      await adminFetch(`/admin/communications/spam-senders/${encodeURIComponent(number)}`, { method: "DELETE" });
    } catch (e) {
      alert(`Could not undo spam: ${e.message}`);
      return;
    }
    returnToThreads();
    notifyUnreadChanged();
    loadData(smsSearch);
  };

  // The thumbs-up went out. Show the like now, then reload so
  // the sent text and the server's record of the like appear in the thread.
  const handleLiked = (messageId, officeLike) => {
    if (officeLike) setMessages((prev) => prev.map((m) => (m.id === messageId ? { ...m, officeLike } : m)));
    notifyUnreadChanged();
    void loadData(smsSearchRef.current, { refresh: true });
  };

  const handleThreadReply = (contactPhone, ourNumber, customerId = null, replyTo = null) => {
    if (sending || uploading || hearing) return;
    setComposeOpen(true);
    selectSmsRecipient(contactPhone, ourNumber, customerId, replyTo);
    returnToThreads();
    setTimeout(() => composerRef.current?.scrollIntoView?.({ behavior: "smooth" }), 100);
  };

  const totalSent =
    stats?.totalSent ||
    stats?.channelStats?.reduce((s, c) => s + (c.sent || 0), 0) ||
    0;
  const totalReceived =
    stats?.totalReceived ||
    stats?.locationStats?.reduce((s, l) => s + (l.received || 0), 0) ||
    0;
  const channelStats = stats?.channelStats || [];
  const messageTypes = [
    ...new Set(messages.map((m) => m.messageType).filter(Boolean)),
  ];

  const filtered = messages.filter((m) => {
    if (dirFilter === "inbound" && m.direction !== "inbound") return false;
    if (dirFilter === "outbound" && m.direction !== "outbound") return false;
    if (typeFilter !== "all" && m.messageType !== typeFilter) return false;
    return true;
  });

  const handleLoadMoreSmsHistory = async () => {
    if (smsLoadingMore || !smsHasMore) return;
    setSmsLoadingMore(true);
    try {
      await loadData(smsSearch.trim(), replyPages.nextPage(inboxRows, smsPage));
    } finally {
      setSmsLoadingMore(false);
    }
  };

  const renderLoadMore = (label) =>
    smsHasMore ? (
      <div className="pt-4 flex justify-center">
        <Button
          type="button"
          variant="secondary"
          onClick={handleLoadMoreSmsHistory}
          disabled={smsLoadingMore}
        >
          {smsLoadingMore ? "Loading..." : label}
        </Button>
      </div>
    ) : null;

  const inboxReady = active && !customer && !loading && !smsLoadError;
  const { rememberList, showInboxBooking, compact } = useInboxPosition({
    outlet: smsOutletContext, place, inboxReady, smsView, smsLoadedScope, smsSearch, statusFilter, smsPage,
  });
  useTabReady("communications", inboxReady);

  function openConversation(thread) {
    const openedThread = { ...thread };
    scrollTargetRef.current = phoneReadingTarget(openedThread, compact);
    setActiveThread(openedThread);
    setSmsView("conversation");
    selectSmsRecipient(thread.contactPhone, thread.ourNumber, thread.customerId);
    if (openedThread.messages.some((m) => pendingReadCovers(pendingReadRef.current, m))) void commitPendingReadRef.current();
    markMessagesRead(openedThread);
  }

  useEffect(() => {
    if (!readyToOpen) return;
    setReadyToOpen(null);
    if (!active || sending || uploading || hearing || location.key !== readyToOpen.route || smsView !== "threads") return;
    const match = completeThreads.find((t) => smsThreadKey(t.contactPhone) === readyToOpen.key
      && t.messages.some((m) => m.id === readyToOpen.id));
    if (match) openConversation(match);
    else setSmsLoadError("This conversation changed. Refresh the inbox and try again.");
  }, [readyToOpen]);

  const pending = opening || readyToOpen;
  if (pending) {
    return <OpeningConversation thread={pending} active={active} route={location.key} onBack={() => {
      smsRequestRef.current?.abort();
      setOpening(null);
      setReadyToOpen(null);
    }} />;
  }
  if (loading) {
    return (
      <PhoneListPreview place={place}>
        <PhoneListLoading>Loading communications…</PhoneListLoading>
      </PhoneListPreview>
    );
  }

  const recipientIdentity = { isAdmin: smsIsAdminRole, toNumber, selectedCustomerId };
  const booking = showInboxBooking && recipientIdentity;
  const nameStyle = booking ? "min-w-0 max-w-full whitespace-normal break-words" : "truncate";
  const linkBusy = sending || insertingResched || insertingReservice || !!insertingCustomerLink;
  const runSuggestedAction = (action) => dispatchSuggestedAction(action, {
    insertCustomerLink: handleInsertCustomerLink,
    insertRescheduleLink: handleInsertRescheduleLink,
    insertReserviceLink: handleInsertReserviceLink,
  });

  const composerForcedOpen = isStaffComposerActive({
    customer, activeThread, smsView, deepLinkThreadKey, toNumber, toSearch, toResults, msgBody, attachments,
    loadedMessageDraft, selectedAgentDraft, agentDraft, agentDraftLoading, translationAssist,
    threadAssistDrafts: threadAssist.drafts, recoveryWarning, sendResult, sending, uploading, compressing,
    rewritingSms, aiDrafting, hearing, insertingResched, insertingReservice, insertingMoving,
    insertingCustomerLink, showLinkSheet, showAttachSheet, threadLock, replyContext, sendTiming, sendCustomAt,
    fromNumber, selectedCustomerId, insertedResched, insertedReservice, insertedMoving, insertedCustomerLinks,
    search: location.search,
  });
  const composerOpen = composerForcedOpen || composeOpen;
  const recordLinks = conversationLinks({
    ...recipientIdentity, active, customer, thread: activeThread, threads, context: threadAssist.context,
    recipient: translationRecipientRef.current, busy: [sending, uploading, hearing].some(Boolean),
  });
  const toggleCompose = () => (composerForcedOpen ? composerRef.current?.scrollIntoView?.({ block: "nearest" }) : setComposeOpen((open) => !open));

  const layout = inboxLayout({
    outlet: smsOutletContext, customer, smsView, threads: filteredThreads, hasMessages: inboxRows.length > 0,
    smsIsTechnicianRole, smsSearch, smsFilter, statusFilter, smsLoadedScope, chipCounts, markAllReadFromList, bulkReadBusy, listReadError,
    search: { value: smsSearch, onChange: (e) => {
      smsSearchRef.current = e.target.value.trim();
      setSmsSearch(e.target.value);
    } },
    onFilter: (nextFilter) => {
      statusFilterRef.current = nextFilter;
      setStatusFilter(nextFilter);
      void loadData(smsSearchRef.current, { statusFilter: nextFilter });
    },
  });

  return (
    <div className={customer ? undefined : "staff-inbox-sms"}>
      {customer && feedbackEnabled && customerHistoryError && (
        <ActionFeedback error onRetry={onRetryCustomerHistory} className="mb-3">
          {customerHistoryError}
        </ActionFeedback>
      )}
      {!customer && (
        <>
          <SmsInboxToolbar {...layout.toolbar} active={active} mobileActionTarget={mobileActionTarget} composerForcedOpen={composerForcedOpen} composerOpen={composerOpen} onToggleCompose={toggleCompose}
            refreshing={smsRefreshing} onRefresh={() => loadData(smsSearchRef.current, { refresh: true })}
            loadError={smsLoadError} statsError={smsStatsError} />
          <ThreadBookingLink view={smsView} thread={activeThread} {...recipientIdentity} />
        </>
      )}
      {/* Stats + auto-reply */}
      {!customer && !smsIsTechnicianRole && stats && <div className="hidden md:flex items-center gap-2 mb-4 flex-wrap">
        {" "}
        <StatCardV2
          label="Sent This Month"
          value={totalSent}
          active={smsFilter === "sent"}
          onClick={() => setSmsFilter((f) => (f === "sent" ? "all" : "sent"))}
        />{" "}
        <StatCardV2
          label="Received This Month"
          value={totalReceived}
          active={smsFilter === "received"}
          onClick={() =>
            setSmsFilter((f) => (f === "received" ? "all" : "received"))
          }
        />{" "}
        <StatCardV2
          label="Auto-Replies"
          value={channelStats.find((c) => c.type === "auto_reply")?.sent || 0}
          active={smsFilter === "auto_reply"}
          alert={
            (channelStats.find((c) => c.type === "auto_reply")?.sent || 0) === 0
          }
          onClick={() =>
            setSmsFilter((f) => (f === "auto_reply" ? "all" : "auto_reply"))
          }
        />{" "}
        <StatCardV2
          label="Reminders"
          value={
            channelStats.find((c) => c.type === "reminder")?.sent ||
            channelStats.find((c) => c.type === "confirmation")?.sent ||
            0
          }
          active={smsFilter === "reminder"}
          onClick={() =>
            setSmsFilter((f) => (f === "reminder" ? "all" : "reminder"))
          }
        />{" "}
        <StatCardV2
          label="Review Requests"
          value={
            channelStats.find((c) => c.type === "review_request")?.sent || 0
          }
          active={smsFilter === "review_request"}
          onClick={() =>
            setSmsFilter((f) =>
              f === "review_request" ? "all" : "review_request",
            )
          }
        />{" "}
        <StatCardV2
          label="Estimates"
          value={channelStats.find((c) => c.type === "estimate")?.sent || 0}
          active={smsFilter === "estimate"}
          onClick={() =>
            setSmsFilter((f) => (f === "estimate" ? "all" : "estimate"))
          }
        />{" "}
      </div>}
      {/* Compose */}
      <Card id="sms-compose-v2" className={cn("p-5 mb-5 staff-inbox-composer", !composerOpen && "staff-inbox-composer-collapsed")}>
        {recoveryWarning && <ActionFeedback error>{recoveryWarning}</ActionFeedback>}
        <fieldset ref={composerRef} disabled={sending} className="m-0 min-w-0 border-0 p-0">
        {" "}
        {customer && <h3 className="mb-4 text-18 font-medium">Text message</h3>}
        <ThreadLockNotice threadLock={threadLock} onOverride={() => setThreadLock(null)} />
        <Field label={<>From{threadLock && " (locked to thread)"}</>} className="mb-3">
        <Select
          aria-label="Send from"
          value={fromNumber}
          onChange={(e) => setFromNumber(e.target.value)}
          disabled={!!threadLock || sending || uploading || hearing}
          className={cn(
            "w-full bg-white border-hairline rounded-sm py-2 px-3 text-16 md:text-ui-body text-zinc-900 min-h-[44px] md:min-h-0",
            "focus:outline-none focus:ring-2 focus:ring-zinc-900 focus:border-zinc-900",
            threadLock
              ? "border-zinc-900 opacity-60 cursor-not-allowed"
              : "border-zinc-300",
          )}
        >
          <option value="" disabled>Choose a sending number</option>
          {ALL_NUMBERS.map((group) => (
            <optgroup key={group.group} label={group.group}>
              {group.numbers.map((n) => (
                <option key={n.number} value={n.number}>
                  {n.formatted} — {n.label}
                </option>
              ))}
            </optgroup>
          ))}
          {/* The From may not be in the client list: a thread-locked line
              resolved from server config (e.g. a GBP tracking line), or a
              reply-only line (REPLY_LINE_NUMBERS) still set after Override.
              Render it, so the select always shows the line Send uses and
              never a blank or another line. */}
          {fromNumber
            && !ALL_NUMBERS.some((g) => g.numbers.some((n) => n.number === fromNumber)) && (
            <option value={fromNumber}>{threadLock?.label || NUMBER_LABEL_MAP[fromNumber] || fromNumber}</option>
          )}
        </Select>
        </Field>
        {!customer && <>
        <Field label="To">
        <Input
          type="text"
          placeholder="Search by name or enter phone number…"
          disabled={sending || uploading || hearing}
          value={toSearch || toNumber}
          onChange={async (e) => {
            const val = e.target.value;
            toSearchAbortRef.current?.abort();
            const searchSeq = ++toSearchSeqRef.current;
            const phoneLike = isPhoneLikeRecipient(val);
            const wasPhoneLike = Boolean(toNumber && !toSearch);
            const refiningSameName =
              !phoneLike &&
              !wasPhoneLike &&
              Boolean(toSearch) &&
              val.toLowerCase().startsWith(toSearch.toLowerCase());
            if (phoneLike) {
              setToNumber(normalizeDirectPhoneInput(val));
              setToSearch("");
            } else {
              setToSearch(val);
              setToNumber("");
            }
            const lookup = recipientSearchQuery(val);
            if (!lookup || !refiningSameName) setToResults([]);
            if (!lookup) return;
            const controller = new AbortController();
            toSearchAbortRef.current = controller;
            try {
              const customers = await fetchRecipientMatches({
                apiBase: API_BASE,
                query: lookup,
                signal: controller.signal,
              });
              if (searchSeq === toSearchSeqRef.current) setToResults(customers || []);
            } catch {
              if (searchSeq === toSearchSeqRef.current) setToResults([]);
            }
          }}
          className={cn(
            "w-full bg-white border-hairline border-zinc-300 rounded-sm py-2 px-3 text-16 md:text-ui-body text-zinc-900 min-h-[44px] md:min-h-0",
            "focus:outline-none focus:ring-2 focus:ring-zinc-900 focus:border-zinc-900",
            toResults.length ? "mb-0" : "mb-3",
          )}
        />
        </Field>
        {toResults.length > 0 && (
          <div className="bg-white border-hairline border-zinc-300 border-t-0 rounded-b-sm max-h-[180px] overflow-y-auto mb-3">
            {renderWithDidYouMean(toResults, (c) => {
              const typedInput = toNumber || toSearch;
              const matched = describeMatchedRecipient(c, typedInput);
              const selection = resolveRecipientSelection(c, typedInput);
              const selectable = Boolean(selection.phone);
              return (
                <div
                  key={c.id}
                  aria-disabled={!selectable}
                  onClick={() => {
                    if (sending || uploading || hearing || !selectable) return;
                    toSearchAbortRef.current?.abort();
                    toSearchSeqRef.current += 1;
                    const name = getCustomerOptionName(c);
                    const selectedDraft = selectSmsRecipient(selection.phone, null, selection.customerId);
                    if ((selectedDraft?.selectedCustomerId || null) === (selection.customerId || null)) {
                      setToSearch(`${name} — ${selection.phone}`);
                    }
                    setToResults([]);
                  }}
                  className={cn(
                    "px-3 py-2 border-b border-hairline border-zinc-200 text-ui-body text-zinc-900",
                    selectable ? "cursor-pointer hover:bg-zinc-50" : "opacity-60 cursor-not-allowed",
                  )}
                >
                  {" "}
                  <span className="font-medium">
                    {getCustomerOptionName(c)}
                  </span>{" "}
                  <span className="text-ink-secondary ml-2 font-mono">
                    {matched.phone || "no phone"}
                  </span>
                  {matched.label && (
                    <span className="ml-2 text-12 text-ink-tertiary">
                      {matched.label}
                    </span>
                  )}{" "}
                </div>
              );
            })}
          </div>
        )}
        {activeThread &&
          (() => {
            const lastInbound = activeThread.messages.find(
              (m) => m.direction === "inbound",
            );
            if (!lastInbound) return null;
            return (
              <div className="mb-3 px-3 py-2.5 bg-zinc-50 border-hairline border-zinc-200 rounded-sm">
                {" "}
                <div className="text-ui-body md:text-ui-caption font-medium md:font-normal md:uppercase tracking-normal md:tracking-label text-zinc-900 md:text-ink-tertiary mb-1">
                  Last message from customer
                </div>{" "}
                <div className="text-16 md:text-ui-body text-zinc-900 leading-normal whitespace-pre-wrap">
                  {lastInbound.body}
                </div>{" "}
                <div className="text-ui-label md:text-ui-caption text-ink-tertiary mt-1">
                  {formatTimestamp(lastInbound.createdAt)}
                </div>{" "}
              </div>
            );
          })()}
        </>}
        <fieldset disabled={!toNumber.trim()} className="m-0 min-w-0 border-0 p-0">
        {recordLinks.composer}
        <ReviewPraiseCardInline customerId={selectedCustomerId} activeThread={activeThread} onSent={onSent} /><SmsInlinePendingDrafts
          drafts={threadAssist.drafts}
          loadedMessageDraft={loadedMessageDraft}
          fromNumber={fromNumber}
          recipientKey={[selectedCustomerId, phoneKey(toNumber)].join("|")}
          onActioned={(draftId, outcome) => applyInlineDraftOutcome(draftId, outcome, {
            setThreadAssist,
            setAssistRetry,
            customer,
            onSent,
            loadData,
            search: smsSearch,
          })}
        />
        {translationAssist && (
          <div className="mb-3 px-3 py-2.5 bg-white border-hairline border-zinc-300 rounded-sm" data-testid="translation-assist">
            <div className="flex items-center gap-2 mb-2">
              <span className="flex items-center justify-center h-7 w-7 rounded-sm bg-zinc-100 text-zinc-900">
                <Bot size={15} strokeWidth={2} />
              </span>
              <div className="flex-1 min-w-0">
                <div className="text-ui-body md:text-ui-caption font-medium md:font-normal md:uppercase tracking-normal md:tracking-label text-zinc-900 md:text-ink-secondary">
                  {translationAssist.language ? `Customer wrote in ${translationAssist.language}` : "Customer wrote in another language"}
                </div>
              </div>
              {/* not while an approval draft is loaded: that Send revises the draft and never reaches the re-check */}
              {translationAssist.replyTranslated && !loadedMessageDraft?.id && (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    setMsgBody(translationAssist.replyTranslated);
                    // A translated reply is not the Agent Review draft: it is sent as an ordinary staff message.
                    // The trial it came from rides with the saved draft so the server can refuse it once stale.
                    setSelectedAgentDraft({ translationTrialId: translationAssist.trialId, suggestedMessage: translationAssist.replyTranslated });
                    // it is sent now or not at all (the server refuses to schedule it)
                    setSendTiming("now");
                    // and it answers the customer's text, never a retained "Text back" target (a job applicant row on a shared phone)
                    setReplyContext(null);
                  }}
                >
                  Use Reply
                </Button>
              )}
            </div>
            {translationAssist.inboundEnglish && (
              <div className="text-16 md:text-ui-body text-zinc-900 leading-normal whitespace-pre-wrap">
                <span className="text-ink-tertiary">In English: </span>
                {translationAssist.inboundEnglish}
              </div>
            )}
            {translationAssist.replyTranslated && (
              <div className="mt-2 pt-2 border-t border-hairline border-zinc-200">
                <div className="text-ui-label md:text-ui-caption font-medium text-zinc-900">Suggested reply</div>
                <div className="text-16 md:text-ui-body text-zinc-900 leading-normal whitespace-pre-wrap">
                  {translationAssist.replyTranslated}
                </div>
                {translationAssist.replyEnglish && (
                  <div className="mt-1 text-ui-label md:text-ui-caption text-ink-secondary whitespace-pre-wrap">
                    <span className="text-ink-tertiary">In English: </span>
                    {translationAssist.replyEnglish}
                  </div>
                )}
              </div>
            )}
            {translationAssist.heldReason && (
              <div className="mt-2 pt-2 border-t border-hairline border-zinc-200 text-ui-label md:text-ui-caption text-ink-secondary">
                No suggested reply. {translationAssist.heldReason}
              </div>
            )}
          </div>
        )}
        {(agentDraft || agentDraftLoading) && (
          <div className="mb-3 px-3 py-2.5 bg-white border-hairline border-zinc-300 rounded-sm">
            <div className="flex items-center gap-2 mb-2">
              <span className="flex items-center justify-center h-7 w-7 rounded-sm bg-zinc-100 text-zinc-900">
                <Bot size={15} strokeWidth={2} />
              </span>
              <div className="flex-1 min-w-0">
                <div className="text-ui-body md:text-ui-caption font-medium md:font-normal md:uppercase tracking-normal md:tracking-label text-zinc-900 md:text-ink-secondary">
                  Agent review draft
                </div>
                {agentDraft?.workflow && (
                  <div className="text-ui-label md:text-ui-caption text-ink-tertiary truncate">
                    {agentDraft.workflow.replace(/_/g, " ")}
                    {agentDraft.scenarioLabel
                      ? ` · ${agentDraft.scenarioLabel.replace(/_/g, " ")}`
                      : ""}
                  </div>
                )}
              </div>
              {agentDraft?.suggestedMessage && (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    setMsgBody(agentDraft.suggestedMessage);
                    setSelectedAgentDraft(agentDraft);
                  }}
                >
                  Use Draft
                </Button>
              )}
            </div>
            {agentDraftLoading ? (
              <div className="text-ui-body text-ink-secondary">Checking pending review…</div>
            ) : (
              <div className="text-16 md:text-ui-body text-zinc-900 leading-normal whitespace-pre-wrap">
                {agentDraft.suggestedMessage}
              </div>
            )}
            {agentDraft?.lintFailures?.length > 0 && (
              <div className="mt-2 pt-2 border-t border-hairline border-zinc-200 text-ui-label md:text-ui-caption">
                <div className="font-medium text-zinc-900">
                  Failed comms-lint — review before sending
                </div>
                {agentDraft.lintFailures.map((f) => (
                  <div key={f.rule} className="text-ink-secondary">
                    {f.reason}
                  </div>
                ))}
              </div>
            )}
            {agentDraft?.intendedActions?.filter((a) => a?.type && a.type !== "none").length > 0 && (
              <div className="mt-2 pt-2 border-t border-hairline border-zinc-200 text-ui-label md:text-ui-caption">
                <span className="font-medium text-zinc-900">Actions: </span>
                <span className="text-ink-secondary">
                  {agentDraft.intendedActions
                    .filter((a) => a?.type && a.type !== "none")
                    .map(intendedActionLabel)
                    .join(", ")}
                </span>
              </div>
            )}
            <AgentDraftRichExtras
              draft={agentDraft}
              busy={linkBusy}
              onRunAction={runSuggestedAction}
            />
            {agentDraft?.inboundMessage && (
              <div className="mt-2 pt-2 border-t border-hairline border-zinc-200 text-ui-label md:text-ui-caption text-ink-tertiary line-clamp-2">
                Trigger: {agentDraft.inboundMessage}
              </div>
            )}
          </div>
        )}
        <AiDraftMetaPanel
          meta={aiDraftMeta}
          msgBody={msgBody}
          busy={linkBusy}
          onRunAction={runSuggestedAction}
        />
        <div>
          <Field label="Message">
          <Textarea
            ref={smsComposerRef}
            aria-label="Text message"
            name="smsMessage"
            data-own-mic="true"
            placeholder={listening ? "Listening…" : "Type your message…"}
            value={msgBody}
            onChange={(e) => { setMsgBody(e.target.value); smsDict.clearTransient(); }}
            readOnly={rewritingSms || sending}
            rows={3}
            className="w-full bg-white border-hairline border-zinc-300 rounded-sm py-2 px-3 text-16 md:text-ui-body text-zinc-900 resize-y focus:outline-none focus:ring-2 focus:ring-zinc-900 focus:border-zinc-900"
          />
          </Field>
          <GreetingNameNote check={nameCheck} disabled={rewritingSms || sending} />
          <SmsDictationAssist dict={smsDict} msgBody={msgBody} nameCheck={nameCheck} sendTiming={sendTiming} busyFlags={[sending, uploading, rewritingSms, aiDrafting, hearing, insertingResched, insertingReservice, insertingMoving, insertingCustomerLink]} onConfirmVoiceSend={handleSend} />
          <div className="mt-2 flex items-center gap-2">
            <Button
              variant="secondary"
              onClick={handleRewriteSms}
              disabled={
                rewritingSms ||
                hearing ||
                sending ||
                uploading ||
                !msgBody.trim()
              }
              aria-label="Rewrite message in Waves tone"
              title="Rewrite in Waves tone"
              className="sms-writing-tool ui-icon-action"
            >
              {rewritingSms ? (
                <Loader2 size={16} strokeWidth={2.2} className="animate-spin" />
              ) : (
                <Sparkles size={16} strokeWidth={2.2} />
              )}
            </Button>
            {dictationSupported && (
              <Button
                variant={listening ? "danger" : "secondary"}
                onClick={toggleDictation}
                disabled={rewritingSms || smsDict.dictation.uploading}
                aria-busy={smsDict.dictation.uploading || undefined}
                aria-label={smsDict.dictation.uploading ? "Transcribing" : listening ? "Stop dictation" : "Start voice dictation"}
                title={smsDict.dictation.uploading ? "Transcribing" : listening ? "Stop dictation" : "Start voice dictation"}
                className={cn(
                  "sms-writing-tool ui-icon-action",
                  listening && "animate-pulse",
                )}
              >
                {listening ? (
                  <MicOff size={16} strokeWidth={2.2} />
                ) : (
                  <Mic size={16} strokeWidth={2.2} />
                )}
              </Button>
            )}
            <Button variant="secondary" onClick={smsDict.insertParagraphBreak} disabled={smsDict.breakDisabled} aria-label="Insert paragraph break" title="Insert paragraph break" className="sms-writing-tool ui-icon-action font-semibold">¶</Button>
            {/* Insert Link — opens the searchable link library sheet: the
                per-customer minted links, per-office review links, the whole
                website, app stores, and socials. */}
            <Button
              variant="secondary"
              onClick={(event) => {
                event.currentTarget.focus({ preventScroll: true });
                openLinkSheet();
              }}
              disabled={linkBusy || insertingMoving}
              title="Quick Links — insert a link or send a prep guide"
              aria-label="Quick Links"
              className="sms-writing-tool ui-icon-action"
              aria-haspopup="dialog"
              aria-expanded={showLinkSheet}
            >
              {insertingResched || insertingReservice || insertingMoving || insertingCustomerLink ? (
                <Loader2 size={16} strokeWidth={2.2} className="animate-spin" aria-hidden />
              ) : (
                <Link2 size={16} strokeWidth={2.2} aria-hidden />
              )}
            </Button>{" "}
            {/* Analyze photos — button + dialog live in AnalyzePhotosAction,
                which renders nothing for a technician or a photo-less thread. */}
            <AnalyzePhotosAction
              active={active}
              isAdmin={smsIsAdminRole}
              activeThread={activeThread}
              customerMessages={customerMessages}
              customer={customer}
              onCreated={(type, id) => navigate(`/admin/lawn-assessments?open=${type}:${id}`)}
            />{" "}
            {/* Plus — attachment menu. Photo upload is office-only (the upload route answers a technician 403). */}
            {!smsIsTechnicianRole && (
            <div className="relative">
              {" "}
              <Button
                variant="secondary"
                onClick={() => setShowAttachSheet((v) => !v)}
                disabled={uploading}
                aria-label="Add attachment"
                title="Add image"
                className="sms-writing-tool ui-icon-action"
              >
                {" "}
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.25"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  {" "}
                  <line x1="12" y1="5" x2="12" y2="19" />{" "}
                  <line x1="5" y1="12" x2="19" y2="12" />{" "}
                </svg>{" "}
              </Button>
              {showAttachSheet && (
                <div
                  className="absolute bottom-full right-0 mb-2 z-10 bg-white border-hairline border-zinc-300 rounded-sm shadow-lg overflow-hidden"
                  style={{ width: 180 }}
                >
                  {" "}
                  <button
                    type="button"
                    onClick={() => {
                      setShowAttachSheet(false);
                      cameraInputRef.current?.click();
                    }}
                    className="block w-full min-h-11 text-left px-3 py-2.5 text-ui-body text-zinc-900 hover:bg-zinc-100 u-focus-ring"
                  >
                    Take photo
                  </button>{" "}
                  <button
                    type="button"
                    onClick={() => {
                      setShowAttachSheet(false);
                      fileInputRef.current?.click();
                    }}
                    className="block w-full min-h-11 text-left px-3 py-2.5 text-ui-body text-zinc-900 hover:bg-zinc-100 border-t border-hairline border-zinc-200 u-focus-ring"
                  >
                    Photo library
                  </button>{" "}
                </div>
              )}
            </div>
            )}{" "}
          </div>
        </div>
        {/* Attachment tray */}
        {attachments.length > 0 && (
          <div className="flex gap-2 flex-wrap mt-2">
            {attachments.map((a, i) => (
              <div
                key={a.key || i}
                className="relative"
                style={{ width: 56, height: 56 }}
              >
                {" "}
                <img
                  src={a.previewUrl || a.url}
                  alt={a.fileName}
                  className="object-cover rounded-sm border-hairline border-zinc-300"
                  style={{ width: 56, height: 56 }}
                />{" "}
                <button
                  type="button"
                  onClick={() => removeAttachment(i)}
                  aria-label={`Remove ${a.fileName}`}
                  className="absolute -top-1.5 -right-1.5 flex items-center justify-center rounded-sm bg-zinc-900 text-white u-focus-ring"
                  style={{ width: 28, height: 28, fontSize: 16, lineHeight: 1 }}
                >
                  ×
                </button>{" "}
              </div>
            ))}
          </div>
        )}
        <div className="flex items-center justify-between text-ui-body md:text-ui-caption text-ink-tertiary u-nums mt-1 mb-3">
          {" "}
          <span>
            {attachments.length > 0
              ? `${attachments.length} attached · ${formatBytes(
                  attachments.reduce((s, a) => s + (a.size || 0), 0),
                )}`
              : ""}
          </span>{" "}
          <span>{rewritingSms ? "Rewriting…" : `${msgBody.length} chars`}</span>{" "}
        </div>
        {/* Hidden file inputs, triggered by the + menu buttons. */}
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple
          className="hidden"
          onChange={(e) => {
            handleUpload(e.target.files);
            e.target.value = "";
          }}
        />{" "}
        <input
          ref={cameraInputRef}
          type="file"
          accept="image/*"
          capture="environment"
          className="hidden"
          onChange={(e) => {
            handleUpload(e.target.files);
            e.target.value = "";
          }}
        />{" "}
        {!smsIsTechnicianRole && <Field label="Send" className={sendTiming === "custom" ? "mb-2" : "mb-3"}>
        <Select
          aria-label="Send timing"
          value={sendTiming}
          onChange={(e) => setSendTiming(e.target.value)}
          className={cn(
            "w-full bg-white border-hairline border-zinc-300 rounded-sm py-2 px-3 text-16 md:text-ui-body text-zinc-900 min-h-[44px] md:min-h-0",
            "focus:outline-none focus:ring-2 focus:ring-zinc-900 focus:border-zinc-900",
          )}
        >
          {" "}
          <option value="now">Immediately</option>{" "}
          <option value="tomorrow_8">Tomorrow at 8 AM</option>{" "}
          <option value="custom">Custom time…</option>{" "}
        </Select>
        </Field>}
        {!smsIsTechnicianRole && sendTiming === "custom" && (
          <Input
            type="datetime-local"
            aria-label="Scheduled send time (Eastern)"
            value={sendCustomAt}
            onChange={(e) => setSendCustomAt(e.target.value)}
            className={cn(
              "w-full bg-white border-hairline border-zinc-300 rounded-sm py-2 px-3 text-16 md:text-ui-body text-zinc-900 min-h-[44px] md:min-h-0 mb-3",
              "focus:outline-none focus:ring-2 focus:ring-zinc-900 focus:border-zinc-900",
            )}
          />
        )}
        <div className="flex flex-wrap gap-2 items-center">
          <Button
            variant="primary"
            className="flex-1"
            onClick={handleSend}
            disabled={
              sending ||
              uploading ||
              rewritingSms ||
              aiDrafting ||
              hearing ||
              // Mid-lookup send would go out WITHOUT the link the operator
              // just asked for (and clearing the recipient on send discards
              // the response) — wait out the link fetches.
              insertingResched ||
              insertingReservice ||
              insertingMoving ||
              !!insertingCustomerLink ||
              !toNumber.trim() ||
              (!msgBody.trim() && attachments.length === 0)
            }
          >
            {sending
              ? sendTiming === "now"
                ? "Sending…"
                : "Scheduling…"
              : rewritingSms
                ? "Rewriting…"
              : compressing
                ? "Compressing…"
              : uploading
                ? "Uploading…"
                : sendTiming === "now"
                  ? "Send"
                  : "Schedule"}
          </Button>{" "}
          <Button
            variant="secondary"
            onClick={handleAiDraft}
            disabled={aiDrafting || sending || uploading || rewritingSms || hearing || !toNumber.trim()}
          >
            {aiDrafting ? "Drafting…" : "AI Draft"}
          </Button>{" "}
        </div>
        {loadedMessageDraft?.id && (
          <Button
            variant="secondary"
            className="mt-3"
            disabled={sending || uploading || hearing || rewritingSms || aiDrafting || insertingResched || insertingReservice || insertingMoving || !!insertingCustomerLink}
            onClick={leaveApprovalDraft}
          >
            Leave approval draft
          </Button>
        )}
        {!loadedMessageDraft?.id && selectedAgentDraft?.decisionId && (
          <Button
            variant="secondary"
            className="mt-3"
            disabled={sending}
            onClick={discardAgentDraft}
          >
            Discard agent draft
          </Button>
        )}
        <InsertLinkSheet
          open={active && showLinkSheet}
          onClose={() => setShowLinkSheet(false)}
          links={insertSheetLinks}
          recipientSearch={toSearch || toNumber}
          loading={libraryLoading}
          error={libraryError}
          onRetry={loadLinkLibrary}
          busyKey={
            insertingResched
              ? "reschedule"
              : insertingReservice
                ? "reservice"
                : insertingMoving
                  ? "moving"
                  : insertingCustomerLink
          }
          onPick={handleInsertSheetPick}
          groupCaptions={LINK_SHEET_GROUP_CAPTIONS}
        />
        {sendResult && (
          <div
            className={cn(
              "mt-2.5 text-ui-label",
              sendResult.ok ? "text-zinc-900" : "text-alert-fg",
            )}
          >
            {sendResult.text}
          </div>
        )}
        <PartnerHeadsUpBar partner={partnerHeadsUp.pending} canSendSms isAdmin={smsIsAdminRole} gateLive={partnerNotifySmsEnabled} onDismiss={partnerHeadsUp.dismiss} />
        </fieldset>
        </fieldset>
      </Card>
      {!customer && <>
      {/* View toggle — desktop power-user feature; mobile just shows Conversations */}
      <div className="hidden md:flex items-center gap-3 mb-3 flex-wrap">
        {" "}
        <div className="flex border-hairline border-zinc-300 rounded-sm p-0.5 bg-white">
          {" "}
          <button
            type="button"
            onClick={returnToThreads}
            aria-pressed={smsView === "threads" || smsView === "conversation"}
            className="ui-btn-secondary border-0 appearance-none px-3.5 py-2.5 md:py-1 min-h-[44px] md:min-h-0 text-14 normal-case tracking-normal rounded-xs u-focus-ring transition-colors"
          >
            Conversations
          </button>{" "}
          <button
            type="button"
            onClick={() => {
              setSmsView("log");
              setActiveThread(null);
              if (statusFilterRef.current === "unanswered" || inboxRows.some((m) => m.inboxPreview)) {
                statusFilterRef.current = "all";
                setStatusFilter("all");
                void loadData(smsSearchRef.current, { statusFilter: "all" });
              }
            }}
            aria-pressed={smsView === "log"}
            className="ui-btn-secondary border-0 appearance-none px-3.5 py-2.5 md:py-1 min-h-[44px] md:min-h-0 text-14 normal-case tracking-normal rounded-xs u-focus-ring transition-colors"
          >
            Log View
          </button>{" "}
        </div>{" "}
      </div>
      {layout.search}
      {pendingRead && (
        <div
          role="status"
          className="fixed z-[300] left-4 right-4 md:left-auto md:right-6 md:w-80 bottom-[calc(80px+env(safe-area-inset-bottom))] md:bottom-6 flex items-center justify-between gap-3 rounded-sm bg-zinc-900 px-4 py-2 text-14 text-white shadow-lg"
        >
          <span>{pendingRead.label}</span>
          <button type="button" onClick={undoListRead} className="u-focus-ring min-h-[44px] md:min-h-[32px] border-0 bg-transparent px-2 font-medium text-white underline">
            Undo
          </button>
        </div>
      )}
      {/* Thread list / conversation / log */}
      {smsView === "conversation" && activeThread ? (
        <Card className="p-5">
          <ConversationReadError error={listReadError} />
          <ConversationViewV2 key={smsThreadKey(activeThread.contactPhone)} shortcuts={recordLinks.header} compact={compact}
            olderHistory={renderLoadMore("Load older SMS history")} thread={activeThread} messages={activeThread.messages.slice().reverse()}
            highlightMessageId={highlightMessageId} onReply={handleThreadReply} onBack={returnToThreads} onOpenProfile={(id) => setSelected360Id(id)}
            onMarkSpam={smsIsAdminRole ? handleTagSpam : undefined} onNotSpam={smsIsAdminRole ? handleNotSpam : undefined}
            onLiked={handleLiked} onTriageThread={handleTriageThread} triageDisabled={smsIsTechnicianRole}
            triageBusy={triageBusyKey === smsThreadKey(activeThread.contactPhone)}
            isAdmin={smsIsAdminRole} onHouseholdChanged={(refreshed) => applyRefreshedHouseholdMessages(refreshed, setMessages, loadData, smsSearchRef)}
          />{" "}
        </Card>
      ) : smsView === "threads" ? (
        <Card className={layout.listClass}>
          {layout.filters}
          <div className="md:max-h-[600px] md:overflow-y-auto">
            {filteredThreads.length === 0 ? (
              <div className="p-5 text-center text-13 text-ink-secondary">
                {smsLoadError ? "Messages are unavailable. Try refreshing the inbox." : "No conversations found."}
              </div>
            ) : (
              filteredThreads.map((t, i) => {
                const hasUnseen = t.unread;
                const displayName = t.customerName || t.contactPhone;
                const initials = getInitials(displayName);
                return (
                  <React.Fragment key={smsThreadKey(t.contactPhone) || i}>
                    {layout.section(i)}
                    <div
                      data-place-id={t.messages.at(-1).id} data-place-name={t.customerName}
                      data-place-detail={timeAgo(t.lastTimestamp)}
                      onClick={() => {
                        if (sending || uploading || hearing) return;
                        rememberList();
                        if (!completeThreads.includes(t)) {
                          const open = openingPreview(t, location.key);
                          void loadData(smsSearchRef.current, { open });
                        } else openConversation(t);
                      }}
                      className={cn(
                        "staff-inbox-row w-full text-left px-3.5 py-3.5 md:py-3 border-b border-hairline border-zinc-200 flex items-center gap-3 cursor-pointer",
                        "hover:bg-zinc-50 transition-colors",
                        hasUnseen && "bg-zinc-50",
                      )}
                    >
                      <div className="flex-shrink-0 flex items-center justify-center h-10 w-10 rounded-sm bg-zinc-100 text-zinc-900 text-14 font-bold u-nums" aria-hidden>{initials}</div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center justify-between gap-2 mb-0.5">
                          <div className={cn("flex items-center gap-x-1.5 min-w-0", booking && "flex-wrap")}>
                            {t.customerName && profileCustomerIdOf(t) ? (
                              <button
                                type="button"
                                onClick={(e) => { e.stopPropagation(); setSelected360Id(profileCustomerIdOf(t)); }}
                                className={cn("text-16 md:text-14 hover:underline text-left text-zinc-900", nameStyle, hasUnseen ? "font-semibold" : "font-normal")}
                                title="Open customer profile"
                              >
                                {t.customerName}
                              </button>
                            ) : (
                              <span className={cn("text-16 md:text-14 truncate text-zinc-900", hasUnseen ? "font-semibold" : "font-normal")}>{displayName}</span>
                            )}
                            <SmsWaitBadge waitLabel={t.waitLabel} />
                          </div>
                          {!t.waitLabel && <span className="font-mono text-12 md:text-11 text-ink-tertiary flex-shrink-0">{timeAgo(t.lastTimestamp)}</span>}
                        </div>
                        <InboxRowActions thread={t} displayName={displayName} booking={booking}>
                          <SmsThreadRowTriageButton thread={t} displayName={displayName} hasUnseen={hasUnseen} rowBusy={triageBusyKey === smsThreadKey(t.contactPhone)} isTechnician={smsIsTechnicianRole} onDone={handleTriageThread} onMarkRead={markThreadReadFromList} />
                        </InboxRowActions>
                      </div>
                      <div className="w-2 flex-shrink-0 flex justify-center">
                        {hasUnseen && <span className="block w-2 h-2 rounded-full bg-zinc-900" aria-label="Unread" />}
                      </div>
                    </div>
                  </React.Fragment>
                );
              })
            )}
          </div>{" "}
          {renderLoadMore("Load older conversations")}
        </Card>
      ) : (
        <Card className="p-5">
          {" "}
          <div className="flex items-center justify-between mb-3 flex-wrap gap-2">
            {" "}
            <div className="text-14 md:text-11 font-medium md:font-normal md:uppercase tracking-normal md:tracking-label text-zinc-900 md:text-ink-secondary">
              SMS log
            </div>{" "}
            <div className="flex gap-2">
              {" "}
              <select
                value={dirFilter}
                onChange={(e) => setDirFilter(e.target.value)}
                className="bg-white border-hairline border-zinc-300 rounded-xs py-2 md:py-1 px-2 text-16 md:text-12 text-zinc-900 min-h-[44px] md:min-h-0 focus:outline-none focus:ring-2 focus:ring-zinc-900"
              >
                {" "}
                <option value="all">All directions</option>{" "}
                <option value="inbound">Inbound</option>{" "}
                <option value="outbound">Outbound</option>{" "}
              </select>{" "}
              <select
                value={typeFilter}
                onChange={(e) => setTypeFilter(e.target.value)}
                className="bg-white border-hairline border-zinc-300 rounded-xs py-2 md:py-1 px-2 text-16 md:text-12 text-zinc-900 min-h-[44px] md:min-h-0 focus:outline-none focus:ring-2 focus:ring-zinc-900"
              >
                {" "}
                <option value="all">All types</option>
                {messageTypes.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>{" "}
            </div>{" "}
          </div>{" "}
          <div className="md:max-h-[600px] md:overflow-y-auto">
            {filtered.length === 0 ? (
              <div className="p-5 text-center text-13 text-ink-secondary">
                No messages found.
              </div>
            ) : (
              filtered.map((m) => (
                <SmsLogItemV2
                  key={m.id}
                  msg={m}
                  onReply={(phone, from, customerId, replyTo) => {
                    if (sending || uploading || hearing) return;
                    setComposeOpen(true);
                    selectSmsRecipient(phone, from, customerId, replyTo);
                    // The admin shell scrolls .admin-main, not the window —
                    // window.scrollTo() is a no-op here.
                    document
                      .querySelector(".admin-main")
                      ?.scrollTo({ top: 0, behavior: "smooth" });
                  }}
                />
              ))
            )}
          </div>{" "}
          {renderLoadMore("Load older messages")}
        </Card>
      )}

      {active && selected360Id && (
        <Suspense fallback={null}>
          <Customer360ProfileV2
            customerId={selected360Id}
            feedbackEnabled={feedbackEnabled}
            onClose={() => setSelected360Id(null)}
          />
        </Suspense>
      )}
      </>}
    </div>
  );
}

// ── Page ──────────────────────────────────────────────────────

// Usage-beacon leaf for the rendered tab state (exported for tests).
// Underscore keys (call_routing; the email_templates back-compat hash →
// the email sub-view of Templates) canonicalize to the hyphenated slug
// shape the tracking pipeline accepts, and the Templates sub-view reports
// the DEEPEST rendered leaf, matching the nested-*Tab convention.
export function usageLeafFor(tab, templateKind) {
  const leaf = tab === "templates" && templateKind === "email" ? "email-templates" : tab;
  return leaf.replace(/_/g, "-");
}

const TEMPLATE_KINDS = [
  { key: "sms", label: "Text" },
  { key: "email", label: "Mail" },
];

export default function CommunicationsPageV2() {
  const location = useLocation();
  const navigate = useNavigate();
  const [tab, setTab] = useState(() => new URLSearchParams(location.hash.replace(/^#/, "")).get("tab") || "sms");
  const [templateKind, setTemplateKind] = useState("sms");
  const [mobileActionSlot, setMobileActionSlot] = useState(null);
  // Server-verified role from the shell's Outlet context (never localStorage).
  const outletContext = useOutletContext();
  const isAdminRole = outletContext?.user?.role === "admin";
  // Memoized by role: the hash-sync effect below depends on `tabs`, and a
  // fresh array every render would re-run applyHashTab() after each tab
  // click, snapping the user back to the deep-linked tab (codex P2).
  // counts: a tab's key is present once its one-time summary read answered (a failed read or a role
  // without the tab leaves it out, and the tab shows with no count). The tabs report later counts through
  // countSetters, which keep one identity for the life of the page.
  const [counts, setCounts] = useState({});
  const countSeqRef = useRef({});
  const countSetters = useMemo(() => Object.fromEntries(INBOX_TABS.map(({ tab: { key } }) => [
    key, (n) => {
      countSeqRef.current[key] = (countSeqRef.current[key] || 0) + 1;
      setCounts((prev) => (prev[key] === n ? prev : { ...prev, [key]: n }));
    },
  ])), []);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const refreshInboxCounts = useCallback(() => {
    INBOX_TABS.filter(({ tab }) => isAdminRole || !tab.adminOnly).forEach(async ({ tab, summary, countField }) => {
      const seq = (countSeqRef.current[tab.key] || 0) + 1;
      countSeqRef.current[tab.key] = seq;
      try {
        const answer = await adminFetch(summary);
        if (mountedRef.current && countSeqRef.current[tab.key] === seq) {
          const n = Number(answer?.[countField]) || 0;
          setCounts((prev) => (prev[tab.key] === n ? prev : { ...prev, [tab.key]: n }));
        }
      } catch {
        /* no count when the summary cannot be read */
      }
    });
  }, [isAdminRole]);
  useEffect(() => {
    refreshInboxCounts();
  }, [refreshInboxCounts]);
  const tabs = useMemo(() => INBOX_TABS.reduce(
    (nav, { tab, after }) => (!tab.adminOnly || isAdminRole ? insertTabAfter(nav, tab, after) : nav),
    TABS.filter((t) => !t.adminOnly || isAdminRole),
  ), [isAdminRole]);
  // The count rides in the label (the nav has no badge slot); label changes do
  // not change `tabs`, so the hash-sync effect below never re-runs for them.
  const navSections = useMemo(
    () => tabs.map((t) => (counts[t.key] > 0 ? { ...t, label: `${t.label} (${counts[t.key]})` } : t)),
    [tabs, counts],
  );
  const activeTab = tabs.some((item) => item.key === tab) ? tab : "sms";
  const SimpleTab = SIMPLE_TABS[activeTab];
  const inboxTab = INBOX_TABS.find(({ tab: { key } }) => key === activeTab);
  const smsParams = new URLSearchParams(location.search);
  const feedbackEnabled = smsParams.get("feedback") === "1";
  const smsTarget = ["thread", "message", "phone", "fromNumber", "draftId", "draft"].map((key) => smsParams.get(key) || "");
  const smsTargetKey = smsTarget.some(Boolean) ? JSON.stringify(smsTarget) : "";
  const [openedSmsTarget, setOpenedSmsTarget] = useState(smsTargetKey);
  // Preserve the composer on channel switches, but initialize a new explicit
  // SMS destination just as the previously unmounted tab did. Email query
  // changes and targets received while SMS is hidden must not reset its draft.
  useEffect(() => {
    if (activeTab === "sms" && smsTargetKey) setOpenedSmsTarget(smsTargetKey);
  }, [activeTab, smsTargetKey]);
  const visitedTabs = useVisitedTabs(tab, activeTab);
  const selectTab = (nextTab) => {
    if (nextTab !== tab) refreshInboxCounts();
    setTab(nextTab);
    const params = new URLSearchParams(location.hash.replace(/^#/, ""));
    params.set("tab", nextTab);
    navigate({ pathname: location.pathname, search: location.search, hash: `#${params}` });
  };

  // A hash deep link (or stale state) to a hidden management tab must not
  // strand a non-admin on a blank/unauthorized view.
  useEffect(() => {
    if (!tabs.some((t) => t.key === tab)) setTab("sms");
  }, [tabs, tab]);

  useEffect(() => {
    const applyHashTab = (hashValue) => {
      const parsed = parseCommunicationsHashTab(hashValue, tabs);
      if (!parsed) return;
      if (parsed.templateKind) setTemplateKind(parsed.templateKind);
      setTab(parsed.nextTab);
    };
    applyHashTab(location.hash || window.location.hash);
    const onHashChange = () => applyHashTab(window.location.hash);
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
    // Router transitions can skip an intermediate channel URL. A new query
    // with the same final hash still needs to synchronize the rendered tab.
  }, [tabs, location]);

  // Record the leaf that actually renders, including role fallbacks and the
  // raw hash links from NotificationEventsTabV2 that bypass router navigation.
  useRenderedTabBeacon("/admin/communications", usageLeafFor(activeTab, templateKind));

  const visibleNavSections = useMemo(
    () => navSections.filter((t) => !t.hiddenFromNav),
    [navSections],
  );
  const primaryNavSections = useMemo(
    () => visibleNavSections.filter((t) => isPrimaryCommunicationsTab(t, isAdminRole)),
    [visibleNavSections, isAdminRole],
  );
  const overflowNavSections = useMemo(
    () => visibleNavSections.filter((t) => !isPrimaryCommunicationsTab(t, isAdminRole)),
    [visibleNavSections, isAdminRole],
  );

  const navigation = {
    title: "Communications", hideSectionPicker: true,
    icon: MessageSquare,
    sections: primaryNavSections,
    overflowSections: overflowNavSections,
    overflowLabel: "More",
    activeKey: activeTab,
    onSectionChange: selectTab,
    ariaLabel: "Communications section",
    navGridClassName: isAdminRole ? "grid-cols-2 md:grid-cols-5" : "grid-cols-2 md:grid-cols-4",
  };

  return (
    <div className="bg-surface-page min-h-full font-sans text-zinc-900 max-w-[1300px] mx-auto">
      {isAdminRole && <LiveCallPanelV2 />}
      <div ref={setMobileActionSlot} className="md:hidden comms-mobile-action-slot" />
      {isAdminRole && visitedTabs.has("email") && <div hidden={activeTab !== "email"}>
        <Suspense fallback={<div className="p-6 text-14 text-ink-secondary">Loading email…</div>}>
          <EmailPage key={outletContext.user.id} active={activeTab === "email"} navigation={navigation} />
        </Suspense>
      </div>}
      {activeTab !== "email" && <AdminCommandHeader {...navigation}
        secondarySections={tab === "templates" ? TEMPLATE_KINDS : []}
        secondaryActiveKey={templateKind}
        onSecondaryChange={setTemplateKind}
        secondaryAriaLabel="Template kind"
        secondaryNavGridClassName="grid-cols-2"
      />}
      <Suspense fallback={<div className="p-6 text-14 text-ink-secondary">Loading…</div>}>
        {activeTab === "events" && <NotificationEventsTabV2 isAdminRole={isAdminRole} />}
        {visitedTabs.has("sms") && <div hidden={activeTab !== "sms"}><SmsTab key={openedSmsTarget} active={activeTab === "sms"} feedbackEnabled={feedbackEnabled} mobileActionTarget={mobileActionSlot} /></div>}
        <CallsPanelMount isAdmin={isAdminRole} visited={visitedTabs.has("calls")} active={activeTab === "calls"} mobileActionTarget={mobileActionSlot} />
        {SimpleTab && <SimpleTab />}
        {activeTab === "triage" && <TriageInboxTabV2 isAdmin={isAdminRole} />}
        {inboxTab && <inboxTab.Component onCount={countSetters[activeTab]} onMutate={refreshInboxCounts} routeHash={location.hash} />}
        {activeTab === "templates" && (
          <>
            {templateKind === "sms" ? (
              <SmsTemplatesTabV2 />
            ) : (
              <EmailTemplatesPanelV2 mobileActionTarget={mobileActionSlot} />
            )}
          </>
        )}
        {activeTab === "call_routing" && <CallRoutingSettingsV2 />}
      </Suspense>
    </div>
  );
}
