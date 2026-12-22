import { useEffect, useRef, useState } from 'react';
import { Navigation, Volume2 } from 'lucide-react';
import { adminFetch } from '../../lib/adminFetch';
import { directionsHref, gateFirstDirectionsHref, plainAddressDirectionsHref } from '../../lib/directionsHref';
import { accessLinesOf } from '../../lib/schedule-access';
import InsideTrackSvg from './InsideTrackSvg';

const ACCESS_LABELS = {
  guardhouse: 'Guardhouse',
  keypad: 'Keypad',
  vendor: 'Vendor gate',
  qr_pass: 'QR / pass',
  open_exit: 'Open exit',
  unknown: 'Visitor gate',
};

const REPORT_OUTCOMES = [
  { value: 'resident_only', label: 'Resident only (blocked)' },
  { value: 'closed', label: 'Gate closed / locked' },
  { value: 'guard_denied', label: 'Guard turned away' },
  { value: 'wrong_turn', label: 'Wrong turn / bad pin' },
  { value: 'verified_here', label: 'Confirmed open here' },
];

function speechSupported() {
  return typeof window !== 'undefined'
    && typeof window.speechSynthesis?.speak === 'function'
    && typeof window.SpeechSynthesisUtterance === 'function';
}

function stopSpeech() {
  if (typeof window !== 'undefined' && typeof window.speechSynthesis?.cancel === 'function') {
    try { window.speechSynthesis.cancel(); } catch { /* ignore speech cancel errors */ }
  }
}

function entryBriefParts(entryGate, sameCommunity) {
  if (sameCommunity) return ['Same community as your previous stop. Stay inside, zero gates.'];
  if (!entryGate) return [];
  const kind = ACCESS_LABELS[entryGate.accessKind] || 'Visitor gate';
  return [`Enter through ${entryGate.label}, ${kind}.`, ...(entryGate.laneNote ? [entryGate.laneNote] : [])];
}

function exitBriefParts(exitGate, hasRestrictedExit) {
  if (exitGate) return [`Exit through ${exitGate.label}.`, ...(exitGate.laneNote ? [exitGate.laneNote] : [])];
  return hasRestrictedExit ? ['Watch for restricted exits when leaving.'] : [];
}

function spokenCodeParts(service) {
  const line = accessLinesOf(service).find((l) => !l.reportedWrong && l.kind === 'neighborhood_gate');
  if (!line) return [];
  const spoken = line.codeLike ? line.value.split('').join(' ') : line.value;
  return [`${line.label}: ${spoken}.`];
}

function buildGateBriefText(service, guidance, sameCommunity) {
  return [
    ...entryBriefParts(guidance?.entryGate, sameCommunity),
    ...spokenCodeParts(service),
    ...exitBriefParts(guidance?.exitGate, guidance?.hasRestrictedExit),
  ].join(' ');
}

export function ReportGateSheet({ visitId, gateId, onClose, onSaved }) {
  const [outcome, setOutcome] = useState('resident_only');
  const [note, setNote] = useState('');
  const [coords, setCoords] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const grabGps = () => {
    if (typeof navigator === 'undefined' || typeof navigator.geolocation?.getCurrentPosition !== 'function') {
      setError('Phone GPS is unavailable here.'); return;
    }
    setError('');
    navigator.geolocation.getCurrentPosition(
      (pos) => setCoords({ lat: Number(pos.coords.latitude.toFixed(6)), lng: Number(pos.coords.longitude.toFixed(6)) }),
      () => setError('Could not read GPS location.'),
      { enableHighAccuracy: true, timeout: 8000 },
    );
  };

  const submit = async (ev) => {
    ev.preventDefault();
    if (outcome === 'verified_here' && !coords && !gateId) {
      setError('Tap "Use my parked GPS" first to pin this open gate.'); return;
    }
    setBusy(true); setError('');
    try {
      const payload = { outcome, direction: 'report', note: note.trim() || undefined };
      if (gateId && (outcome !== 'verified_here' || !coords)) payload.gateId = gateId;
      if (coords) { payload.lat = coords.lat; payload.lng = coords.lng; }
      const res = await adminFetch(`/admin/community-gates/visits/${visitId}/report`, {
        method: 'POST', body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      onSaved(outcome === 'verified_here' ? 'Saved gate location for office review.' : 'Reported gate issue. Office notified and gate paused.');
      onClose();
    } catch (err) {
      setError(err.message || 'Could not send gate report');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} data-testid="gate-report-form" className="mt-2 grid gap-2 rounded-sm border border-solid border-zinc-200 bg-white p-2.5">
      <div className="text-14 font-semibold text-zinc-900">Report gate issue (parked)</div>
      <select aria-label="Gate issue type" value={outcome} onChange={(e) => setOutcome(e.target.value)} className="box-border w-full rounded-sm border border-solid border-zinc-300 bg-white px-2.5 py-2 text-14 text-zinc-900">
        {REPORT_OUTCOMES.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
      <input
        type="text" value={note} onChange={(e) => setNote(e.target.value)} maxLength={240}
        aria-label="Gate issue note" placeholder="Short note (no keypad codes)"
        className="box-border w-full rounded-sm border border-solid border-zinc-300 bg-white px-2.5 py-2 text-14 text-zinc-900"
      />
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={grabGps} disabled={busy} className="rounded-sm border border-solid border-zinc-300 bg-zinc-50 px-2.5 py-1.5 text-14 font-medium text-zinc-900 cursor-pointer">
          {coords ? `GPS pinned (${coords.lat.toFixed(4)}, ${coords.lng.toFixed(4)})` : 'Use my parked GPS'}
        </button>
        <button type="submit" disabled={busy} className="min-h-[44px] rounded-[10px] border border-solid border-[var(--waves-gold-border)] bg-[var(--waves-gold)] px-3 py-1.5 text-14 font-semibold text-[var(--waves-gold-ink)] cursor-pointer">
          {busy ? 'Sending…' : 'Send report'}
        </button>
        <button type="button" onClick={onClose} disabled={busy} className="rounded-sm border-0 bg-transparent px-2 py-1.5 text-14 text-ink-secondary cursor-pointer">Cancel</button>
      </div>
      {error && <div className="text-14 text-alert-fg">{error}</div>}
    </form>
  );
}

function downsamplePoints(points, maxPoints = 450) {
  if (points.length <= maxPoints) return points;
  const out = [];
  const step = (points.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i += 1) out.push(points[Math.round(i * step)]);
  return out;
}

function useActiveTrackRecorder(visitId, entryGateId, exitGateId, onNotice) {
  const [recording, setRecording] = useState(false);
  const [saving, setSaving] = useState(false);
  const [count, setCount] = useState(0);
  const [error, setError] = useState('');
  const pointsRef = useRef([]);
  const watchRef = useRef(null);

  const stopWatch = () => {
    if (watchRef.current !== null && typeof navigator !== 'undefined' && typeof navigator.geolocation?.clearWatch === 'function') {
      navigator.geolocation.clearWatch(watchRef.current);
    }
    watchRef.current = null;
  };
  useEffect(() => {
    stopWatch(); setRecording(false); pointsRef.current = []; setCount(0); setError('');
    return () => stopWatch();
  }, [visitId, entryGateId]);

  const start = () => {
    if (typeof navigator === 'undefined' || typeof navigator.geolocation?.watchPosition !== 'function') {
      setError('Phone GPS is unavailable here.'); return;
    }
    setError(''); pointsRef.current = []; setCount(0); setRecording(true);
    watchRef.current = navigator.geolocation.watchPosition(
      (pos) => { pointsRef.current.push([pos.coords.latitude, pos.coords.longitude]); setCount(pointsRef.current.length); },
      () => { stopWatch(); setRecording(false); setError('GPS stopped responding.'); },
      { enableHighAccuracy: true, maximumAge: 4000, timeout: 10000 },
    );
  };

  const finish = async () => {
    stopWatch(); setRecording(false);
    if (pointsRef.current.length < 2) { setError('Need at least 2 GPS points to save an inside path.'); return; }
    setSaving(true); setError('');
    try {
      const res = await adminFetch(`/admin/community-gates/visits/${visitId}/track`, {
        method: 'POST',
        body: JSON.stringify({ entryGateId, exitGateId: exitGateId || null, points: downsamplePoints(pointsRef.current) }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      pointsRef.current = []; setCount(0);
      onNotice(`Saved inside path (${body.pointCount || 0} points).`);
    } catch (err) {
      setError(err.message || 'Could not save inside path');
    } finally { setSaving(false); }
  };

  return { recording, saving, count, hasPending: !recording && count >= 2, error, start, finish };
}

function GateActionButtons({ entryHref, hideEntry, houseHref, canSpeak, speaking, onToggleSpeak, hasTrack, showTrack, onToggleTrack }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      {entryHref && !hideEntry && (
        <a href={entryHref} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[10px] border border-solid border-[var(--waves-gold-border)] bg-[var(--waves-gold)] px-3.5 py-2 font-semibold text-[var(--waves-gold-ink)] no-underline">
          <Navigation size={16} aria-hidden="true" />Drive to Visitor Gate
        </a>
      )}
      {houseHref && (
        <a href={houseHref} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-[44px] items-center rounded-[10px] border border-solid border-zinc-300 bg-white px-3 py-2 font-medium text-zinc-900 no-underline">
          {entryHref ? 'Direct to house' : 'Drive to house'}
        </a>
      )}
      {canSpeak && (
        <button type="button" onClick={onToggleSpeak} className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[10px] border border-solid border-zinc-300 bg-white px-3 py-2 font-medium text-zinc-900 cursor-pointer">
          <Volume2 size={16} aria-hidden="true" />{speaking ? 'Stop brief' : 'Read gate brief'}
        </button>
      )}
      {hasTrack && (
        <button type="button" onClick={onToggleTrack} className="inline-flex min-h-[44px] items-center rounded-[10px] border border-solid border-zinc-300 bg-white px-3 py-2 font-medium text-zinc-900 cursor-pointer">
          {showTrack ? 'Hide inside path' : 'Guide inside (offline)'}
        </button>
      )}
    </div>
  );
}

function ExitBriefRow({ exitGate, hasRestrictedExit }) {
  if (!exitGate && !hasRestrictedExit) return null;
  const exitHref = gateFirstDirectionsHref(exitGate);
  const label = exitGate
    ? `Exit: ${exitGate.label}${exitGate.laneNote ? ` — ${exitGate.laneNote}` : ''}`
    : 'Restricted exit warning — use verified visitor exit.';
  return (
    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-0 border-t border-solid border-zinc-200 pt-2 text-ink-secondary">
      <span>{label}</span>
      {exitHref && <a href={exitHref} target="_blank" rel="noopener noreferrer" className="font-medium text-zinc-900 underline">Drive to Exit Gate</a>}
    </div>
  );
}

function EntryHeading({ entryGate, sameCommunity }) {
  if (sameCommunity) {
    return (
      <div className="mb-2 rounded-sm border border-solid border-zinc-300 bg-white px-2.5 py-1.5 font-semibold text-zinc-900">
        Same community — stay inside, 0 gates
      </div>
    );
  }
  if (!entryGate) return null;
  return (
    <div className="mb-2">
      <div className="font-semibold text-zinc-900">{entryGate.label} · {ACCESS_LABELS[entryGate.accessKind] || 'Visitor gate'}</div>
      {entryGate.laneNote && <div className="mt-0.5 text-ink-secondary">{entryGate.laneNote}</div>}
    </div>
  );
}

function useGateBriefSpeaker(briefText) {
  const [speaking, setSpeaking] = useState(false);
  useEffect(() => () => stopSpeech(), []);
  const toggle = () => {
    if (speaking) { stopSpeech(); setSpeaking(false); return; }
    const u = new window.SpeechSynthesisUtterance(briefText);
    u.onend = () => setSpeaking(false); u.onerror = () => setSpeaking(false);
    stopSpeech(); setSpeaking(true); window.speechSynthesis.speak(u);
  };
  return { canSpeak: speechSupported() && Boolean(briefText), speaking, toggle };
}

function GateFooterRow({ visitId, entryGateId, hasTrack, showReport, onToggleReport, recorder }) {
  const showRecorder = Boolean(visitId && entryGateId) && !hasTrack;
  if (!visitId || (!onToggleReport && !showRecorder)) return null;
  const canSave = recorder.recording || recorder.hasPending;
  const recLabel = recorder.recording ? `Save inside path (${recorder.count} pts)` : recorder.hasPending ? `Retry save path (${recorder.count} pts)` : 'Record inside path';
  return (
    <div className="mt-2 flex flex-wrap items-center gap-3 border-0 border-t border-solid border-zinc-200 pt-2">
      {onToggleReport && (
        <button type="button" onClick={onToggleReport} className="border-0 bg-transparent p-0 text-14 font-medium text-zinc-900 underline cursor-pointer">
          {showReport ? 'Close report' : 'Report gate issue'}
        </button>
      )}
      {showRecorder && (
        <button type="button" disabled={recorder.saving} onClick={canSave ? recorder.finish : recorder.start} className="border-0 bg-transparent p-0 text-14 font-medium text-zinc-900 underline cursor-pointer">
          {recLabel}
        </button>
      )}
    </div>
  );
}

function parseTrack(raw) {
  return Array.isArray(raw) && raw.length >= 2 ? raw : null;
}

// With the host's own Map button (appointment sheet), the panel drops the
// links Map duplicates and leaves Report gate issue to the Access section;
// it shows only when something Map does not cover is left.
function hasSheetOnlyContent(view, sameCommunity, canSpeak) {
  return Boolean(sameCommunity || view.entryGate || view.exitGate || view.hasRestrictedExit || view.track || canSpeak);
}

function parseGuidance(service, sameCommunity) {
  const s = service || {};
  const g = s.gateGuidance;
  const entry = g ? g.entryGate : null;
  const exit = g ? g.exitGate : null;
  const entryHref = sameCommunity ? null : gateFirstDirectionsHref(entry);
  const fallbackHref = entryHref || sameCommunity ? plainAddressDirectionsHref(s.address) : directionsHref(s.address, s.gateWaypoint);
  return {
    visible: Boolean(g || sameCommunity),
    visitId: s.id,
    entryGate: entry,
    exitGate: exit,
    entryGateId: entry ? entry.id : null,
    exitGateId: exit ? exit.id : null,
    entryLabel: entry ? entry.label : 'Visitor gate',
    entryHref,
    houseHref: s.address ? fallbackHref : null,
    track: g ? parseTrack(g.insideTrack) : null,
    hasRestrictedExit: Boolean(g && g.hasRestrictedExit),
    briefText: buildGateBriefText(s, g, sameCommunity),
  };
}

export default function GateNavigationPanel({ service, sameCommunity = false, mapShown = false }) {
  const [showTrack, setShowTrack] = useState(false);
  const [showReport, setShowReport] = useState(false);
  const [notice, setNotice] = useState('');
  const view = parseGuidance(service, sameCommunity);
  const recorder = useActiveTrackRecorder(view.visitId, view.entryGateId, view.exitGateId, setNotice);
  const speaker = useGateBriefSpeaker(view.briefText);

  if (!view.visible) return null;
  if (mapShown && !hasSheetOnlyContent(view, sameCommunity, speaker.canSpeak)) return null;

  return (
    <div data-testid="gate-navigation-panel" className="mt-2 rounded-sm border border-solid border-zinc-200 bg-zinc-50 p-3 text-14 text-zinc-900">
      <EntryHeading entryGate={view.entryGate} sameCommunity={sameCommunity} />
      <GateActionButtons
        entryHref={view.entryHref} hideEntry={mapShown} houseHref={mapShown && !view.entryHref ? null : view.houseHref}
        canSpeak={speaker.canSpeak} speaking={speaker.speaking} onToggleSpeak={speaker.toggle}
        hasTrack={Boolean(view.track)} showTrack={showTrack} onToggleTrack={() => setShowTrack((v) => !v)}
      />
      {showTrack && view.track && <InsideTrackSvg points={view.track} entryLabel={view.entryLabel} />}
      <ExitBriefRow exitGate={view.exitGate} hasRestrictedExit={view.hasRestrictedExit} />
      <GateFooterRow
        visitId={view.visitId} entryGateId={view.entryGateId} hasTrack={Boolean(view.track)}
        showReport={showReport} onToggleReport={mapShown ? null : () => setShowReport((v) => !v)} recorder={recorder}
      />
      {notice && <div className="mt-2 text-14 font-medium text-zinc-900">{notice}</div>}
      {recorder.error && <div className="mt-2 text-14 text-alert-fg">{recorder.error}</div>}
      {showReport && view.visitId && (
        <ReportGateSheet visitId={view.visitId} gateId={view.entryGateId} onClose={() => setShowReport(false)} onSaved={setNotice} />
      )}
    </div>
  );
}
