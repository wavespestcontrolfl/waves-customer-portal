// Cash tender with numpad — Square-style per IMG_3862. The amount field
// defaults to the invoice total via placeholder; numpad taps build a
// cents-based amount that overrides on submit. Tender fires the existing
// /admin/invoices/:id/record-payment endpoint with method='cash'. Checkout
// mints the invoice before this sheet opens, so cash needs to settle that
// invoice instead of writing only a scheduled-service prepaid marker.

import { buttonStyles } from '../ui/Button';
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
      className={`ui-dialog visit-sheet fixed inset-0 ${stackedOverSheet ? 'z-[1025]' : 'z-[115]'} bg-white flex flex-col overflow-y-auto ${desktopVisible ? '' : 'md:hidden'}`}>
      <div
        className="shrink-0 flex items-center px-3 border-b border-hairline border-zinc-200"
        style={{ height: 'calc(56px + env(safe-area-inset-top, 0px))', paddingTop: 'env(safe-area-inset-top, 0px)' }}
      >
        <button
          type="button"
          onClick={back}
          disabled={saving} aria-label="Back"
          className="flex items-center justify-center h-11 w-11 u-focus-ring text-zinc-900"
        >
          <ArrowLeft size={22} strokeWidth={2} />
        </button>
        <div className="flex-1 text-center font-medium text-zinc-900" style={{ fontSize: 16 }}>
          {placeholderText} Cash
        </div>
        <div className="w-11" />
      </div>

      {/* Amount + Tender card */}
      <div className="px-4 pt-4" style={{ maxWidth: 560, width: '100%', alignSelf: 'center' }}>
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
        <button
          type="button"
          onClick={recorded ? finish : handleTender}
          disabled={saving}
          className={buttonStyles({ density: 'comfortable', className: 'w-full' })}
          style={{
            marginTop: 12,
            padding: '14px 24px',
            fontSize: 18,
            fontWeight: 500,
          }}
        >
          {recorded ? 'Done' : saving ? 'Recording…' : 'Tender'}
        </button>
        {recorded && (
          <div className="text-zinc-900" style={{ fontSize: 15, marginTop: 12, textAlign: 'center' }}>
            Payment recorded. No receipt went out for this payment.
          </div>
        )}
        {error && (
          <div className="text-alert-fg" style={{ fontSize: 14, marginTop: 10, textAlign: 'center' }}>
            {error}
          </div>
        )}
      </div>

      {/* Numpad */}
      <fieldset disabled={saving || !!recorded}
        className="mx-auto mt-5 grid w-full max-w-[560px] grid-cols-3 gap-2 px-4"
        style={{ paddingBottom: 'calc(140px + env(safe-area-inset-bottom, 0px))' }}
      >
        {['1','2','3','4','5','6','7','8','9'].map((d) => (
          <button
            key={d}
            type="button"
            onClick={() => pressDigit(d)}
            className="u-focus-ring"
            style={keyStyle}
          >
            {d}
          </button>
        ))}
        <button
          type="button"
          onClick={() => pressDigit('00')}
          className="u-focus-ring"
          style={{ ...keyStyle, background: 'var(--surface-active, ButtonFace)' }}
        >
          00
        </button>
        <button
          type="button"
          onClick={() => pressDigit('0')}
          className="u-focus-ring"
          style={keyStyle}
        >
          0
        </button>
        <button
          type="button"
          onClick={pressBackspace}
          aria-label="Backspace"
          className="u-focus-ring flex items-center justify-center"
          style={{ ...keyStyle, background: 'var(--surface-active, ButtonFace)' }}
        >
          <Delete size={22} strokeWidth={1.75} />
        </button>
      </fieldset>
    </div>
  );
}

const keyStyle = {
  height: 56,
  fontSize: 24,
  fontWeight: 500,
  color: 'var(--text-primary, ButtonText)',
  background: 'var(--surface-page, ButtonFace)',
  border: '1px solid var(--border-default, ButtonBorder)',
  borderRadius: 10,
  cursor: 'pointer',
};
