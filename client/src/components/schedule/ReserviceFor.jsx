// admin-ui-standard: v1
// "Re-service for" on a re-service visit (owner 2026-12-28): the earlier visit it puts right, so the callback counts against
// the technician who did that one. The app picks it when only one fits; the office picks between several, or changes it.
// GET/POST /admin/schedule/:id/corrects-visit. Office only: a technician has no box. It changes no bill and texts nobody.
import { useEffect, useId, useState } from 'react';
import { adminFetch } from '../../lib/adminFetch';
import { formatETDateOnly } from '../../lib/timezone';
import { Radio } from '../ui';

async function request(visitId, options) {
  const res = await adminFetch(`/admin/schedule/${visitId}/corrects-visit`, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'That did not save. Try again.');
  return data.box || null;
}

function Choice({ name, value, checked, disabled, onPick, title, sub }) {
  const id = `${name}-${value}`;
  return (
    <li className="border-b border-hairline border-zinc-200 last:border-b-0">
      <label htmlFor={id} className="flex items-center gap-3 py-3 min-h-11 cursor-pointer">
        <Radio id={id} name={name} checked={checked} disabled={disabled} onChange={onPick} className="shrink-0" />
        <span className="flex-1 min-w-0">
          <span className="block text-zinc-900 font-medium break-words" style={{ fontSize: 16 }}>{title}</span>
          {sub && <span className="block text-ink-secondary break-words" style={{ fontSize: 14, marginTop: 2 }}>{sub}</span>}
        </span>
      </label>
    </li>
  );
}

function Box({ visitId }) {
  const [box, setBox] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const name = useId();
  useEffect(() => {
    let live = true;
    // A failed read shows no box: nothing about the visit itself depends on it.
    request(visitId).then((found) => { if (live) setBox(found); }).catch(() => {});
    return () => { live = false; };
  }, [visitId]);
  const pick = async (id) => {
    setBusy(true);
    setError('');
    try {
      setBox(await request(visitId, { method: 'POST', body: { pick: id, stamp: box.stamp } }));
    } catch (err) {
      setError(err.message);
      await request(visitId).then(setBox).catch(() => {}); // the list as it is now
    } finally {
      setBusy(false);
    }
  };
  if (!box) return null;
  return (
    <section aria-label="Re-service for" className="mt-4 rounded-[14px] border border-[var(--border-default)] bg-[var(--surface-primary)] p-4">
      <h3 className="text-zinc-900 font-bold m-0" style={{ fontSize: 20, marginBottom: 4 }}>Re-service for</h3>
      <ul className="m-0 p-0 list-none">
        {box.visits.map((visit) => (
          <Choice
            key={visit.id} name={name} value={visit.id} checked={visit.picked} disabled={busy} onPick={() => pick(visit.id)}
            title={`${formatETDateOnly(visit.date, { month: 'short', day: 'numeric' })} · ${visit.service}`} sub={visit.technician || 'No technician'}
          />
        ))}
        <Choice name={name} value="none" checked={box.none} disabled={busy} onPick={() => pick(null)} title="None of these" />
      </ul>
      {error && <div role="alert" className="text-alert-fg" style={{ fontSize: 14, marginTop: 8 }}>{error}</div>}
    </section>
  );
}

export default function ReserviceFor({ visit, office }) {
  // An edit to the open visit (another address, day or service) can change which visits fit: a fresh box reads them again.
  const key = [visit.id, visit.address, visit.scheduledDate, visit.serviceType].join('|');
  return office && visit.isCallback ? <Box key={key} visitId={visit.id} /> : null;
}
