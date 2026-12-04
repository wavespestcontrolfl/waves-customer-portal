import useStationRegistry from './useStationRegistry';

const TRAP_COUNT_OUT_TYPES = new Set(['rodent_exclusion', 'rodent_trapping']);

export function needsTrapCountOutRoster(types) {
  return Array.isArray(types) && types.some((t) => TRAP_COUNT_OUT_TYPES.has(t));
}

export function countTrappingStationsFromPayload(res) {
  if (!res || res.stationsLoaded === false || !Array.isArray(res.stations)) return null;
  const count = res.stations.filter((station) => station && station.program === 'trapping').length;
  return count > 0 ? count : null;
}

// Loads the property's active trapping roster via the shared station-registry
// hook so rodent_exclusion final checks (which carry no stationProgram or
// traps_checked field) can compare traps_removed against the prior traps set.
export default function usePriorTrapsSet({ serviceId, request, active, loadedCount = null }) {
  const hasLoaded = Number.isInteger(loadedCount) && loadedCount > 0;
  const { registry } = useStationRegistry({
    serviceId,
    request,
    program: 'trapping',
    active: Boolean(active && !hasLoaded && serviceId && typeof request === 'function'),
  });
  if (hasLoaded) return loadedCount;
  return registry.state === 'ready' && registry.stations.length > 0 ? registry.stations.length : null;
}
