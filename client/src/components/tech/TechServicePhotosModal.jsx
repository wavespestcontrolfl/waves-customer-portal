// client/src/components/tech/TechServicePhotosModal.jsx
//
// Tech-side service photo manager. Surfaces an existing tech-track
// API contract (POST/GET /api/tech/services/:id/photos) that until
// now had no UI — techs were working around it via curl/Postman.
//
// Endpoints:
//   GET  /api/tech/services/:id/photos  -> presigned thumbnails
//   POST /api/tech/services/:id/photos  -> multipart upload
//
// Photos taken before completion are staged against the scheduled visit.
// The completion transaction promotes them into service_photos once the
// immutable service_record exists, preserving true before/progress capture.
//
// PhotoType options come from VALID_PHOTO_TYPES in tech-track.js
// (before / after / issue / progress). Keep this set in sync if the
// server set ever changes — the UI lets users pick one before each
// upload so photos categorize correctly for the missed_photo
// detector / customer-track view downstream.
import { useCallback, useEffect, useRef, useState, useId } from 'react';
import { Camera, Glasses } from 'lucide-react';
import { useTechSurfacePortal } from './fieldPortal';
import { createPortal } from 'react-dom';
import useIsMobile from '../../hooks/useIsMobile';
import useModalFocus from '../../hooks/useModalFocus';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
import useServicePhotoRecovery, { createServicePhotoDeviceIdentity } from '../../hooks/useServicePhotoRecovery';
import useGlassesServicePhoto from '../../hooks/useGlassesServicePhoto';
import { useStopPhotosOnPhone } from '../../hooks/useGlassesStopPhotos';
import { MAX_VISIT_PHOTOS, isDraftOfStopPhoto, onStopPhotosChanged, removeStopPhoto } from '../../lib/glasses-stop-photos';
import { getServicePhotoDraft } from '../../lib/completion-resume-store';
import { getAdminAuthToken } from '../../lib/adminAuth';
import { ensureCurrentDeviceIdentity, getServicePhotos } from '../../lib/service-photo-recovery';
import { DVH } from '../../lib/viewportUnits';
import TechPhotoMarksModal from './TechPhotoMarksModal';
import { useVisitPhotoDelete } from './VisitPhotoReview';
import { UiSurface, Button, Field, Input, ActionFeedback, cn } from '../ui';
import useLockedConfirm from '../../hooks/useLockedConfirm';
import '../../styles/tech-workflow.css';

const API = import.meta.env.VITE_API_URL || '';
const MAX_SERVICE_PHOTOS = MAX_VISIT_PHOTOS;
const PHOTO_TYPES = ['before', 'after', 'progress', 'issue'];
// Mirrors MARKABLE_PHOTO_TYPES in tech-track.js. 'before' is definitionally
// pre-treatment, so it can never carry treated-point marks.
const MARKABLE_PHOTO_TYPES = new Set(['after', 'progress', 'issue']);
const hasUploadReceipt = photo => Boolean(photo?.uploadReceipt?.photo?.id);
const closeConfirmationMessage = photo => (hasUploadReceipt(photo)
  ? 'The photo is attached, but the pending report update notice is not saved on this device. Close anyway?'
  : 'This photo is not saved on this device. Close and discard the selected photo?');
const unavailableRecoveryMessage = (photo) => {
  if (photo.stage === 'reconciliation_handed_off') {
    return 'This handed-off notice could not be saved on this device. The photo remains attached and the office owns the remaining report updates.';
  }
  if (hasUploadReceipt(photo)) {
    return 'The photo is attached, but this pending report update notice is not saved on this device. Keep the app open until it is resolved.';
  }
  return 'This photo is not saved on this device. Keep the app open until upload finishes, or the selected photo may be lost.';
};

function PendingPhotoRecovery({ photo, serviceId, uploading, deviceSaveState, restored, discarding, onRetry, onDiscard }) {
  if (!photo) return null;
  const handedOff = photo.stage === 'reconciliation_handed_off';
  if (photo.serviceId !== String(serviceId)) return <div className="tech-visit-card">
    <p role="status" className="tech-visit-muted">{handedOff
      ? 'This report-update notice belongs to another visit. Return to that visit to dismiss it.'
      : 'This pending photo belongs to another visit. Return to that visit to retry or discard it.'}</p>
    <p className="tech-visit-muted">{photo.file.name}</p>
  </div>;
  let progress = 'Photo upload is pending.';
  if (handedOff) progress = 'Photo attached. Report updates were handed to the office.';
  else if (uploading) progress = deviceSaveState === 'saving' ? 'Saving photo on this device…' : 'Uploading photo…';
  else if (restored) progress = 'Recovered a photo saved on this device.';
  return <>
    <div className="tech-visit-card">
      <p role="status" className="tech-visit-muted">{progress}</p>
      <p className="tech-visit-muted">{photo.file.name}</p>
      {!uploading && <div className="tech-visit-actions">
        {!handedOff && <Button className="tech-visit-action tech-visit-primary" onClick={onRetry} disabled={discarding}>Retry</Button>}
        {(handedOff || !hasUploadReceipt(photo)) && <Button variant="secondary" className="tech-visit-action" onClick={onDiscard} loading={discarding}>{handedOff ? 'Dismiss' : 'Discard'}</Button>}
      </div>}
    </div>
    {handedOff && <p role="status" className="tech-visit-muted">The photo remains attached to this visit. The office owns the remaining report updates. Dismiss removes only this saved notice from this device.</p>}
    {!handedOff && deviceSaveState === 'saved' && <p role="status" className="tech-visit-muted">Saved on this device for this visit. If the app closes, return to Retry or Discard.</p>}
    {deviceSaveState === 'unavailable' && <ActionFeedback error className="tech-visit-feedback">{unavailableRecoveryMessage(photo)}</ActionFeedback>}
  </>;
}

function batchOutcomeText(uploaded, skippedCaption, stoppedRemaining) {
  const parts = [];
  if (uploaded) parts.push(`${uploaded} photo${uploaded === 1 ? '' : 's'} uploaded`);
  if (skippedCaption && uploaded) parts.push('typed caption skipped on multi-upload');
  if (stoppedRemaining > 0) parts.push(`${stoppedRemaining} remaining not started — retry or reselect`);
  return parts.join(' · ');
}

function useBatchPhotoUpload({ photosCount, photoType, caption, visitSnapshot, visitReadReady, selectPhoto, uploadSelectedPhoto, setStatusMsg, setErrorMsg }) {
  const [batchUploading, setBatchUploading] = useState(false);
  const completedVisit = visitSnapshot?.status === 'completed';
  const handleFileSelected = useCallback(async (event) => {
    const files = Array.from(event.target.files || []);
    if (!files.length) return;
    setStatusMsg('');
    const remaining = Math.max(0, MAX_SERVICE_PHOTOS - photosCount);
    if (remaining === 0) {
      setErrorMsg(`Maximum ${MAX_SERVICE_PHOTOS} photos reached.`);
      return;
    }
    if (files.length === 1) {
      selectPhoto(files[0], { photoType, caption });
      return;
    }
    if (completedVisit) {
      setErrorMsg('Completed visits upload one photo at a time so report updates stay reconciled.');
      return;
    }
    if (!visitReadReady) {
      setErrorMsg('Visit details did not finish loading — refresh and try again.');
      return;
    }
    const batch = files.slice(0, remaining);
    const skippedCount = files.length - batch.length;
    setBatchUploading(true);
    let uploaded = 0;
    let stoppedRemaining = 0;
    try {
      for (let i = 0; i < batch.length; i += 1) {
        setStatusMsg(`Uploading ${i + 1} of ${batch.length}…`);
        const pending = uploadSelectedPhoto(batch[i], { photoType, caption: '' });
        if (!pending || !(await pending)) {
          stoppedRemaining = batch.length - i - 1;
          break;
        }
        uploaded += 1;
      }
      setStatusMsg(batchOutcomeText(uploaded, Boolean(caption.trim()), stoppedRemaining));
      if (skippedCount > 0 && stoppedRemaining === 0) {
        setErrorMsg(`Only ${remaining} photo slot${remaining === 1 ? '' : 's'} left — ${skippedCount} extra skipped.`);
      }
    } finally {
      setBatchUploading(false);
    }
  }, [photosCount, photoType, caption, completedVisit, visitReadReady, selectPhoto, uploadSelectedPhoto, setStatusMsg, setErrorMsg]);
  return { batchUploading, completedVisit, handleFileSelected };
}

// Rendered only while Meta glasses are connected to the Waves Admin iOS app.
function GlassesPhotoButton({ glasses, disabled }) {
  if (!glasses.connected && !glasses.capturing) return null;
  return <>
    <Button className="tech-visit-action tech-visit-primary tech-visit-wide mt-2.5" aria-label="Take with glasses" onClick={glasses.take} loading={glasses.cameraBusy} disabled={disabled}><Glasses size={18} aria-hidden="true" /> Glasses</Button>
    {glasses.capturing && <p role="status" className="tech-visit-muted">Starting the glasses camera…</p>}
  </>;
}

// Glasses photos that could not join the visit by themselves: it was already
// completed, it is full, or the upload failed. Nothing is added without his tap.
// `onAdd(file)` starts the window's own upload; it answers false when it did not start.
function PhotosOnPhone({ serviceId, staffId, completed, locked, addBlocked, onAdd }) {
  const { photos, reload } = useStopPhotosOnPhone(serviceId);
  const [confirmAndRun, dialog] = useLockedConfirm();
  if (!photos.length) return null;
  const add = async ({ item, file }) => {
    const pending = onAdd(file);
    if (!pending) return;
    // After a failed upload this window's own saved draft may hold the photo. Any other draft is another photo.
    if ((await pending) || isDraftOfStopPhoto(await getServicePhotoDraft(String(serviceId), staffId), item)) await removeStopPhoto(item);
    reload();
  };
  const remove = ({ item }) => confirmAndRun('Delete this glasses photo from the phone?', { title: 'Delete photo?', confirmLabel: 'Delete', cancelLabel: 'Keep' }, async () => {
    await removeStopPhoto(item);
    reload();
  });
  return <>
    <h3 className="tech-visit-section-title !mt-6">Still on this phone ({photos.length})</h3>
    <p className="tech-visit-muted">{completed
      ? 'This visit is completed. A photo that you add goes on the customer’s report.'
      : 'These glasses photos are not on the visit yet.'}</p>
    <div className="tech-visit-photo-grid">
      {photos.map((entry, index) => <article key={entry.item.id} className="tech-visit-photo">
        <img src={entry.url} alt={`Glasses photo ${index + 1}`} className="tech-visit-photo-image" />
        <Button className="tech-visit-action" disabled={locked || addBlocked} aria-label={`Add glasses photo ${index + 1}`} onClick={() => add(entry)}>Add</Button>
        <Button variant="ghost" className="tech-visit-action" disabled={locked} aria-label={`Delete glasses photo ${index + 1}`} onClick={() => remove(entry)}>Delete</Button>
      </article>)}
    </div>
    {dialog}
  </>;
}

function AttachedPhotos({ photos, loading, loadError, onReload, marksSupported, onMark, serviceId, locked, onError }) {
  const [remove, dialog] = useVisitPhotoDelete(serviceId, { onDone: onReload, onError });
  useEffect(() => onStopPhotosChanged(serviceId, onReload), [serviceId, onReload]);
  const title = count => <h3 className="tech-visit-section-title">Attached{count}</h3>;
  if (loading) return <>{title('')}<ActionFeedback className="tech-visit-feedback">Loading…</ActionFeedback></>;
  if (loadError) return <>
    {title('')}
    <ActionFeedback error className="tech-visit-feedback">{loadError}</ActionFeedback>
    <Button variant="secondary" className="tech-visit-action" onClick={onReload}>Retry</Button>
  </>;
  return <>
    {title(` (${photos.length})`)}
    {photos.length === 0 ? <p className="tech-visit-muted">No photos yet.</p> : (
      <div className="tech-visit-photo-grid">
        {photos.map((photo) => <article key={photo.id} className="tech-visit-photo">
          <a href={photo.url} target="_blank" rel="noopener noreferrer" className="tech-visit-photo-link">
            <img src={photo.url} alt={photo.caption || photo.photo_type} className="tech-visit-photo-image" />
            <p className="tech-visit-photo-label">{photo.photo_type}{photo.staged ? ' · staged' : ''}</p>
            {photo.caption && <p className="tech-visit-photo-label">{photo.caption}</p>}
          </a>
          <div className="flex flex-wrap gap-2">
            {/* Existing marking gate and eligible photo types stay authoritative. */}
            {marksSupported && MARKABLE_PHOTO_TYPES.has(photo.photo_type) && <Button variant="secondary" className="tech-visit-action" aria-label="Mark spots" onClick={(event) => { event.currentTarget.focus(); onMark(photo); }}>Mark</Button>}
            {photo.staged && <Button variant="ghost" className="tech-visit-action" disabled={locked} aria-label={`Delete ${photo.photo_type} photo`} onClick={() => { onError(''); remove(photo); }}>Delete</Button>}
          </div>
        </article>)}
      </div>
    )}
    {dialog}
  </>;
}

function initialPhotoTypeOf(value) {
  return PHOTO_TYPES.includes(value) ? value : 'after';
}

// Treated-point marking (GATE_PHOTO_MARKS, dark). The probe 404s when the
// gate is off, which leaves marksSupported false and the affordance absent —
// no separate client-side flag to keep in sync.
function useMarksSupported(serviceId) {
  const [marksSupported, setMarksSupported] = useState(false);
  // Probe whether this lane takes treated-point marks. Fail-soft in both
  // directions: gate off returns 404 and any error leaves the affordance
  // hidden, so a marks outage never blocks ordinary photo capture.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const token = getAdminAuthToken();
        const res = await fetch(`${API}/api/tech/services/${serviceId}/photo-marks`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok) return;
        const data = await res.json();
        if (!cancelled) setMarksSupported(Boolean(data.supported));
      } catch { /* affordance stays hidden */ }
    })();
    return () => { cancelled = true; };
  }, [serviceId]);
  return marksSupported;
}

// `onPhotoSaved({ id, staged, photoType, caption })` runs after each upload; `children` lead the window.
export default function TechServicePhotosModal({ serviceId, customerName, onClose, darkSurface, defaultPhotoType, onPhotoSaved, children }) {
  const { portalClasses, inspectionAttr } = useTechSurfacePortal(darkSurface);
  const isMobile = useIsMobile();
  const [photos, setPhotos] = useState([]);
  const [loading, setLoading] = useState(true);
  const [photoType, setPhotoType] = useState(() => initialPhotoTypeOf(defaultPhotoType));
  const [caption, setCaption] = useState('');
  const [loadError, setLoadError] = useState('');
  const [statusMsg, setStatusMsg] = useState('');
  const [visitSnapshot, setVisitSnapshot] = useState(null);
  const [visitReadReady, setVisitReadReady] = useState(false);
  const [deviceIdentity] = useState(createServicePhotoDeviceIdentity);
  const loadSequence = useRef(0);
  const marksSupported = useMarksSupported(serviceId);
  const [markTarget, setMarkTarget] = useState(null);
  const fileInputRef = useRef(null);

  const applyFreshPhotos = useCallback((data) => {
    setPhotos(data.photos || []);
    setVisitSnapshot(data.visit || null);
    setVisitReadReady(true);
  }, []);
  const load = useCallback(async () => {
    const sequence = ++loadSequence.current;
    setLoading(true);
    setLoadError('');
    try {
      ensureCurrentDeviceIdentity(deviceIdentity.staffId);
      const data = await getServicePhotos(serviceId, deviceIdentity.token);
      if (sequence === loadSequence.current) applyFreshPhotos(data);
    } catch (err) {
      if (sequence === loadSequence.current) {
        setVisitReadReady(false);
        setLoadError(err.message || 'Failed to load photos');
      }
    }
    if (sequence === loadSequence.current) setLoading(false);
  }, [applyFreshPhotos, deviceIdentity.staffId, deviceIdentity.token, serviceId]);

  useEffect(() => {
    setVisitReadReady(false);
    setVisitSnapshot(null);
  }, [serviceId]);
  useEffect(() => { void load(); return () => { loadSequence.current += 1; }; }, [load]);

  const uploadSucceeded = useCallback((data, photo) => {
    setStatusMsg(data.photo?.staged
      ? 'Photo saved — it will attach when the visit is completed'
      : 'Photo uploaded');
    onPhotoSaved?.({ id: data.photo?.id, staged: Boolean(data.photo?.staged), photoType: photo.photoType, caption: photo.caption });
    setCaption('');
  }, [onPhotoSaved]);
  const uploadFailed = useCallback(() => setVisitReadReady(false), []);
  const {
    pendingPhoto,
    deviceSaveState,
    restoring,
    discarding,
    restoredPending,
    uploading,
    errorMsg,
    setErrorMsg,
    selectPhoto,
    uploadSelectedPhoto,
    retry,
    discard,
    uploadInFlight,
    closeNeedsConfirmation,
  } = useServicePhotoRecovery({
    serviceId,
    deviceIdentity,
    visitSnapshot,
    visitReadReady,
    onFreshPhotos: applyFreshPhotos,
    onUploadFailed: uploadFailed,
    onUploaded: uploadSucceeded,
    refreshPhotos: load,
  });
  useEffect(() => {
    if (!restoredPending || !pendingPhoto) return;
    setPhotoType(pendingPhoto.photoType);
    setCaption(pendingPhoto.caption);
    setStatusMsg('');
  }, [pendingPhoto, restoredPending]);

  const { batchUploading, completedVisit, handleFileSelected } = useBatchPhotoUpload({
    photosCount: photos.length, photoType, caption, visitSnapshot, visitReadReady, selectPhoto, uploadSelectedPhoto, setStatusMsg, setErrorMsg,
  });
  const anyUploading = [uploading, batchUploading].some(Boolean);

  const [confirmAndRun, confirmDialog] = useLockedConfirm();
  const close = () => (!uploadInFlight.current && !batchUploading && (closeNeedsConfirmation
    ? void confirmAndRun(closeConfirmationMessage(pendingPhoto), { title: 'Close photos?', confirmLabel: 'Close anyway', cancelLabel: 'Keep open' }, () => onClose?.())
    : onClose?.()));

  const handlePickFile = () => {
    if (uploadInFlight.current || pendingPhoto || restoring || !visitReadReady) return;
    setErrorMsg('');
    setStatusMsg('');
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
      fileInputRef.current.click();
    }
  };

  useLockBodyScroll(true);
  const dialogRef = useModalFocus(true, close);
  const titleId = useId();
  const saveLocked = [uploading, batchUploading, discarding, pendingPhoto, restoring].some(Boolean);
  const glassesBlocked = [saveLocked, !visitReadReady, photos.length >= MAX_SERVICE_PHOTOS].some(Boolean);
  const glasses = useGlassesServicePhoto({
    serviceId,
    blocked: glassesBlocked,
    onStart: () => { setErrorMsg(''); setStatusMsg(''); },
    onPhoto: file => selectPhoto(file, { photoType, caption }),
    onError: setErrorMsg,
  });
  const locked = saveLocked || glasses.capturing;
  const photoListLoading = [loading, restoring].some(Boolean);
  // DVH is 'dvh' where the engine supports it, 'vh' on pre-15.4 WebKit — see
  // lib/viewportUnits.js. Bridged in as a single CSS custom property so the
  // desktop height cap stays expressed in tech-workflow.css rather than an
  // inline layout object.
  return createPortal(
    <UiSurface
      density="touch" data-inspection-mode={inspectionAttr}
      className={cn('tech-visit-surface tech-visit-overlay tech-service-photos', isMobile && 'tech-visit-overlay--fullscreen', ...portalClasses)}
      style={{ '--tech-vh': `1${DVH}` }}
      onClick={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget) close();
      }}
    >
      <section
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={cn('tech-visit-dialog', isMobile ? 'tech-visit-dialog--fullscreen' : 'tech-visit-dialog--photo-cap')}
        aria-hidden={markTarget ? true : undefined}
        inert={markTarget ? '' : undefined}
      >
        <header className="tech-visit-header">
          <div><h2 id={titleId} className="tech-visit-title">Service Photos</h2>{customerName && <p className="tech-visit-muted">{customerName}</p>}</div>
          <Button variant="ghost" className="tech-visit-action tech-visit-close" onClick={close} disabled={uploading} aria-label="Close service photos">×</Button>
        </header>
        <div className="tech-visit-body">
          {children && <div className="tech-visit-card">{children}</div>}
          <div className="tech-visit-card">
            <h3 className="tech-visit-section-title">Type</h3>
            <div className="tech-visit-photo-types" role="group" aria-label="Photo type">
              {PHOTO_TYPES.map((type) => <Button key={type} variant="secondary" className="tech-visit-action" aria-pressed={photoType === type} onClick={() => setPhotoType(type)} disabled={locked}>{type}</Button>)}
            </div>
            <Field label="Caption (optional)" className="tech-visit-field">
              <Input className="tech-visit-control" value={caption} onChange={(event) => setCaption(event.target.value)}
                placeholder="e.g., Front yard before treatment" disabled={locked} />
            </Field>
            <Button className="tech-visit-action tech-visit-primary tech-visit-wide" onClick={handlePickFile} loading={anyUploading} disabled={locked || !visitReadReady}><Camera size={18} aria-hidden="true" /> Add ({photos.length}/{MAX_SERVICE_PHOTOS})</Button>
            <input ref={fileInputRef} type="file" accept="image/*" multiple={!completedVisit} onChange={handleFileSelected} disabled={locked || !visitReadReady} className="tech-visit-file-input" aria-label="Choose service photo" />
            <GlassesPhotoButton glasses={glasses} disabled={glassesBlocked} />
          </div>
          <PendingPhotoRecovery
            serviceId={serviceId}
            photo={pendingPhoto}
            uploading={uploading}
            deviceSaveState={deviceSaveState}
            restored={restoredPending}
            discarding={discarding}
            onRetry={retry}
            onDiscard={async () => {
              if (await discard()) {
                setCaption('');
                setPhotoType('after');
                setStatusMsg('');
              }
            }}
          />
          {errorMsg && <ActionFeedback error className="tech-visit-feedback">{errorMsg}</ActionFeedback>}
          {statusMsg && <p role="status" className="tech-visit-muted">{statusMsg}</p>}
          <AttachedPhotos photos={photos} loading={photoListLoading} loadError={loadError} onReload={load} marksSupported={marksSupported} onMark={setMarkTarget} serviceId={serviceId} locked={locked} onError={setErrorMsg} />
          <PhotosOnPhone serviceId={serviceId} staffId={deviceIdentity.staffId} completed={completedVisit} locked={locked} addBlocked={glassesBlocked} onAdd={(file) => uploadSelectedPhoto(file, { photoType, caption })} />
        </div>
      </section>
      {markTarget && <TechPhotoMarksModal serviceId={serviceId} photo={markTarget} darkSurface={darkSurface} onClose={() => setMarkTarget(null)} />}
      {confirmDialog}
    </UiSurface>, document.body,
  );
}
