// admin-ui-standard: v1
// Plain words for the stored price settings (owner 2026-12-22): a title for each setting, a label
// and a unit for each number, and a size range in place of a bare limit. Only what is shown changes;
// every save still sends the stored shape. A name with no entry here reads as its stored words.
const TITLES = {
  pest_base: "Regular visit", pest_footprint: "Home size", pest_features: "Yard and pool", pest_property_type: "Home type",
  pest_service_costs: "Our cost per visit", pest_roach: "Old roach settings", pest_membership: "Membership fee", waveguard_membership: "Membership fee",
  lawn_pricing_v2: "Lawn price rules",
  ts_material_rates: "Material cost, a year", ts_monthly_floors: "Lowest monthly price", ts_access_time: "Extra time for access", ts_frequencies: "Visits a year",
  palm_pricing: "Palm injections",
  mosquito_base_prices: "Price per visit, older quotes only", mosquito_lot_sizes: "Lot sizes, older quotes only", mosquito_visits: "Visits a year", mosquito_pressure: "Harder yards, added", mosquito_misting_pricing: "Misting systems",
  termite_install: "Installation cost", termite_monitoring: "Station checks", termite_annual_plan: "Yearly plan", termite_perimeter: "Harder homes", termite_bond: "Bond, per quarter", termite_rental: "Station rental",
  rodent_bait_brackets: "Bait stations, per visit", rodent_setup_fee: "Bait setup fee", rodent_inspection: "Inspection", rodent_sanitation: "Cleanup", rodent_bundles: "Bundles",
  rodent_guarantee: "Yearly guarantee", rodent_waveguard: "WaveGuard rules", rodent_dead_animal_removal: "Dead rodent removal", rodent_trapping: "Trapping",
  rodent_trap_only_retainer: "Trap checks plan", rodent_wire_mesh: "Wire mesh", rodent_bird_boxes: "Roof covers",
  onetime_recurring_discount: "Discount for regular customers", onetime_pest: "Pest visit", onetime_lawn: "Lawn visit", onetime_urgency: "Rush jobs", onetime_mosquito: "Mosquito visit",
  onetime_trenching: "Trenching", onetime_boracare: "Bora-Care", onetime_preslab: "Pre-slab termite treatment", onetime_exclusion: "Exclusion", onetime_german_roach: "German roach",
  onetime_bed_bug: "Bed bugs", onetime_flea: "Fleas", onetime_wdo: "WDO inspection", onetime_foam: "Termite foam", onetime_plugging: "Lawn plugs", onetime_topdress: "Top dressing",
  onetime_dethatch: "Dethatching", area_addon_pricing: "Area add-ons",
  waveguard_tiers: "Tiers", waveguard_caps: "Most a discount can be", waveguard_discount_caps: "Most a discount can be", ach_discount: "Bank payment discount, retired", waveguard_qualifying: "Services that count", waveguard_ach: "Bank payment discount",
  global_labor_rate: "Labor", global_drive_time: "Drive time", global_admin_annual: "Office cost", global_margin_floor: "Lowest margin", global_margin_target_ts: "Trees & shrubs margin",
  global_conditional_ceiling: "Extra material limit", global_processing: "Card processing", estimate_deposit: "Deposit", estimate_card_hold: "No-show fee", inspection_credit: "Inspection credit",
};
export const settingTitle = (config) => TITLES[config.config_key] || config.name;

// By full path first, then by the last name in it.
const LABELS = {
  "mosquito_visits.seasonal9": "Seasonal plan", "mosquito_visits.monthly12": "Monthly plan",
  "pest_service_costs.direct_service_cost": "On site", "pest_service_costs.fully_allocated_cost": "With drive time",
  "waveguard_caps.composite_cap": "All discounts together", "waveguard_discount_caps.composite_cap": "All discounts together", "ach_discount.percentage": "Discount", "waveguard_ach.percentage": "Discount",
  "onetime_boracare.bc_gal": "Cost per gallon", "onetime_boracare.bc_cov": "Sq ft per gallon", "onetime_boracare.bc_equip": "Equipment", "onetime_preslab.ps_equip": "Equipment", "onetime_preslab.warranty_extended": "Longer warranty",
  "onetime_lawn.fungicide_floor": "Lowest price, fungus", "onetime_lawn.recurringPerAppMultiplier": "Times the regular price",
  "pest_base.base": "Starting price", "pest_base.floor": "Lowest price", "pest_base.enforce_floor_post_discount": "Keep the lowest price after discounts",
  "pest_base.initial_roach": "", // its three lists name themselves
  "pest_base.initial_roach.german": "German roach, first visit", "pest_base.initial_roach.regular": "Other roaches, first visit",
  "pest_base.initial_roach.regular_standalone": "Other roaches, no regular plan", "pest_base.initial_roach.display": "Name on the estimate",
  "pest_base.initial_roach.display.german": "German roach", "pest_base.initial_roach.display.regular": "Other roaches", "pest_base.initial_roach.display.regular_standalone": "Other roaches, no regular plan",
  "global_labor_rate.value": "Per hour", "global_drive_time.value": "Per visit", "global_admin_annual.value": "Per service, a year", "global_margin_floor.value": "Share of the price",
  "global_margin_target_ts.value": "Share of the price", "global_conditional_ceiling.value": "Per property, a year", "global_processing.value": "Share of the price", "rodent_setup_fee.value": "Fee",
  "estimate_deposit.oneTimeAmount": "One-time work", "estimate_deposit.recurringAmount": "Regular plan", "estimate_card_hold.noShowFeeAmount": "Fee", "estimate_card_hold.cancelWindowHours": "Hours to cancel free",
  "inspection_credit.amount": "Credit", "inspection_credit.creditableWithinDays": "Days to use it", "rodent_inspection.creditable_within_days": "Days to use it as credit",
  "rodent_inspection.waive_if_approved_total_over": "Free when the job is over",
  "termite_annual_plan.setup_first_stations": "Stations at the first setup price", "termite_annual_plan.setup_per_station_after": "Setup, each station after those",
  "termite_annual_plan.match_min_with_pest": "Lowest matched price, with quarterly pest", "termite_annual_plan.match_min_alone": "Lowest matched price, without it",
  "termite_annual_plan.bracket_floor": "Stations in the starting price", "termite_annual_plan.annual_base": "Starting price, a year", "termite_annual_plan.annual_step": "Each step up, a year",
  "termite_monitoring.base_monthly": "Starting price, a month", "termite_monitoring.step_monthly": "Each step up, a month",
  "onetime_flea.exterior.tiers.min": "From, sq ft", "onetime_flea.exterior.tiers.max": "To, sq ft",
  "ts_material_rates.fixed": "Every property", "ts_material_rates.palm_per_palm_annual": "Per palm", "mosquito_pressure.cap": "Most it can multiply", "onetime_plugging.labor_per_plugs": "Plugs per hour of labor",
  "termite_install.follow_up_visit_reserve": "Extra visits a year", "rodent_bait_brackets.extension": "Bigger homes", "rodent_bait_brackets.extension.per_sq_ft": "Each step, sq ft", "onetime_topdress.eighth_delivery_rate": "Eighth inch: delivery per 1,000 sq ft",
  "onetime_topdress.quarter_delivery_rate": "Quarter inch: delivery per 1,000 sq ft", "onetime_topdress.eighth_sand_rate": "Eighth inch: sand rate", "onetime_topdress.quarter_sand_rate": "Quarter inch: sand rate",
  "rodent_bait_brackets.brackets": "By home size", "onetime_wdo.brackets": "By home size", "onetime_wdo.prior_brackets": "Before the current price",
  "onetime_exclusion.minimums_by_home_sqft": "Lowest price by home size", "pest_footprint.breakpoints": "Change per visit",
  "onetime_preslab.minimums_standalone": "Lowest price, on its own", "onetime_preslab.minimums_builderBatch": "Lowest price, builder batch", "onetime_preslab.minimums_sameTripAddOn": "Lowest price, same trip",
};
const NAMES = {
  trees_heavy: "Heavy trees", trees_moderate: "Some trees", shrubs_heavy: "Heavy shrubs", shrubs_moderate: "Some shrubs", shrubs_light: "Few shrubs", townhome_end: "End townhome", townhome_interior: "Inside townhome",
  included_followups: "Follow-ups included", emergency_minimum_surcharge: "Emergency, at least", emergency_multiplier: "Emergency", exclude_from_pct_discount: "No percent off", flat_credit_per_palm: "Credit per palm", flat_credit_min_tier: "Credit starts at",
  minFootprintExclusive: "Over, sq ft", maxFootprintExclusive: "Under, sq ft",
  base: "Starting price", floor: "Lowest price", minimum: "Lowest price", min_job_price: "Lowest price", minimumPerVisit: "Lowest price per visit", min_per_visit: "Lowest price per visit",
  monthly12: "12 visits a year", seasonal9: "9 visits a year", per_visit: "Per visit", price: "Price", adj: "Change", term_1yr: "1 year", term_5yr: "5 years", term_10yr: "10 years",
  bracket_stations: "Stations per step", min_services: "Services needed", tier_qualifier: "Tier qualifier", waived_with_prepay: "Free when paid for the year", visits_per_year: "Visits a year", visitsPerYear: "Visits a year",
  extra_callback_rate: "Extra visit", serviceCallNoPlan: "Service call without a plan", alone: "On its own", on_site_min: "On site", setupMin: "Setup", minPer1000: "Per 1,000 sq ft", materialPer1000: "Material per 1,000 sq ft", material_per_1k: "Material per 1,000 sq ft",
  XL: "Extra large", SMALL: "Small", QUARTER: "Quarter acre", THIRD: "Third of an acre", HALF: "Half acre", ACRE: "Acre", rate_per_linear_foot: "Per foot", per_lf_dirt: "Per foot, dirt", per_lf_concrete: "Per foot, concrete",
  margin_divisor: "Cost share of the price", setup_charge: "Setup", setup_fee: "Setup", max_sqft: "Up to, sq ft", max_sq_ft: "Up to, sq ft", maxSqFt: "Up to, sq ft",
};
const words = (key) => {
  if (/\s/.test(key)) return key; // already a sentence
  const text = String(key).replace(/sq_?ft/gi, " sq ft ").replace(/_/g, " ").replace(/([a-z])([A-Z0-9])/g, "$1 $2").replace(/\s+/g, " ").trim().toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
};
export const fieldLabel = (configKey, path) => LABELS[[configKey, ...path].join(".")] ?? NAMES[path.at(-1)] ?? words(path.at(-1));

// Written for the people who keep the setting, not prices: they stay in "Edit as text".
const NOTES = ["note", "description", "unit", "semantics", "pricingVersion", "pricing_model", "pricingMode"];
export const isShown = (key) => !NOTES.includes(key);

// Dollars only where the name says so. A share, a multiplier, a count or a time stays the stored number.
const MONEY = /price|fee|floor|minimum|cost|amount|charge|credit|surcharge|^base|^adj$|_base$|_step$|^per_visit$|per_lf|per_linear_foot|^monthly$|step_monthly|setup_per_station|callback_rate|serviceCall|materialPer|_equip$|^alone$|^renewal$|initial$|followup$|debris_per_cuft|per_sqft$/i;
const NOT_MONEY = /multiplier|factor|divisor|percent|pct|(?<!dis)count|_oz|minutes|hours|hrs|days|warranty|margin|link_|semantics|base_tank|bracket_floor|min_tier|usage_step|within|temp|depth|ratio|stations_per/i;
const ALL_MONEY = ["pest_features", "pest_property_type", "mosquito_base_prices", "rodent_guarantee", "rodent_bird_boxes", "termite_bond"];
const SOME_MONEY = {
  onetime_boracare: /^bc_gal$/,
  ts_monthly_floors: /^(light|standard)$/, onetime_mosquito: /^(XL|LARGE|SMALL|ESTATE|STANDARD|OVER_ACRE|ACRE_CLASS|dunkAddOn|stationAddOn)$/, onetime_exclusion: /^(simple|moderate|advanced|inspection)$/,
  palm_pricing: /^(nutrition|insecticide_\w+|min_per_visit|v2_min_per_visit_\w+)$/, global_labor_rate: /^value$/, global_admin_annual: /^value$/, global_conditional_ceiling: /^value$/, rodent_setup_fee: /^value$/,
  rodent_inspection: /^waive_if_approved_total_over$/, ts_material_rates: /^(fixed|per_tree|palm_per_palm_annual|callback_reserve_per_visit)$/, onetime_preslab: /^warranty_extended$/, pest_service_costs: /^rate_per_hour$/,
  termite_install: /_bait$|^(misc|labor_material)_per_station$/, mosquito_misting_pricing: /^partsReservePerMonth$/, onetime_topdress: /_rate$/, onetime_dethatch: /^material_per_1k$/, area_addon_pricing: /^adminPerJob$/,
  lawn_pricing_v2: /^(6|9|12|laborRateLoaded|adminAnnualDefault|(fusilade|surfactant|recognition)Per1000|perApp\w+|\w+ReservePerVisit\w*)$/, onetime_bed_bug: /^(laborRate|roomMaterialAllowance)$/,
};
const MONEY_GROUPS = /^(floors|minimums|roomRates|sqftRates|inHouseEquipmentFee|residualAddOn|additionalFollowUpPrice)$/;
const TIMES_ONLY = ["onetime_urgency", "termite_perimeter", "mosquito_pressure", "ts_access_time", "waveguard_caps", "waveguard_discount_caps"];
const isMoney = (configKey, path) => {
  const key = String(path.at(-1));
  if (TIMES_ONLY.includes(configKey) || path.some((part) => /multipliers|volume_discounts/.test(part))) return false;
  return ALL_MONEY.includes(configKey) || Boolean(SOME_MONEY[configKey]?.test(key)) || MONEY_GROUPS.test(path.at(-2)) || (MONEY.test(key) && !NOT_MONEY.test(key));
};

// The unit beside a number: dollars, minutes, a multiple, or a share, which reads as a percent.
// Hours, days, ounces, feet and counts are in the label.
const SIZES = ["sqft", "max_sqft", "max_sq_ft", "maxSqFt"];
const MINUTES = /minutes|[a-z](_min|Min)$|^minPer1000$/i;
const TIMES = /multiplier|factor|markup|^density_|^cap$/i;
const SHARE = /discount$|^percentage$|margin|ratio$|_cap$|pct$|replacement_rate$|_per_half_ft$/i;
const UNITS = {
  waveguard_caps: "share", waveguard_discount_caps: "share", global_drive_time: "min", ts_access_time: "min", onetime_urgency: "times", termite_perimeter: "times",
  global_margin_floor: "share", global_margin_target_ts: "share", global_processing: "share", pest_roach: "share",
};
export const unitOf = (configKey, path) => {
  const key = String(path.at(-1));
  if (isMoney(configKey, path)) return "money";
  if (UNITS[configKey]) return UNITS[configKey];
  if (SIZES.includes(key)) return "limit";
  if (MINUTES.test(key) || path.some((part) => /minutes$/i.test(part))) return "min";
  if (TIMES.test(key) || path.some((part) => /multipliers|volume_discounts/i.test(part))) return "times";
  return configKey === "mosquito_pressure" || SHARE.test(key) ? "share" : "";
};
const numberText = (value) => value.toLocaleString("en-US", { minimumFractionDigits: value % 1 ? 2 : 0, maximumFractionDigits: 6 });
// A share is stored as 0.15, and shown and typed as a percent: 15. toFixed drops the noise of the
// division, so 15 is stored as 0.15 and 52.94 as 0.5294.
export const isPercent = (unit) => unit === "share" || unit === "percent";
export const toTyped = (value, unit) => isPercent(unit) ? Number((value * 100).toFixed(4)) : value;
export const toStored = (typed, unit) => isPercent(unit) ? Number((typed / 100).toFixed(6)) : typed;
// 0.2 in a percent box is most likely the old way to write 20%, and no price share is 100% or more.
// A share that is already under 1% can be changed to another small one.
export const percentProblem = (typed, stored) => typed === 0 || (typed >= 1 && typed < 100) || (typed > 0 && typed < 1 && stored > 0 && stored < 0.01) ? "" : "Type a percent, such as 20 for 20%";
export const valueText = (value, unit) => {
  if (unit === "money") return `${value < 0 ? "-" : ""}$${numberText(Math.abs(value))}`;
  if (unit === "limit") return value >= 999999 ? "Any size" : `${numberText(value)} sq ft`;
  if (isPercent(unit)) return `${numberText(toTyped(value, unit))}%`;
  return numberText(value) + ({ min: " min", times: "×" }[unit] || "");
};

// The first prices of a setting, for its closed row: "Starting price $112 · Lowest price $89".
export const settingFacts = ({ config_key: configKey, data }) => Object.entries(data && !Array.isArray(data) ? data : {})
  .map(([key, value]) => [key, value, unitOf(configKey, [key])])
  .filter(([key, value, unit]) => isShown(key) && typeof value === "number" && unit).slice(0, 2)
  .map(([key, value, unit]) => `${fieldLabel(configKey, [key])} ${valueText(value, unit)}`).join(" · ");

// Groups that all hold the same one or two numbers read as one table: a row for each group.
export const sharedColumns = (groups) => {
  const keys = groups.map((group) => Object.entries(group).filter(([key]) => isShown(key)));
  const names = keys[0]?.map(([key]) => key) || [];
  const same = keys.every((entries) => entries.length === names.length && entries.every(([key, value], index) => key === names[index] && typeof value !== "object"));
  return groups.length > 1 && names.length > 0 && names.length < 3 && same ? names : null;
};

// Every label a setting shows, for search.
export const labelsIn = (configKey, value, path = []) => value && typeof value === "object" ? Object.entries(value).filter(([key]) => isShown(key)).flatMap(([key, inner]) => {
  const at = [...path, Array.isArray(value) ? Number(key) : key];
  return [Array.isArray(value) ? "" : fieldLabel(configKey, at), ...labelsIn(configKey, inner, at)];
}) : [];

// How many rows a setting shows: a long one starts closed, so the page can be scanned by title.
export const rowCount = (value) => value && typeof value === "object" ? (sizeKey([value]) ? 1 : Object.entries(value).reduce((sum, [key, inner]) => sum + (isShown(key) ? rowCount(inner) : 0), 0)) : 1;
export const listText = (list) => list.map((item) => typeof item === "number" ? item.toLocaleString("en-US") : words(item)).join(", ");

export const sizeKey = (rows) => SIZES.find((key) => rows.every((row) => row && typeof row === "object" && key in row));
const limitOf = (row, key) => { const limit = row[key] === null || row[key] === "Infinity" ? Infinity : Number(row[key]); return limit >= 999999 ? Infinity : limit; };
const feet = (value) => value.toLocaleString("en-US");
// The two ways the price engine reads a limit: roach prices stop below it (2501 covers 2,500), the
// others include it. Pest home sizes slide between the sizes, so a row there names one size.
export function sizeLabel(configKey, rows, index, key) {
  const limit = limitOf(rows[index], key);
  if (configKey === "pest_footprint") return `${feet(limit)} sq ft`;
  const below = configKey === "pest_base";
  const before = index > 0 ? limitOf(rows[index - 1], key) : 0;
  // 2501 "below" and 2500 "up to" are the same edge.
  const upTo = (value) => below && value % 10 === 1 ? { edge: value - 1, included: true } : { edge: value, included: !below };
  if (limit === Infinity && !index) return "Any size";
  if (limit === Infinity) { const { edge, included } = upTo(before); return `${included ? "Over" : "From"} ${feet(edge)} sq ft`; }
  const { edge, included } = upTo(limit);
  if (!index) return `${included ? "Up to" : "Under"} ${feet(edge)} sq ft`;
  const from = upTo(before);
  return `${feet(from.included ? from.edge + 1 : from.edge)} to ${feet(included ? edge : edge - 1)} sq ft`;
}
