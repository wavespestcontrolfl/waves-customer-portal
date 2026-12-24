// admin-ui-standard: v1
/**
 * PendingActionsCard — operator confirmation for Intelligence Bar writes
 * (issue #1568).
 *
 * Renders the pendingActions array from a /query response and posts the
 * operator's decision to /confirm-action or /cancel-action. The pending
 * action id is the confirmation credential: it lives ONLY in this
 * component's props/state. Never write it into conversationHistory, a
 * prompt, or anything else that reaches the model.
 *
 * A "choose the product" card (contract.product_choices, owner 2026-10-07)
 * lists the server's shortlist; the operator picks one and the server makes a
 * normal card for it. An expired stock card offers "Show again", which asks
 * the server to propose the same action afresh. Both render the new card right
 * below the old one; neither ever writes anything by itself.
 *
 * All approval hosts use the same controls and follow the active staff theme.
 */
import { Button } from "../ui/Button";
import { NO_ANSWER, PlainCard, countdownLabel, showsPlain } from "./PlainActionCard";
import { useEffect, useRef, useState } from "react";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

function adminFetch(path, options = {}) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
    ...options,
  }).then(async (r) => {
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error || body.message || `HTTP ${r.status}`);
    return body;
  });
}

function paramLines(params) {
  return Object.entries(params || {})
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => [k, typeof v === "object" ? JSON.stringify(v) : String(v)]);
}

// W0B authorization contract presentation. Tier mirrors the write-gate
// taxonomy (yellow = one Confirm, red = owner + exact-effect). Kinds group
// the effect lines; colors are deliberately restrained — red is reserved
// for the red tier and irreversible/contact flags, never decoration.
const TIER_LABEL = { yellow: "Confirm to run", red: "Owner confirm — exact effects", green: "Read" };
const KIND_LABEL = { operational: "Operations", customer: "Customer record", billing: "Billing", comms: "Messages" };
const KIND_ORDER = ["comms", "billing", "customer", "operational"];
const RECEIPT_STATES = { completed: 'confirmed', partially_completed: 'partial', provider_accepted: 'accepted',
  failed: 'failed', blocked: 'failed', canceled: 'cancelled', expired: 'expired', awaiting_approval: undefined, outcome_unknown: 'unknown' };

function receiptState(receipt) {
  const outcome = receipt.outcome || (receipt.success === true ? 'completed' : receipt.success === false ? 'failed' : 'outcome_unknown');
  return Object.hasOwn(RECEIPT_STATES, outcome) ? RECEIPT_STATES[outcome] : 'unknown';
}

// Codex #4715 r3 P1: a `result.message` (e.g. the churn billing wind-down
// receipt) is a plain success note, not a problem — it must not render with
// the same alert styling as a genuine `warning`/`error`. Neutral ONLY when
// nothing ahead of `message` in the priority chain (body-level warning,
// result.warning, result.error) is present; any of those wins and stays red.
// Codex #4715 r4 P2: that presence check alone missed a receipt that marks
// itself failed WITHOUT a warning/error string — e.g. `{ blocked: true,
// message: 'Duplicate request' }` (schedule-tools.js and others return
// exactly this shape). receiptState's own verdict is the single source of
// truth for success/failure (RECEIPT_STATES maps outcome 'blocked'/'failed'
// to 'failed'), so `state` is REQUIRED here — reused from the caller's
// already-computed receiptState(...) call, never re-derived — and only a
// successful/completed receipt ('confirmed') can use the neutral token.
function receiptMessage(body, state, fallbackError) {
  const direct = body.warning || body.result?.warning || body.result?.error || body.result?.message;
  if (direct) return direct;
  if (state === undefined && body.outcome === "awaiting_approval") return fallbackError || null;
  if (state === "unknown") return "The outcome is not established. Check status before taking further action.";
  if (state === "failed") return NO_ANSWER;
  return null;
}

function detailIsNeutral(body, state) {
  return state === 'confirmed'
    && !(body?.warning || body?.result?.warning || body?.result?.error) && Boolean(body?.result?.message);
}

// The server's shortlist on a "choose the product" card, or null.
function productChoicesOf(action) {
  const choices = action.contract?.product_choices;
  return Array.isArray(choices) ? choices : null;
}

function groupEffects(effects) {
  const groups = new Map();
  for (const e of effects || []) {
    if (!groups.has(e.kind)) groups.set(e.kind, []);
    groups.get(e.kind).push(e);
  }
  return KIND_ORDER.filter((k) => groups.has(k)).map((k) => [k, groups.get(k)]);
}

function ContractView({ contract, showApproval = true }) {
  if (!contract) return null;
  const red = contract.tier === "red";
  const tierClass = `inline-block px-2 py-0.5 rounded-sm text-[14px] font-medium border ${
    red ? "border-alert-fg text-alert-fg" : "border-zinc-400 text-zinc-700"
  }`;
  return (
    <div className="mb-2.5">
      {showApproval && <div className="flex items-center gap-2 mb-1.5 flex-wrap">
        <span className={tierClass}>{TIER_LABEL[contract.tier] || contract.tier}</span>
        {contract.irreversible && (
          <span className="text-[14px] text-alert-fg font-medium">
            Cannot be undone
          </span>
        )}
        {contract.notifies_customer && (
          <span className="text-[14px] text-zinc-700 font-medium">
            Contacts the customer
          </span>
        )}
      </div>}
      {groupEffects(contract.effects).map(([kind, items]) => (
        <div key={kind} className="mb-1.5">
          <div className="text-[14px] text-zinc-500 uppercase tracking-wide">
            {KIND_LABEL[kind] || kind}
          </div>
          {items.map((e, i) => (
            <div key={`${kind}-${i}`} className="text-[14px] text-zinc-800 break-words">
              • {e.label}
            </div>
          ))}
        </div>
      ))}
      {Array.isArray(contract.more_effects) && contract.more_effects.length > 0 && (
        // Complete text of every capped/overflow line — nothing the operator
        // approves is hidden; the summary above is just the short form.
        <details className="mt-1">
          <summary className="text-[14px] text-zinc-700 cursor-pointer underline">
            Show more ({contract.more_effects.length} full detail{contract.more_effects.length > 1 ? "s" : ""})
          </summary>
          {contract.more_effects.map((e, i) => (
            <div key={`more-${i}`} className="text-[14px] text-zinc-800 break-words mt-1">
              • {e.label}
            </div>
          ))}
        </details>
      )}
    </div>
  );
}

// Stock cards (an adjust_stock card or its product picker) can be shown again.
const SHOW_AGAIN_TOOLS = new Set(["adjust_stock"]);

// An expired card that was never decided. A stock card can be proposed afresh
// by the server (Show again). A task's card is proposed afresh by continuing
// its task, so it points at the task's Continue action. Every other card
// keeps the earlier rule: ask again. `waiting`: a spoken request still waiting
// (VoiceWaiting), where every card can be shown again or dropped.
function ExpiredControls({ tool, reshowing, onShowAgain, onDrop, inTask, waiting }) {
  if (!waiting && (inTask || !SHOW_AGAIN_TOOLS.has(tool))) {
    return (
      <div className="text-[14px] font-medium text-zinc-500">
        {inTask
          ? "Expired — this proposal is no longer confirmable. Continue the request to get a fresh card."
          : "Expired — this proposal is no longer confirmable. Ask again to re-propose it."}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <div className="text-[14px] font-medium text-zinc-500">
        {waiting ? "This card ended. Show it again to get a new one." : "Expired — this proposal is no longer confirmable."}
      </div>
      <div className="flex items-center gap-2">
        <Button variant="primary" density="comfortable"
          type="button"
          disabled={reshowing}
          onClick={onShowAgain}
        >
          {reshowing ? "Showing again…" : "Show again"}
        </Button>
        {/* Far from Show again, so a thumb does not drop a request by mistake. */}
        {waiting && <Button variant="ghost" density="comfortable" type="button" className="ml-auto" disabled={reshowing} onClick={onDrop}>Drop it</Button>}
      </div>
    </div>
  );
}

// One shortlist row: name, size, on hand before -> after; an unfit product
// shows why and cannot be picked.
function ProductChoiceRow({ actionId, choice, picked, busy, onPick }) {
  const onHand = choice.on_hand == null ? "not counted yet" : `${choice.on_hand} ${choice.unit || ""}`.trimEnd();
  const after = choice.stock_after == null ? null : `${choice.stock_after} ${choice.unit || ""}`.trimEnd();
  return (
    <label
      className={`flex items-start gap-2 min-h-11 py-1.5 text-[14px] ${choice.selectable ? "text-zinc-900 cursor-pointer" : "text-zinc-500"}`}>
      <input
        type="radio"
        name={`product-choice-${actionId}`}
        value={choice.product_id}
        disabled={!choice.selectable || busy}
        checked={picked === choice.product_id}
        onChange={() => onPick(choice.product_id)}
        className="mt-0.5 h-[18px] w-[18px] accent-[var(--waves-ocean)]"
      />
      <span>
        <span className="font-medium">{choice.name}</span>
        {choice.container_size ? ` · ${choice.container_size}` : ""}
        {` · on hand ${onHand}`}
        {choice.selectable && after ? ` → ${after}` : ""}
        {!choice.selectable && choice.reason ? ` · ${choice.reason}` : ""}
      </span>
    </label>
  );
}

// A "choose the product" card (owner 2026-10-07): the server's shortlist, a
// pick, and "Use this product". Nothing is written here; the server answers
// with a normal card for the picked product.
function ProductPickerControls({ actionId, choices, picked, busy, status, remaining, onPick, onChoose, onCancel }) {
  return (
    <div className="flex flex-col gap-2">
      {remaining !== null && (
        <div className="text-[14px] text-zinc-500">
          {countdownLabel(remaining)}
        </div>
      )}
      <fieldset className="border-0 m-0 p-0 flex flex-col gap-1">
        <legend className="text-[14px] text-zinc-900 mb-1">
          Which product?
        </legend>
        {choices.map((choice) => (
          <ProductChoiceRow key={choice.product_id} actionId={actionId} choice={choice} picked={picked} busy={busy} onPick={onPick} />
        ))}
      </fieldset>
      <PickerButtons picked={picked} busy={busy} status={status} onChoose={onChoose} onCancel={onCancel} />
    </div>
  );
}

// "Use this product" (enabled once a product is picked) and Cancel.
function PickerButtons({ picked, busy, status, onChoose, onCancel }) {
  return (
    <div className="flex flex-wrap gap-2">
      <Button variant="primary" density="comfortable"
        type="button"
        disabled={busy || !picked}
        onClick={onChoose}
      >
        {status === "choosing" ? "Choosing…" : "Use this product"}
      </Button>
      <Button variant="ghost" density="comfortable"
        type="button"
        disabled={busy}
        onClick={onCancel}
      >
        {status === "cancelling" ? "Cancelling…" : "Cancel"}
      </Button>
    </div>
  );
}

export default function PendingActionsCard({ actions, onResolved, inTask = false, waiting = false }) {
  // status per action id: undefined | 'confirming' | 'confirmed' | 'cancelling' | 'cancelled' | 'failed'
  const [statusById, setStatusById] = useState({});
  const [errorById, setErrorById] = useState({});
  // Codex #4715 r3 P1: parallel to errorById — whether the detail text
  // currently stored for an action is a plain success message (neutral
  // styling) rather than a warning/error (stays red).
  const [neutralById, setNeutralById] = useState({});
  const [receiptById, setReceiptById] = useState({});
  const inFlightRef = useRef(new Set());
  // The product picked on a "choose the product" card, per card id.
  const [pickedById, setPickedById] = useState({});
  // Expired cards whose Show again request is in flight.
  const [reshowingById, setReshowingById] = useState({});
  // Cards the server made from this list (a chosen product, Show again):
  // { afterId, action }, rendered right after the card they came from.
  const [followUps, setFollowUps] = useState([]);

  // Preserve existing card outcomes and expiry across clarification turns. Countdown
  // deadlines anchor on RECEIPT TIME + the server-computed expiresInMs, so a
  // skewed device clock can't stale the card early or keep Confirm alive
  // past the server's TTL; raw expiresAt is only the fallback for older
  // server responses that don't send the duration.
  const [deadlineById, setDeadlineById] = useState({});
  useEffect(() => {
    const received = Date.now();
    setDeadlineById((previous) => {
      const deadlines = { ...previous };
      for (const a of actions || []) {
        if (deadlines[a.id] !== undefined) continue;
        if (typeof a.expiresInMs === "number") {
          deadlines[a.id] = (a.receivedAt ?? received) + a.expiresInMs;
        } else if (a.expiresAt) {
          const at = new Date(a.expiresAt).getTime();
          if (Number.isFinite(at)) deadlines[a.id] = at;
        }
      }
      return deadlines;
    });
  }, [actions]);

  // Tick for the expiry countdown — the server enforces the card's TTL (10 or
  // 60 minutes by tool; the deadline comes from expiresInMs) on the claim, so
  // an un-refreshed card must go visibly stale instead of offering a Confirm
  // that can only 409.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!actions || actions.length === 0) return undefined;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [actions]);

  if (!actions || actions.length === 0) return null;

  const msLeft = (action) => (
    deadlineById[action.id] != null ? deadlineById[action.id] - now : null
  );

  const setStatus = (id, status, error, neutral = false) => {
    setStatusById((prev) => ({ ...prev, [id]: status }));
    setErrorById((prev) => ({ ...prev, [id]: error || null }));
    setNeutralById((prev) => ({ ...prev, [id]: neutral }));
  };

  const showReceipt = (action, body, fallbackError = null) => {
    const state = receiptState(body);
    setReceiptById(previous => ({ ...previous, [action.id]: body }));
    setStatus(action.id, state, receiptMessage(body, state, fallbackError), detailIsNeutral(body, state));
    return state;
  };

  // decision: the operator's original choice when this reconciles a dropped
  // confirm/cancel response, so hosts still run their post-confirm work off
  // the durable receipt; a manual status check reports "status".
  const checkStatus = async (action, decision = "status", fallbackError = null) => {
    try {
      const receipt = await adminFetch(`/admin/intelligence-bar/actions/${encodeURIComponent(action.id)}`);
      showReceipt(action, receipt, fallbackError);
      if (receipt.outcome !== "awaiting_approval") onResolved?.(action, decision, receipt);
    } catch {
      setStatus(action.id, "unknown", "Status is unavailable. This does not mean the action was canceled or failed.");
    }
  };

  const decide = async (action, decision) => {
    if (inFlightRef.current.has(action.id)) return;
    inFlightRef.current.add(action.id);
    const inFlight = decision === "confirm" ? "confirming" : "cancelling";
    const done = decision === "confirm" ? "confirmed" : "cancelled";
    setStatus(action.id, inFlight);
    try {
      const path = decision === "confirm" ? "/admin/intelligence-bar/confirm-action" : "/admin/intelligence-bar/cancel-action";
      // Exact-effect confirm (W0B): echo the contract hash this card rendered
      // so the server can only commit the effect set the operator saw.
      const body = await adminFetch(path, {
        method: "POST",
        body: JSON.stringify({
          pending_action_id: action.id,
          ...(decision === "confirm" && action.contract_hash ? { contract_hash: action.contract_hash } : {}),
        }),
      });
      if (decision === "confirm") showReceipt(action, body);
      else if (body.cancelled === true) setStatus(action.id, done);
      else {
        await checkStatus(action, decision);
        return;
      }
      if (onResolved) onResolved(action, decision, body);
    } catch (err) {
      // A dropped response can follow a successful commit. Read the durable
      // receipt; never resubmit a send/order/payment on a network error.
      // If the action is still awaiting approval (pre-claim 409/429/403/400),
      // surface the server error message while keeping the card actionable.
      await checkStatus(action, decision, err?.message || null);
    } finally {
      inFlightRef.current.delete(action.id);
    }
  };

  // A new card from the server, placed under the card it came from. Its
  // countdown anchors on receipt time, like every other card.
  const addFollowUp = (source, next) => {
    if (!next?.id) return;
    const received = Date.now();
    setFollowUps((previous) => (previous.some((f) => f.action.id === next.id) ? previous
      : [...previous, { afterId: source.id, action: { ...next, receivedAt: received } }]));
    if (typeof next.expiresInMs === "number") {
      setDeadlineById((previous) => ({ ...previous, [next.id]: received + next.expiresInMs }));
    }
  };

  // Product picker: the server accepts only an id it listed on this card,
  // then answers with a new card for that product (nothing is written yet).
  const chooseProduct = async (action) => {
    const productId = pickedById[action.id];
    if (!productId || inFlightRef.current.has(action.id)) return;
    inFlightRef.current.add(action.id);
    setStatus(action.id, "choosing");
    try {
      // A lost response may follow a choice the server already made: the same
      // request is replayable and answers with the card that choice made, so a
      // network failure is retried once.
      let body;
      for (let attempt = 0; !body; attempt += 1) {
        try {
          body = await adminFetch("/admin/intelligence-bar/choose-product", {
            method: "POST",
            body: JSON.stringify({
              pending_action_id: action.id,
              product_id: productId,
              ...(action.contract_hash ? { contract_hash: action.contract_hash } : {}),
            }),
          });
        } catch (err) {
          if (!(err instanceof TypeError) || attempt > 0) throw err;
        }
      }
      setStatus(action.id, "chosen");
      addFollowUp(action, body.pendingAction);
    } catch (err) {
      setStatus(action.id, undefined, err.message || "The product could not be chosen. Ask again for a fresh card.");
    } finally {
      inFlightRef.current.delete(action.id);
    }
  };

  // Show again: the server proposes the same action afresh (new numbers, new
  // card) or answers with the refusal a fresh request would get.
  const showAgain = async (action) => {
    if (inFlightRef.current.has(action.id)) return;
    inFlightRef.current.add(action.id);
    setReshowingById((previous) => ({ ...previous, [action.id]: true }));
    try {
      const body = await adminFetch("/admin/intelligence-bar/show-again", {
        method: "POST",
        body: JSON.stringify({ pending_action_id: action.id }),
      });
      setStatus(action.id, "reshown");
      addFollowUp(action, body.pendingAction);
    } catch (err) {
      setStatus(action.id, "expired", err.message || "This card could not be shown again. Ask again instead.");
    } finally {
      inFlightRef.current.delete(action.id);
      setReshowingById((previous) => ({ ...previous, [action.id]: false }));
    }
  };

  // A refreshed host list can also carry a follow-up card: its entry is the
  // authoritative one (a receipt from another tab), shown once, under its source.
  const hostById = new Map(actions.map((a) => [a.id, a]));
  const withFollowUps = (action) => [action,
    ...followUps.filter((f) => f.afterId === action.id).flatMap((f) => withFollowUps(hostById.get(f.action.id) || f.action))];
  const seen = new Set();
  const shown = actions.flatMap(withFollowUps).filter((a) => !seen.has(a.id) && seen.add(a.id));

  const statusLabel = {
    confirming: "Confirming…",
    cancelling: "Cancelling…",
    confirmed: "✓ Done",
    accepted: "Accepted by provider",
    partial: "Partially completed",
    unknown: "Outcome unknown",
    cancelled: "Cancelled",
    chosen: "Product chosen. Confirm the new card below.",
    reshown: "Shown again below.",
  };

  return (
    <div className="mt-2 mb-3 flex flex-col gap-2">
      {shown.map((action, cardIndex) => {
        const status = statusById[action.id] || action.resolvedStatus || (action.receipt ? receiptState(action.receipt) : undefined);
        const receiptBody = receiptById[action.id] || action.receipt;
        const receiptResult = receiptBody?.result;
        const savedReceipt = status === 'confirmed' && receiptResult?.verification?.persisted === true ? receiptResult.receipt : null;
        const detail = errorById[action.id] || action.resolvedWarning || receiptResult?.warning || receiptResult?.error || receiptResult?.message
          || (status === 'unknown' ? 'The outcome is not established. Check status before taking further action.' : null);
        // Codex #4715 r3 P1: prefer the neutral flag showReceipt stored
        // alongside errorById (same body, same tick); an action resolved
        // via props (resolvedStatus/resolvedWarning/action.receipt) never
        // ran showReceipt this session, so recompute from the stored body —
        // a resolvedWarning always wins and is never neutral.
        const detailNeutral = errorById[action.id] != null
          ? Boolean(neutralById[action.id])
          : !action.resolvedWarning && detailIsNeutral(receiptBody, status);
        const settled = ["confirmed", "cancelled", "failed", "accepted", "partial", "unknown", "chosen", "reshown"].includes(status);
        const busy = ["confirming", "cancelling", "choosing"].includes(status);
        const remaining = msLeft(action);
        const expired = status === 'expired'
          || (!settled && !busy && remaining !== null && remaining <= 0);
        // The server's shortlist; only a selectable product can be picked.
        const choices = productChoicesOf(action);
        const picked = pickedById[action.id];
        // A card minted as preview-only before the switches' commit path
        // deployed is never confirmable (the server refuses it too).
        const previewOnly = action.contract?.preview_only === true;
        // Several cards in one answer: each card says which
        // one it is, and its buttons are described by that title (their names stay Confirm and Cancel). One card reads as before.
        const several = shown.length > 1;
        const titleId = `pending-card-title-${action.id}`;
        if (!expired && showsPlain(action.contract, status)) {
          return (
            <PlainCard key={action.id} plain={action.contract.plain} status={status} detail={detail} receipt={savedReceipt} titleId={titleId}
              remaining={remaining} number={cardIndex + 1} total={shown.length}
              details={<ContractView contract={action.contract} showApproval={!settled} />}
              onConfirm={() => decide(action, "confirm")} onCancel={() => decide(action, "cancel")} onCheck={() => checkStatus(action)} />
          );
        }

        return (
          <div
            key={action.id}
            className={`border rounded-xl px-3.5 py-3 bg-white ${
              status === "confirmed" ? "border-zinc-400" : status === "failed" ? "border-alert-fg" : "border-zinc-300"
            }`}
          >
            <div
              id={several ? titleId : undefined}
              className="text-[14px] text-zinc-900 font-medium mb-1.5"
            >
              {expired ? "Expired proposal: " : settled ? "Action result: " : previewOnly ? "Preview only: " : several ? `Awaiting your confirmation (card ${cardIndex + 1} of ${shown.length}): ` : "Awaiting your confirmation: "}{action.contract?.action_label || action.tool}
            </div>

            {settled || expired ? <details className="mb-2 text-14">
              <summary className="min-h-11 cursor-pointer pt-2">Action details</summary>
              <ContractView contract={action.contract} showApproval={false} />
            </details> : <ContractView contract={action.contract} />}

            {action.summary && !action.contract && (
              <div className="text-[14px] text-zinc-700 mb-2 break-words">
                {action.summary}
              </div>
            )}

            {/* With a contract, the effect list IS the param disclosure —
                the raw param lines stay only for legacy payloads. */}
            {!action.contract && (
            <div className="text-[14px] text-zinc-500 mb-2.5">
              {paramLines(action.params).map(([k, v]) => (
                <div key={k} className="break-words">
                  <span className="text-zinc-700">{k}:</span> {v}
                </div>
              ))}
            </div>
            )}

            {detail && (
              <div
                className={`text-[14px] mb-2 ${detailNeutral ? "text-zinc-700" : "text-alert-fg"}`}
              >
                {detail}
              </div>
            )}

            {savedReceipt?.summary && <div className={'text-[14px] text-zinc-700 mb-2'}>
              {savedReceipt.summary}
            </div>}
            {savedReceipt?.href?.startsWith('/admin/') && <a href={savedReceipt.href}
              className={'inline-flex items-center min-h-11 text-[14px] underline text-zinc-900'}>
              Open saved record
            </a>}

            {status === "unknown" && (
              <Button variant="primary" density="comfortable" type="button" onClick={() => checkStatus(action)}>
                Check status
              </Button>
            )}

            {expired ? (
              <ExpiredControls tool={action.tool} inTask={inTask} reshowing={reshowingById[action.id] === true} waiting={waiting} onShowAgain={() => showAgain(action)} onDrop={() => decide(action, "cancel")} />
            ) : !settled && choices ? (
              <ProductPickerControls actionId={action.id} choices={choices} picked={picked} busy={busy} status={status}
                remaining={remaining}
                onPick={(productId) => setPickedById((previous) => ({ ...previous, [action.id]: productId }))}
                onChoose={() => chooseProduct(action)} onCancel={() => decide(action, "cancel")} />
            ) : !settled ? (
              <div className="flex flex-col gap-2">
                {remaining !== null && (
                  <div className="text-[14px] text-zinc-500">
                    {countdownLabel(remaining)}
                  </div>
                )}
                {previewOnly && (
                  <div className="text-[14px] text-zinc-700">
                    This card was made as a preview only and can&apos;t be applied. Ask again for a fresh card.
                  </div>
                )}
              <div className="flex flex-wrap gap-2">
                {!previewOnly && <Button variant="primary" density="comfortable"
                  type="button"
                  disabled={busy}
                  aria-describedby={several ? titleId : undefined}
                  onClick={() => decide(action, "confirm")}
                >
                  {status === "confirming" ? statusLabel.confirming : "Confirm"}
                </Button>}
                <Button variant="ghost" density="comfortable"
                  type="button"
                  disabled={busy}
                  aria-describedby={several ? titleId : undefined}
                  onClick={() => decide(action, "cancel")}
                >
                  {status === "cancelling" ? statusLabel.cancelling : "Cancel"}
                </Button>
              </div>
              </div>
            ) : (
              <div
                className={`text-[14px] font-medium ${
                  status === "confirmed" ? "text-zinc-900" : status === "failed" ? "text-alert-fg" : "text-zinc-500"
                }`}
              >
                {status === "failed" ? "Failed" : savedReceipt?.label || statusLabel[status]}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
