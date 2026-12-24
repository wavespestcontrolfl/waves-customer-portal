// admin-ui-standard: v1
// "Same-day jobs" on a visit (owner 2026-12-24): the customer's jobs that day, which ones share one invoice, and the
// office's Link or Unlink. GET/POST /admin/schedule/:id/same-day-jobs. The server decides what links and who may change
// it; a technician sees the same box without the buttons. A customer with one job that day has no box.
import { useEffect, useState } from 'react';
import { adminFetch } from '../../lib/adminFetch';
import { Badge, Button } from '../ui';
import { formatTimeWindow } from './timeWindow';

const startLabel = (start) => formatTimeWindow(start).replace(':00', '');
// Schedule's selected-pill blue (waves-pill-selected), which does not reach into a dialog.
const LIGHT_BLUE = '!rounded-[10px] !border !border-solid !bg-[var(--waves-ice)] !border-[var(--waves-ice-border)] !text-[var(--waves-ocean)]';
const usd = (value) => Number(value).toLocaleString('en-US', { style: 'currency', currency: 'USD' });

async function request(visitId, options) {
  const res = await adminFetch(`/admin/schedule/${visitId}/same-day-jobs`, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'That did not save. Try again.');
  return data.box || null;
}

function JobRow({ job, busy, onChange }) {
  return (
    <li className="py-3 border-b border-hairline border-zinc-200 flex items-center justify-between gap-3">
      <div className="flex-1 min-w-0">
        <div className="text-zinc-900 font-medium break-words" style={{ fontSize: 16 }}>
          {[startLabel(job.start), job.title].filter(Boolean).join(' · ')}
        </div>
        <div className="text-ink-secondary break-words" style={{ fontSize: 14, marginTop: 2 }}>
          {[job.sub, job.ownInvoice || (job.price == null ? 'No price' : usd(job.price))].filter(Boolean).join(' · ')}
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

function Box({ visitId, onChanged }) {
  const [box, setBox] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    // A failed read shows no box: nothing about the visit itself depends on it.
    request(visitId).then((found) => { if (live) setBox(found); }).catch(() => {});
    return () => { live = false; };
  }, [visitId]);
  const change = async (job) => {
    setBusy(true);
    setError('');
    try {
      const seen = box.jobs.filter((j) => j.linked).map((j) => j.id);
      setBox(await request(visitId, { method: 'POST', body: { jobId: job.id, linked: !job.linked, seen } }));
      onChanged?.();
    } catch (err) {
      setError(err.message);
      await request(visitId).then(setBox).catch(() => {}); // the list as it is now
    } finally {
      setBusy(false);
    }
  };
  if (!box) return null;
  return (
    <section aria-label="Same-day jobs" className="mt-4 rounded-[14px] border border-[var(--border-default)] bg-[var(--surface-primary)] p-4">
      <h3 className="text-zinc-900 font-bold m-0" style={{ fontSize: 20, marginBottom: 4 }}>Same-day jobs</h3>
      <ul className="m-0 p-0 list-none">
        {box.jobs.map((job) => <JobRow key={job.id} job={job} busy={busy} onChange={change} />)}
      </ul>
      {box.count > 1 && (
        <div className="pt-3 flex items-center justify-between gap-3 text-zinc-900 font-bold" style={{ fontSize: 16 }}>
          <span>One invoice, {box.count} jobs</span>
          {box.total != null && <span className="u-nums">{usd(box.total)}</span>}
        </div>
      )}
      {error && <div role="alert" className="text-alert-fg" style={{ fontSize: 14, marginTop: 8 }}>{error}</div>}
    </section>
  );
}

export default function SameDayJobs({ visitId, onChanged }) {
  return visitId ? <Box key={visitId} visitId={visitId} onChanged={onChanged} /> : null;
}
