'use strict';

/**
 * Calibrate service catalog durations & booking flags (owner 2026-12-08) and
 * split Honey Bee Removal (45m, office-confirmed) from Bee/Wasp Nest Removal (30m).
 *
 * Updates ONLY the `services` catalog table (never mutates existing
 * `scheduled_services`, recurring templates, or customer prices).
 * Fully reversible via `system_settings` snapshot.
 */

const { normalizeRequirements } = require('../../services/service-closeout-requirements');

const STATE_KEY = 'migration_state:20261208120000_service_timeframes_and_honey_bee_split';
const CLOSEOUT_SOURCE_MARKER = 'specialty_fdacs_log_v1';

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
  { service_key: 'bora_care', default_duration_minutes: 195, min_duration_minutes: 60, max_duration_minutes: 360, booking_enabled: false },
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
  if (!(await knex.schema.hasTable('system_settings'))) {
    throw new Error('system_settings table is required to store rollback state for 20261208120000');
  }
  const value = JSON.stringify(state);
  const existing = await knex('system_settings').where({ key: STATE_KEY }).first('key');
  if (existing) {
    await knex('system_settings').where({ key: STATE_KEY }).update({ value, updated_at: knex.fn.now() });
  } else {
    await knex('system_settings').insert({ key: STATE_KEY, value, category: 'migration', description: 'Rollback snapshot for 20261208120000 service timeframes and honey bee split' });
  }
}

function buildHoneyBeeCloseoutFields(svcCols) {
  const effective = normalizeRequirements({ ...HONEY_BEE_ROW, id: 'preview' });
  const candidates = {
    requires_service_report: effective.requiresServiceReport,
    requires_application_log: true,
    required_photo_count: effective.requiredPhotoCount,
    requires_customer_signature: effective.requiresCustomerSignature,
    requires_customer_notice: true,
    closeout_requirements_source: CLOSEOUT_SOURCE_MARKER,
  };
  return Object.fromEntries(Object.entries(candidates).filter(([col]) => Boolean(svcCols[col])));
}

async function syncHoneyBeeRow(knex, svcCols, existingState) {
  const closeoutFields = buildHoneyBeeCloseoutFields(svcCols);
  let insertedHoneyBeeId = existingState.insertedHoneyBeeId || null;
  const existingHoneyBee = await knex('services').where({ service_key: HONEY_BEE_ROW.service_key }).forUpdate().first('id', 'is_active');
  if (!existingHoneyBee) {
    const inserted = await knex('services')
      .insert({ ...HONEY_BEE_ROW, ...closeoutFields })
      .onConflict('service_key')
      .ignore()
      .returning('id');
    return inserted?.[0]?.id || insertedHoneyBeeId;
  }
  if (existingState.retainedHoneyBeeId && String(existingHoneyBee.id) === String(existingState.retainedHoneyBeeId)) {
    await knex('services').where({ id: existingHoneyBee.id }).update({
      is_active: true, is_archived: false, customer_visible: true, booking_enabled: false,
      default_duration_minutes: HONEY_BEE_ROW.default_duration_minutes,
      min_duration_minutes: HONEY_BEE_ROW.min_duration_minutes,
      max_duration_minutes: HONEY_BEE_ROW.max_duration_minutes,
      ...closeoutFields, updated_at: knex.fn.now(),
    });
    return existingHoneyBee.id;
  }
  return insertedHoneyBeeId;
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('services'))) return;
  if (!(await knex.schema.hasTable('system_settings'))) {
    throw new Error('system_settings table is required before applying 20261208120000');
  }
  const svcCols = typeof knex('services').columnInfo === 'function' ? await knex('services').columnInfo() : {};
  const existingState = (await loadState(knex)) || {};
  const previous = { ...(existingState.previous || {}) };
  for (const spec of CATALOG_UPDATES) {
    const row = await knex('services')
      .where({ service_key: spec.service_key })
      .forUpdate()
      .first('id', 'default_duration_minutes', 'min_duration_minutes', 'max_duration_minutes', 'booking_enabled');
    if (!row) continue;
    const written = {
      default_duration_minutes: spec.default_duration_minutes,
      min_duration_minutes: spec.min_duration_minutes,
      max_duration_minutes: spec.max_duration_minutes,
      ...(typeof spec.booking_enabled === 'boolean' ? { booking_enabled: spec.booking_enabled } : {}),
    };
    if (!Object.prototype.hasOwnProperty.call(previous, spec.service_key)) {
      previous[spec.service_key] = {
        id: row.id,
        before: {
          default_duration_minutes: row.default_duration_minutes,
          min_duration_minutes: row.min_duration_minutes,
          max_duration_minutes: row.max_duration_minutes,
          booking_enabled: row.booking_enabled,
        },
        written,
      };
    }
    await knex('services').where({ id: row.id }).update({ ...written, updated_at: knex.fn.now() });
  }
  const insertedHoneyBeeId = await syncHoneyBeeRow(knex, svcCols, existingState);
  await saveState(knex, { previous, insertedHoneyBeeId, retainedHoneyBeeId: null });
};

const DURATION_COLS = ['min_duration_minutes', 'default_duration_minutes', 'max_duration_minutes'];

function buildSafeRollbackPatch(currentRow, entry) {
  const before = entry?.before || entry || {};
  const written = entry?.written || null;
  const patch = {};
  for (const [col, prevVal] of Object.entries(before)) {
    // Only revert columns that still hold what this migration wrote (preserves post-deploy staff edits).
    if (!written || (Object.prototype.hasOwnProperty.call(written, col) && currentRow[col] === written[col])) {
      patch[col] = prevVal;
    }
  }
  // Never leave an invalid duration range (min > default or default > max) after a partial restore.
  const mergedMin = patch.min_duration_minutes !== undefined ? patch.min_duration_minutes : currentRow.min_duration_minutes;
  const mergedDef = patch.default_duration_minutes !== undefined ? patch.default_duration_minutes : currentRow.default_duration_minutes;
  const mergedMax = patch.max_duration_minutes !== undefined ? patch.max_duration_minutes : currentRow.max_duration_minutes;
  if ((mergedMin != null && mergedDef != null && mergedMin > mergedDef)
    || (mergedDef != null && mergedMax != null && mergedDef > mergedMax)
    || (mergedMin != null && mergedMax != null && mergedMin > mergedMax)) {
    for (const col of DURATION_COLS) delete patch[col];
  }
  return patch;
}

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('services')) || !(await knex.schema.hasTable('system_settings'))) return;
  const state = await loadState(knex);
  if (!state) return;
  for (const [serviceKey, entry] of Object.entries(state.previous || {})) {
    const lookup = entry?.id ? { id: entry.id } : { service_key: serviceKey };
    const current = await knex('services').where(lookup).forUpdate()
      .first('id', 'default_duration_minutes', 'min_duration_minutes', 'max_duration_minutes', 'booking_enabled');
    if (!current) continue;
    const patch = buildSafeRollbackPatch(current, entry);
    if (Object.keys(patch).length > 0) {
      await knex('services').where({ id: current.id }).update({ ...patch, updated_at: knex.fn.now() });
    }
  }
  if (state.insertedHoneyBeeId) {
    // Non-destructive deactivation avoids ON DELETE CASCADE / SET NULL across package/add-on links
    // and preserves ownership so re-applying up() cleanly reactivates the retained row.
    await knex('services').where({ id: state.insertedHoneyBeeId }).update({
      is_active: false,
      is_archived: true,
      booking_enabled: false,
      customer_visible: false,
      updated_at: knex.fn.now(),
    });
    await saveState(knex, { previous: {}, insertedHoneyBeeId: null, retainedHoneyBeeId: state.insertedHoneyBeeId });
    return;
  }
  await knex('system_settings').where({ key: STATE_KEY }).del();
};

exports._test = { STATE_KEY, CLOSEOUT_SOURCE_MARKER, CATALOG_UPDATES, HONEY_BEE_ROW };
