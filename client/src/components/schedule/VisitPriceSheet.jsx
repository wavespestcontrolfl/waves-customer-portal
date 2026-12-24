// admin-ui-standard: v1
import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAdminDialogs } from '../../hooks/useAdminDialogs';
import { Button, Field, Input, Textarea } from '../ui';
import { adminFetch } from '../../utils/admin-fetch';
import VisitSheet from './VisitSheet';

const isPrice = (text) => /^\d+(\.\d{1,2})?$/.test(text);

// What a technician gets where the office gets its service sheet: the price, and why (owner 2026-12-23).
export default function VisitPriceSheet({ service, onClose, onSaved }) {
  const opened = service.estimatedPrice == null ? '' : String(service.estimatedPrice);
  const [price, setPrice] = useState(opened);
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [error, setError] = useState(null);
  const { ask, dialog } = useAdminDialogs(service.id);
  const ready = isPrice(price) && price !== opened && reason.trim().length >= 3;

  const close = async () => {
    if (savingRef.current) return;
    const dirty = price !== opened || reason.trim();
    if (dirty && !(await ask('Discard this price change?', { title: 'Unsaved changes', confirmLabel: 'Discard changes', cancelLabel: 'Keep editing' }))) return;
    onClose?.();
  };

  const save = async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      await adminFetch(`/admin/schedule/${service.id}/price`, {
        method: 'PUT',
        body: JSON.stringify({ price: Number(price), was: service.estimatedPrice ?? null, reason: reason.trim() }),
      });
      onSaved?.();
    } catch (err) {
      setError(err?.message || 'The price was not saved. Try again.');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return createPortal(
    <VisitSheet title={service.serviceType || 'Visit price'} onClose={close} busy={saving} className="z-[115] overflow-y-auto"
      action={<Button disabled={!ready || saving || Boolean(dialog)} onClick={save}>{saving ? 'Saving…' : 'Save'}</Button>}>
      {dialog}
      <div className="mx-auto max-w-[560px] space-y-4 px-4 pt-4 pb-[calc(140px+env(safe-area-inset-bottom,0px))]">
        <Field label="Price" error={error}>
          <Input type="text" inputMode="decimal" value={price} placeholder="0.00" onChange={(e) => setPrice(e.target.value.replace(/[^0-9.]/g, ''))} />
        </Field>
        <Field label="Reason" help="The office is told about each price change.">
          <Textarea rows={3} maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
      </div>
    </VisitSheet>,
    document.body,
  );
}
