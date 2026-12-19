import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Glasses, MapPin, ShieldAlert, UploadCloud, Video, Camera, Volume2, Briefcase } from 'lucide-react';
import {
  checkGlassesCapability, clearGlassesLastSeen, captureGlassesPhoto, getGlassesStatus,
  pairGlasses, setGlassesInCase, speakOnGlasses, startGlassesClip, stopGlassesClip, subscribeGlassesEvents,
} from '../../native/wavesAdminGlasses';

const formatBatteryLabel = (s) => (!s?.connected ? 'Pair' : (typeof s.batteryPercent === 'number' ? `${s.batteryPercent}%` : 'Ready'));

function mapsUrlForPin(pin) {
  if (!pin || typeof pin.latitude !== 'number' || typeof pin.longitude !== 'number') return null;
  return `https://maps.apple.com/?ll=${encodeURIComponent(`${pin.latitude},${pin.longitude}`)}&q=${encodeURIComponent(pin.stopLabel || 'Waves Vision Last Seen')}`;
}

function isLowOrHot(status) {
  const low = typeof status?.batteryPercent === 'number' && status.batteryPercent <= 20 && status.chargingState !== 'charging';
  return Boolean(status?.thermalCooldownRequired || low);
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
      if (ev.event === 'clipFinished') {
        setBusy('');
        const ok = ev.status === 'ok';
        setNotice({ severity: ok ? 'info' : 'warn', text: ok ? 'Saved silent glasses video clip.' : (ev.message || 'Clip stopped early.') });
        if (ok) { onCaptureReady?.(ev); refresh(); }
      }
    });
    return () => { alive = false; unsub(); };
  }, [forceVisible, initialStatus, onCaptureReady, refresh]);

  const runAction = useCallback(async (label, fn) => {
    setBusy(label);
    setNotice(null);
    try {
      const res = await fn();
      if (res?.status === 'failed') setNotice({ severity: 'warn', text: res.message || `${label} failed.` });
      else if (res?.status === 'ok') {
        setStatus((p) => ({ ...(p || {}), ...(label === 'Clear Pin' ? { lastSeenPin: null } : {}), ...(res.connected !== undefined || res.inTruckCase !== undefined ? res : {}) }));
        if (res.dataBase64) onCaptureReady?.(res);
      }
    } catch (err) {
      setNotice({ severity: 'warn', text: err?.message || `${label} failed.` });
    } finally {
      setBusy('');
    }
  }, [onCaptureReady]);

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
          <a href={pinUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 font-medium text-zinc-900 underline">
            <MapPin size={13} aria-hidden /> Map
          </a>
        )}
        <button type="button" onClick={onClear} className="text-zinc-600 underline">Clear</button>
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
      <button type="button" disabled={Boolean(busy)} onClick={onPair} className="h-9 shrink-0 rounded border border-hairline border-zinc-300 px-2.5 text-12 font-medium text-zinc-900 hover:bg-zinc-50">
        {status?.connected ? 'Reconnect' : 'Pair'}
      </button>
    </div>
  );
}

function GlassesControlPopover({ status, busy, notice, activeStopId, pendingQueue, onSyncQueue, runAction }) {
  const isRecording = Boolean(status?.recordingClip);
  const inCase = Boolean(status?.inTruckCase);
  const noticeClass = notice && (notice.severity === 'critical' || notice.severity === 'warn')
    ? 'border-red-200 bg-red-50 text-red-800'
    : 'border-zinc-200 bg-zinc-50 text-zinc-800';
  const clipFn = () => (isRecording
    ? stopGlassesClip()
    : startGlassesClip({ maxSeconds: 20, resolution: status?.recommendedResolution || 'high', queueKind: 'pov_training', stopId: activeStopId }));
  const actions = [
    ['Damage Shield', ShieldAlert, () => captureGlassesPhoto({ queueKind: 'damage_shield', stopId: activeStopId, note: 'Arrival Damage Shield' })],
    ['Callback Proof', Camera, () => captureGlassesPhoto({ queueKind: 'callback_proof', stopId: activeStopId, note: 'Callback after-proof' })],
    [isRecording ? 'Stop Clip' : '720p POV Clip', Video, clipFn],
    ['Test Ear', Volume2, () => speakOnGlasses('Waves Vision ready for your next stop.')],
  ];
  return (
    <div
      role="dialog"
      aria-label="Waves Vision controls"
      className="fixed left-3 right-3 top-14 z-50 rounded-md border border-hairline border-zinc-200 bg-white p-3 text-14 text-zinc-900 shadow-lg sm:absolute sm:left-auto sm:right-0 sm:top-full sm:mt-2 sm:w-80"
    >
      <PopoverHeader status={status} busy={busy} onPair={() => runAction('Pair', pairGlasses)} />
      {notice && <div role="status" className={`mt-2 rounded border p-2 text-12 ${noticeClass}`}>{notice.text}</div>}
      <div className="mt-2.5 grid grid-cols-2 gap-1.5">
        {actions.map(([label, Icon, fn]) => (
          <button key={label} type="button" disabled={Boolean(busy)} onClick={() => runAction(label, fn)} className="inline-flex min-h-11 items-center justify-center gap-1.5 rounded border border-hairline border-zinc-200 bg-zinc-50 px-2 text-12 font-medium text-zinc-900 hover:bg-zinc-100">
            <Icon size={14} aria-hidden /> {label}
          </button>
        ))}
      </div>
      <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-hairline border-zinc-200 pt-2">
        <button
          type="button"
          disabled={Boolean(busy)}
          onClick={() => runAction('Truck Case', () => setGlassesInCase(!inCase))}
          className={`inline-flex min-h-10 flex-1 items-center justify-center gap-1.5 rounded border px-2 text-12 font-medium ${inCase ? 'border-zinc-900 bg-zinc-900 text-white' : 'border-zinc-200 bg-white text-zinc-900 hover:bg-zinc-50'}`}
        >
          <Briefcase size={14} aria-hidden /> {inCase ? 'In Truck Case (Muted)' : 'Mark In Truck Case'}
        </button>
        {pendingQueue > 0 && onSyncQueue && (
          <button type="button" disabled={Boolean(busy)} onClick={() => runAction('Sync', onSyncQueue)} className="inline-flex min-h-10 items-center gap-1 rounded border border-zinc-900 bg-zinc-900 px-2.5 text-12 font-medium text-white">
            <UploadCloud size={14} aria-hidden /> Sync ({pendingQueue})
          </button>
        )}
      </div>
      <LastSeenRow pin={status?.lastSeenPin} onClear={() => runAction('Clear Pin', clearGlassesLastSeen)} />
    </div>
  );
}

export default function GlassesStatusPill({
  forceVisible = false, initialStatus = null, activeStopId = null, onSyncQueue = null, onCaptureReady = null,
}) {
  const { available, status, busy, notice, refresh, runAction } = useGlassesController({ forceVisible, initialStatus, onCaptureReady });
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => { if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false); };
    const onKey = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);

  if (!available) return null;
  const isAlert = isLowOrHot(status);
  const pendingQueue = Number(status?.offlineQueuePending || 0);

  return (
    <div ref={rootRef} className="relative inline-flex items-center">
      <button
        type="button"
        aria-label="Waves Vision glasses controls"
        aria-expanded={open}
        onClick={() => { setOpen((v) => !v); if (!open) refresh(); }}
        className="inline-flex h-11 min-w-[44px] items-center gap-1.5 rounded-md border border-hairline border-zinc-200 bg-white px-2.5 text-14 font-medium text-zinc-900 hover:bg-zinc-50"
      >
        <Glasses size={17} aria-hidden />
        <span>{formatBatteryLabel(status)}</span>
        {isAlert && <span aria-label="Glasses health warning" className="h-2 w-2 rounded-full bg-red-600" />}
        {!isAlert && pendingQueue > 0 && <span className="rounded bg-zinc-900 px-1.5 text-12 text-white">{pendingQueue}</span>}
      </button>
      {open && (
        <GlassesControlPopover
          status={status} busy={busy} notice={notice} activeStopId={activeStopId}
          pendingQueue={pendingQueue} onSyncQueue={onSyncQueue} runAction={runAction}
        />
      )}
    </div>
  );
}
