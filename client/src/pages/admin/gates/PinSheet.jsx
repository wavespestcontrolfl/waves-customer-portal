// admin-ui-standard: v1
// One entrance on the map: where it is, how it opens, and whether routes may use it (owner 2026-12-19).
import { useRef, useState } from 'react';
import { InfoSheet } from '../../../components/protocols/SheetRows';
import { ActionFeedback, Button, Checkbox, Field, Input, Select } from '../../../components/ui';
import { useAdminDialogs } from '../../../hooks/useAdminDialogs';
import useOneAtATime from '../../../hooks/useOneAtATime';
import { adminFetch } from '../../../utils/admin-fetch';
import PinMap from './PinMap';
import { mapHref, reason } from './gateWords';
import { ANSWERS, HOURS, PIN_KINDS, PIN_STATES, ofKind, pinBody, pinForm, pointOf, pointText, waitsForOffice } from './pinWords';

const addPin = (hoodId, body) => adminFetch(`/admin/community-gates/neighborhoods/${hoodId}/gates`, { method: 'POST', body: JSON.stringify(body) });
export const changePin = (id, body) => adminFetch(`/admin/community-gates/gates/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
const deletePin = (id) => adminFetch(`/admin/community-gates/gates/${id}`, { method: 'DELETE' });

const Options = ({ of }) => Object.entries(of).map(([key, it]) => <option key={key} value={key}>{it.label || it}</option>);

function PinFields({ form, onChange, badPoint }) {
  // A leading space never gets in, so a box of spaces is an empty one and the browser asks for it.
  const typed = (key) => ({ value: form[key], onChange: (event) => onChange({ [key]: event.target.value.trimStart() }) });
  const ticked = (key) => ({ checked: form[key], onChange: (event) => onChange({ [key]: event.target.checked }) });
  const hours = form.hours === 'other' ? { ...HOURS, other: 'Other hours' } : HOURS;
  return (
    <>
      <Field label="Name"><Input {...typed('label')} maxLength={80} required /></Field>
      <Field label="Type">
        <Select value={form.accessKind} onChange={(event) => onChange(ofKind(form, event.target.value))}><Options of={PIN_KINDS} /></Select>
      </Field>
      {form.accessKind !== 'resident_only' && <>
        <Field label="Status"><Select {...typed('status')}><Options of={PIN_STATES} /></Select></Field>
        <div className="flex gap-6">
          <Checkbox id="pin-entry" label="Entry" {...ticked('entryOk')} />
          <Checkbox id="pin-exit" label="Exit" {...ticked('exitOk')} />
        </div>
      </>}
      <Field label="Hours"><Select {...typed('hours')}><Options of={hours} /></Select></Field>
      <Field label="Lane note" help="Never a code."><Input {...typed('laneNote')} maxLength={240} /></Field>
      <Field label="Map point" error={badPoint && 'Type it as two numbers, like 27.4321, -82.4567.'}><Input {...typed('point')} inputMode="text" autoComplete="off" required /></Field>
    </>
  );
}

/** Without `pin` it is a new entrance of `hood`. `onDone` closes it after a change was saved and the list was read again. */
export default function PinSheet({ hood, pin, onChanged, onDone, onClose }) {
  const [start] = useState(() => pinForm(pin));
  const [form, setForm] = useState(start);
  const [state, setState] = useState({}); // { busy, failed, badPoint }: the button that was tapped, or why it did not work
  const { ask, dialog } = useAdminDialogs();
  const once = useOneAtATime();
  const boxes = useRef(null);
  const point = pointOf(form.point);
  const changed = Object.keys(form).some((key) => form[key] !== start[key]);
  // The boxes are held while a change is on its way, and so is a point picked on the map then.
  const change = (some) => { if (state.busy) return; setState({}); setForm((had) => ({ ...had, ...some })); };

  const send = async (button, refused, act) => {
    setState({ busy: button });
    try {
      await act();
      await onChanged();
      onDone();
    } catch (error) {
      setState({ failed: `${refused} ${reason(error)}` });
    }
  };
  // An answer goes alone, or with what else was changed here: then the boxes are checked as Save checks them.
  const save = (button, answer) => once(async () => {
    if (answer && changed && !boxes.current.reportValidity()) return;
    if (changed && !point) { setState({ badPoint: true }); return; }
    const body = { ...(changed && pinBody(form)), ...answer };
    await send(button, 'Not saved.', () => (pin ? changePin(pin.id, body) : addPin(hood.id, body)));
  });
  const remove = () => once(async () => {
    if (await ask(`Delete ${pin.label}?`, { confirmLabel: 'Delete' })) await send('Delete', 'Not deleted.', () => deletePin(pin.id));
  });
  const leave = async () => { if (!changed || await ask('Leave without saving?', { confirmLabel: 'Leave' })) onClose(); };

  return (
    <InfoSheet title={pin ? pin.label : 'New entrance'} note={hood.name} swipeToClose={false} onClose={leave}>
      {dialog}
      <form ref={boxes} onSubmit={(event) => { event.preventDefault(); save('Save'); }}>
        <fieldset disabled={Boolean(state.busy)} className="m-0 min-w-0 space-y-5 border-0 p-0">
          <PinMap point={point} onPick={(picked) => change({ point: pointText(picked) })} />
          {/* The answers of an entrance that waits, until the boxes say it does not: Resident only cannot be verified. */}
          {pin && waitsForOffice(pin) && waitsForOffice(form) && (
            <div className="grid grid-cols-3 gap-2">
              {Object.entries(ANSWERS).map(([name, answer]) => <Button key={name} className="px-2" loading={state.busy === name} onClick={() => save(name, answer)}>{name}</Button>)}
            </div>
          )}
          <PinFields form={form} onChange={change} badPoint={state.badPoint} />
          {state.failed && <ActionFeedback error>{state.failed}</ActionFeedback>}
          <Button type="submit" className="w-full" loading={state.busy === 'Save'} disabled={!changed}>Save</Button>
          {pin && (
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="ghost" loading={state.busy === 'Delete'} onClick={remove}>Delete</Button>
              <a href={mapHref(pin)} target="_blank" rel="noopener noreferrer" className="flex min-h-11 items-center px-3 text-zinc-900 underline underline-offset-2 u-focus-ring">Map</a>
            </div>
          )}
        </fieldset>
      </form>
    </InfoSheet>
  );
}
