import { SERVICE_CATEGORY_LABELS } from "../../../constants/serviceCategories";

// The words the catalog uses for a service. The list and the record share them, so the same
// service never reads two ways.

// The WaveGuard badge says it, so the name does not repeat it.
export function cleanName(service) {
  return String(service?.name || "")
    .replace(/\s*WaveGuard\s*$/i, "")
    .trim();
}

export function frequencyLabel(frequency) {
  if (!frequency) return "";
  return (
    {
      monthly: "Monthly",
      every_6_weeks: "Every 6 wk",
      seasonal_feb_oct: "Seasonal (Feb–Oct)",
      bimonthly: "Bi-monthly",
      quarterly: "Quarterly",
      semiannual: "Semiannual",
      annual: "Annual",
    }[frequency] || frequency
  );
}

export function billingLabel(billing) {
  if (billing === "one_time") return "One-Time";
  if (billing === "recurring") return "Recurring";
  if (billing === "free") return "Free";
  return billing || "—";
}

// Whole dollars read "$99". A price with cents keeps them, so the price shown is the price a search finds.
const dollars = (price) => "$" + (Number.isInteger(price) ? price : price.toFixed(2));

export function priceLabel(service) {
  const price = Number(service?.base_price || 0);
  if (
    service?.pricing_type === "variable" ||
    service?.pricing_type === "quoted"
  ) {
    return price ? dollars(price) : "Variable";
  }
  return price ? dollars(price) : "—";
}

// A base price on a variable service is a starting point, so the label keeps saying so.
export function variablePriceSuffix(service) {
  if (service?.pricing_type === "variable" && Number(service?.base_price) > 0) {
    return "variable";
  }
  return "";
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

// One line under a service's name in the list.
export function serviceSummary(service) {
  return [
    billingLabel(service.billing_type),
    frequencyLabel(service.frequency),
    priceLabel(service),
    variablePriceSuffix(service),
    service.default_duration_minutes > 0 && `${service.default_duration_minutes} min`,
  ]
    .filter(Boolean)
    .join(" · ");
}
