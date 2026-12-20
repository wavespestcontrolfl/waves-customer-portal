// Links that open the Estimates page for one customer or one estimate.
export function customerEstimateHref(customer) {
  const params = new URLSearchParams();
  const customerId = customer?.id || customer?.customerId;
  if (customerId) params.set("customerId", customerId);
  const fullName = `${customer?.firstName || ""} ${customer?.lastName || ""}`.trim() || customer?.name || "";
  if (customer?.address) params.set("address", customer.address);
  if (fullName) params.set("customerName", fullName);
  if (customer?.phone) params.set("customerPhone", customer.phone);
  if (customer?.email) params.set("customerEmail", customer.email);
  const query = params.toString();
  return query ? `/admin/estimates?${query}` : "/admin/estimates";
}

// The staff page for one estimate (the Estimates workspace, scrolled to it).
// Staff-only: it is an admin route, never the customer's token link.
export function adminEstimateHref(estimateId) {
  return `/admin/estimates?estimateId=${encodeURIComponent(estimateId)}`;
}
