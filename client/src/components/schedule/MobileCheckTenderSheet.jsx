// admin-ui-standard: v1
// Check tender (the customer hands over a paper check).
// Fires /admin/invoices/:id/record-payment with method='check'. Checkout
// mints the invoice before this sheet opens, so the check payment must mark
// that invoice paid for AR and completion-SMS branching.

import { PaymentSheet, PaymentTotal } from './PaymentSheet';
import { Button } from '../ui/Button';
import { Input } from '../ui/Input';
import useModalFocus from '../../hooks/useModalFocus';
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
  const [checkNumber, setCheckNumber] = useState('');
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
    // The server records what is owed, so a total this sheet could not show must not be sent.
    if (!(Number(amount) > 0 && Number.isFinite(Number(amount)))) {
      setError('The amount is missing. Close this and open the payment again.');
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
            note: null,
            reference: checkNumber.trim() || null,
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
        const payload = { amount: Number(amount || 0), method: 'check', invoice: data.invoice };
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
      title="Check payment"
      back
      onClose={back}
      busy={saving}
      desktopVisible={desktopVisible}
      stackedOverSheet={stackedOverSheet}
    >
      <PaymentTotal amount={amountText} />

      <label className="block text-14 font-medium">
        Check number
        <Input
          density="touch"
          inputMode="numeric"
          value={checkNumber}
          disabled={saving || !!recorded}
          onChange={(e) => setCheckNumber(e.target.value)}
          className="mt-2 w-full !min-h-12"
        />
      </label>

      <Button density="touch" className="w-full !min-h-12"
        onClick={recorded ? finish : handleRecord}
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
