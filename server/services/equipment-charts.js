/**
 * The charts of the Dashboard tab in Equipment, for one period of Eastern days. Read-only, office only. The cost of an
 * item is its repairs and its fuel in the period, never its price. A down time still open runs until now.
 */
const db = require('../models/db');
const { etDateString } = require('../utils/datetime-et');
const { chartWindow, inBucket } = require('./chart-window');

const between = (column, { from, before }) => (query) => query.where(column, '>=', from).where(column, '<', before);
const DOWN_HOURS = 'COALESCE(l.duration_hours, EXTRACT(EPOCH FROM COALESCE(l.ended_at, ?::timestamptz) - l.started_at) / 3600)';

async function reads(window, first, last, now) {
  return Promise.all([
    db('maintenance_records as r').join('equipment as e', 'e.id', 'r.equipment_id').modify(between('r.performed_at', window)).where('r.total_cost', '>', 0)
      .select('e.id', 'e.name', 'r.performed_at', db.raw('r.total_cost::float as cost')),
    db('vehicle_mileage_log as m').join('equipment as e', 'e.id', 'm.vehicle_id').whereBetween('m.log_date', [first, last]).where('m.fuel_cost', '>', 0)
      .groupBy('e.id', 'e.name').select('e.id', 'e.name', db.raw('SUM(m.fuel_cost)::float as cost')),
    db('equipment_downtime_log as l').join('equipment as e', 'e.id', 'l.equipment_id').modify(between('l.started_at', window))
      .groupBy('e.id', 'e.name').orderBy('hours', 'desc')
      .select('e.id', 'e.name', db.raw(`GREATEST(SUM(${DOWN_HOURS}), 0)::float as hours`, [now]), db.raw('BOOL_OR(l.ended_at IS NULL AND l.duration_hours IS NULL) as still_down')),
  ]);
}

function costByItem(rows) {
  const items = new Map();
  for (const { id, name, cost } of rows) items.set(id, { id, name, cost: (items.get(id)?.cost || 0) + cost });
  return [...items.values()].sort((a, b) => b.cost - a.cost);
}

async function equipmentCharts(period, now = new Date()) {
  const window = chartWindow(period, now);
  const { unit, unfinished, buckets } = window;
  const [repairs, fuel, down] = await reads(window, buckets[0].start, buckets.at(-1).end, now);
  const paid = repairs.map((repair) => ({ day: etDateString(repair.performed_at), cost: repair.cost }));
  return {
    period, unit, unfinished, items: costByItem([...repairs, ...fuel]), down: down.filter(({ hours }) => hours > 0),
    buckets: buckets.map((bucket) => ({ ...bucket, repairs: inBucket(paid, bucket).reduce((all, { cost }) => all + cost, 0) })),
  };
}

module.exports = { equipmentCharts };
