// "Before you go" on one stop: what a caller told us about getting in (owner 2026-12-22, "build").
// GET/POST /admin/schedule/:id/visit-notes. The server decides what each role may read: a technician gets no price, code or
// suggestion, and a contact's number only when they hold a Waves line, so nothing is hidden here. Empty renders nothing. Colors resolve inside .tech-field, else the office tokens.
import { X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { adminFetch } from '../../lib/adminFetch';
import { useIsStaffAdmin } from '../../hooks/useStaffRole';
import { Button } from '../ui';
import { requestReason } from '../../lib/requestReason';

const C = {
  card: 'var(--tfx-card, var(--surface-primary))',
  border: 'var(--tfx-border, var(--border-default))',
  text: 'var(--tfx-text, var(--text-primary))',
  muted: 'var(--tfx-muted, var(--text-secondary))',
};
const S = {
  box: { border: `1px solid ${C.border}`, borderRadius: 14, background: C.card, color: C.text, padding: '12px 14px', marginBottom: 12, fontSize: 14, lineHeight: 1.45 },
  title: { fontSize: 16, fontWeight: 600, margin: 0 },
  sub: { fontSize: 14, fontWeight: 600, margin: '14px 0 0' },
  row: { borderTop: `1px solid ${C.border}`, marginTop: 10, paddingTop: 10 },
  text: { margin: '2px 0 0', overflowWrap: 'anywhere' },
  muted: { margin: '2px 0 0', color: C.muted },
  buttons: { display: 'flex', gap: 8, marginTop: 8 },
  line: { marginTop: 8 },
  label: { fontWeight: 600 },
  foot: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 4 },
  quiet: { borderRadius: 10, borderColor: C.border },
};

async function staffRequest(path, options) {
  const res = await adminFetch(path, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(requestReason(data.error, res.status, options?.method)), { status: res.status });
  return data;
}

// A plain calendar day ("2026-12-12"), never read as an instant.
function dayLabel(day) {
  const [y, m, d] = String(day || '').split('-').map(Number);
  return y && m && d ? new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' }) : '';
}
const source = (item) => [item.saidBy, dayLabel(item.saidOn)].filter(Boolean).join(', ');

// refreshKey: a new value reads again (Today hands over its route row, which is replaced on every refresh).
function useVisitNotes(visitId, request, refreshKey) {
  const [state, setState] = useState({ id: null, box: null, failed: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const current = useRef(visitId);
  current.current = visitId;
  const [tries, setTries] = useState(0);
  const saves = useRef(0);
  useEffect(() => {
    if (!visitId) return undefined;
    let live = true;
    const before = saves.current;
    // A read that began before a save finished may hold the old answer: the save's own answer stands.
    const usable = () => live && before === saves.current;
    setError('');
    Promise.resolve(request(`/admin/schedule/${visitId}/visit-notes`))
      .then((box) => { if (usable()) setState({ id: visitId, box, failed: false }); })
      .catch((err) => {
        if (!usable()) return;
        // A refresh that fails keeps what was read before, and says so.
        const gone = err?.status === 404;
        setState((was) => ({ id: visitId, box: gone || was.id !== visitId ? null : was.box, failed: !gone }));
      });
    return () => { live = false; };
  }, [visitId, request, refreshKey, tries]);
  const tap = useCallback(async (item, action) => {
    setBusy(true);
    setError('');
    try {
      const box = await request(`/admin/schedule/${visitId}/visit-notes`, { method: 'POST', body: JSON.stringify({ callId: item.callId || null, key: item.key, action }) });
      saves.current += 1;
      if (current.current === visitId) setState({ id: visitId, box, failed: false });
    } catch (err) {
      if (current.current === visitId) setError(err.message || 'That did not save. Try again.');
    } finally { setBusy(false); }
  }, [visitId, request]);
  return { ...(state.id === visitId ? state : { box: null, failed: false }), busy, error, tap, retry: () => setTries((n) => n + 1) };
}

// The app's own button, at the field size (48 px) on every screen.
const Tap = ({ label, wide = false, variant = 'secondary', ...rest }) => (
  <Button density="touch" variant={variant} className={`!min-h-12 ${wide ? 'flex-1' : 'shrink-0'}`} style={variant === 'secondary' ? S.quiet : undefined} aria-label={label} {...rest} />
);

// Which part the server left out, so a technician knows what to ask for.
const heldText = (item) => {
  if (!item.withheld) return '';
  if (item.heldCode) return 'This note mentions a code. Ask the office.';
  return item.text ? 'Ask the office for the rest of this note.' : 'Ask the office about this note.';
};

function NoteLine({ line, showSource, editing, busy, tap }) {
  const wrong = line.state === 'wrong';
  const done = line.state === 'done';
  return (
    <div style={S.line}>
      <p style={{ ...S.text, ...(done || wrong ? { textDecoration: 'line-through', color: C.muted } : {}) }}>
        <span style={S.label}>{line.label}{done ? ' (done)' : ''}{wrong ? ' (marked wrong)' : ''}{line.text ? ':' : ''}</span>{line.text ? ` ${line.text}` : ''}
      </p>
      {line.withheld && <p style={S.muted}>{heldText(line)}</p>}
      {showSource && <p style={S.muted}>{source(line)}</p>}
      {editing && <div style={S.buttons}>
        {done || wrong
          ? <Tap disabled={busy} onClick={() => tap(line, 'reopen')} label={`Undo: ${line.label}`}>Undo</Tap>
          : <>
            <Tap disabled={busy} onClick={() => tap(line, 'done')} label={`Done: ${line.label}`}>Done</Tap>
            <Tap disabled={busy} onClick={() => tap(line, 'wrong')} label={`Wrong: ${line.label}`}>Wrong</Tap>
          </>}
      </div>}
    </div>
  );
}

function ContactSource({ contact, office, nameShown, showSource, busy, tap }) {
  return (
    <div style={S.line}>
      <p style={S.text}><span style={S.label}>Call to get in{nameShown ? '' : `: ${contact.name}`}</span>{contact.confirmed ? '' : ' · Not confirmed yet'}</p>
      {contact.text && <p style={S.text}>{contact.text}</p>}
      {contact.withheld && <p style={S.muted}>{heldText(contact)}</p>}
      {showSource && <p style={S.muted}>{source(contact)}</p>}
      {office && !contact.confirmed && <div style={S.buttons}><Tap wide variant="primary" disabled={busy} onClick={() => tap(contact, 'confirm')}>Mark confirmed</Tap></div>}
    </div>
  );
}

function Offer({ offer, busy, tap }) {
  const { person } = offer;
  return (
    <div style={S.row}>
      <div style={{ fontWeight: 500 }}>{offer.label}</div>
      {person && <p style={S.text}>{[person.name, person.roleLabel].filter(Boolean).join(' · ')}{person.phone && <> · <span style={{ whiteSpace: 'nowrap' }}>{person.phone}</span></>}</p>}
      {offer.text && <p style={S.text}>{offer.text}</p>}
      {offer.address && <p style={S.text}>House on the call: {offer.address}</p>}
      {offer.otherCustomer && <p style={S.text}>This number is also another customer's number.</p>}
      <p style={S.muted}>{offer.usedOn ? `Used on the ${dayLabel(offer.usedOn)} visit` : source(offer)}</p>
      {offer.techSees && <p style={S.muted}>The tech sees this person.</p>}
      <div style={S.buttons}>
        {(!offer.techSees || person.phone) && <Tap wide variant="primary" disabled={busy} onClick={() => tap(offer, 'put_on')} label={`Add to visit: ${person?.name || offer.label}`}>Add to visit</Tap>}
        {offer.callId && <Tap wide disabled={busy} onClick={() => tap(offer, 'dismiss')} label={`Not needed: ${person?.name || offer.label}`}>Not needed</Tap>}
      </div>
    </div>
  );
}

// The on-site contact card beside the box already shows the name: with nothing to add, the box stays quiet.
const contactAdds = (contact, nameShown) => Boolean(contact && (!nameShown || !contact.confirmed || contact.text || contact.withheld));

function Foot({ said, canEdit, editing, onToggle }) {
  if (!said && !canEdit) return null;
  return (
    <div style={S.foot}>
      <p style={{ ...S.muted, flex: 1 }}>{said}</p>
      {canEdit && <Tap variant="ghost" aria-expanded={editing} onClick={onToggle} label={editing ? 'Close note changes' : 'Mark a note done or wrong'}>{editing ? <X size={20} aria-hidden /> : 'Update'}</Tap>}
    </div>
  );
}

function BoxCard({ box, office, nameShown, className, error, ...taps }) {
  // Done and Wrong stay out of the way until someone asks for them (owner 2026-12-22: "dont want ot overload the tech").
  const [editing, setEditing] = useState(false);
  const offers = office ? box.offers || [] : [];
  // The person this stop already shows its technician, still to be saved, comes before what no technician sees.
  const [seen, hidden] = [offers.filter((offer) => offer.techSees), offers.filter((offer) => !offer.techSees)];
  const lines = box.lines || [];
  const contact = contactAdds(box.contact, nameShown) ? box.contact : null;
  if (!lines.length && !offers.length && !contact) return null;
  // One call behind every line: who said it is written once.
  const sources = [...new Set([contact, ...lines].filter(Boolean).map(source))];
  const showSource = sources.length > 1;
  return (
    <section data-testid="before-you-go" aria-label="Before you go" className={className} style={S.box}>
      <h3 style={S.title}>Before you go</h3>
      {contact && <ContactSource contact={contact} office={office} nameShown={nameShown} showSource={showSource} {...taps} />}
      {lines.map((line) => <NoteLine key={`${line.callId}:${line.key}`} line={line} showSource={showSource} editing={editing} {...taps} />)}
      <Foot said={sources.length === 1 ? `From a call: ${sources[0]}` : ''} canEdit={lines.length > 0} editing={editing} onToggle={() => setEditing((on) => !on)} />
      {seen.map((offer) => <Offer key={`${offer.callId}:${offer.key}`} offer={offer} {...taps} />)}
      {hidden.length > 0 && <h4 style={S.sub}>Not on this visit yet. Techs can't see these.</h4>}
      {hidden.map((offer) => <Offer key={`${offer.callId || 'last'}:${offer.key}`} offer={offer} {...taps} />)}
      {error && <p role="alert" style={S.text}>{error}</p>}
    </section>
  );
}

// children(contact) and onContact(contact) let the screen show the contact a tap just saved, without waiting for the schedule to reload.
export default function BeforeYouGoBox({ visitId, request = staffRequest, className = '', nameShown = false, refreshKey = null, onContact = null, children = null }) {
  // The signed-in role, never the screen: a technician opens the same visit Details as the office.
  const office = useIsStaffAdmin();
  const { box, failed, ...rest } = useVisitNotes(visitId, request, refreshKey);
  const saved = box?.onSiteContact || null;
  useEffect(() => { onContact?.(visitId, saved); }, [onContact, visitId, saved]);
  return (
    <>
      {failed && <div style={{ ...S.foot, fontSize: 14 }}><p style={{ ...S.muted, flex: 1 }}>Couldn't load notes from calls.</p><Tap onClick={rest.retry}>Try again</Tap></div>}
      {box && <BoxCard key={visitId} box={box} office={office} nameShown={nameShown || typeof children === 'function'} className={className} busy={rest.busy} tap={rest.tap} error={rest.error} />}
      {typeof children === 'function' ? children(saved) : null}
    </>
  );
}
