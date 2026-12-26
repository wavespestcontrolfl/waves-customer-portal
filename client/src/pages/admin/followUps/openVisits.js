// admin-ui-standard: v1
import { addETDays, etDateString } from '../../../lib/timezone';

const byDay = (a, b) => String(b.day).localeCompare(String(a.day));

/**
 * One row per visit whose day is over and that is still open. The lists overlap: `started` also knows what a visit someone began is worth,
 * and `flagged` has the visits the evening check found, today's too, and what the office said about them. `recent` closed now still asks
 * the customer for a review; `older` no longer does. `noArrival` has no arrival on record: move it, or close it if it was done.
 */
export default function openVisits({ visits = [], reviewWindowDays = 7 }, { stuckOnSite: started = [] }, flagged = []) {
  const rows = new Map();
  for (const { sourceRecordId: id, customer, employee, href, metadata } of visits) {
    rows.set(String(id), {
      id, href, name: customer?.name, technician: employee?.name,
      service: metadata.serviceType, day: metadata.scheduledDate, status: metadata.status, invoice: metadata.invoiceStatus, arrived: metadata.arrived,
      // Move keeps the visit's length, its technician and its customer.
      customerId: customer?.id, technicianId: employee?.id,
      windowStart: metadata.windowStart, windowEnd: metadata.windowEnd, estimatedDuration: metadata.estimatedDuration,
    });
  }
  for (const visit of started) {
    const known = rows.get(String(visit.id)) || {
      id: visit.id, href: visit.link, name: visit.customerName,
      service: visit.serviceType, day: visit.scheduledDate, status: 'on_site', invoice: visit.invoiceStatus, arrived: true,
    };
    rows.set(String(visit.id), { ...known, worth: visit.estimatedPrice });
  }
  for (const visit of flagged) rows.set(String(visit.id), { ...visit, ...rows.get(String(visit.id)) });
  const since = etDateString(addETDays(new Date(), -reviewWindowDays));
  const all = [...rows.values()].sort(byDay);
  const there = all.filter((row) => row.arrived !== false);
  return { recent: there.filter((row) => row.day >= since), older: there.filter((row) => !(row.day >= since)), noArrival: all.filter((row) => row.arrived === false) };
}
