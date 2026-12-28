// admin-ui-standard: v1
// The truck check: the truck itself is OK and every tool on it is Here unless you, or an earlier check, say otherwise, and one Save.
// The server takes the truck from the login, so the office gets its own truck here, whichever one the page shows.
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import EquipmentPicture from '../../../components/EquipmentPicture';
import AskBarTools from '../../../components/admin/AskBarTools';
import BoxWithTools from '../../../components/admin/BoxWithTools';
import { useDraftPhotos } from '../../../components/admin/StaffChat';
import { TextPhotoTray } from '../../../components/admin/TextPhotos';
import DictationButton from '../../../components/tech/DictationButton';
import { ActionFeedback, Button, CloseButton, Card, Sheet, SheetBody, SheetHeader, Textarea, UiSurface, buttonStyles } from '../../../components/ui';
import useTruckKit from '../../../components/tech/useTruckKit';
import { useUnsavedLeaveGuard } from '../../../hooks/useUnsavedLeaveGuard';
import { adminFetch } from '../../../utils/admin-fetch';
import { AskForm } from '../InventoryOrderSection';

const TOOL_STATES = [['present', 'Here'], ['missing', 'Missing'], ['damaged', 'Damaged']];
const PART_STATES = [['ok', 'OK'], ['problem', 'Problem']];
const FINE = new Set(['present', 'ok']);

// Two items of one name are told apart by their tag or, without one, by their serial number.
function nameIn(kit, item) {
  const twin = kit.some((other) => other.id !== item.id && other.name === item.name);
  const own = item.asset_tag || (item.serial_number && `serial ${item.serial_number}`);
  return twin && own ? `${item.name} ${own}` : item.name;
}

// One list for the truck's parts and its tools: the id each is marked, and its pictures are sent, by.
const linesOf = (data) => [
  ...(data?.truckParts || []).map((part) => ({ id: part.part, starts: part.open_issue ? 'problem' : 'ok', send: { part: part.part } })),
  ...(data?.kit || []).map((item) => ({ id: item.id, starts: item.open_issue || 'present', send: { equipmentId: item.id } })),
];

// The answers as the server takes them. What was added to a line that is fine after all stays behind.
function readAnswers(data, answerOf) {
  const lines = linesOf(data).map((line) => ({ ...line, ...answerOf(line) }));
  const answers = lines.map(({ send, state, note }) => ({ ...send, state, note: FINE.has(state) ? '' : note.trim() }));
  return {
    vehicleId: data.truck?.id,
    truck: answers.filter((answer) => answer.part),
    results: answers.filter((answer) => answer.equipmentId),
    photos: lines.filter(({ state }) => !FINE.has(state)).flatMap(({ id, photos }) => photos.map((photo) => ({ ...photo, id }))),
  };
}

function checkBody({ photos, ...check }) {
  const json = JSON.stringify(check);
  if (!photos.length) return json;
  const form = new FormData();
  form.append('check', json);
  photos.forEach((photo) => form.append(`photos:${photo.id}`, photo.file));
  return form;
}

function useTruckCheck(onSaved) {
  const { loading, data, error, reload } = useTruckKit();
  const [marks, setMarks] = useState({});
  const [save, setSave] = useState({});
  const sent = useRef({});
  const answerOf = (line) => ({ state: line.starts, note: '', photos: [], ...marks[line.id] });
  const mark = (id, change) => setMarks((had) => ({ ...had, [id]: { ...had[id], ...change } }));

  const submit = async () => {
    setSave({ busy: true });
    const answers = readAnswers(data, answerOf);
    // The answers last sent, sent again after a lost reply, keep their key: one check on the server. Other answers are a new check.
    const words = JSON.stringify([answers.vehicleId, answers.truck, answers.results, answers.photos.map((photo) => photo.previewUrl)]);
    if (sent.current.words !== words) sent.current = { words, clientKey: crypto.randomUUID() };
    try {
      await adminFetch('/tech/truck-check', { method: 'POST', body: checkBody({ clientKey: sent.current.clientKey, ...answers }) });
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
  return {
    loading, data, error, reload, answerOf, mark, submit, save,
    edited: Object.keys(marks).length > 0,
    // Only a box that is open: one hidden by a change back to fine never reports that its pictures are ready.
    preparing: linesOf(data).map(answerOf).some((answer) => !FINE.has(answer.state) && answer.preparing),
  };
}

// What is wrong, typed or spoken, with pictures from the same box.
function Wrong({ name, answer, onMark, busy }) {
  const [error, setError] = useState('');
  const { photos, preparing, add, remove } = useDraftPhotos(setError);
  const tell = useRef(onMark);
  useEffect(() => { tell.current = onMark; });
  useEffect(() => { tell.current({ photos, preparing }); }, [photos, preparing]);
  const latest = useRef(answer.note);
  latest.current = answer.note;
  return (
    <div>
      <BoxWithTools busy tools={(
        <AskBarTools shown attaching={busy || preparing} addAttachments={(files) => add([...files])}>
          <DictationButton title={`Dictate note about ${name}`} size={38} disabled={busy} onAppend={(words) => onMark({ note: `${latest.current} ${words}`.trim().slice(0, 300) })} />
        </AskBarTools>
      )}>
        <Textarea data-own-mic="true" rows={2} aria-label={`Note about ${name}`} placeholder="Note" maxLength={300} value={answer.note} disabled={busy}
          onChange={(event) => onMark({ note: event.target.value })} />
      </BoxWithTools>
      <TextPhotoTray attachments={photos.map((photo) => ({ previewUrl: photo.previewUrl, fileName: photo.file.name }))} disabled={busy} onRemove={remove} />
      {error && <ActionFeedback error className="mt-2">{error}</ActionFeedback>}
    </div>
  );
}

function Answers({ name, states, value, onPick, busy }) {
  return (
    <div role="group" aria-label={name} className={`grid gap-2 ${states.length === 2 ? 'grid-cols-2' : 'grid-cols-3'}`}>
      {states.map(([state, label]) => (
        <Button key={state} className="!px-2" aria-pressed={value === state} disabled={busy} onClick={() => onPick(state)}>{label}</Button>
      ))}
    </div>
  );
}

const ROW = 'space-y-3 border-t border-hairline border-zinc-200 p-4 first:border-t-0';
const NAME = 'min-w-0 flex-1 text-16 font-semibold text-ink-primary [overflow-wrap:anywhere]';

function TruckPart({ label, answer, onMark, busy }) {
  return (
    <li className={ROW}>
      <div className="flex items-center gap-3">
        <div className={NAME}>{label}</div>
        <div className="w-48 shrink-0"><Answers name={label} states={PART_STATES} value={answer.state} busy={busy} onPick={(state) => onMark({ state })} /></div>
      </div>
      {!FINE.has(answer.state) && <Wrong name={label} answer={answer} onMark={onMark} busy={busy} />}
    </li>
  );
}

function KitItem({ item, name, answer, onMark, busy }) {
  return (
    <li className={ROW}>
      <div className="flex items-center gap-3">
        <EquipmentPicture item={item} />
        <div className={NAME}>{name}</div>
      </div>
      <Answers name={name} states={TOOL_STATES} value={answer.state} busy={busy} onPick={(state) => onMark({ state })} />
      {!FINE.has(answer.state) && <Wrong name={name} answer={answer} onMark={onMark} busy={busy} />}
    </li>
  );
}

// What stands where the check goes while there is none.
function NoCheck({ check }) {
  if (check.loading) return <ActionFeedback>Loading</ActionFeedback>;
  if (check.error) return <ActionFeedback error onRetry={check.reload}>{check.error}</ActionFeedback>;
  return <div className="text-ink-secondary">No truck is assigned to you.</div>;
}

const TITLE = 'm-0 text-18 font-medium text-ink-primary';

// Something that is not on the list: the office adds it to this truck, a technician asks for it.
function ToolsTitle({ truck, isAdmin }) {
  const [ask, setAsk] = useState('');
  return (
    <>
      <div className="flex items-center justify-between gap-3">
        <h3 className={TITLE}>Tools</h3>
        {isAdmin
          ? <Link to={`/admin/equipment?tab=assets&new=1&truck=${truck.id}`} className={buttonStyles({ density: 'touch', className: 'no-underline' })}>Add</Link>
          : ask !== 'open' && <Button onClick={() => setAsk('open')}>Add</Button>}
      </div>
      {ask === 'open' && <Card className="p-4"><AskForm only="equipment" onCancel={() => setAsk('')} onSent={() => setAsk('sent')} /></Card>}
      {ask === 'sent' && <ActionFeedback>Asked. The office sees it now.</ActionFeedback>}
    </>
  );
}

function CheckList({ check, isAdmin }) {
  const { data, save } = check;
  const lines = new Map(linesOf(data).map((line) => [line.id, line]));
  const line = (id) => ({ answer: check.answerOf(lines.get(id)), busy: save.busy, onMark: (change) => check.mark(id, change) });
  return (
    <div className="space-y-6">
      <section className="space-y-3">
        <h3 className={TITLE}>Truck</h3>
        <Card><ul className="m-0 list-none p-0">{data.truckParts.map(({ part, label }) => <TruckPart key={part} label={label} {...line(part)} />)}</ul></Card>
      </section>
      <section className="space-y-3">
        <ToolsTitle truck={data.truck} isAdmin={isAdmin} />
        {data.kit.length === 0 && <div className="text-ink-secondary">Nothing is listed on this truck.</div>}
        {data.kit.length > 0 && <Card><ul className="m-0 list-none p-0">{data.kit.map((item) => <KitItem key={item.id} item={item} name={nameIn(data.kit, item)} {...line(item.id)} />)}</ul></Card>}
      </section>
    </div>
  );
}

export default function TruckCheck({ isAdmin, onClose, onSaved }) {
  const check = useTruckCheck(onSaved);
  const { data, save } = check;
  const ready = !check.loading && !check.error && Boolean(data?.truck);
  useUnsavedLeaveGuard(check.edited, 'Leave? This check has not been saved.');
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
          <CloseButton onClick={close} disabled={save.busy} />
        </SheetHeader>
        {ready && (
          // Save stays in reach while the list scrolls.
          <div className="shrink-0 space-y-3 bg-[var(--surface-page)] px-5 pb-2 pt-5">
            <Button className="w-full" loading={save.busy === true} disabled={check.preparing} onClick={check.submit}>Save</Button>
            {save.error && <ActionFeedback error>{save.error}</ActionFeedback>}
          </div>
        )}
        <SheetBody className="bg-[var(--surface-page)]">
          {ready ? <CheckList check={check} isAdmin={isAdmin} /> : <NoCheck check={check} />}
        </SheetBody>
      </UiSurface>
    </Sheet>
  );
}
