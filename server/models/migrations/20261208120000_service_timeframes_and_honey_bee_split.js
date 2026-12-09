'use strict';

/**
 * Calibrate service catalog durations & booking flags (owner 2026-12-08) and
 * split Honey Bee Removal (45m, office-confirmed) from Bee/Wasp Nest Removal (30m).
 *
 * Updates ONLY the `services` catalog table (never mutates existing
 * `scheduled_services`, recurring templates, or customer prices).
 * Fully reversible via `system_settings` snapshot.
 */

const STATE_KEY = 'migration_state:20261208120000_service_timeframes_and_honey_bee_split';

const CATALOG_UPDATES = Object.freeze([
  // Unlocked <=2h short services & calibrated specialties
  { service_key: 'wdo_inspection', default_duration_minutes: 60, min_duration_minutes: 45, max_duration_minutes: 90, booking_enabled: true },
  { service_key: 'cockroach_control', default_duration_minutes: 45, min_duration_minutes: 30, max_duration_minutes: 90, booking_enabled: true },
  { service_key: 'german_roach', default_duration_minutes: 45, min_duration_minutes: 30, max_duration_minutes: 90, booking_enabled: true },
  { service_key: 'vehicle_german_roach', default_duration_minutes: 30, min_duration_minutes: 20, max_duration_minutes: 60, booking_enabled: true },
  { service_key: 'flea_tick', default_duration_minutes: 45, min_duration_minutes: 30, max_duration_minutes: 90, booking_enabled: true },
  { service_key: 'tick_control', default_duration_minutes: 45, min_duration_minutes: 30, max_duration_minutes: 90, booking_enabled: true },
  { service_key: 'bee_wasp_removal', default_duration_minutes: 30, min_duration_minutes: 20, max_duration_minutes: 45, booking_enabled: true },
  { service_key: 'mud_dauber_removal', default_duration_minutes: 30, min_duration_minutes: 20, max_duration_minutes: 45, booking_enabled: true },
  { service_key: 'rodent_dead_animal_removal', default_duration_minutes: 45, min_duration_minutes: 30, max_duration_minutes: 90, booking_enabled: true },
  { service_key: 'rodent_inspection', default_duration_minutes: 45, min_duration_minutes: 30, max_duration_minutes: 60, booking_enabled: true },
  { service_key: 'area_addon_web_sweep', default_duration_minutes: 20, min_duration_minutes: 15, max_duration_minutes: 30, booking_enabled: true },
  { service_key: 'area_addon_fire_ant_yard', default_duration_minutes: 30, min_duration_minutes: 20, max_duration_minutes: 45, booking_enabled: true },
  { service_key: 'lawn_pest_knockdown', default_duration_minutes: 30, min_duration_minutes: 25, max_duration_minutes: 60, booking_enabled: true },
  { service_key: 'mosquito_misting_service', default_duration_minutes: 40, min_duration_minutes: 30, max_duration_minutes: 60, booking_enabled: true },
  { service_key: 'mosquito_misting_refill', default_duration_minutes: 20, min_duration_minutes: 15, max_duration_minutes: 30, booking_enabled: true },

  // Calibrated big / seasonal / inspection-first jobs (office-confirmed / preferred-date)
  { service_key: 'bora_care', default_duration_minutes: 195, min_duration_minutes: 60, max_duration_minutes: 360 },
  { service_key: 'termite_liquid', default_duration_minutes: 270, min_duration_minutes: 180, max_duration_minutes: 480, booking_enabled: false },
  { service_key: 'termite_trenching', default_duration_minutes: 270, min_duration_minutes: 180, max_duration_minutes: 480, booking_enabled: false },
  { service_key: 'termite_installation_setup', default_duration_minutes: 90, min_duration_minutes: 60, max_duration_minutes: 240, booking_enabled: false },
  { service_key: 'termite_slab_pretreat', default_duration_minutes: 45, min_duration_minutes: 30, max_duration_minutes: 300, booking_enabled: false },
  { service_key: 'rodent_exclusion', default_duration_minutes: 120, min_duration_minutes: 60, max_duration_minutes: 360, booking_enabled: false },
  { service_key: 'rodent_exclusion_only', default_duration_minutes: 120, min_duration_minutes: 30, max_duration_minutes: 360, booking_enabled: false },
  { service_key: 'rodent_trapping_exclusion', default_duration_minutes: 150, min_duration_minutes: 90, max_duration_minutes: 360, booking_enabled: false },
  { service_key: 'rodent_sanitation_light', default_duration_minutes: 150, min_duration_minutes: 120, max_duration_minutes: 180, booking_enabled: false },
  { service_key: 'rodent_sanitation_standard', default_duration_minutes: 300, min_duration_minutes: 240, max_duration_minutes: 360, booking_enabled: false },
  { service_key: 'rodent_sanitation_heavy', default_duration_minutes: 480, min_duration_minutes: 360, max_duration_minutes: 720, booking_enabled: false },
  { service_key: 'rodent_trapping_sanitation', default_duration_minutes: 300, min_duration_minutes: 180, max_duration_minutes: 480, booking_enabled: false },
  { service_key: 'rodent_trapping_exclusion_sanitation', default_duration_minutes: 360, min_duration_minutes: 240, max_duration_minutes: 600, booking_enabled: false },
  { service_key: 'dethatching', default_duration_minutes: 145, min_duration_minutes: 60, max_duration_minutes: 300, booking_enabled: false },
  { service_key: 'plugging', default_duration_minutes: 130, min_duration_minutes: 60, max_duration_minutes: 360, booking_enabled: false },
  { service_key: 'top_dressing', default_duration_minutes: 270, min_duration_minutes: 120, max_duration_minutes: 420, booking_enabled: false },
  { service_key: 'bed_bug_treatment', default_duration_minutes: 60, min_duration_minutes: 60, max_duration_minutes: 180, booking_enabled: false },
  { service_key: 'wildlife_trapping', default_duration_minutes: 60, min_duration_minutes: 45, max_duration_minutes: 120, booking_enabled: false },
  { service_key: 'mosquito_misting_install', default_duration_minutes: 360, min_duration_minutes: 240, max_duration_minutes: 600, booking_enabled: false },
]);

const HONEY_BEE_ROW = Object.freeze({
  service_key: 'honey_bee_removal',
  name: 'Honey Bee Removal Service',
  short_name: 'Honey Bees',
  description: 'Assessment and targeted removal or relocation coordination for honey bee colonies. Structural comb cutouts quoted after on-site inspection.',
  category: 'specialty',
  billing_type: 'one_time',
  default_duration_minutes: 45,
  min_duration_minutes: 30,
  max_duration_minutes: 90,
  pricing_type: 'variable',
  base_price: 175.00,
  price_range_min: 125.00,
  price_range_max: 450.00,
  is_waveguard: false,
  is_taxable: true,
  tax_service_key: 'pest_control',
  requires_license: true,
  license_category: 'GHP',
  min_tech_skill_level: 2,
  customer_visible: true,
  booking_enabled: false,
  is_active: true,
  is_archived: false,
  icon: '🐝',
  color: '#f59e0b',
  sort_order: 73,
  internal_notes: 'Split from bee_wasp_removal on 2026-12-08 (45m default, office-confirmed only).',
});

async function loadState(knex) {
  if (!(await knex.schema.hasTable('system_settings'))) return null;
  const row = await knex('system_settings').where({ key: STATE_KEY }).first('value');
  if (!row?.value) return null;
  try {
    return typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
  } catch {
    return null;
  }
}

async function saveState(knex, state) {
  if (!(await knex.schema.hasTable('system_settings'))) return;
  const value = JSON.stringify(state);
  const existing = await knex('system_settings').where({ key: STATE_KEY }).first('key');
  if (existing) {
    await knex('system_settings').where({ key: STATE_KEY }).update({ value, updated_at: knex.fn.now() });
  } else {
    await knex('system_settings').insert({ key: STATE_KEY, value, category: 'migration', description: 'Rollback snapshot for 20261208120000 service timeframes and honey bee split' });
  }
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('services'))) return;
  const existingState = (await loadState(knex)) || {};
  const previous = { ...(existingState.previous || {}) };
  for (const spec of CATALOG_UPDATES) {
    const row = await knex('services')
      .where({ service_key: spec.service_key })
      .forUpdate()
      .first('id', 'default_duration_minutes', 'min_duration_minutes', 'max_duration_minutes', 'booking_enabled');
    if (!row) continue;
    if (!Object.prototype.hasOwnProperty.call(previous, spec.service_key)) {
      previous[spec.service_key] = {
        default_duration_minutes: row.default_duration_minutes,
        min_duration_minutes: row.min_duration_minutes,
        max_duration_minutes: row.max_duration_minutes,
        booking_enabled: row.booking_enabled,
      };
    }
    const patch = {
      default_duration_minutes: spec.default_duration_minutes,
      min_duration_minutes: spec.min_duration_minutes,
      max_duration_minutes: spec.max_duration_minutes,
      ...(typeof spec.booking_enabled === 'boolean' ? { booking_enabled: spec.booking_enabled } : {}),
      updated_at: knex.fn.now(),
    };
    await knex('services').where({ id: row.id }).update(patch);
  }

  let insertedHoneyBeeId = existingState.insertedHoneyBeeId || null;
  const existingHoneyBee = await knex('services').where({ service_key: HONEY_BEE_ROW.service_key }).first('id');
  if (!existingHoneyBee) {
    const hasAppLogCol = await knex.schema.hasColumn('services', 'requires_application_log');
    const honeyBeePayload = hasAppLogCol ? { ...HONEY_BEE_ROW, requires_application_log: true } : HONEY_BEE_ROW;
    const inserted = await knex('services')
      .insert(honeyBeePayload)
      .onConflict('service_key')
      .ignore()
      .returning('id');
    insertedHoneyBeeId = inserted?.[0]?.id || insertedHoneyBeeId;
  }

  await saveState(knex, { previous, insertedHoneyBeeId });
};

async function rollbackHoneyBeeRow(knex, id) {
  const hasVisits = (await knex.schema.hasTable('scheduled_services'))
    && Boolean(await knex('scheduled_services').where({ service_id: id }).first('id'));
  const hasRecords = !hasVisits && (await knex.schema.hasTable('service_records'))
    && Boolean(await knex('service_records').where({ service_id: id }).first('id'));
  if (hasVisits || hasRecords) {
    await knex('services').where({ id }).update({ is_active: false, booking_enabled: false, updated_at: knex.fn.now() });
    return;
  }
  try {
    if (typeof knex.transaction === 'function') {
      await knex.transaction((sp) => sp('services').where({ id }).del());
    } else {
      await knex('services').where({ id }).del();
    }
  } catch {
    await knex('services').where({ id }).update({ is_active: false, booking_enabled: false, updated_at: knex.fn.now() });
  }
}

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('services')) || !(await knex.schema.hasTable('system_settings'))) return;
  const state = await loadState(knex);
  if (!state) return;
  for (const [serviceKey, prev] of Object.entries(state.previous || {})) {
    await knex('services').where({ service_key: serviceKey }).update({ ...prev, updated_at: knex.fn.now() });
  }
  if (state.insertedHoneyBeeId) {
    await rollbackHoneyBeeRow(knex, state.insertedHoneyBeeId);
  }
  await knex('system_settings').where({ key: STATE_KEY }).del();
};

exports._test = { STATE_KEY, CATALOG_UPDATES, HONEY_BEE_ROW };
