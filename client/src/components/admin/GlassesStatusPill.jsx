// admin-ui-standard: v1
import React, { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '../ui/Button';
import { CloseButton } from '../ui/CloseButton';
import { Switch } from '../ui/Switch';
import ActionSlider from './ActionSlider';
import GlassesHouseNotes from './GlassesHouseNotes';
import { lazyPanel } from '../LazyPanel';
import { Glasses } from 'lucide-react';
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

const HOT = ['severe', 'critical', 'emergency', 'shutdown'];

function heatWarning(status) {
  if (status?.thermalCooldownRequired || HOT.includes(status?.thermalStatus)) return 'Too hot';
  return status?.thermalStatus === 'moderate' ? 'Getting hot' : '';
}

function PopoverHeader({ status, onClose }) {
  const connected = Boolean(status?.connected);
  const battery = connected && typeof status.batteryPercent === 'number' ? `${status.batteryPercent}% battery` : '';
  const state = connected ? battery || 'Connected' : 'Not connected';
  // The app names the device "No glasses paired" when it has none, which already says the state.
  const name = status?.deviceName === 'No glasses paired' ? '' : status?.deviceName;
  const heat = connected ? heatWarning(status) : '';
  return (
    <div className="flex items-start justify-between gap-2">
      <div className="min-w-0 pt-2">
        <h2 className="m-0 text-18 font-medium text-ink-primary">Glasses</h2>
        <div className="text-14 text-ink-secondary [overflow-wrap:anywhere]">
          {[name, state].filter(Boolean).join(' · ')}
          {heat && <span className="font-medium text-alert-fg"> · {heat}</span>}
        </div>
      </div>
      <CloseButton density="comfortable" className="shrink-0" onClick={onClose} />
    </div>
  );
}

// What each press of the glasses' button does, only where the installed app does it.
function PressRows({ status }) {
  const rows = [
    pressSavesPhotoSync() && ['Press once', 'Visit photo'],
    status?.voiceName && ['Press twice', 'Repeat last alert'],
    // The app drops what is said before its “Go ahead” ends (HouseNotes.swift), so the wait stays in the row.
    status?.noteMicrophone === 'granted' && ['Hold', 'Let go, wait for “Go ahead”, then say “Note” and the note'],
  ].filter(Boolean);
  if (!rows.length) return null;
  return (
    <dl aria-label="Glasses button" className="m-0 mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-14">
      {rows.map(([press, result]) => (
        <React.Fragment key={press}>
          <dt className="text-ink-secondary">{press}</dt>
          <dd className="m-0 font-medium text-ink-primary">{result}</dd>
        </React.Fragment>
      ))}
    </dl>
  );
}

function TruckCaseRow({ status, busy, onToggle }) {
  if (typeof status?.inTruckCase !== 'boolean') return null;
  return (
    <div className="flex min-h-11 items-center justify-between gap-3">
      <span className="font-medium text-ink-primary">In truck case</span>
      <Switch
        aria-label="In truck case"
        checked={status.inTruckCase}
        disabled={Boolean(busy)}
        onChange={onToggle}
        className="aria-checked:!bg-[var(--waves-ocean)] aria-checked:[&>span]:!bg-[var(--surface-primary)]"
      />
    </div>
  );
}

function LastSeenRow({ pin, onClear }) {
  if (!pin) return null;
  const pinUrl = mapsUrlForPin(pin);
  return (
    <div className="flex min-h-11 items-center justify-between gap-3">
      <span className="min-w-0 font-medium text-ink-primary [overflow-wrap:anywhere]">{pin.stopLabel ? `Last seen at ${pin.stopLabel}` : 'Last seen'}</span>
      <div className="flex shrink-0 items-center">
        {pinUrl && (
          <a href={pinUrl} target="_blank" rel="noreferrer" className="inline-flex min-h-11 min-w-11 items-center justify-center font-medium text-[var(--waves-ocean)] no-underline u-focus-ring">Map</a>
        )}
        <Button density="comfortable" variant="ghost" onClick={onClear} className="!px-2">Clear</Button>
      </div>
    </div>
  );
}

function clipAction({ status, activeStopId, runAction }) {
  const [label, run] = status?.recordingClip
    ? ['Stop Clip', stopGlassesClip]
    : ['720p POV Clip', () => startGlassesClip({ maxSeconds: 20, resolution: status?.recommendedResolution || 'high' })];
  return [label, () => runAction(label, run, { kind: 'pov_training', stopId: activeStopId })];
}

function glassesActions({ status, visit, onOpenPhotos, canCapture, activeStopId, runAction }) {
  const actions = [
    [status?.connected ? 'Reconnect' : 'Pair', () => runAction('Pair', pairGlasses)],
    ['Test', () => runAction('Ear Test', () => speakOnGlasses('Waves Vision ready for your next stop.'))],
  ];
  if (status?.noteMicrophone && status.noteMicrophone !== 'granted') actions.push(['Allow notes', () => runAction('Allow notes', allowGlassesNotes)]);
  // Each opens the photo window of the visit on site; nothing is captured from this menu.
  if (visit) actions.push(['Damage Shield', () => onOpenPhotos('damage_shield')], ['Callback Proof', () => onOpenPhotos('callback_proof')]);
  // Keep Stop Clip visible at the start of the phone slider during a recording.
  if (canCapture) actions[status?.recordingClip ? 'unshift' : 'push'](clipAction({ status, activeStopId, runAction }));
  return actions;
}

function GlassesControlPopover({ status, busy, notice, onClose, waitingPhotos, runAction, ...actionProps }) {
  const isWarning = notice?.severity === 'critical' || notice?.severity === 'warn';
  const actions = glassesActions({ status, runAction, ...actionProps });
  return (
    <div
      role="dialog"
      aria-label="Waves Vision controls"
      className="fixed left-3 right-3 top-[calc(56px+env(safe-area-inset-top))] z-50 max-h-[calc(100dvh-88px-env(safe-area-inset-top))] overflow-y-auto rounded-[14px] border border-hairline border-zinc-200 bg-white px-4 pb-3 pt-2 text-14 text-zinc-900 shadow-lg sm:absolute sm:left-auto sm:right-0 sm:top-full sm:mt-2 sm:w-80"
    >
      <PopoverHeader status={status} onClose={onClose} />
      {notice && <p role="status" className={`m-0 mt-2 ${isWarning ? 'font-medium text-alert-fg' : 'text-ink-primary'}`}>{notice.text}</p>}
      <ActionSlider
        key={status?.recordingClip ? 'recording' : 'ready'}
        label="Glasses actions"
        className="mt-3"
        actions={actions.map(([label, onClick]) => ({ key: label, label, density: 'comfortable', disabled: Boolean(busy), onClick }))}
      />
      <PressRows status={status} />
      {waitingPhotos > 0 && (
        <p role="status" className="m-0 mt-3 font-medium text-ink-primary">
          {waitingPhotos} {waitingPhotos === 1 ? 'photo' : 'photos'} still on this phone. Open the visit, then Photos.
        </p>
      )}
      <div className="mt-2">
        <TruckCaseRow status={status} busy={busy} onToggle={(next) => runAction('Truck Case', () => setGlassesInCase(next))} />
        <LastSeenRow pin={status?.lastSeenPin} onClear={() => runAction('Clear Pin', clearGlassesLastSeen)} />
      </div>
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
          visit={visit} onClose={() => setOpen(false)} onOpenPhotos={(purpose) => { setOpen(false); setPhotoWindow({ purpose, visit }); }}
          canCapture={typeof onCaptureReady === 'function'} waitingPhotos={waitingPhotos} runAction={runAction}
        />
      )}
    </div>
    <GlassesHouseNotes available={available && !forceVisible} />
    {photoWindow && <Suspense fallback={null}><GlassesPurposePhotos {...photoWindow} onClose={() => setPhotoWindow(null)} /></Suspense>}
  </>;
}
