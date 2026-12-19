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

function authHeaders(withJson = false) {
  const token = localStorage.getItem("waves_admin_token");
  return withJson
    ? { "Content-Type": "application/json", Authorization: `Bearer ${token}` }
    : { Authorization: `Bearer ${token}` };
}

async function postLiveBook(callId, payload) {
  const response = await fetch(`${API_BASE}/admin/call-recordings/live/${encodeURIComponent(callId)}/book`, {
    method: "POST",
    headers: authHeaders(true),
    body: JSON.stringify(payload),
  });
  const json = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, json };
}

async function fetchLiveEstimatePreview(callId, estimateId) {
  const response = await fetch(
    `${API_BASE}/admin/call-recordings/live/${encodeURIComponent(callId)}/estimate/${encodeURIComponent(estimateId)}/send-preview`,
    { headers: authHeaders(false) },
  );
  const json = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, json };
}

async function postLiveEstimateSend(callId, estimateId, payload) {
  const response = await fetch(
    `${API_BASE}/admin/call-recordings/live/${encodeURIComponent(callId)}/estimate/${encodeURIComponent(estimateId)}/send`,
    { method: "POST", headers: authHeaders(true), body: JSON.stringify(payload) },
  );
  const json = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, json };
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

function BattlecardsBlock({ battlecards }) {
  const cards = Array.isArray(battlecards) ? battlecards : [];
  if (!cards.length) return null;
  return (
    <div className="space-y-1.5 pt-1" data-testid="live-call-battlecards">
      {cards.map((card) => (
        <div key={card.key} className="rounded border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-12 text-indigo-950">
          <span className="font-medium mr-1.5">{`${card.title}:`}</span>
          <span>{card.script}</span>
        </div>
      ))}
    </div>
  );
}

function nextMissingQuestion(checklist) {
  const missing = (Array.isArray(checklist) ? checklist : []).find((item) => item && !item.ok && item.label);
  return missing ? missing.label : null;
}

function bookingSummaryAddress(brief, ctx) {
  if (brief.address) return { label: "Saved home:", value: brief.address };
  if (ctx.address) return { label: "Caller-stated address (confirm):", value: ctx.address };
  return null;
}

function LiveCallBookingSummary({ call }) {
  const copilot = Object(call && call.copilot);
  const brief = Object(copilot.brief);
  const ctx = Object(copilot.action_context);
  const addr = bookingSummaryAddress(brief, ctx);
  const openEstimates = Array.isArray(brief.open_estimates) ? brief.open_estimates : [];
  const primaryEst = openEstimates[0] || null;
  const nextAsk = nextMissingQuestion(copilot.checklist);
  const isCommercial = ctx.is_commercial === true;
  if (!addr && !primaryEst && !nextAsk && !isCommercial) return null;
  return (
    <div
      className="mt-3 rounded-md border border-zinc-200 bg-zinc-50 p-3 space-y-1.5 text-14 text-zinc-900"
      data-testid="live-call-booking-card"
    >
      {addr && (
        <div className="break-words">
          <span className="text-zinc-600 mr-1.5">{addr.label}</span>
          <span className="font-medium">{addr.value}</span>
        </div>
      )}
      {primaryEst && (
        <div className="break-words">
          <span className="text-zinc-600 mr-1.5">Prior quote:</span>
          <span className="font-medium">
            {`${primaryEst.service}${primaryEst.price_summary ? ` (${primaryEst.price_summary})` : ""} [${primaryEst.status}]`}
          </span>
        </div>
      )}
      {nextAsk && (
        <div className="rounded bg-white border border-zinc-300 px-2.5 py-1.5 text-14 text-zinc-900" data-testid="live-call-next-question">
          <span className="font-semibold mr-1.5">Next question:</span>
          <span>{nextAsk}</span>
        </div>
      )}
      {isCommercial && (
        <div className="text-14 font-medium text-zinc-800" data-testid="live-call-commercial-note">
          Commercial call — inline booking is disabled; verify Dispatch before booking.
        </div>
      )}
    </div>
  );
}

// Co-Pilot 2.0 (free /live-only path): instant Caller Brief, full-catalog matching prices,
// 2 tightest open route slots, live objection/bundle battlecards, and 7-item checklist. Uses div (not ul/li)
// so transcript list semantics remain cleanly isolated.
function CopilotSection({ copilot, hasAssistTimes }) {
  if (!copilot) return null;
  const prices = Array.isArray(copilot.catalog_prices) ? copilot.catalog_prices : [];
  const slots = !hasAssistTimes && Array.isArray(copilot.route_slots) ? copilot.route_slots : [];
  const battlecards = Array.isArray(copilot.battlecards) ? copilot.battlecards : [];
  const checklist = Array.isArray(copilot.checklist) ? copilot.checklist : [];
  if (!copilot.brief && !prices.length && !slots.length && !battlecards.length && !checklist.length) return null;

  return (
    <div className="mt-3 space-y-2 rounded-md border border-zinc-200 bg-zinc-50 p-3 text-14 sm:text-13 text-zinc-900" data-testid="live-call-copilot">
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
      <BattlecardsBlock battlecards={battlecards} />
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

const BOOK_LINK_CLASS = "inline-flex items-center min-h-[44px] sm:min-h-0 rounded-md border border-solid border-zinc-300 bg-white px-3.5 py-2 sm:px-3 sm:py-1.5 text-14 sm:text-13 font-medium text-zinc-900 no-underline hover:bg-zinc-100";
const ACTION_BTN_CLASS = "inline-flex items-center min-h-[44px] sm:min-h-0 rounded-md border border-zinc-300 bg-white px-3.5 py-2 sm:px-3 sm:py-1.5 text-14 sm:text-13 font-medium text-zinc-900 hover:bg-zinc-100 cursor-pointer";

function etDateOffset(offsetDays = 0, now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const pick = (t) => Number(parts.find((p) => p.type === t)?.value);
  const dt = new Date(Date.UTC(pick("year"), pick("month") - 1, pick("day") + offsetDays));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}

function SlotBookControls({ call, slotOptions, canInlineBook, onSelectSlot }) {
  if (!slotOptions.length) {
    return (
      <a href={buildBookActionUrl(call)} target="_blank" rel="noopener noreferrer" className={BOOK_LINK_CLASS}>
        Book Slot
      </a>
    );
  }
  return slotOptions.map((slot) => (canInlineBook ? (
    <button
      key={`${slot.date}-${slot.window_start}`}
      type="button"
      onClick={() => onSelectSlot(slot)}
      className={ACTION_BTN_CLASS}
    >
      {`Book ${slot.label}`}
    </button>
  ) : (
    <a
      key={`${slot.date}-${slot.window_start}`}
      href={buildBookActionUrl(call, slot)}
      target="_blank"
      rel="noopener noreferrer"
      className={BOOK_LINK_CLASS}
    >
      {`Book ${slot.label}`}
    </a>
  )));
}

const firstNonEmpty = (...vals) => vals.find(Boolean) || "";

function extractCommittedSlot(json, fallbackDate = "", fallbackWindowStart = "") {
  const safe = json || {};
  const appt = (Array.isArray(safe.appointments) ? safe.appointments[0] : null) || safe.service || safe;
  const bs = safe.booked_slot || {};
  return {
    date: firstNonEmpty(bs.date, appt.date, appt.scheduled_date, fallbackDate),
    windowStart: firstNonEmpty(bs.window_start, appt.window_start, fallbackWindowStart),
    warnings: Array.isArray(safe.warnings) ? safe.warnings.filter(Boolean) : [],
  };
}

function InlineBookPanel({
  callId, ctx, slot, getAttemptKey, clearAttemptKey, onClose, onBooked,
}) {
  const [sendConfirm, setSendConfirm] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);
  const serviceLabel = ctx.service_type || ctx.service_interest;
  const slotScope = `${slot.date}-${slot.window_start}-${slot.technician_id || "any"}-${ctx.service_id || ""}`;

  const confirm = async () => {
    setSubmitting(true);
    setError(null);
    const idempotencyKey = getAttemptKey(slotScope);
    try {
      const res = await postLiveBook(callId, {
        date: slot.date,
        windowStart: slot.window_start,
        windowEnd: slot.window_end || null,
        technicianId: slot.technician_id || null,
        serviceId: ctx.service_id || null,
        serviceType: serviceLabel,
        expectedCustomerId: ctx.customer_id || null,
        expectedPropertyId: ctx.property_id || null,
        idempotencyKey,
        sendConfirmation: sendConfirm,
        sendConfirmationSms: sendConfirm,
      });
      if (!res.ok) {
        if (res.status < 500) clearAttemptKey(slotScope);
        setError(res.json?.error || `Booking failed (HTTP ${res.status})`);
        return;
      }
      clearAttemptKey(slotScope);
      onBooked(extractCommittedSlot(res.json, slot.date, slot.window_start));
    } catch {
      setError("Network error while booking slot.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="rounded-md border border-emerald-200 bg-emerald-50 p-3 text-13 text-zinc-900 space-y-2" data-testid="live-call-inline-book">
      <div className="font-medium">{`Confirm booking: ${serviceLabel} · ${slot.label}`}</div>
      {ctx.address && <div className="text-zinc-700">{`Property: ${ctx.address}`}</div>}
      <label className="flex items-center gap-2 text-12 text-zinc-800">
        <input type="checkbox" checked={sendConfirm} onChange={(e) => setSendConfirm(e.target.checked)} />
        <span>Send booking confirmation text & email</span>
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" onClick={confirm} disabled={submitting}>
          {submitting ? "Booking…" : "Confirm & Book"}
        </Button>
        <Button type="button" variant="secondary" size="sm" onClick={onClose} disabled={submitting}>
          Cancel
        </Button>
      </div>
      {error && <div className="text-12 text-red-700" data-testid="live-call-book-error">{error}</div>}
    </div>
  );
}

function FlexBookPanel({
  callId, ctx, getAttemptKey, clearAttemptKey, onClose, onBooked,
}) {
  const [rangePreset, setRangePreset] = useState("today_tomorrow");
  const [daypart, setDaypart] = useState("any");
  const [sendConfirm, setSendConfirm] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);
  const serviceLabel = ctx.service_type || ctx.service_interest;
  const flexScope = `flex-${rangePreset}-${daypart}-${ctx.service_id || ""}`;

  const submitFlex = async () => {
    setSubmitting(true);
    setError(null);
    const today = etDateOffset(0);
    const dateTo = rangePreset === "today" ? today : etDateOffset(rangePreset === "next_3_days" ? 2 : 1);
    const idempotencyKey = getAttemptKey(flexScope);
    try {
      const res = await postLiveBook(callId, {
        flexMode: true,
        dateFrom: today,
        dateTo,
        preferredTimeOfDay: daypart,
        serviceId: ctx.service_id || null,
        serviceType: serviceLabel,
        expectedCustomerId: ctx.customer_id || null,
        expectedPropertyId: ctx.property_id || null,
        idempotencyKey,
        sendConfirmation: sendConfirm,
        sendConfirmationSms: sendConfirm,
      });
      if (!res.ok) {
        if (res.status < 500) clearAttemptKey(flexScope);
        setError(res.json?.error || `Flex booking failed (HTTP ${res.status})`);
        return;
      }
      clearAttemptKey(flexScope);
      onBooked(extractCommittedSlot(res.json));
    } catch {
      setError("Network error during flex booking.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="rounded-md border border-sky-200 bg-sky-50 p-3 text-13 text-zinc-900 space-y-2" data-testid="live-call-flex-book">
      <div className="font-medium">{`Auto-dispatch best slot for ${serviceLabel}`}</div>
      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="Agreed date range"
          value={rangePreset}
          onChange={(e) => setRangePreset(e.target.value)}
          className="rounded border border-zinc-300 bg-white px-2 py-1 text-13"
        >
          <option value="today">Today only</option>
          <option value="today_tomorrow">Today or tomorrow</option>
          <option value="next_3_days">Next 3 days</option>
        </select>
        <select
          aria-label="Agreed time window"
          value={daypart}
          onChange={(e) => setDaypart(e.target.value)}
          className="rounded border border-zinc-300 bg-white px-2 py-1 text-13"
        >
          <option value="any">Anytime (8 AM–5 PM)</option>
          <option value="morning">Morning (8 AM–12 PM)</option>
          <option value="afternoon">Afternoon (12–5 PM)</option>
        </select>
      </div>
      <label className="flex items-center gap-2 text-12 text-zinc-800">
        <input type="checkbox" checked={sendConfirm} onChange={(e) => setSendConfirm(e.target.checked)} />
        <span>Send booking confirmation text & email</span>
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" onClick={submitFlex} disabled={submitting}>
          {submitting ? "Finding slot…" : "Find & Book Best Slot"}
        </Button>
        <Button type="button" variant="secondary" size="sm" onClick={onClose} disabled={submitting}>
          Cancel
        </Button>
      </div>
      {error && <div className="text-12 text-red-700" data-testid="live-call-book-error">{error}</div>}
    </div>
  );
}

function quoteSendBlockReason(preview) {
  if (preview?.blockReason) return preview.blockReason;
  if (preview?.uncertainAttempt) {
    return "A prior send may already have been delivered; open Draft Quote to check delivery records before sending again.";
  }
  return preview?.satellitePalmCount != null ? "Open Draft Quote to confirm palm count before sending." : null;
}

function ChannelMessagePreview({ preview, sendMethod }) {
  const showSms = (sendMethod === "sms" || sendMethod === "both") && preview?.messages?.sms;
  const showEmail = (sendMethod === "email" || sendMethod === "both") && preview?.messages?.email;
  const emailSubject = showEmail ? preview.messages.email.subject : null;
  const emailBody = showEmail && preview.messages.email.text
    ? String(preview.messages.email.text).trim().slice(0, 220)
    : null;
  return (
    <div className="space-y-1 text-12 text-zinc-700">
      {emailSubject && <div className="text-zinc-800">{`Subject: ${emailSubject}`}</div>}
      {emailBody && <div className="rounded bg-zinc-50 px-2 py-1 whitespace-pre-wrap">{emailBody}</div>}
      {showSms && <div className="rounded bg-zinc-50 px-2 py-1">{`SMS: ${preview.messages.sms}`}</div>}
    </div>
  );
}

function QuoteSendControls({ preview, sendMethod, onChangeMethod, onSend, sending }) {
  const blockReason = quoteSendBlockReason(preview);
  if (blockReason) return <div className="text-12 text-amber-800">{blockReason}</div>;
  const allowSms = !preview?.smsBlockReason;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <select
        aria-label="Quote delivery channel"
        value={sendMethod}
        onChange={(e) => onChangeMethod(e.target.value)}
        className="rounded border border-zinc-300 bg-white px-2 py-1 text-13"
      >
        {allowSms && <option value="both">Email & SMS</option>}
        <option value="email">Email only</option>
        {allowSms && <option value="sms">SMS only</option>}
      </select>
      <Button type="button" size="sm" onClick={onSend} disabled={sending}>
        {sending ? "Sending…" : "Send Quote Now"}
      </Button>
    </div>
  );
}

function makeAttemptKey(callId, estimateId) {
  const rand = typeof globalThis.crypto?.randomUUID === "function"
    ? globalThis.crypto.randomUUID().slice(0, 12)
    : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return `livecall-${String(callId).slice(0, 8)}-${String(estimateId).slice(0, 8)}-${rand}`;
}

function InlineQuotePanel({ callId, estimateId, preview, onClose, onSent }) {
  const [sendMethod, setSendMethod] = useState(preview?.smsBlockReason ? "email" : "both");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState(null);
  const attemptKeyRef = useRef(makeAttemptKey(callId, estimateId));
  useEffect(() => { attemptKeyRef.current = makeAttemptKey(callId, estimateId); }, [callId, estimateId]);

  const sendNow = async () => {
    setSending(true);
    setError(null);
    try {
      const groupVersions = preview?.groupVersions ? { groupVersions: preview.groupVersions } : {};
      const res = await postLiveEstimateSend(callId, estimateId, {
        sendMethod,
        idempotencyKey: attemptKeyRef.current,
        expectedEditVersion: preview?.editVersion,
        messageVersion: preview?.messageVersion,
        ...groupVersions,
      });
      if (!res.ok) setError(res.json?.error || `Send failed (HTTP ${res.status})`);
      else onSent(res.json);
    } catch {
      setError("Network error while sending quote.");
    } finally {
      setSending(false);
    }
  };

  const recipientLine = [preview?.customerEmail, preview?.customerPhone, preview?.address].filter(Boolean).join(" · ");
  return (
    <div className="rounded-md border border-zinc-300 bg-white p-3 text-13 text-zinc-900 space-y-2" data-testid="live-call-quote-preview-panel">
      <div className="font-medium">{`Quote Preview: ${preview?.customerName || "Customer"}`}</div>
      <div className="text-12 text-zinc-700">{recipientLine}</div>
      <ChannelMessagePreview preview={preview} sendMethod={sendMethod} />
      <QuoteSendControls preview={preview} sendMethod={sendMethod} onChangeMethod={setSendMethod} onSend={sendNow} sending={sending} />
      <Button type="button" variant="secondary" size="sm" onClick={onClose} disabled={sending}>
        Close
      </Button>
      {error && <div className="text-12 text-red-700" data-testid="live-call-quote-error">{error}</div>}
    </div>
  );
}

function quoteButtonLabel(openEst) {
  if (!openEst?.id) return "Create & Send Quote";
  return openEst.status === "draft" ? "Open Draft Quote" : "Open Quote";
}

function canBookInline(ctx, actionsEnabled) {
  return actionsEnabled && Boolean(
    ctx.customer_id && !ctx.property_ambiguous && !ctx.is_commercial && (ctx.service_id || ctx.service_type),
  );
}

function deriveQuickActionsState(call) {
  const openEst = resolveOpenEstimate(call);
  const copilot = Object(call && call.copilot);
  const ctx = Object(copilot.action_context);
  const actionsEnabled = copilot.actions_enabled === true;
  const canInlineBook = canBookInline(ctx, actionsEnabled);
  const canPreviewDraft = actionsEnabled && Boolean(openEst?.id && openEst.status === "draft");
  const slotOptions = Array.isArray(copilot.route_slot_options) ? copilot.route_slot_options.slice(0, 2) : [];
  const checklist = Array.isArray(copilot.checklist) ? copilot.checklist : [];
  const timeDone = checklist.some((item) => item?.key === "time_preference" && item.ok);
  return {
    openEst,
    quoteLabel: quoteButtonLabel(openEst),
    ctx,
    canInlineBook,
    canPreviewDraft,
    slotOptions,
    twoSlots: timeDone ? [] : pickTwoSlotLabels(call),
  };
}

function QuickActionsRow({
  call,
  state,
  quoteSent,
  quoteLoading,
  onOpenDraftPreview,
  onSelectSlot,
  onToggleFlex,
}) {
  const quoteLinkClass = state.canPreviewDraft
    ? BOOK_LINK_CLASS
    : "inline-flex items-center min-h-[44px] sm:min-h-0 rounded-md bg-zinc-900 px-3.5 py-2 sm:px-3 sm:py-1.5 text-14 sm:text-13 font-medium text-white no-underline hover:bg-zinc-800";
  return (
    <div className="flex flex-wrap items-center gap-2">
      {state.canPreviewDraft && !quoteSent && (
        <button
          type="button"
          onClick={onOpenDraftPreview}
          disabled={quoteLoading}
          className="inline-flex items-center min-h-[44px] sm:min-h-0 rounded-md bg-zinc-900 px-3.5 py-2 sm:px-3 sm:py-1.5 text-14 sm:text-13 font-medium text-white hover:bg-zinc-800 cursor-pointer"
          data-testid="live-call-inline-quote-preview"
        >
          {quoteLoading ? "Loading preview…" : "Preview & Send Draft"}
        </button>
      )}
      <a href={buildQuoteActionUrl(call)} target="_blank" rel="noopener noreferrer" className={quoteLinkClass}>
        {state.quoteLabel}
      </a>
      <SlotBookControls
        call={call}
        slotOptions={state.slotOptions}
        canInlineBook={state.canInlineBook}
        onSelectSlot={onSelectSlot}
      />
      {state.canInlineBook && (
        <>
          <button
            type="button"
            onClick={onToggleFlex}
            className={ACTION_BTN_CLASS}
            data-testid="live-call-flex-book-toggle"
          >
            Flex Book
          </button>
          {state.slotOptions.length > 0 && (
            <a href={buildBookActionUrl(call)} target="_blank" rel="noopener noreferrer" className={BOOK_LINK_CLASS}>
              Open Dispatch
            </a>
          )}
        </>
      )}
    </div>
  );
}

function draftStillEligibleForPreview(call, previewId) {
  if (!previewId) return false;
  const copilot = Object(call?.copilot);
  const ctx = Object(copilot.action_context);
  if (ctx.open_estimate_id === previewId) return ctx.open_estimate_status === "draft";
  const openList = Array.isArray(copilot.brief?.open_estimates) ? copilot.brief.open_estimates : [];
  return openList.some((e) => e?.id === previewId && e?.status === "draft");
}

function bookingTargetChanged(snapCtx, liveState) {
  if (!liveState.canInlineBook) return true;
  return snapCtx.customer_id !== liveState.ctx.customer_id
    || (snapCtx.property_id || null) !== (liveState.ctx.property_id || null)
    || (snapCtx.service_id || null) !== (liveState.ctx.service_id || null);
}

function QuickActionsBar({ call, onActionComplete }) {
  const [selectedBooking, setSelectedBooking] = useState(null);
  const [flexBooking, setFlexBooking] = useState(null);
  const [bookedInfo, setBookedInfo] = useState(null);
  const [quotePreview, setQuotePreview] = useState(null);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [quoteError, setQuoteError] = useState(null);
  const [quoteOutcome, setQuoteOutcome] = useState(null);
  const pendingAttemptKeysRef = useRef({});
  const state = deriveQuickActionsState(call);

  const getAttemptKey = useCallback((scope) => {
    const mapKey = `${call.id}:${scope}`;
    if (!pendingAttemptKeysRef.current[mapKey]) {
      pendingAttemptKeysRef.current[mapKey] = makeAttemptKey(call.id, scope);
    }
    return pendingAttemptKeysRef.current[mapKey];
  }, [call.id]);

  const clearAttemptKey = useCallback((scope) => {
    delete pendingAttemptKeysRef.current[`${call.id}:${scope}`];
  }, [call.id]);

  useEffect(() => {
    if (quotePreview && !draftStillEligibleForPreview(call, quotePreview.id)) {
      setQuotePreview(null);
    }
    if (selectedBooking && bookingTargetChanged(selectedBooking.ctx, state)) {
      setSelectedBooking(null);
    }
    if (flexBooking && bookingTargetChanged(flexBooking.ctx, state)) {
      setFlexBooking(null);
    }
  }, [call, quotePreview, selectedBooking, flexBooking, state]);

  const openDraftPreview = async () => {
    setQuoteLoading(true);
    setQuoteError(null);
    try {
      const res = await fetchLiveEstimatePreview(call.id, state.openEst.id);
      if (!res.ok) setQuoteError(res.json?.error || `Preview failed (HTTP ${res.status})`);
      else setQuotePreview({ ...res.json, id: res.json?.id || state.openEst.id });
    } catch {
      setQuoteError("Network error loading quote preview.");
    } finally {
      setQuoteLoading(false);
    }
  };

  const handleQuoteSent = (payload) => {
    const failed = Array.isArray(payload?.failedChannels) ? payload.failedChannels : [];
    const partial = Boolean(payload?.partialFailure || failed.length > 0);
    setQuotePreview(null);
    setQuoteOutcome({ partial, failed });
    onActionComplete?.();
  };

  return (
    <div className="mt-3 space-y-2" data-testid="live-call-quick-actions">
      <QuickActionsRow
        call={call}
        state={state}
        quoteSent={Boolean(quoteOutcome && !quoteOutcome.partial)}
        quoteLoading={quoteLoading}
        onOpenDraftPreview={openDraftPreview}
        onSelectSlot={(slot) => { setFlexBooking(null); setSelectedBooking({ slot, ctx: { ...state.ctx } }); }}
        onToggleFlex={() => { setSelectedBooking(null); setFlexBooking((prev) => (prev ? null : { ctx: { ...state.ctx } })); }}
      />
      {bookedInfo && (
        <div className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-13 text-emerald-900 space-y-1" data-testid="live-call-book-success">
          <div>{bookedInfo.date ? `Booked ${bookedInfo.date}${bookedInfo.windowStart ? ` at ${bookedInfo.windowStart}` : ""}` : "Appointment booked."}</div>
          {bookedInfo.warnings?.length > 0 && (
            <div className="text-12 text-amber-800">{bookedInfo.warnings.join(" · ")}</div>
          )}
        </div>
      )}
      {selectedBooking && (
        <InlineBookPanel
          callId={call.id}
          ctx={selectedBooking.ctx}
          slot={selectedBooking.slot}
          getAttemptKey={getAttemptKey}
          clearAttemptKey={clearAttemptKey}
          onClose={() => setSelectedBooking(null)}
          onBooked={(info) => { setSelectedBooking(null); setBookedInfo(info); onActionComplete?.(); }}
        />
      )}
      {flexBooking && (
        <FlexBookPanel
          callId={call.id}
          ctx={flexBooking.ctx}
          getAttemptKey={getAttemptKey}
          clearAttemptKey={clearAttemptKey}
          onClose={() => setFlexBooking(null)}
          onBooked={(info) => { setFlexBooking(null); setBookedInfo(info); onActionComplete?.(); }}
        />
      )}
      {quoteError && <div className="text-12 text-red-700" data-testid="live-call-quote-error">{quoteError}</div>}
      {quoteOutcome && !quoteOutcome.partial && (
        <div className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-13 text-emerald-900" data-testid="live-call-quote-sent">
          Draft quote sent.
        </div>
      )}
      {quoteOutcome?.partial && (
        <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-1.5 text-13 text-amber-900" data-testid="live-call-quote-partial">
          {`Quote partially sent (failed: ${quoteOutcome.failed.join(", ") || "one channel"}). Open Draft Quote to resend.`}
        </div>
      )}
      {quotePreview && (
        <InlineQuotePanel
          callId={call.id}
          estimateId={quotePreview.id}
          preview={quotePreview}
          onClose={() => setQuotePreview(null)}
          onSent={handleQuoteSent}
        />
      )}
      {state.twoSlots.length === 2 && (
        <div
          className="rounded-md border border-sky-200 bg-sky-50 px-3 py-1.5 text-13 text-sky-900"
          data-testid="live-call-two-time-prompt"
        >
          {`Offer 2 times: "Would ${state.twoSlots[0]} or ${state.twoSlots[1]} work better?"`}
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
    <div className="space-y-3 px-4 pt-4 pb-36 sm:pb-0" data-testid="live-call-panel">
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
          <LiveCallBookingSummary call={call} />
          <HoldControl call={call} now={now} lastPollOkAt={lastPollOkAt} onHoldRequested={refresh} />
          <QuickActionsBar call={call} onActionComplete={refresh} />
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
