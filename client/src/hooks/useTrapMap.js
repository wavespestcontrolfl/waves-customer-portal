// The rodent traps on a property's map, for the trapping form (FastCompleteTrapMap.jsx):
// the traps on record, what the tech marks on each, and the map's own edits. The map
// never holds a trapping visit: a property with none, or one that won't load, completes
// on the counts the tech types.
import { useRef } from 'react';
import useStationRegistry from './useStationRegistry';
import useStationMarks from './useStationMarks';
import useStationMapEdits from './useStationMapEdits';
import { useDraftPart, useDraftSaved } from './useSheetDraft';

const PROGRAM = 'trapping';

export default function useTrapMap({ serviceId, request }) {
  const { registry, registryRef, reload } = useStationRegistry({ serviceId, request, program: PROGRAM, active: true });
  const marks = useStationMarks({ program: PROGRAM, registry, registryRef });
  const map = useStationMapEdits({ serviceId, request, program: PROGRAM, registry, onRosterChanged: reload, onMoved: reload });
  // The traps out when the sheet opened: one added or retired since is this visit's own work.
  const kept = useDraftSaved('trapsAtOpen');
  const atOpen = useRef(kept ?? null);
  if (atOpen.current === null && registry.state === 'ready') atOpen.current = registry.stations.length;
  useDraftPart('trapsAtOpen', registry.state !== 'ready' || registry.stations.length !== atOpen.current ? atOpen.current ?? undefined : undefined);
  return {
    program: PROGRAM,
    registry,
    state: registry.state,
    priorTraps: atOpen.current || null,
    pinned: registry.stations.filter((trap) => trap.pinned),
    unpinned: registry.stations.filter((trap) => !trap.pinned).length,
    // The map is always on the form, so it is `open` only while it has changes to save.
    map: { ...map, open: map.count > 0 || !!map.retiring },
    statuses: marks.marks.statuses,
    tap: marks.tap,
    reloadRegistry: reload,
  };
}
