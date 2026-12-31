// admin-ui-standard: v1
// Pictures of a Pest ID entry: ours have their own address (`photoUrl`), the library's sit behind staff sign-in and carry their credit.
import { useEffect, useRef, useState } from 'react';
import { getAdminAuthToken } from '../../lib/adminAuth';
import PhotoViewer from '../PhotoViewer';
import { DocLink } from '../protocols/ServiceSopSheet';
import { cn } from '../ui';

const API = import.meta.env.VITE_API_URL || '';

// An <img> cannot send the token, so a library picture is fetched and shown from memory. Returns { src, failed, retry }.
function useStaffPhoto({ id, photoUrl }, { small = false, enabled = true } = {}) {
  const [state, setState] = useState({ src: null, failed: false });
  const [attempt, setAttempt] = useState(0);
  const asked = enabled && !photoUrl;
  useEffect(() => {
    if (!asked) return undefined;
    const controller = new AbortController();
    let objectUrl = null;
    setState({ src: null, failed: false });
    (async () => {
      try {
        const token = getAdminAuthToken();
        const res = await fetch(`${API}/api/tech/knowledge/species-photos/${encodeURIComponent(id)}${small ? '?size=small' : ''}`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const blob = await res.blob();
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setState({ src: objectUrl, failed: false });
      } catch {
        if (!controller.signal.aborted) setState({ src: null, failed: true });
      }
    })();
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [id, small, asked, attempt]);
  return { ...state, src: photoUrl || state.src, retry: () => setAttempt((n) => n + 1) };
}

// Small list picture. It loads only when its row comes near the screen.
// `size`: 'small' in a row of several, 'large' beside a paragraph.
const THUMB_SIZES = { small: 'h-9 w-9 rounded-[8px]', medium: 'h-14 w-14 rounded-[10px]', large: 'h-[72px] w-[72px] rounded-[10px]' };
export function PestPhotoThumb({ photo, size = 'medium' }) {
  const ref = useRef(null);
  const [near, setNear] = useState(typeof IntersectionObserver === 'undefined');
  const { src } = useStaffPhoto(photo, { small: true, enabled: near });
  useEffect(() => {
    if (near) return undefined;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setNear(true);
    }, { rootMargin: '300px' });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [near]);
  return (
    <span ref={ref} aria-hidden="true" data-testid="pest-photo-thumb" className={cn('block shrink-0 overflow-hidden bg-surface-sunken', THUMB_SIZES[size])}>
      {src && <img src={src} alt="" className="block h-full w-full object-cover" />}
    </span>
  );
}

// Whose picture it is and what else it must say. The licenses ask for the name wherever it shows large.
function PestPhotoCredit({ photo }) {
  return (
    <figcaption className="mt-2">
      {photo.caption && <div>{photo.caption}</div>}
      {photo.closeRelative && <div className="font-medium">Close relative shown: {photo.closeRelative}</div>}
      {photo.aiMade && <div className="font-medium">AI picture, not a real case.</div>}
      {photo.author && <>
        <div className="text-14 text-ink-secondary">Photo: {photo.author}. Resized.</div>
        <div className="flex flex-wrap gap-x-5"><DocLink href={photo.licenseUrl}>{photo.license}</DocLink><DocLink href={photo.source}>Source</DocLink></div>
      </>}
    </figcaption>
  );
}

// One picture as a pop-up shows it: a tile to tap (`onOpen`), or alone and large with its credit.
export function PestPhotoCard({ photo, name, onOpen }) {
  const { src, failed, retry } = useStaffPhoto(photo);
  const picture = <>
    {src && <img src={src} alt={onOpen ? '' : name} className={cn('block h-full w-full', onOpen ? 'object-cover' : 'object-contain')} />}
    {failed && 'Tap to try again.'}
  </>;
  const frame = 'block w-full overflow-hidden rounded-[14px] border-0 bg-surface-sunken p-0 text-16 text-zinc-900';
  if (onOpen || failed) {
    return (
      <button type="button" aria-label={failed ? `${name}: photo did not load. Tap to try again.` : name} onClick={failed ? retry : onOpen} className={cn(frame, 'aspect-[4/3] cursor-pointer u-focus-ring')}>
        {picture}
      </button>
    );
  }
  return <figure className="m-0"><div className={cn(frame, 'h-[min(400px,52dvh)]')}>{picture}</div><PestPhotoCredit photo={photo} /></figure>;
}

function PestPhotoFigure({ photo, name, wide }) {
  const { src, failed, retry } = useStaffPhoto(photo);
  const [open, setOpen] = useState(false);
  const alt = [name, photo.caption].filter(Boolean).join('. ');
  return (
    <figure className={cn('m-0 min-w-0 snap-start', wide ? 'flex-[0_1_420px]' : 'flex-[0_0_min(84%,340px)]')}>
      <button
        type="button"
        onClick={failed ? retry : () => setOpen(true)}
        disabled={!src && !failed}
        aria-label={failed ? undefined : `Enlarge photo: ${alt}`}
        className="block aspect-[4/3] w-full cursor-pointer overflow-hidden rounded-[14px] border-0 bg-surface-sunken p-0 text-16 text-zinc-900 u-focus-ring"
      >
        {src && <img src={src} alt="" className="block h-full w-full object-contain" />}
        {failed && 'Photo did not load. Tap to try again.'}
      </button>
      <PestPhotoCredit photo={photo} />
      {open && src && <PhotoViewer src={src} alt={alt} onClose={() => setOpen(false)} />}
    </figure>
  );
}

// Every picture for one entry, swiped sideways when there is more than one.
export function PestPhotoStrip({ photos, name }) {
  if (!photos?.length) return null;
  return (
    <div className="u-edge-fade flex min-w-0 snap-x snap-proximity gap-3 overflow-x-auto">
      {photos.map((photo) => <PestPhotoFigure key={photo.id} photo={photo} name={name} wide={photos.length === 1} />)}
    </div>
  );
}
