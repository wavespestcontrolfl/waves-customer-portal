// admin-ui-standard: v1
// How many orders a store has ready for us, for the number on the Truck tab (owner 2026-12-30).
import { useCallback, useEffect, useRef, useState } from 'react';
import useVisiblePageRefresh from '../../../hooks/useVisiblePageRefresh';
import { adminFetch } from '../../../utils/admin-fetch';

const REFRESH_MS = 120000;

/** `open`: the tab is on screen, so its number is read again with it. A read that failed keeps the number there is. */
export default function useReadyOrders({ open }) {
  const [count, setCount] = useState(0);
  const asked = useRef(0);
  const refresh = useCallback(async () => {
    asked.current += 1;
    const request = asked.current;
    const read = await adminFetch('/tech/truck-day/ready').catch(() => null);
    if (read && request === asked.current) setCount(read.count);
  }, []);
  useEffect(() => { void refresh(); }, [refresh, open]);
  useVisiblePageRefresh(refresh, { intervalMs: REFRESH_MS });
  return { count, refresh };
}
