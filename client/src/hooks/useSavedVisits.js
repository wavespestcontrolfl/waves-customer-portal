import { useEffect, useState } from 'react';
import { adminFetch } from '../utils/admin-fetch';

// The customer and service of each saved closeout's visit that is not in `services`, by visit id. The phone's copy names neither.
// A visit it cannot read (no signal, or no longer this technician's) stays out, and is asked for again when `services` is read again.
export default function useSavedVisits(ids, services) {
  const [visits, setVisits] = useState({});
  const missing = ids.filter((id) => !visits[id] && !services.some((service) => String(service.id) === id)).join(',');
  useEffect(() => {
    if (!missing) return undefined;
    let active = true;
    adminFetch(`/admin/schedule/list?ids=${missing}&from=2000-01-01&status=all&limit=100`).then((data) => {
      if (active) setVisits((known) => ({ ...known, ...Object.fromEntries((data?.services || []).map((visit) => [String(visit.id), visit])) }));
    }).catch(() => { /* the row reads Closeout until a later read answers */ });
    return () => { active = false; };
  }, [missing, services]);
  return visits;
}
