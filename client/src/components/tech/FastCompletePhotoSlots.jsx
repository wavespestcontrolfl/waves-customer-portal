// client/src/components/tech/FastCompletePhotoSlots.jsx
//
// The named photo slots of a Fast Complete sheet (tree & shrub, termite treatment):
// what each slot holds, the copy kept on the phone until the visit is saved, and
// the slot's own Add / Retake / remove control. A sheet passes its slots as
// { key, label, caption, required } in a constant list.
import React, { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { prepareCompletionPhoto } from '../../lib/completion-photo';
import { clearGuidedPhotoQueue, loadGuidedPhotoState, removeGuidedSlot, saveGuidedPhoto } from '../../lib/photo-local-queue';
import { Button } from '../ui';

const shortDate = (iso) => {
  const date = iso ? new Date(iso) : null;
  if (!date || Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' });
};

export const VisitPhotoIdentityContext = createContext(null);

export function buildVisitPhotoIdentity(service, ctx, operatorId) {
  return {
    customerId: String(ctx?.visit?.customerId || service?.customerId || '').trim(),
    propertyId: String(ctx?.visit?.propertyId || service?.propertyId || '').trim(),
    operatorId: String(operatorId || '').trim(),
  };
}

export function GuidedQueueClearer({ serviceId, response }) {
  useEffect(() => {
    if (Number(response?.completionPhotoUpload?.failed) > 0) return;
    clearGuidedPhotoQueue(serviceId).catch(() => {});
  }, [serviceId, response]);
  return null;
}

function parseDispatchServiceId(base) {
  const parts = String(base || '').split('/');
  return parts[1] === 'admin' && parts[2] === 'dispatch' && parts[3] && parts[3] !== 'undefined' ? parts[3] : '';
}

// `slots` is slot key -> prepared photo; `list` is the photos in slot order.
export function usePhotoSlotState({ base, slots: slotDefs }) {
  const serviceId = parseDispatchServiceId(base);
  const visitIdentity = useContext(VisitPhotoIdentityContext);
  const [slots, setSlots] = useState({});
  const [busyKeys, setBusyKeys] = useState(() => new Set());
  const [errors, setErrors] = useState({});
  const list = useMemo(
    () => slotDefs.filter((slot) => slots[slot.key]).map((slot) => ({ ...slots[slot.key], slotKey: slot.key })),
    [slotDefs, slots],
  );

  const setPhoto = useCallback((key, photo) => {
    setSlots((prev) => {
      const next = { ...prev };
      if (photo) next[key] = photo;
      else delete next[key];
      return next;
    });
  }, []);
  const setSlotBusy = useCallback((key, isBusy) => {
    setBusyKeys((prev) => {
      const next = new Set(prev);
      if (isBusy) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);
  const addPhoto = useCallback(async (key, file) => {
    setErrors((prev) => ({ ...prev, [key]: '' }));
    setSlotBusy(key, true);
    try {
      const prepared = await prepareCompletionPhoto(file);
      setPhoto(key, prepared);
      if (serviceId) {
        // A photo the phone could not keep must not leave the one it replaced to come back when the sheet reopens.
        await saveGuidedPhoto(serviceId, { id: `${key}-${Date.now()}`, slot: key, data: prepared.data, name: prepared.name, capturedAt: prepared.capturedAt }, visitIdentity)
          .catch(() => removeGuidedSlot(serviceId, key, visitIdentity).catch(() => {}));
      }
    } catch (err) {
      setErrors((prev) => ({ ...prev, [key]: err?.message || 'Could not prepare that photo.' }));
    }
    setSlotBusy(key, false);
  }, [setPhoto, setSlotBusy, serviceId, visitIdentity]);

  const loading = busyKeys.size > 0;
  // Photos taken before the sheet was closed or the phone reloaded come back.
  useEffect(() => {
    let live = true;
    if (serviceId) {
      loadGuidedPhotoState(serviceId, visitIdentity).then(({ photos: saved }) => {
        if (!live) return;
        setSlots((prev) => {
          // Only empty slots fill: an unchanged set keeps its photo read.
          const missing = saved.filter((photo) => slotDefs.some((slot) => slot.key === photo.slot) && photo.data && !prev[photo.slot]);
          if (!missing.length) return prev;
          return { ...prev, ...Object.fromEntries(missing.map((photo) => [photo.slot, { data: photo.data, name: photo.name || `${photo.slot}.jpg`, capturedAt: photo.capturedAt || null }])) };
        });
      }).catch(() => {});
    }
    return () => { live = false; };
  }, [serviceId, visitIdentity, slotDefs]);

  const clearPhoto = useCallback((key) => {
    setPhoto(key, null);
    if (serviceId) removeGuidedSlot(serviceId, key, visitIdentity).catch(() => {});
  }, [setPhoto, serviceId, visitIdentity]);
  return { slots, list, busy: loading, busyKeys, errors, addPhoto, clearPhoto };
}

/**
 * The slots to show. With Video and Photos on the sheet (`hasCapture`) an empty one is left out: the picture that fits it
 * fills it, and it shows then, to check or take off (owner 2026-12-28).
 */
export function slotsToShow(slotDefs, photos, hasCapture) {
  const inUse = ({ key }) => photos.slots[key] || photos.busyKeys.has(key) || photos.errors[key];
  return slotDefs.filter((slot) => inUse(slot) || !(hasCapture || slot.retired));
}

export function PhotoSlot({ slot, photo, last, busy, error, locked, onFile, onClear }) {
  const inputRef = useRef(null);
  // An expired or broken link shows nothing rather than a broken image.
  const [lastBroken, setLastBroken] = useState(false);
  const captionId = useId();
  return (
    <div className="tech-ts-slot">
      <div className="tech-ts-slot-row">
        <div className="tech-ts-slot-text">
          <p className="tech-ts-slot-label">{photo ? `${slot.label} · Added` : slot.label}</p>
          <p id={captionId} className="sr-only">{slot.caption}</p>
        </div>
        <Button
          type="button"
          variant="primary"
          className="tech-visit-action"
          aria-label={`${photo ? 'Retake' : 'Add'} ${slot.label} photo`}
          aria-describedby={captionId}
          loading={busy}
          disabled={locked || busy}
          onClick={() => inputRef.current?.click()}
        >
          {photo ? 'Retake' : 'Add'}
        </Button>
      </div>
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        className="sr-only"
        tabIndex={-1}
        aria-label={`${slot.label} photo file`}
        disabled={locked}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) onFile(file);
        }}
      />
      {(photo || (last && !lastBroken)) && (
        <div className="tech-ts-slot-pair">
          {last && !lastBroken && (
            <figure className="tech-ts-slot-figure">
              <img className="tech-ts-slot-image" src={last.url} alt={`${slot.label}, last visit`} loading="lazy" onError={() => setLastBroken(true)} />
              <figcaption className="tech-visit-muted">{`Last time${shortDate(last.takenAt) ? ` · ${shortDate(last.takenAt)}` : ''}`}</figcaption>
            </figure>
          )}
          {photo && (
            <figure className="tech-ts-slot-figure">
              <img className="tech-ts-slot-image" src={photo.data} alt={`${slot.label} photo`} />
              <figcaption className="tech-visit-muted">Today</figcaption>
              <button type="button" className="tech-ts-slot-remove" aria-label={`Remove ${slot.label} photo`} disabled={locked || busy} onClick={onClear}><span aria-hidden="true">×</span></button>
            </figure>
          )}
        </div>
      )}
      {error && <p className="tech-visit-warning" role="alert">{error}</p>}
    </div>
  );
}
