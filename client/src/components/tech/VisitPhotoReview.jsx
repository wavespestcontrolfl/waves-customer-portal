// admin-ui-standard: v1
// The photos already saved on an open visit, for a finish form that has no photo
// list of its own. They go on the customer's report when the visit is completed,
// so whoever finishes it sees them first and can delete one. No photos: nothing shows.
import React, { useCallback, useEffect, useState } from 'react';
import { getAdminAuthToken } from '../../lib/adminAuth';
import { deleteVisitPhoto, getServicePhotos } from '../../lib/service-photo-recovery';
import { onStopPhotosChanged } from '../../lib/glasses-stop-photos';
import useLockedConfirm from '../../hooks/useLockedConfirm';
import { ActionFeedback, Button, useUiDensity } from '../ui';

const DELETE_QUESTION = 'Delete this photo? It is removed from the visit for good.';

/** Asks first, then deletes a photo of an open visit. `onDone` runs after any answer from the server. */
export function useVisitPhotoDelete(serviceId, { onDone, onError }) {
  const [confirmAndRun, dialog] = useLockedConfirm();
  const remove = (photo) => confirmAndRun(DELETE_QUESTION, { title: 'Delete photo?', confirmLabel: 'Delete', cancelLabel: 'Keep' }, async () => {
    try { await deleteVisitPhoto(serviceId, photo.id, getAdminAuthToken()); }
    catch (error) { onError(error.message || 'Could not delete the photo. Try again.'); }
    onDone();
  });
  return [remove, dialog];
}

export default function VisitPhotoReview({ visit, completed = false, locked = false }) {
  const serviceId = completed ? null : visit?.id;
  const [photos, setPhotos] = useState([]);
  const [error, setError] = useState('');
  const [readFailed, setReadFailed] = useState(false);
  const [version, setVersion] = useState(0);
  const reload = useCallback(() => setVersion((n) => n + 1), []);
  // The size of the screen it is on: 48px on a completion sheet, 44px on the Schedule form.
  const inherited = useUiDensity();
  const density = inherited === 'legacy' ? 'comfortable' : inherited;
  useEffect(() => {
    if (!serviceId) return undefined;
    let alive = true;
    getServicePhotos(serviceId, getAdminAuthToken())
      .then((data) => {
        if (!alive) return;
        setReadFailed(false);
        setPhotos(data?.staged === true && Array.isArray(data.photos) ? data.photos : []);
      })
      .catch(() => { if (alive) setReadFailed(true); });
    return () => { alive = false; };
  }, [serviceId, version]);
  useEffect(() => onStopPhotosChanged(serviceId, reload), [serviceId, reload]);
  const [remove, dialog] = useVisitPhotoDelete(serviceId, { onDone: reload, onError: setError });
  if (!serviceId || (!photos.length && !error && !readFailed)) return null;
  return (
    <section aria-label="Photos on this visit" className="my-3">
      <h3 className="text-14 font-medium">Photos on this visit{photos.length > 0 && ` (${photos.length})`}</h3>
      {photos.length > 0 && <p className="mt-1 text-14">These go on the customer’s report. Delete any that should not.</p>}
      {readFailed && (
        <ActionFeedback error onRetry={reload} className="mt-2">Could not load the visit’s photos. There may be photos here that go on the customer’s report.</ActionFeedback>
      )}
      <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
        {photos.map((photo, index) => (
          <div key={photo.id} className="grid gap-1">
            <a href={photo.url} target="_blank" rel="noopener noreferrer">
              <img src={photo.url} alt={photo.caption || `Visit photo ${index + 1}`} className="aspect-square w-full rounded-md object-cover" />
            </a>
            <Button type="button" variant="ghost" density={density} disabled={locked} aria-label={`Delete visit photo ${index + 1}`} onClick={() => { setError(''); remove(photo); }}>Delete</Button>
          </div>
        ))}
      </div>
      {error && <ActionFeedback error>{error}</ActionFeedback>}
      {dialog}
    </section>
  );
}
