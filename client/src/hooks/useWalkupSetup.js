import { useEffect, useState } from 'react';
import { getAdminAuthToken } from '../lib/adminAuth';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

// Whether this person can make walk-up estimates, and the consent words. null until the server answers.
export default function useWalkupSetup(open = true) {
  const [walkupSetup, setWalkupSetup] = useState(null);

  useEffect(() => {
    if (!open || typeof fetch !== 'function') return undefined;
    let cancelled = false;
    const token = getAdminAuthToken();
    fetch(`${API_BASE}/tech/walkup-estimates/setup`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      cache: 'no-store',
    })
      .then((r) => (r.ok ? r.json() : { enabled: false }))
      .then((d) => { if (!cancelled) setWalkupSetup(d?.enabled === true ? d : { enabled: false }); })
      .catch(() => { if (!cancelled) setWalkupSetup({ enabled: false }); });
    return () => { cancelled = true; };
  }, [open]);

  return walkupSetup;
}
