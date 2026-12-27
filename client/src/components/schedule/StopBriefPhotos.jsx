// admin-ui-standard: v1
// The photos and notes the customer sent for this visit, on the current stop's brief (owner 2026-12-24).
import { useEffect } from 'react';
import { ActionFeedback } from '../ui';
import { adminFetch } from '../../utils/admin-fetch';
import { VISIT_PREP_LOCATION_LABELS } from '../../lib/visitPrepLabels';
import { useVisitPrepPhotoState } from '../../hooks/useVisitPrepPhotoUrls';

function VisitPhotos({ serviceId, entries }) {
  const ids = [...new Set(entries.flatMap((entry) => entry.photoIds || []))];
  const { urls, failed, retry } = useVisitPrepPhotoState(serviceId, ids.length > 0, adminFetch, ids.join(','), { retryOnFailure: true });
  const signature = entries.map((entry) => entry.id).join(',');
  // The card reads the brief without marking these as seen. Now they are on the screen, so this read marks them.
  useEffect(() => {
    adminFetch(`/admin/schedule/${encodeURIComponent(serviceId)}/visit-brief`).catch(() => {});
  }, [serviceId, signature]);
  // Each time the customer sent something: what they said, where, and those photos.
  const sets = entries.map(({ id: sent, note, locationOnProperty: spot, photoIds }) => (
    <div key={sent} className="stop-brief-sent">
      {note && <p className="m-0">{note}</p>}
      {spot && spot !== 'other' && <span className="stop-brief-source">{VISIT_PREP_LOCATION_LABELS[spot]}</span>}
      {photoIds?.length > 0 && <div className="stop-brief-photos">
        {photoIds.map((id) => (urls[id]
          ? <button key={id} type="button" className="stop-brief-photo u-focus-ring" aria-label="Open customer photo"
            onClick={() => window.open(urls[id], '_blank', 'noopener,noreferrer')}><img src={urls[id]} alt="" /></button>
          : <span key={id} className="stop-brief-photo" aria-hidden="true" />))}
      </div>}
    </div>
  ));
  return <>{failed && <ActionFeedback error onRetry={retry}>Photos did not load.</ActionFeedback>}{sets}</>;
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
