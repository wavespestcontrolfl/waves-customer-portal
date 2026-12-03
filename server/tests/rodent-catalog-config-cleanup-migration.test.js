const migration = require('../models/migrations/20261202233000_rodent_catalog_config_cleanup');

function makeMockKnex(seed = {}) {
  const state = {
    services: (seed.services || []).map((r) => ({ ...r })),
    pricing_config: (seed.pricing_config || []).map((r) => ({ ...r, data: JSON.parse(JSON.stringify(r.data)) })),
    system_settings: (seed.system_settings || []).map((r) => ({ ...r })),
  };
  const fn = { now: () => 'NOW()' };
  const schema = { hasTable: async (t) => Object.prototype.hasOwnProperty.call(state, t) };

  const knex = (table) => {
    let filters = [];
    const match = (row) => filters.every(([k, v]) => row[k] === v);
    const builder = {
      where(objOrKey, val) {
        if (typeof objOrKey === 'object') {
          for (const [k, v] of Object.entries(objOrKey)) filters.push([k, v]);
        } else {
          filters.push([objOrKey, val]);
        }
        return builder;
      },
      async first() {
        const hit = state[table].find(match);
        return hit ? JSON.parse(JSON.stringify(hit)) : undefined;
      },
      async update(patch) {
        let count = 0;
        state[table] = state[table].map((row) => {
          if (!match(row)) return row;
          count += 1;
          return {
            ...row,
            ...JSON.parse(JSON.stringify(patch)),
            ...(table === 'pricing_config' && typeof patch.data === 'string' ? { data: JSON.parse(patch.data) } : {}),
          };
        });
        return count;
      },
      async insert(row) {
        state[table].push(JSON.parse(JSON.stringify(row)));
        return 1;
      },
      async del() {
        const before = state[table].length;
        state[table] = state[table].filter((r) => !match(r));
        return before - state[table].length;
      },
    };
    return builder;
  };
  knex.schema = schema;
  knex.fn = fn;
  knex._state = state;
  return knex;
}

describe('20261202233000_rodent_catalog_config_cleanup', () => {
  test('up updates sanitation durations and strips retired keys, and down restores exact prior values', async () => {
    const db = makeMockKnex({
      services: [
        { id: 's1', service_key: 'rodent_sanitation_light', default_duration_minutes: 60 },
        { id: 's2', service_key: 'rodent_sanitation_standard', default_duration_minutes: 60 },
        { id: 's3', service_key: 'rodent_sanitation_heavy', default_duration_minutes: 60 },
      ],
      pricing_config: [
        {
          id: 'pc-g',
          config_key: 'rodent_guarantee',
          data: {
            standard: 199,
            complex: 249,
            estate: 299,
            eligibility_requires: ['trappingCompleted', 'exclusionCompleted', 'sanitationCompletedOrPhotoBaseline', 'noActivityAfterFinalTrapCheck'],
          },
        },
        {
          id: 'pc-d',
          config_key: 'rodent_dead_animal_removal',
          data: {
            reachable: { alone: 199, riding: 199, on_site_min: 45 },
            attic: { alone: 299, riding: 299, on_site_min: 90 },
          },
        },
      ],
    });

    await migration.up(db);

    expect(db._state.services.map((s) => [s.service_key, s.default_duration_minutes])).toEqual([
      ['rodent_sanitation_light', 120],
      ['rodent_sanitation_standard', 240],
      ['rodent_sanitation_heavy', 420],
    ]);
    const gData = db._state.pricing_config.find((r) => r.config_key === 'rodent_guarantee').data;
    expect(gData.eligibility_requires).toEqual(['trappingCompleted', 'exclusionCompleted', 'noActivityAfterFinalTrapCheck']);
    const dData = db._state.pricing_config.find((r) => r.config_key === 'rodent_dead_animal_removal').data;
    expect(dData).toEqual({
      reachable: { alone: 199, on_site_min: 45 },
      attic: { alone: 299, on_site_min: 90 },
    });

    // Idempotent second run changes nothing
    await migration.up(db);
    expect(db._state.pricing_config.find((r) => r.config_key === 'rodent_dead_animal_removal').data).toEqual({
      reachable: { alone: 199, on_site_min: 45 },
      attic: { alone: 299, on_site_min: 90 },
    });

    // Clean rollback restores exact prior values
    await migration.down(db);
    expect(db._state.services.map((s) => s.default_duration_minutes)).toEqual([60, 60, 60]);
    expect(db._state.pricing_config.find((r) => r.config_key === 'rodent_guarantee').data.eligibility_requires).toContain('sanitationCompletedOrPhotoBaseline');
    expect(db._state.pricing_config.find((r) => r.config_key === 'rodent_dead_animal_removal').data.reachable.riding).toBe(199);
    expect(db._state.pricing_config.find((r) => r.config_key === 'rodent_dead_animal_removal').data.attic.riding).toBe(299);
  });
});
