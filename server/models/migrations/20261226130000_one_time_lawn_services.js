/**
 * One-time lawn weed control, fertilization and fungus control get their own entries in the services list (owner 2026-12-26,
 * "add weed, fertilization and fungus as their own services"). The insect one already has its own (lawn_pest_knockdown).
 *
 * Each is a copy of the general entry (lawn_care_one_time), so the visit length, license, tax, closeout and report settings are
 * the ones these visits already run on, and there is no price on the entry: the estimate or the office sets it, as before.
 * Bookable online. Not offered as a separate pick on the website quote form, which already asks what the lawn needs. Existing
 * visits and estimates are not touched. The general entry stays for a visit nobody picked a treatment for.
 *
 * up() leaves an entry that already exists as it is, except one that down() retired. down() removes an entry nothing uses and
 * retires one that a visit, an estimate or a lead points at.
 */
const SOURCE = 'lawn_care_one_time';
const RETIRED = ' [retired by the 20261226130000 rollback]';
const SERVICES = Object.freeze([
  {
    service_key: 'lawn_weed_one_time', name: 'One-Time Lawn Weed Control Service', short_name: 'Lawn Weed One-Time', sort_order: 64,
    description: 'One lawn visit to treat weeds.', default_products: JSON.stringify(['Celsius WG', 'Dismiss']),
  },
  {
    service_key: 'lawn_fertilization_one_time', name: 'One-Time Lawn Fertilization Service', short_name: 'Lawn Fert One-Time', sort_order: 65,
    description: 'One lawn visit to feed the lawn.', default_products: JSON.stringify(['0-0-7 Granular']),
  },
  {
    service_key: 'lawn_fungus_one_time', name: 'One-Time Lawn Fungus Control Service', short_name: 'Lawn Fungus One-Time', sort_order: 66,
    description: 'One lawn visit to treat lawn fungus.', default_products: null,
  },
]);
const NOTES = 'One-time lawn visit for one treatment. Priced per quote; no recurring billing.';

const without = (row, columns) => Object.fromEntries(Object.entries(row).filter(([column, value]) => !columns.includes(column) && value !== null));
// A jsonb value read from a row is an object: the driver would send an array back as a Postgres array.
const writable = (row) => Object.fromEntries(Object.entries(row)
  .map(([column, value]) => [column, value && typeof value === 'object' && !(value instanceof Date) ? JSON.stringify(value) : value]));

async function addService(knex, source, service) {
  const existing = await knex('services').where({ service_key: service.service_key }).first('id', 'internal_notes');
  if (existing) {
    if (!String(existing.internal_notes || '').endsWith(RETIRED)) return;
    await knex('services').where({ id: existing.id })
      .update({ is_active: true, is_archived: false, internal_notes: existing.internal_notes.slice(0, -RETIRED.length), updated_at: knex.fn.now() });
    return;
  }
  const row = { ...source, ...service, internal_notes: NOTES, booking_enabled: true };
  if ('public_quote_selectable' in source) row.public_quote_selectable = false;
  await knex('services').insert(writable(without(row, ['id', 'created_at', 'updated_at', 'engine_keys'])));
}

async function addProfile(knex, service) {
  if (await knex('service_completion_profiles').where({ service_key: service.service_key }).first('service_key')) return;
  const source = await knex('service_completion_profiles').where({ service_key: SOURCE }).first();
  if (!source) return;
  await knex('service_completion_profiles').insert(writable(without(
    { ...source, service_key: service.service_key, service_name_snapshot: service.name }, ['id', 'created_at', 'updated_at'],
  )));
}

exports.SERVICES = SERVICES;

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('services'))) return;
  const source = await knex('services').where({ service_key: SOURCE }).first();
  if (!source) return;
  const hasProfiles = await knex.schema.hasTable('service_completion_profiles');
  for (const service of SERVICES) {
    await addService(knex, source, service);
    if (hasProfiles) await addProfile(knex, service);
  }
};

async function inUse(knex, { id, service_key: key, name }) {
  const uses = [
    ['scheduled_services', 'service_id = ? OR service_key_snapshot = ? OR service_type = ?', [id, key, name]],
    ['scheduled_service_addons', 'service_id = ?', [id]],
    ['service_records', 'service_id = ?', [id]],
    ['leads', 'service_key = ?', [key]],
    ['estimates', 'estimate_data::text LIKE ?', [`%${key}%`]],
  ];
  for (const [table, condition, values] of uses) {
    if (await knex.schema.hasTable(table) && await knex(table).whereRaw(condition, values).first('id')) return true;
  }
  return false;
}

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('services'))) return;
  for (const { service_key: key } of SERVICES) {
    const row = await knex('services').where({ service_key: key }).first('id', 'service_key', 'name', 'internal_notes');
    if (!row) continue;
    if (await inUse(knex, row)) {
      await knex('services').where({ id: row.id })
        .update({ is_active: false, is_archived: true, internal_notes: `${row.internal_notes || ''}${RETIRED}`, updated_at: knex.fn.now() });
      continue;
    }
    if (await knex.schema.hasTable('service_completion_profiles')) await knex('service_completion_profiles').where({ service_key: key }).del();
    await knex('services').where({ id: row.id }).del();
  }
};
