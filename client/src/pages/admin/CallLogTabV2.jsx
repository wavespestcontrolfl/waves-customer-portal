// client/src/pages/admin/CallLogTabV2.jsx
// Monochrome V2 of CallLogTab. Endpoints:
//   GET  /ai/admin/calls[?search=...][?days=365&limit=200]
//   POST /admin/communications/call
// alert-fg reserved for Missed stat / missed-call row accent only.
//
// Audit focus:
// - Outbound call: POST /admin/communications/call rings the
//   operator's phone first, then bridges to the customer when the
//   operator presses 1. Confirm single-flight on the "Call" button so
//   double-click doesn't initiate two simultaneous bridge calls.
// - Search debounce: /ai/admin/calls?search= on a fast typer should
//   abort prior inflight requests so results render in order.
// - Missed-call alert tone: spec reserves alert-fg for the Missed
//   stat + missed-call row accent ONLY. Watch for decorative misuse.
// - Caller-ID enrichment: inbound calls run through Twilio Lookup;
//   confirm the row gracefully renders when enrichment returns null
//   (rural / unlisted numbers).
// - Day window: default ?days=365&limit=200 — at scale the list may
//   need pagination. Confirm there's a "Load more" path, not a
//   silent truncation that hides recent calls.
// - Disposition gap: missed calls that lack an operator-set
//   disposition should surface in a clear "needs review" state.
import { callFailureMessage } from "../../components/admin/CallBridgeLink";
import { useRowDialogs } from "../../hooks/useRowDialogs";
import { renderWithDidYouMean } from "../../components/admin/DidYouMean";
import {
  describeMatchedRecipient,
  fetchRecipientMatches,
  isPhoneLikeRecipient,
  normalizeDirectPhoneInput,
  recipientSearchQuery,
  resolveRecipientSelection,
} from "../../lib/comms-recipient-search";
import { Suspense, useState, useEffect, useMemo, useRef } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { lazyPanel } from "../../components/LazyPanel";
import { ArrowDown, ArrowUp, ArrowUpDown, CheckCircle2, ChevronDown, MessageSquare, PhoneCall, PhoneIncoming, PhoneOutgoing, Voicemail, XCircle } from "lucide-react";
import {
  Badge,
  Button,
  Card,
  CardBody,
  Input,
  Select,
  cn,
  SearchInput,
} from "../../components/ui";
import AuthenticatedCallAudio from "../../components/admin/AuthenticatedCallAudio";

const Customer360ProfileV2 = lazyPanel(() => import("../../components/admin/Customer360ProfileV2"));

function CallCallerLabel({ customerId, displayName, className, onOpenCustomer }) {
  if (!customerId) return <span className={className}>{displayName}</span>;
  return (
    <button
      type="button"
      onClick={() => onOpenCustomer(customerId)}
      title="Open customer profile"
      className={cn("appearance-none border-0 bg-transparent p-0 text-left text-ink-primary hover:underline cursor-pointer u-focus-ring", className)}
    >
      {displayName}
    </button>
  );
}

function assertCallInitiated(res, fallback) {
  if (res?.success !== true) {
    throw Object.assign(new Error(res?.error || fallback), { rejected: res?.success === false });
  }
}

function CallLogCustomerDrawer({ active = true, customerId, onClose }) {
  if (!active || !customerId) return null;
  return (
    <Suspense fallback={null}>
      <Customer360ProfileV2 customerId={customerId} onClose={onClose} />
    </Suspense>
  );
}

function parseHashCallId(hash) {
  try {
    return new URLSearchParams(String(hash || "").replace(/^#/, "")).get("call") || null;
  } catch {
    return null;
  }
}

function useFocusCallIdFromLocation() {
  const location = useLocation();
  const [focusCallId, setFocusCallId] = useState(() => parseHashCallId(location.hash || window.location.hash));
  useEffect(() => {
    setFocusCallId(parseHashCallId(location.hash || window.location.hash));
  }, [location.hash, location.key]);
  useEffect(() => {
    const onHash = () => setFocusCallId(parseHashCallId(window.location.hash));
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  return focusCallId;
}

// Runs after every paint: a kept filter, a sort or a slow list can show the linked row late.
function useScrollToLinkedCall(active, focusCallId) {
  const shownRef = useRef(null);
  useEffect(() => {
    if (!focusCallId) shownRef.current = null;
    if (active === false || !focusCallId || shownRef.current === focusCallId) return;
    const row = document.getElementById(`call-intel-${focusCallId}`);
    if (!row) return;
    shownRef.current = focusCallId;
    row.scrollIntoView({ block: "start", behavior: "smooth" });
  });
}
import { CallLogFilterBars, PhoneSectionDisclosure } from "./calls/CallLogPhoneControls";
import CallTranscriptSync, {
  parseTranscriptSegments,
  segmentsMatchTranscript,
} from "../../components/admin/CallTranscriptSync";
import CallIntelligencePanel from "../../components/admin/CallIntelligencePanel";
import LeadSourceCell from "../../components/admin/LeadSourceCell";
import SourceVisitLinks from "../../components/admin/SourceVisitLinks";
import { useCustomerSms } from "../../components/admin/customer360/CustomerSmsPanel";
import { ALL_NUMBERS, NUMBER_LABEL_MAP, REPLY_LINE_NUMBERS } from "../../constants/phoneNumbers";
import { describeProcessResult } from "../../lib/callProcessResult";
import { formatETDate, formatETDateOnly, formatETDateTime, formatETTime } from "../../lib/timezone";
import { hadConversation, isReallyMissed, isScreenAbandoned } from "./callClassification";

// A 409 from the process route is the documented blocked-claim conflict and
// carries a classifiable body. Any other non-2xx — an expired session, a
// server error — is NOT a process outcome, and running it through the
// interpreter would replace the server's actionable message with a generic
// "did not confirm the run" (pre-push audit P1).
const processConflict = (err) => (err?.status === 409 && err?.body?.reason ? err.body : null);

const API_BASE = import.meta.env.VITE_API_URL || "/api";
const MAIN_LINE = "+19412975749";
const receivedNewest = "received_desc";
const historyGrid = "grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-2 md:grid-cols-[minmax(0,1.25fr)_minmax(6rem,.55fr)_minmax(0,1fr)_6.5rem]";

const CALL_PAGE = 200;
const CALL_GONE = "The linked call is not in the call log.";

function callListQuery(search, limit = CALL_PAGE) {
  return search ? `?search=${encodeURIComponent(search)}&limit=1000` : `?days=365&limit=${limit}`;
}

function CallSortHeading({ field, label, sort, onChange }) {
  const active = sort.startsWith(field);
  const next = active && sort.endsWith("asc") ? "desc" : active ? "asc" : field === "source" ? "asc" : "desc";
  const Icon = active ? (sort.endsWith("asc") ? ArrowUp : ArrowDown) : ArrowUpDown;
  return (
    <button type="button" onClick={() => onChange(`${field}_${next}`)} className="flex w-fit cursor-pointer items-center gap-1 rounded-sm border-0 bg-transparent p-0 text-left font-sans text-14 font-medium text-ink-secondary u-focus-ring"
      aria-label={`Sort by ${label.toLowerCase()}, ${next === "asc" ? "ascending" : "descending"}`}>
      {label}<Icon aria-hidden="true" size={14} />
    </button>
  );
}

function CallSourceDetails({ call }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="group min-w-0 text-14" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="flex w-fit cursor-pointer list-none items-center gap-2 rounded-sm py-1 u-focus-ring [&::-webkit-details-marker]:hidden">
        <LeadSourceCell evidence={call.source_evidence} />
        <ChevronDown size={14} aria-hidden="true" className="shrink-0 text-zinc-500 group-open:rotate-180" />
      </summary>
      <div className="mt-1 space-y-2 border-0 border-l-2 border-solid border-zinc-200 pl-3 leading-snug text-ink-secondary">
        <p className="m-0">{call.source_evidence?.basis || "No acquisition evidence was recorded for this call."}</p>
        {call.to_phone && <p className="m-0">Dialed line · {NUMBER_LABEL_MAP[call.to_phone] || call.to_phone}</p>}
        {call.related_lead?.id && (
          <Link to={`/admin/leads?lead=${encodeURIComponent(call.related_lead.id)}`} className="block w-fit font-medium text-zinc-900 underline u-focus-ring">
            Open linked lead{call.related_lead.status ? ` · ${call.related_lead.status.replace(/_/g, " ")}` : ""}
          </Link>
        )}
        {open && <SourceVisitLinks kind="call" id={call.id} read={adminFetch} />}
      </div>
    </details>
  );
}
// 'blocked' is amber, not alert red: nothing broke, but nothing ran either —
// the operator has to hit Reprocess. alert-fg stays reserved for a genuine
// failure.
const PROCESS_RESULT_CLASS = {
  ok: "text-ink-secondary",
  blocked: "text-amber-700",
  failed: "text-alert-fg",
};
const ADMIN_BRIDGE_PHONE_KEYS = new Set(["9415993489"]);

// The server grounds commitment evidence with call-commitments.js
// normalizeForMatch (lower-case; every run of non-alphanumerics is one
// space). Mirror it here with a map from each normalized character back to
// its offset in the original text, so a quote the server accepted always
// finds its words in the transcript — a missing apostrophe or comma used to
// leave the Jump action pointing at nothing.
function normalizeWithOffsets(text) {
  const src = String(text);
  let norm = "";
  const offsets = [];
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i].toLowerCase();
    if (ch.length === 1 && /[a-z0-9]/.test(ch)) {
      norm += ch;
      offsets.push(i);
    } else if (norm.length && norm[norm.length - 1] !== " ") {
      norm += " ";
      offsets.push(i);
    }
  }
  return { norm, offsets };
}

// Wrap the first normalized occurrence of `quote` in a <mark> so the
// evidence jump lands on the words. Plain text when there is no match.
export function renderTranscriptWithHighlight(text, quote, id) {
  if (!quote || !text) return text;
  const q = normalizeWithOffsets(quote).norm.trim();
  if (!q) return text;
  const { norm, offsets } = normalizeWithOffsets(text);
  const at = norm.indexOf(q);
  if (at < 0) return text;
  const start = offsets[at];
  const end = offsets[at + q.length - 1] + 1;
  return (
    <>
      {text.slice(0, start)}
      <mark id={`call-transcript-mark-${id}`} className="not-italic bg-zinc-200 text-ink-primary rounded-xs px-0.5">
        {text.slice(start, end)}
      </mark>
      {text.slice(end)}
    </>
  );
}

function phoneKey(value) {
  const digits = String(value || "").replace(/\D/g, "");
  return digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
}

function samePhone(a, b) {
  const aKey = phoneKey(a);
  const bKey = phoneKey(b);
  return !!aKey && aKey === bKey;
}

// Every Waves line, the reply-only ones included: a callback never targets one.
const WAVES_NUMBERS = [
  ...ALL_NUMBERS.flatMap((group) => group.numbers.map((n) => n.number)),
  ...REPLY_LINE_NUMBERS.map((n) => n.number),
];
const WAVES_PHONE_KEYS = new Set(WAVES_NUMBERS.map((number) => phoneKey(number)));

// Transcription sentinels the recording processor writes when a voicemail
// recording contains no usable speech (see call-recording-processor.js:
// the [NO SPEECH]/[VOICEMAIL] transcriber outputs and the implausible-
// transcription rejection sentinel).
const DEAD_AIR_TRANSCRIPTS = new Set(["[NO SPEECH]", "[VOICEMAIL]"]);
const DEAD_AIR_REJECTED_PREFIX = "[Recording had no usable speech";
// A voicemail row with no recording AND no transcript is a hang-up at the
// greeting — but Twilio's recording callback can lag the call row, so a
// fresh call gets a grace window before it's treated as dead air.
const DEAD_AIR_GRACE_MS = 10 * 60 * 1000;

async function adminFetch(path, options = {}) {
  const response = await fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
    ...options,
  });

  if (!response.ok) {
    let message = `HTTP ${response.status}`;
    let payload = null;
    try {
      payload = await response.json();
      message = payload?.error || payload?.message || message;
    } catch {}
    // Carry the parsed body: a 409 from the process route is a blocked
    // claim, which is a classifiable OUTCOME rather than a bare failure —
    // describeProcessResult turns it into the actionable line.
    const error = new Error(message);
    error.status = response.status;
    error.body = payload;
    throw error;
  }

  return response.json();
}

function timeAgo(dateStr) {
  if (!dateStr) return "";
  const mins = Math.floor((Date.now() - new Date(dateStr)) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days === 1) return "yesterday";
  if (days < 30) return `${days}d ago`;
  return new Date(dateStr).toLocaleDateString();
}

function parseAiExtraction(call) {
  return parseJsonObject(call?.ai_extraction);
}

function parseJsonObject(value) {
  if (!value) return null;
  if (typeof value === "object") return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

// What the recording pipeline writes in place of a summary when its extraction fails.
const PIPELINE_SUMMARY_FAILURE_RE = /^(AI extraction returned invalid JSON|Call processing failed)/;

// The summary a call row shows (GATE_CALL_EARLY_SUMMARY). Only a call that got a summary from its live text
// shows one, so with the gate off the row is unchanged. The recording pipeline's own summary wins once it lands.
export function callSummaryFor(call) {
  const early = parseJsonObject(call?.metadata)?.live_transcription?.early_summary?.text;
  const earlyText = typeof early === "string" ? early.trim() : "";
  if (!earlyText) return null;
  const final = call?.call_summary || parseAiExtraction(call)?.call_summary;
  const finalText = typeof final === "string" ? final.trim() : "";
  if (finalText && !PIPELINE_SUMMARY_FAILURE_RE.test(finalText)) return { text: finalText, early: false };
  return { text: earlyText, early: true };
}

// Terminal dispositions where an early-summary draft next step or staff promise
// is no longer actionable (already fulfilled, spam, or closed).
const NEXT_STEP_CLOSED_DISPOSITIONS = new Set([
  "spam",
  "spam_discarded",
  "booked",
  "new_lead_booked",
  "wrong_number_closed",
  "vendor_logged",
]);

// The office's next step and what staff promised the caller (GATE_CALL_EARLY_SUMMARY), read straight from the early
// summary so they stay on the row after the recording pipeline's summary replaces its text. Null when both are empty,
// or once the call is classified as spam or fulfilled.
export function nextStepFor(call) {
  if (!call) return null;
  const extraction = parseAiExtraction(call);
  const meta = parseJsonObject(call?.metadata);
  const hasScheduledFulfillment = Boolean(
    call.scheduled_service_id ||
    meta?.scheduled_service_id ||
    meta?.auto_booking?.scheduled_service_id
  );
  if (
    call.processing_status === "spam" ||
    call.invalid_reason === "spam" ||
    NEXT_STEP_CLOSED_DISPOSITIONS.has(call.disposition) ||
    extraction?.is_spam === true ||
    hasScheduledFulfillment ||
    meta?.early_summary_fulfilled === true
  ) {
    return null;
  }
  const early = meta?.live_transcription?.early_summary;
  const nextStep = typeof early?.next_step === "string" ? early.next_step.trim() : "";
  const promises = (Array.isArray(early?.promises) ? early.promises : [])
    .filter((p) => typeof p === "string" && p.trim())
    .map((p) => p.trim());
  if (!nextStep && !promises.length) return null;
  // A warm transfer puts a second staff member on the same Agent track, so the first answerer's name would be wrong.
  const hold = meta?.conference_path?.hold;
  const transferred = Boolean(hold?.transfer) || Number(hold?.transfers) > 0;
  const csr = transferred ? "" : meta?.forward_acceptance?.csr_name;
  return { nextStep, promises, staffName: typeof csr === "string" && csr.trim() ? csr.trim() : "Staff" };
}

// While a call's summary is still being written in the background, an open Calls tab reloads every
// SUMMARY_POLL_MS so it shows the early summary, then the recording pipeline's own summary. Bounded: a call stops
// counting SUMMARY_WAIT_MS after its live text stopped.
export const SUMMARY_POLL_MS = 20 * 1000;
const SUMMARY_WAIT_MS = 10 * 60 * 1000;
// The early summary is claimed about 3 s after the stop; a call with no claim by then gets none (gate off).
const SUMMARY_CLAIM_WAIT_MS = 60 * 1000;

export function awaitingSummary(call, now = Date.now()) {
  const live = parseJsonObject(call?.metadata)?.live_transcription;
  const stopped = Date.parse(live?.stopped_at);
  if (!Number.isFinite(stopped) || now - stopped > SUMMARY_WAIT_MS) return false;
  const shown = callSummaryFor(call);
  if (shown && !shown.early) return false; // the recording pipeline's summary is in
  if (shown?.early || live?.early_summary_claimed_at) return true; // written, or being written
  return now - stopped <= SUMMARY_CLAIM_WAIT_MS;
}

function getCallDisplayName(call) {
  const linkedName = call.first_name
    ? `${call.first_name} ${call.last_name || ""}`.trim()
    : "";
  const extraction = parseAiExtraction(call);
  const extractedName = extraction?.first_name
    ? `${extraction.first_name} ${extraction.last_name || ""}`.trim()
    : "";

  if (linkedName) return linkedName;
  if (extractedName) return extractedName;
  return call.direction === "outbound"
    ? call.to_phone || call.from_phone || "Unknown"
    : call.from_phone || call.to_phone || "Unknown";
}

function getCallBackTarget(call) {
  if (!call) return "";
  const metadataPhones = getMetadataPhoneCandidates(call);
  if (call.direction === "outbound") {
    return firstCallableCustomerPhone([
      call.to_phone,
      call.customer_phone,
      ...metadataPhones,
      call.from_phone,
    ]);
  }
  return firstCallableCustomerPhone([
    call.from_phone,
    call.customer_phone,
    ...metadataPhones,
    call.to_phone,
  ]);
}

function getMetadataPhoneCandidates(call) {
  const metadata = parseJsonObject(call?.metadata);
  if (!metadata) return [];
  return [
    metadata.customerPhone,
    metadata.leadPhone,
    metadata.lead_phone,
    metadata.customerNumber,
    metadata.customer_number,
    metadata.phone,
  ];
}

function firstCallableCustomerPhone(values) {
  const seen = new Set();
  for (const value of values) {
    const key = phoneKey(value);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (WAVES_PHONE_KEYS.has(key) || ADMIN_BRIDGE_PHONE_KEYS.has(key)) continue;
    return value;
  }
  return "";
}

function getCallbackCustomerId(call, target) {
  if (!call?.customer_id || !samePhone(target, call.customer_phone)) return undefined;
  return call.customer_id;
}

function getCallBackFromNumber(call) {
  const metadata = parseJsonObject(call?.metadata);
  const preferred =
    call?.direction === "outbound"
      ? metadata?.bridgeCallerId || call.from_phone
      : call?.to_phone;
  return WAVES_NUMBERS.find((number) => samePhone(number, preferred)) || MAIN_LINE;
}

// Human-readable party line ("You (waveslawncare.com) → Scott Currens")
// instead of two raw E.164 numbers. Direction matters here: an outbound
// call that lands in a customer's carrier voicemail shows up in the
// voicemail queue, and raw numbers made it read like an inbound
// voicemail to Waves.
function getCallPartyLine(call) {
  if (!call) return "";
  const isOutbound = call.direction === "outbound";
  const wavesNumber = isOutbound ? call.from_phone : call.to_phone;
  const wavesLabel = NUMBER_LABEL_MAP[wavesNumber] || wavesNumber || "Waves";
  const other = getCallDisplayName(call);
  return isOutbound
    ? `You (${wavesLabel}) → ${other}`
    : `${other} → You (${wavesLabel})`;
}

// Stored transcripts label the far end "Caller:" even on outbound calls —
// a deliberate pipeline convention (see call-recording-processor.js), so
// storage is left untouched. For display on outbound calls, relabel to
// "Customer:" so e.g. their carrier-voicemail greeting can't be mistaken
// for the Waves voicemail.
function displayTranscript(call) {
  const text = call?.transcription || "";
  if (!text || call?.direction !== "outbound") return text;
  return text.replace(/(^|\n)(\s*)caller(\s*):/gi, "$1$2Customer$3:");
}

function routeActionLabel(value) {
  return String(value || "pending review").replace(/_/g, " ");
}

function routeFeedbackLabel(feedback) {
  if (!feedback?.verdict) return "Not reviewed";
  return feedback.verdict === "accept" ? "Accepted" : "Marked wrong";
}

function percentLabel(value) {
  const n = Number(value || 0);
  return `${Math.round(n * 100)}%`;
}

// Notes and reminders staff spoke on a live call (server/services/live-call-spoken-notes.js, dark behind
// GATE_CALL_SPOKEN_NOTES). Each block hides when empty; a reminder shows its due time in ET.
export function SpokenNotesCard({ metadata }) {
  const spoken = parseJsonObject(metadata)?.live_transcription?.spoken_notes;
  const notes = (Array.isArray(spoken?.notes) ? spoken.notes : []).filter((t) => typeof t === "string" && t.trim());
  const reminders = (Array.isArray(spoken?.reminders) ? spoken.reminders : []).filter((r) => typeof r?.text === "string" && r.text.trim());
  if (!notes.length && !reminders.length) return null;
  const dueLabel = (iso) => {
    const at = new Date(iso);
    if (!iso || Number.isNaN(at.getTime())) return "";
    return `${formatETDateTime(at, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} ET`;
  };
  return (
    <div className="mt-1.5 ml-8 p-2 bg-zinc-50 border-hairline rounded-md flex flex-col gap-2" data-testid="spoken-notes-card">
      {notes.length > 0 && (
        <div>
          <div className="text-14 text-ink-tertiary font-medium mb-1">Notes from the call</div>
          <ul className="list-none pl-0 mt-0 mb-0 flex flex-col gap-1">
            {notes.map((text, i) => (
              <li key={i} className="text-14 text-ink-secondary break-words">{text}</li>
            ))}
          </ul>
        </div>
      )}
      {reminders.length > 0 && (
        <div>
          <div className="text-14 text-ink-tertiary font-medium mb-1">Reminders</div>
          <ul className="list-none pl-0 mt-0 mb-0 flex flex-col gap-1">
            {reminders.map((r, i) => (
              <li key={i} className="text-14 text-ink-secondary break-words">
                {r.text}
                {dueLabel(r.due_at) ? <span className="text-ink-tertiary"> · {dueLabel(r.due_at)}</span> : null}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

// Sandy PR 2A — the handoff packet a transferred call carries on
// metadata.relay_handoff (server-built by relay-transfer.js). Compact,
// read-only; the list already returns metadata, so no new endpoint.
// An ANI match is spoofable: "Verified" needs the carrier's attestation on
// top of the primary-number match; a bare match is a recognized number.
const TIER_LABEL = { full: "Recognized primary number", redacted: "Recognized number", unverified: "Unverified" };
const tierLabel = (h) => (h.verification_tier === "full" && h.caller_attested === true ? "Verified caller" : TIER_LABEL[h.verification_tier] || "Unverified");
export function SandyTransferCard({ handoff }) {
  if (!handoff || typeof handoff !== "object") return null;
  const noContext = handoff.context_available !== true;
  const facts = Object.entries(handoff.facts_collected || {}).filter(([, v]) => v != null && String(v).trim() !== "");
  const tools = Array.isArray(handoff.tools) ? handoff.tools : [];
  const commitments = Array.isArray(handoff.commitments) ? handoff.commitments : [];
  const Row = ({ label, children }) => (
    <div className="flex gap-2 text-14 md:text-12">
      <span className="w-28 flex-shrink-0 text-ink-tertiary">{label}</span>
      <span className="text-ink-secondary min-w-0 break-words">{children}</span>
    </div>
  );
  return (
    <div className="mt-1.5 ml-8 p-2 bg-zinc-50 border-hairline rounded-md" data-testid="sandy-transfer-card">
      <div className="flex items-center justify-between gap-2 mb-1">
        <span className="text-13 md:text-11 text-ink-tertiary font-medium">Jennifer transfer</span>
        <Badge tone="neutral">{tierLabel(handoff)}</Badge>
      </div>
      {noContext ? (
        <div className="text-14 md:text-12 text-ink-secondary">
          Context unavailable — the summary could not be saved before the transfer. Ask the caller to recap.
        </div>
      ) : (
        <div className="flex flex-col gap-1">
          {handoff.intent && <Row label="Intent">{handoff.intent}</Row>}
          {handoff.summary && <Row label="Summary">{handoff.summary}</Row>}
          {handoff.unresolved_question && <Row label="Unresolved">{handoff.unresolved_question}</Row>}
          {facts.length > 0 && (
            <Row label="Collected">{facts.map(([k, v]) => `${k.replace(/_/g, " ")}: ${v}`).join(" · ")}</Row>
          )}
          {tools.length > 0 && (
            <Row label="Tools">
              {tools.map((t, i) => (
                <span key={`${t.name}-${i}`} className={cn("inline-block mr-2", t.ok ? "" : "text-alert-fg")}>
                  {t.name} {t.ok ? "ok" : "failed"}
                </span>
              ))}
            </Row>
          )}
          {commitments.length > 0 && (
            <Row label="Promised">{commitments.map((c) => `${String(c.kind || "").replace(/_/g, " ")}${c.verdict === true ? "" : " (not promised)"}`).join(" · ")}</Row>
          )}
          <Row label="Turns">{Number.isFinite(handoff.turn_count) ? handoff.turn_count : "—"}</Row>
        </div>
      )}
    </div>
  );
}

function useRetainedCallsRefresh(active, loadCalls) {
  const wasActiveRef = useRef(active !== false);
  const latestRef = useRef(loadCalls);
  latestRef.current = loadCalls;
  useEffect(() => {
    const isActive = active !== false;
    if (!wasActiveRef.current && isActive) latestRef.current();
    wasActiveRef.current = isActive;
  }, [active]);
}

function callDialogIdentity(call, action) {
  if (action === "feedback") return JSON.stringify([call.id, call.routeDecision?.id, call.routeDecision?.revision]);
  const to = getCallBackTarget(call);
  return JSON.stringify([call.id, call.customer_id, to, getCallBackFromNumber(call), getCallbackCustomerId(call, to), getCallDisplayName(call)]);
}

function useCallDialogs(active, { filteredCalls, historyRows, recentVoicemails, calls }) {
  // Sorted history and recent voicemails refresh independently, even for the same call.
  const agreesWith = (other) => (call, action) => other.every((row) =>
    row.id !== call.id || callDialogIdentity(row, action) === callDialogIdentity(call, action));
  const { ask, dialog } = useRowDialogs(active === false ? [] : filteredCalls, callDialogIdentity, agreesWith(calls));
  const voicemail = useRowDialogs(active === false ? [] : recentVoicemails, callDialogIdentity, agreesWith(historyRows));
  const confirmCall = (call, to, fromVoicemail) => (fromVoicemail ? voicemail.ask : ask)(call,
    `Call ${getCallDisplayName(call)} at ${to}?\n\nWaves will call your phone first — press 1 to connect.`,
    { confirmLabel: "Call" },
  );
  const askFeedback = (call) => ask(call,
    "What was wrong with the call routing decision?",
    { input: "Feedback", value: "routing", optional: true, confirmLabel: "Save feedback" }, "feedback",
  );
  return { confirmCall, askFeedback, dialog: <>{dialog}{voicemail.dialog}</> };
}

export default function CallLogTabV2({ active, mobileActionTarget }) {
  const navigate = useNavigate();
  const openMessages = useCustomerSms();
  const [calls, setCalls] = useState([]);
  const [currentMonth, setCurrentMonth] = useState(null);
  const [historySort, setHistorySort] = useState(receivedNewest);
  const [loadedSearch, setLoadedSearch] = useState("");
  const [sortedHistory, setSortedHistory] = useState(null);
  const [routeCalibration, setRouteCalibration] = useState(null);
  // The processing pipeline's live state (GET /admin/call-recordings/stats):
  // what is running, what is stuck, what failed and will retry, what waits on
  // the office — readable here instead of a SQL console.
  const [pipeline, setPipeline] = useState(null);
  // Play-from-evidence: the intelligence panel names a moment (a quote's
  // diarized start_ms); the call's audio seeks there and plays through the
  // player's shared seekTo(seconds) handle (same handle the synced-transcript
  // work uses), so there is one seek path, not a parallel one.
  const [loading, setLoading] = useState(true);
  const [callTo, setCallTo] = useState("");
  const [callToSearch, setCallToSearch] = useState("");
  const [callToCustomerId, setCallToCustomerId] = useState(null);
  const [callToCustomerIdHint, setCallToCustomerIdHint] = useState(null);
  const [callToResults, setCallToResults] = useState([]);
  const [callLimit, setCallLimit] = useState(CALL_PAGE);
  const [calling, setCalling] = useState(false);
  const [callResult, setCallResult] = useState(null);
  const [callbackCallingId, setCallbackCallingId] = useState(null);
  const [callbackResult, setCallbackResult] = useState(null);
  const [callFilter, setCallFilter] = useState("all");
  const [callLogSearch, setCallLogSearch] = useState("");
  const [processingCallSid, setProcessingCallSid] = useState(null);
  const [processResult, setProcessResult] = useState(null);
  const [routeFeedbackSavingId, setRouteFeedbackSavingId] = useState(null);
  const [routeFeedbackResult, setRouteFeedbackResult] = useState(null);
  const [selected360Id, setSelected360Id] = useState(null);
  const didMountSearchRef = useRef(false);
  const callToSearchSeqRef = useRef(0);
  const callToAbortRef = useRef(null);
  // Dead-air voicemails are hidden from the voicemail bucket by default;
  // the disclosure chip on the voicemail card flips this to reveal them.
  const [showDeadAir, setShowDeadAir] = useState(false);
  // Transcript expand/collapse per call id. Default to expanded so the
  // operator sees the preview the moment it lands.
  const [expandedTranscripts, setExpandedTranscripts] = useState(
    () => new Set(),
  );
  const toggleTranscript = (id) =>
    setExpandedTranscripts((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  // Audio-synced transcript: one player handle per call id for click-to-seek,
  // and the playback position of whichever recording is currently playing.
  const playerRefs = useRef(new Map());
  // Per-recording positions: two recordings can play at once and each
  // open transcript must follow its own player.
  const [playbackById, setPlaybackById] = useState({});
  // Only the newest /ai/admin/calls request may update state — overlapping
  // requests (mount, 300 ms search debounce, auto-process refresh) resolve
  // in any order, and a stale success must never re-enable the gate after
  // a newer failure reset it.
  const loadSeqRef = useRef(0);
  // One stable callback ref per call id: a fresh closure each render would
  // make React detach (null) and re-attach the player on every update,
  // wiping the playback position on each timeupdate.
  const playerRefCallbacks = useRef(new Map());
  const playerRefFor = (id) => {
    const cached = playerRefCallbacks.current.get(id);
    if (cached) return cached;
    const cb = (handle) => {
    if (handle) playerRefs.current.set(id, handle);
    else {
      // The player unmounted (row filtered out): a remount starts unloaded,
      // so its old position must not light a transcript line.
      playerRefs.current.delete(id);
      setPlaybackById((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }
    };
    playerRefCallbacks.current.set(id, cb);
    return cb;
  };
  // Parsed once per fetch, not per playback tick: every timeupdate rerenders
  // the list, and parsing 200 structured transcripts on each tick would
  // stutter the highlight.
  const [callsError, setCallsError] = useState(false);
  const syncedSegmentsById = useMemo(() => {
    const map = new Map();
    if (callsError) return map;
    for (const c of calls.concat(sortedHistory?.rows || [])) {
      if (!c?.recording_available || !c.transcript_structured) continue;
      const segs = parseTranscriptSegments(c.transcript_structured);
      if (segs.length && segmentsMatchTranscript(segs, c.transcription)) map.set(c.id, segs);
    }
    return map;
  }, [calls, sortedHistory, callsError]);
  // Evidence "Jump": the intelligence panel hands a verbatim quote to the
  // transcript, which opens and marks it so the office can check a promise
  // against the words in seconds instead of replaying the audio.
  const [transcriptHighlights, setTranscriptHighlights] = useState(() => new Map());
  // Deep link from the Owed tab (#tab=calls&call=<id>): open that call's
  // intelligence panel and scroll to it once the list has rendered.
  const focusCallId = useFocusCallIdFromLocation();
  useScrollToLinkedCall(active, focusCallId);
  // A kept filter must not hide the call a link names.
  useEffect(() => { if (focusCallId) setCallFilter("all"); }, [focusCallId]);
  // A deep-linked call outside the loaded window (older than the default
  // 365 days, or past the newest 200) is fetched by exact id and pinned to
  // the top of the list so the link never opens an empty tab. One attempt
  // per id: a call the server says is missing stays missing rather than
  // refetching on every render. A FAILED request (transport, 5xx) is not a
  // missing call: the latch is released and the failure shown with a
  // retry, so the link is not silently empty until the tab remounts.
  const pinnedFetchRef = useRef(null);
  const [pinnedError, setPinnedError] = useState(null);
  const [pinnedRetry, setPinnedRetry] = useState(0);
  useEffect(() => {
    // No focus (hash cleared): nothing pinned, no stale failure, and a late answer is for nobody.
    if (!focusCallId) { pinnedFetchRef.current = null; setPinnedError(null); return; }
    if (loading) return;
    if (calls.some((c) => c.id === focusCallId)) {
      // This call is on screen: a late answer for the link before it says nothing about it.
      pinnedFetchRef.current = null;
      setPinnedError(null);
      return;
    }
    if (pinnedFetchRef.current === focusCallId) return;
    pinnedFetchRef.current = focusCallId;
    setPinnedError(null);
    adminFetch(`/ai/admin/calls?id=${encodeURIComponent(focusCallId)}`)
      .then((d) => {
        const pinned = d?.calls?.[0];
        if (!pinned) {
          if (pinnedFetchRef.current === focusCallId) setPinnedError(CALL_GONE);
          return;
        }
        setCalls((prev) => (prev.some((c) => c.id === pinned.id) ? prev : [pinned, ...prev]));
      })
      .catch((err) => {
        // A failure belongs to the request's own focus: after the hash moved
        // on, an obsolete rejection must not release the latch or paint an
        // error over the call now in focus (Codex #3725 r19 P3).
        if (pinnedFetchRef.current !== focusCallId) return;
        pinnedFetchRef.current = null;
        setPinnedError(err?.message || "Could not load the linked call.");
      });
  }, [focusCallId, calls, loading, pinnedRetry]);
  const jumpToQuote = (id, quote) => {
    setTranscriptHighlights((prev) => new Map(prev).set(id, quote));
    setExpandedTranscripts((prev) => new Set(prev).add(id));
    setTimeout(() => {
      document.getElementById(`call-transcript-mark-${id}`)?.scrollIntoView({ block: "center", behavior: "smooth" });
    }, 0);
  };

  // Every reload (the summary poll, the one after a call, a saved answer) asks for what the search box and
  // Show older calls say now, not for what they said when its timer started.
  const listRef = useRef({});
  listRef.current = { search: callLogSearch.trim(), limit: callLimit };
  const loadCalls = () => {
    const { search, limit } = listRef.current;
    const q = callListQuery(search, limit);
    loadSeqRef.current += 1;
    const seq = loadSeqRef.current;
    return Promise.allSettled([
      adminFetch(`/ai/admin/calls${q}`),
      adminFetch("/ai/admin/calls/route-calibration?days=30"),
      adminFetch("/admin/call-recordings/stats"),
    ])
      .then(([callsResult, calibrationResult, statsResult]) => {
        if (seq !== loadSeqRef.current) return; // superseded
        if (callsResult.status !== "fulfilled") throw callsResult.reason;
        const d = callsResult.value;
        setCalls(d.calls || []);
        setCurrentMonth(d.current_month || null);
        setLoadedSearch(search);
        setCallsError(false);
        pinnedFetchRef.current = null;
        if (calibrationResult.status === "fulfilled") {
          setRouteCalibration(calibrationResult.value);
        }
        if (statsResult.status === "fulfilled" && statsResult.value && typeof statsResult.value === "object") {
          setPipeline(statsResult.value);
        }
        setLoading(false);
      })
      .catch(() => {
        if (seq !== loadSeqRef.current) return; // superseded
        setCallsError(true);
        setCurrentMonth(null);
        setLoading(false);
      });
  };

  // Alternate history sorts can bring older recordings into view. Only the
  // original recent-call feed owns the voicemail queue and auto-processing.
  useEffect(() => {
    if (historySort === receivedNewest || loading || callsError) return;
    let active = true;
    const [field, order] = historySort.split("_");
    const query = `${callListQuery(loadedSearch, listRef.current.limit)}&sort=${field}&order=${order}&include_month=0`;
    adminFetch(`/ai/admin/calls${query}`)
      .then((data) => { if (active) setSortedHistory({ sort: historySort, search: loadedSearch, rows: data.calls || [] }); })
      .catch(() => { if (active) setSortedHistory({ sort: historySort, search: loadedSearch, error: true }); });
    return () => { active = false; };
  }, [historySort, loadedSearch, calls, loading, callsError]);

  useEffect(() => {
    loadCalls();
    return () => {
      callToAbortRef.current?.abort();
    };
  }, []);
  useRetainedCallsRefresh(active, loadCalls);
  useEffect(() => { if (callLimit > CALL_PAGE) loadCalls(); }, [callLimit]);
  // A call whose summary is still being written (awaitingSummary): reload until it lands. A hidden tab skips the
  // reload but keeps checking, and a failed reload still schedules the next one.
  const [summaryTick, setSummaryTick] = useState(0);
  useEffect(() => {
    if (active === false || !calls.some((c) => awaitingSummary(c))) return undefined;
    const t = setTimeout(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        setSummaryTick((n) => n + 1);
        return;
      }
      Promise.resolve(loadCalls()).finally(() => setSummaryTick((n) => n + 1));
    }, SUMMARY_POLL_MS);
    return () => clearTimeout(t);
  }, [active, calls, summaryTick]);
  useEffect(() => {
    if (!didMountSearchRef.current) {
      didMountSearchRef.current = true;
      return undefined;
    }
    const t = setTimeout(loadCalls, 300);
    return () => clearTimeout(t);
  }, [callLogSearch]);

  const handleCall = async () => {
    if (!callTo.trim()) return;
    setCalling(true);
    setCallResult(null);
    try {
      const res = await adminFetch("/admin/communications/call", {
        method: "POST",
        body: JSON.stringify({
          to: callTo.trim(),
          customerId: callToCustomerId || undefined,
          customerIdHint: callToCustomerIdHint || undefined,
        }),
      });
      assertCallInitiated(res, "Call could not be initiated.");
      setCallResult({ ok: true, text: "Call initiated. Your phone will ring shortly." });
      callToAbortRef.current?.abort();
      callToSearchSeqRef.current += 1;
      setCallToResults([]);
      setCallTo("");
      setCallToSearch("");
      setCallToCustomerId(null);
      setCallToCustomerIdHint(null);
      setTimeout(loadCalls, 3000);
    } catch (e) {
      setCallResult({ ok: false, text: callFailureMessage(e) });
    } finally {
      setCalling(false);
    }
  };

  const handleCallBack = async (call, fromVoicemail = false) => {
    const to = getCallBackTarget(call);
    if (!to || callbackCallingId) return;
    if (!(await confirmCall(call, to, fromVoicemail))) return;
    setCallbackCallingId(call.id);
    setCallbackResult(null);
    try {
      const res = await adminFetch("/admin/communications/call", {
        method: "POST",
        body: JSON.stringify({
          to,
          fromNumber: getCallBackFromNumber(call),
          customerId: getCallbackCustomerId(call, to),
          source: "call-log-callback",
          relatedCallId: call.id,
        }),
      });
      assertCallInitiated(res, "Callback could not be initiated.");
      setCallbackResult({ ok: true, callId: call.id, text: "Callback initiated. Your phone will ring shortly." });
      setTimeout(loadCalls, 3000);
    } catch (e) {
      setCallbackResult({ ok: false, callId: call.id, text: callFailureMessage(e) });
    } finally {
      setCallbackCallingId(null);
    }
  };

  const handleCreateLead = (phone, city, state) => {
    const params = new URLSearchParams({ phone: phone || "" });
    if (city) params.set("city", city);
    if (state) params.set("state", state);
    navigate(`/admin/customers/new?${params.toString()}`);
  };

  const handleTextBack = (call) => {
    const to = getCallBackTarget(call);
    if (!to) return;
    const customerId = getCallbackCustomerId(call, to) || null;
    const fromNumber = getCallBackFromNumber(call);
    const firstName = customerId ? (call.first_name || "") : "";
    const lastName = customerId ? (call.last_name || "") : "";
    openMessages?.(
      { id: customerId, firstName, lastName, phone: to },
      { layout: "sheet", fromNumber },
    );
  };

  const handleProcessCall = async (callSid, alreadyProcessed = false) => {
    if (!callSid || processingCallSid) return;
    setProcessingCallSid(callSid);
    setProcessResult(null);
    // operator=true on EVERY click, because every click here is a human
    // asking on purpose, and that is what selects the short quiet window for
    // a stalled claim. Previously this sent force=false and the 3-minute
    // recovery was unreachable from this screen (codex #3677 P1).
    //
    // NOT force: that means "re-run a call that already finished" and carries
    // its own extraction policy — sending it on a manual FIRST run left valid
    // caller-stated name corrections review-only (codex #3677 P2).
    //
    // What makes the short window safe is the heartbeat: the claim guard
    // reclaims on SILENCE, not on age, so a live pass mid-transcription keeps
    // beating and is still protected from a concurrent run.
    const query = alreadyProcessed ? "?force=true&operator=true" : "?operator=true";
    try {
      const res = await adminFetch(
        `/admin/call-recordings/process/${callSid}${query}`,
        { method: "POST" },
      );
      // A skip is an HTTP 200 with success:true, and several of them mean
      // NOTHING RAN — painting those in the success style is how a stuck
      // call read as processed on 2026-08-31.
      const verdict = describeProcessResult(res);
      setProcessResult({ ...verdict, callSid });
      await loadCalls();
    } catch (err) {
      const conflict = processConflict(err);
      const verdict = conflict ? describeProcessResult(conflict) : {
        didWork: false,
        severity: "failed",
        text: `Process failed — ${err.message || "unknown error"}`,
      };
      setProcessResult({ ...verdict, callSid });
    } finally {
      setProcessingCallSid(null);
    }
  };

  const handleRouteFeedback = async (call, verdict) => {
    if (!call?.id || routeFeedbackSavingId) return;
    let note = "";
    const wrongFields = [];
    if (verdict === "deny") {
      const response = await askFeedback(call);
      if (response === null) return;
      note = response.trim();
      wrongFields.push("routing");
    }

    setRouteFeedbackSavingId(call.id);
    setRouteFeedbackResult(null);
    try {
      await adminFetch(`/ai/admin/calls/${call.id}/route-feedback`, {
        method: "POST",
        body: JSON.stringify({
          verdict,
          routeDecisionId: call.routeDecision?.id || null,
          // the revision displayed (the row's xmin): any in-place update of the decision
          // (a reprocess refresh, the outcome update) keeps the id and changes this
          routeDecisionRevision: call.routeDecision?.revision || null,
          wrongFields,
          note,
        }),
      });
      setRouteFeedbackResult({
        ok: true,
        callId: call.id,
        text: verdict === "accept" ? "Decision accepted." : "Decision marked wrong.",
      });
      await loadCalls();
    } catch (err) {
      // (this tab's own adminFetch carries the parsed body on error.body)
      if (err?.status === 409 && err?.body?.code === "STALE_ROUTE_DECISION") {
        // The decision under this card was refreshed or superseded since the list
        // loaded (a reprocess): reload so the next Right/Wrong judges the CURRENT
        // decision instead of resubmitting the stale one (codex #5446 r1 P2).
        setRouteFeedbackResult({
          ok: false,
          callId: call.id,
          text: "This call was reprocessed since it loaded — review the refreshed decision before answering.",
        });
        await loadCalls();
      } else {
        setRouteFeedbackResult({
          ok: false,
          callId: call.id,
          text: `Review failed: ${err.message || "unknown error"}`,
        });
      }
    } finally {
      setRouteFeedbackSavingId(null);
    }
  };


  // A call is only "missed" if Twilio didn't classify it AND nothing was
  // captured — no duration, no recording, no transcript. Otherwise a real
  // conversation happened and it should show as "Discussion".
  const isVoicemailCall = (c) =>
    c.answered_by === "voicemail" || c.call_outcome === "voicemail";
  // Dead-air voicemail suppression: spoofed-number robocall waves leave
  // dozens of unknown-caller voicemails a week with nothing to hear —
  // either a hang-up at the greeting (no recording ever arrives) or a
  // silent recording the transcriber affirmatively rejected. Hide them
  // from the voicemail bucket; the card's disclosure chip shows the count
  // and reveals them on demand. Known customers and outbound calls are
  // never suppressed.
  const isDeadAirVm = (c) => {
    if (c.direction !== "inbound" || c.customer_id || !isVoicemailCall(c))
      return false;
    const t = (c.transcription || "").trim();
    if (DEAD_AIR_TRANSCRIPTS.has(t) || t.startsWith(DEAD_AIR_REJECTED_PREFIX))
      return true;
    // The authenticated feed passes through installStaffCallRecordingPrivacy,
    // which strips recording_url and exposes recording_available instead —
    // a row with a recording awaiting transcript is NOT dead air.
    return (
      !c.recording_available &&
      !c.recording_url &&
      !t &&
      Date.now() - new Date(c.created_at).getTime() > DEAD_AIR_GRACE_MS
    );
  };
  // Screen-abandoned & missed-call predicates live in ./callClassification.js
  // so WorkQueue and CallLogTabV2 share identical missed-call filtering.
  const isAiHandled = (c) => c.answered_by === "ai_agent";
  const isAnswered = (c) => c.answered_by === "human" || isAiHandled(c);
  const answered = calls.filter(isAnswered).length;
  const missed = calls.filter(isReallyMissed).length;
  const deadAirVoicemails = calls.filter(isDeadAirVm);
  const voicemailCalls = calls.filter(
    (c) => isVoicemailCall(c) && (showDeadAir || !isDeadAirVm(c)),
  );
  const voicemail = voicemailCalls.length;
  const voicemailWithoutTranscript = voicemailCalls.filter(
    (c) => c.recording_available && !(c.transcription && c.transcription.length > 0),
  ).length;
  const recentVoicemails = voicemailCalls.slice(0, 5);

  const sortedResult = sortedHistory?.sort === historySort && sortedHistory.search === loadedSearch ? sortedHistory : null;
  const alternateSort = historySort !== receivedNewest;
  const historyPending = alternateSort && !sortedResult && !callsError;
  const historyError = callsError || (alternateSort && sortedResult?.error);
  const historyRows = alternateSort ? sortedResult?.rows || [] : calls;
  const pinnedCall = alternateSort && focusCallId && !historyRows.some((c) => c.id === focusCallId)
    ? calls.find((c) => c.id === focusCallId) : null;
  const filteredCalls = (pinnedCall ? [pinnedCall, ...historyRows] : historyRows).filter((c) => {
    if (callFilter === "all") return true;
    if (callFilter === "answered") return isAnswered(c);
    if (callFilter === "voicemail")
      return isVoicemailCall(c) && (showDeadAir || !isDeadAirVm(c));
    if (callFilter === "missed") return isReallyMissed(c);
    return true;
  });
  const { confirmCall, askFeedback, dialog } = useCallDialogs(active, { filteredCalls, historyRows, recentVoicemails, calls });
  if (loading)
    return (
      <div className="p-10 text-center text-ink-tertiary text-13">
        Loading calls…
      </div>
    );
  return (
    <div className="flex min-w-0 max-w-full flex-col gap-4 overflow-x-hidden">
      {dialog}
      {pinnedError && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-14 md:text-12 text-alert-fg">
          <span>{pinnedError}</span>
          <Button size="sm" variant="ghost" onClick={() => { pinnedFetchRef.current = null; setPinnedRetry((n) => n + 1); }}>Retry</Button>
        </div>
      )}
      <CallLogFilterBars
        callFilter={callFilter}
        setCallFilter={setCallFilter}
        total={calls.length}
        answered={answered}
        voicemail={voicemail}
        missed={missed}
        callsError={callsError}
      />
      {/* Voicemail queue */}
      {(recentVoicemails.length > 0 || deadAirVoicemails.length > 0) && (
        <Card>
          <CardBody>
            <div className="flex items-center justify-between gap-3 flex-wrap mb-3">
              <div className="flex items-center gap-2 min-w-0">
                <Voicemail size={17} strokeWidth={1.75} className="text-ink-secondary" aria-hidden />
                <div>
                  <div className="text-14 md:text-11 font-medium md:font-normal md:uppercase tracking-normal md:tracking-label text-zinc-900 md:text-ink-tertiary">
                    Voicemail
                  </div>
                  <div className="text-14 md:text-12 text-ink-tertiary">
                    {voicemail} total
                    {voicemailWithoutTranscript > 0
                      ? ` · ${voicemailWithoutTranscript} awaiting transcript`
                      : ""}
                    {deadAirVoicemails.length > 0 && (
                      <>
                        {` · ${deadAirVoicemails.length} dead-air ${showDeadAir ? "shown" : "hidden"} `}
                        <button
                          type="button"
                          className="underline text-ink-secondary hover:text-ink-primary"
                          onClick={() => setShowDeadAir((v) => !v)}
                          title="Dead-air voicemails: unknown callers who hung up at the greeting or left a silent recording"
                        >
                          {showDeadAir ? "hide" : "show"}
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </div>
              <Button
                variant="secondary" aria-pressed={callFilter === "voicemail"}
                size="sm"
                onClick={() =>
                  setCallFilter((p) => (p === "voicemail" ? "all" : "voicemail"))
                }
              >
                {callFilter === "voicemail" ? "Showing" : "Show all"}
              </Button>
            </div>
            <div className="divide-y divide-zinc-200">
              {recentVoicemails.map((c) => {
                const target = getCallBackTarget(c);
                const transcriptText = displayTranscript(c);
                const transcriptPreview = transcriptText
                  ? transcriptText.length > 180
                    ? transcriptText.slice(0, 180).trim() + "…"
                    : transcriptText
                  : "";
                const isProcessing =
                  processingCallSid === c.twilio_call_sid;

                return (
                  <div key={`voicemail-${c.id}`} className="py-3 first:pt-0 last:pb-0">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex min-w-0 items-center gap-2">
                          <CallCallerLabel customerId={c.customer_id} displayName={getCallDisplayName(c)} className="text-14 text-ink-primary font-medium truncate" onOpenCustomer={setSelected360Id} />
                          <Badge tone={c.direction === "outbound" ? "strong" : "neutral"}>{c.direction === "outbound" ? "Outbound" : "Inbound"}</Badge>
                          {isDeadAirVm(c) && (
                            <Badge tone="neutral">Dead air</Badge>
                          )}
                        </div>
                        <div className="text-14 md:text-12 text-ink-tertiary">
                          {getCallPartyLine(c)} · {timeAgo(c.created_at)}
                        </div>
                      </div>
                      {target && (
                        <div className="flex flex-wrap justify-end gap-2">
                          <Button variant="primary" size="sm" className="min-h-[44px] md:min-h-0"
                            onClick={() => handleCallBack(c, true)}
                            disabled={!!callbackCallingId}
                            title="Call via Waves — rings your phone first, press 1 to connect"
                          >
                            <PhoneCall size={13} strokeWidth={1.75} className="mr-1.5" aria-hidden />
                            {callbackCallingId === c.id ? "Calling…" : "Call back"}
                          </Button>
                          <Button variant="secondary" size="sm" className="min-h-[44px] md:min-h-0"
                            onClick={() => handleTextBack(c)}
                            title="Open SMS composer for this caller"
                          >
                            <MessageSquare size={13} strokeWidth={1.75} className="mr-1.5" aria-hidden />
                            Text back
                          </Button>
                        </div>
                      )}
                    </div>
                    {c.recording_available && (
                      <div className="mt-2 bg-zinc-50 border-hairline rounded-md p-2">
                        <div className="text-11 text-ink-tertiary font-medium mb-1">
                          Recording
                          {c.recording_duration_seconds
                            ? ` (${Math.floor(c.recording_duration_seconds / 60)}:${String(c.recording_duration_seconds % 60).padStart(2, "0")})`
                            : ""}
                        </div>
                        <AuthenticatedCallAudio active={active} recordingId={c.recording_sid || c.id} playOnLoad className="w-full h-8" />
                      </div>
                    )}
                    {transcriptPreview ? (
                      <div className="mt-2 text-13 text-ink-secondary italic leading-relaxed">
                        "{transcriptPreview}"
                      </div>
                    ) : c.recording_available ? (
                      <div className="mt-2 flex items-center gap-2">
                        <span className="text-12 text-ink-tertiary">
                          {isProcessing ? "Transcribing…" : "No transcript yet"}
                        </span>
                        {!isProcessing && c.twilio_call_sid && (
                          <button
                            type="button"
                            onClick={() => handleProcessCall(c.twilio_call_sid)}
                            disabled={!!processingCallSid}
                            className="text-11 uppercase tracking-label text-ink-tertiary hover:text-ink-primary u-focus-ring"
                          >
                            Process
                          </button>
                        )}
                      </div>
                    ) : null}
                    {callbackResult && callbackResult.callId === c.id && (
                      <div
                        className={cn(
                          "mt-2 text-12",
                          callbackResult.ok ? "text-ink-secondary" : "text-alert-fg",
                        )}
                      >
                        {callbackResult.text}
                      </div>
                    )}
                    {processResult && processResult.callSid === c.twilio_call_sid && (
                      <div
                        className={cn(
                          "mt-2 text-12",
                          PROCESS_RESULT_CLASS[processResult.severity],
                        )}
                      >
                        {processResult.text}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </CardBody>
        </Card>
      )}
      <PhoneSectionDisclosure title="Call analytics & pipeline" currentMonth={currentMonth}>
      <Card>
        <CardBody>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="m-0 text-16 font-medium text-ink-primary">Inbound calls by source</h3>
            {currentMonth && (
              <span className="text-14 text-ink-secondary">
                {formatETDateOnly(currentMonth.start, { month: "long", year: "numeric" })} · Eastern time
              </span>
            )}
          </div>
          {currentMonth ? (
            <>
              <p className="my-2 text-14 text-ink-primary"><strong className="font-medium u-nums">{currentMonth.total}</strong> inbound calls</p>
              {currentMonth.sources.length > 0 && (
                <ul className="m-0 grid list-none gap-x-5 p-0 sm:grid-cols-2 lg:grid-cols-3">
                  {currentMonth.sources.map((source) => (
                    <li key={JSON.stringify([source.kind, source.label, source.detail])} className="flex min-w-0 items-center justify-between gap-3 border-t border-zinc-200 py-2">
                      <LeadSourceCell evidence={source} />
                      <span className="text-14 font-medium u-nums">{source.count}</span>
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : (
            <p className="mb-0 mt-2 text-14 text-ink-secondary">{loading ? "Loading monthly totals…" : "Monthly source totals unavailable."}</p>
          )}
        </CardBody>
      </Card>
      {pipeline && (
        <Card>
          <CardBody>
            <div className="flex items-center gap-3 flex-wrap text-13 md:text-12 text-ink-secondary" data-testid="pipeline-health">
              <span className="text-14 md:text-11 font-medium md:font-normal md:uppercase tracking-normal md:tracking-label text-zinc-900 md:text-ink-tertiary">Pipeline</span>
              <span><span className="font-mono u-nums text-ink-primary">{Number(pipeline.processing) || 0}</span> processing</span>
              {/* Named for what the counter measures — claims whose heartbeat
                  went quiet — not the watchdog's wider "stalled" (which also
                  counts old NULL/pending rows); Codex #3733 P2. */}
              <span className={Number(pipeline.stalledClaims) > 0 ? "text-amber-700" : ""}><span className="font-mono u-nums">{Number(pipeline.stalledClaims) || 0}</span> stale claims</span>
              <span className={Number(pipeline.failed) > 0 ? "text-amber-700" : ""}><span className="font-mono u-nums">{Number(pipeline.failed) || 0}</span> failed ({Number(pipeline.retrying) || 0} retrying)</span>
              <span><span className="font-mono u-nums text-ink-primary">{Number(pipeline.reviewOpen) || 0}</span> in review</span>
              <span><span className="font-mono u-nums text-ink-primary">{Number(pipeline.parkedRecordings) || 0}</span> parked recordings</span>
              {/* Mirrors the stall watchdog's eligibility: the metric counts
                  a row still carrying audio AND a PAN-quarantined call whose
                  masked transcript is still processable but has no audio (the
                  r18 change). "with audio" would overclaim the quarantined
                  case, so the label just says "unfinished" (Codex #3733 P2). */}
              {pipeline.oldestUnfinishedMinutes != null && (
                <span className={Number(pipeline.oldestUnfinishedMinutes) > 30 ? "text-amber-700" : ""}>oldest unfinished <span className="font-mono u-nums">{Math.round(Number(pipeline.oldestUnfinishedMinutes))}</span> min</span>
              )}
              {pipeline.p50PassMs7d != null && (
                <span>p50 pass <span className="font-mono u-nums">{Math.round(Number(pipeline.p50PassMs7d) / 1000)}</span> s (7d)</span>
              )}
            </div>
          </CardBody>
        </Card>
      )}
      {routeCalibration && (
        <Card>
          <CardBody>
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div>
                <div className="text-14 md:text-11 font-medium md:font-normal md:uppercase tracking-normal md:tracking-label text-zinc-900 md:text-ink-tertiary">
                  Route calibration
                </div>
                <div className="text-12 text-ink-tertiary mt-0.5">
                  Last {routeCalibration.windowDays || 30} days
                  {routeCalibration.missingTable ? " · migration needed" : ""}
                </div>
              </div>
              <div className="flex gap-2 flex-wrap">
                <div className="px-3 py-1 bg-zinc-50 border-hairline rounded-md">
                  <span className="text-11 text-ink-tertiary mr-2">Labels</span>
                  <span className="text-13 font-mono u-nums text-ink-primary">
                    {routeCalibration.total || 0}
                  </span>
                </div>
                <div className="px-3 py-1 bg-zinc-50 border-hairline rounded-md">
                  <span className="text-11 text-ink-tertiary mr-2">Wrong</span>
                  <span className="text-13 font-mono u-nums text-ink-primary">
                    {routeCalibration.denied || 0} ({percentLabel(routeCalibration.denyRate)})
                  </span>
                </div>
                <div className="px-3 py-1 bg-zinc-50 border-hairline rounded-md">
                  <span className="text-11 text-ink-tertiary mr-2">Right</span>
                  <span className="text-13 font-mono u-nums text-ink-primary">
                    {routeCalibration.accepted || 0}
                  </span>
                </div>
              </div>
            </div>
            {(routeCalibration.byAction || []).length > 0 && (
              <div className="mt-3 flex flex-wrap gap-2">
                {(routeCalibration.byAction || []).slice(0, 6).map((row) => (
                  <div key={row.key} className="px-3 py-2 bg-white border-hairline rounded-md">
                    <div className="text-12 text-ink-primary capitalize">
                      {routeActionLabel(row.key)}
                    </div>
                    <div className="text-11 text-ink-tertiary">
                      {row.denied || 0} wrong / {row.total || 0} labels
                    </div>
                  </div>
                ))}
              </div>
            )}
          </CardBody>
        </Card>
      )}
      </PhoneSectionDisclosure>
      <PhoneSectionDisclosure title="Make a Call" meta="Dial" mobileActionTarget={mobileActionTarget}>
      {/* Make a Call */}
      <Card>
        {" "}
        <CardBody>
          {" "}
          <div className="text-14 md:text-11 font-medium md:font-normal md:uppercase tracking-normal md:tracking-label text-zinc-900 md:text-ink-tertiary mb-3">
            Make a Call
          </div>{" "}
          <div className="mb-3">
            {" "}
            <div className="relative">
              {" "}
              <label className="block text-13 md:text-11 font-medium md:font-normal md:uppercase tracking-normal md:tracking-label text-zinc-900 md:text-ink-tertiary mb-1">
                To
              </label>{" "}
              <Input
                type="text"
                aria-label="Search by name or enter phone number"
                value={callToSearch || callTo}
                onChange={async (e) => {
                  const val = e.target.value;
                  callToAbortRef.current?.abort();
                  const seq = (callToSearchSeqRef.current += 1);
                  setCallToCustomerId(null);
                  setCallToCustomerIdHint(null);
                  setCallToResults([]);
                  const phoneLike = isPhoneLikeRecipient(val);
                  if (phoneLike) {
                    setCallTo(normalizeDirectPhoneInput(val));
                    setCallToSearch("");
                  } else {
                    setCallToSearch(val);
                    setCallTo("");
                  }
                  const lookup = recipientSearchQuery(val);
                  if (!lookup) return;
                  const controller = new AbortController();
                  callToAbortRef.current = controller;
                  try {
                    const customers = await fetchRecipientMatches({
                      apiBase: API_BASE,
                      query: lookup,
                      signal: controller.signal,
                    });
                    if (seq === callToSearchSeqRef.current) {
                      setCallToResults(customers || []);
                    }
                  } catch {
                    if (seq === callToSearchSeqRef.current) {
                      setCallToResults([]);
                    }
                  }
                }}
                className={cn(
                  callToSearch ? "" : "font-mono u-nums",
                  "h-11 md:h-9 text-16 md:text-13 min-h-[44px] md:min-h-0",
                )}
              />
              {callToResults.length > 0 && (
                <div className="mt-1 bg-white border-hairline rounded-md max-h-[180px] overflow-y-auto">
                  {renderWithDidYouMean(callToResults, (c) => {
                    const typedInput = callTo || callToSearch;
                    const matched = describeMatchedRecipient(c, typedInput);
                    const selection = resolveRecipientSelection(c, typedInput);
                    const selectable = Boolean(selection.phone);
                    return (
                      <button
                        key={c.id}
                        type="button"
                        disabled={!selectable}
                        onClick={() => {
                          if (!selectable) return;
                          callToAbortRef.current?.abort();
                          callToSearchSeqRef.current += 1;
                          setCallTo(selection.phone);
                          setCallToCustomerId(selection.customerId);
                          setCallToCustomerIdHint(selection.customerIdHint);
                          setCallToSearch(
                            `${c.firstName} ${c.lastName} — ${selection.phone}`,
                          );
                          setCallToResults([]);
                        }}
                        className="w-full text-left px-3 py-3 md:py-2 min-h-[44px] md:min-h-0 border-b border-zinc-200 last:border-0 hover:bg-zinc-50 disabled:opacity-60 disabled:cursor-not-allowed text-14 md:text-13"
                      >
                        {" "}
                        <span className="font-medium text-ink-primary">
                          {c.firstName} {c.lastName}
                        </span>{" "}
                        <span className="ml-2 text-ink-tertiary font-mono">
                          {matched.phone || "no phone"}
                        </span>
                        {matched.label && (
                          <span className="ml-2 text-12 text-ink-tertiary">
                            {matched.label}
                          </span>
                        )}{" "}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>{" "}
          </div>{" "}
          <Button
            variant="primary"
            onClick={handleCall}
            disabled={calling || !callTo.trim()}
          >
            {calling ? "Calling…" : "Call"}
          </Button>
          {callResult && (
            <div
              className={cn(
                "mt-3 text-12",
                callResult.ok ? "text-ink-secondary" : "text-alert-fg",
              )}
            >
              {callResult.text}
            </div>
          )}
        </CardBody>{" "}
      </Card>
      </PhoneSectionDisclosure>
      {/* Call history */}
      <Card className="min-w-0 overflow-hidden">
        {" "}
        <CardBody className="p-3 sm:p-4">
          {" "}
          <div className="mb-3 flex min-w-0 flex-col gap-3 md:flex-row md:items-center md:justify-between">
            {" "}
            <div className="text-14 md:text-11 font-medium md:font-normal md:uppercase tracking-normal md:tracking-label text-zinc-900 md:text-ink-tertiary">
              Call History
            </div>{" "}
            <SearchInput
              aria-label="Search calls by name or phone"
              value={callLogSearch}
              onChange={(e) => setCallLogSearch(e.target.value)}
              className="w-full max-w-none md:max-w-[360px] md:min-w-[200px]"
            />
            <Select aria-label="Sort call history" className="md:hidden" value={historySort} onChange={(e) => setHistorySort(e.target.value)}>
              <option value="received_desc">Received · newest first</option>
              <option value="received_asc">Received · oldest first</option>
              <option value="source_asc">Source · A–Z</option>
              <option value="source_desc">Source · Z–A</option>
            </Select>
          </div>
          {historyError && (
            <div role="alert" className="mb-3 flex flex-wrap items-center gap-2 text-14 text-alert-fg">
              <span>
                {historyRows.length === 0
                  ? "Call history could not load."
                  : "Call history could not refresh. The list below may be out of date."}
              </span>
              <Button size="sm" variant="ghost" onClick={loadCalls}>Retry</Button>
            </div>
          )}
          <div className={cn(historyGrid, "hidden border-y border-zinc-200 bg-zinc-50 px-3 py-2 text-14 font-medium text-ink-secondary md:grid")}>
            <span>Caller</span>
            <CallSortHeading field="received" label="Received" sort={historySort} onChange={setHistorySort} />
            <CallSortHeading field="source" label="Source" sort={historySort} onChange={setHistorySort} />
            <span className="text-right">Call status</span>
          </div>
          {historyPending ? (
            <div role="status" className="p-5 text-center text-14 text-ink-secondary">Loading call history…</div>
          ) : filteredCalls.length === 0 ? (
            !historyError && (
              <div className="p-5 text-center text-ink-tertiary text-13">
                No calls found.
              </div>
            )
          ) : (
            <div className="md:max-h-[600px] md:overflow-y-auto">
              {filteredCalls.map((c) => {
                const conversed = hadConversation(c);
                const abandoned = isScreenAbandoned(c);
                const isMissed =
                  (!c.answered_by || c.answered_by === "missed") &&
                  !conversed &&
                  !abandoned;
                const answeredLabel =
                  c.answered_by === "human"
                    ? "Answered"
                    : c.answered_by === "ai_agent"
                      ? "AI"
                      : c.answered_by === "voicemail"
                        ? c.direction === "outbound"
                          ? "Their voicemail"
                          : "Voicemail"
                        : abandoned
                          ? "Screened out"
                          : conversed
                            ? "Discussion"
                            : "Missed";
                const badgeTone = isMissed
                  ? "alert"
                  : c.answered_by === "human" || c.answered_by === "ai_agent"
                    ? "strong"
                    : conversed && !abandoned
                      ? "strong"
                      : "neutral";
                const dur = c.duration_seconds
                  ? `${Math.floor(c.duration_seconds / 60)}:${String(c.duration_seconds % 60).padStart(2, "0")}`
                  : "--";
                const isUnknown = !c.first_name && !c.customer_id;
                const displayName = getCallDisplayName(c);
                const contactNumber = c.direction === "inbound" ? c.from_phone : c.to_phone;
                const routeDecision = c.routeDecision;
                const routeFeedback = c.routeFeedback;
                const routeBlockedReasons = Array.isArray(
                  routeDecision?.blockedReasons,
                )
                  ? routeDecision.blockedReasons
                  : [];

                return (
                  <div
                    key={c.id}
                    className={cn(
                      "min-w-0 border-b border-zinc-200 py-3 pl-2 pr-2 md:pl-3",
                      isMissed
                        ? "bg-alert-bg/40 border-l-[3px] border-l-alert-fg"
                        : "border-l-[3px] border-l-transparent",
                    )}
                  >
                    {" "}
                    <div className={historyGrid}>
                      <div className="order-1 flex min-w-0 items-start gap-2">
                        <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-zinc-100 text-zinc-600">
                          {c.direction === "inbound" ? <PhoneIncoming size={16} aria-label="Inbound" /> : <PhoneOutgoing size={16} aria-label="Outbound" />}
                        </span>
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-14 font-medium text-ink-primary">
                            <CallCallerLabel customerId={c.customer_id} displayName={displayName} className="[overflow-wrap:anywhere] font-medium" onOpenCustomer={setSelected360Id} />
                            {c.caller_history && (
                              <span className="rounded-sm border border-solid border-zinc-200 px-1.5 text-14 font-normal text-ink-secondary">
                                {c.caller_history === "first" ? "First call on file" : "Returning caller"}
                              </span>
                            )}
                          </div>
                          <div title={getCallPartyLine(c)} className="mt-0.5 text-14 text-ink-secondary [overflow-wrap:anywhere]">
                            {contactNumber && contactNumber !== displayName ? contactNumber : c.direction === "inbound" ? "Inbound" : "Outbound"} · {dur}
                            {c.caller_city ? ` · ${c.caller_city}${c.caller_state ? `, ${c.caller_state}` : ""}` : ""}
                          </div>
                        </div>
                      </div>
                      <div className="order-4 text-right text-14 leading-snug md:order-2 md:text-left">
                        {c.created_at && (
                          <time dateTime={c.created_at} title={`${formatETDateTime(c.created_at)} ET · ${timeAgo(c.created_at)}`}>
                            <span className="block text-ink-primary">{formatETDate(c.created_at, { month: "short", day: "numeric" })}</span>
                            <span className="block text-ink-secondary">{formatETTime(c.created_at)}</span>
                          </time>
                        )}
                      </div>
                      <div className="order-3 min-w-0">
                        {c.direction === "inbound" ? (
                          <CallSourceDetails call={c} />
                        ) : <span className="text-14 text-ink-secondary">Outbound call</span>}
                      </div>
                      <div className="order-2 flex flex-col items-end gap-1 md:order-4">
                        {" "}
                        <Badge tone={badgeTone}>{answeredLabel}</Badge>{" "}
                        {isDeadAirVm(c) && (
                          <Badge tone="neutral">Dead air</Badge>
                        )}
                      </div>{" "}
                    </div>
                    {/* Action row — Create Lead for unknown inbound callers.
                        Transcription + Gemini extraction (name / email /
                        address → customers + estimates) runs automatically
                        in the background; a discreet Reprocess link is kept
                        so admins can re-run extraction on already-processed
                        rows. */}
                    {(c.twilio_call_sid || getCallBackTarget(c)) && (
                      <div className="mt-2 ml-8 flex gap-2 flex-wrap items-center">
                        {getCallBackTarget(c) && (
                          <>
                            <Button
                              variant={isMissed ? "primary" : "secondary"}
                              size="sm"
                              onClick={() => handleCallBack(c)}
                              disabled={!!callbackCallingId}
                              title="Call via Waves — rings your phone first, press 1 to connect"
                            >
                              <PhoneCall
                                size={13}
                                strokeWidth={1.75}
                                className="mr-1.5"
                                aria-hidden
                              />
                              {callbackCallingId === c.id
                                ? "Calling…"
                                : "Call back"}
                            </Button>
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => handleTextBack(c)}
                              title="Open SMS composer for this caller"
                            >
                              <MessageSquare
                                size={13}
                                strokeWidth={1.75}
                                className="mr-1.5"
                                aria-hidden
                              />
                              Text back
                            </Button>
                          </>
                        )}
                        {isUnknown && getCallBackTarget(c) && (
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() =>
                              handleCreateLead(
                                getCallBackTarget(c),
                                c.direction === "outbound" ? "" : c.caller_city,
                                c.direction === "outbound" ? "" : c.caller_state,
                              )
                            }
                          >
                            Create Lead
                          </Button>
                        )}
                        {c.twilio_call_sid &&
                          (() => {
                            const isManual =
                              processingCallSid === c.twilio_call_sid;
                            const isProcessed =
                              c.processing_status === "processed";
                            const hasTranscript = !!(
                              c.transcription && c.transcription.length > 0
                            );
                            if (isManual) {
                              return (
                                <span className="text-12 text-ink-tertiary italic">
                                  {isProcessed
                                    ? "Reprocessing…"
                                    : "Processing…"}
                                </span>
                              );
                            }
                            // Stuck: has recording but no transcript (auto-processor lost on
                            // restart, Gemini errored, row wedged in processing_status='processing').
                            // Process defers to the backend claim guard — actively-processing
                            // rows safely no-op, stale 'processing' rows (>10min) get reclaimed.
                            if (c.recording_available && !hasTranscript) {
                              return (
                                <button
                                  type="button"
                                  onClick={() =>
                                    handleProcessCall(c.twilio_call_sid)
                                  }
                                  disabled={!!processingCallSid}
                                  className="text-11 uppercase tracking-label text-ink-tertiary hover:text-ink-primary u-focus-ring"
                                >
                                  Process
                                </button>
                              );
                            }
                            if (isProcessed) {
                              return (
                                <button
                                  type="button"
                                  onClick={() =>
                                    // Reprocess: this row already finished, so
                                    // force applies as well as operator.
                                    handleProcessCall(c.twilio_call_sid, true)
                                  }
                                  disabled={!!processingCallSid}
                                  className="text-11 uppercase tracking-label text-ink-tertiary hover:text-ink-primary u-focus-ring"
                                >
                                  Reprocess
                                </button>
                              );
                            }
                            return null;
                          })()}
                        {processResult &&
                          processResult.callSid === c.twilio_call_sid && (
                            <span
                              className={cn(
                                "text-12",
                                PROCESS_RESULT_CLASS[processResult.severity],
                              )}
                            >
                              {processResult.text}
                            </span>
                          )}
                        {callbackResult &&
                          callbackResult.callId === c.id && (
                            <span
                              className={cn(
                                "text-12",
                                callbackResult.ok
                                  ? "text-ink-secondary"
                                  : "text-alert-fg",
                              )}
                            >
                              {callbackResult.text}
                            </span>
                          )}
                      </div>
                    )}
                    {routeDecision && (
                      <div className="mt-2 ml-8 bg-zinc-50 border-hairline rounded-md p-2">
                        <div className="flex items-center justify-between gap-3 flex-wrap">
                          <div className="min-w-0">
                            <div className="text-12 text-ink-primary font-medium capitalize">
                              AI route: {routeActionLabel(routeDecision.finalAction)}
                            </div>
                            <div className="text-11 text-ink-tertiary">
                              {routeFeedbackLabel(routeFeedback)}
                              {routeBlockedReasons.length > 0
                                ? ` · ${routeBlockedReasons.slice(0, 3).map(routeActionLabel).join(", ")}`
                                : ""}
                            </div>
                          </div>
                          <div className="flex items-center gap-2 flex-wrap">
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => handleRouteFeedback(c, "accept")}
                              disabled={!!routeFeedbackSavingId}
                              title="Save this routing decision as correct training feedback"
                            >
                              <CheckCircle2 size={13} strokeWidth={1.75} className="mr-1.5" aria-hidden />
                              Right
                            </Button>
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => handleRouteFeedback(c, "deny")}
                              disabled={!!routeFeedbackSavingId}
                              title="Save this routing decision as incorrect training feedback"
                            >
                              <XCircle size={13} strokeWidth={1.75} className="mr-1.5" aria-hidden />
                              Wrong
                            </Button>
                          </div>
                        </div>
                        {routeFeedbackResult &&
                          routeFeedbackResult.callId === c.id && (
                            <div
                              className={cn(
                                "mt-2 text-12",
                                routeFeedbackResult.ok
                                  ? "text-ink-secondary"
                                  : "text-alert-fg",
                              )}
                            >
                              {routeFeedbackResult.text}
                            </div>
                          )}
                      </div>
                    )}
                    {/* Recording — proxy through the admin audio endpoint so
                        the browser gets past Twilio's Basic-auth gate. */}
                    {c.recording_available && (
                      <div className="mt-2 ml-8 p-2 bg-zinc-50 border-hairline rounded-md">
                        {" "}
                        <div className="text-13 md:text-11 text-ink-tertiary font-medium mb-1">
                          Recording
                          {c.recording_duration_seconds
                            ? ` (${Math.floor(c.recording_duration_seconds / 60)}:${String(c.recording_duration_seconds % 60).padStart(2, "0")})`
                            : ""}
                        </div>{" "}
                        <AuthenticatedCallAudio
                          ref={playerRefFor(c.id)}
                          active={active}
                          recordingId={c.recording_sid || c.id}
                          playOnLoad
                          className="w-full h-8"
                          onTimeUpdate={syncedSegmentsById.has(c.id) ? (seconds) => setPlaybackById((prev) => ({ ...prev, [c.id]: seconds * 1000 })) : undefined}
                        />{" "}
                      </div>
                    )}
                    {/* Summary — from the call's live text the moment it ends, then the
                        recording pipeline's own summary once it lands. */}
                    {(() => {
                      const summary = callSummaryFor(c);
                      if (!summary) return null;
                      return (
                        <div className="mt-2 ml-8 p-2 bg-zinc-50 border-hairline rounded-md">
                          <div className="text-14 text-ink-tertiary font-medium mb-1">
                            {summary.early ? "Summary from the live call" : "Summary"}
                          </div>
                          <p className="m-0 text-14 text-ink-primary">{summary.text}</p>
                        </div>
                      );
                    })()}
                    {/* Next step and staff promises — from the same early summary; they stay
                        after the recording pipeline's summary replaces its text. */}
                    {(() => {
                      const step = nextStepFor(c);
                      if (!step) return null;
                      return (
                        <div className="mt-2 ml-8 p-2 bg-zinc-50 border-hairline rounded-md">
                          {step.nextStep && (
                            <>
                              <div className="text-14 text-ink-tertiary font-medium mb-1">Next step · draft</div>
                              <p className="m-0 text-14 text-ink-primary">{step.nextStep}</p>
                            </>
                          )}
                          {step.promises.length > 0 && (
                            <>
                              <div className={`text-14 text-ink-tertiary font-medium mb-1${step.nextStep ? " mt-2" : ""}`}>
                                What staff promised
                              </div>
                              <ul className="m-0 pl-4 list-disc text-14 text-ink-primary">
                                {step.promises.map((promise, i) => (
                                  <li key={i}>
                                    <span className="text-ink-tertiary">{step.staffName}:</span> {promise}
                                  </li>
                                ))}
                              </ul>
                            </>
                          )}
                        </div>
                      );
                    })()}
                    {/* Transcription — collapsible. Transcripts are noisy,
                        keep them out of the way until the admin wants them. */}
                    {c.transcription &&
                      (() => {
                        const open = expandedTranscripts.has(c.id);
                        const shown = displayTranscript(c);
                        const syncedSegments = syncedSegmentsById.get(c.id) || [];
                        const synced = syncedSegments.length > 0;
                        const preview =
                          shown.length > 120
                            ? shown.slice(0, 120).trim() + "…"
                            : shown;
                        return (
                          <div className="mt-1.5 ml-8 bg-zinc-50 border-hairline rounded-md">
                            {" "}
                            <button
                              type="button"
                              onClick={() => toggleTranscript(c.id)}
                              className="w-full flex items-center justify-between gap-2 p-2 text-left u-focus-ring"
                              aria-expanded={open}
                            >
                              {" "}
                              <span className="text-13 md:text-11 text-ink-tertiary font-medium">
                                Transcription
                                {shown.length > 120
                                  ? ` · ${shown.length} chars`
                                  : ""}
                              </span>{" "}
                              <span
                                aria-hidden
                                className="text-12 text-ink-tertiary"
                              >
                                {open ? "▾" : "▸"}
                              </span>{" "}
                            </button>{" "}
                            {open && synced ? (
                              <div className="px-1 pb-2">
                                <CallTranscriptSync
                                  segments={syncedSegments}
                                  currentMs={playbackById[c.id] ?? -1}
                                  onSeek={(ms) =>
                                    playerRefs.current
                                      .get(c.id)
                                      ?.seekTo(ms / 1000)
                                  }
                                />
                              </div>
                            ) : (
                              <div className="px-2 pb-2 text-14 md:text-12 text-ink-secondary italic leading-relaxed">
                                "{renderTranscriptWithHighlight(open ? shown : preview, open ? transcriptHighlights.get(c.id) : null, c.id)}"
                              </div>
                            )}{" "}
                          </div>
                        );
                      })()}
                    <SpokenNotesCard metadata={c.metadata} />
                    <SandyTransferCard handoff={parseJsonObject(c.metadata)?.relay_handoff} />
                    <CallIntelligencePanel
                      callId={c.id}
                      defaultOpen={focusCallId === c.id}
                      onJumpToQuote={c.transcription ? (quote) => jumpToQuote(c.id, quote) : null}
                      onPlayAt={c.recording_available ? (ms) => playerRefs.current.get(c.id)?.seekTo(ms / 1000) : null}
                      onCallChanged={loadCalls}
                      refreshKey={[c.processing_status, c.processing_generation, c.updated_at].map((v) => v ?? "").join("|")}
                    />
                  </div>
                );
              })}
            </div>
          )}
          {!loadedSearch && historyRows.length >= callLimit && (
            <Button variant="ghost" density="comfortable" className="mt-3 w-full" onClick={() => setCallLimit((n) => n + CALL_PAGE)}>
              Show older calls
            </Button>
          )}
        </CardBody>{" "}
      </Card>{" "}
      <CallLogCustomerDrawer active={active} customerId={selected360Id} onClose={() => setSelected360Id(null)} />
    </div>
  );
}
