// admin-ui-standard: v1
// Small modal for recording that a visit was paid in advance (cash, Zelle,
// phone CC, etc.). On submit → POST /admin/schedule/:id/prepaid. Once set,
// the completion handler will skip auto-invoicing and send a "thanks for
// your payment" SMS instead of a pay-link SMS.

import { useRef, useState } from 'react';
import { Button, Checkbox, Dialog, DialogHeader, DialogTitle, DialogBody, DialogFooter, Field, Input, UiSurface } from '../ui';
import { useFeatureFlag } from '../../hooks/useFeatureFlag';
import { holdReloadWhileSending } from '../../lib/reloadHolds';
import { requestReason } from '../../lib/requestReason';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

function adminFetch(path, options = {}) {
  return fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${localStorage.getItem('waves_admin_token')}`,
      ...(options.headers || {}),
    },
  }).then(async (r) => {
    if (!r.ok) {
      const text = await r.text().catch(() => '');
      let msg = '';
      if (text) {
        try {
          const parsed = JSON.parse(text);
          msg = parsed?.error || parsed?.message || text;
        } catch {
          msg = text;
        }
      }
      throw new Error(requestReason(msg, r.status, options.method));
    }
    return r.json();
  });
}

// The Schedule's selected-pill blue (waves-pill-selected), which does not reach into a dialog.
const PICKED = '!bg-[var(--waves-ice)] !border-[var(--waves-ice-border)] !text-[var(--waves-ocean)]';

const METHODS = [
  { value: 'cash', label: 'Cash' },
  { value: 'zelle', label: 'Zelle' },
  { value: 'venmo', label: 'Venmo' },
  { value: 'paypal', label: 'PayPal' },
  { value: 'check', label: 'Check' },
  { value: 'card_over_phone', label: 'Card (over phone)' },
  { value: 'other', label: 'Other' },
];

function serviceDisplayName(service) {
  return service?.serviceTypeDisplay || service?.serviceType || 'Service';
}

// True when this appointment is part of a recurring family — either it's a
// template parent (`isRecurring`) or a spawned child (`recurringParentId`).
// The "Apply to entire series" toggle only shows up in those cases; one-off
// visits don't have anything to fan out to.
function serviceIsPartOfSeries(service) {
  return !!(service?.isRecurring || service?.recurringParentId || service?.recurring_parent_id);
}

function patternLabel(pattern) {
  if (!pattern) return 'recurring plan';
  const p = String(pattern).toLowerCase();
  if (p === 'monthly') return 'monthly plan';
  if (p === 'quarterly') return 'quarterly plan';
  if (p === 'biweekly' || p === 'bi-weekly') return 'bi-weekly plan';
  if (p === 'weekly') return 'weekly plan';
  if (p === 'annual' || p === 'yearly') return 'annual plan';
  if (p === 'lawn_rounds_9') return 'lawn rounds (9 a year) plan';
  return `${p} plan`;
}

// Friendly copy for when a prepayment was recorded but no receipt was sent. The
// prepayment always saves; this only explains why the optional receipt didn't go.
const RECEIPT_REASON_TEXT = {
  disabled: 'Receipt sending isn’t enabled yet — the prepayment was still recorded.',
  series_unsupported:
    'For a whole plan, receipts go out with each visit rather than as one — the prepayment was recorded.',
  no_chargeable_amount:
    'This visit has no price set, so there was nothing to receipt — the prepayment was recorded.',
  not_paid_in_full:
    'The amount received doesn’t cover this visit in full, so no receipt was sent — the prepayment was recorded.',
  payer_billed:
    'This visit is billed to a third-party payer, so no homeowner receipt was sent — the prepayment was recorded.',
  payment_in_flight:
    'The prepayment was recorded, but a card payment is already in progress for this visit, so no receipt was sent. Resolve the card payment to avoid a double charge.',
  payment_session_unverifiable:
    'The prepayment was recorded, but an open card payment for this visit couldn’t be verified, so no receipt was sent. Try again in a moment.',
  payment_session_changed:
    'The prepayment was recorded, but a new card payment session started for this visit, so no receipt was sent. Try again.',
  not_collectible:
    'This visit’s invoice can’t be marked paid right now, so no receipt was sent — the prepayment was recorded.',
  // Codex pre-push P2 (round 3): resolveScheduledServiceCharge's
  // sibling-coverage refusals (admin-schedule.js) — the prepayment always
  // saves first, so these tell the operator what to do next rather than
  // leave them on the generic fallback below.
  sibling_invoice_needs_review:
    'The prepayment was recorded, but this visit’s combined-trip invoice needs a human look before a receipt goes out — reconcile it from Customer 360, then resend the receipt.',
  sibling_lookup_failed:
    'The prepayment was recorded, but we couldn’t confirm whether this visit’s combined-trip invoice already covers it, so no receipt was sent yet — refresh and try again in a moment.',
  // Round-8 P1 (owner decision — narrow + fail closed): a DEFINITIVE
  // 'covered' verdict now refuses the mint too, so this visit never gets
  // its own invoice/receipt at all — collect on the combined trip invoice
  // instead.
  sibling_invoice_covered:
    'The prepayment was recorded, but this visit is billed on the combined trip invoice — collect there, not here.',
  // Codex pre-push P1 (round 13): an unpriced per_application visit bills
  // its acceptance fee at completion, not here — resolveScheduledServiceCharge
  // refuses this mint outright (never an extras-only invoice that would
  // strand the fee) so no receipt/invoice exists for this visit yet.
  // Codex r14 P2: never promise a receipt "once the visit completes" —
  // when the recorded prepayment covers the fee, completion's prepaidCovered
  // path (complete-scheduled-service.js shouldAutoInvoiceCompletion)
  // suppresses the invoice entirely, so nothing is ever minted or sent.
  per_application_fee_at_completion:
    'The prepayment was recorded, but this visit bills its application fee at completion and has no invoice yet, so no receipt was sent. If the prepayment covers that fee, completion records it without a receipt — send one by hand if the customer needs it.',
  send_failed:
    'The prepayment was recorded, but the receipt couldn’t be sent just now. You can resend it from the invoice.',
  error: 'The prepayment was recorded, but the receipt couldn’t be sent just now.',
};
export function receiptReasonText(receipt) {
  const base = RECEIPT_REASON_TEXT[receipt?.reason]
    || 'The prepayment was recorded, but no receipt was sent.';
  if (receipt?.reason === 'not_paid_in_full' && receipt?.balance != null) {
    return `${base} Balance remaining: $${Number(receipt.balance).toFixed(2)}.`;
  }
  return base;
}

// Default visit count used to seed the plan-total field when the operator
// opens the modal on a recurring child. The server fans the input across the
// ACTUAL sibling count when it saves — this is just a best-guess pre-fill.
const DEFAULT_SERIES_VISIT_GUESS = 4;

export default function MarkPrepaidModal({ service, onClose, onSaved }) {
  const isSeries = serviceIsPartOfSeries(service);
  // True when we're editing an existing prepayment (operator tapped "Edit" on
  // the green banner) rather than recording a fresh one. The modal becomes a
  // round-trip view of the saved state instead of overwriting it with
  // estimatedPrice/cash defaults on first save.
  const existingPerVisit = service?.prepaidAmount != null && Number(service.prepaidAmount) > 0
    ? Number(service.prepaidAmount)
    : null;
  const existingSeriesTotal = service?.prepaidSeriesContext?.seriesTotal != null
    && service?.prepaidSeriesContext?.totalCoveredVisits > 1
    ? Number(service.prepaidSeriesContext.seriesTotal)
    : null;
  const isExistingSeries = existingSeriesTotal != null;
  const isExistingPrepayment = existingPerVisit != null;

  // applyToSeries default: keep an existing series prepayment in series mode;
  // an existing single-visit prepayment stays single-visit; otherwise fall
  // back to the recurring-family heuristic from #1059.
  const [applyToSeries, setApplyToSeries] = useState(
    isExistingSeries ? true : isExistingPrepayment ? false : isSeries,
  );

  // Amount default: editing a recorded prepayment prefills the saved figure
  // (series total when applicable so the operator sees the dollars they
  // actually collected, not a recomputed per-visit slice).
  const [amount, setAmount] = useState(() => {
    if (isExistingSeries) return String(existingSeriesTotal);
    if (isExistingPrepayment) return String(existingPerVisit);
    const p = Number(service?.estimatedPrice);
    if (!Number.isFinite(p) || p <= 0) return '';
    return String(isSeries ? p * DEFAULT_SERIES_VISIT_GUESS : p);
  });
  const [method, setMethod] = useState(() => service?.prepaidMethod || 'cash');
  const [note, setNote] = useState(() => service?.prepaidNote || '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const savingRef = useRef(false);

  // Optional "email a paid receipt" — single visit only, gated behind the
  // prepaid-receipt flag (fails closed). Default on; hidden in series mode.
  const receiptFlag = useFeatureFlag('prepaid-receipt');
  const [emailReceipt, setEmailReceipt] = useState(true);
  const [receiptNote, setReceiptNote] = useState(null);
  const [savedWithNote, setSavedWithNote] = useState(false);

  // When the operator flips between "this visit" and "the whole plan" we
  // re-seed the amount field so they don't have to clear it manually — single
  // visit pre-fills the per-visit price, series pre-fills the same default
  // best-guess as the initial render. They can always override.
  function toggleApplyToSeries(next) {
    setApplyToSeries(next);
    const perVisit = Number(service?.estimatedPrice || 0);
    if (!Number.isFinite(perVisit) || perVisit <= 0) return;
    setAmount(next ? String(perVisit * DEFAULT_SERIES_VISIT_GUESS) : String(perVisit));
  }

  const amt = parseFloat(amount);
  const previewVisits = applyToSeries ? DEFAULT_SERIES_VISIT_GUESS : 1; // best-guess; server fans to actual count
  const previewPerVisit = Number.isFinite(amt) && previewVisits > 0
    ? Math.round((amt / previewVisits) * 100) / 100
    : 0;

  const wantsReceipt = receiptFlag && !applyToSeries && emailReceipt;

  // Once the prepayment has saved (even if the optional receipt couldn't send),
  // ANY dismiss — backdrop, ×, or Done — must refresh the parent, or the schedule
  // keeps showing the stale pre-save visit. Before a save, dismiss just closes,
  // unless a save request is currently in flight.
  const dismiss = () => {
    if (saving || savingRef.current) return;
    if (savedWithNote) onSaved?.();
    else onClose?.();
  };

  async function handleSave() {
    if (savingRef.current || saving) return;
    if (!Number.isFinite(amt) || amt < 0) {
      setError('Enter a valid amount');
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setError(null);
    setReceiptNote(null);
    await holdReloadWhileSending('mark-prepaid', async () => {
      try {
        const result = await adminFetch(`/admin/schedule/${service.id}/prepaid`, {
          method: 'POST',
          body: JSON.stringify({
            amount: amt,
            method,
            note: note.trim() || null,
            applyToSeries: applyToSeries || undefined,
            emailReceipt: wantsReceipt || undefined,
          }),
        });
        // The prepayment saved. If a receipt was requested but didn't go out,
        // keep the modal open to explain why; dismissing still refreshes the list.
        if (wantsReceipt && result?.receipt && !result.receipt.sent) {
          setReceiptNote(receiptReasonText(result.receipt));
          setSavedWithNote(true);
          savingRef.current = false;
          setSaving(false);
          return;
        }
        savingRef.current = false;
        setSaving(false);
        onSaved?.();
      } catch (e) {
        setError(e.message || 'Failed to save');
        savingRef.current = false;
        setSaving(false);
      }
    });
  }

  return (
    <UiSurface density="touch">
      <Dialog open onClose={dismiss} layer={1200}>
        <DialogHeader onClose={dismiss} closeDisabled={saving}>
          <DialogTitle>{isExistingPrepayment ? 'Edit prepayment' : 'Mark prepaid'}</DialogTitle>
          <div className="text-14 text-ink-secondary">{service.customerName} — {serviceDisplayName(service)}</div>
        </DialogHeader>
        <DialogBody className="flex-1 grid content-start gap-4">
          {isSeries && (
            <Checkbox
              id="prepaid-series"
              checked={applyToSeries}
              onChange={(e) => toggleApplyToSeries(e.target.checked)}
              label={`Apply to entire ${patternLabel(service?.recurringPattern || service?.recurring_pattern)}`}
            />
          )}
          <Field label={applyToSeries ? 'Total received for the plan ($)' : 'Amount received ($)'}>
            <Input
              type="number"
              inputMode="decimal"
              step="0.01"
              min="0"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
          </Field>
          {applyToSeries && previewPerVisit > 0 && (
            <div className="-mt-2 text-14 text-ink-secondary">
              About ${previewPerVisit.toFixed(2)} a visit if {previewVisits} are left
            </div>
          )}
          <div role="group" aria-labelledby="prepaid-method" className="ui-field">
            <span id="prepaid-method" className="ui-label">Method</span>
            <div className="flex flex-wrap gap-2">
              {METHODS.map((m) => (
                <Button
                  key={m.value}
                  variant="row"
                  aria-pressed={method === m.value}
                  onClick={() => setMethod(m.value)}
                  className={method === m.value ? PICKED : undefined}
                >
                  {m.label}
                </Button>
              ))}
            </div>
          </div>
          <Field label="Note">
            <Input value={note} onChange={(e) => setNote(e.target.value)} />
          </Field>
          {receiptFlag && !applyToSeries && (
            <Checkbox
              id="prepaid-receipt"
              checked={emailReceipt}
              onChange={(e) => setEmailReceipt(e.target.checked)}
              label="Email and text a receipt if this covers the visit"
            />
          )}
        </DialogBody>
        <DialogFooter className="flex-col items-stretch">
          {receiptNote && <div role="status" className="text-14 text-ink-primary">{receiptNote}</div>}
          {error && <div role="alert" className="text-14 text-alert-fg">{error}</div>}
          <Button onClick={savedWithNote ? dismiss : handleSave} loading={saving} className="w-full">
            {saving ? 'Saving…' : savedWithNote ? 'Done' : 'Save'}
          </Button>
        </DialogFooter>
      </Dialog>
    </UiSurface>
  );
}
