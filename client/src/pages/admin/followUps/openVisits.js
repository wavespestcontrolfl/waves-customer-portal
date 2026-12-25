// admin-ui-standard: v1
import { addETDays, etDateString } from '../../../lib/timezone';

const byDay = (a, b) => String(b.day).localeCompare(String(a.day));

/**
 * One row per visit whose day is over and that is still open. The lists overlap: `started` also knows what a visit someone began is worth,
 * and `flagged` has the visits the evening check found, today's too, and what the office said about them. `recent` closed now still asks
 * the customer for a review; `older` no longer does.
 */
export default function openVisits({ visits = [], reviewWindowDays = 7 }, { stuckOnSite: started = [] }, flagged = []) {
  const rows = new Map();
  for (const { sourceRecordId: id, customer, employee, href, metadata } of visits) {
    rows.set(String(id), {
      id, href, name: customer?.name, technician: employee?.name,
      service: metadata.serviceType, day: metadata.scheduledDate, status: metadata.status, invoice: metadata.invoiceStatus,
    });
  }
  for (const visit of started) {
    const known = rows.get(String(visit.id)) || {
      id: visit.id, href: visit.link, name: visit.customerName,
      service: visit.serviceType, day: visit.scheduledDate, status: 'on_site', invoice: visit.invoiceStatus,
    };
    rows.set(String(visit.id), { ...known, worth: visit.estimatedPrice });
  }
  for (const visit of flagged) rows.set(String(visit.id), { ...visit, ...rows.get(String(visit.id)) });
  const since = etDateString(addETDays(new Date(), -reviewWindowDays));
  const all = [...rows.values()].sort(byDay);
  return { recent: all.filter((row) => row.day >= since), older: all.filter((row) => !(row.day >= since)) };
}
