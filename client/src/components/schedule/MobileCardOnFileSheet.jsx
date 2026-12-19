// Card on File tender — Square-style per IMG_3863 but with no Square
// branded copy. Full-screen sheet opened from MobilePaymentSheet's
// "Card on File" row. Loads the customer's saved Stripe payment methods,
// renders one row per card (brand badge + "VISA 9710") with an inline
// Charge button, and fires /admin/invoices/:id/charge-card on tap.

import useModalFocus from "../../hooks/useModalFocus";
import { ArrowLeft } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { getAdminUser } from "../../lib/adminAuth";
import { holdReloadWhileSending } from "../../lib/reloadHolds";
import { isBrowserOffline, offlineBlockMessage } from "../../lib/adminOfflineCore";
import { useCollectionHold } from "../../hooks/useCollectionHold";
import { CollectionHoldStatus } from "../admin/CollectionHoldNotice";
import {
  ActionFeedback,
  Button,
  Dialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

function brandStyle(brand) {
  const b = (brand || "").toLowerCase();
  if (b === "visa") return { bg: "#FFFFFF", fg: "#1A1F71", border: "#E5E5E5" };
  if (b === "mastercard")
    return { bg: "#FFFFFF", fg: "#EB001B", border: "#E5E5E5" };
  if (b === "amex" || b === "american express")
    return { bg: "#FFFFFF", fg: "#2E77BC", border: "#E5E5E5" };
  if (b === "discover")
    return { bg: "#FFFFFF", fg: "#F68121", border: "#E5E5E5" };
  return { bg: "#FFFFFF", fg: "#111111", border: "#E5E5E5" };
}

const isSavedCard = (c) => String(c?.method_type || "").toLowerCase() === "card";

function brandLabel(c) {
  const b = (c.brand || "Card").toString();
  return b.toUpperCase();
}

function cardTitle(c) {
  if (c.method_type === "ach") {
    return `${c.bank_name || "Bank"} ${c.last_four}`;
  }
  const brand = c.brand
    ? c.brand.charAt(0).toUpperCase() + c.brand.slice(1).toLowerCase()
    : "Card";
  return `${brand} ${c.last_four}`;
}

function formatUsd(amount) {
  return Number(amount || 0).toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
  });
}

// ADMIN-BUG-R47: the exact amount that will move — including the funding-
// aware card surcharge and any post-credit reduction — priced by the same
// /charge-card-quote endpoint CreateProjectModal already uses. The sheet
// shows this line and binds its total into the charge as expectedTotal so
// the server refuses if the invoice moved since it was priced. It stays
// ONE tap (quote, show, charge — no confirm step between): whether to add
// an explicit confirm is the open owner decision F0348 in
// docs/design/DECISIONS.md, deliberately not taken here.
function quoteAmountLabel(quote) {
  if (!quote) return null;
  const total = formatUsd(quote.total);
  if (quote.coveredByCredit) {
    return `Account credit covers the invoice — card charge ${total}`;
  }
  const surcharge = Number(quote.surcharge || 0);
  if (surcharge > 0) {
    return `${formatUsd(quote.base)} + ${formatUsd(surcharge)} card fee = ${total}`;
  }
  return `Total charge ${total}`;
}

function LegacyCardLoadState({ loading, readError, cardsCount, onRetry }) {
  if (loading) {
    return (
      <div className="text-ink-secondary text-center" style={{ fontSize: 14, padding: "20px 0" }}>
        Loading cards…
      </div>
    );
  }
  if (readError) {
    return (
      <div role="alert" className="text-center" style={{ fontSize: 14, padding: "24px 0" }}>
        <div className="text-alert-fg">{readError}</div>
        <button
          type="button"
          onClick={onRetry}
          className="mt-3 rounded-full bg-zinc-900 text-white font-medium u-focus-ring"
          style={{ padding: "10px 20px", fontSize: 14 }}
        >
          Retry
        </button>
      </div>
    );
  }
  if (cardsCount === 0) {
    return (
      <div className="text-ink-secondary text-center" style={{ fontSize: 14, padding: "24px 0" }}>
        No cards on file for this customer.
      </div>
    );
  }
  return null;
}

export default function MobileCardOnFileSheet({
  desktopVisible = false,
  stackedOverSheet = false,
  presentation = "legacy",
  service,
  invoiceId,
  customerId,
  customerName,
  onClose,
  onChargeSuccess,
}) {
  const migrated = presentation === "admin";
  const chargingRef = useRef(false);
  const [cards, setCards] = useState([]);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState("");
  const [readAttempt, setReadAttempt] = useState(0);
  const [chargingId, setChargingId] = useState(null);
  const [error, setError] = useState(null);
  const [chargeBlocked, setChargeBlocked] = useState(false);
  // Per-card quoted amount (base/surcharge/total from /charge-card-quote),
  // shown next to the card and bound into the charge as expectedTotal.
  const [quotes, setQuotes] = useState({});
  // Set on unmount — handleCharge's continuation checks this after every
  // await so a sheet closed/unmounted mid-quote (Back is disabled while
  // charging, but this is the backstop for any other removal path) never
  // fires the actual /charge-card POST from a closed sheet. Reset on
  // (re)mount, not just declared false at init: React 18 StrictMode's dev
  // double-invoke mounts, cleans up (setting this true), then mounts again
  // for the SAME component instance — without resetting here, every
  // charge on that second, genuinely-live mount would see a stale `true`
  // and abort right after quoting.
  const abortedRef = useRef(false);
  useEffect(() => {
    abortedRef.current = false;
    return () => {
      abortedRef.current = true;
    };
  }, []);

  const resolvedCustomerId = customerId || service?.customerId || service?.customer_id;
  const resolvedName =
    customerName || service?.customerName || service?.customer_name || "Customer";

  // B10: charge-card goes past a collections dispute hold, so the hold (or a
  // failed check) shows beside the Charge buttons. Admin-only read: the route
  // itself is requireAdmin, so anyone else never reaches a charge.
  const collectionHold = useCollectionHold(
    resolvedCustomerId,
    getAdminUser()?.role === "admin",
  );

  // The hold is UNKNOWN while the read is loading or failed: the Charge
  // buttons stay disabled (no confirm step is added — owner decision F0348 —
  // so the only safe one-tap charge is one made with the hold state known).
  // A non-admin never reads the hold (status "idle") and never reaches an
  // override charge (the route is requireAdmin), so they are not locked out.
  const holdUnknown =
    collectionHold.status === "loading" || collectionHold.status === "error";

  useEffect(() => {
    if (!resolvedCustomerId) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setReadError("");
    fetch(`${API_BASE}/admin/customers/${resolvedCustomerId}/cards`, {
      headers: {
        Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      },
    })
      .then((r) =>
        r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)),
      )
      .then((d) => {
        // A technician charges saved cards only (owner 2026-11-04, D4 A:
        // card only at the visit); the server refuses a bank account too.
        const list = Array.isArray(d.cards) ? d.cards : [];
        if (!cancelled) setCards(getAdminUser()?.role === "admin" ? list : list.filter(isSavedCard));
      })
      .catch(() => {
        if (!cancelled) {
          setCards([]);
          setReadError("Could not load saved payment methods.");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [resolvedCustomerId, readAttempt]);

  async function handleCharge(card) {
    if (chargingRef.current || chargingId || chargeBlocked || holdUnknown) return;
    if (isBrowserOffline()) {
      setError(offlineBlockMessage("charge"));
      return;
    }
    chargingRef.current = true;
    setChargingId(card.id);
    setError(null);
    try {
      await holdReloadWhileSending("card-on-file-charge", async () => {
        // ADMIN-BUG-R47: quote first — the exact base / card-fee / total that
        // will move, including any post-credit reduction — then bind that
        // total into the charge as expectedTotal so the server's changed-
        // amount guard actually engages (stripe.js chargeInvoiceWithSavedCard)
        // if the invoice moved since this quote was priced. Same contract
        // CreateProjectModal already uses against these two endpoints.
        const quoteResponse = await fetch(
          `${API_BASE}/admin/invoices/${invoiceId}/charge-card-quote`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
            },
            body: JSON.stringify({ paymentMethodId: card.id }),
          },
        );
        const quoteData = await quoteResponse.json().catch(() => ({}));
        if (!quoteResponse.ok) {
          throw new Error(quoteData.error || "Could not price this charge");
        }
        // The sheet closed (Back, or some other unmount) while the quote was
        // in flight — stop here. Nothing has moved money yet; do not fire
        // the charge-card POST from a closed sheet, and there is no live
        // component left to receive the quote into state.
        if (abortedRef.current) return;
        const quote = quoteData.quote || {};
        // Fail closed (pre-push fallback audit P1): a 200 with no usable
        // total would otherwise post the charge with expectedTotal undefined
        // — JSON.stringify drops the field and the server's changed-amount
        // guard never engages, so money would move on an unbound, unshown
        // figure. Refuse before anything moves. Strict: the server quotes
        // total as a number (stripe.js quoteInvoiceSavedCardCharge), and
        // Number(null) / Number("") coerce to 0, which would slip a null
        // expectedTotal past the server's `!= null` guard.
        if (typeof quote.total !== "number" || !Number.isFinite(quote.total)) {
          throw new Error("Could not price this charge — no total was quoted");
        }
        setQuotes((prev) => ({ ...prev, [card.id]: quote }));

        const r = await fetch(
          `${API_BASE}/admin/invoices/${invoiceId}/charge-card`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
            },
            body: JSON.stringify({
              paymentMethodId: card.id,
              expectedTotal: quote.total,
            }),
          },
        );
        const d = await r.json().catch(() => ({}));
        // The charge already happened (or is in flight) by this point. If the
        // sheet was removed while the POST was in flight, skip only THIS
        // component's state — the parent must still learn the outcome
        // (pre-push fallback audit P1): a collected charge it never hears
        // about is a refresh it never does and an invitation to charge
        // again; a terminal orphan/ambiguous/in-progress outcome is already
        // raised server-side as an operator alert, so it is logged here
        // rather than lost silently.
        if (abortedRef.current) {
          if (r.ok) {
            onChargeSuccess?.(d);
          } else if (d.orphan === true || d.ambiguous === true || d.in_progress === true) {
            console.error(
              `[MobileCardOnFileSheet] charge-card on invoice ${invoiceId} returned a terminal outcome after the sheet closed: ${d.error || "see server alert"} — do not charge again; the server alert carries the reconciliation`,
            );
          }
          return;
        }
        if (!r.ok) {
          const terminal =
            d.orphan === true || d.ambiguous === true || d.in_progress === true;
          const failure = new Error(d.error || "Charge failed");
          failure.terminal = terminal;
          throw failure;
        }
        onChargeSuccess?.(d);
        onClose?.();
      });
    } catch (e) {
      if (abortedRef.current) return;
      setError(e.message || "Charge failed");
      if (e.terminal) {
        // The charge either succeeded upstream or may have succeeded. Keep every
        // button disabled so a field retry cannot collect the invoice twice.
        setChargeBlocked(true);
      } else {
        chargingRef.current = false;
        setChargingId(null);
      }
    }
  }

  const chargePending = chargingId !== null && !chargeBlocked;
  const dialogRef = useModalFocus(!migrated, () => { if (!chargePending) onClose?.(); });
  if (migrated) {
    return (
      <Dialog
        open
        onClose={chargePending ? undefined : onClose}
        layer={400}
      >
        <DialogHeader>
          <DialogTitle>Charge card on file</DialogTitle>
          <div className="mt-2 text-ui-body text-ink-secondary break-words">
            {resolvedName}
          </div>
        </DialogHeader>
        <DialogBody className="space-y-4 text-ui-body u-nums">
          <CollectionHoldStatus hold={collectionHold} variant="charge" />
          {loading ? (
            <ActionFeedback>Loading cards…</ActionFeedback>
          ) : readError ? (
            <ActionFeedback
              error
              onRetry={() => setReadAttempt((attempt) => attempt + 1)}
            >
              {readError}
            </ActionFeedback>
          ) : cards.length === 0 ? (
            <ActionFeedback>No cards on file for this customer.</ActionFeedback>
          ) : (
            <div className="space-y-3">
              {cards.map((card) => (
                <div
                  key={card.id}
                  className="flex flex-wrap items-center justify-between gap-3 border-b border-hairline border-zinc-200 pb-3"
                >
                  <div className="min-w-0">
                    <span className="font-medium break-words block">
                      {cardTitle(card)}
                    </span>
                    {quotes[card.id] && (
                      <span className="block text-ui-caption text-ink-secondary">
                        {quoteAmountLabel(quotes[card.id])}
                      </span>
                    )}
                  </div>
                  <Button
                    variant="secondary"
                    onClick={() => handleCharge(card)}
                    disabled={
                      chargeBlocked || chargingId !== null || holdUnknown
                    }
                    loading={!chargeBlocked && chargingId === card.id}
                    aria-label={
                      chargeBlocked
                        ? `Do not retry ${cardTitle(card)}`
                        : `Charge ${cardTitle(card)}`
                    }
                  >
                    {chargeBlocked ? "Do not retry" : "Charge"}
                  </Button>
                </div>
              ))}
            </div>
          )}
          {error && <ActionFeedback error>{error}</ActionFeedback>}
        </DialogBody>
        <DialogFooter>
          <Button
            variant="secondary"
            onClick={onClose}
            disabled={chargePending}
          >
            Back
          </Button>
        </DialogFooter>
      </Dialog>
    );
  }

  return (
    <div
      ref={dialogRef} role="dialog" aria-modal="true" aria-label="Charge card on file"
      className={`fixed inset-0 ${stackedOverSheet ? "z-[1025]" : "z-[115]"} bg-white overflow-y-auto ${desktopVisible ? "" : "md:hidden"}`}
    >
      {/* Header — back button left, customer name centered. */}
      <div
        className="sticky top-0 bg-white flex items-center px-3 border-b border-hairline border-zinc-200"
        style={{
          height: "calc(64px + env(safe-area-inset-top, 0px))",
          paddingTop: "env(safe-area-inset-top, 0px)",
        }}
      >
        <button
          type="button"
          onClick={onClose}
          disabled={chargePending}
          aria-label="Back"
          className="flex items-center justify-center h-11 w-11 rounded-full u-focus-ring text-zinc-900 disabled:opacity-40"
          style={{ background: "#F4F4F5" }}
        >
          <ArrowLeft size={20} strokeWidth={2} />
        </button>
        <div
          className="flex-1 text-center font-medium text-zinc-900"
          style={{ fontSize: 18 }}
        >
          {resolvedName}
        </div>
        <div className="w-11" />
      </div>

      <div className="px-4 pt-6 pb-10 mx-auto" style={{ maxWidth: 560 }}>
        <CollectionHoldStatus hold={collectionHold} variant="charge" />
        <LegacyCardLoadState
          loading={loading}
          readError={readError}
          cardsCount={cards.length}
          onRetry={() => setReadAttempt((n) => n + 1)}
        />
        {!loading &&
          cards.map((c) => {
            const style = brandStyle(c.brand);
            const isCharging = chargingId === c.id;
            const anotherCharging =
              chargeBlocked ||
              holdUnknown ||
              (chargingId && chargingId !== c.id);
            return (
              <div
                key={c.id}
                className="flex items-center justify-between"
                style={{
                  padding: "12px 0",
                  borderBottom: "1px solid transparent",
                }}
              >
                <div className="flex items-center gap-3 min-w-0">
                  <span
                    aria-hidden
                    className="inline-flex items-center justify-center"
                    style={{
                      width: 52,
                      height: 34,
                      borderRadius: 6,
                      background: style.bg,
                      border: `1px solid ${style.border}`,
                      color: style.fg,
                      fontSize: 11,
                      fontWeight: 500,
                      letterSpacing: 0.3,
                      flexShrink: 0,
                    }}
                  >
                    {brandLabel(c)}
                  </span>
                  <div className="min-w-0">
                    <span
                      className="font-medium text-zinc-900 truncate block"
                      style={{ fontSize: 18 }}
                    >
                      {cardTitle(c)}
                    </span>
                    {quotes[c.id] && (
                      // Codex round-2 P2: this used to `truncate` (single
                      // line, ellipsized) — on a narrow screen the total at
                      // the END of the string (base + fee = TOTAL) was the
                      // part that got cut off, hiding the one number that
                      // matters most. Let it wrap instead so the total is
                      // always fully visible.
                      <span
                        className="text-ink-secondary block whitespace-normal break-words"
                        // 14px: the repo's readable-text floor (Codex
                        // round-3 P2) — this is the exact amount that
                        // will move, read by field staff on a phone.
                        style={{ fontSize: 14 }}
                      >
                        {quoteAmountLabel(quotes[c.id])}
                      </span>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => handleCharge(c)}
                  disabled={isCharging || anotherCharging}
                  className="u-focus-ring"
                  style={{
                    padding: "12px 24px",
                    fontSize: 16,
                    fontWeight: 500,
                    borderRadius: 999,
                    background:
                      isCharging || anotherCharging ? "#E5E5E5" : "#111111",
                    color:
                      isCharging || anotherCharging ? "#A3A3A3" : "#FFFFFF",
                    border: "none",
                    flexShrink: 0,
                  }}
                >
                  {chargeBlocked
                    ? "Do not retry"
                    : isCharging
                      ? "Charging…"
                      : "Charge"}
                </button>
              </div>
            );
          })}
        {error && (
          <div
            role="alert"
            className="text-alert-fg"
            style={{ fontSize: 13, marginTop: 12, textAlign: "center" }}
          >
            {error}
          </div>
        )}
      </div>
    </div>
  );
}
