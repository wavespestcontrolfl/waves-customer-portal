import React, { useCallback, useEffect, useRef, useState } from "react";
import { Button, Card } from "../../components/ui";

const API_BASE = import.meta.env.VITE_API_URL || "/api";
const POLL_MS = 5000;
// Live text switched off: ask once a minute, so a switch-on shows here without a reload.
const IDLE_POLL_MS = 60000;
const SHOWN_LINES = 8;
const LABELS = { caller: "Caller", staff: "Agent" };
// How long a pressed Hold waits for the polls to show the hold before the button comes back.
const HOLD_WAIT_MS = 15000;

async function fetchLiveCalls(signal) {
  const response = await fetch(`${API_BASE}/admin/call-recordings/live`, {
    headers: { Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}` },
    signal,
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.json();
  return { enabled: body?.enabled !== false, calls: Array.isArray(body?.calls) ? body.calls : [] };
}

async function postHold(callId) {
  const response = await fetch(`${API_BASE}/admin/call-recordings/live/${encodeURIComponent(callId)}/hold`, {
    method: "POST",
    headers: { Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}` },
  });
  return response.ok;
}

export function elapsedLabel(startedAt, now) {
  const started = new Date(startedAt).getTime();
  if (Number.isNaN(started)) return "";
  const total = Math.max(0, Math.floor((now - started) / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

// Polls while the browser tab is visible, never overlaps two requests, and keeps the last good
// answer when a poll fails.
function useLiveCalls() {
  const [calls, setCalls] = useState([]);
  const [lastPollOkAt, setLastPollOkAt] = useState(0);
  const pollRef = useRef(null);
  useEffect(() => {
    let stopped = false;
    let inFlight = false;
    let controller = null;
    let nextAt = 0;
    const visible = () => document.visibilityState !== "hidden";
    const poll = async (force = false) => {
      if (stopped || inFlight || !visible() || (!force && Date.now() < nextAt)) return;
      inFlight = true;
      controller = new AbortController();
      try {
        const next = await fetchLiveCalls(controller.signal);
        nextAt = next.enabled ? 0 : Date.now() + IDLE_POLL_MS;
        if (!stopped) {
          setCalls(next.calls);
          setLastPollOkAt(Date.now());
        }
      } catch {
        /* keep the last good calls */
      } finally {
        inFlight = false;
      }
    };
    pollRef.current = poll;
    const onVisibility = () => { if (visible()) poll(); };
    document.addEventListener("visibilitychange", onVisibility);
    const timer = setInterval(poll, POLL_MS);
    poll();
    return () => {
      stopped = true;
      pollRef.current = null;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      controller?.abort();
    };
  }, []);
  const refresh = useCallback(() => { void pollRef.current?.(true); }, []);
  return { calls, lastPollOkAt, refresh };
}

function useNow(active) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

const ASSIST_ROWS = [
  ["intent", "Asking for"],
  ["price", "Price"],
  ["times", "Open times"],
];

// What the caller asks for, the engine's price and the next open times, from GET /live `assist` (null when the
// feature is off or nothing is known yet). A row with no text is left out.
function AssistRows({ assist }) {
  const rows = ASSIST_ROWS.filter(([key]) => assist?.[key]);
  if (!rows.length) return null;
  return (
    <ul className="mt-3 mb-0 list-none space-y-1 pl-0 text-14 text-zinc-900" data-testid="live-call-assist">
      {rows.map(([key, label]) => (
        <li key={key} className="flex gap-2">
          <span className="w-24 shrink-0 text-zinc-500">{label}</span>
          <span>{assist[key]}</span>
        </li>
      ))}
    </ul>
  );
}

// The Hold button (GATE_CALL_HOLD), from GET /live `hold` (null when the hold is off or the call is not on the
// conference ring). A press does what a star press does: the caller hears the hold script, the recording pauses, and
// the staff press 1 on the phone to go back. The next polls show the hold; a press that shows nothing within
// HOLD_WAIT_MS gives the button back.
function HoldControl({ call, now, lastPollOkAt, onHoldRequested }) {
  const [pressedAt, setPressedAt] = useState(null);
  const [errorMessage, setErrorMessage] = useState(null);
  const hold = call.hold;
  const onHold = Boolean(hold?.on_hold);
  useEffect(() => { if (onHold) { setPressedAt(null); setErrorMessage(null); } }, [onHold]);
  useEffect(() => {
    if (pressedAt !== null && !onHold && now - pressedAt >= HOLD_WAIT_MS) {
      const confirmedByPoll = lastPollOkAt >= pressedAt;
      setPressedAt(null);
      setErrorMessage(
        confirmedByPoll
          ? "The hold did not start. Press star on the phone."
          : "Could not confirm the hold. Check your connection or press star on the phone.",
      );
    }
  }, [pressedAt, onHold, now, lastPollOkAt]);
  if (onHold) {
    const time = hold.since ? ` ${elapsedLabel(hold.since, now)}` : "";
    return (
      <p className="mt-3 mb-0 text-14 text-zinc-900" data-testid="live-call-hold">
        {`On hold${time}. Press 1 on the phone to go back.`}
      </p>
    );
  }
  if (!hold?.can_hold) return null;
  const waiting = pressedAt !== null && now - pressedAt < HOLD_WAIT_MS;
  const press = async () => {
    setErrorMessage(null);
    setPressedAt(Date.now());
    let ok = false;
    try {
      ok = await postHold(call.id);
    } catch {
      ok = false;
    }
    if (!ok) {
      setPressedAt(null);
      setErrorMessage("The hold did not start. Press star on the phone.");
    } else {
      onHoldRequested?.();
    }
  };
  return (
    <div className="mt-3 flex flex-wrap items-center gap-3" data-testid="live-call-hold">
      <Button variant="secondary" size="sm" onClick={press} disabled={waiting}>
        {waiting ? "Putting on hold…" : "Hold"}
      </Button>
      {errorMessage && <span className="text-14 text-zinc-600">{errorMessage}</span>}
    </div>
  );
}

function formatBriefStage(stage, tier) {
  const parts = [];
  if (stage) parts.push(String(stage).replace(/_/g, " "));
  if (tier) parts.push(`WaveGuard ${tier}`);
  return parts.join(" · ");
}

function formatCatalogPrice(item) {
  if (item.pricing_type === "variable") return `${item.name}: Variable (use engine)`;
  if (item.price == null) return item.name;
  const num = Number(item.price);
  if (!Number.isFinite(num)) return item.name;
  if (num === 0) return `${item.name}: Free`;
  const amount = Number.isInteger(num) ? num.toFixed(0) : num.toFixed(2);
  const unit = item.billing_type === "recurring" ? "/visit" : "";
  return `${item.name}: $${amount}${unit}`;
}

function formatTouchLabel(recent) {
  if (!recent || (!recent.calls && !recent.texts)) return "";
  const callWord = recent.calls === 1 ? "call" : "calls";
  const textWord = recent.texts === 1 ? "text" : "texts";
  return `48h: ${recent.calls} ${callWord}, ${recent.texts} ${textWord}`;
}

function CallerBriefBlock({ brief }) {
  if (!brief) return null;
  const stageLabel = formatBriefStage(brief.stage, brief.tier);
  const touchLabel = formatTouchLabel(brief.recent_48h);
  const estimates = Array.isArray(brief.open_estimates) ? brief.open_estimates : [];
  const notes = Array.isArray(brief.property_notes) ? brief.property_notes : [];
  return (
    <div className="space-y-1" data-testid="live-call-caller-brief">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {stageLabel && <span className="font-medium capitalize text-zinc-900">{stageLabel}</span>}
        {brief.address && <span className="text-zinc-700">{brief.address}</span>}
        {brief.lawn_sqft && <span className="text-zinc-500">{`${brief.lawn_sqft.toLocaleString()} sq ft lawn`}</span>}
        {brief.lot_sqft && <span className="text-zinc-500">{`${brief.lot_sqft.toLocaleString()} sq ft lot`}</span>}
        {touchLabel && <span className="text-zinc-500">{touchLabel}</span>}
      </div>
      {brief.next_visit && (
        <div className="text-zinc-700">
          {`Next visit: ${brief.next_visit.date || ""} ${brief.next_visit.service || ""}${brief.next_visit.window ? ` (${brief.next_visit.window})` : ""}`.trim()}
        </div>
      )}
      {estimates.length > 0 && (
        <div className="text-zinc-700">
          {`Open estimate: ${estimates.map((e) => `${e.service}${e.price_summary ? ` (${e.price_summary})` : ""} [${e.status}]`).join(" · ")}`}
        </div>
      )}
      {notes.length > 0 && <div className="text-zinc-600">{notes.join(" · ")}</div>}
    </div>
  );
}

// Co-Pilot 2.0 (free /live-only path): instant Caller Brief, full-catalog matching prices,
// 2 tightest open route slots, and 7-item missing-info checklist. Uses div (not ul/li)
// so transcript list semantics remain cleanly isolated.
function CopilotSection({ copilot, hasAssistTimes }) {
  if (!copilot) return null;
  const prices = Array.isArray(copilot.catalog_prices) ? copilot.catalog_prices : [];
  const slots = !hasAssistTimes && Array.isArray(copilot.route_slots) ? copilot.route_slots : [];
  const checklist = Array.isArray(copilot.checklist) ? copilot.checklist : [];
  if (!copilot.brief && !prices.length && !slots.length && !checklist.length) return null;

  return (
    <div className="mt-3 space-y-2 rounded-md border border-zinc-200 bg-zinc-50 p-3 text-13 text-zinc-900" data-testid="live-call-copilot">
      <CallerBriefBlock brief={copilot.brief} />
      {prices.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5" data-testid="live-call-catalog-prices">
          <span className="text-zinc-500 mr-1">Catalog:</span>
          {prices.map((item, idx) => (
            <span key={`${item.name}-${idx}`} className="rounded bg-white px-2 py-0.5 border border-zinc-200 font-medium text-zinc-800">
              {formatCatalogPrice(item)}
            </span>
          ))}
        </div>
      )}
      {slots.length > 0 && (
        <div className="text-zinc-800" data-testid="live-call-route-slots">
          <span className="text-zinc-500 mr-2">Best route slots:</span>
          <span>{slots.join(" · ")}</span>
        </div>
      )}
      {checklist.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 pt-1" data-testid="live-call-checklist">
          {checklist.map((item) => (
            <span
              key={item.key}
              data-status={item.ok ? "ok" : "missing"}
              className={item.ok
                ? "rounded-full bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-12 text-emerald-800"
                : "rounded-full bg-amber-50 border border-amber-200 px-2 py-0.5 text-12 text-amber-800"}
            >
              {`${item.ok ? "✓" : "○"} ${item.label}`}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const WHOLE_HOUR_RE = /^([01]\d|2[0-3]):00$/;

function resolveOpenEstimate(call) {
  const copilot = Object(call && call.copilot);
  const ctx = Object(copilot.action_context);
  if (ctx.open_estimate_id) {
    return { id: ctx.open_estimate_id, status: ctx.open_estimate_status || null };
  }
  const brief = Object(copilot.brief);
  const list = Array.isArray(brief.open_estimates) ? brief.open_estimates : [];
  return list.length ? Object(list[0]) : null;
}

export function buildQuoteActionUrl(call) {
  const openEst = resolveOpenEstimate(call);
  if (openEst && openEst.id) {
    const param = openEst.status === "draft" ? "editEstimateId" : "estimateId";
    return `/admin/estimates?${param}=${encodeURIComponent(openEst.id)}`;
  }
  const safeCall = Object(call);
  const copilot = Object(safeCall.copilot);
  const ctx = Object(copilot.action_context);
  const brief = Object(copilot.brief);
  const customer = Object(safeCall.customer);
  const assist = Object(safeCall.assist);
  const params = new URLSearchParams({ tab: "new" });
  const pairs = [
    ["customerId", ctx.customer_id || customer.id],
    ["customerName", ctx.customer_name || customer.name],
    ["customerPhone", ctx.customer_phone || safeCall.caller_phone],
    ["customerEmail", ctx.customer_email],
    ["address", ctx.address || brief.address],
    ["serviceInterest", ctx.service_interest || assist.intent],
  ];
  for (const [key, val] of pairs) {
    if (val) params.set(key, String(val));
  }
  return `/admin/estimates?${params.toString()}`;
}

export function buildBookActionUrl(call, slot = null) {
  const params = new URLSearchParams({ tab: "schedule", book: "1" });
  const safeCall = Object(call);
  const ctx = Object(Object(safeCall.copilot).action_context);
  const customerId = ctx.customer_id || Object(safeCall.customer).id;
  if (customerId) params.set("customer", String(customerId));
  if (slot && ISO_DATE_RE.test(String(slot.date || ""))) {
    params.set("date", String(slot.date));
  }
  if (slot && WHOLE_HOUR_RE.test(String(slot.window_start || ""))) {
    params.set("windowStart", String(slot.window_start));
  }
  return `/admin/dispatch?${params.toString()}`;
}

export function pickTwoSlotLabels(call) {
  const copilot = Object(call && call.copilot);
  const options = Array.isArray(copilot.route_slot_options)
    ? copilot.route_slot_options.map((s) => s && s.label).filter(Boolean)
    : [];
  if (options.length >= 2) return options.slice(0, 2);
  const assistTimes = typeof (call && call.assist && call.assist.times) === "string"
    ? call.assist.times.split(";").map((s) => s.trim()).filter(Boolean)
    : [];
  if (assistTimes.length >= 2) return assistTimes.slice(0, 2);
  const routeSlots = Array.isArray(copilot.route_slots) ? copilot.route_slots.filter(Boolean) : [];
  return routeSlots.length >= 2 ? routeSlots.slice(0, 2) : [];
}

const BOOK_LINK_CLASS = "inline-flex items-center rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-13 font-medium text-zinc-900 no-underline hover:bg-zinc-100";

function SlotBookLinks({ call, slotOptions }) {
  if (!slotOptions.length) {
    return (
      <a href={buildBookActionUrl(call)} target="_blank" rel="noopener noreferrer" className={BOOK_LINK_CLASS}>
        Book Slot
      </a>
    );
  }
  return slotOptions.map((slot) => (
    <a
      key={`${slot.date}-${slot.window_start}`}
      href={buildBookActionUrl(call, slot)}
      target="_blank"
      rel="noopener noreferrer"
      className={BOOK_LINK_CLASS}
    >
      {`Book ${slot.label}`}
    </a>
  ));
}

function QuickActionsBar({ call }) {
  const openEst = resolveOpenEstimate(call);
  const quoteLabel = openEst && openEst.id
    ? (openEst.status === "draft" ? "Open Draft Quote" : "Open Quote")
    : "Create & Send Quote";
  const copilot = Object(call && call.copilot);
  const slotOptions = Array.isArray(copilot.route_slot_options) ? copilot.route_slot_options.slice(0, 2) : [];
  const checklist = Array.isArray(copilot.checklist) ? copilot.checklist : [];
  const timeDone = checklist.some((item) => item && item.key === "time_preference" && item.ok);
  const twoSlots = timeDone ? [] : pickTwoSlotLabels(call);

  return (
    <div className="mt-3 space-y-2" data-testid="live-call-quick-actions">
      <div className="flex flex-wrap items-center gap-2">
        <a
          href={buildQuoteActionUrl(call)}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center rounded-md bg-zinc-900 px-3 py-1.5 text-13 font-medium text-white no-underline hover:bg-zinc-800"
        >
          {quoteLabel}
        </a>
        <SlotBookLinks call={call} slotOptions={slotOptions} />
      </div>
      {twoSlots.length === 2 && (
        <div
          className="rounded-md border border-sky-200 bg-sky-50 px-3 py-1.5 text-13 text-sky-900"
          data-testid="live-call-two-time-prompt"
        >
          {`Offer 2 times: "Would ${twoSlots[0]} or ${twoSlots[1]} work better?"`}
        </div>
      )}
    </div>
  );
}

// Tailwind preflight is off in this app, so the links and the list set their own color, margin and padding.
export default function LiveCallPanelV2() {
  const { calls, lastPollOkAt, refresh } = useLiveCalls();
  const now = useNow(calls.length > 0);
  if (!calls.length) return null;
  return (
    <div className="space-y-3 px-4 pt-4" data-testid="live-call-panel">
      {calls.map((call) => (
        <Card key={call.id} className="p-4">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-14 text-zinc-900">
            {call.customer && (
              <a
                className="font-medium text-zinc-900 underline"
                href={`/admin/customers?customerId=${encodeURIComponent(call.customer.id)}`}
              >
                {call.customer.name}
              </a>
            )}
            <a
              className={call.customer ? "text-zinc-600 underline hover:text-zinc-900" : "font-medium text-zinc-900 underline"}
              href={`#tab=calls&call=${encodeURIComponent(call.id)}`}
            >
              {call.caller_phone || "Unknown"}
            </a>
            {call.answered_by && <span className="text-zinc-600">Answered by {call.answered_by}</span>}
            <span className="text-zinc-600 tabular-nums ml-auto">{elapsedLabel(call.started_at, now)}</span>
          </div>
          <HoldControl call={call} now={now} lastPollOkAt={lastPollOkAt} onHoldRequested={refresh} />
          <QuickActionsBar call={call} />
          <CopilotSection copilot={call.copilot} hasAssistTimes={Boolean(call.assist?.times)} />
          <AssistRows assist={call.assist} />
          <ul className="mt-3 mb-0 list-none space-y-1 pl-0 text-14 text-zinc-900">
            {(call.lines || []).slice(-SHOWN_LINES).map((line, i) => (
              <li key={`${line.at}-${i}`} className="flex gap-2">
                <span className="w-14 shrink-0 text-zinc-500">{LABELS[line.speaker] || LABELS.caller}</span>
                <span>{line.text}</span>
              </li>
            ))}
          </ul>
        </Card>
      ))}
    </div>
  );
}
