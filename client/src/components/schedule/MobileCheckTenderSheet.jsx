// Check tender — Square-style per IMG_3864. Amount is for tracking only;
// no actual processing happens (the customer hands over a physical check).
// Fires /admin/invoices/:id/record-payment with method='check'. Checkout
// mints the invoice before this sheet opens, so the check payment must mark
// that invoice paid for AR and completion-SMS branching.

import { buttonStyles } from '../ui/Button';
import useModalFocus from '../../hooks/useModalFocus';
import { ArrowLeft } from 'lucide-react';
import { useRef, useState } from 'react';
import { holdReloadWhileSending } from '../../lib/reloadHolds';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

export default function MobileCheckTenderSheet({
  desktopVisible = false,
  stackedOverSheet = false,
  invoiceId,
  amount,           // invoice total (dollars)
  onClose,
  onRecorded,
}) {
  const [note, setNote] = useState('');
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

  const amountText = `$${Number(amount || 0).toFixed(2)}`;

  async function handleRecord() {
    if (savingRef.current || saving) return;
    if (!invoiceId) {
      setError('Missing invoice id');
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setError(null);
    await holdReloadWhileSending('check-tender', async () => {
      try {
        const r = await fetch(`${API_BASE}/admin/invoices/${invoiceId}/record-payment`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${localStorage.getItem('waves_admin_token')}`,
          },
          body: JSON.stringify({
            method: 'check',
            note: note.trim() || null,
            reference: note.trim() || null,
            sendReceipt: false,
            // With GATE_CHECKOUT_TENDER_RECEIPT on, the server queues the receipt and records exactly the amount this
            // sheet showed (a balance that moved since is refused). Gate off, sendReceipt: false stands, as before.
            checkoutTender: true,
            totalSeen: Number(amount || 0),
          }),
        });
        if (!r.ok) {
          const d = await r.json().catch(() => ({}));
          throw new Error(d.error || 'Failed to record payment');
        }
        const data = await r.json();
        const payload = { amount: Number(amount || 0), method: 'check', note, invoice: data.invoice };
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

  return (
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="Check payment"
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
          {amountText} Check
        </div>
        <div className="w-11" />
      </div>

      <div className="px-5 pt-6 pb-[calc(140px+env(safe-area-inset-bottom,0px))]" style={{ maxWidth: 560, width: '100%', alignSelf: 'center' }}>
        <p
          className="text-center text-ink-secondary"
          style={{ fontSize: 15, lineHeight: 1.4, marginBottom: 20 }}
        >
          Amount entered is for tracking purposes only. You will not receive a deposit for this transaction.
        </p>

        <input
          type="text" disabled={saving || !!recorded}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Optional Note"
          className="w-full border border-hairline border-zinc-200 rounded-sm text-zinc-900 outline-none"
          style={{ padding: '16px 18px', fontSize: 16 }}
        />

        <button
          type="button"
          onClick={recorded ? finish : handleRecord}
          disabled={saving}
          className={buttonStyles({ density: 'comfortable', className: 'w-full' })}
          style={{
            marginTop: 12,
            padding: '14px 24px',
            fontSize: 18,
            fontWeight: 500,
          }}
        >
          {recorded ? 'Done' : saving ? 'Recording…' : 'Record Payment'}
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
    </div>
  );
}
