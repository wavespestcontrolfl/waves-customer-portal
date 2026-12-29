// admin-ui-standard: v1
// "Who pays?" on New Appointment (owner 2026-12-29). Someone else: their name is enough to book; without an invoice email
// they are "not confirmed", and the office is asked for it.
import { useEffect, useState } from 'react';
import { Badge, Button, Input, Select, UiSurface } from '../ui';
import { adminFetch } from '../../utils/admin-fetch';
import { isAdminLogin } from '../../lib/adminAuth';

const EMPTY = { displayName: '', apEmail: '', apPhone: '' };

// Starts on the account's own payer, else on the customer. `answer` is what the server said about one customer; when it could
// not be read, nothing is picked (`other` null) and the booking waits for the office to say.
const startOf = (customerId, answer) => {
  const { payer = null, unread = false } = (answer?.customerId === customerId && answer) || {};
  return { other: unread && isAdminLogin() ? null : Boolean(payer), payer };
};

// Choosing Customer always says so to the server, which would otherwise use the account's payer.
const bodyOf = ({ payer, chosen, other }) => {
  if (payer) return { payerId: payer.id };
  return chosen && other === false ? { selfPayOverride: true } : {};
};

// The choice belongs to one customer: picking another starts again. One made while a new customer is still being typed goes
// with them once they are saved.
export function useBookingPayer(customerId, answer) {
  const [picked, setPicked] = useState(null);
  if (picked && customerId && !picked.customerId) setPicked({ ...picked, customerId });
  const start = startOf(customerId, answer);
  const now = picked && (!picked.customerId || picked.customerId === customerId) ? picked : start;
  const bodyFields = bodyOf(now);
  return {
    other: now.other, payer: now.payer, payerId: now.payer?.id ?? null, unfinished: now.other !== false && !now.payer, bodyFields,
    savedAs: JSON.stringify(bodyFields), // the same words while the choice stands: Save compares them
    choose: (next) => setPicked({ customerId, chosen: true, ...next }),
    asks: (cardAsk) => cardAsk && now.other === false, // nobody asks the customer for a card when someone else pays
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

// The server lists 100 at a time. Only a longer list needs the search box.
const PAGE = 100;
function usePayers() {
  const [state, setState] = useState({ payers: [], long: false });
  const [search, setSearch] = useState('');
  useEffect(() => {
    let live = true;
    const read = () => adminFetch(`/admin/payers${search ? `?search=${encodeURIComponent(search)}` : ''}`)
      .then((r) => { const payers = r?.payers || []; if (live) setState((s) => ({ payers, long: s.long || payers.length >= PAGE })); })
      .catch(() => { if (live) setState((s) => ({ ...s, payers: [] })); });
    const timer = setTimeout(read, search ? 250 : 0);
    return () => { live = false; clearTimeout(timer); };
  }, [search]);
  return { ...state, search, setSearch };
}

function OtherPayer({ value }) {
  const { payers, long, search, setSearch } = usePayers();
  const [adding, setAdding] = useState(false);
  const list = value.payer && !payers.some((p) => p.id === value.payer.id) ? [value.payer, ...payers] : payers;
  const pick = (id) => {
    setAdding(id === 'new');
    value.choose({ other: true, payer: list.find((p) => String(p.id) === id) || null });
  };
  return (
    <>
      {long && <Input aria-label="Search payers" type="search" placeholder="Search payers" value={search} onChange={(e) => setSearch(e.target.value)} />}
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
  if (!isAdminLogin()) return null; // who is billed is the office's to set
  return (
    <UiSurface>
      <fieldset disabled={disabled} className="m-0 mb-3 grid gap-2 border-0 p-0">
        <legend className="mb-1 p-0 text-14 font-medium text-ink-secondary">Who pays?</legend>
        <div className="grid grid-cols-2 gap-2">
          {[[false, 'Customer'], [true, 'Someone else']].map(([other, label]) => (
            <Button key={label} type="button" variant={value.other === other ? 'primary' : 'secondary'} aria-pressed={value.other === other} onClick={() => value.choose({ other, payer: null })}>{label}</Button>
          ))}
        </div>
        {value.other && <OtherPayer value={value} />}
      </fieldset>
    </UiSurface>
  );
}
