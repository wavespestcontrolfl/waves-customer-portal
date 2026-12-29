/**
 * Catalog row for bed bug HEAT and HYBRID work: "Bed Bug Heat Treatment Service" (owner 2026-12-28).
 *
 * The engine sells three bed bug jobs (chemical, heat, hybrid) and all three booked the one row "Bed Bug Treatment Service".
 * The visit's name never said heat, so the customer got the chemical prep guide and the technician the chemical card.
 *
 *  - The new row and its completion profile are copied from the live bed_bug_treatment rows when this runs, so tax, license,
 *    report, follow-up and visibility start equal to what the office has set there. Three things differ: the names and
 *    description, the engine key, and public_quote_selectable (off: the public site keeps its one bed bug entry).
 *  - The engine key "bed_bug_heat" moves from the old row to the new one: a key on two active rows links neither. It also
 *    keeps percent discounts off the heat row, as they are off the old one.
 *  - No price is stored on either row: heat and hybrid stay priced per job by the estimator.
 *
 * An existing row (same service_key) is left untouched. down() removes nothing: it switches off only the row this migration
 * added and gives the engine key back, so a visit that already names the row keeps its report form. Running up() again
 * switches it back on. The markers in internal_notes say which row that is.
 */
const SOURCE_KEY = 'bed_bug_treatment';
const KEY = 'bed_bug_heat_treatment';
const NAME = 'Bed Bug Heat Treatment Service';
const ENGINE_KEY = 'bed_bug_heat';
const ADDED = '[bed_bug_heat_treatment=added]';
const ROLLED_BACK = '[bed_bug_heat_treatment=rolled_back]';

// jsonb columns come back parsed; the driver would send a JS array as a Postgres array.
const jsonSafe = (row) => Object.fromEntries(Object.entries(row).map(([column, value]) => (
  value !== null && typeof value === 'object' && !(value instanceof Date) ? [column, JSON.stringify(value)] : [column, value]
)));

const OWN_COLUMNS = ['id', 'created_at', 'updated_at'];
const copyOf = (row, changes) => jsonSafe({
  ...Object.fromEntries(Object.entries(row).filter(([column]) => !OWN_COLUMNS.includes(column))), ...changes,
});

const serviceRow = (knex, key) => knex('services').where({ service_key: key }).first();

async function setEngineKeys(knex, row, engineKeys) {
  await knex('services').where({ id: row.id }).update({ engine_keys: JSON.stringify(engineKeys), updated_at: knex.fn.now() });
}

async function addServiceRow(knex, source) {
  await knex('services').insert(copyOf(source, {
    service_key: KEY,
    name: NAME,
    short_name: 'Bed Bug Heat',
    description: 'Bed bug heat treatment, alone or with a residual application, with a follow-up visit about 14 days after the initial treatment.',
    engine_keys: [ENGINE_KEY],
    public_quote_selectable: false,
    internal_notes: `${ADDED} Heat and hybrid bed bug jobs. Settings copied from ${SOURCE_KEY}.`,
  }));
}

async function addProfileRow(knex) {
  if (!(await knex.schema.hasTable('service_completion_profiles'))) return;
  if (await knex('service_completion_profiles').where({ service_key: KEY }).first()) return;
  const source = await knex('service_completion_profiles').where({ service_key: SOURCE_KEY }).first();
  if (!source) return;
  await knex('service_completion_profiles').insert(copyOf(source, {
    service_key: KEY,
    service_name_snapshot: NAME,
    notes: `${ADDED} Copied from ${SOURCE_KEY}.`,
  }));
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('services'))) return;
  const source = await serviceRow(knex, SOURCE_KEY);
  const existing = await serviceRow(knex, KEY);
  if (!source && !existing) {
    console.log(`[20261228235700] no ${SOURCE_KEY} row: nothing added`);
    return;
  }
  if (!existing) {
    await addServiceRow(knex, source);
  } else if (String(existing.internal_notes || '').includes(ROLLED_BACK)) {
    await knex('services').where({ id: existing.id })
      .update({ is_active: true, internal_notes: existing.internal_notes.replace(ROLLED_BACK, ADDED), updated_at: knex.fn.now() });
  }
  await addProfileRow(knex);
  // Only when the new row carries the key does the old one give it up.
  const current = await serviceRow(knex, KEY);
  if (source?.engine_keys?.includes(ENGINE_KEY) && current.is_active && current.engine_keys?.includes(ENGINE_KEY)) {
    await setEngineKeys(knex, source, source.engine_keys.filter((key) => key !== ENGINE_KEY));
  }
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('services'))) return;
  const row = await serviceRow(knex, KEY);
  if (!String(row?.internal_notes || '').includes(ADDED)) return;
  await knex('services').where({ id: row.id })
    .update({ is_active: false, internal_notes: row.internal_notes.replace(ADDED, ROLLED_BACK), updated_at: knex.fn.now() });
  const source = await serviceRow(knex, SOURCE_KEY);
  if (source && !source.engine_keys?.includes(ENGINE_KEY)) await setEngineKeys(knex, source, [...(source.engine_keys || []), ENGINE_KEY]);
};
