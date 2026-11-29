import { useEffect, useRef, useState } from 'react';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

function adminAuthHeaders() {
  const token = localStorage.getItem('waves_admin_token');
  return token
    ? { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    : { 'Content-Type': 'application/json' };
}

/**
 * Fail-soft display-only planned arrival lookup for dispatch drawers.
 * Fetches modeled arrival minutes for a technician's day from
 * GET /api/admin/dispatch/planned-arrivals so /jobs/:id and /techs/:id
 * stay fast and decoupled from route simulation.
 */
export function usePlannedArrivals(techId, scheduledDate, refreshKey = null) {
  const [arrivals, setArrivals] = useState({});
  const seqRef = useRef(0);
  const dateStr = scheduledDate ? String(scheduledDate).slice(0, 10) : '';

  useEffect(() => {
    const seq = ++seqRef.current;
    setArrivals({});
    if (!techId || !dateStr) return undefined;
    let cancelled = false;
    (async () => {
      try {
        const qs = new URLSearchParams({ techId: String(techId), date: dateStr }).toString();
        const res = await fetch(`${API_BASE}/admin/dispatch/planned-arrivals?${qs}`, {
          headers: adminAuthHeaders(),
        });
        if (!res.ok) return;
        const data = await res.json();
        if (!cancelled && seqRef.current === seq && data && typeof data.arrivals === 'object' && data.arrivals) {
          setArrivals(data.arrivals);
        }
      } catch {
        // Fail-soft: drawers still show the 2-hour customer arrival window.
      }
    })();
    return () => { cancelled = true; };
  }, [techId, dateStr, refreshKey]);

  return arrivals;
}
