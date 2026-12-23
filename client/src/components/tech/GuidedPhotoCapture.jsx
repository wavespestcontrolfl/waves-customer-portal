import { useEffect, useRef, useState } from 'react';
import { Camera, Check, Plus } from 'lucide-react';
import { ActionFeedback, Button } from '../ui';
import { prepareCompletionPhoto } from '../../lib/completion-photo';
import { extractPhotoExif, isCurbZoomSuspected } from '../../lib/photo-exif';
import { loadGuidedPhotoState, recordGuidedSkip, removeGuidedPhoto, removeGuidedSlot, saveGuidedPhoto } from '../../lib/photo-local-queue';

const MAX_PHOTOS = 5;
const EXTRA_SLOTS = {
  lawn: ['extra_1', 'extra_2'],
  tree_shrub: ['whole_palm', 'oldest_fronds'],
};
const CORE_SLOTS = {
  lawn: [
    { key: 'front', label: 'Front / curb', skipReason: null },
    { key: 'back', label: 'Back / side', skipReason: 'No back access' },
    { key: 'trouble', label: 'Worst spot (12-in)', skipReason: 'Yard looks clean', isCloseUp: true },
  ],
  tree_shrub: [
    { key: 'front_beds', label: 'Front bed / hedge', skipReason: null },
    { key: 'back_landscape', label: '2nd bed / back', skipReason: 'No back access' },
    { key: 'leaf_close_up', label: '12-in leaf / twig', skipReason: 'Plants look clean', isCloseUp: true },
  ],
};

function PriorSpotFlash({ spot, onContinue, onCancel }) {
  if (!spot) return null;
  return (
    <div className="rounded-xl border border-zinc-300 bg-zinc-50 p-3 space-y-2" role="status">
      <p className="text-sm font-medium text-zinc-900">Match last visit&apos;s spot: {spot.label}</p>
      {spot.photoUrl && <img src={spot.photoUrl} alt={spot.label} className="h-24 w-24 rounded-lg object-cover border border-zinc-200" />}
      <div className="flex gap-2">
        <Button aria-label="Open camera now" type="button" onClick={onContinue}>Camera</Button>
        <Button type="button" variant="secondary" onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  );
}

function SlotButton({ slot, photo, skipReason, disabled, onOpen, onSkip }) {
  const done = Boolean(photo);
  return (
    <div className="flex flex-col gap-1.5 rounded-xl border border-zinc-200 bg-white p-2.5">
      <Button type="button" variant={done ? 'secondary' : 'primary'} disabled={disabled} onClick={() => onOpen(slot)}>
        {done ? <Check className="h-4 w-4 mr-1" aria-hidden="true" /> : <Camera className="h-4 w-4 mr-1" aria-hidden="true" />}
        {slot.label}
      </Button>
      {done && <span className="text-sm text-zinc-700">Saved on phone</span>}
      {!done && skipReason && <span className="text-sm text-zinc-600">Skipped: {skipReason}</span>}
      {!done && !skipReason && slot.skipReason && (
        <Button type="button" variant="ghost" disabled={disabled} onClick={() => onSkip(slot.key, slot.skipReason)}>
          Skip: {slot.skipReason}
        </Button>
      )}
    </div>
  );
}

function PhotoThumbStrip({ photos, onRemove }) {
  if (!photos.length) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {photos.map((p) => (
        <div key={p.id} className="relative">
          <img src={p.data} alt={p.slot} className="h-14 w-14 rounded-lg object-cover border border-zinc-200" />
          <button type="button" aria-label={`Remove ${p.slot}`} onClick={() => onRemove(p)} className="absolute -right-1 -top-1 rounded-full bg-zinc-900 px-1.5 text-xs text-white">×</button>
        </div>
      ))}
    </div>
  );
}

async function processCapturedFile({ serviceId, file, activeSlot, priorTroubleSpot, visitIdentity }) {
  const [exif, prepared] = await Promise.all([extractPhotoExif(file), prepareCompletionPhoto(file)]);
  const zoomWarn = activeSlot.isCloseUp && isCurbZoomSuspected(exif)
    ? 'Looks zoomed from the curb. Step 1 ft from the grass or leaves for a true close-up, or keep this photo.'
    : '';
  const troubleAreaId = activeSlot.isCloseUp ? priorTroubleSpot?.id || null : null;
  const enrichedExif = troubleAreaId ? { ...(exif || {}), troubleAreaId } : exif;
  const next = await saveGuidedPhoto(serviceId, {
    id: `${activeSlot.key}-${Date.now()}`, slot: activeSlot.key, data: prepared.data, name: prepared.name,
    capturedAt: prepared.capturedAt, exif: enrichedExif, troubleAreaId,
  }, visitIdentity);
  return { next, prepared, enrichedExif, zoomWarn };
}

function resolveDisplayedPhotos(externalSlots, localPhotos) {
  if (!externalSlots) return localPhotos;
  return Object.entries(externalSlots)
    .filter(([, photo]) => Boolean(photo?.data))
    .map(([slot, photo]) => ({ id: `slot:${slot}`, slot, data: photo.data }));
}

function identitySignature(id) {
  if (!id) return '';
  return [id.customerId || '', id.propertyId || '', id.operatorId || ''].join('|');
}

function GuidedPhotoHeader({ count, nextExtraKey, disabled, onAddExtra }) {
  return (
    <div className="flex items-center justify-between gap-2">
      <h3 className="text-sm font-semibold text-zinc-900">Arrival photos ({count} / {MAX_PHOTOS})</h3>
      {count < MAX_PHOTOS && nextExtraKey && (
        <Button type="button" variant="secondary" disabled={disabled} onClick={() => onAddExtra({ key: nextExtraKey, label: 'Extra photo', isCloseUp: true })}>
          <Plus className="h-4 w-4 mr-1" aria-hidden="true" />Add
        </Button>
      )}
    </div>
  );
}

const EMPTY_STATE = { photos: [], skips: {}, identity: null };

function useHydratedPhotoState(serviceId, visitIdentity, onRestorePhotos, onReset) {
  const [state, setState] = useState(EMPTY_STATE);
  const identityKey = identitySignature(visitIdentity);
  const restoreRef = useRef(onRestorePhotos);
  const identityRef = useRef(visitIdentity);
  const resetRef = useRef(onReset);
  restoreRef.current = onRestorePhotos;
  identityRef.current = visitIdentity;
  resetRef.current = onReset;

  useEffect(() => {
    let cancelled = false;
    setState(EMPTY_STATE);
    resetRef.current?.();
    loadGuidedPhotoState(serviceId, identityRef.current).then((loaded) => {
      if (cancelled) return;
      setState(loaded);
      if (loaded.photos.length) restoreRef.current?.(loaded.photos);
    });
    return () => { cancelled = true; };
  }, [serviceId, identityKey]);

  return [state, setState];
}

export default function GuidedPhotoCapture({
  serviceId, visitIdentity = null, mode = 'lawn', priorTroubleSpot = null, disabled = false,
  onChange, onCaptureFile, onCapturePrepared, onBusyChange, onRemoveSlot, onRestorePhotos, externalSlots = null,
}) {
  const slots = CORE_SLOTS[mode] || CORE_SLOTS.lawn;
  const extraKeys = EXTRA_SLOTS[mode] || EXTRA_SLOTS.lawn;
  const [activeSlot, setActiveSlot] = useState(null);
  const [flashSpot, setFlashSpot] = useState(false);
  const [zoomWarn, setZoomWarn] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const fileRef = useRef(null);
  const timerRef = useRef(null);
  const [state, setState] = useHydratedPhotoState(serviceId, visitIdentity, onRestorePhotos, () => {
    setZoomWarn(''); setError(''); setFlashSpot(false); clearTimeout(timerRef.current);
  });
  useEffect(() => () => clearTimeout(timerRef.current), []);

  const openCamera = (slot) => {
    clearTimeout(timerRef.current);
    setActiveSlot(slot);
    if (slot.isCloseUp && priorTroubleSpot && !flashSpot) {
      setFlashSpot(true);
      timerRef.current = setTimeout(() => { setFlashSpot(false); fileRef.current?.click(); }, 2000);
      return;
    }
    fileRef.current?.click();
  };

  const handleFile = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !activeSlot) return;
    setBusy(true); setError(''); setZoomWarn('');
    onBusyChange?.(activeSlot.key, true);
    try {
      const res = await processCapturedFile({ serviceId, file, activeSlot, priorTroubleSpot, visitIdentity });
      setZoomWarn(res.zoomWarn); setState(res.next); onChange?.(res.next);
      if (onCapturePrepared) onCapturePrepared(activeSlot.key, res.prepared, res.enrichedExif);
      else onCaptureFile?.(activeSlot.key, file, res.enrichedExif);
    } catch (err) { setError(err?.message || 'Could not save photo.'); } finally {
      onBusyChange?.(activeSlot.key, false); setBusy(false);
    }
  };

  const updateState = (next) => { setState(next); onChange?.(next); };
  const displayedPhotos = resolveDisplayedPhotos(externalSlots, state.photos);
  const bySlot = Object.fromEntries(displayedPhotos.map((p) => [p.slot, p]));
  const nextExtraKey = extraKeys.find((k) => !bySlot[k]) || null;
  const removePhoto = async (photo) => {
    const next = await (externalSlots ? removeGuidedSlot(serviceId, photo.slot, visitIdentity) : removeGuidedPhoto(serviceId, photo.id, visitIdentity));
    updateState(next);
    onRemoveSlot?.(photo.slot);
  };
  const skipSlot = async (slotKey, reason) => {
    updateState(await recordGuidedSkip(serviceId, slotKey, reason, visitIdentity));
  };
  const lockControls = disabled || busy;

  return (
    <section className="space-y-2.5" aria-label="Guided arrival photos">
      <GuidedPhotoHeader count={displayedPhotos.length} nextExtraKey={nextExtraKey} disabled={lockControls} onAddExtra={openCamera} />
      <input ref={fileRef} type="file" accept="image/*" capture="environment" className="hidden" aria-label="Capture arrival photo" onChange={handleFile} />
      {flashSpot && <PriorSpotFlash spot={priorTroubleSpot} onContinue={() => { clearTimeout(timerRef.current); setFlashSpot(false); fileRef.current?.click(); }} onCancel={() => { clearTimeout(timerRef.current); setFlashSpot(false); }} />}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        {slots.map((slot) => <SlotButton key={slot.key} slot={slot} photo={bySlot[slot.key]} skipReason={state.skips[slot.key]} disabled={lockControls} onOpen={openCamera} onSkip={skipSlot} />)}
      </div>
      {zoomWarn && <ActionFeedback>{zoomWarn}</ActionFeedback>}
      {error && <ActionFeedback error>{error}</ActionFeedback>}
      <PhotoThumbStrip photos={displayedPhotos} onRemove={removePhoto} />
    </section>
  );
}
