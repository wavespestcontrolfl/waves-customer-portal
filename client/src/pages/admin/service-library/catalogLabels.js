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
