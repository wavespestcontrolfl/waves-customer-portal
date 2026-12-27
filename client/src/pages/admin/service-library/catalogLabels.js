import { SERVICE_CATEGORY_LABELS } from "../../../constants/serviceCategories";

// The words the catalog uses for a service. The list and the record share them, so the same
// service never reads two ways.

// The WaveGuard badge says it, so the name does not repeat it.
export function cleanName(service) {
  return String(service?.name || "")
    .replace(/\s*WaveGuard\s*$/i, "")
    .trim();
}

export function categoryLabel(value) {
  return SERVICE_CATEGORY_LABELS[value] || value || "—";
}

// What holds a service the server would not archive: the counts it sends with the refusal
// (getServiceReferences). A visit counts while it is open, past due ones too, and a visit or an
// add-on that only names the service is told apart from one linked to it. Past visits never hold it.
const HOLDS = [
  ["scheduled_services", "open visit", "open visits"],
  ["scheduled_services_by_type", "open visit that names it", "open visits that name it"],
  ["scheduled_service_addons", "add-on on an open visit", "add-ons on open visits"],
  ["scheduled_service_addons_by_name", "add-on on an open visit that names it", "add-ons on open visits that name it"],
  ["service_addons_as_parent", "add-on offered with it", "add-ons offered with it"],
  ["service_addons_as_addon", "service that offers it as an add-on", "services that offer it as an add-on"],
  ["service_package_items", "package", "packages"],
  ["service_discount_rules", "discount rule", "discount rules"],
  ["discounts_by_service_key", "discount", "discounts"],
];

export function stillUsedBy(references) {
  const held = HOLDS.filter(([key]) => Number(references?.[key]) > 0).map(
    ([key, one, many]) => `${Number(references[key])} ${Number(references[key]) === 1 ? one : many}`,
  );
  if (held.length === 0) return "";
  const last = held.pop();
  return "still used by " + (held.length ? held.join(", ") + " and " + last : last);
}
