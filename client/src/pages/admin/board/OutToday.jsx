// admin-ui-standard: v1
// Out today, in a technician's pop-up on the Board: mark them out, or see why they are out and how many stops wait because of it. The
// server says whether it is on (GATE_TECH_OUT_REDISTRIBUTE). Off, it answers only for someone who is out, such as on a day off.
import { useCallback, useEffect, useState } from 'react';
import { OpenRow, RowCard } from '../../../components/protocols/SheetRows';
import { FormCard } from '../../../components/staffDocuments/FormParts';
import { ActionFeedback, Button, Field, Select, Textarea } from '../../../components/ui';
import { useAdminDialogs } from '../../../hooks/useAdminDialogs';
import { TECH_OUT_ALERTS_EVENT } from '../../../hooks/useDispatchBoard';
import { etDateString } from '../../../lib/timezone';
import { adminFetch } from '../../../utils/admin-fetch';
import useOfficeList from '../followUps/useOfficeList';
import { plural, reason } from '../gates/gateWords';

const REASONS = { sick: 'Sick', emergency: 'Emergency', no_show: 'No-show', other: 'Other' };

const askOut = (id) => adminFetch(`/admin/tech-out/${id}?date=${etDateString()}`).catch((error) => {
  if (error.status === 404) return { enabled: false };
  throw error;
});
const markOut = (id, body) => adminFetch(`/admin/tech-out/${id}`, { method: 'POST', body: JSON.stringify(body) });
const markReturned = (id) => adminFetch(`/admin/tech-out/${id}?date=${etDateString()}`, { method: 'DELETE' });
const assignStops = (id) => adminFetch(`/admin/tech-out/${id}/auto-assign`, { method: 'POST', body: JSON.stringify({ date: etDateString() }) });

// Someone else was first, or it was switched off meanwhile. What is read next says so.
const isOldNews = ({ status, message }) => status === 404 || message === 'already_out';

/** What a button sends. It is free again once the answer was read, and what it said goes with the form or the card it stood in. */
function useSend({ read, onChanged }) {
  const [state, setState] = useState({}); // { busy, failed, said }: the button that was tapped, why it did not work, or what it did
  const send = async (button, refused, act, say) => {
    setState({ busy: button });
    const next = await act().then((answer) => ({ said: say?.(answer) }), (error) => (isOldNews(error) ? {} : { failed: `${refused} ${reason(error)}` }));
    await read();
    setState(next);
    if (!next.failed) onChanged();
  };
  return [state, send];
}

function MarkOut({ tech: { id, name }, ...after }) {
  const [form, setForm] = useState({ reason: 'sick', note: '' });
  const [{ busy, failed }, send] = useSend(after);
  const { ask, dialog } = useAdminDialogs();
  const typed = (key) => ({ value: form[key], disabled: Boolean(busy), onChange: (event) => setForm((had) => ({ ...had, [key]: event.target.value })) });
  const submit = async () => {
    const sure = await ask(`Mark ${name} out today? The stops they still have will wait on Follow-ups.`, { confirmLabel: 'Mark out' });
    if (sure) await send('Mark out', 'Not marked out.', () => markOut(id, { reason: form.reason, note: form.note.trim() || undefined }));
  };
  return (
    <>
      {dialog}
      <FormCard title="Out today" onSubmit={submit}>
        <Field label="Reason">
          <Select {...typed('reason')}>{Object.entries(REASONS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</Select>
        </Field>
        <Field label="Note"><Textarea rows={2} maxLength={300} {...typed('note')} /></Field>
        {failed && <ActionFeedback error>{failed}</ActionFeedback>}
        <Button type="submit" className="w-full" loading={Boolean(busy)}>Mark out</Button>
      </FormCard>
    </>
  );
}

const saidOf = ({ moved = [], failed = [] }) => [
  moved.length ? `${plural(moved.length, 'stop', 'stops')} moved.` : 'No stop was moved.',
  failed.length > 0 && `${failed.length} failed. Try again.`,
].filter(Boolean).join(' ');

function IsOut({ tech: { id }, absence, canAssign, ...after }) {
  const [{ busy, failed, said }, send] = useSend(after);
  const waiting = absence.parked_open_count || 0;
  const button = (label, onClick, spoken) => <Button aria-label={spoken} loading={busy === label} disabled={Boolean(busy)} onClick={onClick}>{label}</Button>;
  return (
    <div className="space-y-3">
      <RowCard title="Out today">
        <OpenRow name={REASONS[absence.reason] || REASONS.other} note={absence.note} action={button('Returned', () => send('Returned', 'Not saved.', () => markReturned(id)))} />
        {waiting > 0 && (
          <OpenRow name={plural(waiting, 'stop waits', 'stops wait')} to="/admin/dispatch?tab=schedule&view=follow-ups"
            action={canAssign && button('Assign', () => send('Assign', 'Not assigned.', () => assignStops(id), saidOf), 'Assign the stops that wait')} />
        )}
      </RowCard>
      {said && <ActionFeedback>{said}</ActionFeedback>}
      {failed && <ActionFeedback error>{failed}</ActionFeedback>}
    </div>
  );
}

/** `tech` is their row on the live board, so a change made elsewhere is read again. `onChanged` reads the board again. */
export default function OutToday({ tech, onChanged }) {
  const { id } = tech;
  const { data, failed, read } = useOfficeList(useCallback(() => askOut(id), [id]), tech.out_today);
  // One of the stops that wait was dealt with. The news of it may not say whose it was.
  useEffect(() => {
    const onNews = ({ detail }) => { if (!detail?.tech_id || detail.tech_id === id) void read(); };
    window.addEventListener(TECH_OUT_ALERTS_EVENT, onNews);
    return () => window.removeEventListener(TECH_OUT_ALERTS_EVENT, onNews);
  }, [id, read]);

  if (data ? !data.enabled : !failed) return null;
  const Card = data?.absence ? IsOut : MarkOut;
  return (
    <div className="space-y-3">
      {failed && <ActionFeedback error onRetry={read}>{data ? 'Out today is not up to date.' : 'Out today did not load.'}</ActionFeedback>}
      {data && <Card tech={tech} absence={data.absence} canAssign={data.auto_move_enabled} read={read} onChanged={onChanged} />}
    </div>
  );
}
