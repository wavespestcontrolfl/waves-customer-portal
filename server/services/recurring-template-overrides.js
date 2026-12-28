// The completed first visit stays historical. Extension writers and coverage
// readers use the same allowlisted current service/price template, under the
// existing edit-scope gate. Overrides cannot change dates or ownership.
const featureGates = require('../config/feature-gates');
const { isAreaAddOnCatalogKey } = require('./pricing-engine/constants');

// One-time-only setup and membership add-on keys: due ONLY on the visit they
// were sold on, never cloned onto later recurring child visits or counted as
// ongoing add-on programs — even when a staff booking leaves recurring_pattern
// NULL. Single source of truth imported by admin-schedule.js, rate-review.js,
// cross-sell-rate.js, and tech-addon-prompt.js.
const ONE_TIME_ADDON_SERVICE_KEY_LIST = Object.freeze([
  'waveguard_membership',
  'waveguard_initial_setup',
  'termite_installation_setup',
  'rodent_bait_setup',
  'mud_dauber_removal',
]);
const ONE_TIME_ADDON_SERVICE_KEYS = new Set(ONE_TIME_ADDON_SERVICE_KEY_LIST);
// Whether a one-time setup/membership add-on represents physical field treatment
// requiring a tech completion note (true for installs, false for enrollment fees).
const ONE_TIME_ADDON_REQUIRES_TREATMENT_NOTE = Object.freeze({
  waveguard_membership: false,
  waveguard_initial_setup: false,
  termite_installation_setup: true,
  rodent_bait_setup: true,
  mud_dauber_removal: true,
});
const isNonTreatmentOneTimeAddonKey = (serviceKey) => Boolean(serviceKey)
  && Object.prototype.hasOwnProperty.call(ONE_TIME_ADDON_REQUIRES_TREATMENT_NOTE, serviceKey)
  && ONE_TIME_ADDON_REQUIRES_TREATMENT_NOTE[serviceKey] === false;
const isOneTimeOnlyAddonKey = (serviceKey) => ONE_TIME_ADDON_SERVICE_KEYS.has(serviceKey)
  || isAreaAddOnCatalogKey(serviceKey)
  || serviceKey === 'mosquito_misting_refill';
function defaultAddonRecurringPattern(serviceKey, requestedPattern = null) {
  if (serviceKey && ONE_TIME_ADDON_SERVICE_KEYS.has(serviceKey)) return 'one_time';
  return requestedPattern || null;
}
const PRICE_SERVICE_SERVICE_KEYS = [
  'service_type', 'service_id', 'service_key_snapshot', 'service_category_snapshot', 'is_callback',
];
const PRICE_SERVICE_PRICE_KEYS = [
  'estimated_price', 'primary_line_price',
  'discount_type', 'discount_amount', 'discount_dollars',
  'discount_id', 'discount_name',
  'discount_service_key_filter', 'discount_service_category_filter', 'discount_max_dollars',
  'line_discount_id', 'line_discount_name', 'line_discount_type',
  'line_discount_amount', 'line_discount_dollars',
];
const PRICE_SERVICE_OVERRIDE_KEYS = new Set([...PRICE_SERVICE_SERVICE_KEYS, ...PRICE_SERVICE_PRICE_KEYS]);

function parseTemplateOverrides(raw) {
  let value = raw;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return null; }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const filtered = {};
  for (const [key, val] of Object.entries(value)) {
    if (PRICE_SERVICE_OVERRIDE_KEYS.has(key)) filtered[key] = val;
  }
  return Object.keys(filtered).length > 0 ? filtered : null;
}

function overlayRecurringTemplateOverrides(parent, cols) {
  if (!parent || !cols?.recurring_template_overrides) return parent;
  if (!featureGates.isEnabled('editApptPriceServiceScope')) return parent;
  const overrides = parseTemplateOverrides(parent.recurring_template_overrides);
  if (!overrides) return parent;
  return { ...parent, ...overrides };
}

module.exports = { PRICE_SERVICE_SERVICE_KEYS, PRICE_SERVICE_PRICE_KEYS, PRICE_SERVICE_OVERRIDE_KEYS,
  ONE_TIME_ADDON_SERVICE_KEY_LIST, ONE_TIME_ADDON_SERVICE_KEYS, ONE_TIME_ADDON_REQUIRES_TREATMENT_NOTE,
  isNonTreatmentOneTimeAddonKey, isOneTimeOnlyAddonKey, defaultAddonRecurringPattern,
  parseTemplateOverrides, overlayRecurringTemplateOverrides };
