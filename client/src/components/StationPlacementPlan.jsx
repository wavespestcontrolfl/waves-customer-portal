// Suggested termite station spots on the marking map
// (GATE_STATION_PLACEMENT_PLAN). A spot is only a suggestion: it becomes a
// station when the technician taps it or says all of them are in, so a visit
// never records a check for a station nobody installed.
import React, { useEffect, useMemo, useState } from 'react';
import { adminFetch } from '../utils/admin-fetch';
import { besideHouse, buildStationPlan, longestGapFt, openSpots } from '../lib/stationPlacement';
import { STATION_FRAME_H, STATION_FRAME_W, findNearestPin } from './stationPinGeometry';

// No outline, the gate off, or not a termite map: the map works as before.
const NO_PLAN = Object.freeze({ spots: [], moisture: [], gapFt: null, takeAt: () => false });

export function useStationPlacementPlan({ map, program, stations, maxStations, disabled, onAddStation }) {
  const [outline, setOutline] = useState(null);
  // Damp spots the technician marked: they shape the suggestion and are not saved.
  const [moisture, setMoisture] = useState([]);
  const [marking, setMarking] = useState(false);
  const [tooFar, setTooFar] = useState(false);
  const { lat, lng } = map?.image?.center || {};
  const zoom = map?.image?.zoom;
  const wanted = program === 'termite' && [lat, lng, zoom].every(Number.isFinite);
  useEffect(() => {
    setOutline(null);
    setMoisture([]);
    setMarking(false);
    if (!wanted) return undefined;
    let cancelled = false;
    adminFetch(`/admin/dispatch/maps/station-outline?lat=${lat}&lng=${lng}&zoom=${zoom}`)
      .then((res) => { if (!cancelled) setOutline(res); })
      .catch(() => { /* no plan: the technician marks by hand */ });
    return () => { cancelled = true; };
  }, [wanted, lat, lng, zoom]);

  const plan = useMemo(() => buildStationPlan(outline, moisture), [outline, moisture]);
  if (!plan) return NO_PLAN;
  const shapes = stations.map((station) => station.shape).filter(Boolean);
  // A property with stations on record is already placed: check its gaps, suggest nothing.
  const onRecord = stations.some((station) => station.id);
  const spots = onRecord || disabled ? [] : openSpots(plan, shapes).slice(0, Math.max(0, maxStations - stations.length));
  const marksOpen = marking && spots.length > 0 && !shapes.length;
  // A tap marks a damp spot; a tap on a mark takes it off.
  const markAt = (pt, opts) => {
    const hit = findNearestPin(moisture.map((m) => ({ key: m.key, shape: { cx: m.x, cy: m.y } })), pt, { ...opts, radiusPx: 14 });
    const far = !hit && !besideHouse(plan, pt);
    setTooFar(far);
    if (hit) setMoisture((prev) => prev.filter((m) => m.key !== hit.key));
    else if (!far) setMoisture((prev) => [...prev, { key: `${pt.x},${pt.y}`, x: pt.x, y: pt.y }]);
    return true;
  };
  return {
    spots,
    moisture: spots.length ? moisture : [],
    marksOpen,
    tooFar,
    toggleMarks: () => { setMarking(!marksOpen); setTooFar(false); },
    placed: shapes.length,
    total: shapes.length + spots.length,
    maxSpacingFt: plan.maxSpacingFt,
    gapFt: shapes.length === stations.length ? longestGapFt(plan, shapes) : null,
    // The suggested spot under a tap, unless a real pin is closer.
    takeAt: (pt, opts) => {
      if (marksOpen) return markAt(pt, opts);
      const candidates = [
        ...stations,
        ...spots.map((spot, i) => ({ key: `spot-${i}`, shape: spot, spot })),
      ];
      const hit = findNearestPin(candidates, pt, opts);
      if (!hit?.spot) return false;
      onAddStation(hit.spot);
      return true;
    },
    takeAll: () => spots.forEach((spot) => onAddStation(spot)),
  };
}

export function StationPlanSpots({ plan, viewScale }) {
  const drops = plan.moisture.map((m) => (
    <path
      key={m.key}
      data-testid="moisture-mark"
      pointerEvents="none"
      transform={`translate(${m.x * STATION_FRAME_W},${m.y * STATION_FRAME_H}) scale(${viewScale})`}
      d="M 0 -11 C 4 -5 7 -1 7 3 A 7 7 0 0 1 -7 3 C -7 -1 -4 -5 0 -11 Z"
      fill="#0284C7"
      stroke="#fff"
      strokeWidth={2}
    />
  ));
  const spots = plan.spots.map((spot) => (
    <g key={`${spot.cx},${spot.cy}`} data-testid="station-spot" pointerEvents="none">
      <circle
        cx={spot.cx * STATION_FRAME_W}
        cy={spot.cy * STATION_FRAME_H}
        r={10 * viewScale}
        fill="rgba(4,57,94,0.55)"
        stroke="#FFD700"
        strokeWidth={2.5 * viewScale}
        strokeDasharray={`${4 * viewScale} ${3 * viewScale}`}
      />
      <circle cx={spot.cx * STATION_FRAME_W} cy={spot.cy * STATION_FRAME_H} r={2.5 * viewScale} fill="#FFD700" />
    </g>
  ));
  return <>{spots}{drops}</>;
}

function planMessage(plan) {
  if (plan.tooFar) return 'That is too far from the house. Tap a damp spot beside the wall.';
  if (plan.marksOpen) return 'Tap each damp spot by the house: A/C drain, spigot, downspout, bathroom wall, wet mulch. Tap a drop to remove it.';
  return `${plan.placed} of ${plan.total} stations in. Tap a dashed spot once its station is in the ground, then drag it if you used another spot.`;
}

function MoistureButton({ plan, dark, ink }) {
  const count = plan.moisture.length;
  if (plan.placed) return null;
  const label = plan.marksOpen
    ? `Done, ${plan.total} stations planned`
    : `${count ? `Damp spots: ${count}. Change` : 'Mark damp spots first'}`;
  return (
    <button
      type="button"
      aria-pressed={plan.marksOpen}
      onClick={plan.toggleMarks}
      style={{
        width: '100%', minHeight: 48, marginTop: 8, borderRadius: 10, border: `1px solid ${dark ? '#334155' : '#cbd5e1'}`,
        background: 'transparent', color: ink, fontSize: 16, fontWeight: 500, cursor: 'pointer',
      }}
    >
      {label}
    </button>
  );
}

function gapMessage({ gapFt, maxSpacingFt }) {
  if (gapFt <= maxSpacingFt + 0.05) return `Longest gap ${Math.round(gapFt)} ft. Within the ${maxSpacingFt} ft label maximum.`;
  return `Longest gap ${Math.ceil(gapFt)} ft. The label maximum is ${maxSpacingFt} ft where you can reach the ground. Move or add a station.`;
}

export function StationPlanBar({ plan, dark }) {
  const ink = dark ? '#e2e8f0' : '#1a1a1a';
  const warnInk = dark ? '#fbbf24' : '#92400e';
  if (!plan.spots.length) {
    if (plan.gapFt == null) return null;
    const over = plan.gapFt > plan.maxSpacingFt + 0.05;
    return <div role="status" style={{ fontSize: 14, marginTop: 8, color: over ? warnInk : ink }}>{gapMessage(plan)}</div>;
  }
  return (
    <div style={{ marginTop: 8 }}>
      <div role="status" style={{ fontSize: 14, color: ink }}>
        {planMessage(plan)}
      </div>
      <MoistureButton plan={plan} dark={dark} ink={ink} />
      {!plan.marksOpen && <button
        type="button"
        onClick={plan.takeAll}
        style={{
          width: '100%', minHeight: 48, marginTop: 8, borderRadius: 10, border: '1px solid #E5C100',
          background: '#FFD700', color: '#04395E', fontSize: 16, fontWeight: 700, cursor: 'pointer',
        }}
      >
        {plan.placed ? `The other ${plan.spots.length} are in where shown` : `All ${plan.spots.length} are in where shown`}
      </button>}
    </div>
  );
}
