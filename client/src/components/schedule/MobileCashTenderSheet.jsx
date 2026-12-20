// admin-ui-standard: v1
// Cash tender with numpad — Square-style per IMG_3862. The amount field
// defaults to the invoice total via placeholder; numpad taps build a
// cents-based amount that overrides on submit. Tender fires the existing
// /admin/invoices/:id/record-payment endpoint with method='cash'. Checkout
// mints the invoice before this sheet opens, so cash needs to settle that
// invoice instead of writing only a scheduled-service prepaid marker.

import { useAdminPortalShellClass } from '../tech/fieldPortal';
import { Button } from '../ui/Button';
import useModalFocus from '../../hooks/useModalFocus';
import { ArrowLeft, Delete } from 'lucide-react';
import { useRef, useState } from 'react';
import { holdReloadWhileSending } from '../../lib/reloadHolds';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

function fmt(cents) {
  const d = cents / 100;
  return `$${d.toFixed(2)}`;
}

export default function MobileCashTenderSheet({
  desktopVisible = false,
  stackedOverSheet = false,
  invoiceId,
  amount,           // invoice total (dollars)
  onClose,
  onRecorded,
}) {
  // Entered amount in cents — 0 means "use placeholder (invoice total)".
  const [entered, setEntered] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const savingRef = useRef(false);
  // Set when the server recorded the payment but sent no receipt ({ receipt: { manual: true } }: a part-paid invoice, whose
  // receipt would name the whole bill). The sheet then says so and closes on Done. It does not ask for a resend: the Invoices
  // page receipt names the whole bill too.
  const [recorded, setRecorded] = useState(null);
  const finish = () => { onRecorded?.(recorded); onClose?.(); };
  const back = recorded ? finish : onClose;
  const shellClass = useAdminPortalShellClass();
  const dialogRef = useModalFocus(true, () => { if (!saving) back?.(); });

  const placeholderText = `$${Number(amount || 0).toFixed(2)}`;

  function pressDigit(s) {
    setEntered((prev) => {
      // Append digit(s) — shift left one decimal per digit and clamp at 9
      // digits of cents ($9,999,999.99) for both single digits and '00'.
      let next = prev;
      for (const ch of String(s)) {
        const candidate = next * 10 + Number(ch);
        if (candidate > 999_999_999) return prev;
        next = candidate;
      }
      return next;
    });
  }

  function pressBackspace() {
    setEntered((prev) => Math.floor(prev / 10));
  }

  async function handleTender() {
    if (savingRef.current || saving) return;
    const submitAmount = entered > 0 ? entered / 100 : Number(amount || 0);
    if (!Number.isFinite(submitAmount) || submitAmount <= 0) {
      setError('Enter an amount');
      return;
    }
    if (!invoiceId) {
      setError('Missing invoice id');
      return;
    }
    if (Math.round(submitAmount * 100) !== Math.round(Number(amount || 0) * 100)) {
      setError('Cash payment must match the invoice total');
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setError(null);
    await holdReloadWhileSending('cash-tender', async () => {
      try {
        const r = await fetch(`${API_BASE}/admin/invoices/${invoiceId}/record-payment`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${localStorage.getItem('waves_admin_token')}`,
          },
          // checkoutTender + totalSeen: with GATE_CHECKOUT_TENDER_RECEIPT on, the server queues the receipt and records
          // exactly the amount this sheet showed (a balance that moved since is refused). Gate off, sendReceipt: false
          // stands, as before.
          body: JSON.stringify({ method: 'cash', note: null, sendReceipt: false, checkoutTender: true, totalSeen: Number(amount || 0) }),
        });
        if (!r.ok) {
          const d = await r.json().catch(() => ({}));
          throw new Error(d.error || 'Failed to record payment');
        }
        const data = await r.json();
        const payload = { amount: submitAmount, method: 'cash', invoice: data.invoice };
        if (data.receipt?.manual) {
          setRecorded(payload);
          savingRef.current = false;
          setSaving(false);
          return;
        }
        savingRef.current = false;
        setSaving(false);
        onRecorded?.(payload);
        onClose?.();
      } catch (e) {
        setError(e.message || 'Failed to record payment');
        savingRef.current = false;
        setSaving(false);
      }
    });
  }

  const displayValue = entered > 0 ? fmt(entered) : '';

  return (
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="Cash payment"
      className={`${shellClass} fixed inset-0 ${stackedOverSheet ? 'z-[1025]' : 'z-[115]'} bg-white overflow-y-auto overscroll-contain ${desktopVisible ? '' : 'md:hidden'}`}>
      <div
        className="flex items-center px-3 border-b border-hairline border-zinc-200"
        style={{ height: 'calc(56px + env(safe-area-inset-top, 0px))', paddingTop: 'env(safe-area-inset-top, 0px)' }}
      >
        <Button density="touch" variant="ghost" className="w-12 !px-0"
          onClick={back}
          disabled={saving} aria-label="Back"
        >
          <ArrowLeft size={22} strokeWidth={2} />
        </Button>
        <div className="flex-1 text-center font-medium text-zinc-900" style={{ fontSize: 16 }}>
          {placeholderText} Cash
        </div>
        <div className="w-12" />
      </div>

      {/* Amount + Tender card */}
      <div className="mx-auto max-w-[560px] px-4 pt-4">
        <div
          className="border border-hairline border-zinc-200 rounded-sm"
          style={{
            padding: '16px 18px',
            minHeight: 56,
            display: 'flex',
            alignItems: 'center',
          }}
        >
          {displayValue ? (
            <span className="u-nums text-zinc-900" style={{ fontSize: 22, fontWeight: 500 }}>
              {displayValue}
            </span>
          ) : (
            <span className="u-nums text-ink-tertiary" style={{ fontSize: 22, fontWeight: 500 }}>
              {placeholderText}
            </span>
          )}
        </div>
        <Button density="touch" className="mt-4 w-full !min-h-12"
          onClick={recorded ? finish : handleTender}
          disabled={saving}
        >
          {recorded ? 'Done' : saving ? 'Recording…' : 'Tender'}
        </Button>
        {recorded && (
          <div role="status" className="mt-3 rounded-lg bg-surface-hover px-3 py-3 text-center text-16 text-ink-primary break-words">
            Payment recorded. No receipt went out for this payment.
          </div>
        )}
        {error && (
          <div role="alert" className="mt-3 text-center text-14 text-alert-fg break-words">
            {error}
          </div>
        )}
      </div>

      <fieldset
        disabled={saving || !!recorded}
        className="mx-auto grid w-full min-w-0 border-0 max-w-[560px] grid-cols-3 gap-2 px-4 pt-4 pb-[calc(140px+env(safe-area-inset-bottom,0px))] disabled:opacity-50"
      >
        {['1','2','3','4','5','6','7','8','9','00','0'].map((d) => (
          <Button key={d} density="touch" variant="ghost" className="!min-h-12 !text-[22px] u-nums" onClick={() => pressDigit(d)}>
            {d}
          </Button>
        ))}
        <Button density="touch" variant="ghost" onClick={pressBackspace} aria-label="Backspace">
          <Delete size={22} strokeWidth={1.75} />
        </Button>
      </fieldset>
    </div>
  );
}
