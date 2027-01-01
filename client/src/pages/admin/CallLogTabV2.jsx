// client/src/pages/admin/CallLogTabV2.jsx
// admin-ui-standard: v1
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
import MoreMatches from "../../components/admin/MoreMatches";
import useCustomerSuggestions from "../../hooks/useCustomerSuggestions";
import { callFailureMessage } from "../../components/admin/CallBridgeLink";
import { useRowDialogs } from "../../hooks/useRowDialogs";
import { renderWithDidYouMean } from "../../components/admin/DidYouMean";
import {
  describeMatchedRecipient,
  isPhoneLikeRecipient,
  normalizeDirectPhoneInput,
  recipientSearchQuery,
  resolveRecipientSelection,
} from "../../lib/comms-recipient-search";
import { Suspense, useState, useEffect, useMemo, useRef } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { lazyPanel } from "../../components/LazyPanel";
import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react";
import {
  ActionFeedback,
  Badge,
  Button,
  Card,
  CardBody,
  Input,
  cn,
  SearchInput,
} from "../../components/ui";
import AuthenticatedCallAudio from "../../components/admin/AuthenticatedCallAudio";

const Customer360ProfileV2 = lazyPanel(() => import("../../components/admin/Customer360ProfileV2"));

// A technician opens only the profiles on their own route: the server marks the others (profile_closed).
const openableCustomer = (call) => (call.profile_closed ? null : call.customer_id);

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
    const row = document.getElementById(`call-row-${focusCallId}`);
    if (!row) return;
    shownRef.current = focusCallId;
    row.scrollIntoView({ block: "start", behavior: "smooth" });
  });
}
import { CallLogFilterBars, PhoneSectionDisclosure } from "./calls/CallLogPhoneControls";
import CallRow, { CallContact, CallWords } from "./calls/CallRow";
import KeptRoom from "../../components/KeptRoom";
import CallSections from "./calls/CallSections";
import { splitCalls, useShownCalls, useWaitingCalls } from "./calls/useWaitingCalls";
import VoicemailQueue, { useCallDone } from "./calls/VoicemailQueue";
import { DisclosureRow } from "./accounting/LedgerRows";
import CallTranscriptSync, {
  parseTranscriptSegments,
  segmentsMatchTranscript,
} from "../../components/admin/CallTranscriptSync";
import ActionSlider from "../../components/admin/ActionSlider";
import CallIntelligencePanel from "../../components/admin/CallIntelligencePanel";
import TriageInboxTabV2, { reasonLabel } from "./TriageInboxTabV2";
import LeadSourceCell from "../../components/admin/LeadSourceCell";
import SourceVisitLinks from "../../components/admin/SourceVisitLinks";
import { useCustomerSms } from "../../components/admin/customer360/CustomerSmsPanel";
import { ALL_NUMBERS, NUMBER_LABEL_MAP, REPLY_LINE_NUMBERS } from "../../constants/phoneNumbers";
import { describeProcessResult } from "../../lib/callProcessResult";
import { formatPhone } from "../../lib/formatPhone";
import { formatETDateTime } from "../../lib/timezone";
import { callStatus, isDeadAirVm, isReallyMissed, isVoicemailCall } from "./callClassification";
import { requestReason } from "../../lib/requestReason";

// A 409 from the process route is the documented blocked-claim conflict and
// carries a classifiable body. Any other non-2xx — an expired session, a
// server error — is NOT a process outcome, and running it through the
// interpreter would replace the server's actionable message with a generic
// "did not confirm the run" (pre-push audit P1).
const processConflict = (err) => (err?.status === 409 && err?.body?.reason ? err.body : null);

const API_BASE = import.meta.env.VITE_API_URL || "/api";
const MAIN_LINE = "+19412975749";
const receivedNewest = "received_desc";

const CALL_PAGE = 200;
const recordingLength = (s) => (s ? ` ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : "");
const CALL_GONE = "The linked call is not in the call log.";

// A search reads five times as many at once; Load adds as many again.
const callsRead = (search, limit) => (search ? limit * 5 : limit);
function callListQuery(search, limit) {
  return `?${search ? `search=${encodeURIComponent(search)}` : "days=365"}&limit=${callsRead(search, limit)}`;
}

function CallSortHeading({ field, label, sort, onChange }) {
  const active = sort.startsWith(field);
  const next = active && sort.endsWith("asc") ? "desc" : active ? "asc" : field === "source" ? "asc" : "desc";
  const Icon = active ? (sort.endsWith("asc") ? ArrowUp : ArrowDown) : ArrowUpDown;
  return (
    <button type="button" onClick={() => onChange(`${field}_${next}`)} className="flex min-h-11 w-fit cursor-pointer items-center gap-1 rounded-sm border-0 bg-transparent p-0 text-left font-sans text-14 font-medium text-ink-secondary u-focus-ring"
      aria-label={`Sort by ${label.toLowerCase()}, ${next === "asc" ? "ascending" : "descending"}`}>
      {label}<Icon aria-hidden="true" size={14} />
    </button>
  );
}

// The call's own source, then how the caller first came to Waves, kept apart.
function CallSource({ call, technician }) {
  const origin = call.original_source;
  return (
    <div className="space-y-2 leading-snug text-ink-secondary">
      <LeadSourceCell evidence={call.source_evidence} />
      {origin && <p className="m-0">Originally came from {origin.label}{origin.detail ? ` · ${origin.detail}` : ""}</p>}
      {call.source_evidence?.basis && <p className="m-0">{call.source_evidence.basis}</p>}
      {call.to_phone && <p className="m-0">Dialed line · {NUMBER_LABEL_MAP[call.to_phone] || formatPhone(call.to_phone)}</p>}
      {call.related_lead?.id && (
        <Link to={`/admin/leads?lead=${encodeURIComponent(call.related_lead.id)}`} className="flex min-h-11 w-fit items-center font-medium text-zinc-900 underline u-focus-ring">
          Open linked lead{call.related_lead.status ? ` · ${call.related_lead.status.replace(/_/g, " ")}` : ""}
        </Link>
      )}
      {!technician && <SourceVisitLinks kind="call" id={call.id} read={adminFetch} />}
    </div>
  );
}

// A caller nobody knows can become a lead, from an admin login. A referral partner is known, and is not the client.
const canCreateLead = (call, technician) => !technician && !call.first_name && !call.customer_id && !call.partner_name && Boolean(getCallBackTarget(call));

// 'blocked' is amber, not alert red: nothing broke, but nothing ran either —
// the operator has to hit Reprocess. alert-fg stays reserved for a genuine
// failure.
const PROCESS_RESULT_CLASS = {
  ok: "text-ink-secondary",
  blocked: "text-warn-fg",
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

async function adminFetch(path, options = {}) {
  const response = await fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
    ...options,
  });

  if (!response.ok) {
    let message = "";
    let payload = null;
    try {
      payload = await response.json();
      message = payload?.error || payload?.message;
    } catch {}
    // Carry the parsed body: a 409 from the process route is a blocked
    // claim, which is a classifiable OUTCOME rather than a bare failure —
    // describeProcessResult turns it into the actionable line.
    const error = new Error(requestReason(message, response.status, options.method));
    error.status = response.status;
    error.body = payload;
    throw error;
  }

  return response.json();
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
export const VOICEMAIL_POLL_MS = 60 * 1000;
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
  if (call.partner_name) return call.partner_name; // the name on file, not the one heard on the call
  if (extractedName) return extractedName;
  return formatPhone(call.direction === "outbound"
    ? call.to_phone || call.from_phone || "Unknown"
    : call.from_phone || call.to_phone || "Unknown");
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
    <div className="flex flex-col gap-2" data-testid="spoken-notes-card">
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
    <div className="flex gap-2 text-14">
      <span className="w-28 flex-shrink-0 text-ink-tertiary">{label}</span>
      <span className="text-ink-secondary min-w-0 break-words">{children}</span>
    </div>
  );
  return (
    <div data-testid="sandy-transfer-card">
      <div className="flex items-center justify-between gap-2 mb-1">
        <span className="text-14 text-ink-tertiary font-medium">Jennifer transfer</span>
        <Badge tone="neutral">{tierLabel(handoff)}</Badge>
      </div>
      {noContext ? (
        <div className="text-14 text-ink-secondary">
          Context unavailable. The summary could not be saved before the transfer. Ask the caller to recap.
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

const OWN_LISTS = ["voicemail", "checks"]; // filters with their own list, not the call list
const NO_ROWS = []; // one array, so playback does not re-read every transcript
// The Check filter's own list: calls with an open check (call-checks.js), however old the call. Read when opened, and
// again when a call changes (reload). Its rows are short, so an opened call is read in full by its id; the last copy
// stays up while a newer one loads.
function useChecksList(view, active, opened) {
  const enabled = view === "checks" && active !== false;
  const [list, setList] = useState({ rows: null, error: false });
  const [tick, setTick] = useState(0);
  const [full, setFull] = useState(() => new Map());
  const askedRef = useRef(new Map());
  useEffect(() => {
    if (!enabled) return undefined;
    let live = true;
    adminFetch("/ai/admin/calls?checks=1&days=36500&limit=1000")
      .then((d) => { if (live) setList({ rows: d?.calls || [], error: false }); })
      .catch(() => { if (live) setList((prev) => ({ ...prev, error: true })); });
    return () => { live = false; };
  }, [enabled, tick]);
  useEffect(() => {
    if (!enabled) return;
    for (const row of list.rows || NO_ROWS) {
      if (!opened.has(row.id) || askedRef.current.get(row.id) === row) continue;
      askedRef.current.set(row.id, row);
      const keep = (call) => {
        if (askedRef.current.get(row.id) !== row) return;
        if (!call) askedRef.current.delete(row.id); // asked again on Retry
        setFull((prev) => new Map(prev).set(row.id, call || prev.get(row.id) || null));
      };
      adminFetch(`/ai/admin/calls?id=${encodeURIComponent(row.id)}`).then((d) => keep(d?.calls?.[0]), () => keep(null));
    }
  }, [enabled, list, opened]);
  const rows = useMemo(() => (list.rows || NO_ROWS).map((row) => ({ ...row, ...full.get(row.id), loaded: full.get(row.id) })), [list.rows, full]);
  return { ...list, rows, loading: !list.rows && !list.error, reload: () => setTick((n) => n + 1) };
}

// An opened call in the Check list: the whole call once it is here.
function CheckedCall({ call, onRetry, children }) {
  if (call.loaded) return children;
  if (call.loaded === null) return <div className="px-4 pb-3"><ActionFeedback error onRetry={onRetry}>Could not load this call.</ActionFeedback></div>;
  return <div className="px-4 pb-3 text-14 text-ink-tertiary" role="status">Loading…</div>;
}

const checkNames = (call) => (call.checks || []).map((code) => reasonLabel(code)).join(", ");

// The Check filter: what no call holds (a property named in a text, the held lines), then the calls with an open check.
function ChecksQueue({ open, list, parts }) {
  if (!open) return null;
  let note = null;
  if (list.error) note = <ActionFeedback error onRetry={list.reload}>Could not load these calls.</ActionFeedback>;
  else if (list.loading) note = <div className="text-14 text-ink-tertiary" role="status">Loading…</div>;
  else if (!list.rows.length) note = <div className="text-14 text-ink-secondary">No calls to check</div>;
  return (
    <div className="space-y-2">
      <TriageInboxTabV2 isAdmin />
      {note}
      {list.rows.map((c) => (
        <CallRow key={c.id} {...parts.rowProps(c)} preview={checkNames(c)} strong name={parts.nameOf(c)} actions={[...parts.contactActions(c), ...parts.moreActions(c)]} status={callStatus(c, {})}>
          {parts.opened.has(c.id) && <CheckedCall call={c} onRetry={list.reload}>{parts.renderOpened(c)}</CheckedCall>}
        </CallRow>
      ))}
    </div>
  );
}

// The Voicemail filter's own list (/ai/admin/calls?voicemail=1): every voicemail in the last 30 days
// (voicemail-inbox.js WINDOW_DAYS), never the Calls search or page. Re-read with the call list (refreshKey) and each
// minute while shown, so a return made anywhere (a text delivered after Text back) moves its voicemail to Done.
function useVoicemailList(view, active, refreshKey) {
  const [list, setList] = useState({ rows: null, error: false, version: 0 });
  const [tick, setTick] = useState(0);
  const enabled = view === "voicemail" && active !== false;
  useEffect(() => {
    if (!enabled) return undefined;
    let live = true;
    adminFetch("/ai/admin/calls?voicemail=1&days=30&limit=1000")
      .then((d) => {
        if (!live) return;
        setList((prev) => ({ rows: d?.calls || [], error: false, version: prev.version + 1 }));
      })
      .catch(() => { if (live) setList((prev) => ({ ...prev, error: true })); });
    return () => { live = false; };
  }, [enabled, refreshKey, tick]);
  useEffect(() => {
    if (!enabled) return undefined;
    const timer = setInterval(() => { if (document.visibilityState !== "hidden") setTick((n) => n + 1); }, VOICEMAIL_POLL_MS);
    return () => clearInterval(timer);
  }, [enabled]);
  return { rows: list.rows || NO_ROWS, loaded: list.rows !== null, error: list.error, version: list.version, reload: () => setTick((n) => n + 1) };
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

// A finished call that has its transcript: running it again is a choice, so that button sits inside the opened call.
const isFinishedCall = (call) => call.processing_status === "processed" && !!call.transcription;
const FAILED_PASS = new Set(["extraction_failed", "no_transcription"]);

// Process: a recording with no transcript yet (the server's claim guard keeps a live pass safe). Reprocess: a failed
// pass, which is unfinished work and so not forced, or a call already marked processed, which is.
function processActionFor(call) {
  // Nothing was recorded on a missed call, so there is nothing to run.
  if (!call.twilio_call_sid || isReallyMissed(call)) return null;
  if (call.recording_available && !call.transcription) return { label: "Process", force: false };
  if (call.processing_status === "processed") return { label: "Reprocess", force: true };
  return FAILED_PASS.has(call.processing_status) && call.transcription ? { label: "Reprocess", force: false } : null;
}

function processButton(call, processingCallSid, onProcess) {
  const action = processActionFor(call);
  if (!action) return null;
  const running = processingCallSid === call.twilio_call_sid;
  return { key: "process", label: running ? "Processing…" : action.label, disabled: !!processingCallSid, onClick: () => onProcess(call.twilio_call_sid, action.force) };
}

// What the closed row says: what to do next, else the voicemail, else what the call was about.
function callPreview(call, promise) {
  const step = nextStepFor(call);
  const todo = step?.nextStep || promise || step?.promises[0];
  if (todo) return { text: todo, strong: true };
  if (isDeadAirVm(call)) return { text: "" };
  if (isVoicemailCall(call) && call.transcription) return { text: displayTranscript(call) };
  const summary = callSummaryFor(call);
  if (summary) return { text: summary.text };
  if (FAILED_PASS.has(call.processing_status) && call.transcription) return { text: "Processing failed" };
  if (awaitingSummary(call)) return { text: "Summary on the way" };
  return { text: call.recording_available && !call.transcription ? "No transcript yet" : "" };
}

// The follow-along transcripts of the rows a list shows, by call. The last copy of a call wins.
function syncSegments(rows) {
  const map = new Map();
  for (const c of rows) {
    map.delete(c.id);
    if (!c.recording_available || !c.transcript_structured) continue;
    const segs = parseTranscriptSegments(c.transcript_structured);
    if (segs.length && segmentsMatchTranscript(segs, c.transcription)) map.set(c.id, segs);
  }
  return map;
}

function CallTranscript({ call, segments, currentMs, onSeek, highlight }) {
  // A Jump marks its quote in the plain text; closing the transcript brings the follow-along back.
  if (segments && !highlight) return <div className="px-3 py-2"><CallTranscriptSync segments={segments} currentMs={currentMs} onSeek={onSeek} /></div>;
  return (
    <p className="m-0 whitespace-pre-line px-4 py-3 text-14 leading-relaxed text-ink-primary">
      {renderTranscriptWithHighlight(displayTranscript(call), highlight, call.id)}
    </p>
  );
}

// The last Process and Call results that belong to this call. A rerun's result shows beside its button, in Details.
function callNotes(call, processResult, callbackResult) {
  const note = processResult?.callSid === String(call.twilio_call_sid) ? processResult : null;
  const inDetails = note?.forced && isFinishedCall(call);
  return {
    row: [
      note && !inDetails && <RowResult key="process" severity={note.severity}>{note.text}</RowResult>,
      callbackResult?.callId === call.id && <RowResult key="call" severity={callbackResult.ok ? "ok" : "failed"}>{callbackResult.text}</RowResult>,
    ].filter(Boolean),
    details: inDetails ? note : null,
  };
}

function RowResult({ severity, className, children }) {
  return <div className={cn("text-14", PROCESS_RESULT_CLASS[severity], className)}>{children}</div>;
}

function CallRoute({ decision }) {
  const reasons = Array.isArray(decision.blockedReasons) ? decision.blockedReasons.slice(0, 3).map(routeActionLabel) : [];
  return (
    <div>
      <div className="text-14 text-ink-primary font-medium capitalize">AI route: {routeActionLabel(decision.finalAction)}</div>
      {reasons.length > 0 && <div className="text-14 text-ink-tertiary">{reasons.join(", ")}</div>}
    </div>
  );
}

function callDialogIdentity(call) {
  const to = getCallBackTarget(call);
  return JSON.stringify([call.id, call.customer_id, to, getCallBackFromNumber(call), getCallbackCustomerId(call, to), getCallDisplayName(call)]);
}

// A question belongs to the view that asked it: leaving that view (Back/Forward between Calls and Voicemail) or the
// tab cancels it.
function useCallDialogs(active, view, { shownCalls, checkCalls, historyRows, voicemailCalls, calls }) {
  const shown = active === false ? null : OWN_LISTS.includes(view) ? view : "calls";
  // Sorted history and recent voicemails refresh independently, even for the same call.
  const agreesWith = (other) => (call) => other.every((row) =>
    row.id !== call.id || callDialogIdentity(row) === callDialogIdentity(call));
  const { ask, dialog } = useRowDialogs({ calls: shownCalls, checks: checkCalls }[shown] || NO_ROWS, callDialogIdentity, agreesWith(calls));
  const voicemail = useRowDialogs(shown === "voicemail" ? voicemailCalls : [], callDialogIdentity, agreesWith(historyRows));
  const confirmCall = (call, to, fromVoicemail) => (fromVoicemail ? voicemail.ask : ask)(call,
    `Call ${getCallDisplayName(call)} at ${formatPhone(to)}?\n\nWaves will call your phone first. Press 1 to connect.`,
    { confirmLabel: "Call" },
  );
  return { confirmCall, dialog: <>{dialog}{voicemail.dialog}</> };
}

// view "voicemail" is the Voicemail filter (its own list); anything else is the call list. `onView` changes it.
// technician = a technician who may use office messages: the same calls, without the pipeline numbers. The server
// leaves out the lead record, the AI route and the call id that Process needs (tech-messages.js).
export default function CallLogTabV2({ active, mobileActionTarget, view, onView, technician }) {
  const navigate = useNavigate();
  const openMessages = useCustomerSms();
  const [calls, setCalls] = useState([]);
  const [historySort, setHistorySort] = useState(receivedNewest);
  const [loadedSearch, setLoadedSearch] = useState("");
  const [sortedHistory, setSortedHistory] = useState(null);
  // Play-from-evidence: the intelligence panel names a moment (a quote's
  // diarized start_ms); the call's audio seeks there and plays through the
  // player's shared seekTo(seconds) handle (same handle the synced-transcript
  // work uses), so there is one seek path, not a parallel one.
  const [loading, setLoading] = useState(true);
  const [callTo, setCallTo] = useState("");
  const [callToSearch, setCallToSearch] = useState("");
  const [callToCustomerId, setCallToCustomerId] = useState(null);
  const [callToCustomerIdHint, setCallToCustomerIdHint] = useState(null);
  // The words the To box searches for: empty once a recipient is picked.
  const [callToLookup, setCallToLookup] = useState("");
  const callToFound = useCustomerSuggestions(callToLookup);
  const callToResults = callToFound.results;
  const [callLimit, setCallLimit] = useState(CALL_PAGE);
  const [calling, setCalling] = useState(false);
  const [callResult, setCallResult] = useState(null);
  const [callbackCallingId, setCallbackCallingId] = useState(null);
  const [callbackResult, setCallbackResult] = useState(null);
  const [callLogSearch, setCallLogSearch] = useState("");
  const [processingCallSid, setProcessingCallSid] = useState(null);
  const [processResult, setProcessResult] = useState(null);
  const [selected360Id, setSelected360Id] = useState(null);
  const didMountSearchRef = useRef(false);
  // Dead-air voicemails are hidden from the voicemail bucket by default;
  // the Dead air button under the list flips this to reveal them.
  const [showDeadAir, setShowDeadAir] = useState(false);
  // What is open: a call by its id, and inside it "<id>:transcript" and "<id>:details".
  const [opened, setOpened] = useState(() => new Set());
  const openAll = (...keys) => setOpened((prev) => new Set([...prev, ...keys]));
  const toggleOpen = (key) =>
    setOpened((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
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
  const voicemailList = useVoicemailList(view, active, calls);
  const checks = useChecksList(view, active, opened);
  const waiting = useWaitingCalls(!OWN_LISTS.includes(view) && active !== false);
  const syncedSegmentsById = useMemo(() => syncSegments(view === "voicemail" ? voicemailList.rows
    : [...checks.rows, ...waiting.rows, ...waiting.promisedRows, ...(callsError ? [] : calls), ...(callsError ? [] : sortedHistory?.rows || [])]),
  [view, calls, sortedHistory, callsError, voicemailList.rows, checks.rows, waiting.rows, waiting.promisedRows]);
  // Evidence "Jump": the intelligence panel hands a verbatim quote to the
  // transcript, which opens and marks it so the office can check a promise
  // against the words in seconds instead of replaying the audio.
  const [transcriptHighlights, setTranscriptHighlights] = useState(() => new Map());
  // Deep link from the Owed tab (#tab=calls&call=<id>): open that call with
  // its Details and scroll to it once the list has rendered.
  const focusCallId = useFocusCallIdFromLocation();
  // The Call back filter: only the calls to return. A linked call may not be one, so a link shows every call.
  const [callBackOnly, setCallBackOnly] = useState(false);
  useScrollToLinkedCall(active, focusCallId);
  useEffect(() => { if (focusCallId) { setCallBackOnly(false); openAll(focusCallId, `${focusCallId}:details`); } }, [focusCallId]);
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
    openAll(`${id}:transcript`);
    setTimeout(() => {
      document.getElementById(`call-transcript-mark-${id}`)?.scrollIntoView({ block: "center", behavior: "smooth" });
    }, 0);
  };

  // Every reload (the summary poll, the one after a call, a saved answer) asks for what the search box and
  // Show older calls say now, not for what they said when its timer started.
  const listRef = useRef({});
  listRef.current = { search: callLogSearch.trim(), limit: callLimit };
  const callDone = useCallDone({}, waiting.settled);
  const loadCalls = ({ returning } = {}) => {
    // The first list load comes with the waiting calls' own. Check reads its own list when it is opened or returned to.
    if (loadSeqRef.current > 0) { waiting.reload(); if (!returning) checks.reload(); }
    const { search, limit } = listRef.current;
    const q = callListQuery(search, limit);
    loadSeqRef.current += 1;
    const seq = loadSeqRef.current;
    return adminFetch(`/ai/admin/calls${q}`)
      .then((d) => {
        if (seq !== loadSeqRef.current) return; // superseded
        setCalls(d.calls || []);
        setLoadedSearch(search);
        setCallsError(false);
        pinnedFetchRef.current = null;
        setLoading(false);
      })
      .catch(() => {
        if (seq !== loadSeqRef.current) return; // superseded
        setCallsError(true);
        setLoading(false);
      });
  };

  // Alternate history sorts can bring older recordings into view. Only the
  // original recent-call feed owns the voicemail queue and auto-processing.
  useEffect(() => {
    if (historySort === receivedNewest || loading || callsError) return;
    let active = true;
    const [field, order] = historySort.split("_");
    const query = `${callListQuery(loadedSearch, listRef.current.limit)}&sort=${field}&order=${order}`;
    adminFetch(`/ai/admin/calls${query}`)
      .then((data) => { if (active) setSortedHistory({ sort: historySort, search: loadedSearch, rows: data.calls || [] }); })
      .catch(() => { if (active) setSortedHistory({ sort: historySort, search: loadedSearch, error: true }); });
    return () => { active = false; };
  }, [historySort, loadedSearch, calls, loading, callsError]);

  useEffect(() => {
    loadCalls();
  }, []);
  useRetainedCallsRefresh(active, () => loadCalls({ returning: true }));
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
      setCallToLookup("");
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
      setProcessResult({ ...verdict, callSid, forced: alreadyProcessed });
      await loadCalls();
    } catch (err) {
      const conflict = processConflict(err);
      const verdict = conflict ? describeProcessResult(conflict) : {
        didWork: false,
        severity: "failed",
        text: `Process failed: ${err.message || "unknown error"}`,
      };
      setProcessResult({ ...verdict, callSid, forced: alreadyProcessed });
    } finally {
      setProcessingCallSid(null);
    }
  };

  const deadAirVoicemails = voicemailList.rows.filter(isDeadAirVm);
  const voicemailCalls = voicemailList.rows.filter(
    (c) => isVoicemailCall(c) && (showDeadAir || !isDeadAirVm(c)),
  );
  const sortedResult = sortedHistory?.sort === historySort && sortedHistory.search === loadedSearch ? sortedHistory : null;
  const alternateSort = historySort !== receivedNewest;
  const historyPending = alternateSort && !sortedResult && !callsError;
  const historyError = callsError || (alternateSort && sortedResult?.error);
  const historyRows = alternateSort ? sortedResult?.rows || [] : calls;
  const pinnedCall = alternateSort && focusCallId && !historyRows.some((c) => c.id === focusCallId)
    ? calls.find((c) => c.id === focusCallId) : null;
  const split = splitCalls({
    list: pinnedCall ? [pinnedCall, ...historyRows] : historyRows, recent: calls, waiting, searching: !!loadedSearch, sorted: alternateSort, isDone: callDone.doneAt,
  });
  const { confirmCall, dialog } = useCallDialogs(active, view, { shownCalls: [...split.callBack, ...split.all], checkCalls: checks.rows, historyRows, voicemailCalls, calls });
  const shown = useShownCalls({ split, waiting, loading, not: [loadedSearch, alternateSort, callsError, focusCallId] });
  const showCalls = (key) => { setCallBackOnly(key === "callback"); onView?.(OWN_LISTS.includes(key) ? key : "calls"); };
  // Call, then Done, then the rest (owner 2026-12-22).
  const contactActions = (c, vm, doneAction) => {
    const target = getCallBackTarget(c);
    if (!target) return [doneAction].filter(Boolean);
    const place = c.direction === "outbound" ? [] : [c.caller_city, c.caller_state];
    return [
      { key: "call", label: callbackCallingId === c.id ? "Calling…" : "Call", onClick: () => handleCallBack(c, vm),
        disabled: !!callbackCallingId, title: "Call via Waves: rings your phone first, press 1 to connect" },
      doneAction,
      { key: "text", label: "Text", onClick: () => handleTextBack(c), title: "Open SMS composer for this caller" },
      !vm && canCreateLead(c, technician) && { key: "lead", label: "Lead", onClick: () => handleCreateLead(target, ...place) },
    ].filter(Boolean);
  };
  const renderDetails = (c, processNote) => (
    <div className="space-y-4 px-4 py-3 text-14 text-ink-primary">
      <CallContact name={getCallDisplayName(c)} phone={formatPhone(c.direction === "outbound" ? c.to_phone : c.from_phone)} place={[c.caller_city, c.caller_state].filter(Boolean).join(", ")} />
      {c.direction === "inbound" && <CallSource call={c} technician={technician} />}
      <CallIntelligencePanel
        callId={c.id}
        onJumpToQuote={c.transcription ? (quote) => jumpToQuote(c.id, quote) : null}
        onPlayAt={c.recording_available ? (ms) => playerRefs.current.get(c.id)?.seekTo(ms / 1000) : null}
        onCallChanged={() => { waiting.retry(); return loadCalls(); }}
        refreshKey={[c.processing_status, c.processing_generation, c.updated_at].map((v) => v ?? "").join("|")}
      >
        {c.routeDecision && <CallRoute decision={c.routeDecision} />}
        {isFinishedCall(c) && <ActionSlider label="Processing" actions={[processButton(c, processingCallSid, handleProcessCall)]} />}
        {processNote && <RowResult severity={processNote.severity}>{processNote.text}</RowResult>}
      </CallIntelligencePanel>
    </div>
  );
  const renderOpened = (c, promise) => opened.has(c.id) && (
    <div className="pb-2">
      <div className="space-y-4 px-4 pb-3 empty:hidden">
        <CallWords step={nextStepFor(c)} promise={promise} summary={callSummaryFor(c)} voicemail={isVoicemailCall(c) && displayTranscript(c)} />
        {c.recording_available && (
          <AuthenticatedCallAudio
            ref={playerRefFor(c.id)}
            active={active}
            recordingId={c.recording_sid || c.id}
            playOnLoad
            loadLabel={`Listen${recordingLength(c.recording_duration_seconds)}`}
            className="h-11 w-full"
            onTimeUpdate={syncedSegmentsById.has(c.id) ? (seconds) => setPlaybackById((prev) => ({ ...prev, [c.id]: seconds * 1000 })) : undefined}
          />
        )}
        <SpokenNotesCard metadata={c.metadata} />
        <SandyTransferCard handoff={parseJsonObject(c.metadata)?.relay_handoff} />
      </div>
      {c.transcription && (!isVoicemailCall(c) || syncedSegmentsById.has(c.id) || transcriptHighlights.has(c.id)) && (
        <DisclosureRow title="Transcript" open={opened.has(`${c.id}:transcript`)} onToggle={() => { toggleOpen(`${c.id}:transcript`); setTranscriptHighlights((prev) => new Map(prev).set(c.id, null)); }}>
          <CallTranscript call={c} segments={syncedSegmentsById.get(c.id)} currentMs={playbackById[c.id] ?? -1} highlight={transcriptHighlights.get(c.id)}
            onSeek={(ms) => playerRefs.current.get(c.id)?.seekTo(ms / 1000)} />
        </DisclosureRow>
      )}
      {!technician && <div className="px-4 py-3 empty:hidden"><TriageInboxTabV2 isAdmin callId={c.id} onSettled={checks.reload} /></div>}
      <DisclosureRow title="Details" open={opened.has(`${c.id}:details`)} onToggle={() => toggleOpen(`${c.id}:details`)}>{renderDetails(c, callNotes(c, processResult, callbackResult).details)}</DisclosureRow>
    </div>
  );
  // What a voicemail row and a row of the call list share.
  const rowProps = (c, promise) => {
    const { text, strong } = callPreview(c, promise);
    const note = callNotes(c, processResult, callbackResult).row;
    return { id: c.id, at: c.created_at, preview: text, strong, note: note.length > 0 && note, open: opened.has(c.id), onToggle: () => toggleOpen(c.id) };
  };
  const moreActions = (c) => [
    !isFinishedCall(c) && processButton(c, processingCallSid, handleProcessCall),
    opened.has(c.id) && openableCustomer(c) && { key: "profile", label: "Profile", onClick: () => setSelected360Id(c.customer_id) },
  ];
  const renderVoicemail = (c, { quiet, doneAction, returned }) => (
    <CallRow key={c.id} {...rowProps(c)} name={getCallDisplayName(c)} quiet={quiet} actions={[...contactActions(c, true, doneAction), ...moreActions(c)]}
      status={returned ? { label: returned } : callStatus(c, { deadAir: isDeadAirVm(c), vm: true })}>
      {renderOpened(c)}
    </CallRow>
  );
  const parts = { rowProps, contactActions, moreActions, renderOpened, opened, toggleOpen, nameOf: getCallDisplayName, callerOf: (c) => phoneKey(getCallBackTarget(c)) };
  return (
    <div className="flex min-w-0 max-w-full flex-col gap-4 overflow-x-clip">
      {dialog}
      {pinnedError && (
        <ActionFeedback error onRetry={() => { pinnedFetchRef.current = null; setPinnedRetry((n) => n + 1); }}>{pinnedError}</ActionFeedback>
      )}
      <CallLogFilterBars view={view} callBackOnly={callBackOnly} onShow={showCalls} callBacks={shown.callBack.length} checks={!technician} />
      <ChecksQueue open={view === "checks"} list={checks} parts={parts} />
      {view === "voicemail" && (
        <KeptRoom id="calls|voicemail" waiting={!voicemailList.loaded}><VoicemailQueue
          voicemails={voicemailCalls}
          deadAirCount={deadAirVoicemails.length}
          showDeadAir={showDeadAir}
          onToggleDeadAir={() => setShowDeadAir((v) => !v)}
          displayName={getCallDisplayName}
          loadState={voicemailList}
          refreshKey={voicemailList.version}
          renderRow={renderVoicemail}
        /></KeptRoom>
      )}
      <PhoneSectionDisclosure title="Call" meta="Dial" mobileActionTarget={mobileActionTarget}>
      <Card>
        {" "}
        <CardBody>
          {" "}
          <div className="text-16 font-medium text-ink-primary mb-3">
            Call
          </div>{" "}
          <div className="mb-3">
            {" "}
            <div className="relative">
              {" "}
              <label className="block text-14 font-medium text-ink-primary mb-1">
                To
              </label>{" "}
              <Input
                type="text"
                aria-label="Search by name or enter phone number"
                value={callToSearch || callTo}
                onChange={(e) => {
                  const val = e.target.value;
                  setCallToCustomerId(null);
                  setCallToCustomerIdHint(null);
                  if (isPhoneLikeRecipient(val)) {
                    setCallTo(normalizeDirectPhoneInput(val));
                    setCallToSearch("");
                  } else {
                    setCallToSearch(val);
                    setCallTo("");
                  }
                  setCallToLookup(recipientSearchQuery(val));
                }}
                className={cn(
                  callToSearch ? "" : "font-mono u-nums",
                  "h-11 text-16",
                )}
              />
              {callToResults.length > 0 && (
                <div className="mt-1 bg-white border-hairline border-zinc-200 rounded-md max-h-[180px] overflow-y-auto">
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
                          setCallTo(selection.phone);
                          setCallToCustomerId(selection.customerId);
                          setCallToCustomerIdHint(selection.customerIdHint);
                          setCallToSearch(
                            `${c.firstName} ${c.lastName}, ${selection.phone}`,
                          );
                          setCallToLookup("");
                        }}
                        className="w-full text-left px-3 py-3 md:py-2 min-h-[44px] border-b border-zinc-200 last:border-0 hover:bg-zinc-50 disabled:opacity-60 disabled:cursor-not-allowed text-14"
                      >
                        {" "}
                        <span className="font-medium text-ink-primary">
                          {c.firstName} {c.lastName}
                        </span>{" "}
                        <span className="ml-2 text-ink-tertiary font-mono">
                          {matched.phone || "no phone"}
                        </span>
                        {matched.label && (
                          <span className="ml-2 text-14 text-ink-tertiary">
                            {matched.label}
                          </span>
                        )}{" "}
                      </button>
                    );
                  })}
                  <MoreMatches {...callToFound.paging} />
                </div>
              )}
            </div>{" "}
          </div>{" "}
          <Button
            variant="primary" className="w-full md:w-auto"
            onClick={handleCall}
            disabled={calling || !callTo.trim()}
          >
            {calling ? "Calling…" : "Call"}
          </Button>
          {callResult && (
            <div
              className={cn(
                "mt-3 text-14",
                callResult.ok ? "text-ink-secondary" : "text-alert-fg",
              )}
            >
              {callResult.text}
            </div>
          )}
        </CardBody>{" "}
      </Card>
      </PhoneSectionDisclosure>
      {!OWN_LISTS.includes(view) && (
        <>
          <SearchInput aria-label="Search calls by name or phone" value={callLogSearch} onChange={(e) => setCallLogSearch(e.target.value)} />
          {callDone.feedback}
          <CallSections
            shown={shown} waiting={waiting} pending={historyPending} failed={historyError} onRetry={loadCalls}
            callBackOnly={callBackOnly} focusCallId={focusCallId} callDone={callDone} parts={parts}
            onLoadMore={historyRows.length >= callsRead(loadedSearch, callLimit) ? () => setCallLimit((n) => n + CALL_PAGE) : null}
            sorting={<>
              <CallSortHeading field="received" label="Received" sort={historySort} onChange={setHistorySort} />
              <CallSortHeading field="source" label="Source" sort={historySort} onChange={setHistorySort} />
            </>}
          />
        </>
      )}
      <CallLogCustomerDrawer active={active} customerId={selected360Id} onClose={() => setSelected360Id(null)} />
    </div>
  );
}
