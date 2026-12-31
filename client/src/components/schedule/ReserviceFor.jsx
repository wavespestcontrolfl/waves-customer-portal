// admin-ui-standard: v1
// "Re-service for" on a re-service visit (owner 2026-12-28): the earlier visit it puts right, so the callback counts against
// the technician who did that one. The app picks it when only one fits; the office picks between several, or changes it.
// GET/POST /admin/schedule/:id/corrects-visit. Office only: a technician has no box. It changes no bill and texts nobody.
import { useEffect, useState } from 'react';
import { adminFetch } from '../../lib/adminFetch';
import { formatETDateOnly } from '../../lib/timezone';
import { SwitchRow } from '../ui';

async function request(visitId, options) {
  const res = await adminFetch(`/admin/schedule/${visitId}/corrects-visit`, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'That did not save. Try again.');
  return data.box || null;
}

function Box({ visitId }) {
  const [box, setBox] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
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
      {/* Turning one on turns the others off. Turning the one that is on off leaves it: an answer is changed, never erased. */}
      {box.visits.map((visit) => (
        <SwitchRow
          key={visit.id} checked={visit.picked} disabled={busy} onChange={(on) => { if (on) pick(visit.id); }}
          label={`${formatETDateOnly(visit.date, { month: 'short', day: 'numeric' })} · ${visit.service}`} detail={visit.technician || 'No technician'}
        />
      ))}
      <SwitchRow label="None of these" checked={box.none} disabled={busy} onChange={(on) => { if (on) pick(null); }} />
      {error && <div role="alert" className="text-alert-fg" style={{ fontSize: 14, marginTop: 8 }}>{error}</div>}
    </section>
  );
}

export default function ReserviceFor({ visit, office }) {
  // An edit to the open visit (another address, day or service) can change which visits fit: a fresh box reads them again.
  const key = [visit.id, visit.address, visit.scheduledDate, visit.serviceType].join('|');
  return office && visit.isCallback ? <Box key={key} visitId={visit.id} /> : null;
}
