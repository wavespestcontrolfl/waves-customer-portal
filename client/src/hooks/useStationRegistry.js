// The property's station registry for one visit (GET /admin/dispatch/:id/property-map),
// as the Fast Complete sheet needs it (GATE_STATION_FAST_COMPLETE): the program's
// active stations, each with its number, its pin and whether it has one (a
// drift-hidden pin has none: the full form leaves it out of the counts and the
// checks, and so does the sheet), and what the map editor draws on.
import { useEffect, useRef, useState } from 'react';

const NO_MAP = { stations: [], image: null, nextNumber: 1, cap: 80 };
const NOT_LOADED = Object.freeze({ state: 'loading', ...NO_MAP });
const FAILED = Object.freeze({ state: 'failed', ...NO_MAP });
const circleOf = (shape) => (shape?.type === 'circle' ? shape : null);

// An install visit's stations as AI planned them (server/services/station-plan.js): shown and arranged like stations, but
// none is on record until the visit is finished, so their ids are this sheet's own.
const plannedStations = (res, program) => (res.stationPlan?.program === program ? res.stationPlan.shapes : [])
  .map((shape, i) => ({ id: `plan-${i + 1}`, number: i + 1, label: null, shape, pinned: true, stale: false }));

export function registryOf(res, program) {
  // An unavailable map, or a station query that failed, is not "no stations":
  // the full form fails closed on both, and so does the sheet.
  if (!res?.available || res.stationsLoaded === false) return FAILED;
  const stations = (Array.isArray(res.stations) ? res.stations : [])
    .filter((station) => (station.program || 'termite') === program)
    .map((station) => ({ ...station, geometryImage: res.stationPhoto?.pins ? res.stationPhoto.pins[station.id] : station.geometryImage }))
    .map((station) => ({
      id: String(station.id),
      number: station.number,
      label: station.label || null,
      shape: circleOf(station.geometryImage),
      pinned: !!circleOf(station.geometryImage),
      stale: station.staleMark === true,
    }))
    .sort((a, b) => Number(a.number) - Number(b.number));
  const planned = stations.length ? [] : plannedStations(res, program);
  return {
    state: 'ready',
    stations: planned.length ? planned : stations,
    planned: planned.length > 0,
    // The photo AI placed the stations on, when it did, in place of the live picture (pins above are on it).
    image: res.image ? { ...res.image, ...res.stationPhoto } : null,
    nextNumber: Number(res.nextStationNumberByProgram?.[program]) || 1,
    cap: Number(res.stationCap) || NO_MAP.cap,
  };
}

// What stops the sheet judging the stations, in the sheet's words (the station card
// under them has the button that fixes each); '' when the registry is usable.
export function registryHold(registry, mapOpen = false) {
  const unpinned = registry.stations.filter((station) => !station.pinned);
  const holds = [
    [mapOpen, 'Save or cancel the station map first.'],
    [registry.state === 'loading', 'Loading the stations…'],
    [registry.state === 'failed', 'Couldn’t load this property’s stations. Load them again.'],
    // Nothing to place them on: the header offers the Full form.
    [!registry.image && (unpinned.length || !registry.stations.length), 'Couldn’t load a map to place this property’s stations on. Use the Full form.'],
    [!registry.stations.length, 'No stations on the map yet. Add them to the map.'],
    [unpinned.length, `${unpinned.length === 1 ? `Station ${unpinned[0]?.number} has` : `${unpinned.length} stations have`} no pin on the map. Edit the map to place ${unpinned.length === 1 ? 'it' : 'them'}.`],
  ];
  return (holds.find(([stops]) => stops) || [])[1] || '';
}

export default function useStationRegistry({ serviceId, request, program, active }) {
  const [registry, setRegistry] = useState(NOT_LOADED);
  const [attempt, setAttempt] = useState(0);
  // Read through a ref by calls that land after a render.
  const registryRef = useRef(registry);
  registryRef.current = registry;

  useEffect(() => {
    if (!active || !serviceId) return undefined;
    let cancelled = false;
    setRegistry(NOT_LOADED);
    // The sheet's own base path, as its other reads build theirs.
    const base = `/admin/dispatch/${serviceId}`;
    request(`${base}/property-map`)
      .then((res) => { if (!cancelled) setRegistry(registryOf(res, program)); })
      .catch(() => { if (!cancelled) setRegistry(FAILED); });
    return () => { cancelled = true; };
  }, [active, serviceId, program, request, attempt]);

  return { registry, registryRef, reload: () => setAttempt((n) => n + 1) };
}
