// An admin decides on a second contact entered at a visit (server/services/customer-contact-requests.js): on the admin Job
// tab's "Customer info" card (`ask` given) and on the customer page (`customerId` given: it reads the open request itself
// and shows nothing when there is none). Two taps: "Check and approve" lists what approving does, then "Approve" saves
// exactly that. The email is saved only when ticked, because it starts getting visit emails with no consent step.
import { useCallback, useEffect, useState } from 'react';
import { formatPhone } from '../../lib/formatPhone';
import { C, FactRows, btnRow, frameStyle, headingStyle, mutedStyle, outlineBtn, primaryBtn, quietBtn, relationshipLabel } from './visitCardParts';

const IDLE = { busy: false, error: '', plan: null, includeEmail: false };

function PlanLines({ plan }) {
  if (!plan.effects) return <p role="alert" style={{ ...mutedStyle, color: C.amber }}>Can&apos;t be approved as entered: {plan.problem}</p>;
  return (
    <>
      <div style={{ ...headingStyle, marginTop: 10 }}>If you approve</div>
      <ul style={{ margin: '4px 0 0', paddingLeft: 18, fontSize: 14, lineHeight: 1.5, color: C.text }}>
        {plan.effects.map((line) => <li key={line}>{line}</li>)}
      </ul>
    </>
  );
}

export default function ContactRequestReview({ request, ask = null, customerId = null, onDecided }) {
  const [found, setFound] = useState(null);
  const [done, setDone] = useState(null);
  const [state, setState] = useState(IDLE);
  const open = ask || found;

  useEffect(() => {
    if (ask || !customerId) return undefined;
    let live = true;
    setFound(null);
    setDone(null);
    setState(IDLE);
    // A failed read shows nothing: the admin bell still holds the request.
    Promise.resolve(request(`/admin/contact-requests?customerId=${customerId}`)).then((out) => { if (live) setFound(out?.request || null); }, () => {});
    return () => { live = false; };
  }, [request, ask, customerId]);

  const run = useCallback(async (work) => {
    setState((s) => ({ ...s, busy: true, error: '' }));
    try {
      await work();
    } catch (err) {
      setState({ ...IDLE, error: String(err?.message || 'Could not do that. Try again.').slice(0, 300) });
    }
  }, []);
  const check = (includeEmail) => run(async () => {
    const plan = await request(`/admin/contact-requests/${open.id}/preview${includeEmail ? '?email=1' : ''}`);
    setState({ ...IDLE, plan, includeEmail });
  });
  const decide = (path, body, words) => run(async () => {
    await request(`/admin/contact-requests/${open.id}/${path}`, { method: 'POST', body: JSON.stringify(body) });
    setState(IDLE);
    setFound(null);
    setDone(words);
    onDecided?.(words);
  });

  // On a visit card the section around this one says what happened.
  if (done && ask) return null;
  if (!open) return done && <p role="status" style={mutedStyle}>{done}</p>;
  const { busy, error, plan, includeEmail } = state;
  const approve = () => decide('approve', { version: plan.version, includeEmail }, `${open.name} is now a contact.`);
  return (
    <section aria-label="Contact waiting for approval" style={{ ...frameStyle, margin: '10px 0', background: C.card }}>
      <div style={headingStyle}>Contact waiting for approval</div>
      <FactRows rows={[['Name', open.name], ['Who they are', relationshipLabel(open.relationship)], ['Phone', formatPhone(open.phone)], ['Email', open.email]]} />
      {error && <p role="alert" style={{ ...mutedStyle, color: C.red }}>{error}</p>}
      {plan && <PlanLines plan={plan} />}
      {plan && open.email && (
        <label style={{ display: 'flex', alignItems: 'center', gap: 10, minHeight: 48, fontSize: 14, color: C.text }}>
          <input type="checkbox" checked={includeEmail} disabled={busy} onChange={(e) => check(e.target.checked)} style={{ width: 22, height: 22, flex: '0 0 auto' }} />
          <span>Also save {open.email}. It starts getting this customer&apos;s visit emails, so check the spelling.</span>
        </label>
      )}
      <div style={btnRow}>
        {plan?.effects
          ? <button type="button" disabled={busy} onClick={approve} style={primaryBtn}>Approve</button>
          : <button type="button" disabled={busy} onClick={() => check(false)} style={primaryBtn}>Check and approve</button>}
        <button type="button" disabled={busy} onClick={() => decide('reject', {}, 'Rejected. Nothing was saved.')} style={outlineBtn}>Reject</button>
        {plan && <button type="button" disabled={busy} onClick={() => setState(IDLE)} style={quietBtn}>Cancel</button>}
      </div>
    </section>
  );
}
