// admin-ui-standard: v1
import React, { useCallback, useEffect, useRef, useState } from "react";
import { ActionFeedback, Badge, Button, Card, Select as UiSelect } from "../../components/ui";
import { adminFetch } from "../../utils/admin-fetch";
import { loadFailed } from "./reviewsLoadFailed";
import { formatETDateOnly, formatETDateTime } from "../../lib/timezone";

// Technician's-voice review texts (GATE_REVIEW_ASK_TECH_VOICE, build plan
// PR 3): what the writer drafted, the record lines behind each sentence,
// repeats it held, touches that fell back to the fixed text, and cadences the
// payment hold is holding. Read-only spot-check for the owner.

const DAY_OPTIONS = [
  { value: "7", label: "Last 7 days" },
  { value: "14", label: "Last 14 days" },
  { value: "30", label: "Last 30 days" },
  { value: "60", label: "Last 60 days" },
];

// Why a text went out as the fixed text, in plain words.
const FALLBACK_REASONS = {
  provider_unavailable: "The writer could not be reached",
  fact_check_unavailable: "The fact check could not be reached",
  fact_check_bad_answer: "The fact check gave an unusable answer",
  repeat_check_unavailable: "The repeat check could not be reached",
  repeat_check_bad_answer: "The repeat check gave an unusable answer",
  out_of_time: "Drafting ran out of time",
  unsupported_sentence: "A sentence was not backed by the record",
  timing_unsupported: "A time word was not backed by the record",
  off_limits_topic: "The draft touched an off-limits topic",
  draft_error: "Drafting hit an error",
  no_draft: "No draft passed the checks",
  no_comms_detail: "No specific customer detail to mention",
  record_readback: "The draft echoed how the customer contacted us",
  long_link: "The draft did not fit with the full review link",
};

const HOLD_TEXT = {
  overdue_invoice: "overdue bill",
  payment_reminder_recent: "payment reminder in the last 3 days",
  payment_lookup_unavailable: "billing could not be read",
  cleared_after_window: "cleared after the 3-day window",
};

const fmtET = (value) =>
  value ? formatETDateTime(value, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "";

// The link placeholder the sender fills, shown as words.
const withLink = (text) => String(text || "").replace(/\{review_url\}/g, "[review link]");

const stepLabel = (step, channel) =>
  `${channel === "email" ? "Email" : "Text"} ${Number(step) + 1}`;

const PAYMENT_DROP = "payment_hold_dropped";
const FRICTION_HOLD = "recent_friction";
const holdText = (hold) => HOLD_TEXT[hold] || "payment hold";

// A badge marks a text that did not go out as drafted. A draft has none: its
// last line says when it was drafted and whether it was sent.
function outcomeBadge(d) {
  if (d.outcome === "drafted") return null;
  if (d.reason === PAYMENT_DROP) return <Badge tone="warn">Dropped: payment hold</Badge>;
  if (d.reason === FRICTION_HOLD) return <Badge tone="warn">Held: recent complaint/billing</Badge>;
  if (d.outcome === "held") return <Badge tone="warn">Held: repeat</Badge>;
  return <Badge tone="neutral">Fixed text</Badge>;
}

// What the card's time is the time of: only a draft (sent or held as a
// repeat) was drafted; a fallback or friction hold has no draft.
function whenLabel(d) {
  if (d.reason === PAYMENT_DROP) return "Dropped";
  if (d.reason === FRICTION_HOLD) return "Held";
  if (d.outcome === "fallback") return "Fixed text chosen";
  return "Drafted";
}

function statusReasonText(d) {
  if (d.outcome === "fallback") return FALLBACK_REASONS[d.reason] || "No reason recorded";
  if (d.reason === PAYMENT_DROP) {
    return `The payment hold (${holdText(d.hold?.hold)}) outlasted its 3-day window${d.hold?.heldSince ? `, held since ${fmtET(d.hold.heldSince)}` : ""}.`;
  }
  if (d.reason === FRICTION_HOLD) return "Billing dispute or complaint in the last 72 hours.";
  return null;
}

// What stands behind the draft, without repeating it: the record lines it used, then any sentence that has none.
function DraftEvidence({ sentences }) {
  const quotes = [...new Set(sentences.flatMap((s) => s.quotes))];
  const unbacked = sentences.filter((s) => !s.ask_only && !s.greeting_only && !s.quotes.length);
  if (!quotes.length && !unbacked.length) return null;
  return (
    <ul className="list-none space-y-1 text-ui-body text-zinc-700">
      {quotes.map((quote) => <li key={quote}>From the record: &ldquo;{quote}&rdquo;</li>)}
      {unbacked.map((s) => <li key={s.sentence}>Not in the record: &ldquo;{withLink(s.sentence)}&rdquo;</li>)}
    </ul>
  );
}

function DraftCard({ d }) {
  const reasonLine = statusReasonText(d);
  return (
    <Card className="p-4 space-y-3">
      <div className="flex flex-wrap items-center gap-2 text-ui-body text-zinc-900">
        <span className="font-medium">{d.customerName || "Customer"}</span>
        <span className="text-zinc-500">
          {stepLabel(d.step, d.channel)}
          {d.technicianName ? ` · ${d.technicianName}` : ""}
          {d.serviceType ? ` · ${d.serviceType}` : ""}
          {d.serviceDate ? ` · visit ${formatETDateOnly(d.serviceDate, { month: "short", day: "numeric" })}` : ""}
        </span>
        {outcomeBadge(d)}
      </div>
      {d.body && (
        <p className="text-ui-body text-zinc-900 whitespace-pre-wrap border-l-2 border-zinc-300 pl-3">
          {withLink(d.body)}
        </p>
      )}
      {reasonLine && <p className="text-ui-body text-zinc-700">{reasonLine}</p>}
      {d.outcome === "held" && d.repeat && (
        <p className="text-ui-body text-zinc-700">
          &ldquo;{withLink(d.repeat.sentence)}&rdquo; repeats text {Number(d.repeat.earlierStep) + 1}: &ldquo;{d.repeat.earlierQuote}&rdquo;
        </p>
      )}
      <DraftEvidence sentences={d.sentences} />
      <p className="text-ui-caption text-zinc-500">
        {whenLabel(d)} {fmtET(d.createdAt)}
        {d.outcome === "held"
          ? " · not sent"
          : d.replacedByFixedText
            ? " · not sent, replaced by the fixed text"
            : d.sentAt ? ` · sent ${fmtET(d.sentAt)}` : " · not sent yet"}
      </p>
    </Card>
  );
}

export default function ReviewDraftsPanel() {
  const [days, setDays] = useState("14");
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const gen = useRef(0);
  const load = useCallback(() => {
    const mine = ++gen.current;
    setLoading(true);
    setError(null);
    return adminFetch(`/admin/review-requests/tech-voice-drafts?days=${days}`)
      .then((d) => { if (mine === gen.current) setData({ ...d, window: days }); })
      .catch((e) => { if (mine === gen.current) setError(e.message); })
      .finally(() => { if (mine === gen.current) setLoading(false); });
  }, [days]);
  useEffect(() => { load(); }, [load]);

  // Only what was loaded for the selected window is shown: a load still in
  // flight for the last window can land after the selection changed.
  const shown = data?.window === days ? data : null;
  const drafts = shown?.drafts || [];
  const holds = shown?.paymentHolds || [];
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <UiSelect
          value={days}
          onChange={(e) => setDays(e.target.value)}
          aria-label="Time window"
          className="w-auto bg-white border-hairline border-zinc-200 rounded-md text-zinc-900 text-ui-body cursor-pointer"
        >
          {DAY_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </UiSelect>
        <Button onClick={load} disabled={loading}>
          Refresh
        </Button>
      </div>
      {error && <ActionFeedback error onRetry={load}>{loadFailed("Texts", error)}</ActionFeedback>}
      {holds.length > 0 && (
        <Card className="p-4 space-y-2">
          <h3 className="text-ui-label font-medium text-zinc-900">Held for payment</h3>
          <ul className="list-none space-y-1 text-ui-body text-zinc-700">
            {holds.map((h) => (
              <li key={h.sequenceId}>
                <span className="text-zinc-900">{h.customerName || "Customer"}</span>
                {` · ${stepLabel(h.step, h.channel).toLowerCase()} · `}
                {`waiting, next check ${fmtET(h.nextEvalAt)}`}
                {h.detail?.hold ? ` · ${holdText(h.detail.hold)}` : ""}
                {h.detail?.heldSince ? ` since ${fmtET(h.detail.heldSince)}` : ""}
              </li>
            ))}
          </ul>
          {shown?.holdsTruncated && (
            <p className="text-ui-body text-zinc-600">
              Showing the newest {holds.length} held for payment. More are held and not listed.
            </p>
          )}
        </Card>
      )}
      {drafts.map((d) => <DraftCard key={d.id} d={d} />)}
      {shown?.truncated && (
        <p className="text-ui-body text-zinc-600">
          Showing the newest {drafts.length} in this window. Pick a shorter window to see every text in it.
        </p>
      )}
    </div>
  );
}
