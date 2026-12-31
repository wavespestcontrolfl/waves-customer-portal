import { leadServiceAddress } from "../../../utils/format-address";

// Opens the estimate builder filled in from a lead.
export function leadEstimateParams(lead) {
  const params = new URLSearchParams({
    tab: "new",
  });
  const customerName = [lead.first_name, lead.last_name]
    .filter(Boolean)
    .join(" ")
    .trim();
  if (lead.id) params.set("leadId", lead.id);
  if (customerName) params.set("customerName", customerName);
  if (lead.phone) params.set("customerPhone", lead.phone);
  if (lead.email) params.set("customerEmail", lead.email);
  const address = leadServiceAddress(lead);
  if (address) params.set("address", address);
  if (lead.service_interest)
    params.set("serviceInterest", lead.service_interest);
  return params;
}
export const leadEstimateHref = (lead) => `/admin/pipeline?${leadEstimateParams(lead)}`;
