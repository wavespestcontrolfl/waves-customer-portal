/**
 * Clean up live rodent catalog durations and retired pricing_config keys (owner 2026-12-02):
 *  1) Set services.default_duration_minutes for rodent_sanitation_light (120),
 *     rodent_sanitation_standard (240), and rodent_sanitation_heavy (420) to match
 *     the pricing engine and dispatch scheduling standards.
 *  2) Strip retired 'sanitationCompletedOrPhotoBaseline' from pricing_config.rodent_guarantee.eligibility_requires.
 *  3) Strip retired 'riding' key from pricing_config.rodent_dead_animal_removal.{reachable,attic}.
 */

const STATE_KEY = 'migration.20261202233000.state';

const SANITATION_DURATIONS = Object.freeze({
  rodent_sanitation_light: 120,
  rodent_sanitation_standard: 240,
  rodent_sanitation_heavy: 420,
});

function parseJson(raw) {
  if (raw && typeof raw === 'object') return JSON.parse(JSON.stringify(raw));
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return null; }
  }
  return null;
}

async function loadState(knex) {
  if (!(await knex.schema.hasTable('system_settings'))) return null;
  const row = await knex('system_settings').where({ key: STATE_KEY }).first();
  return row ? parseJson(row.value) : null;
}

async function saveState(knex, nextState) {
  if (!(await knex.schema.hasTable('system_settings'))) return;
  const existing = (await loadState(knex)) || {};
  const merged = {
    priorDurations: { ...nextState.priorDurations, ...(existing.priorDurations || {}) },
    guaranteeHadRetired: Boolean(existing.guaranteeHadRetired || nextState.guaranteeHadRetired),
    deadAnimalPriorRiding: { ...nextState.deadAnimalPriorRiding, ...(existing.deadAnimalPriorRiding || {}) },
  };
  const value = JSON.stringify(merged);
  const updated = await knex('system_settings')
    .where({ key: STATE_KEY })
    .update({ value, updated_at: knex.fn.now() });
  if (!updated) await knex('system_settings').insert({ key: STATE_KEY, value });
}

async function cleanGuaranteeConfigUp(knex) {
  const row = await knex('pricing_config').where({ config_key: 'rodent_guarantee' }).first();
  const data = parseJson(row?.data);
  if (!data || !Array.isArray(data.eligibility_requires) || !data.eligibility_requires.includes('sanitationCompletedOrPhotoBaseline')) {
    return false;
  }
  data.eligibility_requires = data.eligibility_requires.filter((k) => k !== 'sanitationCompletedOrPhotoBaseline');
  await knex('pricing_config')
    .where({ id: row.id })
    .update({ data: JSON.stringify(data), updated_at: knex.fn.now() });
  return true;
}

async function cleanDeadAnimalRidingUp(knex) {
  const row = await knex('pricing_config').where({ config_key: 'rodent_dead_animal_removal' }).first();
  const data = parseJson(row?.data);
  if (!data) return {};
  const prior = {};
  for (const tier of ['reachable', 'attic']) {
    if (data[tier] && typeof data[tier] === 'object' && 'riding' in data[tier]) {
      prior[tier] = data[tier].riding;
      delete data[tier].riding;
    }
  }
  if (Object.keys(prior).length) {
    await knex('pricing_config')
      .where({ id: row.id })
      .update({ data: JSON.stringify(data), updated_at: knex.fn.now() });
  }
  return prior;
}

async function restoreGuaranteeConfigDown(knex) {
  const row = await knex('pricing_config').where({ config_key: 'rodent_guarantee' }).first();
  const data = parseJson(row?.data);
  if (!data || !Array.isArray(data.eligibility_requires) || data.eligibility_requires.includes('sanitationCompletedOrPhotoBaseline')) {
    return;
  }
  data.eligibility_requires.push('sanitationCompletedOrPhotoBaseline');
  await knex('pricing_config')
    .where({ id: row.id })
    .update({ data: JSON.stringify(data), updated_at: knex.fn.now() });
}

async function restoreDeadAnimalRidingDown(knex, priorRiding) {
  const row = await knex('pricing_config').where({ config_key: 'rodent_dead_animal_removal' }).first();
  const data = parseJson(row?.data);
  if (!data) return;
  for (const [tier, val] of Object.entries(priorRiding)) {
    if (data[tier] && typeof data[tier] === 'object' && !('riding' in data[tier])) {
      data[tier].riding = val;
    }
  }
  await knex('pricing_config')
    .where({ id: row.id })
    .update({ data: JSON.stringify(data), updated_at: knex.fn.now() });
}

exports.up = async function up(knex) {
  const state = { priorDurations: {}, guaranteeHadRetired: false, deadAnimalPriorRiding: {} };

  if (await knex.schema.hasTable('services')) {
    for (const [serviceKey, targetMin] of Object.entries(SANITATION_DURATIONS)) {
      const row = await knex('services').where({ service_key: serviceKey }).first();
      if (row && Number(row.default_duration_minutes) !== targetMin) {
        state.priorDurations[serviceKey] = row.default_duration_minutes ?? null;
        await knex('services').where({ id: row.id }).update({ default_duration_minutes: targetMin, updated_at: knex.fn.now() });
      }
    }
  }

  if (await knex.schema.hasTable('pricing_config')) {
    state.guaranteeHadRetired = await cleanGuaranteeConfigUp(knex);
    state.deadAnimalPriorRiding = await cleanDeadAnimalRidingUp(knex);
  }

  if (Object.keys(state.priorDurations).length || state.guaranteeHadRetired || Object.keys(state.deadAnimalPriorRiding).length) {
    await saveState(knex, state);
  }
};

exports.down = async function down(knex) {
  const state = await loadState(knex);
  if (!state) return;

  if (await knex.schema.hasTable('services') && state.priorDurations) {
    for (const [serviceKey, prior] of Object.entries(state.priorDurations)) {
      await knex('services')
        .where({ service_key: serviceKey, default_duration_minutes: SANITATION_DURATIONS[serviceKey] })
        .update({ default_duration_minutes: prior, updated_at: knex.fn.now() });
    }
  }

  if (await knex.schema.hasTable('pricing_config')) {
    if (state.guaranteeHadRetired) await restoreGuaranteeConfigDown(knex);
    if (state.deadAnimalPriorRiding && Object.keys(state.deadAnimalPriorRiding).length) {
      await restoreDeadAnimalRidingDown(knex, state.deadAnimalPriorRiding);
    }
  }

  if (await knex.schema.hasTable('system_settings')) {
    await knex('system_settings').where({ key: STATE_KEY }).del();
  }
};

exports.SANITATION_DURATIONS = SANITATION_DURATIONS;
