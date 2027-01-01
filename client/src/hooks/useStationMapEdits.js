// Unsaved edits to one property's station map (add, move, retire) and their save,
// for a visit's Complete service sheet (PUT /admin/dispatch/:id/stations). The save is
// immediate, not part of the completion: the note reader and the completion both work
// from the stations on record, so a new station has to be on record first.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useDraftPart, useDraftSaved, useDraftState } from './useSheetDraft';

const PIN_RADIUS = 0.035; // normalized against the image's short side, as every station pin
const NO_EDITS = Object.freeze({ added: [], moves: {}, retired: [], image: null });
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
    ...edits.added.map((station, i) => ({ ...station, number: nextNumber + i, id: null, label: station.label || null, stale: false })),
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
    ...edits.added.map((station) => ({ shape: { ...station.shape, ref }, ...(station.label ? { label: station.label } : {}), ...(station.from ? { from: station.from } : {}) })),
  ];
}

// Every station of a plan as it stands, new to the record.
export const planEntries = (stations, image) => stationMapEntries({ ...NO_EDITS, added: stations }, image);

// Each place AI found in the visit's video or photos, by name with its picture, and the photo its pins were placed on. Stations
// already on a map stay on their own picture, so the found ones are then placed by hand.
function foundStations({ places, map }, registry, edits) {
  const onMap = registry.stations.length + edits.added.length;
  const usesPins = !!map && !onMap;
  const found = places.slice(0, Math.max(0, registry.cap - onMap))
    .map(({ name, pin, picture, from }) => ({ label: name || null, picture, from, shape: usesPins && pin ? pinAt(pin) : null }));
  return [found, usesPins ? { ...registry.image, ...map } : edits.image];
}

const editCount = (edits) => edits.added.length + Object.keys(edits.moves).length + edits.retired.length;
// A found pin's picture is too big for a draft; the pin and its name come back without it.
const keptEdits = (edits, roster) => (editCount(edits) ? { roster, edits: { ...edits, added: edits.added.map(({ picture: _picture, ...pin }) => pin) } } : undefined);

// Pins not saved yet come back with the sheet's draft, once the stations have loaded and are still the ones they were placed on.
// Answers the counter new pins take their keys from.
function useKeptPins({ name, registry, edits, setEdits, setOpen }) {
  const seqRef = useRef(0);
  const roster = registry.stations.map((station) => station.id).join();
  const kept = useDraftSaved(name);
  const [waiting, setWaiting] = useState(Boolean(kept));
  useEffect(() => {
    if (!waiting || registry.state !== 'ready') return;
    setWaiting(false);
    if (roster !== kept.roster) return;
    seqRef.current = Math.max(0, ...kept.edits.added.map((pin) => Number(pin.key.slice('new-'.length)))); // past every kept pin's key
    setEdits(kept.edits);
    setOpen(true);
  }, [waiting, registry.state, roster, kept, setEdits, setOpen]);
  useDraftPart(name, waiting ? kept : keptEdits(edits, roster));
  return seqRef;
}

// `inPage`: the map is always on show, so only edits that are not saved hold the sheet.
export default function useStationMapEdits({ serviceId, request, program, registry, onRosterChanged, onMoved, inPage = false }) {
  const [open, setOpen] = useState(false);
  const [edits, setEdits] = useState(NO_EDITS);
  const [retiring, setRetiring] = useState(null); // the station waiting on "Retire station 4?"
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useDraftState(`stationMapSaved:${program}`, false); // a save clears the edits, not that the tech worked here
  const planned = registry.planned === true;
  const seqRef = useKeptPins({ name: `stationMap:${program}`, registry, edits, setEdits, setOpen });
  const reset = useCallback((nextOpen) => {
    setEdits(NO_EDITS);
    setRetiring(null);
    setError('');
    setOpen(nextOpen);
  }, []);

  const addAll = (list, image = edits.image) => {
    const added = list.map((station) => { seqRef.current += 1; return { key: `new-${seqRef.current}`, ...station }; });
    setEdits((prev) => ({ ...prev, image, added: [...prev.added, ...added] }));
  };
  // What AI found (VisitCapture): the map opens with it.
  const addFound = (found) => { addAll(...foundStations(found, registry, edits)); setOpen(true); };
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
  const image = edits.image || registry.image;
  const unplaced = stations.filter((station) => !station.id && !station.shape);
  const count = editCount(edits);
  const save = async () => {
    if (!count || saving || unplaced.length) return false;
    setSaving(true); setError('');
    try {
      // The stations this map showed (`seen`): either save is refused if they have changed since. A plan is saved whole.
      if (planned) {
        await request(`/admin/dispatch/${serviceId}/station-plan`, { method: 'PUT', body: JSON.stringify({ stations: planEntries(stations, registry.image), seen: planEntries(registry.stations, registry.image).map((entry) => entry.shape) }) });
      } else {
        await request(`/admin/dispatch/${serviceId}/stations`, {
          method: 'PUT',
          body: JSON.stringify({
            program,
            stations: stationMapEntries(edits, image),
            seen: { ids: registry.stations.map((station) => station.id), nextNumber: registry.nextNumber },
          }),
        });
      }
      reset(false); setSaved(true);
      // New or retired stations are a new roster; a moved pin is not.
      (edits.added.length || edits.retired.length ? onRosterChanged : onMoved)();
      return true;
    } catch (err) {
      // Someone else changed the stations: these edits no longer fit, so the map loads again.
      if (err?.code === 'station_roster_changed') {
        reset(false);
        onRosterChanged();
      }
      setError(err?.message || 'Couldn’t save the map. Try again.');
      return false;
    } finally {
      setSaving(false);
    }
  };

  return {
    // A plan is always on show; it holds the sheet only while it has edits to save.
    inPage, open: planned || inPage ? count > 0 : open,
    planned, canSave: count > 0 && !unplaced.length && (!planned || stations.length > 0),
    saving, saved, error, retiring, count, program, image, unplaced: planned ? [] : unplaced, cap: registry.cap,
    stations,
    rename: (key, label) => setEdits((prev) => ({ ...prev, added: prev.added.map((s) => (s.key === key ? { ...s, label } : s)) })),
    start: () => reset(true), cancel: () => reset(false),
    add: (point) => addAll([{ shape: pinAt(point) }]), addFound, move, remove, answerRetire, save,
  };
}
