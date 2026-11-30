/**
 * Fire Ant Yard Treatment (`area_addon_fire_ant_yard`): sync Service Library metadata
 * with the 20,000 sq ft tier expansion (`20261130030000_fire_ant_area_addon_tiers_20k`):
 *   - price_range_max: 169.0 -> 319.0 (own-visit 20,000 sq ft tier)
 *   - default_duration_minutes: 30 -> 60 (ceil((6 + 2.5 * 20) / 5) * 5)
 *   - description: mention up to 20,000 sq ft tiers cleanly
 *
 * Only updates columns still equal to the `20261008200000` seeded values, records
 * changed fields in `system_settings`, and reverts only untouched new values on `down()`.
 */
const CATALOG_SERVICE_KEY = 'area_addon_fire_ant_yard';
const CATALOG_STATE_KEY = 'migration.20261130031500.catalog';
const OLD_CATALOG = {
  description: 'One broadcast fire ant treatment across the lawn, priced by treated area (up to 3,000, 5,000 or 8,000 sq ft).',
  default_duration_minutes: 30,
  price_range_max: 169.0,
};
const NEW_CATALOG = {
  description: 'One broadcast fire ant treatment across the lawn, priced by treated area (up to 3,000, 5,000, 8,000, 12,000, 16,000 or 20,000 sq ft).',
  default_duration_minutes: 60,
  price_range_max: 319.0,
};

function parseJson(text) {
  if (text == null) return null;
  if (typeof text === 'object') return text;
  try { return JSON.parse(text); } catch { return null; }
}

function valueMatches(actual, expected) {
  return typeof expected === 'number' ? Number(actual) === expected : actual === expected;
}

function buildPatch(row, fromObj, toObj, allowedFields = Object.keys(fromObj)) {
  const patch = {};
  const fields = [];
  for (const field of allowedFields) {
    if (field in fromObj && valueMatches(row[field], fromObj[field])) {
      patch[field] = toObj[field];
      fields.push(field);
    }
  }
  return { patch, fields };
}

async function recordState(knex, fields) {
  if (!fields.length || !(await knex.schema.hasTable('system_settings'))) return;
  const existing = await knex('system_settings').where({ key: CATALOG_STATE_KEY }).first();
  const prev = parseJson(existing?.value)?.fields || [];
  const value = JSON.stringify({ fields: [...new Set([...prev, ...fields])] });
  if (existing) await knex('system_settings').where({ key: CATALOG_STATE_KEY }).update({ value });
  else await knex('system_settings').insert({ key: CATALOG_STATE_KEY, value });
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('services'))) return;
  const row = await knex('services').where({ service_key: CATALOG_SERVICE_KEY }).first();
  if (!row) return;
  const { patch, fields } = buildPatch(row, OLD_CATALOG, NEW_CATALOG);
  if (!fields.length) return;
  await knex('services').where({ service_key: CATALOG_SERVICE_KEY }).update(patch);
  await recordState(knex, fields);
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('services')) || !(await knex.schema.hasTable('system_settings'))) return;
  const stateRow = await knex('system_settings').where({ key: CATALOG_STATE_KEY }).first();
  if (!stateRow) return;
  const fields = parseJson(stateRow.value)?.fields || [];
  const row = await knex('services').where({ service_key: CATALOG_SERVICE_KEY }).first();
  if (row && fields.length) {
    const { patch } = buildPatch(row, NEW_CATALOG, OLD_CATALOG, fields);
    if (Object.keys(patch).length) {
      await knex('services').where({ service_key: CATALOG_SERVICE_KEY }).update(patch);
    }
  }
  await knex('system_settings').where({ key: CATALOG_STATE_KEY }).del();
};

module.exports.CATALOG_SERVICE_KEY = CATALOG_SERVICE_KEY;
module.exports.CATALOG_STATE_KEY = CATALOG_STATE_KEY;
module.exports.OLD_CATALOG = OLD_CATALOG;
module.exports.NEW_CATALOG = NEW_CATALOG;
