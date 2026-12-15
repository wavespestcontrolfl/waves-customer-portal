// 1-tap Post-Rain Route Mover sheet (GATE_RAINOUT_BATCH_MOVER, admin-only).
// Opened from DispatchPageV2 toolbar when the gate is ON. Previews movable
// outdoor stops, kept indoor/dry stops, pre-split reminders-off Office Call
// List, and per-stop Pick-Link eligibility for today or tomorrow ($0 Maps).
import { useEffect, useMemo, useRef, useState } from 'react';
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from '../ui';
import { showScheduleSaveNotice } from './ScheduleSaveNotice';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

const WEATHER_REASONS = [
  { code: 'weather_rain', label: 'Rain' },
  { code: 'weather_lightning', label: 'Thunderstorms & lightning' },
  { code: 'weather_flood', label: 'Flooding / flood watch' },
  { code: 'weather_tropical', label: 'Tropical storm' },
  { code: 'weather_hurricane', label: 'Hurricane' },
  { code: 'weather_wind', label: 'High winds' },
  { code: 'weather_heat', label: 'Extreme heat' },
];

const BLOCK_PRESETS = [
  { key: 'morning', label: 'Morning Block (8 AM–1 PM)' },
  { key: 'full_day', label: 'Full Day' },
];

function authHeaders() {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${localStorage.getItem('waves_admin_token')}`,
  };
}

function formatClock(hhmm) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm || ''));
  if (!m) return hhmm || '';
  const h = Number(m[1]);
  const min = Number(m[2]);
  const suffix = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 || 12;
  return min ? `${h12}:${String(min).padStart(2, '0')} ${suffix}` : `${h12} ${suffix}`;
}

function addDaysYmd(ymd, n) {
  const d = new Date(`${ymd}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return ymd;
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function makeBatchKey(date, block, techId) {
  const rand = Math.random().toString(36).slice(2, 8);
  return `rb-${date}-${block}-${techId || 'all'}-${Date.now()}-${rand}`;
}

function BatchControls({ targetDate, todayDate, tomorrowDate, setTargetDate, block, setBlock, techId, setTechId, technicians, reasonCode, setReasonCode, disabled = false }) {
  return (
    <div className="grid grid-cols-1 md:grid-cols-4 gap-3 my-4">
      <div>
        <label className="block text-xs font-medium text-zinc-600 mb-1">Day</label>
        <div className="flex gap-1">
          <button
            type="button"
            disabled={disabled}
            onClick={() => setTargetDate(todayDate)}
            className={`flex-1 px-2 py-1.5 text-xs rounded border disabled:opacity-50 ${targetDate === todayDate ? 'bg-zinc-900 text-white border-zinc-900' : 'bg-white text-zinc-700 border-zinc-300'}`}
          >
            Today
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={() => setTargetDate(tomorrowDate)}
            className={`flex-1 px-2 py-1.5 text-xs rounded border disabled:opacity-50 ${targetDate === tomorrowDate ? 'bg-zinc-900 text-white border-zinc-900' : 'bg-white text-zinc-700 border-zinc-300'}`}
          >
            Tomorrow
          </button>
        </div>
      </div>
      <div>
        <label className="block text-xs font-medium text-zinc-600 mb-1">Block</label>
        <select disabled={disabled} value={block} onChange={(e) => setBlock(e.target.value)} className="w-full px-2 py-1.5 text-xs rounded border border-zinc-300 bg-white disabled:opacity-50">
          {BLOCK_PRESETS.map((p) => <option key={p.key} value={p.key}>{p.label}</option>)}
        </select>
      </div>
      <div>
        <label className="block text-xs font-medium text-zinc-600 mb-1">Technician</label>
        <select disabled={disabled} value={techId} onChange={(e) => setTechId(e.target.value)} className="w-full px-2 py-1.5 text-xs rounded border border-zinc-300 bg-white disabled:opacity-50">
          <option value="all">All technicians</option>
          {technicians.map((t) => <option key={t.id} value={t.id}>{t.name || t.first_name || t.id}</option>)}
        </select>
      </div>
      <div>
        <label className="block text-xs font-medium text-zinc-600 mb-1">Reason</label>
        <select disabled={disabled} value={reasonCode} onChange={(e) => setReasonCode(e.target.value)} className="w-full px-2 py-1.5 text-xs rounded border border-zinc-300 bg-white disabled:opacity-50">
          {WEATHER_REASONS.map((r) => <option key={r.code} value={r.code}>{r.label}</option>)}
        </select>
      </div>
    </div>
  );
}

function pickTooltip(stop, notifyCustomer) {
  if (!notifyCustomer) return 'Turn on rain-out texts to send a Pick Link';
  if (stop.pickLinkEligible) return 'Send self-pick link instead of packed slot';
  return stop.pickLinkUnavailableReason || 'Not eligible for Pick Link';
}

function targetDayLabel(target, todayDate, tomorrowDate) {
  if (!target?.date) return '';
  if (!target.isSameDay) return target.date;
  if (todayDate && target.date === todayDate) return 'Later today';
  if (tomorrowDate && target.date === tomorrowDate) return 'Later tomorrow';
  return target.date;
}

function driveDetourTone(target, driveMin) {
  return target?.highDetour || driveMin >= 25
    ? 'bg-amber-50 text-amber-800 border-amber-200'
    : 'bg-zinc-50 text-zinc-600 border-zinc-200';
}

function DriveBadge({ target }) {
  const driveMin = target?.addedDriveMinutes;
  if (!Number.isFinite(driveMin)) return null;
  return (
    <span className={`px-1.5 py-0.5 rounded border font-medium ${driveDetourTone(target, driveMin)}`}>
      +{driveMin}m drive
    </span>
  );
}

function StopSlotBadge({ stop, usePick, notifyCustomer, todayDate = '', tomorrowDate = '', commitOutcome = null }) {
  if (commitOutcome?.ok === false && !commitOutcome.skippedCallList) {
    const detail = commitOutcome.error || commitOutcome.reason || 'move_failed';
    return (
      <span className="px-2 py-0.5 rounded bg-red-50 text-red-800 border border-red-200 font-medium">
        Not moved ({detail})
      </span>
    );
  }
  if (usePick && notifyCustomer) {
    return (
      <span className="px-2 py-0.5 rounded bg-indigo-50 text-indigo-800 border border-indigo-200 font-medium">
        Send Pick Link (24h)
      </span>
    );
  }
  const target = stop.target;
  const dayLabel = targetDayLabel(target, todayDate, tomorrowDate);
  const rainSuffix = target?.rainChance == null ? '' : ` (${target.rainChance}%)`;
  const crossTechLabel = target?.isCrossTech ? `→ ${target.technicianName || 'Other tech'}` : null;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200 font-medium">
        {dayLabel} {formatClock(target?.window?.start)}{rainSuffix}
      </span>
      {crossTechLabel && (
        <span className="px-2 py-0.5 rounded bg-sky-50 text-sky-800 border border-sky-200 font-medium">
          {crossTechLabel}
        </span>
      )}
      <DriveBadge target={target} />
    </div>
  );
}

function MovableStopRow({ stop, checked, usePick, notifyCustomer, todayDate = '', tomorrowDate = '', disabled = false, commitOutcome = null, onToggleSelect, onTogglePick }) {
  const pickDisabled = disabled || !stop.pickLinkEligible || !checked || !notifyCustomer;
  const pickTitle = pickTooltip(stop, notifyCustomer);
  return (
    <div className="p-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
      <label className="flex items-center gap-2 min-w-[200px]">
        <input type="checkbox" disabled={disabled} checked={checked} onChange={(e) => onToggleSelect(stop.serviceId, e.target.checked)} />
        <span>
          <strong>{formatClock(stop.currentWindow?.start)}</strong> · {stop.customerName}
          <span className="block text-zinc-500">{stop.serviceType}</span>
        </span>
      </label>
      <div className="flex items-center gap-2">
        <StopSlotBadge stop={stop} usePick={usePick} notifyCustomer={notifyCustomer} todayDate={todayDate} tomorrowDate={tomorrowDate} commitOutcome={commitOutcome} />
        <span className="px-1.5 py-0.5 rounded bg-zinc-100 text-zinc-600">
          {stop.planMoves === 'whole_plan' ? 'Whole plan' : 'This visit'}
        </span>
        <label
          className={`flex items-center gap-1 ${!pickDisabled ? 'text-zinc-700' : 'text-zinc-400'}`}
          title={pickTitle}
        >
          <input
            type="checkbox"
            disabled={pickDisabled}
            checked={Boolean(usePick && notifyCustomer)}
            onChange={(e) => onTogglePick(stop.serviceId, e.target.checked)}
          />
          Pick Link
        </label>
      </div>
    </div>
  );
}

function callListReasonLabel(reason) {
  if (reason === 'reminders_off') return 'Reminders OFF — call manually';
  if (reason === 'forecast_unknown') return 'Forecast unavailable — verify before moving';
  if (reason === 'no_dry_slot') return 'No dry open slot found';
  return reason;
}

function CallListBox({ callList }) {
  if (!callList?.length) return null;
  return (
    <div className="p-3 rounded bg-amber-50 border border-amber-200">
      <h3 className="text-sm font-semibold text-amber-900 mb-1.5">
        Office Call List — Not Auto-Moved ({callList.length})
      </h3>
      <ul className="space-y-1 text-xs text-amber-900">
        {callList.map((item) => (
          <li key={item.serviceId} className="flex justify-between gap-2">
            <span>
              <strong>{formatClock(item.currentWindow?.start)}</strong> · {item.customerName} ({item.serviceType})
            </span>
            <span className="text-amber-800">
              {callListReasonLabel(item.reason)}
              {item.customerPhone ? ` · ${item.customerPhone}` : ''}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function SafetyBanners({ preview, notifyCustomer }) {
  const unknownCount = preview?.summary?.forecastUnknownCount || 0;
  if (!notifyCustomer && unknownCount === 0) return null;
  return (
    <>
      {unknownCount > 0 && (
        <div className="p-2.5 rounded bg-amber-50 border border-amber-300 text-xs text-amber-950">
          Forecast unavailable for <strong>{unknownCount}</strong> stop{unknownCount === 1 ? '' : 's'} — held in the Office Call List instead of assuming dry weather.
        </div>
      )}
      {notifyCustomer && preview.textWindow && !preview.textWindow.immediate && (
        <div className="p-2.5 rounded bg-sky-50 border border-sky-200 text-xs text-sky-900">
          Before 7:30 AM ET (or after 8 PM ET): rain-out texts will queue automatically and send at 7:30 AM ET so nobody wakes up early.
        </div>
      )}
      {notifyCustomer && preview.isTomorrow && (
        <div className="p-2.5 rounded bg-zinc-50 border border-zinc-200 text-xs text-zinc-700">
          Moving tomorrow&apos;s route uses &ldquo;rain is expected tomorrow&rdquo; wording (never &ldquo;today&rdquo;).
        </div>
      )}
    </>
  );
}

function mergeCallLists(previewCallList, commitCallList) {
  const out = [];
  const seen = new Set();
  for (const item of [...(previewCallList || []), ...(commitCallList || [])]) {
    const key = String(item?.serviceId || '');
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function FailedStopsBox({ failedStops, stopById }) {
  if (!failedStops.length) return null;
  return (
    <div className="p-3 rounded bg-red-50 border border-red-200 text-xs text-red-900 space-y-1">
      <div className="font-semibold">
        Not Moved — Still on Original Route ({failedStops.length} stop{failedStops.length === 1 ? '' : 's'} — reschedule manually):
      </div>
      {failedStops.map((item) => {
        const stop = stopById.get(String(item.id));
        const label = stop
          ? `${formatClock(stop.currentWindow?.start)} · ${stop.customerName} (${stop.serviceType})`
          : `Service ${item.id}`;
        const detail = item.error || item.reason || 'move_failed';
        return (
          <div key={item.id} className="flex flex-wrap justify-between gap-2">
            <span className="font-medium">{label}</span>
            <span className="text-red-800">{detail}</span>
          </div>
        );
      })}
    </div>
  );
}

function CommitResultBox({ result, preview }) {
  if (!result) return null;
  const attention = Array.isArray(result.needsAttention) ? result.needsAttention : [];
  const warnings = Array.isArray(result.warnings) ? result.warnings : [];
  const failedStops = (Array.isArray(result.results) ? result.results : []).filter((r) => r && r.ok === false && !r.skippedCallList);
  const stopById = new Map((preview?.movable || []).map((s) => [String(s.serviceId), s]));
  return (
    <div className="space-y-2">
      <div className="p-3 rounded bg-emerald-50 border border-emerald-200 text-xs text-emerald-900">
        Done: moved <strong>{result.movedCount}</strong> stop(s),{' '}
        <strong>{result.pickHandoffCount}</strong> Pick-Link hand-off(s),{' '}
        <strong>{result.sentSmsCount}</strong> sent text(s),{' '}
        <strong>{result.deferredSmsCount}</strong> text(s) queued for 7:30 AM ET,{' '}
        {result.callListCount > 0 ? <><strong>{result.callListCount}</strong> moved to Office Call List,{' '}</> : null}
        <strong>{result.failedCount}</strong> conflict/error(s).
        {result.outdoorHoldActive ? ' Outdoor self-booking paused for this block.' : ''}
      </div>
      <FailedStopsBox failedStops={failedStops} stopById={stopById} />
      {warnings.length > 0 && (
        <div className="p-3 rounded bg-amber-50 border border-amber-300 text-xs text-amber-950 space-y-1">
          <div className="font-semibold">Schedule Warnings ({warnings.length} — review moved stops):</div>
          {warnings.map((msg, idx) => (
            <div key={`${idx}-${msg}`}>{msg}</div>
          ))}
        </div>
      )}
      {attention.length > 0 && (
        <div className="p-3 rounded bg-amber-50 border border-amber-300 text-xs text-amber-950 space-y-1">
          <div className="font-semibold">Needs Office Review ({attention.length} stop{attention.length === 1 ? '' : 's'} — follow up manually):</div>
          {attention.map((item) => (
            <div key={item.id}>{item.needsAttention?.message || 'Stop needs manual office review — check Dispatch.'}</div>
          ))}
        </div>
      )}
    </div>
  );
}

function PreviewBody({ preview, todayDate = '', tomorrowDate = '', notifyCustomer, pauseOutdoorSelfBook, setNotifyCustomer, setPauseOutdoorSelfBook, selectedIds, pickLinkIds, setSelectedIds, setPickLinkIds, result, submitting = false }) {
  const toggleSelect = (id, val) => setSelectedIds((prev) => ({ ...prev, [id]: val }));
  const togglePick = (id, val) => setPickLinkIds((prev) => ({ ...prev, [id]: val }));
  const movable = preview.movable || [];
  const indoorCount = preview.keptIndoor?.length || 0;
  const outsideCount = preview.keptOutsideBlock?.length || 0;
  const mergedCallList = mergeCallLists(preview.callList, result?.callList);
  const resultById = new Map((result?.results || []).map((r) => [String(r.id), r]));
  const effectiveToday = preview.today || todayDate;
  return (
    <div className="space-y-4">
      <SafetyBanners preview={preview} notifyCustomer={notifyCustomer} />
      <div>
        <h3 className="text-sm font-semibold mb-2">Outdoor Stops to Move ({movable.length})</h3>
        {!movable.length ? (
          <p className="text-xs text-zinc-500 border border-zinc-200 rounded p-3">No movable outdoor stops found for this block.</p>
        ) : (
          <div className="border border-zinc-200 rounded divide-y divide-zinc-200">
            {movable.map((stop) => (
              <MovableStopRow
                key={stop.serviceId}
                stop={stop}
                checked={Boolean(selectedIds[stop.serviceId])}
                usePick={Boolean(pickLinkIds[stop.serviceId])}
                notifyCustomer={notifyCustomer}
                todayDate={effectiveToday}
                tomorrowDate={tomorrowDate}
                disabled={submitting}
                commitOutcome={resultById.get(String(stop.serviceId)) || null}
                onToggleSelect={toggleSelect}
                onTogglePick={togglePick}
              />
            ))}
          </div>
        )}
      </div>
      <CallListBox callList={mergedCallList} />
      {indoorCount + outsideCount > 0 && (
        <div className="text-xs text-zinc-600 bg-zinc-50 border border-zinc-200 rounded p-2.5">
          Kept untouched: <strong>{indoorCount}</strong> indoor/rain-OK stop(s),{' '}
          <strong>{outsideCount}</strong> stop(s) outside selected block.
        </div>
      )}
      <div className="flex flex-wrap gap-4 pt-2 border-t border-zinc-200 text-xs">
        <label className="flex items-center gap-1.5">
          <input
            type="checkbox"
            disabled={submitting}
            checked={notifyCustomer}
            onChange={(e) => {
              const checked = e.target.checked;
              setNotifyCustomer(checked);
              if (!checked) setPickLinkIds({});
            }}
          />
          Send rain-out texts (held until 7:30 AM ET if early)
        </label>
        <label className="flex items-center gap-1.5">
          <input type="checkbox" disabled={submitting} checked={pauseOutdoorSelfBook} onChange={(e) => setPauseOutdoorSelfBook(e.target.checked)} />
          Pause online outdoor self-booking for these hours (indoor stays open)
        </label>
      </div>
      <CommitResultBox result={result} preview={preview} />
    </div>
  );
}

function summarizeCommitToast(data) {
  const moved = data.movedCount || 0;
  const pickPart = data.pickHandoffCount ? `, ${data.pickHandoffCount} Pick-Link` : '';
  const deferPart = data.deferredSmsCount ? ` (${data.deferredSmsCount} texts held until 7:30 AM ET)` : '';
  const reviewPart = data.needsAttentionCount ? ` — ${data.needsAttentionCount} need office follow-up` : '';
  const warnPart = data.warningCount ? ` — ${data.warningCount} schedule warning${data.warningCount === 1 ? '' : 's'}` : '';
  return `Rain-out moved ${moved} stop${moved === 1 ? '' : 's'}${pickPart}${deferPart}${reviewPart}${warnPart}`;
}

export default function BatchRainOutSheet({ initialDate, todayDate, technicians = [], onClose, onDone }) {
  const tomorrowDate = useMemo(() => addDaysYmd(todayDate, 1), [todayDate]);
  const startDate = initialDate >= todayDate && initialDate <= tomorrowDate ? initialDate : todayDate;

  const [targetDate, setTargetDate] = useState(startDate);
  const [block, setBlock] = useState('morning');
  const [techId, setTechId] = useState('all');
  const [reasonCode, setReasonCode] = useState('weather_rain');
  const [notifyCustomer, setNotifyCustomer] = useState(true);
  const [pauseOutdoorSelfBook, setPauseOutdoorSelfBook] = useState(true);
  const [selectedIds, setSelectedIds] = useState({});
  const [pickLinkIds, setPickLinkIds] = useState({});
  const [preview, setPreview] = useState(null);
  const [previewSig, setPreviewSig] = useState('');
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);

  const activeSig = `${targetDate}|${block}|${techId}|${reasonCode}`;
  const previewMatchesControls = Boolean(preview) && previewSig === activeSig;
  const batchKeyRef = useRef(makeBatchKey(startDate, 'morning', 'all'));
  const reqIdRef = useRef(0);
  const activeSigRef = useRef(activeSig);
  activeSigRef.current = activeSig;
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const reqId = ++reqIdRef.current;
    const reqSig = `${targetDate}|${block}|${techId}|${reasonCode}`;
    setLoading(true);
    setError('');
    setResult(null);
    setPreview(null);
    setPreviewSig('');
    batchKeyRef.current = makeBatchKey(targetDate, block, techId);
    (async () => {
      try {
        const res = await fetch(`${API_BASE}/admin/dispatch/rain-out/batch-preview`, {
          method: 'POST',
          headers: authHeaders(),
          signal: controller.signal,
          body: JSON.stringify({ date: targetDate, block, technicianId: techId === 'all' ? null : techId, reasonCode }),
        });
        const data = await res.json().catch(() => ({}));
        if (reqId !== reqIdRef.current) return;
        if (!res.ok) { setPreview(null); setPreviewSig(''); setError(data.error || 'Could not load rain-out preview.'); return; }
        setPreview(data);
        setPreviewSig(reqSig);
        const nextSelected = {};
        for (const item of data.movable || []) nextSelected[item.serviceId] = true;
        setSelectedIds(nextSelected);
        setPickLinkIds({});
      } catch (err) {
        if (err?.name === 'AbortError' || reqId !== reqIdRef.current) return;
        setPreview(null);
        setPreviewSig('');
        setError('Network error loading rain-out preview.');
      } finally {
        if (reqId === reqIdRef.current) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [targetDate, block, techId, reasonCode]);

  const chosenStops = useMemo(() => (previewMatchesControls ? (preview?.movable || []).filter((item) => selectedIds[item.serviceId]) : []), [preview, previewMatchesControls, selectedIds]);

  const handleCommit = async () => {
    if (!previewMatchesControls || loading || submitting) return;
    const commitSig = activeSig;
    const commitReqId = reqIdRef.current;
    const isCurrentRoute = () => mountedRef.current && activeSigRef.current === commitSig && reqIdRef.current === commitReqId;
    setSubmitting(true);
    setError('');
    try {
      const sendPickLinkIds = notifyCustomer
        ? chosenStops.filter((s) => s.pickLinkEligible && pickLinkIds[s.serviceId]).map((s) => s.serviceId)
        : [];
      const pickIdSet = new Set(sendPickLinkIds);
      const moves = chosenStops.filter((s) => !pickIdSet.has(s.serviceId)).map((s) => ({ serviceId: s.serviceId, target: s.target }));
      const res = await fetch(`${API_BASE}/admin/dispatch/rain-out/batch-commit`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          date: targetDate, block, technicianId: techId === 'all' ? null : techId, reasonCode,
          batchKey: batchKeyRef.current, moves, sendPickLinkIds, notifyCustomer, pauseOutdoorSelfBook,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (isCurrentRoute()) setError(data.error || 'Could not move route.');
        return;
      }
      if (isCurrentRoute()) setResult(data);
      showScheduleSaveNotice(summarizeCommitToast(data));
      if (mountedRef.current && onDone) onDone(data);
    } catch {
      if (isCurrentRoute()) {
        setError('Network error while moving stops. Retry safely — already-moved stops will not double-move.');
      }
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  };

  return (
    <Dialog open onClose={submitting ? undefined : onClose} size="lg">
      <DialogHeader className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <DialogTitle>Rain-Out Route Mover</DialogTitle>
          <p className="mt-1 text-14 text-zinc-600">Preview and pack washed-out outdoor stops onto dry open hours. Indoor stops stay put.</p>
        </div>
        <button
          type="button"
          disabled={submitting}
          onClick={onClose}
          className="min-h-11 shrink-0 px-3 py-2 text-14 rounded border border-solid border-zinc-300 bg-white text-zinc-700 hover:bg-zinc-50 disabled:opacity-50"
        >
          Close
        </button>
      </DialogHeader>
      <DialogBody className="text-zinc-900">
        <BatchControls
          targetDate={targetDate} todayDate={todayDate} tomorrowDate={tomorrowDate} setTargetDate={setTargetDate}
          block={block} setBlock={setBlock} techId={techId} setTechId={setTechId}
          technicians={technicians} reasonCode={reasonCode} setReasonCode={setReasonCode}
          disabled={submitting}
        />
        {error && <div className="mb-3 p-3 rounded bg-red-50 border border-red-200 text-sm text-red-800">{error}</div>}
        {loading && <div className="py-8 text-center text-sm text-zinc-500">Scanning open dry slots…</div>}
        {!loading && previewMatchesControls && (
          <PreviewBody
            preview={preview} todayDate={todayDate} tomorrowDate={tomorrowDate}
            notifyCustomer={notifyCustomer} pauseOutdoorSelfBook={pauseOutdoorSelfBook}
            setNotifyCustomer={setNotifyCustomer} setPauseOutdoorSelfBook={setPauseOutdoorSelfBook}
            selectedIds={selectedIds} pickLinkIds={pickLinkIds} setSelectedIds={setSelectedIds} setPickLinkIds={setPickLinkIds}
            result={result} submitting={submitting}
          />
        )}
      </DialogBody>
      {!loading && previewMatchesControls && (
        <DialogFooter>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="min-h-11 px-4 py-2 text-14 font-medium rounded border border-solid border-zinc-300 bg-white text-zinc-700 hover:bg-zinc-50 disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={submitting || !previewMatchesControls || (!chosenStops.length && !pauseOutdoorSelfBook)}
            onClick={handleCommit}
            className="min-h-11 px-4 py-2 text-14 font-semibold rounded border border-solid border-zinc-900 bg-zinc-900 text-white hover:bg-zinc-800 disabled:opacity-50"
          >
            {submitting ? 'Moving…' : `Confirm Rain-Out (${chosenStops.length} stop${chosenStops.length === 1 ? '' : 's'})`}
          </button>
        </DialogFooter>
      )}
    </Dialog>
  );
}
