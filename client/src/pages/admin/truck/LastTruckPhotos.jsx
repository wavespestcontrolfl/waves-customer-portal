// admin-ui-standard: v1
// A truck's last photo set beside its new one, under the truck in Equipment, so new damage shows. Nothing until there is a set.
import { Fragment, useEffect, useState } from 'react';
import PhotoViewer from '../../../components/PhotoViewer';
import { ActionFeedback } from '../../../components/ui';
import { formatETDate } from '../../../lib/timezone';
import { adminFetch } from '../../../utils/admin-fetch';
import { PHOTO_SLOTS } from './photoSlots';

function useSets(truckId) {
  const [state, setState] = useState({ sets: [] });
  const [round, setRound] = useState(0);
  useEffect(() => {
    let live = true;
    adminFetch(`/admin/equipment-maintenance/${truckId}/photos`)
      .then(({ sets }) => { if (live) setState({ sets }); })
      .catch(() => { if (live) setState({ sets: [], failed: true }); });
    return () => { live = false; };
  }, [truckId, round]);
  return { ...state, retry: () => setRound((n) => n + 1) };
}

function Picture({ url, name, onOpen }) {
  if (!url) return <span className="text-14 text-ink-secondary">No photo</span>;
  return (
    <button type="button" aria-label={`Enlarge ${name}`} onClick={() => onOpen({ url, name })} className="u-focus-ring block w-full cursor-zoom-in rounded-md border-0 bg-transparent p-0">
      <img src={url} alt="" loading="lazy" className="block aspect-[4/3] w-full rounded-md object-cover" />
    </button>
  );
}

export default function LastTruckPhotos({ truckId }) {
  const { sets, failed, retry } = useSets(truckId);
  const [open, setOpen] = useState(null);
  if (failed) return <ActionFeedback error onRetry={retry} className="mt-4">Truck photos did not load.</ActionFeedback>;
  if (!sets.length) return null;
  // The server answers newest first; the new one stands on the right.
  const columns = [...sets].reverse().map((set, index) => ({ ...set, title: index === sets.length - 1 ? 'New' : 'Last' }));
  return (
    <div className="mt-4 grid max-w-xl grid-cols-2 gap-3 text-14">
      {columns.map(({ id, title, takenAt }) => (
        <span key={id} className="font-semibold text-ink-primary u-nums">{`${title}, ${formatETDate(takenAt, { month: 'short', day: 'numeric' })}`}</span>
      ))}
      {PHOTO_SLOTS.map(([slot, label]) => (
        <Fragment key={slot}>
          <span className="col-span-2 -mb-2 text-ink-secondary">{label}</span>
          {columns.map(({ id, title, photos }) => <Picture key={id} url={photos[slot]} name={`${title} ${label}`} onOpen={setOpen} />)}
        </Fragment>
      ))}
      {open && <PhotoViewer src={open.url} alt={open.name} onClose={() => setOpen(null)} />}
    </div>
  );
}
