// admin-ui-standard: v1
// The photos and notes the customer sent for this visit, on the current stop's brief (owner 2026-12-24).
import { useEffect } from 'react';
import { adminFetch } from '../../utils/admin-fetch';
import { useVisitPrepPhotoUrls } from '../../hooks/useVisitPrepPhotoUrls';

function VisitPhotos({ serviceId, entries }) {
  const ids = [...new Set(entries.flatMap((entry) => entry.photoIds || []))];
  const urls = useVisitPrepPhotoUrls(serviceId, ids.length > 0, adminFetch, ids.join(','));
  const signature = entries.map((entry) => entry.id).join(',');
  // The card reads the brief without marking these as seen. Now they are on the screen, so this read marks them.
  useEffect(() => {
    adminFetch(`/admin/schedule/${encodeURIComponent(serviceId)}/visit-brief`).catch(() => {});
  }, [serviceId, signature]);
  const notes = [...new Set(entries.map((entry) => entry.note).filter(Boolean))];
  return (
    <>
      {notes.map((note) => <p key={note} className="m-0 mb-2">{note}</p>)}
      {ids.length > 0 && <div className="stop-brief-photos">
        {ids.map((id) => (urls[id]
          ? <button key={id} type="button" className="stop-brief-photo u-focus-ring" aria-label="Open customer photo"
            onClick={() => window.open(urls[id], '_blank', 'noopener,noreferrer')}><img src={urls[id]} alt="" /></button>
          : <span key={id} className="stop-brief-photo" aria-hidden="true" />))}
      </div>}
    </>
  );
}

// Services booked as one visit all answer with the same photos: each set shows once.
export default function StopBriefPhotos({ memberBits }) {
  const shown = new Set();
  const sets = memberBits.map(({ service, facts }) => {
    const entries = (facts?.customerFlagged || []).filter((entry) => !shown.has(entry.id));
    entries.forEach((entry) => shown.add(entry.id));
    return { id: service.id, entries };
  }).filter((set) => set.entries.length);
  if (!sets.length) return null;
  return (
    <div>
      <div className="stop-brief-photos-title">Customer photos</div>
      {sets.map((set) => <VisitPhotos key={set.id} serviceId={set.id} entries={set.entries} />)}
    </div>
  );
}
