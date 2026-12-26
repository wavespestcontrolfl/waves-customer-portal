/**
 * "Lawn Pest Knockdown Service" becomes "One-Time Lawn Pest Control Service" (owner 2026-12-26).
 * The key, the price and the work stay the same. A row someone renamed by hand is left alone. Visits keep the name they were
 * booked under: config/service-name-aliases.js SERVICE_RENAMES resolves both names.
 */
const KEY = 'lawn_pest_knockdown';
const NAMES = Object.freeze([
  { table: 'services', column: 'name', from: 'Lawn Pest Knockdown Service', to: 'One-Time Lawn Pest Control Service' },
  { table: 'services', column: 'short_name', from: 'Lawn Knockdown', to: 'Lawn Pest One-Time' },
  { table: 'service_completion_profiles', column: 'service_name_snapshot', from: 'Lawn Pest Knockdown Service', to: 'One-Time Lawn Pest Control Service' },
]);

async function rename(knex, { table, column, from, to }) {
  if (!(await knex.schema.hasTable(table))) return;
  await knex(table).where({ service_key: KEY, [column]: from }).update({ [column]: to, updated_at: knex.fn.now() });
}

exports.NAMES = NAMES;

exports.up = async function up(knex) {
  for (const entry of NAMES) await rename(knex, entry);
};

exports.down = async function down(knex) {
  for (const { from, to, ...rest } of NAMES) await rename(knex, { ...rest, from: to, to: from });
};
