import { useEffect } from 'react';
import { adminFetch } from '../../lib/adminFetch';

// The termite station checks (isTermiteCheck on the server, which decides the minutes). No other length depends on the home.
const CHECK = /^(?!.*(?:cartridge|install|set-?up)).*termite.*(?:bait|station|monitor)/i;

// A termite check picked from the catalog takes the length of the home it is booked at, and again when the home changes.
export function useHomeMinutes(services, setServices, customer, property) {
  const customerId = customer?.id;
  const home = new URLSearchParams({ customerId, ...(property && { propertyId: property.id }) }).toString();
  const waits = (line) => line.id && !line.sourceEstimateId && CHECK.test(line.name || '') && line.minutesAt !== home;
  const ids = [...new Set(services.filter(waits).map((line) => line.id))].join(',');
  useEffect(() => {
    if (!customerId || !ids) return undefined;
    let live = true;
    (async () => {
      const res = await adminFetch(`/admin/services/minutes?ids=${ids}&${home}`).catch(() => null);
      const { minutes } = res?.ok ? await res.json() : {};
      if (!live || !minutes) return; // they keep the length in Services
      setServices((lines) => lines.map((line) => (waits(line) && minutes[line.id] ? { ...line, duration: minutes[line.id], minutesAt: home } : line)));
    })();
    return () => { live = false; };
  }, [ids, customerId, home, setServices]);
}
