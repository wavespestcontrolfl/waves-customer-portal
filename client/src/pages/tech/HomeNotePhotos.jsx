// admin-ui-standard: v1
// Photos beside "About this home" (HomeNoteSection.jsx). Staff only, like the note.
import { useCallback, useRef, useState } from 'react';
import { filesToImageParts } from '../../utils/ibImages';
import { Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui';

const HOME_CHANGED = 'home-changed';
const pickProblem = ({ failed, skipped }) => [
  failed.length > 0 && `Couldn't read ${failed.join(', ')}.`,
  skipped > 0 && 'Add up to 4 photos at a time.',
].filter(Boolean).join(' ');

// Adds and removes photos for the home named by `homeKey`. An answer that lands after the panel moved to another home is dropped.
export function useHomePhotos({ request, route, customerId, homeKey, onPhotos }) {
  const [status, setStatus] = useState({ busy: false, error: '' });
  const homeRef = useRef(homeKey);
  homeRef.current = homeKey;
  const run = useCallback(async (work) => {
    const home = homeKey;
    const send = async (path, options) => {
      const out = await request(`${route}/photos${path}`, options);
      if (homeRef.current !== home) throw new Error(HOME_CHANGED);
      if (Array.isArray(out?.photos)) onPhotos(out.photos);
    };
    setStatus({ busy: true, error: '' });
    let error = '';
    try {
      error = await work(send, () => homeRef.current === home) || '';
    } catch (err) {
      error = err.message === HOME_CHANGED ? '' : String(err?.message || err).slice(0, 160);
    }
    setStatus({ busy: false, error });
    return !error;
  }, [request, route, homeKey, onPhotos]);
  const add = (files) => run(async (send, sameHome) => {
    const picked = await filesToImageParts(files);
    for (const part of picked.parts) {
      if (!sameHome()) return '';
      await send('', { method: 'POST', body: JSON.stringify({ data: part.data, expectedCustomerId: customerId }) });
    }
    return pickProblem(picked);
  });
  const remove = (id) => run((send) => send(`/${id}`, { method: 'DELETE' }));
  return { ...status, add, remove };
}

function PhotoDialog({ photo, number, busy, error, onRemove, onClose }) {
  const [confirming, setConfirming] = useState(false);
  return (
    <Dialog open onClose={onClose} size="lg" layer={1200}>
      <DialogHeader><DialogTitle>Photo {number}</DialogTitle></DialogHeader>
      <DialogBody>
        <img src={photo.url} alt={`This home, photo ${number}`} className="mx-auto block max-h-[70vh] max-w-full rounded-md object-contain" />
        {error && <p role="alert" className="mt-3 text-14 text-alert-fg">{error}</p>}
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={confirming ? () => setConfirming(false) : onClose}>{confirming ? 'Keep photo' : 'Close'}</Button>
        {confirming
          ? <Button variant="primary" disabled={busy} onClick={onRemove}>{busy ? 'Removing…' : 'Remove photo'}</Button>
          : <Button variant="ghost" onClick={() => setConfirming(true)}>Remove</Button>}
      </DialogFooter>
    </Dialog>
  );
}

export default function HomeNotePhotos({ photos, busy, error, onRemove }) {
  const [openId, setOpenId] = useState(null);
  const index = photos.findIndex((photo) => photo.id === openId);
  const remove = async () => { if (await onRemove(openId)) setOpenId(null); };
  return (
    <>
      {photos.length > 0 && (
        <div className="flex flex-wrap gap-2 px-4 pb-3" role="group" aria-label="Photos of this home">
          {photos.map((photo, i) => (
            <button key={photo.id} type="button" onClick={() => setOpenId(photo.id)} aria-label={`Open photo ${i + 1}`} className="u-focus-ring h-16 w-16 overflow-hidden rounded-md border-0 p-0">
              <img src={photo.url} alt="" className="h-full w-full object-cover" />
            </button>
          ))}
        </div>
      )}
      {index >= 0 && <PhotoDialog key={openId} photo={photos[index]} number={index + 1} busy={busy} error={error} onRemove={remove} onClose={() => setOpenId(null)} />}
    </>
  );
}
