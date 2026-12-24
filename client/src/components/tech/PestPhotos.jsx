import { useEffect, useRef, useState } from 'react';
import { getAdminAuthToken } from '../../lib/adminAuth';
import PhotoViewer from '../PhotoViewer';

const API = import.meta.env.VITE_API_URL || '';
const LINK_STYLE = { color: 'var(--tf-ocean)', fontWeight: 600, textDecoration: 'underline', minHeight: 44, display: 'inline-flex', alignItems: 'center' };

// Pictures sit behind staff sign-in and an <img> cannot send the token, so the
// file is fetched and shown from memory. Returns { src, failed, retry }.
function useStaffPhoto(id, { small = false, enabled = true } = {}) {
  const [state, setState] = useState({ src: null, failed: false });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!enabled) return undefined;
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
  }, [id, small, enabled, attempt]);
  return { ...state, retry: () => setAttempt((n) => n + 1) };
}

// Small list picture. It loads only when its row comes near the screen.
export function PestPhotoThumb({ photo }) {
  const ref = useRef(null);
  const [near, setNear] = useState(typeof IntersectionObserver === 'undefined');
  const { src } = useStaffPhoto(photo.id, { small: true, enabled: near });
  useEffect(() => {
    if (near) return undefined;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setNear(true);
    }, { rootMargin: '300px' });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [near]);
  return (
    <span ref={ref} aria-hidden="true" data-testid="pest-photo-thumb" style={{ width: 56, height: 56, flex: '0 0 56px', borderRadius: 10, overflow: 'hidden', background: 'var(--tf-line)' }}>
      {src && <img src={src} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />}
    </span>
  );
}

function PestPhotoFigure({ photo, name, wide }) {
  const { src, failed, retry } = useStaffPhoto(photo.id);
  const [open, setOpen] = useState(false);
  const alt = `${name}. ${photo.caption}`;
  return (
    <figure style={{ margin: 0, flex: wide ? '0 1 420px' : '0 0 min(84%, 340px)', minWidth: 0, scrollSnapAlign: 'start' }}>
      <button
        type="button"
        onClick={failed ? retry : () => setOpen(true)}
        disabled={!src && !failed}
        aria-label={failed ? undefined : `Enlarge photo: ${alt}`}
        style={{ display: 'block', width: '100%', aspectRatio: '4 / 3', padding: 0, border: '1px solid var(--tf-line)', borderRadius: 12, overflow: 'hidden', background: 'var(--tf-line)', color: 'var(--tf-ink)', fontSize: 16, cursor: 'pointer' }}
      >
        {src && <img src={src} alt="" style={{ width: '100%', height: '100%', objectFit: 'contain', display: 'block' }} />}
        {failed && 'Photo did not load. Tap to try again.'}
      </button>
      <figcaption style={{ display: 'grid', marginTop: 6 }}>
        <span>{photo.caption}</span>
        {photo.closeRelative && <strong>Close relative shown: {photo.closeRelative}</strong>}
        <span className="tf-muted">Photo: {photo.author}. Resized.</span>
        <span style={{ display: 'flex', flexWrap: 'wrap', columnGap: 16 }}>
          <a href={photo.licenseUrl} target="_blank" rel="noopener noreferrer" style={LINK_STYLE}>{photo.license}</a>
          <a href={photo.source} target="_blank" rel="noopener noreferrer" style={LINK_STYLE}>Source</a>
        </span>
      </figcaption>
      {open && src && <PhotoViewer src={src} alt={alt} onClose={() => setOpen(false)} />}
    </figure>
  );
}

// Every picture for one entry, swiped sideways when there is more than one.
export function PestPhotoStrip({ photos, name }) {
  if (!photos?.length) return null;
  return (
    <div style={{ display: 'flex', gap: 12, overflowX: 'auto', scrollSnapType: 'x proximity', minWidth: 0 }}>
      {photos.map((photo) => <PestPhotoFigure key={photo.id} photo={photo} name={name} wide={photos.length === 1} />)}
    </div>
  );
}
