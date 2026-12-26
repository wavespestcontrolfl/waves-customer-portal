/**
 * "Dead Rodent Removal & Odor Treatment" becomes "Dead Rodent Removal" (owner 2026-12-24).
 * The key, the prices, the work and the description stay the same. The catalog row's staff notes
 * also still listed the $169 / $119 and $269 / $219 prices that 20261029160100 retired.
 *
 * A row someone renamed by hand is left alone. Visits keep the name they were booked under:
 * config/service-name-aliases.js SERVICE_RENAMES resolves both names.
 *
 * service_taxability.service_label keeps the old name ON PURPOSE: TaxCalculator looks for the visit's
 * name inside the label, and only the old, longer label contains both names.
 */
const KEY = 'rodent_dead_animal_removal';
const NAMES = Object.freeze([
  { table: 'services', keyColumn: 'service_key', from: 'Dead Rodent Removal & Odor Treatment', to: 'Dead Rodent Removal' },
  { table: 'pricing_config', keyColumn: 'config_key', from: 'Dead Rodent Removal & Odor Treatment (fixed tier prices)', to: 'Dead Rodent Removal (fixed tier prices)' },
]);
const NOTE_PRICES = Object.freeze([
  ['$169 alone / $119 riding', '$199'],
  ['$269 alone / $219 riding', '$299'],
]);

async function rename(knex, { table, keyColumn, from, to }) {
  if (!(await knex.schema.hasTable(table))) return;
  await knex(table).where({ [keyColumn]: KEY, name: from }).update({ name: to, updated_at: knex.fn.now() });
}

async function correctNotes(knex) {
  if (!(await knex.schema.hasTable('services'))) return;
  const row = await knex('services').where({ service_key: KEY }).first('internal_notes');
  const before = row?.internal_notes;
  if (!before) return;
  const after = NOTE_PRICES.reduce((text, [retired, current]) => text.replace(retired, () => current), before);
  if (after === before) return;
  await knex('services').where({ service_key: KEY, internal_notes: before }).update({ internal_notes: after, updated_at: knex.fn.now() });
}

exports.NAMES = NAMES;

exports.up = async function up(knex) {
  for (const entry of NAMES) await rename(knex, entry);
  await correctNotes(knex);
};

// The names go back; the corrected prices in the notes stay, since the old ones were wrong.
exports.down = async function down(knex) {
  for (const { from, to, ...rest } of NAMES) await rename(knex, { ...rest, from: to, to: from });
};
