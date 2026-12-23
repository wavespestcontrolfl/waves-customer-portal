// Suggested termite and rodent station spots on the marking map
// (GATE_STATION_PLACEMENT_PLAN). A spot is only a suggestion: it becomes a
// station when the technician taps it or says all of them are in, so a visit
// never records a check for a station nobody installed.
import React, { useEffect, useMemo, useState } from 'react';
import { adminFetch } from '../utils/admin-fetch';
import { buildStationPlan, longestGapFt, openSpots } from '../lib/stationPlacement';
import { STATION_FRAME_H, STATION_FRAME_W, findNearestPin } from './stationPinGeometry';

// No outline, the gate off, or not a bait station map: the map works as before.
const NO_PLAN = Object.freeze({ spots: [], gapFt: null, takeAt: () => false });

export function useStationPlacementPlan({ map, program, stations, maxStations, disabled, onAddStation }) {
  const [outline, setOutline] = useState(null);
  const { lat, lng } = map?.image?.center || {};
  const zoom = map?.image?.zoom;
  const wanted = ['termite', 'rodent'].includes(program) && [lat, lng, zoom].every(Number.isFinite);
  useEffect(() => {
    setOutline(null);
    if (!wanted) return undefined;
    let cancelled = false;
    adminFetch(`/admin/dispatch/maps/station-outline?lat=${lat}&lng=${lng}&zoom=${zoom}`)
      .then((res) => { if (!cancelled) setOutline(res); })
      .catch(() => { /* no plan: the technician marks by hand */ });
    return () => { cancelled = true; };
  }, [wanted, lat, lng, zoom]);

  const plan = useMemo(() => buildStationPlan(outline, program), [outline, program]);
  if (!plan) return NO_PLAN;
  const shapes = stations.map((station) => station.shape).filter(Boolean);
  // A property with stations on record is already placed: check its gaps, suggest nothing.
  const onRecord = stations.some((station) => station.id);
  const spots = onRecord || disabled ? [] : openSpots(plan, shapes).slice(0, Math.max(0, maxStations - stations.length));
  return {
    spots,
    placed: shapes.length,
    total: shapes.length + spots.length,
    maxSpacingFt: plan.maxSpacingFt,
    // Only the termite label sets a maximum gap.
    gapFt: plan.maxSpacingFt && shapes.length === stations.length ? longestGapFt(plan, shapes) : null,
    // The suggested spot under a tap, unless a real pin is closer.
    takeAt: (pt, opts) => {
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
  return plan.spots.map((spot) => (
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
        {`${plan.placed} of ${plan.total} stations in. Tap a dashed spot once its station is in place, then drag it if you used another spot.`}
      </div>
      <button
        type="button"
        onClick={plan.takeAll}
        style={{
          width: '100%', minHeight: 48, marginTop: 8, borderRadius: 10, border: '1px solid #E5C100',
          background: '#FFD700', color: '#04395E', fontSize: 16, fontWeight: 700, cursor: 'pointer',
        }}
      >
        {plan.placed ? `The other ${plan.spots.length} are in where shown` : `All ${plan.spots.length} are in where shown`}
      </button>
    </div>
  );
}
