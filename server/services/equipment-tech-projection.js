/**
 * Equipment reads for a technician caller: operational columns only.
 *
 * Owner 2026-10-03 ("narrow"): no vendor prices and no job costs for a
 * technician. Owner 2026-11-04 ("ok go for all"): the same rule for the
 * equipment pages. Each strip below removes money fields from one kind of
 * row; an admin response never goes through here.
 *
 * Callers decide the role: `isTechnicianCaller(req)` is true for any staff
 * role that is not 'admin'.
 */

const EQUIPMENT_OWNER_ONLY_FIELDS = [
  'purchase_price',
  'purchase_vendor',
  'book_value',
  'depreciation_annual',
  'depreciation_method',
  'salvage_value',
  'tax_equipment_id',
  'avg_maintenance_cost',
  // The asset note is the owner's purchase log: most rows say what was paid.
  'notes',
];

// `specs` holds build facts next to purchase facts (price paid, vendor, order
// number, price link). A technician gets the build facts named here; a key
// this list does not know is withheld.
const TECH_SPEC_KEYS = new Set([
  'battery_v', 'capacity_cuft', 'capacity_lb', 'chemical_mix_allowed', 'compatible_root_feeder',
  'connection_size_in', 'connection_type', 'engine', 'fits', 'gauge', 'gun_wand', 'handle_type',
  'hopper_capacity_lb', 'hose', 'hose_length_ft', 'inlet', 'kit', 'length_ft', 'material', 'max_psi',
  'mfr_part', 'nozzles', 'part_number', 'power_cable', 'pressure_rating_psi', 'pump', 'regulator',
  'swing_deg', 'battery_run_time', 'coarse_fan', 'engine_oil', 'fine_fan', 'flow', 'flow_at_2_psi', 'flow_at_4_psi', 'flow_at_10_psi',
  'flow_at_20_psi', 'flow_measured_at_psi', 'gas_tank', 'gas_tank_gal', 'large_pin_stream', 'max_flow', 'power', 'rated_flow', 'small_pin_stream',
  'tested_on_our_rig', 'tank', 'tank_capacity_gal', 'tip', 'tips', 'valve', 'variable_pressure', 'vin',
  'wand_length_in', 'water_only', 'water_rating', 'weight_lb', 'wireless_switch',
]);
const DOLLAR_AMOUNT = /\$\s*\d/;
// A dollar amount or a link is a purchase fact under any key.
const PURCHASE_TEXT = /\$\s*\d|\bUSD\b|https?:\/\/|\bwww\./i;
// Text a person typed on an equipment, record, schedule, downtime, alert,
// spray rig or calibration row.
const FREE_TEXT_FIELDS = ['description', 'follow_up_notes', 'operational_notes', 'warranty_details', 'notes', 'verification_notes'];

// receipt_url is the vendor receipt image: it shows the prices. parts_used is
// free-form JSON that no screen reads: it can carry what each part cost.
const MAINTENANCE_RECORD_OWNER_ONLY_FIELDS = [
  'parts_cost',
  'labor_cost',
  'vendor_cost',
  'total_cost',
  'receipt_url',
  'parts_used',
];

const SCHEDULE_OWNER_ONLY_FIELDS = ['estimated_cost'];
const DOWNTIME_OWNER_ONLY_FIELDS = ['revenue_impact'];
const FLEET_OVERVIEW_OWNER_ONLY_FIELDS = ['ytd_maintenance_spend', 'ytd_fuel_cost', 'ytd_irs_deduction'];

// Keys of a tank mix a technician never sees: the chemical cost per tank and
// per 1,000 sq ft (owner ruling D3 A, 2026-11-04), and the incomplete-cost
// flag that only exists to qualify those totals. The recipe and the rates stay.
const MIX_OWNER_ONLY_FIELDS = ['cost_per_tank', 'cost_per_1000sf', 'cost_incomplete'];
const MIX_LINE_OWNER_ONLY_FIELDS = ['cost_per_oz', 'cost_in_tank', 'cost_unknown'];

function isTechnicianCaller(req) {
  return req.techRole !== 'admin';
}

function omit(row, keys) {
  if (!row || typeof row !== 'object') return row;
  const out = { ...row };
  for (const key of keys) delete out[key];
  return out;
}

// One row for a technician: without the owner-only keys, and without any
// free-text field that shows a dollar amount.
function techRow(row, ownerOnlyKeys = []) {
  const out = omit(row, ownerOnlyKeys);
  if (!out || typeof out !== 'object') return out;
  for (const key of FREE_TEXT_FIELDS) {
    if (typeof out[key] === 'string' && DOLLAR_AMOUNT.test(out[key])) out[key] = null;
  }
  return out;
}

const isPlainValue = (value) => ['string', 'number', 'boolean'].includes(typeof value);
// A build fact is a plain value or a list of them. A nested object can carry
// any key, so it is withheld.
const isBuildFact = (value) => (Array.isArray(value) ? value.every(isPlainValue) : isPlainValue(value))
  && !PURCHASE_TEXT.test(JSON.stringify(value));

// The build facts of a specs value (an object, or the JSON text of one), or null.
function techSpecs(specs) {
  let parsed = specs;
  if (typeof specs === 'string') {
    try { parsed = JSON.parse(specs); } catch { return null; }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const kept = Object.entries(parsed).filter(([key, value]) => TECH_SPEC_KEYS.has(key) && isBuildFact(value));
  return kept.length ? Object.fromEntries(kept) : null;
}

function stripEquipmentRow(row) {
  const out = techRow(row, EQUIPMENT_OWNER_ONLY_FIELDS);
  if (out && typeof out === 'object' && out.specs != null) out.specs = techSpecs(out.specs);
  return out;
}
const stripMaintenanceRecord = (row) => techRow(row, MAINTENANCE_RECORD_OWNER_ONLY_FIELDS);
const stripSchedule = (row) => techRow(row, SCHEDULE_OWNER_ONLY_FIELDS);
const stripDowntime = (row) => techRow(row, DOWNTIME_OWNER_ONLY_FIELDS);
const stripFleetOverview = (row) => omit(row, FLEET_OVERVIEW_OWNER_ONLY_FIELDS);

// A schedule alert ends with the schedule's estimated cost ("Est. cost: $45.00.",
// equipment-maintenance.js generateMaintenanceAlert). A technician gets the text
// without that sentence.
function stripAlert(row) {
  if (!row || typeof row.description !== 'string') return row;
  return techRow({ ...row, description: row.description.replace(/\s*Est\. cost: \$[\d.,]+/g, '').trim() });
}

function mapRows(rows, strip) {
  return Array.isArray(rows) ? rows.map(strip) : rows;
}

// Strips a tank mix row. `products` keeps its stored shape (a JSON string
// stays a string, an array stays an array).
function stripMixCosts(mix) {
  if (!mix || typeof mix !== 'object') return mix;
  const out = omit(mix, MIX_OWNER_ONLY_FIELDS);
  const wasString = typeof out.products === 'string';
  let lines;
  try {
    lines = wasString ? JSON.parse(out.products) : (out.products || []);
  } catch {
    lines = [];
  }
  if (!Array.isArray(lines)) return out;
  const stripped = lines.map((line) => (line && typeof line === 'object' ? omit(line, MIX_LINE_OWNER_ONLY_FIELDS) : line));
  return { ...out, products: wasString ? JSON.stringify(stripped) : stripped };
}

module.exports = {
  EQUIPMENT_OWNER_ONLY_FIELDS,
  MAINTENANCE_RECORD_OWNER_ONLY_FIELDS,
  SCHEDULE_OWNER_ONLY_FIELDS,
  DOWNTIME_OWNER_ONLY_FIELDS,
  FLEET_OVERVIEW_OWNER_ONLY_FIELDS,
  MIX_OWNER_ONLY_FIELDS,
  MIX_LINE_OWNER_ONLY_FIELDS,
  isTechnicianCaller,
  stripEquipmentRow,
  stripMaintenanceRecord,
  stripSchedule,
  stripDowntime,
  stripFleetOverview,
  stripAlert,
  stripPricedText: (row) => techRow(row),
  stripMixCosts,
  mapRows,
};
