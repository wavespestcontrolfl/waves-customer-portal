// admin-ui-standard: v1
// The truck check: every item on your own truck is Here unless you, or an earlier check, say otherwise, and one Save.
// The server takes the truck from the login, so the office gets its own truck here, whichever one the page shows.
import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import EquipmentPicture from '../../../components/EquipmentPicture';
import { ActionFeedback, Button, Card, Input, Sheet, SheetBody, SheetHeader, UiSurface, buttonStyles } from '../../../components/ui';
import useTruckKit from '../../../components/tech/useTruckKit';
import { adminFetch } from '../../../utils/admin-fetch';

const STATES = [['present', 'Here'], ['missing', 'Missing'], ['damaged', 'Damaged']];

// Two items of one name are told apart by their tag or, without one, by their serial number.
function nameIn(kit, item) {
  const twin = kit.some((other) => other.id !== item.id && other.name === item.name);
  const own = item.asset_tag || (item.serial_number && `serial ${item.serial_number}`);
  return twin && own ? `${item.name} ${own}` : item.name;
}

function useTruckCheck(onSaved) {
  const { loading, data, error, reload } = useTruckKit();
  const [marks, setMarks] = useState({});
  const [save, setSave] = useState({});
  const sent = useRef({});
  const answerOf = (item) => ({ state: item.open_issue || 'present', note: '', ...marks[item.id] });
  const mark = (item, change) => setMarks((had) => ({ ...had, [item.id]: { ...had[item.id], ...change } }));

  const submit = async () => {
    setSave({ busy: true });
    const results = data.kit.map((item) => {
      const { state, note } = answerOf(item);
      return { equipmentId: item.id, state, note: state === 'present' ? '' : note };
    });
    // The answers last sent, sent again after a lost reply, keep their key: one check on the server. Other answers are a new check.
    const answers = JSON.stringify(results);
    if (sent.current.answers !== answers) sent.current = { answers, clientKey: crypto.randomUUID() };
    try {
      await adminFetch('/tech/truck-check', { method: 'POST', body: JSON.stringify({ clientKey: sent.current.clientKey, results }) });
      onSaved();
    } catch (err) {
      const changed = err.code === 'kit_changed';
      if (changed) {
        setMarks({});
        await reload();
      }
      setSave({ error: changed ? 'The office changed this list. Look it over and save again.' : err.message || 'Not saved. Try again.' });
    }
  };
  return { loading, data, error, reload, answerOf, mark, submit, save };
}

function KitItem({ item, name, answer, onMark, busy }) {
  return (
    <li className="space-y-3 border-t border-hairline border-zinc-200 p-4 first:border-t-0">
      <div className="flex items-center gap-3">
        <EquipmentPicture item={item} />
        <div className="min-w-0 flex-1 text-16 font-semibold text-ink-primary [overflow-wrap:anywhere]">{name}</div>
      </div>
      <div role="group" aria-label={name} className="grid grid-cols-3 gap-2">
        {STATES.map(([state, label]) => (
          <Button key={state} className="!px-2" aria-pressed={answer.state === state} disabled={busy} onClick={() => onMark({ state })}>{label}</Button>
        ))}
      </div>
      {answer.state !== 'present' && (
        <Input aria-label={`Note about ${name}`} placeholder="Note" maxLength={300} value={answer.note} disabled={busy}
          onChange={(event) => onMark({ note: event.target.value })} />
      )}
    </li>
  );
}

// What stands where the list goes while there is none. The office can add a truck, or what is on it, under Equipment.
function NoList({ check, isAdmin }) {
  if (check.loading) return <ActionFeedback>Loading</ActionFeedback>;
  if (check.error) return <ActionFeedback error onRetry={check.reload}>{check.error}</ActionFeedback>;
  return (
    <div className="space-y-4">
      <div className="text-ink-secondary">{check.data.truck ? 'Nothing is listed on this truck.' : 'No truck is assigned to you.'}</div>
      {isAdmin && <Link to="/admin/equipment" className={buttonStyles({ density: 'touch', className: 'box-border w-full justify-center no-underline' })}>Equipment</Link>}
    </div>
  );
}

function KitList({ kit, check, busy }) {
  return (
    <Card>
      <ul className="m-0 list-none p-0">
        {kit.map((item) => <KitItem key={item.id} item={item} name={nameIn(kit, item)} answer={check.answerOf(item)} busy={busy} onMark={(change) => check.mark(item, change)} />)}
      </ul>
    </Card>
  );
}

export default function TruckCheck({ isAdmin, onClose, onSaved }) {
  const check = useTruckCheck(onSaved);
  const { data, save } = check;
  const kit = check.loading || check.error ? [] : data.kit;
  // What is being saved is not left behind: a failure has to be seen.
  const close = save.busy ? undefined : onClose;
  return (
    <Sheet open onClose={close} ariaLabel="Truck check">
      <UiSurface density="touch" className="flex min-h-0 flex-1 flex-col">
        <SheetHeader>
          <div className="min-w-0">
            <h2 className="m-0 text-18 font-semibold text-ink-primary">Truck check</h2>
            {data?.truck && <div className="break-words text-14 text-ink-secondary">{data.truck.name}</div>}
          </div>
          <Button variant="ghost" onClick={close} disabled={save.busy}>Close</Button>
        </SheetHeader>
        {kit.length > 0 && (
          // Save stays in reach while the list scrolls.
          <div className="shrink-0 space-y-3 bg-[var(--surface-page)] px-5 pb-2 pt-5">
            <Button className="w-full" loading={save.busy === true} onClick={check.submit}>Save</Button>
            {save.error && <ActionFeedback error>{save.error}</ActionFeedback>}
          </div>
        )}
        <SheetBody className="bg-[var(--surface-page)]">
          {kit.length > 0 ? <KitList kit={kit} check={check} busy={save.busy} /> : <NoList check={check} isAdmin={isAdmin} />}
        </SheetBody>
      </UiSurface>
    </Sheet>
  );
}
