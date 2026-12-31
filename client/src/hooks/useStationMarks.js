// The tech's marks on the stations (what the note named, what they tapped) and
// the typed counts they give (lib/station-checks.js), for one visit.
import { useCallback, useEffect, useRef } from 'react';
import {
  EMPTY_STATION_MARKS, checkedStatuses, checkEveryStation, flagStationMark, mergeHeardStationExceptions, stationAutoCounts, tapInspectedStation, tapStationMark,
} from '../lib/station-checks';
import { useDraftState } from './useSheetDraft';

// The stations a visit counts: an install's planned ones only when the visit is completed, which is what installs them.
const countedIds = (registry, visitOutcome) => (registry.planned && visitOutcome !== 'completed' ? [] : pinnedIds(registry));
const pinnedIds = (registry) => registry.stations.filter((station) => station.pinned).map((station) => station.id);

export default function useStationMarks({ program, registry, registryRef, visitOutcome = 'completed' }) {
  const inspectionOnly = visitOutcome === 'inspection_only';
  const [marks, setMarks] = useDraftState(program && `stationMarks:${program}`, EMPTY_STATION_MARKS);
  const marksRef = useRef(marks);
  marksRef.current = marks;
  const commit = useCallback((next) => {
    marksRef.current = next;
    setMarks(next);
  }, []);

  // A station that left the registry takes its mark with it.
  const idsKey = pinnedIds(registry).join(',');
  useEffect(() => {
    if (registry.state !== 'ready') return;
    const live = new Set(idsKey.split(','));
    const gone = Object.keys(checkedStatuses(marksRef.current, true)).filter((id) => !live.has(id));
    if (!gone.length) return;
    const drop = (map) => Object.fromEntries(Object.entries(map).filter(([id]) => live.has(id)));
    const current = marksRef.current;
    commit({ statuses: drop(current.statuses), quotes: drop(current.quotes), picked: drop(current.picked) });
  }, [idsKey, registry.state, commit]);

  // The marks a note's read would leave, without landing them.
  const heardMarks = useCallback(
    (exceptions) => mergeHeardStationExceptions(marksRef.current, exceptions, pinnedIds(registryRef.current), inspectionOnly),
    [registryRef, inspectionOnly],
  );
  const countsFor = useCallback((next) => {
    const ready = registryRef.current.state === 'ready';
    // A declined visit checked nothing, whether or not the stations loaded.
    if (!ready && visitOutcome !== 'customer_declined') return null;
    const statuses = checkedStatuses(next, inspectionOnly);
    const { total_stations: total, ...visitCounts } = stationAutoCounts({
      program, activeKeys: countedIds(registryRef.current, visitOutcome), statuses, visitOutcome, isExplicit: (id) => Object.hasOwn(statuses, id),
    });
    return ready && total !== undefined ? { total_stations: total, ...visitCounts } : visitCounts;
  }, [program, registryRef, inspectionOnly, visitOutcome]);

  return {
    marks,
    marksRef,
    heardMarks,
    countsFor,
    applyHeard: (exceptions) => {
      const next = heardMarks(exceptions);
      if (next !== marksRef.current) commit(next);
      return next;
    },
    tap: (id) => commit((inspectionOnly ? tapInspectedStation : tapStationMark)(marksRef.current, id)),
    checkAll: () => commit(checkEveryStation(marksRef.current, pinnedIds(registryRef.current))),
    flag: (id) => commit(flagStationMark(marksRef.current, id)),
  };
}
