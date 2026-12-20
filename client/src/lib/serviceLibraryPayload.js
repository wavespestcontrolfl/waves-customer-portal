import { changedFields } from "./formChanges";

// What the phone's service form saves: everything for a new service, only the changes for an old one.
export function buildMobileServicePayload({
  originalService,
  isNew,
  name,
  duration,
  pricingType,
  basePrice,
  isActive,
  closeoutPayload = {},
}) {
  const payload = {
    name: String(name || "").trim(),
    default_duration_minutes: duration === "" ? null : Number(duration),
    pricing_type: pricingType,
    is_active: isActive,
    ...closeoutPayload,
  };

  if (isNew) {
    payload.category = "other";
    payload.billing_type = "one_time";
  }

  // Variable and quoted services still use base_price as an operational
  // baseline/fallback. A mobile quick edit must not touch that value merely
  // because the fixed-price input is hidden.
  if (isNew || pricingType === "fixed") {
    payload.base_price = basePrice === "" ? null : Number(basePrice);
  }

  return isNew ? payload : changedFields(originalService, payload);
}
