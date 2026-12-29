// admin-ui-standard: v1
// "Who pays?" on New Appointment (owner 2026-12-29). Someone else: their name is enough to book; without an invoice email
// they are "not confirmed", and the office is asked for it.
import { useEffect, useState } from 'react';
import { Badge, Button, Input, Select, UiSurface } from '../ui';
import { adminFetch } from '../../utils/admin-fetch';
import { isAdminLogin } from '../../lib/adminAuth';

const EMPTY = { displayName: '', apEmail: '', apPhone: '' };

// Starts on the account's own payer, else on the customer. `answer` is what the server said about one customer.
const startOf = (customerId, answer) => {
  const payer = (answer?.customerId === customerId && answer?.payer) || null;
  return { other: Boolean(payer), payer };
};

// The choice belongs to one customer: picking another starts again. One made while a new customer is still being typed goes
// with them once they are saved.
export function useBookingPayer(customerId, answer) {
  const [picked, setPicked] = useState(null);
  if (picked && customerId && !picked.customerId) setPicked({ ...picked, customerId });
  const start = startOf(customerId, answer);
  const now = picked && (!picked.customerId || picked.customerId === customerId) ? picked : start;
  const bodyFields = now.payer ? { payerId: now.payer.id } : (start.payer ? { selfPayOverride: true } : {});
  return {
    other: now.other, payer: now.payer, payerId: now.payer?.id ?? null, unfinished: now.other && !now.payer, bodyFields,
    savedAs: JSON.stringify(bodyFields), // the same words while the choice stands: Save compares them
    choose: (next) => setPicked({ customerId, ...next }),
    asks: (cardAsk) => cardAsk && !now.other, // nobody asks the customer for a card when someone else pays
  };
}

const nameOf = (payer) => [payer.display_name, payer.company_name].filter((name, i, all) => name && all.indexOf(name) === i).join(' · ');

function NewPayer({ onSaved }) {
  const [draft, setDraft] = useState(EMPTY);
  const [state, setState] = useState({ saving: false, error: '' });
  const set = (key) => (e) => setDraft((d) => ({ ...d, [key]: e.target.value }));
  const add = async () => {
    setState({ saving: true, error: '' });
    try {
      const { payer } = await adminFetch('/admin/payers', { method: 'POST', body: JSON.stringify({ ...draft, dedupeByEmail: true }) });
      onSaved(payer);
    } catch (err) {
      setState({ saving: false, error: err.message || 'Not saved. Try again.' });
    }
  };
  return (
    <div className="grid gap-2">
      <Input aria-label="Payer name" placeholder="Name" value={draft.displayName} onChange={set('displayName')} />
      <Input aria-label="Payer invoice email" type="email" placeholder="Invoice email" value={draft.apEmail} onChange={set('apEmail')} />
      <Input aria-label="Payer phone" type="tel" placeholder="Phone" value={draft.apPhone} onChange={set('apPhone')} />
      {state.error && <p role="alert" className="text-14 text-alert-fg">{state.error}</p>}
      <Button type="button" variant="secondary" disabled={state.saving || !draft.displayName.trim()} onClick={add}>Add</Button>
    </div>
  );
}

function OtherPayer({ value, payers }) {
  const [adding, setAdding] = useState(false);
  const list = value.payer && !payers.some((p) => p.id === value.payer.id) ? [value.payer, ...payers] : payers;
  const pick = (id) => {
    setAdding(id === 'new');
    value.choose({ other: true, payer: list.find((p) => String(p.id) === id) || null });
  };
  return (
    <>
      <Select aria-label="Payer" value={adding ? 'new' : String(value.payerId ?? '')} onChange={(e) => pick(e.target.value)}>
        <option value="">Choose</option>
        <option value="new">New payer</option>
        {list.map((p) => <option key={p.id} value={String(p.id)}>{nameOf(p)}</option>)}
      </Select>
      {adding && <NewPayer onSaved={(payer) => { setAdding(false); value.choose({ other: true, payer }); }} />}
      {value.payer && !value.payer.ap_email && <Badge tone="alert" className="justify-self-start">Payer not confirmed</Badge>}
    </>
  );
}

export default function BookingPayer({ value, disabled }) {
  const [payers, setPayers] = useState([]);
  const office = isAdminLogin(); // who is billed is the office's to set
  const { other: someoneElse } = value;
  useEffect(() => {
    if (office && someoneElse) adminFetch('/admin/payers').then((r) => setPayers(r?.payers || [])).catch(() => setPayers([]));
  }, [office, someoneElse]);
  if (!office) return null;
  return (
    <UiSurface>
      <fieldset disabled={disabled} className="m-0 mb-3 grid gap-2 border-0 p-0">
        <legend className="mb-1 p-0 text-14 font-medium text-ink-secondary">Who pays?</legend>
        <div className="grid grid-cols-2 gap-2">
          {[[false, 'Customer'], [true, 'Someone else']].map(([other, label]) => (
            <Button key={label} type="button" variant={value.other === other ? 'primary' : 'secondary'} aria-pressed={value.other === other} onClick={() => value.choose({ other, payer: null })}>{label}</Button>
          ))}
        </div>
        {value.other && <OtherPayer value={value} payers={payers} />}
      </fieldset>
    </UiSurface>
  );
}
