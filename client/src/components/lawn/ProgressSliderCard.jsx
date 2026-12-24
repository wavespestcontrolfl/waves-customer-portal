import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { formatFrameMeta, resolveProgressionSelection } from '../../lib/lawn-slider';
import LawnSliderControls from './LawnSliderControls';
import { COLORS, FONTS } from '../../theme-brand';
import { CUSTOMER_SURFACE } from '../../theme-customer';

// The photo slider at the top of the live lawn and tree & shrub reports and on the portal's lawn card (owner
// 2026-12-22). The server picks the photos (server/services/progress-slider.js). No score is shown.
const TEXT = 'var(--text, #04395E)';
const MUTED = 'var(--muted, #3F4A65)';
const { border: BORDER } = CUSTOMER_SURFACE;
const FRAME = { position: 'relative', width: '100%', aspectRatio: '4 / 3', minHeight: 240, maxHeight: 420, borderRadius: 12, overflow: 'hidden', border: `1px solid ${BORDER}`, boxSizing: 'border-box' };
const FILL = { position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' };
const PILL = { position: 'absolute', bottom: 10, left: '50%', transform: 'translateX(-50%)', zIndex: 5, background: 'rgba(4,57,94,0.84)', color: '#fff', borderRadius: 999, padding: '4px 12px', fontSize: 14, fontWeight: 600, lineHeight: 1.2, whiteSpace: 'nowrap', pointerEvents: 'none' };

function CornerDate({ text, side }) {
  return (
    <div style={{
      position: 'absolute', top: 10, [side]: 10, zIndex: 3, boxSizing: 'border-box',
      background: 'rgba(0,0,0,0.56)', color: '#fff', borderRadius: 6, padding: '3px 8px',
      fontSize: 14, fontWeight: 600, lineHeight: 1.25, maxWidth: 'calc(50% - 18px)', whiteSpace: 'nowrap',
    }}>{text}</div>
  );
}

// Transient browser print lifecycle: switches synchronously on beforeprint so
// the printed snapshot uses untouched originals, then restores the slider on afterprint.
function useBrowserPrint() {
  const [printing, setPrinting] = useState(false);
  useEffect(() => {
    const onBefore = () => flushSync(() => setPrinting(true));
    const onAfter = () => setPrinting(false);
    const mql = window.matchMedia?.('print');
    const onMedia = (e) => setPrinting(Boolean(e.matches));
    window.addEventListener('beforeprint', onBefore);
    window.addEventListener('afterprint', onAfter);
    mql?.addEventListener?.('change', onMedia);
    return () => {
      window.removeEventListener('beforeprint', onBefore);
      window.removeEventListener('afterprint', onAfter);
      mql?.removeEventListener?.('change', onMedia);
    };
  }, []);
  return printing;
}

const clampPct = (value) => Math.max(0, Math.min(100, value));
const KEY_MOVES = { ArrowLeft: (p) => p - 5, ArrowRight: (p) => p + 5, Home: () => 0, End: () => 100 };

// The divider's place (0 to 100) and the handlers that move it. Pointer moves are throttled to one update a frame:
// one per event read as lag on phones (owner 2026-07-28).
function useDivider() {
  const ref = useRef(null);
  const [pos, setPos] = useState(50);
  const [moved, setMoved] = useState(false);
  const drag = useRef({ on: false, next: 50, raf: 0 });
  useEffect(() => () => cancelAnimationFrame(drag.current.raf), []);

  const moveTo = (clientX) => {
    const rect = ref.current?.getBoundingClientRect();
    if (!rect?.width) return;
    const state = drag.current;
    state.next = clampPct(((clientX - rect.left) / rect.width) * 100);
    if (!state.raf) state.raf = requestAnimationFrame(() => { state.raf = 0; setPos(state.next); });
  };
  const stop = () => { drag.current.on = false; };
  return {
    ref,
    pos,
    moved,
    handlers: {
      onPointerDown: (e) => {
        drag.current.on = true;
        setMoved(true);
        try { ref.current.setPointerCapture(e.pointerId); } catch { /* capture is a nicety */ }
        moveTo(e.clientX);
      },
      onPointerMove: (e) => { if (drag.current.on) moveTo(e.clientX); },
      onPointerUp: stop,
      onPointerCancel: stop,
      onPointerLeave: stop,
      onKeyDown: (e) => {
        const move = KEY_MOVES[e.key];
        if (!move) return;
        e.preventDefault();
        setMoved(true);
        setPos((p) => clampPct(move(p)));
      },
    },
  };
}

function Divider({ pos }) {
  return (
    <>
      <div style={{ position: 'absolute', top: 0, bottom: 0, left: `${pos}%`, width: 2, background: '#fff', boxShadow: '0 0 4px rgba(0,0,0,0.5)', zIndex: 4 }} />
      <div
        data-testid="progress-slider-handle"
        aria-hidden="true"
        style={{
          position: 'absolute', top: '50%', left: `${pos}%`, transform: 'translate(-50%,-50%)', zIndex: 5,
          minWidth: 44, height: 44, padding: '0 10px', borderRadius: 999,
          background: '#fff', border: `2px solid ${COLORS.glassNavy}`, boxShadow: '0 2px 10px rgba(4,57,94,0.34)',
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6,
          color: COLORS.glassNavy, fontSize: 16, fontWeight: 700, pointerEvents: 'none',
        }}
      >
        <span>‹</span>
        <span style={{ width: 2, height: 14, borderRadius: 1, background: 'rgba(4,57,94,0.3)' }} />
        <span>›</span>
      </div>
    </>
  );
}

function DragPair({ view }) {
  const { ref, pos, moved, handlers } = useDivider();
  return (
    <div
      ref={ref}
      role="slider"
      tabIndex={0}
      aria-label={`Photo comparison divider, ${view.before.label} and ${view.after.label}`}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(pos)}
      {...handlers}
      /* touchAction pan-y (not none): keeps vertical page scroll on phones */
      style={{ ...FRAME, cursor: 'ew-resize', touchAction: 'pan-y', userSelect: 'none', WebkitUserSelect: 'none' }}
    >
      <img src={view.afterSrc} alt={view.after.label} draggable={false} style={FILL} />
      <img src={view.beforeSrc} alt={view.before.label} draggable={false} style={{ ...FILL, clipPath: `inset(0 ${100 - pos}% 0 0)` }} />
      <CornerDate text={view.before.label} side="left" />
      <CornerDate text={view.after.label} side="right" />
      <Divider pos={pos} />
      {moved ? null : <div data-testid="progress-slider-hint" aria-hidden="true" style={PILL}>Drag to compare</div>}
    </div>
  );
}

function PrintPair({ view }) {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
      {[view.before, view.after].map((frame) => (
        <figure key={frame.date} style={{ margin: 0 }}>
          <img src={frame.originalUrl} alt={frame.label} style={{ width: '100%', height: 180, objectFit: 'cover', borderRadius: 10, border: `1px solid ${BORDER}`, display: 'block' }} />
          <figcaption style={{ fontSize: 14, color: MUTED, marginTop: 6 }}>{frame.label}</figcaption>
        </figure>
      ))}
    </div>
  );
}

function PhotoTimes({ view }) {
  if (![view.before, view.after].some((frame) => frame.timeEt || frame.lightLabel)) return null;
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 6, marginTop: 8, fontSize: 14, color: MUTED }}>
      <span>{formatFrameMeta(view.before, true)}</span>
      <span>{formatFrameMeta(view.after, true)}</span>
    </div>
  );
}

function Comparison({ frames }) {
  const print = useBrowserPrint();
  const [beforeIdx, setBeforeIdx] = useState(null);
  const [showLightMatched, setShowLightMatched] = useState(true);
  const view = resolveProgressionSelection(frames, { selectedBeforeIdx: beforeIdx, showLightMatched, print });
  if (print) return <PrintPair view={view} />;
  return (
    <>
      <LawnSliderControls priors={view.priors} activeIdx={view.activeIdx} onSelectIdx={setBeforeIdx} />
      <DragPair view={view} />
      <PhotoTimes view={view} />
      {view.hasLightMatch ? (
        <button
          type="button"
          onClick={() => setShowLightMatched((v) => !v)}
          style={{ minHeight: 44, marginTop: 8, padding: '4px 14px', borderRadius: 999, border: `1px solid ${BORDER}`, background: '#fff', color: COLORS.glassNavy, fontSize: 14, fontWeight: 600, cursor: 'pointer' }}
        >
          {showLightMatched ? 'View original' : 'Light-matched'}
        </button>
      ) : null}
    </>
  );
}

function StartingPoint({ frame }) {
  return (
    <div style={FRAME}>
      <img src={frame.originalUrl} alt={`Your starting point, ${frame.label}`} style={FILL} />
      <CornerDate text={frame.label} side="left" />
      <div style={PILL}>Your starting point</div>
    </div>
  );
}

// embedded: inside a card that already exists (the portal's lawn card).
export default function ProgressSliderCard({ slider, embedded = false }) {
  const frames = slider?.frames || [];
  if (!frames.length) return null;
  const pair = frames.length > 1;
  const cardProps = embedded ? { style: { marginTop: 18 } } : {
    'data-glass': 'card',
    style: { background: COLORS.white, border: `1px solid ${BORDER}`, borderRadius: 16, padding: 24 },
  };
  return (
    <section data-testid="progress-slider" aria-label="Your progress" {...cardProps}>
      <h2 style={{ fontFamily: FONTS.serif, fontSize: 21, fontWeight: 500, lineHeight: 1.2, color: TEXT, margin: 0 }}>Your progress</h2>
      <div style={{ fontSize: 14, color: MUTED, margin: '3px 0 14px' }}>
        {pair ? `Drag the slider to compare your ${slider.subject} across visits.` : 'Your before-and-after starts next visit.'}
      </div>
      {pair ? <Comparison frames={frames} /> : <StartingPoint frame={frames[0]} />}
      {slider.note ? (
        <p style={{ margin: '12px 0 0', padding: '10px 14px', background: COLORS.sand, border: `1px solid ${BORDER}`, borderRadius: 8, fontSize: 16, color: TEXT, lineHeight: 1.5 }}>{slider.note}</p>
      ) : null}
    </section>
  );
}
