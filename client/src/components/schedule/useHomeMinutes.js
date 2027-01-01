import { useEffect } from 'react';
import { adminFetch } from '../../lib/adminFetch';

// Only a termite station check's length depends on the home; the server decides the minutes.
const needsHome = (line) => line.id && !line.sourceEstimateId && /termite/i.test(line.name || '');

// A termite check picked from the catalog takes the length of the home it is booked at, and again when the home changes.
export function useHomeMinutes(services, setServices, customer, property) {
  const customerId = customer?.id;
  const propertyId = property?.id;
  const ids = [...new Set(services.filter(needsHome).map((line) => line.id))].join(',');
  useEffect(() => {
    if (!customerId || !ids) return undefined;
    let live = true;
    const home = new URLSearchParams({ customerId, ...(propertyId && { propertyId }) });
    ids.split(',').forEach(async (id) => {
      const res = await adminFetch(`/admin/services/${id}/minutes?${home}`).catch(() => null);
      const { minutes } = res?.ok ? await res.json() : {};
      if (!live || !minutes) return; // it keeps the length in Services
      setServices((lines) => lines.map((line) => (line.id === id && needsHome(line) ? { ...line, duration: minutes } : line)));
    });
    return () => { live = false; };
  }, [ids, customerId, propertyId, setServices]);
}
