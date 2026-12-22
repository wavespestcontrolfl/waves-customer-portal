// admin-ui-standard: v1
import React from "react";
import { Badge, Card, cn } from "../../../components/ui";
import { ms, nf, pct, usd } from "./Metric";

// One AI lane on the Control center, as a compact tappable card: its name,
// whether it needs a look, and three numbers for the window. Everything else
// (the full metrics, the model and the actions) opens in LaneDetailSheet.
// Every number is the server's. The only red on the card is the attention
// stripe, badge and reason, and only when the server says so.

export const STATUS = {
  attention: { label: "Needs attention", tone: "alert" },
  active: { label: "Active", tone: "accent" },
  idle: { label: "Idle", tone: "neutral" },
};

// Why a lane has no per-call rows (agent-control lane policy).
const UNRECORDABLE = {
  audio: "audio — no per-call row",
  embedding: "embeddings — no per-call row",
  image: "image generation — no per-call row",
  video: "video generation — no per-call row",
  search: "search probe — no per-call row",
  direct_sdk: "calls the SDK directly — not in the ledger yet",
  no_call_site: "no call site",
};

// No single total: providers disagree on what input / output contain
// (OpenAI and Gemini count cached and reasoning tokens INSIDE input and
// output; Anthropic reports cache reads and writes beside input), and a
// lane may have run on more than one — so the line shows the two counts
// every provider agrees on, and says how many rows had no usage at all.
function tokensLine(tokens) {
  if (!tokens) return null;
  const parts = [];
  if ((tokens.input || 0) + (tokens.output || 0) > 0) parts.push(`${nf.format(tokens.input || 0)} in · ${nf.format(tokens.output || 0)} out`);
  if (tokens.unknownRows > 0) parts.push(`${tokens.unknownRows} without usage`);
  return parts.join(" · ") || null;
}

// Estimated spend (GATE_LLM_COST_TRACKING): the ledger's tokens times the
// weekly-pulled list prices. Calls on a model with no price, or with no
// usage recorded, are counted, never guessed. No cell at all while cost
// tracking is off.
function costCell(lane, basis) {
  if (!basis?.cost) return null;
  if (lane.estCostUsd == null) {
    if (lane.ledger === "unrecordable") return { label: "Cost", reason: "not in the ledger" };
    return { label: "Cost", reason: basis.cost.priced ? "no cost recorded" : "waiting for the first price pull" };
  }
  const sub = lane.unpricedCalls > 0 ? `est. · ${nf.format(lane.unpricedCalls)} unpriced` : "estimate";
  return { label: "Cost", value: usd(lane.estCostUsd), sub };
}

function deltaLine(delta) {
  if (!delta || delta.calls === 0) return null;
  return `${delta.calls > 0 ? "+" : ""}${nf.format(delta.calls)} vs prior`;
}

// The detail sheet's metrics, as data: { label, value, sub } renders a
// Metric, { label, reason } a MetricDash.
export function metricCells(lane, basis) {
  const unrecordable = lane.ledger === "unrecordable";
  const noCalls = !unrecordable && lane.calls === 0;
  const notRecorded = unrecordable ? "not recorded" : "no calls in window";
  const fallback =
    lane.fallbackRate != null ? `fallback ${pct(lane.fallbackRate)}` : basis?.chainRecording === false ? "fallback — (chain recorder off)" : "fallback —";
  return [
    unrecordable
      ? { label: "Calls", reason: UNRECORDABLE[lane.unrecordableReason] || "no per-call row" }
      : { label: "Calls", value: nf.format(lane.calls), sub: deltaLine(lane.deltaVsPrior) || tokensLine(lane.tokens) },
    lane.p50LatencyMs == null ? { label: "Duration", reason: notRecorded } : { label: "Duration", value: ms(lane.p50LatencyMs), sub: `p95 ${ms(lane.p95LatencyMs)}` },
    lane.okRate == null
      ? { label: "Errors", reason: noCalls || unrecordable ? notRecorded : "no outcome recorded" }
      : { label: "Errors", value: pct(1 - lane.okRate), sub: fallback },
    costCell(lane, basis),
  ].filter(Boolean);
}

function Stat({ label, value }) {
  return (
    <span className="block min-w-0">
      <span className="block truncate text-16 font-semibold leading-tight text-zinc-900 u-nums">{value ?? "—"}</span>
      <span className="block text-14 text-ink-secondary">{label}</span>
    </span>
  );
}

// The stripe colour is marked important: the admin theme sets every card's
// border colour with a stronger selector.
export default function LaneCard({ lane, onOpen }) {
  const status = STATUS[lane.status] || STATUS.idle;
  const attention = lane.status === "attention";
  const recorded = lane.ledger !== "unrecordable";

  return (
    <Card className={cn("overflow-hidden", attention && "border-l-[3px] !border-l-alert-fg")} data-lane={lane.id} data-status={lane.status}>
      <button
        type="button"
        // WebKit does not always focus a clicked button; the sheet restores focus to whatever was active when it opened.
        onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          onOpen(lane.id);
        }}
        className="flex w-full cursor-pointer flex-col gap-3 border-0 bg-transparent p-4 text-left u-focus-ring">
        <span className="flex w-full items-start justify-between gap-2">
          <span className="min-w-0 break-words text-16 font-semibold text-zinc-900">{lane.name}</span>
          <Badge tone={status.tone} dot className="shrink-0 whitespace-nowrap">
            {status.label}
          </Badge>
        </span>
        {attention && lane.attentionReasons?.length > 0 ? (
          <span className="block text-14 text-alert-fg">{lane.attentionReasons.map((r) => r.detail).join(" · ")}</span>
        ) : null}
        <span className="grid w-full grid-cols-3 gap-3">
          <Stat label="Calls" value={recorded ? nf.format(lane.calls) : null} />
          <Stat label="Speed" value={ms(lane.p50LatencyMs)} />
          <Stat label="Errors" value={lane.okRate == null ? null : pct(1 - lane.okRate)} />
        </span>
        <span className="block w-full truncate text-14 text-ink-secondary">{lane.modelNow || "No model recorded"}</span>
      </button>
    </Card>
  );
}
