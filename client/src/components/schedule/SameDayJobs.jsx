// admin-ui-standard: v1
// "Same-day jobs" on a visit (owner 2026-12-24): the customer's jobs that day, which ones are linked (one visit, owner
// 2026-12-30), which share one invoice, and the office's Link or Unlink on each. GET/POST /admin/schedule/:id/same-day-jobs. The server decides what links and who may change
// it; a technician sees the same box without the buttons. A customer with one job that day has no box.
// A linked job that a move left on another day, or the home's other plan within a week, is listed too, with Bring here (POST .../bring): it moves and texts, so it asks first.
// Send (POST .../send) lets the finished jobs go out while a linked one is still open. It bills and texts, so it asks first.
import { useEffect, useState } from 'react';
import { adminFetch } from '../../lib/adminFetch';
import { useAdminDialogs } from '../../hooks/useAdminDialogs';
import { Badge, Button } from '../ui';
import { formatETDateOnly } from '../../lib/timezone';
import { formatTimeWindow } from './timeWindow';

const startLabel = (start) => formatTimeWindow(start).replace(':00', '');
// Schedule's selected-pill blue (waves-pill-selected), which does not reach into a dialog.
const LIGHT_BLUE = '!rounded-[10px] !border !border-solid !bg-[var(--waves-ice)] !border-[var(--waves-ice-border)] !text-[var(--waves-ocean)]';
const usd = (value) => Number(value).toLocaleString('en-US', { style: 'currency', currency: 'USD' });

async function request(visitId, options, path = '') {
  const res = await adminFetch(`/admin/schedule/${visitId}/same-day-jobs${path}`, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'That did not save. Try again.');
  return data;
}

// Only their finish text waited: no bill goes with it. Not "now": before 8 AM and after 8 PM it waits for the morning.
const textQuestion = ({ jobs, left, to }) => [
  `${to || 'The customer'} gets the finish text for:\n${jobs.join('\n')}`,
  left.length > 0 && `Not finished:\n${left.join('\n')}`,
].filter(Boolean).join('\n\n');

// What Send does, in full, before it does it: who gets what, the amount, and what is left to bill later.
function sendQuestion({ jobs, left, invoices, total, to, autopay, drafts }) {
  const amount = total == null ? '' : ` (${usd(total)})`;
  const sent = invoices - drafts;
  const bill = `${sent === 1 ? ' and one invoice' : ` and ${sent} invoices`}${drafts ? '' : amount}`;
  return [
    `${to || 'The customer'} gets the reports${sent ? bill : ''} now for:\n${jobs.join('\n')}`,
    drafts > 0 && sent > 0 && `${drafts} more ${drafts === 1 ? 'invoice stays a draft' : 'invoices stay drafts'} for you to send: no text was asked for.${total == null ? '' : ` All ${invoices} invoices: ${usd(total)}.`}`,
    drafts > 0 && !sent && `No text goes out, so ${invoices === 1 ? `the invoice${amount} stays a draft` : `the ${invoices} invoices${amount} stay drafts`} for you to send.`,
    autopay && 'Auto Pay may charge the card on file.',
    left.length > 0 && `Not finished, billed later:\n${left.join('\n')}`,
  ].filter(Boolean).join('\n\n');
}

function JobRow({ job, apart, busy, onChange }) {
  return (
    <li className="py-3 border-b border-hairline border-zinc-200 flex items-center justify-between gap-3">
      <div className="flex-1 min-w-0">
        <div className="text-zinc-900 font-medium break-words" style={{ fontSize: 16 }}>
          {[startLabel(job.start), job.title].filter(Boolean).join(' · ')}
        </div>
        <div className="text-ink-secondary break-words" style={{ fontSize: 14, marginTop: 2 }}>
          {[job.sub, job.ownInvoice || (job.price == null ? 'No price' : usd(job.price)), apart && 'Billed separately'].filter(Boolean).join(' · ')}
        </div>
        <div className="flex gap-3">
          {job.done && <Badge density="comfortable">Done</Badge>}
          {/* Without the button nothing else says it. */}
          {job.linked && !job.canChange && <Badge tone="accent" density="comfortable">Linked</Badge>}
        </div>
      </div>
      {job.canChange && (
        <Button
          variant="ghost" density="comfortable" className={`${LIGHT_BLUE} shrink-0 !min-h-11`}
          disabled={busy} onClick={() => onChange(job)} aria-label={`${job.linked ? 'Unlink' : 'Link'} ${job.title}`}
        >
          {job.linked ? 'Unlink' : 'Link'}
        </Button>
      )}
    </li>
  );
}

const dayLabel = (day) => formatETDateOnly(day, { weekday: 'short', month: 'short', day: 'numeric' });

// A job that was one visit with this one until a move took one of them to another day, or the home's other plan within a week.
function BehindRow({ job, busy, onBring }) {
  return (
    <li className="py-3 border-b border-hairline border-zinc-200 flex items-center justify-between gap-3">
      <div className="flex-1 min-w-0">
        <div className="text-zinc-900 font-medium break-words" style={{ fontSize: 16 }}>{job.title}</div>
        <div className="text-ink-secondary" style={{ fontSize: 14, marginTop: 2 }}>Booked {dayLabel(job.day)}</div>
      </div>
      {job.bring && (
        <Button variant="ghost" density="comfortable" className={`${LIGHT_BLUE} shrink-0 !min-h-11`} disabled={busy} onClick={() => onBring(job)} aria-label={`Bring ${job.title} here`}>Bring here</Button>
      )}
    </li>
  );
}

const CARD = { box: 'mt-4 rounded-[14px] border border-[var(--border-default)] bg-[var(--surface-primary)] p-4', title: 'font-bold', size: 20 };
const PLAIN = { box: undefined, title: 'font-medium', size: 16 };

function Box({ visitId, onChanged, onLinkedJobs, look }) {
  const [box, setBox] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    // A failed read shows no box: nothing about the visit itself depends on it.
    request(visitId).then((data) => { if (live) setBox(data.box); }).catch(() => {});
    return () => { live = false; };
  }, [visitId]);
  // How many jobs share this visit's invoice: 0 when it bills on its own.
  const linkedJobs = box?.jobs.some((job) => job.sharesInvoice && job.id === visitId) ? box.count : 0;
  useEffect(() => { onLinkedJobs?.(linkedJobs); }, [linkedJobs, onLinkedJobs]);
  const { ask, dialog } = useAdminDialogs(box);
  const save = async (body, path) => {
    setBusy(true);
    setError('');
    try {
      const data = await request(visitId, { method: 'POST', body: { stamp: box.stamp, ...body } }, path);
      setBox(data.box);
      if (data.notes?.length) setError(data.notes.join(' ')); // it moved, and staff must know this
      onChanged?.();
    } catch (err) {
      setError(err.message);
      await request(visitId).then((data) => setBox(data.box)).catch(() => {}); // the list as it is now
    } finally {
      setBusy(false);
    }
  };
  const change = (job) => save({ jobId: job.id, linked: !job.linked });
  const send = async () => {
    const { jobs } = box.send;
    if (await ask((box.send.textOnly ? textQuestion : sendQuestion)(box.send), { title: jobs.length === 1 ? 'Send 1 finished job?' : `Send ${jobs.length} finished jobs?`, confirmLabel: 'Send' })) await save({}, '/send');
  };
  const bring = async (job) => {
    const { day, start, stamp } = job.bring;
    if (await ask(`${job.title} moves to ${dayLabel(day)}, ${startLabel(start)}. The customer gets a text.`, { title: 'Bring here?', confirmLabel: 'Bring here' })) await save({ jobId: job.id, stamp }, '/bring');
  };
  if (!box) return error ? <div role="alert" className="text-alert-fg" style={{ fontSize: 14, marginTop: 8 }}>{error}</div> : null;
  return (
    <section aria-label="Same-day jobs" className={look.box}>
      <h3 className={`m-0 text-zinc-900 ${look.title}`} style={{ fontSize: look.size, marginBottom: 4 }}>Same-day jobs</h3>
      <ul className="m-0 p-0 list-none">
        {box.jobs.map((job) => (
          // Linked, but not on the invoice other linked jobs share: only the row can say which one.
          <JobRow key={job.id} job={job} busy={busy} onChange={change} apart={box.count > 1 && job.linked && job.sharesInvoice === false && !job.ownInvoice} />
        ))}
        {box.behind?.map((job) => <BehindRow key={job.id} job={job} busy={busy} onBring={bring} />)}
      </ul>
      {box.visit && (
        <div className="pt-3 flex items-center justify-between gap-3 text-zinc-900 font-bold" style={{ fontSize: 16 }}>
          <span>Linked, {box.visit.count} jobs</span>
          {box.visit.bills && <span>{box.visit.bills}</span>}
        </div>
      )}
      {box.count > 1 && (
        <div className="pt-3 flex items-center justify-between gap-3 text-zinc-900 font-bold" style={{ fontSize: 16 }}>
          <span>One invoice, {box.count} jobs</span>
          {box.total != null && <span className="u-nums">{usd(box.total)}</span>}
        </div>
      )}
      {box.send && <Button density="comfortable" className="w-full mt-3 !min-h-11" disabled={busy} onClick={send}>Send</Button>}
      {dialog}
      {error && <div role="alert" className="text-alert-fg" style={{ fontSize: 14, marginTop: 8 }}>{error}</div>}
    </section>
  );
}

/** `plain`: no box of its own, for a section that is already one. */
export default function SameDayJobs({ visitId, plain, ...rest }) {
  return visitId ? <Box key={visitId} visitId={visitId} look={plain ? PLAIN : CARD} {...rest} /> : null;
}
