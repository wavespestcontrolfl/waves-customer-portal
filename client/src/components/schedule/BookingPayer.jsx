// admin-ui-standard: v1
// "Bill to" on New Appointment (owner 2026-12-29). A new payer: their name is enough to book; without an invoice email
// they are "not confirmed", and the office is asked for it.
import { useEffect, useRef, useState } from 'react';
import { Badge, Button, Field, Input, SearchInput, Select, SwitchRow, UiSurface } from '../ui';
import { adminFetch } from '../../utils/admin-fetch';
import { isAdminLogin } from '../../lib/adminAuth';

// What the caller said about the payer, for the new payer's boxes.
const draftOf = (said) => ({ displayName: said?.name || '', apEmail: said?.email || '', apPhone: said?.phone || '' });

// Starts on the account's own payer, else on a new payer when the caller `said` who pays, else on the customer. `answer` is
// what the server said about one customer; when it could not be read, nothing is picked (`other` null) and the booking waits for the office to say.
const startOf = (customerId, answer, said) => {
  const { payer = null, unread = false } = (answer?.customerId === customerId && answer) || {};
  if (!isAdminLogin()) return { other: Boolean(payer), payer };
  return { other: unread ? null : Boolean(payer || said), payer };
};

// Only a choice the office made is sent: untouched, the server uses the account's own payer. Choosing Customer always says so.
const bodyOf = ({ payer, chosen, other }) => {
  if (!chosen) return {};
  if (payer) return { payerId: payer.id };
  return other ? {} : { selfPayOverride: true };
};

// "Email and text payer" (owner 2026-12-30): the payer is told when the visit is booked, by whichever of the two they have. On
// for every booking; turned off, it is on again when the payer or the customer changes. One turned off while a new customer is
// still being typed stays off once they are saved. Shown only while the server `offers` it.
const NOTICE_LABELS = { '': '', email: 'Email payer', text: 'Text payer', 'email,text': 'Email and text payer' };
const noticeWays = (payer) => [payer?.ap_email && 'email', payer?.ap_phone && 'text'].filter(Boolean);
function usePayerNotice(customerId, payer, offers) {
  const [off, setOff] = useState(null);
  if (off && customerId && !off.customerId) setOff({ ...off, customerId });
  else if (off && (off.payerId !== payer?.id || off.customerId !== customerId)) setOff(null);
  const ways = offers ? noticeWays(payer) : [];
  const label = NOTICE_LABELS[ways.join()];
  const on = Boolean(label && !off);
  return {
    label, on,
    turn: (next) => setOff(next ? null : { customerId, payerId: payer.id }),
    // The payer hears once a booking, so only its first save asks. It says who the form showed and
    // which ways it named; the server finds the address.
    ask: (savedSoFar) => (on && !savedSoFar ? { notifyPayerId: payer.id, notifyPayerBy: ways } : {}),
  };
}

// The choice belongs to one customer: picking another starts again. One made while a new customer is still being typed goes
// with them once they are saved.
export function useBookingPayer(customerId, answer, said) {
  const [picked, setPicked] = useState(null);
  if (picked && customerId && !picked.customerId) setPicked({ ...picked, customerId });
  const start = startOf(customerId, answer, said);
  const now = picked && (!picked.customerId || picked.customerId === customerId) ? picked : start;
  const bodyFields = bodyOf(now);
  const notice = usePayerNotice(customerId, now.payer, answer?.payerNotice);
  return {
    other: now.other, payer: now.payer, payerId: now.payer?.id ?? null, unfinished: now.other !== false && !now.payer, bodyFields, said, notice,
    savedAs: JSON.stringify({ ...bodyFields, notify: notice.on && notice.label }), // the same words while the choice stands: Save compares them
    refusesPrepay: Boolean(bodyFields.payerId), // the server refuses prepay with a chosen payer
    choose: (next) => setPicked({ customerId, chosen: true, ...next }),
    asks: (cardAsk) => cardAsk && now.other === false, // nobody asks the customer for a card when someone else pays
  };
}

// Every way to prepay goes off while a chosen payer is billed, so no booking is refused with half of it saved.
export function usePrepayOff({ refusesPrepay }, chosen, setters) {
  const off = refusesPrepay && chosen.some(Boolean);
  useEffect(() => { if (off) setters.forEach((set) => set(false)); }, [off, setters]);
}

const nameOf = (payer) => [payer.display_name, payer.company_name].filter((name, i, all) => name && all.indexOf(name) === i).join(' · ');

function NewPayer({ said, onSaved }) {
  const [draft, setDraft] = useState(() => draftOf(said));
  const [state, setState] = useState({ saving: false, error: '' });
  const open = useRef(true);
  useEffect(() => { open.current = true; return () => { open.current = false; }; }, []);
  const set = (key) => (e) => setDraft((d) => ({ ...d, [key]: e.target.value }));
  const add = async () => {
    setState({ saving: true, error: '' });
    try {
      const { payer } = await adminFetch('/admin/payers', { method: 'POST', body: JSON.stringify({ ...draft, dedupeByEmail: true }) });
      if (open.current) onSaved(payer); // somebody else picked meanwhile stays picked
    } catch (err) {
      if (open.current) setState({ saving: false, error: err.message || 'Not saved. Try again.' });
    }
  };
  return (
    <div className="grid gap-2">
      <Field label="Name"><Input value={draft.displayName} onChange={set('displayName')} /></Field>
      <Field label="Invoice email"><Input type="email" value={draft.apEmail} onChange={set('apEmail')} /></Field>
      <Field label="Phone"><Input type="tel" value={draft.apPhone} onChange={set('apPhone')} /></Field>
      {state.error && <p role="alert" className="text-14 text-alert-fg">{state.error}</p>}
      <Button type="button" disabled={state.saving || !draft.displayName.trim()} onClick={add}>+ Payer</Button>
    </div>
  );
}

// The server lists 100 at a time. Only a longer list needs the search box.
const PAGE = 100;
function usePayers() {
  const [state, setState] = useState({ payers: [], long: false, failed: false });
  const [search, setSearch] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    const read = () => adminFetch(`/admin/payers${search ? `?search=${encodeURIComponent(search)}` : ''}`)
      .then((r) => { const payers = r?.payers || []; if (live) setState((s) => ({ payers, long: s.long || payers.length >= PAGE, failed: false })); })
      .catch(() => { if (live) setState((s) => ({ ...s, payers: [], failed: true })); });
    const timer = setTimeout(read, search ? 250 : 0);
    return () => { live = false; clearTimeout(timer); };
  }, [search, attempt]);
  return { ...state, search, setSearch, retry: () => setAttempt((n) => n + 1) };
}

// What the dropdown shows: the payer, "New payer" while one is being added, nobody when the account could not be read.
const shownAs = ({ other, payer }) => {
  if (payer) return String(payer.id);
  if (other === null) return '';
  return other ? 'new' : 'customer';
};

function PayerPicker({ value, disabled }) {
  const { payers, long, failed, search, setSearch, retry } = usePayers();
  const list = value.payer && !payers.some((p) => p.id === value.payer.id) ? [value.payer, ...payers] : payers;
  const pick = (id) => value.choose({ other: id !== 'customer', payer: list.find((p) => String(p.id) === id) || null });
  const shown = shownAs(value);
  return (
    <UiSurface>
      <fieldset disabled={disabled} className="m-0 mb-3 grid gap-2 border-0 p-0">
        {long && <SearchInput aria-label="Search payers" value={search} onChange={(e) => setSearch(e.target.value)} />}
        <Field label="Bill to">
          <Select value={shown} onChange={(e) => pick(e.target.value)}>
            {shown === '' && <option value="" disabled>Choose</option>}
            <option value="customer">Customer</option>
            {list.map((p) => <option key={p.id} value={String(p.id)}>{nameOf(p)}</option>)}
            <option value="new">New payer</option>
          </Select>
        </Field>
        {failed && (
          <div role="alert" className="flex items-center gap-2 text-14 text-alert-fg">
            Payers did not load.
            <Button type="button" variant="ghost" onClick={retry}>Retry</Button>
          </div>
        )}
        {shown === 'new' && <NewPayer said={value.said} onSaved={(payer) => value.choose({ other: true, payer })} />}
        {value.notice.label && <SwitchRow label={value.notice.label} checked={value.notice.on} onChange={value.notice.turn} />}
        {value.payer && !value.payer.ap_email && <Badge tone="alert" className="justify-self-start">Payer not confirmed</Badge>}
      </fieldset>
    </UiSurface>
  );
}

export default function BookingPayer(props) {
  return isAdminLogin() ? <PayerPicker {...props} /> : null; // who is billed is the office's to set
}
