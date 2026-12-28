// admin-ui-standard: v1
// One community can be on file twice: find the other one, read what moves, merge. Undo takes a merge back (owner 2026-10-25).
import { useEffect, useState } from 'react';
import { OpenRow, RowCard } from '../../../components/protocols/SheetRows';
import { ActionFeedback, Button } from '../../../components/ui';
import useOneAtATime from '../../../hooks/useOneAtATime';
import { adminFetch } from '../../../utils/admin-fetch';
import HoodSearch from './HoodSearch';
import { plural, reason } from './gateWords';

// Counts what would move and writes nothing.
const tryMerge = (id, into) => adminFetch(`/admin/neighborhood-access/${id}/merge`, { method: 'POST', body: JSON.stringify({ into, dryRun: true }) });
const mergeHoods = (id, into) => adminFetch(`/admin/neighborhood-access/${id}/merge`, { method: 'POST', body: JSON.stringify({ into }) });
// The two are never offered as one place again.
const tellApart = (sourceId, targetId) => adminFetch('/admin/neighborhood-access/merge-suggestions/dismiss', { method: 'POST', body: JSON.stringify({ sourceId, targetId }) });
const undoMerge = (mergeId) => adminFetch(`/admin/neighborhood-access/merges/${mergeId}/undo`, { method: 'POST', body: '{}' });

const movesOf = ({ homes, entries, duplicatesRetired: twice }, source, target) => [
  `${plural(homes, 'home', 'homes')} and ${plural(entries, 'entrance', 'entrances')} move to ${target.name}.`,
  twice > 0 && `${plural(twice, 'code', 'codes')} on file in both ${twice === 1 ? 'is' : 'are'} kept once.`,
  `${source.name} stays as another name for it.`,
].filter(Boolean).join(' ');

/** What a merge would move, read before it is done. `sure` can still stop it, and `onMerged` hears of the neighborhood that is left.
 *  `once` is the neighborhood pop-up's, where a merge must not run beside a save. */
export function MergeCheck({ source, target, sure = () => true, once: shared, onMerged, onBack, onDifferent }) {
  const [state, setState] = useState({}); // { counts, busy, failed }
  const own = useOneAtATime();
  const once = shared || own;
  useEffect(() => {
    let current = true;
    tryMerge(source.id, target.id).then((counts) => ({ counts }), (error) => ({ failed: reason(error) })).then((next) => { if (current) setState((now) => ({ ...now, ...next })); });
    return () => { current = false; };
  }, [source.id, target.id]);
  const { counts, busy, failed } = state;
  const send = async (button, ask, then, refused) => {
    setState((now) => ({ counts: now.counts, busy: button }));
    try {
      await ask(source.id, target.id);
      await then(target);
    } catch (error) {
      setState((now) => ({ counts: now.counts, failed: `${refused} ${reason(error)}` }));
    }
  };
  const merge = () => once(async () => { if (await sure()) await send('Merge', mergeHoods, onMerged, 'Not merged.'); });
  const different = () => once(() => send('Different', tellApart, onDifferent, 'Not saved.'));
  return (
    <div className="space-y-3">
      {counts && <p className="m-0">{movesOf(counts, source, target)}</p>}
      {!counts && !failed && <ActionFeedback>Loading</ActionFeedback>}
      {failed && <ActionFeedback error>{failed}</ActionFeedback>}
      <div className="grid grid-cols-2 gap-2">
        <Button loading={busy === 'Merge'} disabled={!counts || Boolean(busy)} onClick={merge}>Merge</Button>
        {/* Two that are offered as one place can be told apart instead of going back. */}
        {onDifferent ? <Button loading={busy === 'Different'} disabled={Boolean(busy)} onClick={different}>Different</Button>
          : <Button variant="ghost" disabled={Boolean(busy)} onClick={onBack}>Back</Button>}
      </div>
    </div>
  );
}

/** The other names of a neighborhood, each from a merge that can be undone. What is `unsaved` for an entrance can be lost with it. */
export function OtherNames({ merges, unsaved, ask, once, onChanged }) {
  const [state, setState] = useState({}); // { busy, failed, why, said }
  const undo = ({ mergeId, name }) => once(async () => {
    if (!(await ask(`Undo the merge of ${name}${unsaved ? ' without saving' : ''}? Its homes and entrances go back to it.`, { confirmLabel: 'Undo' }))) return;
    setState({ busy: mergeId });
    try {
      const { homesKept, entriesKept } = await undoMerge(mergeId);
      const kept = homesKept + entriesKept;
      await onChanged();
      setState({ said: `${name} is on its own again.${kept ? ` ${plural(kept, 'item', 'items')} changed since ${kept === 1 ? 'stays' : 'stay'} here.` : ''}` });
    } catch (error) {
      setState({ failed: mergeId, why: reason(error) });
    }
  });
  return (
    <>
      {merges.length > 0 && (
        <RowCard title="Other names">
          {merges.map((merge) => (
            <OpenRow key={merge.mergeId} name={merge.name} expanded={state.failed === merge.mergeId}
              action={<Button aria-label={`Undo ${merge.name}`} loading={state.busy === merge.mergeId} disabled={Boolean(state.busy)} onClick={() => undo(merge)}>Undo</Button>}>
              <ActionFeedback error className="px-4 pb-3">{`Not undone. ${state.why}`}</ActionFeedback>
            </OpenRow>
          ))}
        </RowCard>
      )}
      {state.said && <ActionFeedback>{state.said}</ActionFeedback>}
    </>
  );
}

/** Finds the neighborhood that this one belongs to, in the same county. */
export function MergeInto({ hood, sure, once, onMerged }) {
  const [target, setTarget] = useState(null);
  return (
    <section aria-label="Merge into" className="space-y-3">
      <h3 className="m-0 text-18 font-medium text-zinc-900">{target ? `Merge into ${target.name}` : 'Merge into'}</h3>
      {target ? <MergeCheck source={hood} target={target} sure={sure} once={once} onMerged={onMerged} onBack={() => setTarget(null)} /> : (
        <HoodSearch label="Merge into" county={hood.county} none="No other neighborhood in this county matches." fits={(other) => other.id !== hood.id && other.county === hood.county} onPick={setTarget} />
      )}
    </section>
  );
}
