import { useEffect, useState } from 'react';

const TRAP_COUNT_OUT_TYPES = new Set(['rodent_exclusion', 'rodent_trapping']);

export function needsTrapCountOutRoster(types) {
  return Array.isArray(types) && types.some((t) => TRAP_COUNT_OUT_TYPES.has(t));
}

export function countTrappingStationsFromPayload(res) {
  if (!res || res.stationsLoaded === false || !Array.isArray(res.stations)) return null;
  const count = res.stations.filter((station) => station && station.program === 'trapping').length;
  return count > 0 ? count : null;
}

// Loads the property's active trapping roster independently of the visit's
// station-check program so rodent_exclusion final checks (which carry no
// stationProgram or traps_checked field) can compare traps_removed against
// the prior traps set. Fail-soft: never blocks completion if unavailable.
export default function usePriorTrapsSet({ serviceId, request, active, loadedCount = null }) {
  const [fetchedCount, setFetchedCount] = useState(null);
  const hasLoaded = Number.isInteger(loadedCount) && loadedCount > 0;

  useEffect(() => {
    if (!active || hasLoaded || !serviceId || typeof request !== 'function') {
      setFetchedCount(null);
      return undefined;
    }
    let cancelled = false;
    request(`/admin/dispatch/${serviceId}/property-map`)
      .then((res) => { if (!cancelled) setFetchedCount(countTrappingStationsFromPayload(res)); })
      .catch(() => { if (!cancelled) setFetchedCount(null); });
    return () => { cancelled = true; };
  }, [active, hasLoaded, serviceId, request]);

  return hasLoaded ? loadedCount : fetchedCount;
}
