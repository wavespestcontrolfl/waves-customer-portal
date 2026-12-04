// Builds the read-only deep link and in-place message target for a schedule
// stop without prefilling a draft or sending anything. Passing customerId
// alongside phone keeps technician route-scoping valid on /api/admin/communications.
import { stopSubtitle } from './timeWindow';

const COMMS_ROUTE_PATH = ['', 'admin', 'communications'].join('/');

function firstTrimmed(values) {
  for (const v of values) {
    const s = String(v ?? '').trim();
    if (s) return s;
  }
  return '';
}

// The stop's customer phone, as every schedule action reads it (Message, the stop menu's Call).
export function stopPhone(service) {
  return String(service?.customerPhone || service?.customer_phone || service?.phone || '').trim();
}

export function customerMessageHref(service, { requireCustomerId = false } = {}) {
  const phone = stopPhone(service);
  if (!phone) return null;

  const customerId = String(
    service?.customerId || service?.customer_id || '',
  ).trim();
  if (requireCustomerId && !customerId) return null;

  const params = new URLSearchParams({ phone });
  if (customerId) params.set('customerId', customerId);
  return `${COMMS_ROUTE_PATH}?${params.toString()}`;
}

export function buildScheduleMessageTarget(svc, isAdminRole) {
  if (!svc || !customerMessageHref(svc, { requireCustomerId: !isAdminRole })) return null;
  const id = firstTrimmed([svc.customerId, svc.customer_id]) || null;
  const phone = firstTrimmed([svc.customerPhone, svc.customer_phone, svc.phone]);
  const firstName = firstTrimmed([svc.customerName, svc.customer_name]);
  const greetingFirstName = id ? (firstTrimmed([svc.customerFirstName]) || null) : null;
  return {
    customer: { id, firstName, lastName: '', phone },
    greetingFirstName,
    subtitle: stopSubtitle(svc),
  };
}
