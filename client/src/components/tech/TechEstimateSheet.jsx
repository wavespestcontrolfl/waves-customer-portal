import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useFieldPortalClass } from './fieldPortal';
import useIsMobile from '../../hooks/useIsMobile';
import useModalFocus from '../../hooks/useModalFocus';
import { useFeatureFlag } from '../../hooks/useFeatureFlag';
import { sendLocked, sendLockNote, techEstimateRequest, useSendLocks } from './useTechEstimates';
import TechMyEstimates from './TechMyEstimates';
import TechEstimateSend from './TechEstimateSend';
import TechPriceRaiseCard, { evaluateTechRaiseDrafts, initialRaiseDrafts } from './TechPriceRaiseCard';
import { INK, LineList, MUTED, s, Totals } from './techEstimateParts';

// The technician estimate tool's phone screen (GATE_TECH_ESTIMATES, owner 2026-11-09), step 3 of 4: price a quote,
// save it as a draft, read his own. It sends nothing. The server prices; this screen only asks and shows.

const EMPTY_PROSPECT = { firstName: '', lastName: '', phone: '', address: '', city: '', zip: '' };
const PROSPECT_FIELDS = [
  ['firstName', 'First name', 'given-name'],
  ['lastName', 'Last name', 'family-name'],
  ['phone', 'Mobile phone', 'tel'],
  ['address', 'Street address', 'street-address'],
  ['city', 'City', 'address-level2'],
  ['zip', 'ZIP', 'postal-code'],
];
const FACTS = [
  ['homeSqFt', 'Home size', 'sq ft'],
  ['lotSqFt', 'Lot size', 'sq ft'],
  ['stories', 'Stories', ''],
  ['perimeterLF', 'Termite perimeter', 'ft'],
];
const FACT_PHRASE = { homeSqFt: 'the home size', lotSqFt: 'the lot size', stories: 'the number of stories', perimeterLF: 'the termite perimeter' };
const PRICE_CHANGED = 'The price changed. Check it, then save.';
const RAISE_LIST_CHANGED = 'List prices changed. Check the new list prices and re-enter any price raise.';
const PRICE_FAILED = 'Could not get the price. Try again.';
// A dropped save may have landed. Saving again is safe: the server answers the same estimate for the same draft id.
const SAVE_UNKNOWN = 'The app cannot tell if this saved. Tap Save again. It will not save twice.';

// The verdict, in plain words. Only the three server codes are known; anything else reads as the office check.
function reasonLine(code, holdDollars) {
  if (String(code).startsWith('changed_fact:')) {
    return `You changed ${FACT_PHRASE[String(code).slice('changed_fact:'.length)] || 'a measured fact'}.`;
  }
  if (code === 'one_time_over_limit') return `A one-time job over ${holdDollars.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })}.`;
  return 'The office must check this one.';
}

function Verdict({ officeFirst, holdDollars }) {
  if (!officeFirst?.required) return <p role="status" style={{ ...s.card, fontWeight: 500, marginBottom: 12 }}>This estimate is ready. Save it.</p>;
  return (
    <div role="status" style={{ ...s.notice, marginBottom: 12 }}>
      <strong>The office checks this one first.</strong>
      {officeFirst.reasons.map((code) => <div key={code}>{reasonLine(code, holdDollars)}</div>)}
    </div>
  );
}

// One measured fact with a Change control. An edit is only held here until "Update price"; Cancel drops it.
function FactRow({ name, label, unit, fact, edit, onEdit, disabled }) {
  const shown = fact ? `${Number(fact.value).toLocaleString('en-US')}${unit ? ` ${unit}` : ''}` : 'Not set';
  return (
    <div style={{ padding: '2px 0' }}>
      <div style={s.row}>
        <span>{label}: <strong>{shown}</strong>{fact?.source === 'technician' && <span style={{ color: MUTED }}> (you changed it)</span>}</span>
        {edit === undefined && <button type="button" style={s.small} disabled={disabled} aria-label={`Change ${label.toLowerCase()}`} onClick={() => onEdit(name, fact ? String(fact.value) : '')}>Change</button>}
      </div>
      {edit !== undefined && (
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          {/* Locked while a price or a save is out: the answer clears the open changes, so a digit typed in between
              would be dropped without a word. */}
          <input
            aria-label={`New ${label.toLowerCase()}`} inputMode="numeric" style={{ ...s.input, marginBottom: 0, flex: 1, minWidth: 0 }}
            value={edit} disabled={disabled} onChange={(e) => onEdit(name, e.target.value)}
          />
          <button type="button" style={s.small} disabled={disabled} aria-label={`Cancel the change to ${label.toLowerCase()}`} onClick={() => onEdit(name, undefined)}>Cancel</button>
        </div>
      )}
    </div>
  );
}

const NUMBER = /^\d+(\.\d+)?$/;

function factUpdateHint(invalid, raiseHasChanges) {
  if (invalid) return 'Type a number in each changed field, or cancel the change.';
  if (raiseHasChanges) return 'Cancel your unsaved price raise first, then update the measured fact.';
  return 'Update the price to use your change, or cancel it. Then you can save.';
}

function buildRepriceBody(baseBody, pendingFacts, raisePayload, raiseChanged) {
  const next = { ...baseBody };
  if (pendingFacts.length > 0) {
    next.facts = { ...(baseBody.facts || {}), ...Object.fromEntries(pendingFacts.map(([name, v]) => [name, Number(v)])) };
    // Measurement edits move list prices; clear prior price raises so the tech reconfirms against the new list price.
    delete next.priceRaises;
  } else if (raiseChanged) {
    if (raisePayload) next.priceRaises = raisePayload;
    else delete next.priceRaises;
  }
  return next;
}

const toCents = (value) => Math.round(Number(value) * 100);

function listPricesMovedForRaise(prevLines, nextLines, priceRaises) {
  if (!priceRaises || !Array.isArray(prevLines)) return false;
  const prevByService = new Map(prevLines.map((r) => [r.service, toCents(r.listPrice)]));
  const nextByService = new Map((nextLines || []).map((r) => [r.service, r]));
  return Object.keys(priceRaises).some((service) => {
    const prev = prevByService.get(service);
    const next = nextByService.get(service);
    return prev !== undefined && (!next || !next.raisable || toCents(next.listPrice) !== prev);
  });
}

function Quote({ priced, setup, keys, edits, onEdit, onReprice, raiseDrafts, onRaiseChange, onCancelRaises, onSave, busy }) {
  const { answer } = priced;
  // An open change that is not the value this quote was priced with. While one is open the estimate cannot be saved: the
  // save would keep the old value and say nothing, and the office would not get its check. He updates the price with the
  // change, or cancels it. A field that is not a number cannot be priced, so it blocks the update too.
  const unapplied = Object.entries(edits).filter(([name, v]) => !(NUMBER.test(v.trim()) && Number(v) === Number(answer.facts?.[name]?.value)));
  const invalid = unapplied.some(([, v]) => !NUMBER.test(v.trim()));
  const factBlocked = unapplied.length > 0;
  const raiseEval = evaluateTechRaiseDrafts(answer.raisableLines, raiseDrafts);
  const blocked = factBlocked || raiseEval.hasChanges;
  const factUpdateOff = busy || invalid || raiseEval.hasChanges;
  const applyFacts = () => onReprice(unapplied, null, false);
  const applyRaises = () => onReprice([], raiseEval.payload, true);
  return (
    <div>
      <div style={s.card}>
        <LineList lines={answer.lines} />
        <Totals quote={answer} />
      </div>
      {setup?.canRaisePrices === true && (
        <TechPriceRaiseCard
          raisableLines={answer.raisableLines}
          drafts={raiseDrafts}
          evaluation={raiseEval}
          onChange={onRaiseChange}
          onUpdate={applyRaises}
          onCancel={onCancelRaises}
          factBlocked={factBlocked}
          disabled={busy}
        />
      )}
      <div style={s.card}>
        <h4 style={{ margin: '0 0 4px', fontSize: 16, color: INK }}>What the lookup found</h4>
        {FACTS.filter(([name]) => name !== 'perimeterLF' || keys.includes('TERMITE_BAIT')).map(([name, label, unit]) => (
          <FactRow key={name} name={name} label={label} unit={unit} fact={answer.facts?.[name]} edit={edits[name]} onEdit={onEdit} disabled={busy} />
        ))}
        <p style={s.muted}>If you change a measured fact, the office checks the estimate before it goes.</p>
        {factBlocked && (
          <>
            <button type="button" style={{ ...s.secondary, marginTop: 10, marginBottom: 0, opacity: factUpdateOff ? 0.5 : 1 }} disabled={factUpdateOff} onClick={applyFacts}>Update price</button>
            <p role="status" style={s.muted}>{factUpdateHint(invalid, raiseEval.hasChanges)}</p>
          </>
        )}
      </div>
      {/* The verdict is about the priced quote. With a change waiting it would say "ready, save it" over a Save that is off. */}
      {!blocked && <Verdict officeFirst={answer.officeFirst} holdDollars={setup.oneTimeHoldDollars} />}
      <button type="button" style={{ ...s.primary, opacity: busy || blocked ? 0.6 : 1 }} disabled={busy || blocked} onClick={onSave}>{busy ? 'Working…' : 'Save'}</button>
    </div>
  );
}

// The saved confirmation. A ready estimate (no office-first reason) can be texted right here, after the confirm step.
function Saved({ saved, who, needsTextRequest, onMine, onAnother }) {
  const ready = !saved.officeFirst?.required;
  const [note, setNote] = useState(null);
  // The Send button hides itself once the page holds a lock for this estimate (useTechEstimates.js), from this screen
  // or from My estimates. This screen follows the same lock for its own layout.
  useSendLocks();
  const showSend = ready && !sendLocked(saved.id);
  // The words of a send that finished from My estimates, or after he left this screen and came back.
  const shown = note || sendLockNote(saved.id);
  return (
    <div>
      <p role="status" style={{ ...s.card, fontWeight: 500 }}>
        {ready ? 'Saved. Send it now, or later from My estimates.' : 'Saved. The office checks it and sends it.'}
      </p>
      {shown && <div role="status" style={shown.ok ? s.card : s.notice}>{shown.text}</div>}
      {ready && <TechEstimateSend id={saved.id} who={who} needsTextRequest={needsTextRequest} onOutcome={setNote} />}
      <button type="button" style={showSend ? s.secondary : s.primary} onClick={onMine}>My estimates</button>
      <button type="button" style={s.secondary} onClick={onAnother}>Another estimate</button>
    </div>
  );
}

function Problem({ problem, onHandOff }) {
  if (!problem) return null;
  return (
    <div role="alert" style={problem.office ? s.notice : s.error}>
      {problem.text}
      {problem.office && onHandOff && <div><button type="button" style={{ ...s.secondary, marginTop: 10, marginBottom: 0 }} onClick={onHandOff}>Flag it for the office</button></div>}
    </div>
  );
}

// Why a call failed, as words for the technician. The server's own message stands except for the two fixed answers.
// `visit` is true for a quote through a visit: a 404 then means the visit left his route. `final` hides the actions.
// `fallback` is what to say when the server gave no reason.
function problemOf(err, visit, fallback) {
  if (err.status === 422 && err.code === 'office_prices') return { office: true, text: 'The office needs to price this one.' };
  if (err.status === 429 && err.code === 'daily_limit') return { office: true, final: true, text: err.message };
  if (err.status === 404 && visit && err.enabled !== false) return { final: true, text: 'This visit is no longer on your route.' };
  return { text: err.status && err.message ? err.message : fallback };
}

function SubjectSection({ customer, prospect, busy, onProspectChange }) {
  if (customer) {
    return (
      <div style={s.card}>
        <div style={{ fontSize: 16, fontWeight: 700, color: INK }}>{customer.name}</div>
        {customer.address && <div style={{ fontSize: 14, color: MUTED, marginTop: 2 }}>{customer.address}</div>}
      </div>
    );
  }
  return (
    <div>
      <p style={{ ...s.muted, margin: '0 0 10px' }}>A new person. Get their mobile phone and address.</p>
      {PROSPECT_FIELDS.map(([key, label, autoComplete]) => (
        <label key={key} style={s.label}>
          {label}
          <input
            autoComplete={autoComplete} disabled={busy} style={{ ...s.input, marginTop: 4, fontWeight: 400 }}
            inputMode={key === 'phone' ? 'tel' : key === 'zip' ? 'numeric' : undefined}
            value={prospect[key]} onChange={(e) => onProspectChange(key, e.target.value)}
          />
        </label>
      ))}
    </div>
  );
}

function ServicesPicker({ services, keys, busy, onToggle }) {
  return (
    <fieldset style={{ border: 'none', padding: 0, margin: '0 0 14px' }} disabled={busy}>
      <legend style={s.label}>Services</legend>
      {services.map((svc) => (
        <label key={svc.key} className="tf-estimate-service">
          <input
            type="checkbox" style={{ width: 20, height: 20 }} checked={keys.includes(svc.key)}
            onChange={(e) => onToggle(svc.key, e.target.checked)}
          />
          {svc.label}
        </label>
      ))}
    </fieldset>
  );
}

function NewEstimate({ setup, customer, service, onHandOff, onMine }) {
  const handOffAllowed = useFeatureFlag('commission_sold_by', false);
  const [prospect, setProspect] = useState(EMPTY_PROSPECT);
  const [keys, setKeys] = useState([]);
  const [priced, setPriced] = useState(null); // { body, answer, draftId }: one id for each priced quote
  const [edits, setEdits] = useState({});
  const [raiseDrafts, setRaiseDrafts] = useState({});
  const [problem, setProblem] = useState(null);
  const [notice, setNotice] = useState('');
  const [saved, setSaved] = useState(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);

  const typed = Object.fromEntries(Object.entries(prospect).map(([k, v]) => [k, v.trim()]));
  const reset = () => { setPriced(null); setEdits({}); setRaiseDrafts({}); setNotice(''); setProblem(null); };
  const run = async (work) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setProblem(null);
    try { await work(); } finally { inFlight.current = false; setBusy(false); }
  };
  const applyPriced = (body, answer, note = '') => {
    setPriced({ body, answer, draftId: crypto.randomUUID() });
    setEdits({});
    setRaiseDrafts(initialRaiseDrafts(answer.raisableLines));
    setNotice(note);
  };
  const price = (body, note = '', prevRaisableLines = null) => run(async () => {
    try {
      const answer = await techEstimateRequest('/price', { method: 'POST', body });
      if (listPricesMovedForRaise(prevRaisableLines, answer.raisableLines, body.priceRaises)) {
        const { priceRaises: _dropped, ...cleanBody } = body;
        const cleanAnswer = await techEstimateRequest('/price', { method: 'POST', body: cleanBody });
        applyPriced(cleanBody, cleanAnswer, RAISE_LIST_CHANGED);
        return;
      }
      applyPriced(body, answer, note);
    } catch (err) { setProblem(problemOf(err, Boolean(customer), PRICE_FAILED)); }
  });

  const getPrice = () => {
    if (!customer && ['firstName', 'phone', 'address', 'zip'].some((k) => !typed[k])) {
      setProblem({ text: 'First name, phone, address and ZIP are required.' });
      return;
    }
    if (keys.length === 0) { setProblem({ text: 'Pick at least one service.' }); return; }
    reset();
    price({ ...(customer ? { visitId: customer.visitId } : { prospect: typed }), services: keys });
  };
  const repricePending = (pendingFacts, raisePayload, raiseChanged) => {
    const clearedRaise = pendingFacts.length > 0 && Boolean(priced.body.priceRaises);
    const note = clearedRaise ? 'Measured facts updated. Review the new list prices and re-enter any price raise.' : '';
    price(buildRepriceBody(priced.body, pendingFacts, raisePayload, raiseChanged), note, priced.answer.raisableLines);
  };
  const handleRaiseChange = (serviceKey, patch) => setRaiseDrafts((cur) => ({ ...cur, [serviceKey]: { targetPrice: '', reason: '', ...cur[serviceKey], ...patch } }));
  const save = () => run(async () => {
    try {
      const result = await techEstimateRequest('', { method: 'POST', body: { ...priced.body, clientDraftId: priced.draftId, digest: priced.answer.digest } });
      setSaved(result);
    } catch (err) {
      if (err.status === 409 && err.code === 'price_changed') {
        try {
          const { priceRaises: hadRaises, ...baseBody } = priced.body;
          const retryBody = hadRaises ? baseBody : priced.body;
          const answer = await techEstimateRequest('/price', { method: 'POST', body: retryBody });
          applyPriced(retryBody, answer, hadRaises ? RAISE_LIST_CHANGED : PRICE_CHANGED);
        } catch (again) { setProblem(problemOf(again, Boolean(customer), PRICE_FAILED)); }
        return;
      }
      setProblem(problemOf(err, Boolean(customer), SAVE_UNKNOWN));
    }
  });

  if (saved) return <Saved saved={saved} who={customer ? customer.name : [typed.firstName, typed.lastName].filter(Boolean).join(' ')} needsTextRequest={!customer} onMine={onMine} onAnother={() => { setSaved(null); setKeys([]); setProspect(EMPTY_PROSPECT); reset(); }} />;
  const canHandOff = customer ? true : handOffAllowed;
  return (
    <div>
      <SubjectSection
        customer={customer}
        prospect={prospect}
        busy={busy}
        onProspectChange={(key, value) => { setProspect((p) => ({ ...p, [key]: value })); reset(); }}
      />
      <ServicesPicker
        services={setup.services}
        keys={keys}
        busy={busy}
        onToggle={(key, checked) => { setKeys((k) => (checked ? [...k, key] : k.filter((x) => x !== key))); reset(); }}
      />
      {notice && <div role="status" style={s.notice}>{notice}</div>}
      <Problem problem={problem} onHandOff={canHandOff ? () => onHandOff({ service, prospect: customer ? null : typed }) : null} />
      {problem?.final ? null : priced ? (
        <Quote priced={priced} setup={setup} keys={priced.body.services} edits={edits} busy={busy} onSave={save} onReprice={repricePending}
          raiseDrafts={raiseDrafts} onRaiseChange={handleRaiseChange}
          onCancelRaises={() => setRaiseDrafts(initialRaiseDrafts(priced.answer.raisableLines))}
          onEdit={(name, value) => setEdits(({ [name]: _dropped, ...rest }) => (value === undefined ? rest : { ...rest, [name]: value }))} />
      ) : (
        <button type="button" style={{ ...s.primary, opacity: busy ? 0.6 : 1 }} disabled={busy} onClick={getPrice}>{busy ? 'Getting the price…' : 'Get price'}</button>
      )}
    </div>
  );
}

// `service` is the visit it was opened from (null from the general entry: a new person, or My estimates).
export default function TechEstimateSheet({ setup, service = null, onClose, onHandOff }) {
  const fieldPortalClass = useFieldPortalClass();
  const isMobile = useIsMobile();
  const dialogRef = useModalFocus(true, onClose);
  const [tab, setTab] = useState('new');
  const customerId = service && (service.customer_id || service.customerId);
  const customer = customerId
    ? { visitId: service.id, name: service.customerName || service.customer_name || 'Customer', address: service.address || '' }
    : null;
  const portalClass = [fieldPortalClass, 'tech-estimate-sheet'].filter(Boolean).join(' ');
  return createPortal(
    <div ref={dialogRef} className={portalClass} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Estimate" style={{
      position: 'fixed', inset: 0, zIndex: 9999, fontFamily: '"Roboto", system-ui, sans-serif',
      display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(9,9,11,0.56)',
    }} onClick={onClose}>
      <div onClick={(e) => e.stopPropagation()} style={{
        background: 'var(--tf-surface, #ffffff)', color: 'var(--tf-body, #111827)', border: isMobile ? 'none' : '1px solid var(--tf-line, #d7e4ef)',
        borderRadius: isMobile ? 0 : 14, width: isMobile ? '100%' : '90%', maxWidth: isMobile ? 'none' : 520,
        height: isMobile ? '100%' : undefined, maxHeight: '100%', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', overflow: 'hidden',
        paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)',
        paddingLeft: 'env(safe-area-inset-left, 0px)', paddingRight: 'env(safe-area-inset-right, 0px)', boxShadow: '0 20px 60px rgba(9,9,11,0.24)',
      }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexShrink: 0, padding: '12px 16px 8px' }}>
          <h3 style={{ margin: 0, fontSize: 18, fontWeight: 700, color: INK }}>Estimate</h3>
          <button type="button" aria-label="Close" onClick={onClose} style={{
            minWidth: 48, minHeight: 48, borderRadius: 999, background: 'var(--tf-surface, #ffffff)',
            border: '1px solid var(--tf-line-strong, #bfd2e2)', fontSize: 22, lineHeight: 1, cursor: 'pointer', color: INK, flexShrink: 0,
          }}>&times;</button>
        </div>
        <div style={{ display: 'flex', flexWrap: 'nowrap', gap: 8, padding: '0 16px 12px', flexShrink: 0, overflowX: 'auto' }}>
          {[['new', 'New estimate'], ['mine', 'My estimates']].map(([key, label]) => (
            <button key={key} type="button" aria-pressed={tab === key} onClick={() => setTab(key)} style={{
              flex: '1 0 0', minHeight: 48, padding: '0 12px', borderRadius: 10, fontSize: 14, fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap',
              border: tab === key ? '1px solid var(--tf-ocean, #065a8c)' : '1px solid var(--tf-line-strong, #bfd2e2)',
              background: tab === key ? 'var(--tf-ocean, #065a8c)' : 'var(--tf-surface, #ffffff)',
              color: tab === key ? 'var(--tf-on-ocean, #ffffff)' : INK,
            }}>{label}</button>
          ))}
        </div>
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '0 16px 24px' }}>
          {/* Kept mounted while My estimates is open, so a priced quote is not lost. */}
          <div hidden={tab !== 'new'}>
            <NewEstimate setup={setup} customer={customer} service={service} onMine={() => setTab('mine')} onHandOff={onHandOff} />
          </div>
          {tab === 'mine' && <TechMyEstimates />}
        </div>
      </div>
    </div>,
    document.body,
  );
}
