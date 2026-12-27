// Mobile-first full-bleed Exclusion Studio touch canvas: 1x-8x pinch-zoom & pan, 2.5x thumb-offset
// magnifier loupe, tap-2-endpoints work runs with ground-foot badges, and non-billable starter outline.
import { useRef, useState } from 'react';
import { RUN_KINDS, effectiveRunFeet } from '../../../lib/exclusionStudioModel';
import { cn } from '../../ui';

const ZOOM_STEPS = [1, 2, 4, 8];
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function runLabelAnchor(points) {
  if (!Array.isArray(points) || !points.length) return { x: 0.5, y: 0.5 };
  const [first, last] = [points[0], points[points.length - 1]];
  if (points.length <= 2 || Math.hypot(first.x - last.x, first.y - last.y) >= 0.005) return { x: (first.x + last.x) / 2, y: (first.y + last.y) / 2 };
  const unique = points.slice(0, -1);
  return { x: unique.reduce((s, p) => s + p.x, 0) / unique.length, y: unique.reduce((s, p) => s + p.y, 0) / unique.length };
}

function Loupe({ imageUrl, normPos, containerSize }) {
  if (!normPos || !containerSize.w) return null;
  const size = 112; const mag = 2.5;
  const left = clamp(normPos.x * containerSize.w - size / 2, 8, Math.max(8, containerSize.w - size - 8));
  const top = Math.max(8, normPos.y * containerSize.h - size - 72);
  const bg = imageUrl ? { backgroundImage: `url("${imageUrl}")`, backgroundSize: `${containerSize.w * mag}px ${containerSize.h * mag}px`, backgroundPosition: `${-(normPos.x * containerSize.w * mag - size / 2)}px ${-(normPos.y * containerSize.h * mag - size / 2)}px`, backgroundRepeat: 'no-repeat' } : {};
  return (
    <div data-testid="studio-magnifier-loupe" aria-hidden="true" style={{ position: 'absolute', left, top, width: size, height: size, borderRadius: '50%', border: '2px solid #18181B', boxShadow: '0 6px 18px rgba(0,0,0,0.28)', overflow: 'hidden', pointerEvents: 'none', zIndex: 20, backgroundColor: '#FCFBF8', ...bg }}>
      <svg viewBox="0 0 40 40" style={{ width: '100%', height: '100%' }}>
        <line x1="20" y1="8" x2="20" y2="32" stroke="#DC2626" strokeWidth="1.2" /><line x1="8" y1="20" x2="32" y2="20" stroke="#DC2626" strokeWidth="1.2" />
        <circle cx="20" cy="20" r="3.5" fill="none" stroke="#18181B" strokeWidth="1.2" />
      </svg>
    </div>
  );
}

// Drawn over a photo, so the ink stays navy in both themes: admin-dark.css turns #18181B white, which hid the lengths and pin numbers.
function CanvasOverlaySvg({ runs, pins, starterPoints, pendingStart, selectedId, frame, onSelectRun, onSelectPin, onStartDragCorner }) {
  return (
    <svg viewBox="0 0 400 400" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', overflow: 'visible' }}>
      {starterPoints.length >= 3 ? (
        <g data-testid="studio-starter-outline">
          <polygon points={starterPoints.map((p) => `${(p.x * 400).toFixed(1)},${(p.y * 400).toFixed(1)}`).join(' ')} fill="rgba(217,119,6,0.08)" stroke="#D97706" strokeWidth="2.5" strokeDasharray="8 6" />
          {starterPoints.map((p, idx) => <circle key={`st-${idx}`} cx={p.x * 400} cy={p.y * 400} r="8" fill="#FFFFFF" stroke="#D97706" strokeWidth="2.5" style={{ cursor: 'grab' }} onPointerDown={(e) => onStartDragCorner(idx, e)} />)}
        </g>
      ) : null}
      {runs.map((run) => {
        const meta = RUN_KINDS[run.kind] || RUN_KINDS.mesh_soft;
        const { feet } = effectiveRunFeet(run, frame);
        const ptsAttr = run.points.map((p) => `${(p.x * 400).toFixed(1)},${(p.y * 400).toFixed(1)}`).join(' ');
        const mid = runLabelAnchor(run.points); const active = selectedId === run.id;
        return (
          <g key={run.id} data-testid="studio-run-line" style={{ cursor: 'pointer' }} onPointerDown={(e) => { e.stopPropagation(); onSelectRun(run.id); }}>
            <polyline points={ptsAttr} fill="none" stroke="#FFFFFF" strokeWidth={active ? 14 : 11} strokeLinecap="round" strokeLinejoin="round" />
            <polyline points={ptsAttr} fill="none" stroke={meta.color} strokeWidth={active ? 9 : 6.5} strokeLinecap="round" strokeLinejoin="round" />
            <rect x={mid.x * 400 - 30} y={mid.y * 400 - 13} width="60" height="24" rx="6" fill="#FFFFFF" stroke={meta.color} strokeWidth="2" />
            <text x={mid.x * 400} y={mid.y * 400 + 4} textAnchor="middle" fontSize="14" fontWeight="700" fill="#04395E">{feet > 0 ? `${feet} ft` : 'Enter ft'}</text>
          </g>
        );
      })}
      {pendingStart ? <circle cx={pendingStart.x * 400} cy={pendingStart.y * 400} r="7" fill="#D97706" stroke="#FFFFFF" strokeWidth="2.5" /> : null}
      {pins.map((pin) => {
        const active = selectedId === pin.id;
        return (
          <g key={pin.id} data-testid="studio-pin-marker" style={{ cursor: 'pointer' }} onPointerDown={(e) => { e.stopPropagation(); onSelectPin(pin.id); }}>
            <circle cx={pin.x * 400} cy={pin.y * 400} r={active ? 17 : 14} fill={pin.category === 'advisory' ? '#52525B' : '#04395E'} stroke="#FFFFFF" strokeWidth="3" />
            <text x={pin.x * 400} y={pin.y * 400 + 5} textAnchor="middle" fontSize="14" fontWeight="700" fill="#FFFFFF">{pin.n}</text>
          </g>
        );
      })}
    </svg>
  );
}

function useCanvasGestures({ stageRef, activeTool, onPlacePoint, onMoveStarterCorner }) {
  const pointersRef = useRef(new Map()); const pinchStartRef = useRef(null); const panOriginRef = useRef(null); const didPinchRef = useRef(false);
  const [zoom, setZoom] = useState(1); const [pan, setPan] = useState({ x: 0, y: 0 });
  const [loupePos, setLoupePos] = useState(null); const [dragCornerIdx, setDragCornerIdx] = useState(null);
  const clientToNorm = (clientX, clientY) => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect || !rect.width || !rect.height || !Number.isFinite(clientX) || !Number.isFinite(clientY)) return null;
    const localX = (clientX - rect.left - rect.width / 2 - pan.x) / zoom + rect.width / 2;
    const localY = (clientY - rect.top - rect.height / 2 - pan.y) / zoom + rect.height / 2;
    return { x: clamp(localX / rect.width, 0, 1), y: clamp(localY / rect.height, 0, 1) };
  };
  const onStartDragCorner = (idx, e) => {
    e.stopPropagation(); pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    stageRef.current?.setPointerCapture?.(e.pointerId); setDragCornerIdx(idx);
    const norm = clientToNorm(e.clientX, e.clientY); if (norm) setLoupePos(norm);
  };
  const onPointerDown = (e) => {
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointersRef.current.size >= 2) { didPinchRef.current = true; const [a, b] = [...pointersRef.current.values()]; pinchStartRef.current = { dist: Math.hypot(b.x - a.x, b.y - a.y), zoom }; setLoupePos(null); return; }
    if (activeTool === 'pan') { panOriginRef.current = { x: e.clientX - pan.x, y: e.clientY - pan.y }; return; }
    const norm = clientToNorm(e.clientX, e.clientY); if (norm) setLoupePos(norm);
  };
  const onPointerMove = (e) => {
    if (!pointersRef.current.has(e.pointerId)) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointersRef.current.size === 2 && pinchStartRef.current) { const [a, b] = [...pointersRef.current.values()]; setZoom(clamp(Math.round(pinchStartRef.current.zoom * (Math.hypot(b.x - a.x, b.y - a.y) / Math.max(10, pinchStartRef.current.dist)) * 10) / 10, 1, 8)); return; }
    if (dragCornerIdx !== null) { const norm = clientToNorm(e.clientX, e.clientY); if (norm) { setLoupePos(norm); onMoveStarterCorner(dragCornerIdx, norm); } return; }
    if (activeTool === 'pan' && panOriginRef.current) { setPan({ x: e.clientX - panOriginRef.current.x, y: e.clientY - panOriginRef.current.y }); return; }
    if (loupePos) setLoupePos(clientToNorm(e.clientX, e.clientY));
  };
  const onPointerUp = (e) => {
    const wasSingle = pointersRef.current.size === 1; const wasPinch = didPinchRef.current; pointersRef.current.delete(e.pointerId);
    if (pointersRef.current.size < 2) pinchStartRef.current = null; if (pointersRef.current.size === 0) didPinchRef.current = false; panOriginRef.current = null;
    if (dragCornerIdx !== null) { setDragCornerIdx(null); setLoupePos(null); return; }
    if (!wasPinch && wasSingle && activeTool !== 'pan') { const norm = clientToNorm(e.clientX, e.clientY); if (norm) onPlacePoint(norm); }
    setLoupePos(null);
  };
  return { zoom, setZoom, pan, setPan, loupePos, onStartDragCorner, onPointerDown, onPointerMove, onPointerUp };
}

export default function StudioCanvas({ imageUrl, frame, runs, pins, starterPoints, activeTool, pendingStart, selectedId, onPlacePoint, onSelectRun, onSelectPin, onMoveStarterCorner }) {
  const stageRef = useRef(null);
  const g = useCanvasGestures({ stageRef, activeTool, onPlacePoint, onMoveStarterCorner });
  const rect = stageRef.current?.getBoundingClientRect() || { width: 0, height: 0 };
  return (
    <div className="relative flex-1 min-h-[260px] overflow-hidden bg-zinc-100 select-none" style={{ touchAction: 'none' }}>
      <div className="absolute right-2 top-2 z-10 flex items-center gap-1 rounded-sm border-hairline border-zinc-200 bg-white p-1 shadow-xs">
        {ZOOM_STEPS.map((step) => <button key={step} type="button" aria-pressed={g.zoom === step} onClick={() => { g.setZoom(step); if (step === 1) g.setPan({ x: 0, y: 0 }); }} className={cn('min-h-11 min-w-11 rounded-sm text-14 font-medium u-focus-ring', g.zoom === step ? 'waves-pill-selected' : 'waves-seg-btn')}>{step}x</button>)}
      </div>
      <div ref={stageRef} data-testid="studio-canvas-stage" onPointerDown={g.onPointerDown} onPointerMove={g.onPointerMove} onPointerUp={g.onPointerUp} onPointerCancel={g.onPointerUp} className="relative mx-auto h-full max-w-[680px] aspect-square overflow-hidden bg-[#FCFBF8]">
        <div style={{ position: 'absolute', inset: 0, transform: `translate(${g.pan.x}px, ${g.pan.y}px) scale(${g.zoom})`, transformOrigin: 'center center' }}>
          {imageUrl ? <img src={imageUrl} alt="Property aerial for exclusion studio" draggable={false} className="absolute inset-0 w-full h-full object-cover pointer-events-none" /> : <div className="absolute inset-0" style={{ backgroundImage: 'linear-gradient(#e4e4e7 1px, transparent 1px), linear-gradient(90deg, #e4e4e7 1px, transparent 1px)', backgroundSize: '32px 32px' }} />}
          <CanvasOverlaySvg runs={runs} pins={pins} starterPoints={starterPoints} pendingStart={pendingStart} selectedId={selectedId} frame={frame} onSelectRun={onSelectRun} onSelectPin={onSelectPin} onStartDragCorner={g.onStartDragCorner} />
        </div>
        <Loupe imageUrl={imageUrl} normPos={g.loupePos} containerSize={{ w: rect.width, h: rect.height }} />
      </div>
    </div>
  );
}
