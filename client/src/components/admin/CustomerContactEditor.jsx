// admin-ui-standard: v1
// A technician's Edit on a customer: the phone and the email, nothing else (owner 2026-12-26). The office's Edit has the whole record.
import { useState } from 'react';
import { Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input } from '../ui';
import { adminFetch } from '../../utils/admin-fetch';

function ContactDialog({ customer, onSaved, onClose }) {
  const was = { phone: customer.phone || '', email: customer.email || '' };
  const [form, setForm] = useState(was);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const changed = Object.fromEntries(Object.entries(form).filter(([key, value]) => value.trim() !== was[key]));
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
        <DialogHeader><DialogTitle>Edit contact</DialogTitle></DialogHeader>
        <DialogBody className="space-y-3">
          <Field label="Phone"><Input type="tel" value={form.phone} disabled={saving} onChange={set('phone')} /></Field>
          <Field label="Email"><Input type="email" value={form.email} disabled={saving} onChange={set('email')} /></Field>
          {error && <div role="alert" className="text-14 text-alert-fg">{error}</div>}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" disabled={saving} onClick={close}>Cancel</Button>
          <Button type="submit" disabled={saving || !Object.keys(changed).length}>{saving ? 'Saving…' : 'Save'}</Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

export default function CustomerContactEditor({ customer, onSaved }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button className="shrink-0" onClick={() => setOpen(true)}>Edit</Button>
      {open && <ContactDialog customer={customer} onSaved={onSaved} onClose={() => setOpen(false)} />}
    </>
  );
}
