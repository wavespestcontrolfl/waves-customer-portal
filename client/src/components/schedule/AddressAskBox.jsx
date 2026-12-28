// admin-ui-standard: v1
// The "check this address" box and its buttons, on New Appointment, the estimate
// screen and a booked visit. The server decides what is wrong and which buttons
// apply (server/services/address-ask-notice.js) and judges again on every tap
// (address-pick.js, address-ask-confirm.js); this shows the answer and sends the
// choice. Keep, No unit and Confirm are one tap. Change always shows the confirm card first.
import { useEffect, useState } from 'react';
import { Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input } from '../ui';
import { useCanAccessCalls, useIsTechnicianLogin } from '../../hooks/useStaffCallAccess';
import { addressAskQuery, formatPickedAddress } from '../../lib/addressAsks';
import { adminFetch } from '../../utils/admin-fetch';

const FIELDS = [['line1', 'Street'], ['line2', 'Unit (if any)'], ['city', 'City'], ['zip', 'ZIP']];
const OUTLINE = { className: 'border-zinc-400', style: { borderWidth: 1, borderStyle: 'solid', height: 'auto', minHeight: 44, whiteSpace: 'normal' } };
const DONE = ['completed', 'cancelled', 'skipped', 'no_show'];
const visitText = (v) => `${new Date(`${v.date}T12:00:00`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })} · ${v.service}`;

function VisitList({ title, visits }) {
  if (!visits.length) return null;
  return (
    <div className="text-14 text-zinc-900">
      <div className="font-medium">{title}</div>
      <ul className="m-0 mt-1 pl-5">{visits.slice(0, 6).map((v) => <li key={v.id}>{visitText(v)}</li>)}</ul>
      {visits.length > 6 && <div className="mt-1">and {visits.length - 6} more</div>}
    </div>
  );
}

/** Below the fields: what else this save touches. */
function WhatMoves({ onEstimate, preview, failed, title }) {
  if (onEstimate) return <div className="text-14 text-zinc-900">This changes this estimate only, not the customer&apos;s file.</div>;
  if (!preview) return failed ? null : <div role="status" className="text-14">Checking booked visits…</div>;
  return (
    <>
      <VisitList title={title} visits={preview.visits} />
      <VisitList title="Already under way, so this does not move it. Call the technician:" visits={preview.under_way || []} />
      {!preview.visits.length && <div className="text-14 text-zinc-900">No booked visits to move.</div>}
      <div className="text-14 text-zinc-600">Finished visits keep the old address. The customer is not texted.</div>
    </>
  );
}

/** After a save that left visits behind. */
function LeftBehind({ visits, onClose }) {
  return (
    <Dialog open onClose={onClose} size="sm" layer={10050}>
      <DialogHeader><DialogTitle>Address saved</DialogTitle></DialogHeader>
      <DialogBody><VisitList title="These visits did not move. Open each one and check its address:" visits={visits} /></DialogBody>
      <DialogFooter><Button density="comfortable" onClick={onClose}>Done</Button></DialogFooter>
    </Dialog>
  );
}

const CARD = {
  change: { title: 'Change the address?', visits: 'These booked visits move to the new address:' },
  unit: { title: 'Add this unit?', visits: 'These booked visits get the unit number:' },
};

/** The confirm card: what is saved now, what it becomes, and which booked visits move. */
function ChangeAddressCard({ notice, start, send, changeNote, onCancel, onSaved }) {
  const card = CARD[notice.kind] || CARD.change;
  const onEstimate = notice.edit === 'estimate';
  const [address, setAddress] = useState(start);
  const [preview, setPreview] = useState(onEstimate ? { visits: [] } : null);
  const [state, setState] = useState({ busy: false, error: '', left: null });
  useEffect(() => {
    if (onEstimate) return undefined;
    let live = true;
    adminFetch(`/admin/triage/${notice.cardId}/address-change`)
      .then((found) => { if (live) setPreview(found); })
      .catch((err) => { if (live) setState((s) => ({ ...s, error: err.message })); });
    return () => { live = false; };
  }, [notice.cardId, onEstimate]);

  // A street Google did not confirm is never the easy tap: saving it exactly as heard takes a plain "Save anyway".
  const asHeard = Boolean(notice.choices) && !notice.choices.ready && address.line1.trim() === start.line1;
  const save = async () => {
    setState({ busy: true, error: '', left: null });
    try {
      const saved = onEstimate ? { address, moved: [], left: [] } : await send(notice.kind === 'unit' ? 'unit' : 'change', { address, from: preview.from });
      if (saved.left.length) setState({ busy: false, error: '', left: { address, left: saved.left } });
      else onSaved({ address });
    } catch (err) {
      setState({ busy: false, error: err.message, left: null });
    }
  };

  if (state.left) return <LeftBehind visits={state.left.left} onClose={() => onSaved(state.left)} />;
  return (
    <Dialog open onClose={state.busy ? () => {} : onCancel} size="sm" layer={10050}>
      <DialogHeader><DialogTitle>{card.title}</DialogTitle></DialogHeader>
      <DialogBody className="flex flex-col gap-3">
        <div className="text-14 text-zinc-900">Now: {formatPickedAddress(notice.selected)}</div>
        {asHeard && <div role="status" className="text-14 text-alert-fg">Google could not confirm {start.line1}. Fix the spelling, or check it with the customer.</div>}
        {FIELDS.map(([key, label]) => (
          <Field key={key} label={label}>
            <Input value={address[key]} density="comfortable" autoComplete="off" inputMode={key === 'zip' ? 'numeric' : undefined}
              onChange={(e) => setAddress({ ...address, [key]: e.target.value })} />
          </Field>
        ))}
        {changeNote && <div className="text-14 text-zinc-900">{changeNote}</div>}
        <WhatMoves onEstimate={onEstimate} preview={preview} failed={Boolean(state.error)} title={card.visits} />
        {state.error && <div role="alert" className="text-14 text-alert-fg">{state.error}</div>}
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" density="comfortable" disabled={state.busy} onClick={onCancel}>Cancel</Button>
        <Button variant={asHeard ? 'ghost' : 'primary'} density="comfortable" {...(asHeard ? OUTLINE : {})}
          loading={state.busy} disabled={state.busy || !preview} onClick={save}>{asHeard ? 'Save anyway' : 'Save address'}</Button>
      </DialogFooter>
    </Dialog>
  );
}

/** What the box says. Two different addresses get a line each. */
function AskText({ notice, picksHome }) {
  const { choices } = notice;
  return (
    <>
      <strong>{notice.heading}</strong>
      <div className="mt-1" style={{ whiteSpace: 'pre-line' }}>{notice.message}</div>
      {notice.kind === 'unit' && notice.edit === 'estimate' && <div className="mt-1">A lookup here may be the whole building, not the unit.</div>}
      {notice.confirm && <div className="mt-1">Tap Confirm only after you check it with the customer.</div>}
      {choices?.homeId && <div className="mt-1">{picksHome ? 'Changing picks that saved home. Nothing on file changes.' : 'That is another saved home. To use it, edit the visit and pick it under Service address.'}</div>}
    </>
  );
}

const IDLE = { busy: false, error: '', stale: false, changing: null };
const LABELS = {
  confirm: () => 'Confirm',
  keep: (n) => `Keep ${n.choices.keep}`, use_home: (n) => `Change to ${n.choices.change}`,
  change: (n) => (n.choices ? `Change to ${n.choices.change}` : 'Edit the address'), unit: () => 'Add the unit', no_unit: () => 'No unit',
};

/**
 * customerId: whose box this is, for Confirm (the server offers it as notice.confirm).
 * where: { property_id } | { service_address } | { service_id }, the same place the notice was asked about.
 * changeNote: what else a change does on this screen, said on the confirm card.
 * onChanged(address) puts a saved change on the screen; onSettled() then reads the box again. onUseHome(id) picks one of `homes`; a home not in that list gets no button.
 */
export default function AddressAskBox({ notice, customerId, where, changeNote, onChanged, onSettled, homes = [], onUseHome, disabled = false, boxRef, className }) {
  const canOpenCall = useCanAccessCalls();
  const [state, setState] = useState(IDLE);
  const [unit, setUnit] = useState('');
  // Another question starts fresh. Reset while rendering, never in an effect: an effect runs after
  // the box is on screen, and closes a card opened in between.
  const question = `${notice.cardId}|${notice.message}`;
  const [asked, setAsked] = useState(question);
  if (asked !== question) { setAsked(question); setState(IDLE); setUnit(''); }

  const send = (choice, more = {}) => adminFetch(`/admin/triage/${notice.cardId}/address-pick`, {
    method: 'POST', body: JSON.stringify({ choice, seen: notice.message, ...where, ...more }),
  });
  const confirm = () => adminFetch('/admin/triage/confirm-address', {
    method: 'POST', body: JSON.stringify({ customer_id: customerId, ...where, ...notice.confirm }),
  });
  const settle = async (save) => {
    setState({ ...IDLE, busy: true });
    try {
      await save();
      onSettled();
    } catch (err) {
      setState({ ...IDLE, error: err.message, stale: err.status === 409 });
    }
  };
  const blank = { line1: '', line2: '', city: '', zip: '' };
  const start = { ...blank, ...Object.fromEntries(Object.entries(notice.choices?.address || notice.selected).filter(([key, value]) => key in blank && value)) };
  const act = {
    confirm: () => settle(confirm), keep: () => settle(() => send('keep')), no_unit: () => settle(() => send('no_unit')), use_home: () => onUseHome(notice.choices.homeId),
    change: () => setState((s) => ({ ...s, changing: start })), unit: () => setState((s) => ({ ...s, changing: { ...start, line2: unit.trim() } })),
  };
  const picksHome = homes.some((home) => home.id === notice.choices?.homeId);
  const actions = [notice.confirm && 'confirm', ...notice.actions].filter((action) => action && (action !== 'use_home' || picksHome));

  return (
    <div ref={boxRef} role="alert" tabIndex={-1} data-testid="address-ask-box" className={`border-alert-fg bg-white text-zinc-900 ${className || ''}`}
      style={{ marginTop: 10, padding: 12, borderRadius: 8, borderWidth: 1, borderStyle: 'solid', fontSize: 14, lineHeight: 1.45, overflowWrap: 'anywhere' }}>
      <AskText notice={notice} picksHome={picksHome} />
      {actions.includes('unit') && (
        <Field label="Unit number" className="mt-2">
          <Input value={unit} density="comfortable" autoComplete="off" onChange={(e) => setUnit(e.target.value)} />
        </Field>
      )}
      <div className={`mt-2 grid gap-2 ${actions.includes('unit') ? 'grid-cols-2' : ''}`}>
        {actions.map((action) => (
          <Button key={action} variant="ghost" density="comfortable" {...OUTLINE}
            disabled={disabled || state.busy || (action === 'unit' && !unit.trim())} onClick={act[action]}>{LABELS[action](notice)}</Button>
        ))}
        {canOpenCall && notice.callId && (
          <a href={`/admin/communications#tab=calls&call=${encodeURIComponent(notice.callId)}`} target="_blank" rel="noopener noreferrer"
            className="text-zinc-900" style={{ gridColumn: '1 / -1', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', minHeight: 44, textDecoration: 'underline' }}>Open the call</a>
        )}
      </div>
      {state.error && <div role="alert" className="mt-2 text-alert-fg">{state.error}</div>}
      {state.stale && <Button variant="ghost" density="comfortable" {...OUTLINE} onClick={onSettled}>Show the latest</Button>}
      {state.changing && (
        <ChangeAddressCard notice={notice} start={state.changing} send={send} changeNote={changeNote} onCancel={() => setState((s) => ({ ...s, changing: null }))}
          onSaved={({ address }) => { setState((s) => ({ ...s, changing: null })); onChanged?.(address); onSettled(); }} />
      )}
    </div>
  );
}

/** On a visit already booked: only a real mismatch, only while the visit is still ahead, only for the office.
 * onChanged: the address on the screen is old now. homes and onUseHome: only where the visit's own home can be picked. */
export function VisitAddressAsk({ visitId, customerId, status, ...box }) {
  const office = !useIsTechnicianLogin();
  const [round, setRound] = useState(0);
  const [found, setFound] = useState(null);
  const asks = office && visitId && customerId && !DONE.includes(status);
  const key = `${visitId}|${customerId}|${round}`;
  useEffect(() => {
    if (!asks) return undefined;
    const controller = new AbortController();
    adminFetch(`/admin/triage?${addressAskQuery({ customerId, visitId })}`, { signal: controller.signal })
      .then((data) => { if (!controller.signal.aborted) setFound({ key, notice: data.address_notice }); })
      // The visit still opens; New Appointment and the Triage Inbox show the same card.
      .catch(() => {});
    return () => controller.abort();
  }, [asks, visitId, customerId, key]);
  const notice = asks && found?.key === key ? found.notice : null;
  if (notice?.kind !== 'differs') return null;
  return <AddressAskBox {...box} notice={notice} customerId={customerId} where={{ service_id: visitId }} onSettled={() => setRound((n) => n + 1)} />;
}
