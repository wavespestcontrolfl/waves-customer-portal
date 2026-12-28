/**
 * The 65-gallon fresh water tank's maker, model and purchase, from the owner (2026-12-28): Snyder Industries 15537,
 * bought at Northern Tool on February 27, 2026 for $234.83.
 *
 * Only its own row, and only what is still blank: a value the office typed stays. down() is a no-op for the same reason.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261228120000_fresh_water_tank_purchase';
const TANK = '65-Gallon Fresh Water Tank';
const FACTS = { make: 'Snyder Industries', model: '15537', purchase_date: '2026-02-27', purchase_price: 234.83 };

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('equipment'))) return;
  const rows = await knex('equipment').whereRaw('lower(trim(name)) = ?', [TANK.toLowerCase()]).select('id', ...Object.keys(FACTS));
  if (rows.length !== 1) {
    console.warn(`[${MIGRATION}] ${rows.length} rows named "${TANK}", nothing set`);
    return;
  }
  const [{ id, ...before }] = rows;
  const blank = Object.entries(FACTS).filter(([key]) => before[key] === null || before[key] === '');
  const kept = Object.keys(FACTS).filter((key) => !blank.some(([name]) => name === key));
  if (kept.length) console.warn(`[${MIGRATION}] already filled in, left alone: ${kept.join(', ')}`);
  if (!blank.length) return;
  const after = Object.fromEntries(blank);
  await knex('equipment').where({ id }).update({ ...after, updated_at: knex.fn.now() });
  await recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}:set`, resource_type: 'equipment', resource_id: String(id),
    metadata: { before: Object.fromEntries(blank.map(([key]) => [key, before[key]])), after }, critical: true, trx: knex,
  });
};

exports.down = async function down() {};
