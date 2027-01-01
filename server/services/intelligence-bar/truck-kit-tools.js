/**
 * Intelligence Bar — truck kit reads (docs/tool-inventory-tracker-scope.md
 * PR 3). Read-only: what rides on a truck, what a truck check found, which
 * tool alerts are open, and the equipment list itself. No write tool;
 * Equipment → Assets is the write path.
 */
const db = require('../../models/db');
const truckKit = require('../truck-kit');
const { dateOnlyString } = require('../../utils/date-only');

const TRUCK_KIT_TOOLS = [
  {
    name: 'get_truck_kit',
    description: `What rides on a technician's truck: every item with its kit key and open missing/damaged alert, the last truck check and whether a check is due, and today's tool gaps. Pass technician_name for one truck; omit it for a one-line overview of every live truck.
Use for: "what's on Adam's truck?", "which trucks are overdue for a truck check?", "does the truck have a moisture meter?"`,
    input_schema: {
      type: 'object', additionalProperties: false,
      properties: { technician_name: { type: ['string', 'null'], maxLength: 80, description: 'Technician name (partial match OK); null for every truck' } },
    },
  },
  {
    name: 'get_tool_issues',
    description: `Open truck-check tool alerts across the fleet: the tool, whether it is missing or damaged, the truck and technician, the technician's note and when it was reported.
Use for: "what tools are missing right now?", "any damaged tools?", "what did the truck checks find this week?"`,
    input_schema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'get_equipment',
    description: `The Equipment page: every truck, tool and machine we own, with who has it. Pass name for the ones that match; one match also gives its details (a truck's VIN, license plate, gas tank size, insurance and registration too), cost, warranty, what service is due next (with the id a change to its due date needs) and its last maintenance. For a truck's miles today use get_truck_status.
Use for: "do we own a leaf blower or a folding hand truck?", "what size is the van's gas tank?", "what is the truck's VIN?", "when was the last oil change?", "what did the fogger cost?"`,
    input_schema: {
      type: 'object', additionalProperties: false,
      properties: {
        name: { type: 'string', minLength: 2, maxLength: 80, description: 'Its name, make, model, asset tag or kind ("van"), or a word from its details ("VIN")' },
        include_gone: { type: 'boolean', description: 'Also the ones retired, sold or lost' },
      },
    },
  },
];

const GONE = ['retired', 'sold', 'lost'];
const LIST_MAX = 300;

async function executeTruckKitTool(name, input = {}) {
  if (name === 'get_truck_kit') return getTruckKit(input.technician_name);
  if (name === 'get_tool_issues') return getToolIssues();
  if (name === 'get_equipment') return getEquipment(input);
  return { error: 'Unknown truck kit read' };
}

function compactKit(status) {
  return {
    truck: status.truck,
    due: status.due, interval_days: status.intervalDays,
    last_check: status.lastCheck ? { at: status.lastCheck.checked_at, by: status.lastCheck.technician_name || null, missing: status.lastCheck.missing_count, damaged: status.lastCheck.damaged_count } : null,
    items: status.kit.map((k) => ({ name: k.name, category: k.category, kit_key: k.kit_key || null, open_issue: k.open_issue || null })),
    today_gaps: status.gaps,
  };
}

async function getTruckKit(technicianName) {
  const name = String(technicianName || '').trim();
  if (!name) return { trucks: await truckKit.trucksOverview(db) };
  // technicians carries one `name` column (customers are the table with
  // first_name / last_name).
  const matches = await db('technicians').where('name', 'ilike', `%${name}%`).orderBy('name').limit(5).select('id', 'name');
  if (!matches.length) return { error: `No technician matches "${name}"` };
  if (matches.length > 1) return { candidates: matches.map((t) => t.name), note: 'Ask which technician is meant.' };
  try {
    const status = await truckKit.truckKitStatus(matches[0].id);
    return { technician: matches[0].name, ...compactKit(status) };
  } catch (err) {
    if (err instanceof truckKit.TruckCheckError) return { technician: matches[0].name, error: err.message, code: err.code };
    throw err;
  }
}

async function getToolIssues() {
  const alerts = await truckKit.openToolAlerts(db);
  return {
    open: alerts.length,
    issues: alerts.map((a) => ({
      tool: a.name, kit_key: a.kit_key || null, issue: a.alert_type === 'tool_damaged' ? 'damaged' : 'missing',
      truck: a.vehicle_name || null, technician: a.technician_name || null, note: a.description || null, reported_at: a.created_at,
    })),
  };
}

// A truck's row may say neither "van" nor "truck".
const NAMED = "concat_ws(' ', e.name, e.make, e.model, e.asset_tag, CASE WHEN e.category = 'vehicle' THEN 'van truck vehicle' END)";
const DETAILS = `concat_ws(' ', ${NAMED}, e.notes, replace(e.specs::text, '_', ' '))`;
// A word that starts with the letters asked for comes before one that only holds them: "van" is the van, not "Advance".
const MATCHES = [[NAMED, '\\m'], [DETAILS, '\\m'], [NAMED, ''], [DETAILS, '']];
const hasWords = ([text, start], words) => (q) => {
  for (const word of words.split(/\s+/)) q.whereRaw(`${text} ~* ?`, [`${start}${word.replace(/[^\p{L}\p{N}_]/gu, '\\$&')}`]);
};
const day = (value) => (value ? dateOnlyString(value) : null);

async function getEquipment({ name, include_gone: includeGone = false }) {
  const words = String(name || '').trim();
  const query = db('equipment as e').leftJoin('technicians as t', 't.id', 'e.assigned_to').leftJoin('equipment as v', 'v.id', 'e.assigned_vehicle_id')
    .orderBy('e.name').limit(LIST_MAX + 1).select('e.*', 't.name as technician', 'v.name as truck');
  if (!includeGone) query.whereNotIn('e.status', GONE);
  let rows = words ? [] : await query;
  for (const match of words ? MATCHES : []) if (!rows.length) rows = await query.clone().where(hasWords(match, words));
  if (words && rows.length === 1) return { equipment: await equipmentDetail(rows[0]) };
  return {
    count: Math.min(rows.length, LIST_MAX), ...(rows.length > LIST_MAX ? { more: true } : {}),
    equipment: rows.slice(0, LIST_MAX).map((row) => ({ name: row.name, category: row.category, status: row.status, technician: row.technician, truck: row.truck })),
  };
}

async function equipmentDetail(row) {
  const due = await db('maintenance_schedules').where({ equipment_id: row.id, is_active: true }).orderByRaw('is_overdue DESC NULLS LAST, next_due_at ASC NULLS LAST')
    .select('id', 'task_name', 'interval_miles', 'interval_days', 'interval_months', 'next_due_at', 'next_due_miles', 'last_performed_at', 'last_performed_miles', 'is_overdue');
  const records = await db('maintenance_records').where({ equipment_id: row.id }).orderBy('performed_at', 'desc').limit(20)
    .select('task_name', 'performed_at', 'vendor_name', 'miles_at_service', 'total_cost', 'description');
  return {
    name: row.name, category: row.category, status: row.status, technician: row.technician, truck: row.truck, asset_tag: row.asset_tag,
    make: row.make, model: row.model, year: row.year, serial_number: row.serial_number, specs: row.specs, notes: row.notes,
    bought_on: day(row.purchase_date), bought_from: row.purchase_vendor, price: row.purchase_price,
    warranty_ends: day(row.warranty_expiration), warranty_miles: row.warranty_miles, warranty: row.warranty_details,
    service: due, maintenance: records,
  };
}

module.exports = { TRUCK_KIT_TOOLS, executeTruckKitTool };
