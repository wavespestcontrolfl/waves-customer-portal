// admin-ui-standard: v1
// Cash tender: always the whole invoice total. Record payment fires the
// /admin/invoices/:id/record-payment endpoint with method='cash'. Checkout
// mints the invoice before this sheet opens, so cash needs to settle that
// invoice instead of writing only a scheduled-service prepaid marker.

import { PaymentSheet, PaymentTotal } from './PaymentSheet';
import { Button } from '../ui/Button';
import useModalFocus from '../../hooks/useModalFocus';
import { useRef, useState } from 'react';
import { holdReloadWhileSending } from '../../lib/reloadHolds';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

export default function MobileCashTenderSheet({
  desktopVisible = false,
  stackedOverSheet = false,
  invoiceId,
  amount,           // invoice total (dollars)
  onClose,
  onRecorded,
}) {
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

  async function handleTender() {
    if (savingRef.current || saving) return;
    if (!invoiceId) {
      setError('Missing invoice id');
      return;
    }
    // The server records what is owed, so a total this sheet could not show must not be sent.
    if (!(Number(amount) > 0 && Number.isFinite(Number(amount)))) {
      setError('The amount is missing. Close this and open the payment again.');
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
        const payload = { amount: Number(amount || 0), method: 'cash', invoice: data.invoice };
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
    <PaymentSheet
      ref={dialogRef}
      title="Cash payment"
      back
      onClose={back}
      busy={saving}
      desktopVisible={desktopVisible}
      stackedOverSheet={stackedOverSheet}
    >
      <PaymentTotal amount={`$${Number(amount || 0).toFixed(2)}`} />
      <Button density="touch" className="w-full !min-h-12"
        onClick={recorded ? finish : handleTender}
        disabled={saving}
      >
        {recorded ? 'Done' : saving ? 'Recording…' : 'Record payment'}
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
    </PaymentSheet>
  );
}
