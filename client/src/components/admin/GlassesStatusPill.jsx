// admin-ui-standard: v1
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '../ui/Button';
import ActionSlider from './ActionSlider';
import { Glasses, MapPin, ShieldAlert, Video, Camera, Volume2, Briefcase } from 'lucide-react';
import {
  checkGlassesCapability, clearGlassesLastSeen, captureGlassesPhoto, getGlassesStatus,
  pairGlasses, setGlassesInCase, speakOnGlasses, startGlassesClip, stopGlassesClip, subscribeGlassesEvents,
} from '../../native/wavesAdminGlasses';
import { useStopPhotoUploads } from '../../hooks/useGlassesStopPhotos';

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
      setNotice({ severity: 'warn', text: 'Open a stop on Today before saving glasses captures.' });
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
      if (ev.event === 'stopPhoto') setNotice(ev.status === 'ok' ? { severity: 'info', text: 'Photo saved.' } : { severity: 'warn', text: ev.message || 'No photo was saved.' });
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

function GlassesControlPopover({ status, busy, notice, activeStopId, canCapture, waitingPhotos, runAction }) {
  const isRecording = Boolean(status?.recordingClip);
  const noticeClass = notice && (notice.severity === 'critical' || notice.severity === 'warn')
    ? 'border-red-200 bg-red-50 text-red-800'
    : 'border-zinc-200 bg-zinc-50 text-zinc-800';
  const clipFn = () => (isRecording
    ? stopGlassesClip()
    : startGlassesClip({ maxSeconds: 20, resolution: status?.recommendedResolution || 'high' }));
  const captureActions = [
    ['Damage Shield', ShieldAlert, captureGlassesPhoto, { kind: 'damage_shield', stopId: activeStopId }],
    ['Callback Proof', Camera, captureGlassesPhoto, { kind: 'callback_proof', stopId: activeStopId }],
    [isRecording ? 'Stop Clip' : '720p POV Clip', Video, clipFn, { kind: 'pov_training', stopId: activeStopId }],
  ];
  // Keep Stop Clip visible at the start of the phone slider during a recording.
  if (isRecording) captureActions.unshift(captureActions.pop());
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
          ...(canCapture ? captureActions.map(([label, Icon, fn, meta]) => ({
            key: label,
            label: <><Icon size={16} aria-hidden /> {label}</>,
            density: 'comfortable',
            disabled: Boolean(busy),
            onClick: () => runAction(label, fn, meta),
          })) : []),
          {
            key: 'ear',
            label: <><Volume2 size={16} aria-hidden /> Test Ear</>,
            density: 'comfortable',
            disabled: Boolean(busy),
            onClick: () => runAction('Ear Test', () => speakOnGlasses('Waves Vision ready for your next stop.')),
          },
        ]}
      />
      {!canCapture && (
        <p className="mt-2 text-12 text-zinc-600">To save a photo: open the visit, tap Photos, then Take with glasses.</p>
      )}
      {waitingPhotos > 0 && (
        <p role="status" className="mt-2 text-12 text-zinc-900">
          {waitingPhotos === 1 ? '1 glasses photo is' : `${waitingPhotos} glasses photos are`} still on this phone. Open the visit and tap Photos to see {waitingPhotos === 1 ? 'it' : 'them'}.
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

  return (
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
          canCapture={typeof onCaptureReady === 'function'} waitingPhotos={waitingPhotos} runAction={runAction}
        />
      )}
    </div>
  );
}
