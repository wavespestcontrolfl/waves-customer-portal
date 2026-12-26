// Unsaved edits to one property's station map (add, move, retire) and their save,
// for a visit's Complete service sheet (PUT /admin/dispatch/:id/stations). The save is
// immediate, not part of the completion: the note reader and the completion both work
// from the stations on record, so a new station has to be on record first.
import { useCallback, useRef, useState } from 'react';

const PIN_RADIUS = 0.035; // normalized against the image's short side, as every station pin
const NO_EDITS = Object.freeze({ added: [], moves: {}, retired: [] });
const pinAt = ({ cx, cy }) => ({ type: 'circle', cx, cy, r: PIN_RADIUS });
const without = (map, key) => Object.fromEntries(Object.entries(map).filter(([id]) => id !== key));

// The pins the map draws: the stations on record with the edits over them. A new pin
// shows the number the save will give it: the next free ones, in the order placed.
export function editedStations(stations, edits, nextNumber) {
  return [
    ...stations.filter((station) => !edits.retired.includes(station.id)).map((station) => ({
      key: station.id, id: station.id, number: station.number, label: station.label,
      shape: edits.moves[station.id] || station.shape,
      stale: station.stale && !edits.moves[station.id],
    })),
    ...edits.added.map((station, i) => ({ ...station, number: nextNumber + i, id: null, label: null, stale: false })),
  ];
}

// The entries the save posts: one final intent per station. Each shape carries the
// image it was drawn on, so a later image can be lined up with it.
export function stationMapEntries(edits, image = {}, now = new Date()) {
  const ref = {
    lat: image.center?.lat, lng: image.center?.lng, zoom: image.zoom,
    width: image.width || 640, height: image.height || 340, capturedAt: now.toISOString(),
    ...(image.photo ? { photo: image.photo } : {}),
  };
  return [
    ...edits.retired.map((id) => ({ id, retire: true })),
    ...Object.entries(edits.moves).map(([id, shape]) => ({ id, shape: { ...shape, ref } })),
    ...edits.added.map((station) => ({ shape: { ...station.shape, ref } })),
  ];
}

// Every station of a plan as it stands, new to the record.
export const planEntries = (stations, image) => stationMapEntries({ ...NO_EDITS, added: stations }, image);

export default function useStationMapEdits({ serviceId, request, program, registry, onRosterChanged, onMoved }) {
  const [open, setOpen] = useState(false);
  const [edits, setEdits] = useState(NO_EDITS);
  const [retiring, setRetiring] = useState(null); // the station waiting on "Retire station 4?"
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const seqRef = useRef(0);
  const planned = registry.planned === true;

  const reset = useCallback((nextOpen) => {
    setEdits(NO_EDITS);
    setRetiring(null);
    setError('');
    setOpen(nextOpen);
  }, []);

  const add = (point) => {
    seqRef.current += 1;
    const key = `new-${seqRef.current}`;
    setEdits((prev) => ({ ...prev, added: [...prev.added, { key, shape: pinAt(point) }] }));
  };
  const move = (key, point) => setEdits((prev) => (prev.added.some((s) => s.key === key)
    ? { ...prev, added: prev.added.map((s) => (s.key === key ? { ...s, shape: pinAt(point) } : s)) }
    : { ...prev, moves: { ...prev.moves, [key]: pinAt(point) } }));
  // A pin placed just now goes away; a station on record asks first.
  const remove = (key) => {
    if (planned && !edits.added.some((s) => s.key === key)) {
      // Not installed yet, so there is nothing to retire.
      setEdits((prev) => ({ ...prev, moves: without(prev.moves, key), retired: [...prev.retired, key] }));
    } else if (edits.added.some((s) => s.key === key)) setEdits((prev) => ({ ...prev, added: prev.added.filter((s) => s.key !== key) }));
    else setRetiring(registry.stations.find((station) => station.id === key) || null);
  };
  const answerRetire = (yes) => {
    if (yes && retiring) {
      setEdits((prev) => ({ ...prev, moves: without(prev.moves, retiring.id), retired: [...prev.retired, retiring.id] }));
    }
    setRetiring(null);
  };

  const stations = editedStations(registry.stations, edits, registry.nextNumber + (planned ? registry.stations.length : 0))
    // Not on record: the map offers "remove", never "retire", and the numbers are the ones the visit will save.
    .map((station, i) => (planned ? { ...station, id: null, number: i + 1 } : station));
  const count = edits.added.length + Object.keys(edits.moves).length + edits.retired.length;
  const save = async () => {
    if (!count || saving) return;
    setSaving(true);
    setError('');
    try {
      // The stations this map showed (`seen`): the save is refused if they have changed since. A plan is saved whole.
      if (planned) {
        await request(`/admin/dispatch/${serviceId}/station-plan`, { method: 'PUT', body: JSON.stringify({ stations: planEntries(stations, registry.image), seen: planEntries(registry.stations, registry.image).map((entry) => entry.shape) }) });
      } else {
        await request(`/admin/dispatch/${serviceId}/stations`, {
          method: 'PUT',
          body: JSON.stringify({
            program,
            stations: stationMapEntries(edits, registry.image),
            // The stations this map showed: the save is refused if they have changed since.
            seen: { ids: registry.stations.map((station) => station.id), nextNumber: registry.nextNumber },
          }),
        });
      }
      reset(false);
      // New or retired stations are a new roster; a moved pin is not.
      if (edits.added.length || edits.retired.length) onRosterChanged();
      else onMoved();
    } catch (err) {
      // Someone else changed the stations: these edits no longer fit, so the map loads again.
      if (err?.code === 'station_roster_changed') {
        reset(false);
        onRosterChanged();
      }
      setError(err?.message || 'Couldn’t save the map. Try again.');
    } finally {
      setSaving(false);
    }
  };

  return {
    // A plan is always on show; it holds the sheet only while it has edits to save.
    open: planned ? count > 0 : open,
    planned, canSave: count > 0 && (!planned || stations.length > 0),
    saving, error, retiring, count, program,
    image: registry.image,
    cap: registry.cap,
    stations,
    start: () => reset(true),
    cancel: () => reset(false),
    add, move, remove, answerRetire, save,
  };
}
