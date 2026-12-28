/**
 * The charts of the Dashboard tab in Equipment, for one period of Eastern days. Read-only, office only. The cost of an
 * item is its repairs and its fuel in the period, never its price. Down time is the hours inside the period; one still open runs until now.
 */
const db = require('../models/db');
const { etDateString } = require('../utils/datetime-et');
const { chartWindow, inBucket } = require('./chart-window');
const { truckUse } = require('./vehicle-mileage');

const between = (column, { from, before }) => (query) => query.where(column, '>=', from).where(column, '<', before);
const DOWN_END = "COALESCE(l.started_at + l.duration_hours * interval '1 hour', l.ended_at, ?::timestamptz)";
const DOWN_HOURS = `EXTRACT(EPOCH FROM LEAST(${DOWN_END}, ?::timestamptz) - GREATEST(l.started_at, ?::timestamptz)) / 3600`;

async function reads(window, first, last, now) {
  const until = window.before < now ? window.before : now;
  return Promise.all([
    db('maintenance_records as r').join('equipment as e', 'e.id', 'r.equipment_id').modify(between('r.performed_at', window)).where('r.total_cost', '>', 0)
      .select('e.id', 'e.name', 'r.performed_at', db.raw('r.total_cost::float as cost')),
    truckUse({ from: first, to: last }).then(({ trucks }) => trucks.map(({ id, name, total_fuel_cost: cost }) => ({ id, name, cost }))),
    db('equipment_downtime_log as l').join('equipment as e', 'e.id', 'l.equipment_id').where('l.started_at', '<', until).whereRaw(`${DOWN_END} > ?`, [now, window.from])
      .groupBy('e.id', 'e.name').orderBy('hours', 'desc')
      .select('e.id', 'e.name', db.raw(`SUM(${DOWN_HOURS})::float as hours`, [now, until, window.from]),
        db.raw('BOOL_OR(l.ended_at IS NULL AND l.duration_hours IS NULL AND ?::boolean) as still_down', [until === now])),
  ]);
}

// Fuel is below zero when refunds beat purchases, so everything is added up before items that cost nothing are left out.
function costByItem(rows) {
  const items = new Map();
  for (const { id, name, cost } of rows) items.set(id, { id, name, cost: (items.get(id)?.cost || 0) + cost });
  return [...items.values()].filter(({ cost }) => cost > 0).sort((a, b) => b.cost - a.cost);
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
