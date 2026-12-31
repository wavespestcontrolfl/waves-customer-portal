// Typed findings rules shared by the office Complete Service form
// (pages/admin/SchedulePage.jsx) and the tech Fast Complete sheet: each
// mirrors a server rule (server/services/service-report/activity-indicators.js)
// so a person gets the prompt before /complete refuses. Moved here from
// SchedulePage.jsx unchanged, so the tech bundle never imports that module.
import { formatMeasuredAmount } from "./mix-amount";
import { isPerGallonUnit, tankOwnerRow } from "./product-rate-prefill";

// Whether a typed findings field is required for the CURRENT values —
// static `required` plus the schema's conditional `requiredUnless`
// metadata ({ field, value } or { field, values }: required exactly when
// the named sibling field holds a non-empty value other than `value` /
// outside `values`). Mirrors the server's conditional enforcement so the
// tech gets the normal pre-submit prompt instead of a post-submit 422
// (Codex P2).
export function typedFieldRequiredNow(field, values) {
  const rule = field?.requiredUnless;
  if (rule?.field) {
    const driver = String(values?.[rule.field] ?? "").trim();
    if (!driver) return Boolean(field?.required);
    const excluded = Array.isArray(rule.values) ? rule.values : [rule.value];
    const parts = driver.split(",").map((s) => s.trim()).filter(Boolean);
    return parts.length > 0 && !parts.every((part) => excluded.includes(part));
  }
  return Boolean(field?.required);
}

// Mirrors the server's final-score vs findings cleared-boundary rule
// (validateActivityScoreConsistency / activity_score_inconsistent): a
// pinned nonzero score beside cleared evidence — or a pinned 0 beside
// positive evidence — would publish a headline that says the opposite of
// the findings card. Returns the conflict message or null.
const TYPED_SCORE_CLEARED_SELECT = {
  flea: { field: "evidence_level", cleared: "None observed" },
  german_roach_knockdown: { field: "activity_level", cleared: "None observed" },
  palmetto_roach_knockdown: { field: "activity_level", cleared: "None observed" },
};
export function typedActivityScoreConflict(schemaType, values, score) {
  if (score == null) return null;
  const rule = TYPED_SCORE_CLEARED_SELECT[schemaType];
  if (!rule) return null;
  const selected = String(values?.[rule.field] ?? "").trim();
  if (!selected) return null;
  if (selected === rule.cleared && score > 0) {
    return `Activity score ${score} conflicts with "${rule.cleared}" — set the score to 0 or update the recorded level`;
  }
  if (selected !== rule.cleared && score === 0) {
    return `Activity score 0 conflicts with the recorded level (${selected}) — select "${rule.cleared}" or use a nonzero score`;
  }
  return null;
}

// Typed zero states whose renderer refuses generated copy at completion —
// buildTodaysResult keeps the fixed template for them, so Generate must
// hold: the tech would review (and the business be billed for) prose the
// report never publishes. Bait/trap gauges refuse on a zero score; flea,
// knockdown, and mosquito stories refuse on their cleared/none-observed
// states (codex r43/r44 bait rule, generalized in r45).
export function typedZeroStateRefusesBody(type, values, score) {
  // Story lanes (exclusion/inspection) consume the reviewed body in their
  // own branches at every score, so a generation is never wasted there.
  if (type === "rodent_exclusion" || type === "rodent_inspection") return false;
  if (type === "mosquito_event") return String(values?.activity_level ?? "") === "None observed";
  // Derived from the renderer's refusal rule rather than an enumeration
  // (codex r48): buildTodaysResult keeps the fixed template on a zero
  // indicator score for EVERY gauge lane (bait/trapping, bed bug,
  // cockroach, termite inspection, wildlife trapping, knockdowns, flea) —
  // a non-gauge schema never carries a score, so the check is safe
  // unconditionally.
  if (score === 0) return true;
  // Cleared select states refuse the same way when no score is pinned —
  // reuse the shared cleared-boundary map instead of re-listing the lanes.
  const rule = TYPED_SCORE_CLEARED_SELECT[type];
  if (rule && score == null) return String(values?.[rule.field] ?? "") === rule.cleared;
  // Non-gauge cleared states keep the fixed template in buildTodaysResult's
  // zeroSeverity branch (severity / activity_level "None observed" or
  // "No activity") — Generate must hold for them too (codex r66).
  const clearedSelect = String(values?.severity ?? values?.activity_level ?? "").trim();
  if (clearedSelect === "None observed" || clearedSelect === "No activity") return true;
  return false;
}

// The typed area fields that record where product went down (a migrated
// draft may also carry the lane's legacy generic chips).
export const TREATMENT_AREA_FIELD_KEYS = ["areas_treated", "spot_treatment_areas", "treatment_zones"];

// Per-product treatment areas are multi-select but stored as ONE
// comma-joined string in the existing applicationArea field
// ("Kitchen, Bathrooms") so drafts, the submit payload, and the
// service_products.application_area column keep their shape — only the
// picker UI changed. Area labels are a controlled chip vocabulary and
// never contain commas.
export function parseApplicationAreas(value) {
  return String(value || "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

export function typedTreatmentAreaField(schema) {
  return (schema?.fields || []).find((field) => TREATMENT_AREA_FIELD_KEYS.includes(field?.key)) || null;
}
export function completionAreasForTypedFindings({ typedAreaKey, findingsValues, genericAreas }) {
  if (!typedAreaKey) return genericAreas || [];
  const typedAreas = parseApplicationAreas(findingsValues?.[typedAreaKey]);
  // Drafts saved before a lane gained its typed area field carry only the
  // generic list. Preserve that scope until the technician picks a typed
  // value; new typed selections remain authoritative once present.
  return typedAreas.length ? typedAreas : (genericAreas || []);
}

// The typed forms whose completion records no treated place at all: the
// office form hides its places for them (their own work fields say what was
// done where).
export const TYPED_TYPES_WITHOUT_PLACES = [
  "rodent_trapping", "rodent_exclusion", "rodent_sanitation",
  "rodent_inspection", "rodent_bait_station", "bed_bug",
];

// The typed forms the bait station map (station-map-v1) records stations for,
// each with its program's registry: the full form's station step posts a
// check for every active station of the program (an untouched map records
// each one "ok"). Must match the server's stationProgramForProfile, which
// /complete syncs against. The Fast Complete sheet carries no map, so the tech
// page keeps these visits on the full form while the tech's map is on.
export const STATION_TYPE_PROGRAM = Object.freeze({
  termite_bait_station: "termite",
  rodent_bait_station: "rodent",
  rodent_trapping: "trapping",
});

// Whether a typed form's visit records treated places on the full form's own
// picker: never one whose places are its own work fields (above), and a
// termite bait station visit only when something went down other than bait
// (the full form's spray evidence).
export function typedFormTakesPlaces(type, { sprayed = false } = {}) {
  if (TYPED_TYPES_WITHOUT_PLACES.includes(type)) return false;
  return type !== "termite_bait_station" || sprayed;
}

// Follow-up-only trap actions a declared Initial setup cannot carry —
// mirrors SETUP_INCOMPATIBLE_TRAP_ACTIONS in
// server/services/service-report/activity-indicators.js.
export const SETUP_INCOMPATIBLE_TRAP_ACTIONS = [
  "Traps reset",
  "Traps moved",
  "Traps replaced",
  "Bait/lure refreshed",
  "Damaged or missing traps found",
  "All traps removed (final check)",
];

function parseOptionalCount(raw) {
  if (raw == null || String(raw).trim() === "") return null;
  const s = String(raw).trim();
  return /^\d{1,4}$/.test(s) ? Number(s) : null;
}

function expectedTrapCount(values, priorTrapsSet) {
  const prior = parseOptionalCount(priorTrapsSet);
  if (prior > 0) return prior;
  const checked = parseOptionalCount(values?.traps_checked);
  return checked > 0 ? checked : null;
}

function isFinalTrapRemovalChecked(values) {
  const joined = `${values?.trap_actions ?? ""},${values?.exclusion_work_completed ?? ""}`.toLowerCase();
  return joined.includes("all traps removed (final check)");
}

function hasRodentBaitRefill(values) {
  if (!values || typeof values !== "object") return false;
  if (String(values.bait_replaced ?? "").trim().toLowerCase() === "yes") return true;
  return String(values.station_actions ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .includes("refilled");
}

const NO_PESTICIDE_ELIGIBLE_KEYS = new Set([
  "bed_bug_treatment",
  "bed_bug_heat_treatment",
  "bee_wasp_removal",
  "honey_bee_removal",
  "rodent_bait_quarterly",
  "rodent_bait_setup",
]);
const NO_PESTICIDE_ELIGIBLE_NAME_RE = /bed[\s_-]?bug|bee[\s/_-]*wasp|honey[\s_-]?bee|wasp|hornet|yellow[\s_-]?jacket|stinging|rodent[\s_-]*bait/i;

export function rodentBaitMonitoringHold(typedSchema, values, active) {
  if (typedSchema?.type !== "rodent_bait_station" || (Array.isArray(active) && active.length > 0)) return "";
  return hasRodentBaitRefill(values) ? "Log the rodent bait product applied for this refill." : "";
}

export function rodentBaitNoPesticideExtra(structuredFindings, rows) {
  if (structuredFindings?.type !== "rodent_bait_station") return {};
  if (Array.isArray(rows) && rows.some((r) => r && r.active)) return {};
  return hasRodentBaitRefill(structuredFindings.values) ? {} : { noPesticideApplied: true };
}

export function isNoPesticideCloseoutAllowed(service, findingsValues, companionState = null) {
  const key = String(service?.service_key_snapshot || service?.serviceKey || "").trim().toLowerCase();
  const baseEligible = key
    ? NO_PESTICIDE_ELIGIBLE_KEYS.has(key)
    : NO_PESTICIDE_ELIGIBLE_NAME_RE.test(String(service?.service_type || service?.serviceType || ""));
  if (!baseEligible) return false;
  if (hasRodentBaitRefill(findingsValues)) return false;
  if (hasRodentBaitRefill(companionState?.rodent_bait_station?.values)) return false;
  return true;
}

export function priorTrapCountFromStations(stationProgram, items) {
  if (stationProgram !== "trapping" || !Array.isArray(items) || items.length === 0) return null;
  return items.length;
}

export function priorTrapCountFromStationState(stations) {
  if (!stations || stations.program !== "trapping") return null;
  const list = typeof stations.entries === "function" ? stations.entries() : stations.preloads;
  return Array.isArray(list) && list.length > 0 ? list.length : null;
}

// Non-blocking count-out warning for rodent trapping and exclusion closeouts.
export function rodentTrapCountOutWarning(schemaType, values, { priorTrapsSet = null } = {}) {
  if (schemaType !== "rodent_trapping" && schemaType !== "rodent_exclusion") return null;
  if (schemaType === "rodent_trapping" && String(values?.trap_visit_type ?? "").trim() === "Initial setup") return null;
  const expected = expectedTrapCount(values, priorTrapsSet);
  const removed = parseOptionalCount(values?.traps_removed);
  const finalMarked = isFinalTrapRemovalChecked(values);
  if (finalMarked && removed == null) {
    return expected != null
      ? `Marked all traps removed without recording Traps removed (expected ${expected}).`
      : "Marked all traps removed without recording Traps removed — enter how many traps were removed.";
  }
  if (finalMarked && removed === 0) {
    return 'Traps removed is 0 while "All traps removed (final check)" is selected — enter the number removed or clear the final-check chip.';
  }
  if (expected != null && removed != null && removed < expected) {
    const remaining = expected - removed;
    return `Removed ${removed} of ${expected} traps — verify remaining ${remaining} trap${remaining === 1 ? "" : "s"} before leaving or keep open.`;
  }
  return null;
}

function trapRemovalZeroConflict(schemaType, values) {
  if (schemaType !== "rodent_trapping" && schemaType !== "rodent_exclusion") return null;
  if (parseOptionalCount(values?.traps_removed) !== 0 || !isFinalTrapRemovalChecked(values)) return null;
  return 'Traps removed cannot be 0 when "All traps removed (final check)" is selected — enter the number removed or clear the final-check chip';
}

// Initial-setup constraints on rodent trapping, mirrored before submit so a
// person gets the prompt instead of the server's 422 (codex P2 round 14 on
// #3159): the messages mirror validateTypedFindings in
// activity-indicators.js. [] for any other form or visit.
export function trapSetupConflicts(schemaType, values) {
  const conflicts = [];
  const zeroConflict = trapRemovalZeroConflict(schemaType, values);
  if (zeroConflict) conflicts.push(zeroConflict);
  if (schemaType !== "rodent_trapping" || String(values?.trap_visit_type ?? "").trim() !== "Initial setup") return conflicts;
  const followUpOnly = String(values?.trap_actions ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((action) => SETUP_INCOMPATIBLE_TRAP_ACTIONS.includes(action));
  if (followUpOnly.length) {
    conflicts.push(
      `Trap actions ${followUpOnly.map((a) => `"${a}"`).join(", ")} describe traps that were already out — either clear them or set this visit to "Follow-up check"`,
    );
  }
  // Shape FIRST, exactly as validateTypedFindings checks a count field:
  // Number("1.0") and Number("1e1") are positive integers here but the
  // server rejects both, so a coercion-only mirror still let the 422 it
  // exists to prevent through (codex P2 round 15).
  const rawCount = values?.traps_checked;
  const countStr = typeof rawCount === "number"
    ? String(rawCount)
    : (typeof rawCount === "string" ? rawCount.trim() : null);
  if (countStr == null || !/^\d{1,4}$/.test(countStr)) {
    conflicts.push(
      'An initial setup must record how many traps were set — enter the count as a whole number, or set this visit to "Follow-up check"',
    );
  } else if (Number(countStr) < 1) {
    conflicts.push(
      'An initial setup must record how many traps were set — enter the count, or set this visit to "Follow-up check"',
    );
  }
  const removedOnSetup = parseOptionalCount(values?.traps_removed);
  if (removedOnSetup != null && removedOnSetup > 0) {
    conflicts.push(
      'An initial setup cannot record traps removed — clear Traps removed or set this visit to "Follow-up check"',
    );
  }
  return conflicts;
}

// A field's label as the form shows it: an initial setup's trap count is the
// traps set.
export function typedFieldLabel(schemaType, field, values = {}) {
  if (
    schemaType === "rodent_trapping"
    && field.key === "traps_checked"
    && String(values.trap_visit_type || "").trim() === "Initial setup"
  ) {
    return "Traps set";
  }
  return field.label;
}

// The termite treatment record's state fields the visit itself gives (Fast
// Complete step 5, owner mockup v8: "numbers come from the products and the
// trace when they can"), each as { value, source }; a field nothing on the
// visit gives is left out, for a person to fill:
//  - products_used: the products' names, in the visit's order;
//  - epa_registration: each product's EPA registration number from the
//    catalog (named when more than one product carries one);
//  - gallons_or_amount: the finished solution mixed (the shared tank, and a
//    product mixed on its own), then the amount of any product not mixed by
//    the gallon;
//  - linear_feet_or_stations: the perimeter traced on the visit.
export function termiteRecordFromVisit({ products = [], catalog = [], tracedFeet = null } = {}) {
  const rows = (products || []).filter((row) => String(row?.name || "").trim());
  const nameOf = (row) => String(row.name).trim();
  const record = {};
  if (rows.length) {
    record.products_used = { value: [...new Set(rows.map(nameOf))].join(", "), source: "From the products" };
  }
  const epa = rows.map((row) => {
    const number = String((catalog || []).find((entry) => String(entry?.id) === String(row.productId))?.epa_reg_number || "").trim();
    return number ? { name: nameOf(row), number } : null;
  }).filter(Boolean);
  if (epa.length) {
    record.epa_registration = epa.length > 1
      ? { value: epa.map((entry) => `${entry.number} (${entry.name})`).join("; "), source: "From the products" }
      : { value: epa[0].number, source: "From the product" };
  }
  // One tank of finished solution the per-gallon products share, plus any
  // product mixed on its own (its own gallons, typed by hand).
  const owner = tankOwnerRow(rows);
  const ownMix = (row) => isPerGallonUnit(row.rateUnit) && row.carrierGallonsManual && Number(row.carrierGallons) > 0;
  const tanks = [owner, ...rows.filter((row) => row !== owner && ownMix(row))].filter(Boolean);
  // A product in no tank (not mixed by the gallon, or no gallons entered)
  // gives the amount used.
  const inTank = (row) => isPerGallonUnit(row.rateUnit) && (row.carrierGallonsManual ? ownMix(row) : !!owner);
  const amounts = [
    ...tanks.map((row) => `${Number(row.carrierGallons)} gal${tanks.length > 1 ? ` (${nameOf(row)})` : ""}`),
    ...rows.filter((row) => !inTank(row) && Number(row.totalAmount) > 0)
      .map((row) => `${formatMeasuredAmount(row.totalAmount, row.amountUnit)} ${nameOf(row)}`),
  ];
  if (amounts.length) record.gallons_or_amount = { value: amounts.join("; "), source: "From the products" };
  if (Number(tracedFeet) > 0) {
    record.linear_feet_or_stations = { value: `${Math.round(Number(tracedFeet))} ft`, source: "From the trace" };
  }
  return record;
}
