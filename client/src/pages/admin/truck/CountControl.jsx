// admin-ui-standard: v1
// How much of one product is on the truck now. Purchases and visits change it from there (services/truck-stock.js).
import { useState } from 'react';
import { ActionFeedback, Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input } from '../../../components/ui';
import { adminFetch } from '../../../utils/admin-fetch';

function CountDialog({ item, row, onClose, onSaved }) {
  const [typed, setTyped] = useState(item.amount == null ? '' : String(item.amount));
  const [save, setSave] = useState({});
  const quantity = Number(typed);
  const valid = typed.trim() !== '' && quantity >= 0;
  const submit = async (event) => {
    event.preventDefault();
    if (!valid || save.busy) return;
    setSave({ busy: true });
    try {
      await adminFetch('/tech/truck-day/count', { method: 'POST', body: JSON.stringify({ technicianId: row.technicianId, truckId: row.truck.id, productId: item.productId, quantity, unit: item.unit }) });
      onSaved();
      onClose();
    } catch (err) {
      setSave({ error: err.message || 'Not saved. Try again.' });
    }
  };
  const close = save.busy ? undefined : onClose;
  return (
    <Dialog open size="sm" onClose={close}>
      <form onSubmit={submit}>
        <DialogHeader><DialogTitle>{item.name}</DialogTitle></DialogHeader>
        <DialogBody className="space-y-3">
          <Field label={item.unit === 'each' ? 'On the truck' : `On the truck, ${item.unit}`}>
            <Input inputMode="decimal" autoComplete="off" value={typed} disabled={save.busy} onChange={(event) => setTyped(event.target.value)} />
          </Field>
          {save.error && <ActionFeedback error>{save.error}</ActionFeedback>}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={close} disabled={save.busy}>Cancel</Button>
          <Button type="submit" disabled={!valid} loading={save.busy === true}>Save</Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

export default function CountControl({ item, row, onSaved }) {
  const [open, setOpen] = useState(false);
  if (!item.unit) return null;
  return (
    <>
      <Button variant="primary" aria-label={`Count ${item.name}`} onClick={() => setOpen(true)}>Count</Button>
      {open && <CountDialog item={item} row={row} onClose={() => setOpen(false)} onSaved={onSaved} />}
    </>
  );
}
