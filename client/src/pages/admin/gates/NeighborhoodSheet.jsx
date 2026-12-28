// admin-ui-standard: v1
// One neighborhood: its entrances with their codes, and the homes in it (owner 2026-12-24). Edit opens the boxes of its entrances, its
// other names, and the merge into another one.
import { useCallback, useEffect, useRef, useState } from 'react';
import { InfoSheet, OpenRow, RowCard } from '../../../components/protocols/SheetRows';
import { ActionFeedback, Button } from '../../../components/ui';
import { useAdminDialogs } from '../../../hooks/useAdminDialogs';
import useOneAtATime from '../../../hooks/useOneAtATime';
import { adminFetch } from '../../../utils/admin-fetch';
import useOfficeList from '../followUps/useOfficeList';
import EntranceForms from './EntranceForms';
import EntranceRow from './EntranceRow';
import { MergeInto, OtherNames } from './MergeParts';
import { gatesPath } from './gateWords';

// There is none once it was merged into another one, or switched off.
const readHood = (id, own) => adminFetch(`${gatesPath(own)}?neighborhood=${id}`).then(({ neighborhoods }) => ({ hood: neighborhoods[0] }));

// A technician corrects keypad codes only.
const mayEdit = (own) => ({ accessType }) => !own || accessType === 'keypad';

function Entrances({ entries, own, onChanged }) {
  if (!entries.length) return null;
  return <RowCard title="Entrances">{entries.map((entry) => <EntranceRow key={entry.id} entry={entry} own={own} onChanged={onChanged} />)}</RowCard>;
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

function ReadState({ own, list: { data, failed, read } }) {
  if (failed) return <ActionFeedback error onRetry={read}>{data?.hood ? 'This may be out of date.' : 'This neighborhood did not load.'}</ActionFeedback>;
  if (!data) return <ActionFeedback>Loading</ActionFeedback>;
  return data.hood ? null : <ActionFeedback>{own ? 'This neighborhood is not on your route now.' : 'This neighborhood was merged into another one or switched off.'}</ActionFeedback>;
}

const noteOf = ({ county, mergedIn }) => [county && `${county} County`, mergedIn.length > 0 && `also ${mergedIn.map(({ name }) => name).join(' and ')}`]
  .filter(Boolean).join(', ');

/** `adding` opens it on a new entrance. `onChanged` hears of every change, so the list behind it can be read again. While the pop-up is
 *  still open, `onMerged` hears of the neighborhood this one was merged into. `own` is a technician's: codes to add or correct, and no homes. */
export default function NeighborhoodSheet({ id, own = false, adding = false, onClose, onChanged, onMerged }) {
  const list = useOfficeList(useCallback(() => readHood(id, own), [id, own]));
  const [boxes, setBoxes] = useState(adding ? 'new' : null); // the open ones: 'all', or a 'new' entrance's
  const [unsaved, setUnsaved] = useState(false);
  const { ask, dialog } = useAdminDialogs();
  // Save, Retire, Undo and Merge: one at a time for this neighborhood.
  const once = useOneAtATime();
  const hood = list.data?.hood;
  const start = () => setBoxes(hood.entries.some(mayEdit(own)) ? 'all' : 'new');
  const changed = () => { onChanged(); return list.read(); };
  const done = () => setBoxes(null);
  const open = useRef(false);
  useEffect(() => { open.current = true; return () => { open.current = false; }; }, []);
  const merged = (target) => { onChanged(); if (open.current) onMerged(target); };
  const sure = (action) => !unsaved || ask(`${action} without saving?`, { confirmLabel: action });
  const leave = async (then) => { if (await sure('Leave')) then(); };
  return (
    <InfoSheet title={hood?.name || 'Neighborhood'} note={hood && noteOf(hood)} touch={own} swipeToClose={!boxes} onClose={() => leave(onClose)}>
      {dialog}
      <ReadState own={own} list={list} />
      {hood && boxes && <>
        <EntranceForms hood={hood} own={own} adding={boxes === 'new'} ask={ask} once={once} onUnsaved={setUnsaved} onChanged={changed} onDone={done} onBack={() => leave(done)} />
        {!own && <>
          <OtherNames merges={hood.mergedIn} unsaved={unsaved} ask={ask} once={once} onChanged={changed} />
          <MergeInto hood={hood} sure={() => sure('Merge')} once={once} onMerged={merged} />
        </>}
      </>}
      {hood && !boxes && <>
        <Button className="w-full" onClick={start}>{hood.entries.some(mayEdit(own)) ? 'Edit' : 'Add'}</Button>
        <Entrances entries={hood.entries} own={own} onChanged={changed} />
        {!own && <Homes homes={hood.properties} />}
      </>}
    </InfoSheet>
  );
}
