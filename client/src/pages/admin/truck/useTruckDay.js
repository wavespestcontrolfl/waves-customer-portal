// admin-ui-standard: v1
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import useDispatchReadiness from '../../../components/schedule/useDispatchReadiness';
import useVisiblePageRefresh from '../../../hooks/useVisiblePageRefresh';
import { etDateString } from '../../../lib/timezone';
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

/** Today's visits, their checks and the truck read, as one row per technician. */
export default function useTruckDay() {
  const [state, setState] = useState({ date: null, services: null, truckDay: null, error: '' });
  const [rechecks, recheck] = useReducer((n) => n + 1, 0);
  const asked = useRef(0);

  const load = useCallback(async () => {
    asked.current += 1;
    const request = asked.current;
    const date = etDateString();
    try {
      const [day, truckDay] = await Promise.all([adminFetch(`/admin/schedule?date=${date}`), adminFetch('/tech/truck-day')]);
      if (request !== asked.current) return;
      const services = day.services || [];
      // The same visits keep the same list, so their checks are not started over.
      setState((had) => ({ date, truckDay, error: '', services: had.date === date && had.services && dayKey(had.services) === dayKey(services) ? had.services : services }));
    } catch (err) {
      if (request === asked.current) setState((had) => ({ ...had, error: err.message || 'Not loaded. Try again.' }));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  useVisiblePageRefresh(load, { intervalMs: REFRESH_MS });

  const visits = useSettledChecks(useDispatchReadiness({ services: state.services, date: state.date, active: Boolean(state.services), refreshKey: rechecks }));
  const rows = useMemo(() => (state.services ? buildTruckRows({ services: state.services, visits, truckDay: state.truckDay }) : null), [state.services, state.truckDay, visits]);
  return { rows, error: state.error, reload: load, recheck };
}
