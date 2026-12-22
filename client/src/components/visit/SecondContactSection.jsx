// "Second contact" on a visit's "Customer info" card. A technician sees who is on the account by name and relationship and
// can ask for one more person; nothing is saved to the customer until an admin approves (ContactRequestReview.jsx).
import { useCallback, useEffect, useState } from 'react';
import { formatPhone } from '../../lib/formatPhone';
import { useConfirmDialog } from '../ui';
import ContactRequestReview from './ContactRequestReview';
import { C, FactRows, Labeled, RELATIONSHIPS, btnRow, headingStyle, inputStyle, mutedStyle, primaryBtn, quietBtn, relationshipLabel } from './visitCardParts';

const EMPTY = { name: '', phone: '', email: '', relationship: '' };
const contactLine = (c) => [relationshipLabel(c.relationship), formatPhone(c.phone), c.email].filter(Boolean).join(' · ') || 'On file';

function AskForm({ busy, error, onSend, onCancel }) {
  const [draft, setDraft] = useState(EMPTY);
  const field = (name, label, props) => (
    <Labeled label={label}>
      <input value={draft[name]} disabled={busy} autoComplete="off" onChange={(e) => setDraft({ ...draft, [name]: e.target.value })} style={inputStyle} {...props} />
    </Labeled>
  );
  const ready = draft.name.trim() && draft.phone.trim() && draft.relationship;
  return (
    <form onSubmit={(e) => { e.preventDefault(); if (ready && !busy) onSend(draft); }} style={{ display: 'grid', gap: 10, marginTop: 8 }}>
      {field('name', 'Name', { type: 'text', maxLength: 100 })}
      {field('phone', 'Phone', { type: 'tel', inputMode: 'tel', maxLength: 30 })}
      <Labeled label="Who are they to the customer?">
        <select value={draft.relationship} disabled={busy} onChange={(e) => setDraft({ ...draft, relationship: e.target.value })} style={inputStyle}>
          <option value="">Pick one</option>
          {RELATIONSHIPS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </Labeled>
      {field('email', 'Email (optional)', { type: 'email', maxLength: 150 })}
      <p style={{ ...mutedStyle, margin: 0 }}>The office checks this before it is saved. Nobody is texted or emailed now.</p>
      {error && <p role="alert" style={{ ...mutedStyle, margin: 0, color: C.red }}>{error}</p>}
      <div style={{ ...btnRow, marginTop: 0 }}>
        <button type="submit" disabled={!ready || busy} style={{ ...primaryBtn, opacity: !ready || busy ? 0.6 : 1 }}>{busy ? 'Sending…' : 'Send to the office'}</button>
        <button type="button" disabled={busy} onClick={onCancel} style={quietBtn}>Cancel</button>
      </div>
    </form>
  );
}

function ContactList({ contacts }) {
  if (!contacts.length) return <p style={mutedStyle}>Not on file</p>;
  return <FactRows rows={contacts.map((c, i) => [c.name || `Contact ${i + 1}`, contactLine(c)])} />;
}

function PendingAsk({ ask, busy, onWithdraw }) {
  return (
    <>
      <p style={{ ...mutedStyle, color: C.amber }}>Waiting for the office: {[ask.name, relationshipLabel(ask.relationship), formatPhone(ask.phone), ask.email].filter(Boolean).join(' · ')}</p>
      {ask.mine && <div style={btnRow}><button type="button" disabled={busy} onClick={onWithdraw} style={{ ...quietBtn, padding: '8px 0' }}>Take it back</button></div>}
    </>
  );
}

const MOVED = 'This visit now belongs to another customer. Check who it is before you add anyone.';

// `customerId` is the customer the card around it shows: contacts of any other (the visit moved meanwhile) are not shown.
// `onMoved` reads that card again when an answer names another customer.
export default function SecondContactSection({ request, serviceId, customerId, onMoved }) {
  const path = `/admin/visit-customer-info/${serviceId}/contact`;
  const [data, setData] = useState(null);
  const [asking, setAsking] = useState(false);
  const [state, setState] = useState({ busy: false, error: '', notice: '' });
  const [confirm, confirmDialog] = useConfirmDialog();

  const sameCustomer = useCallback((contact) => !customerId || !contact.customerId || contact.customerId === customerId, [customerId]);
  const load = useCallback(async () => {
    const out = await request(path).catch(() => null);
    setData(out?.contact && sameCustomer(out.contact) ? out.contact : { failed: true });
  }, [request, path, sameCustomer]);
  useEffect(() => { load(); }, [load]);

  async function send(suffix, body, notice) {
    setState({ busy: true, error: '', notice: '' });
    try {
      const out = await request(`${path}${suffix}`, { method: 'POST', body: JSON.stringify(body) });
      if (!out?.contact) {
        // Sent, but the answer cannot be read: show what is on file now. The typing stays unless the ask is there.
        setState({ busy: false, error: "Couldn't tell if that went through. This shows what is on file now.", notice: '' });
        await load();
        return;
      }
      setAsking(false);
      if (!sameCustomer(out.contact)) {
        setData({ failed: true });
        setState({ busy: false, error: MOVED, notice: '' });
        onMoved?.();
        return;
      }
      setData(out.contact);
      setState({ busy: false, error: '', notice });
    } catch (err) {
      setState({ busy: false, error: String(err?.message || 'Could not send. Try again.').slice(0, 200), notice: '' });
      const code = (err?.details || err?.body)?.code;
      if (code === 'request_open' || code === 'request_closed') { setAsking(false); load(); }
    }
  }

  if (!data) return null;
  const { contacts = [], request: ask } = data;
  const formOpen = asking && !ask;
  async function takeBack() {
    const sure = await confirm('The phone and email you entered are cleared, and the office can no longer approve this.', { title: 'Take this back?', confirmLabel: 'Yes, take it back', cancelLabel: 'Keep it' });
    if (sure) await send('/withdraw', { requestId: ask.id }, 'Taken back. Nothing was saved.');
  }
  return (
    <section aria-label="Second contact" style={{ marginTop: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, minHeight: 48 }}>
        <div style={headingStyle}>Second contact</div>
        {data.canAsk && !formOpen && <button type="button" onClick={() => { setAsking(true); setState({ busy: false, error: '', notice: '' }); }} style={primaryBtn}>Add</button>}
      </div>
      {data.failed && <p style={{ ...mutedStyle, color: C.amber }}>Couldn&apos;t load this. <button type="button" onClick={load} style={{ ...primaryBtn, marginLeft: 8 }}>Load again</button></p>}
      {!data.failed && <ContactList contacts={contacts} />}
      {state.notice && <p role="status" style={mutedStyle}>{state.notice}</p>}
      {state.error && !formOpen && <p role="alert" style={{ ...mutedStyle, color: C.red }}>{state.error}</p>}
      {ask && (data.canDecide
        ? <ContactRequestReview key={ask.id} request={request} ask={ask} onDecided={(notice) => { setState({ busy: false, error: '', notice }); load(); }} />
        : <PendingAsk ask={ask} busy={state.busy} onWithdraw={takeBack} />)}
      {confirmDialog}
      {formOpen && <AskForm busy={state.busy} error={state.error} onCancel={() => setAsking(false)} onSend={(draft) => send('', { ...draft, customerId: data.customerId }, 'Sent. The office will check it.')} />}
    </section>
  );
}
