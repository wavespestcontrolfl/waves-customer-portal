// admin-ui-standard: v1
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import useDispatchReadiness from '../../../components/schedule/useDispatchReadiness';
import useVisiblePageRefresh from '../../../hooks/useVisiblePageRefresh';
import { isETToday } from '../../../lib/timezone';
import { adminFetch } from '../../../utils/admin-fetch';
import { buildTruckRows } from './truckDay';

const REFRESH_MS = 120000;
const DAY_FIELDS = ['id', 'status', 'technicianId', 'windowStart', 'propertyId', 'serviceType'];
const dayKey = (services) => JSON.stringify(services.map((service) => DAY_FIELDS.map((field) => service[field] ?? null)));

// A check being read again keeps its last answer on screen until the new one is in.
function useSettledChecks(visits) {
  const last = useRef({});
  return useMemo(() => {
    if (!visits) return null;
    last.current = Object.fromEntries(Object.entries(visits).map(([id, check]) => [id, check.pending ? last.current[id] || check : check]));
    return last.current;
  }, [visits]);
}

/** The day's visits, their checks and the truck read, as one row per technician. The server picks the day (today, or the next one with visits) until someone picks another. */
export default function useTruckDay() {
  const [state, setState] = useState({ date: null, services: null, checked: null, truckDay: null, error: '' });
  const [picked, setPicked] = useState(null);
  const [rechecks, recheck] = useReducer((n) => n + 1, 0);
  const asked = useRef(0);

  const load = useCallback(async () => {
    asked.current += 1;
    const request = asked.current;
    try {
      const truckDay = await adminFetch(`/tech/truck-day${picked ? `?date=${picked}` : ''}`);
      const { date } = truckDay;
      const day = await adminFetch(`/admin/schedule?date=${date}`);
      if (request !== asked.current) return;
      // A picked day that is over by now: the server sent the next route's day instead, so show that one.
      if (picked && date !== picked) setPicked(null);
      const services = day.services || [];
      // The page shows the newest details. The checks keep the list they had while the visits are the same, so they are not started over.
      setState((had) => ({ date, truckDay, error: '', services, checked: had.date === date && had.checked && dayKey(had.checked) === dayKey(services) ? had.checked : services }));
    } catch (err) {
      if (request === asked.current) setState((had) => ({ ...had, error: err.message || 'Not loaded. Try again.' }));
    }
  }, [picked]);
  useEffect(() => { void load(); }, [load]);
  useVisiblePageRefresh(load, { intervalMs: REFRESH_MS });

  const visits = useSettledChecks(useDispatchReadiness({ services: state.checked, date: state.date, active: Boolean(state.checked), refreshKey: rechecks }));
  const rows = useMemo(() => (state.services ? buildTruckRows({ services: state.services, visits, truckDay: state.truckDay }) : null), [state.services, state.truckDay, visits]);
  // Another day's things never stand under the day just picked.
  const day = picked || state.date;
  const ready = !picked || state.date === picked;
  return { rows: ready ? rows : null, day, later: Boolean(day) && !isETToday(day), gasPrices: state.truckDay?.gasPrices === true, read: state.truckDay, pickDay: setPicked, error: state.error, reload: load, recheck };
}
