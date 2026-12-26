// admin-ui-standard: v1
import React, { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '../ui/Button';
import ActionSlider from './ActionSlider';
import GlassesHouseNotes from './GlassesHouseNotes';
import { lazyPanel } from '../LazyPanel';
import { Glasses, MapPin, ShieldAlert, Video, Camera, Volume2, Briefcase } from 'lucide-react';
import {
  allowGlassesNotes, checkGlassesCapability, clearGlassesLastSeen, getGlassesStatus,
  pairGlasses, pressSavesPhotoSync, setGlassesInCase, speakOnGlasses, startGlassesClip, stopGlassesClip, subscribeGlassesEvents,
} from '../../native/wavesAdminGlasses';
import { useCurrentGlassesVisit, useStopPhotoUploads } from '../../hooks/useGlassesStopPhotos';

const GlassesPurposePhotos = lazyPanel(() => import('../tech/GlassesPurposePhotos'), { dialog: 'Glasses photos' });

const formatBatteryLabel = (s) => (!s?.connected ? 'Pair' : (typeof s.batteryPercent === 'number' ? `${s.batteryPercent}%` : 'Ready'));

function mapsUrlForPin(pin) {
  if (!pin || typeof pin.latitude !== 'number' || typeof pin.longitude !== 'number') return null;
  return `https://maps.apple.com/?ll=${encodeURIComponent(`${pin.latitude},${pin.longitude}`)}&q=${encodeURIComponent(pin.stopLabel || 'Waves Vision Last Seen')}`;
}

function isLowOrHot(status) {
  const low = typeof status?.batteryPercent === 'number' && status.batteryPercent <= 20 && status.chargingState !== 'charging';
  return Boolean(status?.thermalCooldownRequired || low);
}

function applyActionResultToStatus(prev, label, res) {
  const next = { ...(prev || {}) };
  if (label === 'Clear Pin') next.lastSeenPin = null;
  if (res.action === 'clipStarted') next.recordingClip = true;
  if (res.action === 'clipStopped' || res.dataBase64) next.recordingClip = false;
  if (res.connected !== undefined || res.inTruckCase !== undefined) Object.assign(next, res);
  return next;
}

// What a press of the glasses' button came to. A note that was taken shows on its own card.
const PRESS_NOTICES = {
  stopPhoto: (ev) => (ev.status === 'ok' ? { severity: 'info', text: 'Photo saved.' } : { severity: 'warn', text: ev.message || 'No photo was saved.' }),
  houseNote: (ev) => (ev.status === 'ok' ? null : { severity: 'warn', text: ev.message || 'No note was taken.' }),
};

function useGlassesController({ forceVisible, initialStatus, onCaptureReady }) {
  const [available, setAvailable] = useState(Boolean(forceVisible));
  const [status, setStatus] = useState(initialStatus);
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState(null);

  const refresh = useCallback(async () => {
    const next = await getGlassesStatus();
    if (next?.status === 'ok') setStatus(next);
  }, []);

  const persistCapture = useCallback(async (payload, successText) => {
    if (typeof onCaptureReady !== 'function') {
      setNotice({ severity: 'warn', text: 'Open Schedule at your stop before saving glasses captures.' });
      return;
    }
    try {
      await onCaptureReady(payload);
      setNotice({ severity: 'info', text: successText });
    } catch (err) {
      setNotice({ severity: 'warn', text: err?.message || 'Could not save glasses capture.' });
    }
  }, [onCaptureReady]);

  useEffect(() => {
    let alive = true;
    const boot = forceVisible ? Promise.resolve(true) : checkGlassesCapability();
    boot.then((ok) => {
      if (!alive || !ok) return;
      setAvailable(true);
      if (!initialStatus) refresh();
    });
    const unsub = subscribeGlassesEvents((ev) => {
      if (!alive) return;
      if (ev.event === 'deviceState') setStatus((prev) => ({ ...(prev || {}), ...ev }));
      if (ev.event === 'healthAlert') setNotice({ severity: ev.severity || 'warn', text: ev.body || ev.title });
      if (PRESS_NOTICES[ev.event]) setNotice(PRESS_NOTICES[ev.event](ev));
      if (ev.event === 'clipFinished') {
        setBusy('');
        setStatus((prev) => ({ ...(prev || {}), recordingClip: false }));
        if (ev.status === 'ok' && ev.dataBase64) {
          persistCapture(ev, 'Saved silent glasses video clip.').then(refresh);
        } else {
          setNotice({ severity: 'warn', text: ev.message || 'Clip stopped early.' });
        }
      }
    });
    return () => { alive = false; unsub(); };
  }, [forceVisible, initialStatus, persistCapture, refresh]);

  const runAction = useCallback(async (label, fn, captureMeta = null) => {
    setBusy(label);
    setNotice(null);
    try {
      const res = await fn();
      if (res?.status === 'failed') {
        setNotice({ severity: 'warn', text: res.message || `${label} failed.` });
      } else if (res?.status === 'ok') {
        setStatus((p) => applyActionResultToStatus(p, label, res));
        if (res.action === 'glassesPair' && res.message) setNotice({ severity: 'info', text: res.message });
        if (res.action === 'clipStarted') refresh();
        if (res.dataBase64) await persistCapture({ ...res, ...(captureMeta || {}) }, `Saved ${label}.`);
      }
    } catch (err) {
      setNotice({ severity: 'warn', text: err?.message || `${label} failed.` });
    } finally {
      setBusy('');
    }
  }, [persistCapture, refresh]);

  return { available, status, busy, notice, refresh, runAction };
}

function LastSeenRow({ pin, onClear }) {
  if (!pin) return null;
  const pinUrl = mapsUrlForPin(pin);
  return (
    <div className="mt-2 flex items-center justify-between gap-2 rounded border border-hairline border-zinc-200 bg-zinc-50 p-2 text-12">
      <div className="min-w-0 truncate">
        <span className="font-medium text-zinc-900">Last seen:</span>{' '}
        {pin.stopLabel || 'Last stop'}
        {typeof pin.batteryPercent === 'number' ? ` (${pin.batteryPercent}%)` : ''}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {pinUrl && (
          <a href={pinUrl} target="_blank" rel="noreferrer" className="inline-flex min-h-11 items-center gap-0.5 font-medium text-[var(--waves-ocean)] underline">
            <MapPin size={13} aria-hidden /> Map
          </a>
        )}
        <Button density="comfortable" variant="ghost" onClick={onClear} className="!px-2">Clear</Button>
      </div>
    </div>
  );
}

function PopoverHeader({ status, busy, onPair }) {
  const subtitle = status?.connected
    ? `Battery ${formatBatteryLabel(status)} · Heat: ${status.thermalStatus || 'normal'}`
    : 'Not connected';
  return (
    <div className="flex items-center justify-between gap-2 border-b border-hairline border-zinc-200 pb-2">
      <div className="min-w-0">
        <div className="truncate font-semibold text-zinc-900">{status?.deviceName || 'Meta glasses'}</div>
        <div className="text-12 text-zinc-600">{subtitle}</div>
      </div>
      <Button density="comfortable" variant="primary" disabled={Boolean(busy)} onClick={onPair} className="shrink-0">
        {status?.connected ? 'Reconnect' : 'Pair'}
      </Button>
    </div>
  );
}

function TruckCaseRow({ status, busy, onToggle }) {
  if (typeof status?.inTruckCase !== 'boolean') return null;
  const inCase = status.inTruckCase;
  return (
    <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-hairline border-zinc-200 pt-2">
      <Button
        variant="ghost"
        density="comfortable"
        aria-pressed={inCase}
        disabled={Boolean(busy)}
        onClick={() => onToggle(!inCase)}
        className="flex-1 !px-2 !text-[var(--waves-ocean)] aria-pressed:!bg-[var(--waves-ice)]"
      >
        <Briefcase size={16} aria-hidden /> {inCase ? 'In Truck Case (Muted)' : 'Mark In Truck Case'}
      </Button>
    </div>
  );
}

// App 1.14 and later. Meta asks for the glasses' microphone once, in its own app.
function VoiceRows({ status, busy, onAllowNotes }) {
  return (
    <>
      {status?.voiceName && (
        <p className="mt-2 text-12 text-zinc-600">To hear the last alert in full: press the glasses’ button twice. Voice: {status.voiceName}.</p>
      )}
      {status?.noteMicrophone && status.noteMicrophone !== 'granted' && (
        <Button density="comfortable" variant="primary" disabled={Boolean(busy)} onClick={onAllowNotes} className="mt-2 w-full">Allow notes by voice</Button>
      )}
      {status?.noteMicrophone === 'granted' && (
        <p className="mt-2 text-12 text-zinc-600">To add to the home’s note during a visit: hold the glasses’ button, let go, wait for “Go ahead”, then say: “Note, the dog is in the back yard.”</p>
      )}
    </>
  );
}

function GlassesControlPopover({ status, busy, notice, activeStopId, visit, onOpenPhotos, canCapture, waitingPhotos, runAction }) {
  const isRecording = Boolean(status?.recordingClip);
  const noticeClass = notice && (notice.severity === 'critical' || notice.severity === 'warn')
    ? 'border-red-200 bg-red-50 text-red-800'
    : 'border-zinc-200 bg-zinc-50 text-zinc-800';
  const clipFn = () => (isRecording
    ? stopGlassesClip()
    : startGlassesClip({ maxSeconds: 20, resolution: status?.recommendedResolution || 'high' }));
  // Each opens the photo window of the visit on site; nothing is captured from this menu.
  const captureActions = visit ? [
    ['Damage Shield', ShieldAlert, () => onOpenPhotos('damage_shield')],
    ['Callback Proof', Camera, () => onOpenPhotos('callback_proof')],
  ] : [];
  if (canCapture) {
    const label = isRecording ? 'Stop Clip' : '720p POV Clip';
    // Keep Stop Clip visible at the start of the phone slider during a recording.
    captureActions[isRecording ? 'unshift' : 'push']([label, Video, () => runAction(label, clipFn, { kind: 'pov_training', stopId: activeStopId })]);
  }
  return (
    <div
      role="dialog"
      aria-label="Waves Vision controls"
      className="fixed left-3 right-3 top-[calc(56px+env(safe-area-inset-top))] z-50 max-h-[calc(100dvh-88px-env(safe-area-inset-top))] overflow-y-auto rounded-xl border border-hairline border-zinc-200 bg-white p-3 text-14 text-zinc-900 shadow-lg sm:absolute sm:left-auto sm:right-0 sm:top-full sm:mt-2 sm:w-80"
    >
      <PopoverHeader status={status} busy={busy} onPair={() => runAction('Pair', pairGlasses)} />
      {notice && <div role="status" className={`mt-2 rounded border p-2 text-12 ${noticeClass}`}>{notice.text}</div>}
      <ActionSlider
        key={isRecording ? 'recording' : 'ready'}
        label="Glasses actions"
        className="mt-2.5"
        actions={[
          ...captureActions.map(([label, Icon, onClick]) => ({
            key: label,
            label: <><Icon size={16} aria-hidden /> {label}</>,
            density: 'comfortable',
            disabled: Boolean(busy),
            onClick,
          })),
          {
            key: 'ear',
            label: <><Volume2 size={16} aria-hidden /> Test Ear</>,
            density: 'comfortable',
            disabled: Boolean(busy),
            onClick: () => runAction('Ear Test', () => speakOnGlasses('Waves Vision ready for your next stop.')),
          },
        ]}
      />
      <p className="mt-2 text-12 text-zinc-600">{pressSavesPhotoSync()
        ? 'To save a photo: start the visit, lock the phone, then press the glasses’ button once. The photo goes to that visit.'
        : 'To save a photo: open the visit, tap Photos, then Glasses.'}</p>
      <VoiceRows status={status} busy={busy} onAllowNotes={() => runAction('Allow notes', allowGlassesNotes)} />
      {waitingPhotos > 0 && (
        <p role="status" className="mt-2 text-12 text-zinc-900">
          Glasses photos still on this phone: {waitingPhotos}. To see them, open the visit and tap Photos.
        </p>
      )}
      <TruckCaseRow status={status} busy={busy} onToggle={(next) => runAction('Truck Case', () => setGlassesInCase(next))} />
      <LastSeenRow pin={status?.lastSeenPin} onClear={() => runAction('Clear Pin', clearGlassesLastSeen)} />
    </div>
  );
}

export default function GlassesStatusPill({
  forceVisible = false, initialStatus = null, activeStopId = null, onCaptureReady = null,
}) {
  const { available, status, busy, notice, refresh, runAction } = useGlassesController({ forceVisible, initialStatus, onCaptureReady });
  const waitingPhotos = useStopPhotoUploads(available && !forceVisible);
  const visit = useCurrentGlassesVisit();
  const [photoWindow, setPhotoWindow] = useState(null); // { purpose, visit }
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => {
      // For a mouse or iPhone Mirroring click, iOS WebKit first sends a stray mousedown at
      // (-1,-1) on <html>. Closing on it let the real click land on the page behind (SOS, Mix).
      if (e.clientX < 0 || e.clientY < 0) return;
      if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false);
    };
    const onKey = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);

  if (!available) return null;
  const isAlert = isLowOrHot(status);

  return <>
    <div ref={rootRef} className="relative inline-flex items-center">
      <button
        type="button"
        aria-label="Waves Vision glasses controls"
        aria-expanded={open}
        onClick={() => { setOpen((v) => !v); if (!open) refresh(); }}
        className="inline-flex h-11 min-w-[44px] items-center gap-1.5 rounded-md border border-hairline border-zinc-200 bg-white px-2.5 text-14 font-medium text-zinc-900 max-md:justify-center hover:bg-zinc-50"
      >
        <Glasses size={17} aria-hidden />
        <span className="max-md:sr-only">{formatBatteryLabel(status)}</span>
        {isAlert && <span aria-label="Glasses health warning" className="h-2 w-2 rounded-full bg-red-600" />}
      </button>
      {open && (
        <GlassesControlPopover
          status={status} busy={busy} notice={notice} activeStopId={activeStopId}
          visit={visit} onOpenPhotos={(purpose) => { setOpen(false); setPhotoWindow({ purpose, visit }); }}
          canCapture={typeof onCaptureReady === 'function'} waitingPhotos={waitingPhotos} runAction={runAction}
        />
      )}
    </div>
    <GlassesHouseNotes available={available && !forceVisible} />
    {photoWindow && <Suspense fallback={null}><GlassesPurposePhotos {...photoWindow} onClose={() => setPhotoWindow(null)} /></Suspense>}
  </>;
}
