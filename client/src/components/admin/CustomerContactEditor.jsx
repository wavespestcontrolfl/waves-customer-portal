// admin-ui-standard: v1
// A technician's Edit on a customer: the name, phone, email and address (owner 2026-12-26). The office's Edit has the whole record.
import { Suspense, useState } from 'react';
import { Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input } from '../ui';
import { adminFetch } from '../../utils/admin-fetch';
import { lazyPanel } from '../LazyPanel';

const BookVisitSheet = lazyPanel(() => import('../schedule/BookVisitSheet'), { dialog: 'Book' });

const FIELDS = [
  ['firstName', 'First name'], ['lastName', 'Last name'], ['phone', 'Phone', 'tel'], ['email', 'Email', 'email'],
  ['addressLine1', 'Address'], ['addressLine2', 'Unit'], ['city', 'City'], ['zip', 'ZIP'],
];
const HALF = new Set(['firstName', 'lastName', 'city', 'zip']);
const stored = ({ firstName, lastName, phone, email, address }) => ({
  firstName: firstName || '', lastName: lastName || '', phone: phone || '', email: email || '',
  addressLine1: address?.line1 || '', addressLine2: address?.line2 || '', city: address?.city || '', zip: address?.zip || '',
});

function ContactDialog({ customer, onSaved, onClose }) {
  const was = stored(customer);
  const [form, setForm] = useState(was);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const changed = Object.fromEntries(Object.entries(form).filter(([key, value]) => value.trim() !== was[key]).map(([key, value]) => [key, value.trim()]));
  const close = () => { if (!saving) onClose(); };
  const set = (key) => (event) => setForm((had) => ({ ...had, [key]: event.target.value }));
  const save = async (event) => {
    event.preventDefault();
    setSaving(true);
    setError('');
    try {
      await adminFetch(`/admin/customers/${encodeURIComponent(customer.id)}/contact`, { method: 'PUT', body: JSON.stringify(changed) });
    } catch (err) {
      setError(err.message || 'That did not save. Try again.');
      setSaving(false);
      return;
    }
    onClose();
    onSaved();
  };
  return (
    <Dialog open onClose={close} size="sm">
      <form onSubmit={save}>
        <DialogHeader><DialogTitle>Edit customer</DialogTitle></DialogHeader>
        <DialogBody className="grid grid-cols-2 gap-3">
          {FIELDS.map(([key, label, type]) => (
            <Field key={key} label={label} className={HALF.has(key) ? '' : 'col-span-2'}>
              <Input type={type || 'text'} inputMode={key === 'zip' ? 'numeric' : undefined} value={form[key]} disabled={saving} onChange={set(key)} />
            </Field>
          ))}
          {error && <div role="alert" className="col-span-2 text-14 text-alert-fg">{error}</div>}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" disabled={saving} onClick={close}>Cancel</Button>
          <Button type="submit" disabled={saving || !Object.keys(changed).length}>{saving ? 'Saving…' : 'Save'}</Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

// `bookFor`: a customer this technician added has no stop to book from, so the first visit is booked here.
export default function CustomerContactEditor({ customer, bookFor, onSaved }) {
  const [open, setOpen] = useState(false);
  const [booking, setBooking] = useState(false);
  const name = [customer.firstName, customer.lastName].filter(Boolean).join(' ');
  return (
    <>
      {bookFor && <Button className="shrink-0" onClick={() => setBooking(true)}>Book</Button>}
      {booking && <Suspense fallback={null}><BookVisitSheet service={{ customerId: customer.id, customerName: name, technicianId: bookFor }} onChanged={onSaved} onClose={() => setBooking(false)} /></Suspense>}
      <Button className="shrink-0" onClick={() => setOpen(true)}>Edit</Button>
      {open && <ContactDialog customer={customer} onSaved={onSaved} onClose={() => setOpen(false)} />}
    </>
  );
}
