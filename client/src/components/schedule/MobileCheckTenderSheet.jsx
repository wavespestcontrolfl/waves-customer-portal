// admin-ui-standard: v1
// Check tender — Square-style per IMG_3864. Amount is for tracking only;
// no actual processing happens (the customer hands over a physical check).
// Fires /admin/invoices/:id/record-payment with method='check'. Checkout
// mints the invoice before this sheet opens, so the check payment must mark
// that invoice paid for AR and completion-SMS branching.

import { useAdminPortalShellClass } from '../tech/fieldPortal';
import { Button } from '../ui/Button';
import { Input } from '../ui/Input';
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
  const shellClass = useAdminPortalShellClass();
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
          {amountText} Check
        </div>
        <div className="w-12" />
      </div>

      <div className="mx-auto max-w-[560px] px-4 pt-5 pb-[calc(140px+env(safe-area-inset-bottom,0px))]">
        <p
          className="text-center text-ink-secondary"
          style={{ fontSize: 16, lineHeight: 1.4, marginBottom: 20 }}
        >
          Amount entered is for tracking purposes only. You will not receive a deposit for this transaction.
        </p>

        <Input
          density="touch"
          value={note}
          disabled={saving || !!recorded}
          onChange={(e) => setNote(e.target.value)}
          aria-label="Optional Note"
          placeholder="Optional Note"
          className="w-full !min-h-12"
        />

        <Button density="touch" className="mt-4 w-full !min-h-12"
          onClick={recorded ? finish : handleRecord}
          disabled={saving}
        >
          {recorded ? 'Done' : saving ? 'Recording…' : 'Record Payment'}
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
    </div>
  );
}
