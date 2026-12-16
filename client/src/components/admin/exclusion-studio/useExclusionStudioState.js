// State, $0 imagery fetch, offline IndexedDB+localStorage autosave, and S3 photo upload hooks for Exclusion Studio.
import { useEffect, useMemo, useRef, useState } from 'react';
import { adminFetch } from '../../../utils/admin-fetch';
import {
  MAX_RUN_POINTS, MAX_STUDIO_PINS, MAX_STUDIO_RUNS, RUN_KINDS,
  defaultPinCaption, loadStudioDraftOffline, measureNormalizedRunFeet,
  saveStudioDraftOffline, studioToPricingInputs,
} from '../../../lib/exclusionStudioModel';

const makeId = (() => { let seq = 0; return (prefix) => `${prefix}-${++seq}-${Date.now().toString(36)}`; })();
const renumberPins = (pins) => pins.map((p, idx) => ({ ...p, id: p.id || makeId('pin'), n: idx + 1 }));
const ensureRunIds = (runs) => runs.map((r) => ({ ...r, id: r.id || makeId('run') }));
const EMPTY_IMAGERY = { imageUrl: null, meta: null, starter: null, links: null, loading: false, error: null };
const hasWorkItems = (s) => Boolean(s && ((s.runs && s.runs.length) || (s.pins && s.pins.length)));

function stripClosingPoint(raw) {
  if (!Array.isArray(raw) || raw.length <= 3) return Array.isArray(raw) ? raw : [];
  return Math.hypot(raw[0].x - raw[raw.length - 1].x, raw[0].y - raw[raw.length - 1].y) < 0.002 ? raw.slice(0, -1) : raw;
}

const hasCoord = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
function useStudioImagery({ open, lat, lng, county }) {
  const [imagery, setImagery] = useState(EMPTY_IMAGERY);
  const [starterPoints, setStarterPoints] = useState([]);
  useEffect(() => {
    if (!open) return undefined;
    if (!hasCoord(lat) || !hasCoord(lng)) { setImagery(EMPTY_IMAGERY); setStarterPoints([]); return undefined; }
    let cancelled = false;
    setImagery({ ...EMPTY_IMAGERY, loading: true }); setStarterPoints([]);
    adminFetch('/admin/exclusion-imagery', { method: 'POST', body: JSON.stringify({ lat: Number(lat), lng: Number(lng), county: county || '' }) })
      .then((res) => {
        if (cancelled) return;
        setImagery({ imageUrl: res?.image_url || null, meta: res?.imagery_meta || null, starter: res?.starter_footprint || null, links: res?.reference_links || null, loading: false, error: null });
        setStarterPoints(stripClosingPoint(res?.starter_footprint?.points));
      })
      .catch((err) => { if (!cancelled) setImagery({ ...EMPTY_IMAGERY, error: err?.message || 'Could not load aerial imagery; white canvas ready.' }); });
    return () => { cancelled = true; };
  }, [open, lat, lng, county]);
  return { imagery, starterPoints, setStarterPoints };
}

function pickInitialSeed(offline, initialStudio) {
  if (offline && typeof offline === 'object' && offline.syncState !== 'synced') return { seed: offline, state: offline.syncState || 'saved_on_device' };
  if (hasWorkItems(initialStudio)) return { seed: initialStudio, state: 'synced' };
  if (initialStudio?.hideOnEstimate === true || initialStudio?.clear === true) return { seed: {}, state: 'synced' };
  return offline && typeof offline === 'object' ? { seed: offline, state: offline.syncState || 'saved_on_device' } : { seed: {}, state: 'synced' };
}

function buildStudioPayload(address, imagery, initialStudio, frame, runs, pins) {
  const init = initialStudio || {};
  const meta = imagery.meta || (frame ? { frame } : null);
  const srcMeta = imagery.meta || {};
  return {
    version: 1, address: address || '', imageUrl: imagery.imageUrl || init.imageUrl || null,
    imageYear: srcMeta.year || init.imageYear || null, imageLabel: srcMeta.label || init.imageLabel || null,
    imageryMeta: meta, runs, pins, ...(init.hideOnEstimate === true ? { hideOnEstimate: true } : {}),
  };
}

function useStudioDraftPersistence({ open, draftKey, address, initialStudio, runs, pins, setRuns, setPins, setSyncState, onResetUi }) {
  const hydratedRef = useRef(false);
  useEffect(() => {
    if (!open) { hydratedRef.current = false; onResetUi(); return undefined; }
    let cancelled = false;
    (async () => {
      const offline = await loadStudioDraftOffline(draftKey);
      if (cancelled) return;
      const { seed, state } = pickInitialSeed(offline, initialStudio);
      setRuns(ensureRunIds(Array.isArray(seed.runs) ? seed.runs : []));
      setPins(renumberPins(Array.isArray(seed.pins) ? seed.pins : []));
      setSyncState(state); hydratedRef.current = true;
    })();
    return () => { cancelled = true; };
  }, [open, draftKey, initialStudio]);

  useEffect(() => {
    if (!open || !hydratedRef.current) return;
    setSyncState('saved_on_device');
    saveStudioDraftOffline(draftKey, { address, runs, pins, syncState: 'saved_on_device' });
  }, [open, draftKey, address, runs, pins]);
}

function splitClosedRunPoints(closed) {
  if (closed.length <= MAX_RUN_POINTS) return [closed];
  const chunks = [];
  for (let i = 0; i < closed.length - 1; i += MAX_RUN_POINTS - 1) chunks.push(closed.slice(i, i + MAX_RUN_POINTS));
  return chunks;
}
function nextPinCaption(pin, patch) {
  if (!patch.category || patch.label !== undefined) return {};
  const cur = String(pin.label || '').trim();
  return !cur || cur === defaultPinCaption(pin.category) ? { label: defaultPinCaption(patch.category) } : {};
}

export default function useExclusionStudioState({ open, estimateId, address, lat, lng, county, initialStudio, onApply, onClose }) {
  const draftKey = estimateId || `addr:${String(address || 'draft').toLowerCase()}`;
  const { imagery, starterPoints, setStarterPoints } = useStudioImagery({ open, lat, lng, county });
  const [runs, setRuns] = useState([]); const [pins, setPins] = useState([]);
  const [activeTool, setActiveTool] = useState('barrel_eave'); const [pendingStart, setPendingStart] = useState(null);
  const [selectedId, setSelectedId] = useState(null); const [syncState, setSyncState] = useState('synced');
  const [uploading, setUploading] = useState(false); const [uploadError, setUploadError] = useState(null); const uploadInFlightRef = useRef(false);

  useStudioDraftPersistence({ open, draftKey, address, initialStudio, runs, pins, setRuns, setPins, setSyncState, onResetUi: () => { setPendingStart(null); setSelectedId(null); setUploadError(null); } });

  const frame = imagery.meta?.frame || initialStudio?.frame || initialStudio?.imageryMeta?.frame || null;
  const studioPayload = useMemo(() => buildStudioPayload(address, imagery, initialStudio, frame, runs, pins), [address, imagery, initialStudio, frame, runs, pins]);
  const nextPricingInputs = useMemo(() => studioToPricingInputs(studioPayload), [studioPayload]);

  const placePoint = (pt) => {
    if (activeTool === 'pin') {
      if (pins.length >= MAX_STUDIO_PINS) return;
      const pin = { id: makeId('pin'), n: pins.length + 1, x: pt.x, y: pt.y, category: 'standard_point', confirmed: true, label: defaultPinCaption('standard_point') };
      setPins((prev) => renumberPins([...prev, pin])); setSelectedId(pin.id); return;
    }
    if (!RUN_KINDS[activeTool]) return;
    if (!pendingStart) { setPendingStart(pt); return; }
    if (runs.length >= MAX_STUDIO_RUNS) { setPendingStart(null); return; }
    const pts = [pendingStart, pt];
    const run = { id: makeId('run'), kind: activeTool, confirmed: true, points: pts, measuredFeet: measureNormalizedRunFeet(pts, frame), manualFeet: null };
    setRuns((prev) => [...prev, run]); setSelectedId(run.id); setPendingStart(null);
  };
  const uploadPhoto = async (pinId, file) => {
    if (!estimateId) { setUploadError('Save this estimate first to attach site photos.'); return; }
    uploadInFlightRef.current = true; setUploading(true); setUploadError(null);
    try {
      const form = new FormData(); form.append('estimateId', estimateId); form.append('photo', file);
      const res = await adminFetch('/admin/exclusion-imagery/photo', { method: 'POST', body: form });
      setPins((prev) => prev.map((p) => (p.id === pinId ? { ...p, photoKey: res.photoKey, photoUrl: res.photoUrl } : p)));
    } catch (err) { setUploadError(err?.message || 'Photo upload failed.'); } finally { uploadInFlightRef.current = false; setUploading(false); }
  };
  const confirmStarter = () => {
    if (starterPoints.length < 3) return;
    const chunks = splitClosedRunPoints([...starterPoints, starterPoints[0]]);
    if (runs.length + chunks.length > MAX_STUDIO_RUNS) return;
    const added = chunks.map((pts) => ({ id: makeId('run'), kind: 'barrel_eave', confirmed: true, points: pts, measuredFeet: measureNormalizedRunFeet(pts, frame) || (chunks.length === 1 ? imagery.starter?.perimeterFt || 0 : 0), manualFeet: null }));
    setRuns((prev) => [...prev, ...added]); setStarterPoints([]); setSelectedId(added[0].id);
  };
  const confirmApply = async () => {
    if (uploading || uploadInFlightRef.current) return;
    await saveStudioDraftOffline(draftKey, { address, runs, pins, syncState: 'saved_on_device' });
    await onApply?.({ studio: studioPayload, pricingInputs: nextPricingInputs }); setSyncState('saved_on_device'); onClose?.();
  };

  return {
    runs, pins, imagery, starterPoints, activeTool, pendingStart, selectedId, syncState, uploading, uploadError, frame, studioPayload, nextPricingInputs,
    selectedRun: runs.find((r) => r.id === selectedId) || null, selectedPin: pins.find((p) => p.id === selectedId) || null,
    setActiveTool, setPendingStart, setSelectedId,
    moveStarterCorner: (idx, pt) => setStarterPoints((prev) => prev.map((p, i) => (i === idx ? pt : p))),
    updateRun: (id, patch) => setRuns((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r))),
    deleteRun: (id) => { setRuns((prev) => prev.filter((r) => r.id !== id)); setSelectedId(null); },
    updatePin: (id, patch) => setPins((prev) => prev.map((p) => (p.id === id ? { ...p, ...patch, ...nextPinCaption(p, patch) } : p))),
    deletePin: (id) => { setPins((prev) => renumberPins(prev.filter((p) => p.id !== id))); setSelectedId(null); },
    placePoint, uploadPhoto, confirmStarter, confirmApply,
  };
}
