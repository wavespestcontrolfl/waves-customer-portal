// admin-ui-standard: v1
// The entrances routes use, one card per neighborhood (owner 2026-12-24). First those with visits coming up and no entrance to send them to.
import { useState } from 'react';
import { OpenRow, RowCard } from '../../../components/protocols/SheetRows';
import { ActionFeedback, Button } from '../../../components/ui';
import { adminFetch } from '../../../utils/admin-fetch';
import useOfficeList, { readPages } from '../followUps/useOfficeList';
import ListState from './ListState';
import PinSheet, { changePin } from './PinSheet';
import { plural, reason } from './gateWords';
import { ANSWERS, pinNote, pinState, waitsForOffice } from './pinWords';

const askEntrances = () => readPages('/admin/community-gates', ['communities']);
// Finds entrances in where the vans drove, seven months back.
const scanDrives = () => adminFetch('/admin/community-gates/mine', { method: 'POST', body: JSON.stringify({ dryRun: false, lookbackDays: 210 }) });

const found = ({ gatesInserted, gatesUpdated }) => [gatesInserted > 0 && plural(gatesInserted, 'new entrance', 'new entrances'), gatesUpdated > 0 && `${gatesUpdated} updated`]
  .filter(Boolean).join(', ') || 'Nothing new';

/** Scan in the page's header. `said` is how it went, `failed` why it did not. */
export function useScan(onDone) {
  const [state, setState] = useState({}); // { busy, said, failed }
  const start = async () => {
    setState({ busy: true, said: 'Scanning' });
    try {
      const said = `${found(await scanDrives())}.`;
      onDone();
      setState({ said });
    } catch (error) {
      setState({ failed: `Not scanned. ${reason(error)}` });
    }
  };
  return { ...state, start };
}

function PinRow({ pin, onOpen, onChanged }) {
  const [state, setState] = useState({}); // { busy, failed }
  const why = pinState(pin);
  const verify = async () => {
    setState({ busy: true });
    try {
      await changePin(pin.id, ANSWERS.Verify);
      await onChanged();
      setState({});
    } catch (error) {
      setState({ failed: `Not saved. ${reason(error)}` });
    }
  };
  return (
    <OpenRow name={pin.label} onOpen={() => { setState({}); onOpen(); }} expanded={Boolean(state.failed)}
      note={<>
        {pinNote(pin)}
        {pin.laneNote && <span className="block">{pin.laneNote}</span>}
        {why && <span className={pin.status === 'disputed' ? 'block text-alert-fg' : 'block'}>{why}</span>}
      </>}
      action={waitsForOffice(pin) && <Button aria-label={`Verify ${pin.label}`} loading={Boolean(state.busy)} onClick={verify}>Verify</Button>}>
      <ActionFeedback error className="px-4 pb-3">{state.failed}</ActionFeedback>
    </OpenRow>
  );
}

const says = ({ name, county, gates }) => [name, county, ...gates.flatMap((pin) => [pin.label, pinNote(pin), pinState(pin), pin.laneNote])].join(' ').toLowerCase();

// What the answer holds, for `words`: neighborhoods with entrances, the ones their visits wait for first, and those that have none.
function sorted(data, words) {
  const coming = data?.coverage?.unverifiedCommunities || [];
  const visits = new Map(coming.map(({ id, visitCount }) => [id, visitCount]));
  const all = (data?.communities || []).filter(({ gates }) => gates.length > 0);
  const has = new Set(all.map(({ id }) => id));
  const asked = words.toLowerCase();
  return {
    hoods: all.filter((hood) => says(hood).includes(asked)).sort((a, b) => (visits.get(b.id) || 0) - (visits.get(a.id) || 0)),
    without: coming.filter(({ id, name }) => !has.has(id) && name.toLowerCase().includes(asked)),
  };
}

/** `addTo` is the neighborhood that gets a new entrance, `onAddTo` sets it. The list is read again when `version` goes up. */
export default function Entrances({ words, version, scan, addTo, onAddTo }) {
  const list = useOfficeList(askEntrances, version);
  const [open, setOpen] = useState(null); // { hood, pin }
  const { hoods, without } = sorted(list.data, words);
  const close = () => { setOpen(null); onAddTo(null); };
  const shown = addTo ? { hood: addTo, pin: null } : open;
  return (
    <>
      {scan.said && <ActionFeedback className="mb-4">{scan.said}</ActionFeedback>}
      {scan.failed && <ActionFeedback error className="mb-4">{scan.failed}</ActionFeedback>}
      <ListState lists={[list]} any={hoods.length + without.length > 0} none={words ? 'Nothing matches.' : 'No entrances yet.'} />
      <div className="lg:columns-2 lg:gap-6">
        {without.length > 0 && (
          <RowCard title="No entrance" className="mb-5 break-inside-avoid">
            {without.map(({ id, name, visitCount }) => (
              <OpenRow key={id} name={name} note={`${plural(visitCount, 'visit', 'visits')} in 14 days`}
                action={<Button aria-label={`Add to ${name}`} onClick={() => onAddTo({ id, name })}>Add</Button>} />
            ))}
          </RowCard>
        )}
        {hoods.map((hood) => (
          <RowCard key={hood.id} title={hood.name} className="mb-5 break-inside-avoid">
            {hood.gates.map((pin) => <PinRow key={pin.id} pin={pin} onOpen={() => setOpen({ hood, pin })} onChanged={list.read} />)}
          </RowCard>
        ))}
      </div>
      {shown && <PinSheet key={shown.pin?.id || shown.hood.id} {...shown} onChanged={list.read} onDone={close} onClose={close} />}
    </>
  );
}
