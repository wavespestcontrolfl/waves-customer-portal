// admin-ui-standard: v1
// Every entrance of a neighborhood with its boxes, or only a new one's, and one Save for all of them.
import { useEffect, useState } from 'react';
import { FormCard } from '../../../components/staffDocuments/FormParts';
import { ActionFeedback, Button, Checkbox, Field, Input, Select, Textarea } from '../../../components/ui';
import { adminFetch } from '../../../utils/admin-fetch';
import { KINDS, bodyOf, formOf, gatesPath, isChanged, mapHref, ownBodyOf, reason } from './gateWords';

const addEntrance = (hoodId, form, own) => adminFetch(`${gatesPath(own)}/${hoodId}/entries`, { method: 'POST', body: JSON.stringify((own ? ownBodyOf : bodyOf)(form)) });
const changeEntrance = (id, form, own) => adminFetch(`${gatesPath(own)}/entries/${id}`, { method: 'PATCH', body: JSON.stringify((own ? ownBodyOf : bodyOf)(form)) });
const retireEntrance = (id) => adminFetch(`/admin/neighborhood-access/entries/${id}`, { method: 'PATCH', body: JSON.stringify({ action: 'retire' }) });

const blank = (first) => ({ gateLabel: first ? 'Main gate' : '', accessType: 'keypad', code: '', instructions: '', gateLocation: '', unconfirmed: false });

// A technician's have a name and a keypad code: the kind, the instructions and the map point are the office's.
function EntranceFields({ form, own, onChange }) {
  // A leading space never gets in, so a box of spaces is an empty one and the browser asks for it.
  const typed = (key) => (event) => onChange({ ...form, [key]: event.target.value.trimStart() });
  const box = (key, props) => <Input value={form[key]} onChange={typed(key)} autoComplete="off" {...props} />;
  return (
    <>
      <div className={own ? 'grid gap-4' : 'grid gap-4 md:grid-cols-2'}>
        <Field label="Name">{box('gateLabel', { maxLength: 60, required: true })}</Field>
        {!own && <Field label="Type">
          <Select value={form.accessType} onChange={typed('accessType')}>
            {Object.entries(KINDS).map(([kind, label]) => <option key={kind} value={kind}>{label}</option>)}
          </Select>
        </Field>}
      </div>
      {form.accessType === 'keypad' ? <Field label="Code">{box('code', { maxLength: 100, required: true })}</Field> : (
        <Field label="How to get in" help={form.accessType === 'pass' ? 'Never the pass or QR code itself.' : undefined}>
          <Textarea rows={3} value={form.instructions} onChange={typed('instructions')} maxLength={1000} required />
        </Field>
      )}
      {!own && <Field label="Map point for directions">{box('gateLocation', { maxLength: 2048, placeholder: 'Google Maps link or 27.4321, -82.4567' })}</Field>}
    </>
  );
}

// Where the boxes of a new entrance are kept. The others are under their own id, from the first thing typed in them.
const NEW = 'new';

// What Save sends. A neighborhood has one map point, so an entrance that gives it up goes before one that takes it. Each has
// the `name` its card shows, for a refusal.
function changesOf(hoodId, changed, drafts, added, own) {
  const edits = changed.map((entry) => ({ key: entry.id, name: entry.gateLabel, form: drafts[entry.id], send: () => changeEntrance(entry.id, drafts[entry.id], own) }));
  const pinned = ({ form }) => Boolean(form.gateLocation.trim());
  return [...edits.filter((edit) => !pinned(edit)), ...edits.filter(pinned),
    ...(added ? [{ key: NEW, name: drafts[NEW].gateLabel.trim() || 'New entrance', send: () => addEntrance(hoodId, drafts[NEW], own) }] : [])];
}

/** `adding` shows only the boxes of a new entrance. `onDone` after everything was saved, `onBack` for the way out. `once` lets one
 *  thing at a time happen to the neighborhood. */
export default function EntranceForms({ hood: { id, entries: all }, own = false, adding, ask, once, onUnsaved, onChanged, onDone, onBack }) {
  const entries = own ? all.filter(({ accessType }) => accessType === 'keypad') : all;
  const [start] = useState(() => blank(!all.length));
  const [drafts, setDrafts] = useState(adding ? { [NEW]: start } : {});
  const [state, setState] = useState({}); // { busy, failed, why }: 'save', or the entrance being retired
  const setDraft = (key, form) => setDrafts((had) => ({ ...had, [key]: form }));
  const changed = entries.filter((entry) => isChanged(drafts[entry.id], formOf(entry)));
  const added = isChanged(drafts[NEW], start);
  const unsaved = changed.length > 0 || added;
  useEffect(() => { onUnsaved(unsaved); return () => onUnsaved(false); }, [unsaved, onUnsaved]);

  const save = (event) => {
    event.preventDefault();
    return once(async () => {
      setState({ busy: 'save' });
      const changes = changesOf(id, changed, drafts, added, own);
      const saved = [];
      try {
        for (const { key, send } of changes) { await send(); saved.push(key); }
      } catch (error) {
        const { key, name } = changes[saved.length];
        // Changed or retired by somebody else meanwhile (409), or gone (404): what is on file is read again.
        if (saved.length || [404, 409].includes(error.status)) await onChanged();
        // Another code is on file by now: its box shows that one, not what was typed over the old one.
        for (const settled of error.code === 'entry_changed' ? [...saved, key] : saved) setDraft(settled);
        setState({ failed: 'save', why: `${name} was not saved. ${reason(error)}` });
        return;
      }
      await onChanged();
      onDone();
    });
  };

  const retire = (entry) => once(async () => {
    if (!(await ask(`Retire ${entry.gateLabel}? It stops showing to staff and is kept for history.`, { confirmLabel: 'Retire' }))) return;
    setState({ busy: entry.id });
    try {
      await retireEntrance(entry.id);
      await onChanged();
      setState({});
      if (!added && changed.every((other) => other === entry)) onDone();
    } catch (error) {
      setState({ failed: entry.id, why: `Not retired. ${reason(error)}` });
    }
  });

  // Its empty Name would hold back Save for the others.
  const dropNew = async () => { if (!added || await ask('Discard the new entrance?', { confirmLabel: 'Discard' })) setDraft(NEW); };

  const failure = (key) => state.failed === key && <ActionFeedback error>{state.why}</ActionFeedback>;
  return (
    <form onSubmit={save}>
      <fieldset disabled={Boolean(state.busy)} className="m-0 min-w-0 space-y-5 border-0 p-0">
        {!adding && entries.map((entry) => (
          <FormCard key={entry.id} title={entry.gateLabel}>
            <EntranceFields own={own} form={drafts[entry.id] || formOf(entry)} onChange={(form) => setDraft(entry.id, form)} />
            {failure(entry.id)}
            {!own && <div className="flex flex-wrap items-center gap-2">
              <Button variant="ghost" aria-label={`Retire ${entry.gateLabel}`} loading={state.busy === entry.id} onClick={() => retire(entry)}>Retire</Button>
              {entry.gateLocation && <a href={mapHref(entry.gateLocation)} target="_blank" rel="noopener noreferrer" className="flex min-h-11 items-center px-3 text-zinc-900 underline underline-offset-2 u-focus-ring">Map</a>}
            </div>}
          </FormCard>
        ))}
        {drafts[NEW] ? (
          <FormCard title="New entrance">
            <EntranceFields own={own} form={drafts[NEW]} onChange={(form) => setDraft(NEW, form)} />
            <Checkbox id="entrance-unconfirmed" label="I have not seen this work" checked={drafts[NEW].unconfirmed} onChange={(event) => setDraft(NEW, { ...drafts[NEW], unconfirmed: event.target.checked })} />
            {!adding && <div><Button variant="ghost" aria-label="Cancel new entrance" onClick={dropNew}>Cancel</Button></div>}
          </FormCard>
        ) : <Button className="w-full" onClick={() => setDraft(NEW, start)}>Add</Button>}
        {failure('save')}
        <div className="grid grid-cols-2 gap-2">
          <Button type="submit" loading={state.busy === 'save'} disabled={!unsaved}>Save</Button>
          <Button variant="ghost" onClick={onBack}>Back</Button>
        </div>
      </fieldset>
    </form>
  );
}
