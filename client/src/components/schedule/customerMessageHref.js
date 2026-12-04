// Builds the read-only deep link to Messages for a schedule stop without
// prefilling a draft or sending anything. Passing customerId alongside phone
// keeps technician route-scoping valid on /api/admin/communications.

const COMMS_ROUTE_PATH = ['', 'admin', 'communications'].join('/');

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

export function navigateToCustomerMessages(navigate, service, options) {
  if (typeof navigate !== 'function') return false;
  const href = customerMessageHref(service, options);
  if (!href) return false;
  navigate(href);
  return true;
}
