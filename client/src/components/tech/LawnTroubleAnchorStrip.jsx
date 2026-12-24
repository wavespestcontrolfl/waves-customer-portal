import { useMemo, useRef, useState } from 'react';
import { ActionFeedback, Button } from '../ui';
import { isCurbZoomSuspected } from '../../lib/photo-exif';

function resolveKnownSpots(ctx) {
  const known = ctx?.troubleAreas?.known;
  if (!Array.isArray(known)) return [];
  return known.filter((a) => a && typeof a.id === 'string' && a.id.trim());
}

export function stampTroubleAnchorOnPayload(body, anchorId) {
  if (!body || typeof body !== 'string') return { body, curbZoomed: false };
  try {
    const parsed = JSON.parse(body);
    if (!Array.isArray(parsed?.photos)) return { body, curbZoomed: false };
    let changed = false;
    let curbZoomed = false;
    const photos = parsed.photos.map((photo) => {
      if (!photo || photo.zone !== 'trouble') return photo;
      if (isCurbZoomSuspected(photo.captureExif)) curbZoomed = true;
      if (!anchorId) return photo;
      changed = true;
      return { ...photo, captureExif: { ...(photo.captureExif || {}), troubleAreaId: anchorId } };
    });
    return { body: changed ? JSON.stringify({ ...parsed, photos }) : body, curbZoomed };
  } catch {
    return { body, curbZoomed: false };
  }
}

export function useLawnTroubleAnchor(ctx, send) {
  const spots = useMemo(() => resolveKnownSpots(ctx), [ctx]);
  const defaultId = spots.length === 1 ? spots[0].id : null;
  const [selectedId, setSelectedId] = useState(undefined);
  const [zoomWarn, setZoomWarn] = useState('');
  const activeId = selectedId === undefined ? defaultId : selectedId;
  const anchorRef = useRef(activeId);
  anchorRef.current = activeId;

  const wrappedRequest = useMemo(() => {
    if (typeof send !== 'function') return send;
    return (url, opts) => {
      if (String(url || '').includes('lawn-assessment/assess') && opts?.body) {
        const res = stampTroubleAnchorOnPayload(opts.body, anchorRef.current);
        setZoomWarn(res.curbZoomed ? 'Looks zoomed from the curb. Step 1 ft from the grass for a true close-up, or keep this photo.' : '');
        return send(url, { ...opts, body: res.body });
      }
      return send(url, opts);
    };
  }, [send]);

  return { spots, activeId, setActiveId: setSelectedId, zoomWarn, request: wrappedRequest };
}

export function formatTroubleSpotLabel(spot) {
  if (!spot || typeof spot !== 'object') return 'Known spot';
  const place = String(spot.placeLabel || spot.place || '').trim();
  const type = String(spot.typeLabel || spot.type || '').trim();
  if (place && type) return `${place} — ${type}`;
  return place || type || String(spot.label || '').trim() || 'Known spot';
}

export default function LawnTroubleAnchorStrip({ anchor }) {
  if (!anchor?.spots?.length && !anchor?.zoomWarn) return null;
  return (
    <div className="mx-4 mb-2 rounded-xl border border-zinc-200 bg-zinc-50 p-3 space-y-2" role="region" aria-label="Prior trouble spot anchor">
      {anchor.spots.length > 0 && (
        <>
          <p className="text-sm font-medium text-zinc-900">Anchor Problem spot photo to a known spot</p>
          <div className="flex flex-wrap gap-1.5">
            {anchor.spots.map((spot) => (
              <Button key={spot.id} type="button" size="sm" variant={anchor.activeId === spot.id ? 'primary' : 'secondary'} onClick={() => anchor.setActiveId(spot.id)}>
                {formatTroubleSpotLabel(spot)}
              </Button>
            ))}
            <Button aria-label="New spot" type="button" size="sm" variant={anchor.activeId === null ? 'primary' : 'secondary'} onClick={() => anchor.setActiveId(null)}>
              New
            </Button>
          </div>
        </>
      )}
      {anchor.zoomWarn && <ActionFeedback>{anchor.zoomWarn}</ActionFeedback>}
    </div>
  );
}
