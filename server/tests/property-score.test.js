// Property Score: every component states presence or status; nothing is scored
// for the customer (lawn and tree & shrub owner 2026-12-22, pest 2026-12-24).

const { _test } = require('../services/property-score');
const { lawnOverall, lawnStressDamage } = require('../services/lawn-health-shared');

describe('pest component', () => {
  it('shows the program, never a number', async () => {
    const active = await _test.pestComponent(new Set(['pest']));
    expect(active).toEqual({ key: 'pest', label: 'Pest', status: 'active', reason: 'Your pest protection program is active.' });
    expect((await _test.pestComponent(new Set())).status).toBe('not_monitored');
  });
});

// The shared lawn math must keep the exact route behavior it was extracted
// from (four-category weighting, legacy-row recompute).
describe('lawn-health-shared extraction', () => {
  it('recomputes legacy rows without stress_damage under the four-category model', () => {
    const legacy = { turf_density: 80, weed_suppression: 60, color_health: 70, fungus_control: 90, thatch_level: 50, overall_score: 42 };
    // stored overall ignored because stress_damage is absent
    expect(lawnStressDamage(legacy)).toBe(50);
    expect(lawnOverall(legacy)).toBe(Math.round(80 * 0.30 + 60 * 0.25 + 70 * 0.25 + 50 * 0.20));
  });

  it('trusts the stored overall for four-category rows', () => {
    expect(lawnOverall({ overall_score: 87, stress_damage: 70 })).toBe(87);
  });
});

describe('buildPropertyScore', () => {
  it('scores nothing and lists the four protection domains', async () => {
    const { buildPropertyScore } = require('../services/property-score');
    const knex = () => { throw new Error('no database'); };
    const result = await buildPropertyScore('c1', knex);
    const { components } = result;
    expect(result).not.toHaveProperty('overall');
    expect(components.map((c) => c.key)).toEqual(['pest', 'termite', 'mosquito', 'irrigation']);
  });
});
