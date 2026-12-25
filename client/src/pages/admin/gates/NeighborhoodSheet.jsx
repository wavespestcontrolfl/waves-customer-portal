// admin-ui-standard: v1
// One neighborhood: its entrances with their codes, and the homes in it (owner 2026-12-24). Edit opens the boxes of its entrances, its
// other names, and the merge into another one.
import { useCallback, useEffect, useRef, useState } from 'react';
import { InfoSheet, OpenRow, RowCard } from '../../../components/protocols/SheetRows';
import { ActionFeedback, Button } from '../../../components/ui';
import { useAdminDialogs } from '../../../hooks/useAdminDialogs';
import { adminFetch } from '../../../utils/admin-fetch';
import useOfficeList from '../followUps/useOfficeList';
import EntranceForms from './EntranceForms';
import { MergeInto, OtherNames } from './MergeParts';
import { KINDS, reason, whyConfirm } from './gateWords';

// There is none once it was merged into another one, or switched off.
const readHood = (id) => adminFetch(`/admin/neighborhood-access?neighborhood=${id}`).then(({ neighborhoods }) => ({ hood: neighborhoods[0] }));
const confirmEntrance = (id) => adminFetch(`/admin/neighborhood-access/entries/${id}`, { method: 'PATCH', body: JSON.stringify({ action: 'confirm' }) });

// What stands at the end of a row: the code, or a few words. More of them, or words beside a button, read better under the name.
const endOf = ({ code, instructions }, why) => code || (!why && instructions?.length <= 40 ? instructions : null);

function Entrances({ entries, onChanged }) {
  const [state, setState] = useState({}); // { busy, failed, why }
  const confirmIt = async (id) => {
    setState({ busy: id });
    try {
      await confirmEntrance(id);
      await onChanged();
      setState({});
    } catch (error) {
      setState({ failed: id, why: reason(error) });
    }
  };
  if (!entries.length) return null;
  return (
    <RowCard title="Entrances">
      {entries.map((entry) => {
        const { id, gateLabel, accessType, instructions, markedWrongAt } = entry;
        const why = whyConfirm(entry);
        const end = endOf(entry, why);
        return (
          <OpenRow key={id} name={gateLabel} value={end} expanded={state.failed === id}
            note={<>
              {KINDS[accessType]}
              {instructions && instructions !== end && <span className="block whitespace-pre-line">{instructions}</span>}
              {why && <span className={markedWrongAt ? 'block text-alert-fg' : 'block'}>{why}</span>}
            </>}
            action={why && <Button aria-label={`Confirm ${gateLabel}`} loading={state.busy === id} disabled={Boolean(state.busy)} onClick={() => confirmIt(id)}>Confirm</Button>}>
            <ActionFeedback error className="px-4 pb-3">{`Not confirmed. ${state.why}`}</ActionFeedback>
          </OpenRow>
        );
      })}
    </RowCard>
  );
}

function Homes({ homes }) {
  if (!homes.length) return null;
  return (
    <RowCard title="Properties">
      {homes.map(({ id, customerId, customerName, address, unconfirmed }) => (
        <OpenRow key={id} name={customerName || 'Customer'} to={`/admin/customers?customerId=${customerId}`}
          note={<>{address}{unconfirmed && <span className="block">Neighborhood not confirmed</span>}</>} />
      ))}
    </RowCard>
  );
}

function ReadState({ list: { data, failed, read } }) {
  if (failed) return <ActionFeedback error onRetry={read}>{data?.hood ? 'This may be out of date.' : 'This neighborhood did not load.'}</ActionFeedback>;
  if (!data) return <ActionFeedback>Loading</ActionFeedback>;
  return data.hood ? null : <ActionFeedback>This neighborhood was merged into another one or switched off.</ActionFeedback>;
}

const noteOf = ({ county, mergedIn }) => [county && `${county} County`, mergedIn.length > 0 && `also ${mergedIn.map(({ name }) => name).join(' and ')}`]
  .filter(Boolean).join(', ');

/** `adding` opens it on a new entrance. `onChanged` hears of every change, so the list behind it can be read again. While the pop-up is
 *  still open, `onMerged` hears of the neighborhood this one was merged into. */
export default function NeighborhoodSheet({ id, adding = false, onClose, onChanged, onMerged }) {
  const list = useOfficeList(useCallback(() => readHood(id), [id]));
  const [boxes, setBoxes] = useState(adding ? 'new' : null); // the open ones: 'all', or a 'new' entrance's
  const [unsaved, setUnsaved] = useState(false);
  const { ask, dialog } = useAdminDialogs();
  const hood = list.data?.hood;
  const changed = () => { onChanged(); return list.read(); };
  const done = () => setBoxes(null);
  const open = useRef(false);
  useEffect(() => { open.current = true; return () => { open.current = false; }; }, []);
  const merged = (target) => { onChanged(); if (open.current) onMerged(target); };
  const sure = (action) => !unsaved || ask(`${action} without saving?`, { confirmLabel: action });
  const leave = async (then) => { if (await sure('Leave')) then(); };
  return (
    <InfoSheet title={hood?.name || 'Neighborhood'} note={hood && noteOf(hood)} swipeToClose={!boxes} onClose={() => leave(onClose)}>
      {dialog}
      <ReadState list={list} />
      {hood && boxes && <>
        <EntranceForms hood={hood} adding={boxes === 'new'} ask={ask} onUnsaved={setUnsaved} onChanged={changed} onDone={done} onBack={() => leave(done)} />
        <OtherNames merges={hood.mergedIn} unsaved={unsaved} ask={ask} onChanged={changed} />
        <MergeInto hood={hood} sure={() => sure('Merge')} onMerged={merged} />
      </>}
      {hood && !boxes && <>
        <Button className="w-full" onClick={() => setBoxes(hood.entries.length ? 'all' : 'new')}>{hood.entries.length ? 'Edit' : 'Add'}</Button>
        <Entrances entries={hood.entries} onChanged={changed} />
        <Homes homes={hood.properties} />
      </>}
    </InfoSheet>
  );
}
