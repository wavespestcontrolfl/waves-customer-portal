// What was diagnosed on a past visit, for staff: each problem's photos and the name a person gave it (owner 2026-12-28). On the Brief's
// past visits and on the customer's page.
import { useEffect, useState } from 'react';
import { adminFetch } from '../lib/adminFetch';
import PhotoViewer from './PhotoViewer';
import { requestReason } from '../lib/requestReason';

// An <img> cannot send the token, so a photo is fetched and shown from memory.
function useReadPhoto(id, index) {
  const [state, setState] = useState({ src: null, failed: false });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let gone = false;
    let src = null;
    setState({ src: null, failed: false });
    adminFetch(`/tech/snap-id/read/${id}/photo/${index}`).then(async (res) => {
      if (!res.ok) throw new Error(requestReason("", res.status));
      const blob = await res.blob();
      if (gone) return;
      src = URL.createObjectURL(blob);
      setState({ src, failed: false });
    }).catch(() => { if (!gone) setState({ src: null, failed: true }); });
    return () => { gone = true; if (src) URL.revokeObjectURL(src); };
  }, [id, index, attempt]);
  return { ...state, retry: () => setAttempt((n) => n + 1) };
}

function ReadPhoto({ id, index, name }) {
  const { src, failed, retry } = useReadPhoto(id, index);
  const [open, setOpen] = useState(false);
  const alt = `${name}, photo ${index + 1}`;
  return <>
    <button type="button" disabled={!src && !failed} aria-label={failed ? `Load again: ${alt}` : `Enlarge: ${alt}`} onClick={failed ? retry : () => setOpen(true)}
      className="block h-[72px] w-[72px] shrink-0 cursor-pointer overflow-hidden rounded-[10px] border-0 bg-surface-sunken p-0 text-14 text-inherit u-focus-ring">
      {src && <img src={src} alt="" className="block h-full w-full object-cover" />}
      {failed && 'Retry'}
    </button>
    {open && src && <PhotoViewer src={src} alt={alt} onClose={() => setOpen(false)} />}
  </>;
}

export default function VisitDiagnoses({ diagnoses }) {
  return (diagnoses || []).map(({ id, name, photos }) => (
    <div key={id} className="my-2 flex flex-wrap items-center gap-2 text-14">
      {Array.from({ length: photos }, (_, index) => <ReadPhoto key={index} id={id} index={index} name={name || 'Not named'} />)}
      <div>
        <div className="font-medium">{name || 'Not named'}</div>
        {name && <div className="opacity-80">Diagnosed</div>}
      </div>
    </div>
  ));
}
