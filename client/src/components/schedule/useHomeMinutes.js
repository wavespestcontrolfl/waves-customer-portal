import { useEffect } from 'react';
import { adminFetch } from '../../lib/adminFetch';

// The termite station checks (isTermiteCheck on the server, which decides the minutes). No other length depends on the home.
const CHECK = /^(?!.*(?:cartridge|install|set-?up)).*termite.*(?:bait|station|monitor)/i;

const readMinutes = async (asking) => {
  const res = await adminFetch(`/admin/services/minutes?${asking}`);
  const { minutes = {} } = res.ok ? await res.json() : {};
  return minutes;
};

// A termite check picked from the catalog takes the length of the home it is booked at, and again when the home changes. True while
// that is being read: booking waits for it. A failed read gives the length in Services, never the last home's.
export function useHomeMinutes(services, setServices, customer, property) {
  const home = new URLSearchParams({ customerId: customer?.id, ...(property && { propertyId: property.id }) }).toString();
  const waits = (line) => line.id && !line.sourceEstimateId && CHECK.test(line.name || '') && line.minutesAt !== home;
  const ids = [...new Set(services.filter(waits).map((line) => line.id))].join(',');
  const asking = customer && ids ? `ids=${ids}&${home}` : '';
  useEffect(() => {
    if (!asking) return undefined;
    let live = true;
    readMinutes(asking).catch(() => ({})).then((minutes) => live && setServices((lines) => lines.map((line) => (
      waits(line) ? { ...line, duration: minutes[line.id] || line.default_duration_minutes || line.duration, minutesAt: home } : line))));
    return () => { live = false; };
  }, [asking, setServices]);
  return asking !== '';
}
