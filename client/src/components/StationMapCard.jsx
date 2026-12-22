import { useEffect, useRef, useState } from 'react';
import { COLORS as B } from '../theme-brand';
import { resolveApiAssetUrl } from '../utils/apiAssetUrl';

// Bait station map (station-map-v1) — numbered station pins over the live
// satellite image. Extracted verbatim from ReportViewPage so the customer
// report and the My Plan service rows render the identical map from the
// identical data contract. Two variants:
//   'report' (default) — per-visit card on the live service report; colors
//     reflect THAT visit's per-station checks. Markup/copy unchanged from
//     the ratified report wording (report page CSS vars + sr-section).
//   'plan' — current-state embed inside a My Plan service row; colors
//     reflect each station's most recent check. Portal inline colors (the
//     row provides the card chrome) and current-state copy.
// Copy rule (both variants): this card states NUMBERS only;
// activity/consumption claims (including the zero state) belong to the
// typed report's ratified wording. Rodent copy follows the owner wording
// rules: exterior bait consumption language, never anything implying
// interior infestation.
export const STATION_CARD_PROGRAM_META = {
  termite: {
    title: 'Bait station map',
    intro: 'Numbered pins show where your termite bait stations sit around the home. Colors reflect this visit.',
    ariaLabel: 'Termite bait station locations marked on a satellite view of the property',
    activityLegend: 'Termite activity observed',
    activitySummary: 'with termite activity',
  },
  rodent: {
    title: 'Rodent bait station map',
    intro: 'Numbered pins show where the exterior rodent bait stations sit around the home. Colors reflect this visit.',
    ariaLabel: 'Exterior rodent bait station locations marked on a satellite view of the property',
    activityLegend: 'Bait consumption observed',
    activitySummary: 'with bait consumption',
  },
  // Trapping copy states factual capture/removal counts only — never
  // absence or elimination claims (BANNED_CUSTOMER_COPY), and no
  // exterior-pressure phrasing (that rule is scoped to bait stations;
  // traps legitimately sit interior too).
  trapping: {
    title: 'Rodent trap map',
    intro: 'Numbered pins show where the traps in your rodent program are placed. Colors reflect this visit.',
    ariaLabel: 'Rodent trap locations marked on a satellite view of the property',
    activityLegend: 'Capture recorded',
    activitySummary: 'with captures recorded',
  },
};
const STATION_STATUS_META = {
  ok: { color: '#10B981', label: 'Checked — no activity' },
  activity: { color: '#DC2626', label: 'Termite activity observed' },
  serviced: { color: '#F59E0B', label: 'Serviced this visit' },
  inaccessible: { color: '#9CA3AF', label: 'Not accessible this visit' },
};
const STATION_ON_FILE_META = { color: '#64748B', label: 'On file (not checked this visit)' };
// Current-state variant labels: the plan embed aggregates the LATEST check
// per station, so "this visit" framing would be wrong there — a station
// serviced weeks ago must not read as serviced on the current visit
// (codex P3). 'ok'/'activity' labels are already visit-neutral.
const PLAN_ON_FILE_META = { color: '#64748B', label: 'On file (not yet checked)' };
const PLAN_STATUS_LABELS = {
  serviced: 'Serviced at last check',
  inaccessible: 'Not accessible at last check',
};
const PLAN_INTRO_SUFFIX = 'Colors reflect the most recent check.';

// Termite pins render in the customer-surface brand palette (owner
// 2026-08-29): numbered waves-navy pins with white text; serviced keeps a
// gold ring so the legend still distinguishes it. Activity stays red — map
// precedence is activity > inaccessible > serviced > normal (the customer
// cares more that activity occurred than that we touched the station).
// Rodent/trapping programs keep the original palette.
const TERMITE_STATUS_COLORS = {
  ok: { color: '#04395E' },
  serviced: { color: '#04395E', ringColor: '#FFD700' },
};

function stationStatusMeta(status, programMeta, plan = false, initialSetup = false) {
  let base = STATION_STATUS_META[status] || STATION_ON_FILE_META;
  if (programMeta === STATION_CARD_PROGRAM_META.termite && TERMITE_STATUS_COLORS[status]) {
    base = { ...base, ...TERMITE_STATUS_COLORS[status] };
  }
  if (plan && PLAN_STATUS_LABELS[status]) return { ...base, label: PLAN_STATUS_LABELS[status] };
  if (status === 'activity') return { ...base, label: programMeta.activityLegend };
  if (status === 'ok' && programMeta === STATION_CARD_PROGRAM_META.rodent) {
    return { ...base, label: 'Checked — no consumption' };
  }
  if (status === 'ok' && programMeta === STATION_CARD_PROGRAM_META.trapping) {
    // On a declared trap SETUP the pins went out on this visit — "Checked —
    // no capture" would claim a check that never happened, and contradict
    // the same report's "Traps set" finding (codex P1 on #3159).
    return { ...base, label: initialSetup ? 'Set this visit' : 'Checked — no capture' };
  }
  return base;
}

function stationSummaryLine(summary, programMeta, initialSetup = false, countVerified = true) {
  if (!summary || !summary.total) return null;
  // On a declared setup whose count the report disputes, the pin LABELS stay
  // setup-correct but this line says nothing — it is the only place the map
  // restates the number, and restating a number that disagrees with the
  // typed finding is the contradiction being avoided (codex P2 round 9).
  if (initialSetup && !countVerified) return null;
  const parts = [];
  // Same rule as the pin label: traps placed today were SET, not inspected.
  // Counts the ACCESSIBLE pins, not every pin — `checked` excludes
  // inaccessible ones, which is the same exclusion the closeout's
  // traps_checked autofill applies. Using `total` here made the map say
  // "8 traps set this visit · 1 not accessible" beside a typed
  // "Traps set: 7" (codex P2 on #3159).
  if (initialSetup) {
    const set = summary.checked;
    parts.push(`${set} trap${set === 1 ? '' : 's'} set this visit`);
  } else if (summary.checked > 0) {
    parts.push(`${summary.checked} of ${summary.total} station${summary.total === 1 ? '' : 's'} inspected`);
  } else {
    parts.push(`${summary.total} station${summary.total === 1 ? '' : 's'} on file`);
  }
  if (summary.activity > 0) parts.push(`${summary.activity} ${programMeta.activitySummary}`);
  if (summary.serviced > 0) parts.push(`${summary.serviced} serviced`);
  if (summary.inaccessible > 0) parts.push(`${summary.inaccessible} not accessible`);
  return parts.join(' · ');
}

// ---------------------------------------------------------------------------
// Trap-pin rendering (rodent trapping programs, GATE_RODENT_REPORT_REFRESH).
// Numbered pins draw as top-down snap traps so the map reads as what it is —
// trap placements, not abstract dots (owner ask 2026-07-27). States mirror
// the legend: armed bar open = checked/no capture, bar sprung over a rat
// silhouette = capture recorded. A purely decorative rat scurries to a trap
// every few seconds and the trap fires — live report views only, and every
// animation (including the rat itself) is disabled under
// prefers-reduced-motion. PDF/static renders never mount this card.
// ---------------------------------------------------------------------------

// Small top-down rat silhouette, drawn facing +x, ~22 units long.
function RatGlyph({ fill = '#334155', opacity = 1 }) {
  return (
    <g aria-hidden="true" opacity={opacity}>
      {/* tail */}
      <path d="M -8 0 C -14 2, -16 -3, -21 -1" fill="none" stroke={fill} strokeWidth={1.4} strokeLinecap="round" />
      {/* body */}
      <ellipse cx={0} cy={0} rx={8} ry={4} fill={fill} />
      {/* head + ears */}
      <circle cx={8.5} cy={0} r={3} fill={fill} />
      <circle cx={7} cy={-3} r={1.4} fill={fill} />
      <circle cx={7} cy={3} r={1.4} fill={fill} />
      {/* nose */}
      <path d="M 11 0 L 13 0" stroke={fill} strokeWidth={1.2} strokeLinecap="round" />
    </g>
  );
}

// One snap-trap pin, centered on the station point. `sprung` lays the kill
// bar over the base (with the caught-rat silhouette when `caught`); armed
// traps hold the bar swung open past the hinge. `firing` re-fires the bar
// and pops a brief flash ring (the ambient-rat cycle).
function TrapPin({ station, meta, index, sprung, caught, firing, animate }) {
  const snapped = sprung || firing;
  return (
    <g
      className={animate ? 'trap-pin trap-pin-pop' : 'trap-pin'}
      style={animate ? { '--trap-i': index } : undefined}
    >
      {/* wooden base */}
      <rect x={-14} y={-9} width={28} height={18} rx={3} fill="#B45309" stroke="#7C2D12" strokeWidth={1.2} />
      <rect x={-14} y={-9} width={28} height={18} rx={3} fill="none" stroke="#FDE68A" strokeWidth={0.6} opacity={0.5} />
      {/* caught rat renders under the sprung bar */}
      {caught && (
        <g transform="translate(0.5, 1)">
          <RatGlyph fill="#1F2937" />
        </g>
      )}
      {/* trigger pedal (hidden once the trap is sprung over it) */}
      {!snapped && <rect x={-3} y={1} width={6} height={5} rx={1.2} fill="#EAB308" stroke="#A16207" strokeWidth={0.8} />}
      {/* spring coils at the hinge */}
      <circle cx={-6.5} cy={-6.5} r={1.6} fill="none" stroke="#64748B" strokeWidth={1.1} />
      <circle cx={6.5} cy={-6.5} r={1.6} fill="none" stroke="#64748B" strokeWidth={1.1} />
      {/* kill bar — hinge at y=-7; drawn in sprung position, armed = scaleY(-1) */}
      <g transform="translate(0,-7)">
        <g className={`trap-bar${snapped ? ' trap-bar-snapped' : ''}`}>
          {/* white underlay keeps the bar readable over dark roofs/canopy */}
          <path
            d="M -10 0 L -10 12 M 10 0 L 10 12 M -10 12 L 10 12"
            fill="none"
            stroke="#fff"
            strokeWidth={4.2}
            strokeLinecap="round"
            strokeLinejoin="round"
            opacity={0.85}
          />
          <path
            d="M -10 0 L -10 12 M 10 0 L 10 12 M -10 12 L 10 12"
            fill="none"
            stroke="#64748B"
            strokeWidth={2.2}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </g>
      </g>
      {/* snap flash ring — remounts (fresh animation) on each firing */}
      {firing && animate && <circle className="trap-flash" cx={0} cy={0} r={6} fill="none" stroke="#F87171" strokeWidth={2} />}
      {/* number badge — the pin number stays the map's index into the legend */}
      <g transform="translate(13,-13)">
        <circle r={8.5} fill={meta.color} stroke="#fff" strokeWidth={2} />
        <text y={4} textAnchor="middle" fontSize={11} fontWeight={700} fill="#fff">{station.number}</text>
      </g>
    </g>
  );
}

// Decorative rat that scurries from the nearest map edge to the target trap.
// Two-step transform (place at the edge, then transition to the trap) so CSS
// animates the run; the parent clears it after the trap fires.
function ScurryingRat({ from, to }) {
  const ref = useRef(null);
  useEffect(() => {
    const node = ref.current;
    if (!node) return undefined;
    node.style.transition = 'none';
    node.style.transform = `translate(${from.x}px, ${from.y}px) ${from.flip ? 'scale(-1,1)' : ''}`;
    const raf = requestAnimationFrame(() => requestAnimationFrame(() => {
      node.style.transition = 'transform 2.3s cubic-bezier(0.45, 0.05, 0.6, 0.95)';
      node.style.transform = `translate(${to.x}px, ${to.y}px) ${from.flip ? 'scale(-1,1)' : ''}`;
    }));
    return () => cancelAnimationFrame(raf);
  }, [from.x, from.y, from.flip, to.x, to.y]);
  return (
    <g ref={ref} className="trap-rat" aria-hidden="true">
      <RatGlyph fill="#475569" />
    </g>
  );
}

// Bait-station pins drawn as the station the customer sees in the yard, from
// above (owner 2026-12-22): the green in-ground termite cap (Trelona ATBS) and
// the black tamper-resistant rodent box (PROTECTA EVO Express). No product name
// is shown: the registry does not record which model is at a station.
function TermiteStationGlyph() {
  return (
    <g aria-hidden="true">
      <circle r={13} fill="#1F6B4A" stroke="#fff" strokeWidth={2} />
      <circle r={8.5} fill="#2A7F59" stroke="#124A32" strokeWidth={1.2} />
      {[90, 210, 330].map((angle) => (
        <rect key={angle} x={9} y={-2} width={3.4} height={4} rx={0.8} fill="#124A32" transform={`rotate(${angle})`} />
      ))}
      <path d="M -5.5 -4 A 7 7 0 0 1 2 -6.6" fill="none" stroke="#8FCDB0" strokeWidth={1.2} strokeLinecap="round" />
    </g>
  );
}

function RodentStationGlyph() {
  return (
    <g aria-hidden="true">
      <path d="M -13 -10 H 13 Q 15.5 -10 15 -7.5 L 13.5 8 Q 13.2 10.5 10.5 10.5 H -10.5 Q -13.2 10.5 -13.5 8 L -15 -7.5 Q -15.5 -10 -13 -10 Z" fill="#23272D" stroke="#fff" strokeWidth={2} />
      {/* raised lid */}
      <path d="M -10.5 -6.5 H 10.5 L 9.3 6.5 H -9.3 Z" fill="#3A4048" stroke="#111418" strokeWidth={1} strokeLinejoin="round" />
      <path d="M -9 -4.6 H 9" stroke="#7B838D" strokeWidth={1} strokeLinecap="round" />
      {/* entry holes at the two front corners, lock at the back */}
      <path d="M -13.9 2.5 L -13.4 7.5 M 13.9 2.5 L 13.4 7.5" stroke="#05070A" strokeWidth={2.6} strokeLinecap="round" />
      <rect x={-2} y={-9.3} width={4} height={2} rx={0.8} fill="#7B838D" />
    </g>
  );
}

const STATION_GLYPHS = { termite: TermiteStationGlyph, rodent: RodentStationGlyph };

function StationPinArt({ program, station, meta, cx, cy }) {
  const Glyph = STATION_GLYPHS[program];
  if (!Glyph) {
    return (
      <>
        <circle cx={cx} cy={cy} r={12} fill={meta.color} stroke={meta.ringColor || '#fff'} strokeWidth={2.5} />
        <text x={cx} y={cy + 4} textAnchor="middle" fontSize={12} fontWeight={700} fill="#fff">{station.number}</text>
      </>
    );
  }
  return (
    <g transform={`translate(${cx}, ${cy})`}>
      <Glyph />
      <g transform="translate(11,-11)">
        <circle r={10.5} fill={meta.color} stroke={meta.ringColor || '#fff'} strokeWidth={2} />
        <text y={5} textAnchor="middle" fontSize={14} fontWeight={700} fill="#fff">{station.number}</text>
      </g>
    </g>
  );
}

// The intro, with a picture of the station large enough to recognize in the yard.
function StationMapIntro({ intro, program, plan, mutedColor }) {
  const Glyph = STATION_GLYPHS[program];
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 12, margin: '0 0 12px' }}>
      {Glyph && (
        <svg data-testid="station-picture" viewBox="-17 -15 34 30" width={64} height={56} aria-hidden="true" style={{ flexShrink: 0 }}>
          <Glyph />
        </svg>
      )}
      <p style={{ fontSize: plan ? 14 : 15, color: mutedColor, lineHeight: 1.5, margin: 0 }}>{intro}</p>
    </div>
  );
}

function prefersReducedMotion() {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

// Only ARMED traps (checked, no capture) may star in the ambient cycle — a
// rat running to an inaccessible, unchecked, or already-sprung pin would
// visually contradict that trap's persisted legend status (codex P2 #3004).
export function eligibleTrapIndices(stations = []) {
  return stations
    .map((station, index) => (station.status === 'ok' ? index : -1))
    .filter((index) => index >= 0);
}

// Cycles the ambient rat: pick the next armed trap round-robin, run the rat
// to it (~2.3s), fire the trap, clear. Returns null when idle/disabled.
function useAmbientRatCycle(enabled, eligibleIndices) {
  const [run, setRun] = useState(null); // { stationIdx, phase: 'run' | 'snap' }
  const eligibleKey = eligibleIndices.join(',');
  useEffect(() => {
    if (!enabled || !eligibleIndices.length || prefersReducedMotion()) return undefined;
    let cursor = 0;
    const timers = new Set();
    const later = (fn, ms) => {
      const t = setTimeout(() => { timers.delete(t); fn(); }, ms);
      timers.add(t);
    };
    const cycle = () => {
      const stationIdx = eligibleIndices[cursor % eligibleIndices.length];
      cursor += 1;
      setRun({ stationIdx, phase: 'run' });
      later(() => setRun({ stationIdx, phase: 'snap' }), 2300);
      later(() => setRun(null), 3400);
    };
    later(cycle, 1600);
    const interval = setInterval(cycle, 10000);
    return () => {
      clearInterval(interval);
      timers.forEach(clearTimeout);
    };
    // eligibleKey is the value identity of eligibleIndices (a fresh array
    // each render) — depending on the array itself would re-arm every render.
  }, [enabled, eligibleKey]);
  return run;
}

// Bait-station pin animation (termite program; always on for live views): the
// numbered circle pins pop in staggered, and any pin with recorded termite
// activity carries a slow pulsing halo so the red state reads at a glance
// (owner ask 2026-08-15 — the bait animation is the termite report's map
// treatment; the spray trace never renders on bait lanes). Live report views
// only; disabled wholesale under prefers-reduced-motion.
const STATION_PIN_STYLES = `
  .station-pin { transform-box: fill-box; transform-origin: center; }
  .station-pin-pop { animation: station-pop 0.45s cubic-bezier(0.2, 1.4, 0.4, 1) backwards; animation-delay: calc(var(--pin-i, 0) * 0.1s); }
  @keyframes station-pop { from { transform: scale(0); } to { transform: scale(1); } }
  .station-pulse { animation: station-pulse 2.2s ease-out infinite; animation-delay: calc(var(--pin-i, 0) * 0.1s + 0.45s); }
  /* Ring launches at the pin edge and travels to ~3x the pin radius while
     fading — widened from 24px/2px stroke after the original halo proved
     too subtle to notice on the live report (owner 2026-08-29). */
  @keyframes station-pulse { 0% { r: 12px; opacity: 0.9; } 80% { r: 34px; opacity: 0; } 100% { r: 34px; opacity: 0; } }
  @media (prefers-reduced-motion: reduce) {
    .station-pin-pop, .station-pulse { animation: none; }
    .station-pulse { display: none; }
  }
  @media print {
    /* a Print invoked before the stagger finished would freeze undelayed
       pins at the animation's backwards fill (scale(0)) and omit them from
       the printed record — force every pin to its final visible transform
       (codex r62 #3420) */
    .station-pin-pop { animation: none; transform: scale(1); }
    .station-pulse { display: none; }
  }
`;

const TRAP_PIN_STYLES = `
  .trap-pin { transform-box: fill-box; transform-origin: center; }
  .trap-pin-pop { animation: trap-pop 0.45s cubic-bezier(0.2, 1.4, 0.4, 1) backwards; animation-delay: calc(var(--trap-i, 0) * 0.1s); }
  @keyframes trap-pop { from { transform: scale(0); } to { transform: scale(1); } }
  .trap-bar { transform: scaleY(-1); transition: transform 0.9s ease; }
  .trap-bar-snapped { transform: scaleY(1); transition: transform 0.09s cubic-bezier(0.9, 0, 1, 1); }
  .trap-flash { animation: trap-flash 0.55s ease-out forwards; }
  @keyframes trap-flash { from { r: 6; opacity: 0.9; } to { r: 22; opacity: 0; } }
  .trap-rat { animation: rat-scurry 0.22s linear infinite; }
  @keyframes rat-scurry { 0%, 100% { opacity: 1; } 50% { opacity: 0.88; } }
  .trap-rat-gone { opacity: 0; transition: opacity 0.25s ease-out; }
  @media (prefers-reduced-motion: reduce) {
    .trap-pin-pop, .trap-flash, .trap-rat { animation: none; }
    .trap-bar, .trap-bar-snapped { transition: none; }
    .trap-rat { display: none; }
  }
`;

const STATION_INTERACTIVE_STYLES = `
  .station-pin-btn:focus { outline: none; }
  .station-pin-focus-ring { opacity: 0; pointer-events: none; }
  .station-pin-btn:focus-visible .station-pin-focus-ring { opacity: 1; }
  @media print {
    .station-pin-detail, .station-pin-ring-selected, .station-pin-focus-ring { display: none !important; }
  }
`;

function stationPinKey(station, index) {
  return station?.id != null ? String(station.id) : `${station?.number ?? 's'}-${index}`;
}

function StationPinDetailPill({ pinNoun, station, meta, plan, lineColor, onClose }) {
  return (
    <div
      className="station-pin-detail"
      data-testid="station-pin-detail"
      role="status"
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
        marginTop: 10,
        padding: '10px 12px',
        borderRadius: 10,
        background: plan ? '#F8FAFC' : 'rgba(233, 243, 250, 0.72)',
        border: `1px solid ${lineColor}`,
        fontSize: 14,
        lineHeight: 1.4,
        color: B.glassNavy,
      }}
    >
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
        <span
          aria-hidden="true"
          style={{
            width: 11,
            height: 11,
            borderRadius: '50%',
            background: meta.color,
            flexShrink: 0,
            boxShadow: meta.ringColor ? `0 0 0 2px ${meta.ringColor}` : 'none',
          }}
        />
        <span style={{ overflowWrap: 'anywhere' }}>
          <strong>{`${pinNoun} #${station.number}`}</strong>
          {station.label ? ` — ${station.label}` : ''}
          {` · ${meta.label}`}
        </span>
      </span>
      <button
        type="button"
        aria-label="Close pin details"
        onClick={onClose}
        style={{
          minWidth: 34,
          minHeight: 34,
          borderRadius: 999,
          border: `1px solid ${lineColor}`,
          background: '#FFFFFF',
          color: B.glassNavy,
          fontSize: 16,
          lineHeight: 1,
          cursor: 'pointer',
          flexShrink: 0,
        }}
      >
        ×
      </button>
    </div>
  );
}

function resolveStationMeta(status, programMeta, plan, initialSetup, onFileMeta) {
  return STATION_STATUS_META[status]
    ? stationStatusMeta(status, programMeta, plan, initialSetup)
    : onFileMeta;
}

function buildStationLegend(stations, programMeta, plan, initialSetup, onFileMeta) {
  const keys = [];
  stations.forEach((station) => {
    const key = STATION_STATUS_META[station.status] ? station.status : 'on_file';
    if (!keys.includes(key)) keys.push(key);
  });
  return keys.map((key) => (key === 'on_file'
    ? { key, ...onFileMeta }
    : { key, ...stationStatusMeta(key, programMeta, plan, initialSetup) }));
}

function StationPinMarker({
  station, index, width, height, meta, pinKey, pinNoun, isSelected,
  useTrapPins, useStationPinAnim, animate, ratRun, onToggle, onKeyDown, program,
}) {
  const cx = station.cx * width;
  const cy = station.cy * height;
  const pinLabel = `${pinNoun} ${station.number}${station.label ? ` — ${station.label}` : ''}: ${meta.label}`;
  const commonProps = {
    className: useTrapPins || !useStationPinAnim ? 'station-pin-btn' : 'station-pin station-pin-pop station-pin-btn',
    role: 'button',
    tabIndex: 0,
    'aria-pressed': isSelected,
    'aria-label': pinLabel,
    style: { cursor: 'pointer', ...(!useTrapPins && useStationPinAnim ? { '--pin-i': index } : {}) },
    onClick: (e) => { e.stopPropagation(); onToggle(pinKey); },
    onKeyDown: (e) => onKeyDown(e, pinKey),
  };
  if (useTrapPins) {
    const caught = station.status === 'activity';
    const firing = !!(ratRun && ratRun.phase === 'snap' && ratRun.stationIdx === index);
    return (
      <g transform={`translate(${cx}, ${cy})`} {...commonProps}>
        <title>{pinLabel}</title>
        <circle cx={0} cy={0} r={24} fill="transparent" />
        <circle className="station-pin-focus-ring" cx={0} cy={0} r={24} fill="none" stroke={B.glassNavy} strokeWidth={2.5} strokeDasharray="4 3" />
        {isSelected && <circle className="station-pin-ring-selected" cx={0} cy={0} r={22} fill="none" stroke={B.glassNavy} strokeWidth={3} />}
        <TrapPin station={station} meta={meta} index={index} sprung={caught} caught={caught} firing={firing} animate={animate} />
      </g>
    );
  }
  return (
    <g {...commonProps}>
      <title>{pinLabel}</title>
      <circle cx={cx} cy={cy} r={22} fill="transparent" />
      <circle className="station-pin-focus-ring" cx={cx} cy={cy} r={19} fill="none" stroke={B.glassNavy} strokeWidth={2.5} strokeDasharray="4 3" />
      {isSelected && <circle className="station-pin-ring-selected" cx={cx} cy={cy} r={17} fill="none" stroke={B.glassNavy} strokeWidth={3} />}
      {useStationPinAnim && station.status === 'activity' && (
        <circle className="station-pulse" cx={cx} cy={cy} r={12} fill="none" stroke={meta.color} strokeWidth={3.5} aria-hidden="true" />
      )}
      <StationPinArt program={program} station={station} meta={meta} cx={cx} cy={cy} />
    </g>
  );
}

function ScurryingRatOverlay({ target, width, height }) {
  if (!target) return null;
  const tx = target.cx * width;
  const ty = target.cy * height;
  const fromLeft = tx < width / 2;
  return (
    <ScurryingRat
      from={{ x: fromLeft ? -30 : width + 30, y: ty + 6, flip: !fromLeft }}
      to={{ x: tx + (fromLeft ? -16 : 16), y: ty + 6 }}
    />
  );
}

function StationMapLegend({ legend, mutedColor }) {
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 16px', marginTop: 10 }}>
      {legend.map((entry) => (
        <span key={entry.key} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 14, color: mutedColor }}>
          <span aria-hidden="true" style={{ width: 10, height: 10, borderRadius: '50%', background: entry.color, flexShrink: 0, boxShadow: entry.ringColor ? `0 0 0 2px ${entry.ringColor}` : 'none' }} />
          {entry.label}
        </span>
      ))}
    </div>
  );
}

function combinedStationStyles(useTrapPins, useStationPinAnim) {
  return [
    useTrapPins ? TRAP_PIN_STYLES : '',
    useStationPinAnim ? STATION_PIN_STYLES : '',
    STATION_INTERACTIVE_STYLES,
  ].filter(Boolean).join('\n');
}

function handlePinActivateKey(event, key, onToggle) {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    onToggle(key);
  }
}

function deriveStationCardView(stationMap, variant, sectionId, selectedKey, useTrapPins) {
  const plan = variant === 'plan';
  const initialSetup = !plan && stationMap.initialSetup === true;
  const programMeta = STATION_CARD_PROGRAM_META[stationMap.program] || STATION_CARD_PROGRAM_META.termite;
  const onFileMeta = plan ? PLAN_ON_FILE_META : STATION_ON_FILE_META;
  const setupCountVerified = stationMap.setupCountVerified !== false;
  const intro = plan
    ? programMeta.intro.replace('Colors reflect this visit.', PLAN_INTRO_SUFFIX)
    : (initialSetup
      ? 'Numbered pins show where the traps went out on this visit. We check them and adjust placements from here.'
      : programMeta.intro);
  const stations = stationMap.stations;
  const selectedStation = stations.find((station, index) => stationPinKey(station, index) === selectedKey) || null;
  return {
    plan,
    initialSetup,
    programMeta,
    onFileMeta,
    intro,
    width: stationMap.image.width || 640,
    height: stationMap.image.height || 340,
    legend: buildStationLegend(stations, programMeta, plan, initialSetup, onFileMeta),
    summaryLine: stationSummaryLine(stationMap.summary, programMeta, initialSetup, setupCountVerified),
    selectedStation,
    selectedMeta: selectedStation ? resolveStationMeta(selectedStation.status, programMeta, plan, initialSetup, onFileMeta) : null,
    pinNoun: useTrapPins ? 'Trap' : 'Station',
    mutedColor: plan ? '#475569' : 'var(--muted)',
    lineColor: plan ? '#E7E2D7' : 'var(--line)',
    Wrapper: plan ? 'div' : 'section',
    wrapperProps: plan
      ? { id: sectionId, 'data-section': 'station-map' }
      : { 'data-glass': 'card', className: 'sr-section', id: sectionId, 'data-section': 'station-map' },
  };
}

export function StationMapCard({ stationMap, sectionId = 'station-map', variant = 'report', hideTitle = false, trapPins = false, animate = false, stationPins = false, onImageError = undefined }) {
  const [selectedKey, setSelectedKey] = useState(null);
  const stations = Array.isArray(stationMap?.stations) ? stationMap.stations : [];
  useEffect(() => {
    setSelectedKey(null);
  }, [stationMap?.image?.url, stationMap?.program]);
  const useTrapPins = trapPins && stationMap?.program === 'trapping' && variant !== 'plan';
  const useStationPinAnim = stationPins && stationMap?.program === 'termite' && variant !== 'plan' && !useTrapPins;
  const initialSetup = variant !== 'plan' && stationMap?.initialSetup === true;
  const ratRun = useAmbientRatCycle(
    useTrapPins && animate && !initialSetup && !!stationMap?.available && !!stationMap?.image?.url,
    eligibleTrapIndices(stations),
  );
  if (!stationMap?.available || !stations.length || !stationMap.image?.url) return null;
  const view = deriveStationCardView(stationMap, variant, sectionId, selectedKey, useTrapPins);
  const { plan, programMeta, onFileMeta, intro, width, height, legend, summaryLine, selectedStation, selectedMeta, pinNoun, mutedColor, lineColor, Wrapper, wrapperProps } = view;
  const togglePin = (key) => setSelectedKey((cur) => (cur === key ? null : key));
  const onPinKeyDown = (event, key) => handlePinActivateKey(event, key, togglePin);
  const combinedStyles = combinedStationStyles(useTrapPins, useStationPinAnim);
  const ratTarget = useTrapPins && ratRun?.phase === 'run' ? stations[ratRun.stationIdx] : null;
  return (
    <Wrapper {...wrapperProps}>
      {hideTitle ? null : plan ? (
        <div style={{ fontSize: 15, fontWeight: 700, color: B.glassNavy, margin: '0 0 6px' }}>{programMeta.title}</div>
      ) : (
        <h2>{programMeta.title}</h2>
      )}
      <StationMapIntro intro={intro} program={stationMap.program} plan={plan} mutedColor={mutedColor} />
      <div style={{ position: 'relative', borderRadius: 10, overflow: 'hidden', border: `1px solid ${lineColor}` }}>
        {/* role="group" keeps interactive pin buttons in the accessibility tree */}
        <svg viewBox={`0 0 ${width} ${height}`} role="group" aria-label={programMeta.ariaLabel} style={{ display: 'block', width: '100%' }}>
          <image
            onError={onImageError}
            onClick={() => setSelectedKey(null)}
            href={resolveApiAssetUrl(stationMap.image.url)}
            x="0"
            y="0"
            width={width}
            height={height}
            preserveAspectRatio="xMidYMid slice"
          />
          <style>{combinedStyles}</style>
          {stations.map((station, index) => {
            const pinKey = stationPinKey(station, index);
            return (
              <StationPinMarker
                key={pinKey}
                station={station}
                program={stationMap.program}
                index={index}
                width={width}
                height={height}
                meta={resolveStationMeta(station.status, programMeta, plan, initialSetup, onFileMeta)}
                pinKey={pinKey}
                pinNoun={pinNoun}
                isSelected={pinKey === selectedKey}
                useTrapPins={useTrapPins}
                useStationPinAnim={useStationPinAnim}
                animate={animate}
                ratRun={ratRun}
                onToggle={togglePin}
                onKeyDown={onPinKeyDown}
              />
            );
          })}
          <ScurryingRatOverlay target={ratTarget} width={width} height={height} />
        </svg>
        {stationMap.attributionText && (
          <div style={{ position: 'absolute', right: 6, bottom: 4, fontSize: 10, color: '#fff', textShadow: '0 1px 2px rgba(0,0,0,0.9)', pointerEvents: 'none' }}>
            {stationMap.attributionText}
          </div>
        )}
      </div>
      {selectedStation && selectedMeta && (
        <StationPinDetailPill
          pinNoun={pinNoun}
          station={selectedStation}
          meta={selectedMeta}
          plan={plan}
          lineColor={lineColor}
          onClose={() => setSelectedKey(null)}
        />
      )}
      <StationMapLegend legend={legend} mutedColor={mutedColor} />
      {summaryLine && (
        <p style={{ fontSize: 14, color: mutedColor, margin: '10px 0 0' }}>{summaryLine}</p>
      )}
    </Wrapper>
  );
}
