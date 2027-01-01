// Deleting an equipment item that was added by mistake. An item with saved records is refused and named, as an
// Inventory product is: most of those tables would go with it. The office sets such an item to Retired instead.
const { recordAuditEvent } = require('./audit-log');
const truckKit = require('./truck-kit');

const SYSTEM_LINKS = ['primary_equipment_id', 'tank_asset_id', 'pump_asset_id', 'reel_asset_id', 'hose_asset_id', 'gun_asset_id'];
// [table, what the office calls it, the columns that name the item]
const RECORDS = [
  ['maintenance_records', 'service entries', ['equipment_id']],
  ['equipment_maintenance_log', 'service entries', ['equipment_id']],
  ['maintenance_schedules', 'maintenance schedules', ['equipment_id']],
  ['maintenance_alerts', 'alerts', ['equipment_id']],
  ['equipment_downtime_log', 'time out of use', ['equipment_id']],
  ['vehicle_mileage_log', 'mileage', ['vehicle_id']],
  ['mileage_log', 'mileage', ['equipment_id']],
  ['mileage_daily_summary', 'mileage', ['equipment_id']],
  ['mileage_monthly_summary', 'mileage', ['equipment_id']],
  ['vehicle_cost_cards', 'cost records', ['equipment_id']],
  ['technician_cost_cards', 'cost records', ['vehicle_equipment_id']],
  ['equipment_checks', 'truck checks', ['vehicle_id']],
  ['tech_truck_photo_checks', 'truck photos', ['vehicle_id']],
  ['truck_photo_sets', 'truck photos', ['vehicle_id']],
  ['purchase_receipt_lines', 'a purchase receipt', ['equipment_id']],
  ['item_asks', 'a Buy list line', ['equipment_id']],
  ['company_documents', 'an insurance card', ['equipment_id']],
  ['equipment_systems', 'a sprayer calibration', SYSTEM_LINKS],
  ['equipment', 'items on it', ['assigned_vehicle_id']],
];

async function recordLabels(trx, item) {
  const labels = new Set();
  for (const [table, label, columns] of RECORDS) {
    const named = (q) => columns.forEach((column) => q.orWhere(column, item.id));
    if (!labels.has(label) && await trx(table).where(named).first('id')) labels.add(label);
  }
  // A truck check keeps the tools it looked at by id, inside its results.
  if (await trx('equipment_checks').whereRaw('results @> ?::jsonb', [JSON.stringify([{ equipment_id: item.id }])]).first('id')) labels.add('truck checks');
  if (item.tax_equipment_id) labels.add('a tax register item');
  return [...labels];
}

// Answers null when it is deleted, or { status, error }.
async function deleteEquipment(trx, { id, actorId }) {
  await truckKit.lockTruck(trx, id);
  const seen = await trx('equipment').where({ id }).first('assigned_vehicle_id');
  // A check of the truck it rides on finishes first, so the check's results are seen below.
  if (seen?.assigned_vehicle_id) await truckKit.lockTruck(trx, seen.assigned_vehicle_id);
  // The row lock also holds off a record being saved for the item right now.
  const item = await trx('equipment').where({ id }).forUpdate().first();
  if (!item) return { status: 404, error: 'Equipment not found' };
  if (item.assigned_vehicle_id !== seen.assigned_vehicle_id) return { status: 409, error: 'Another save moved this item to a different truck. Reload and try again.' };
  const labels = await recordLabels(trx, item);
  if (labels.length) {
    return { status: 409, error: `${item.name} has ${new Intl.ListFormat('en').format(labels)}. Deleting it would lose them, so it was not deleted. Set its status to retired instead.` };
  }
  await trx('equipment').where({ id }).del();
  await recordAuditEvent({
    actor_type: 'admin', actor_id: actorId || null, action: 'equipment_deleted', resource_type: 'equipment', resource_id: id, metadata: { before: item }, critical: true, trx,
  });
  return null;
}

module.exports = { deleteEquipment };
