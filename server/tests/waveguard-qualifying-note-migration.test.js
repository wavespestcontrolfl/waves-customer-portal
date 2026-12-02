const migration = require('../models/migrations/20261202000010_waveguard_qualifying_note_sync');

function makeMockKnex(initialRow) {
  let row = initialRow ? { ...initialRow } : null;
  const updates = [];
  const fn = (table) => {
    if (table !== 'pricing_config') throw new Error(`unexpected table ${table}`);
    return {
      where: ({ config_key: key }) => ({
        first: async () => (row && row.config_key === key ? { ...row } : null),
        update: async (payload) => {
          updates.push(payload);
          if (row && row.config_key === key) {
            row = { ...row, ...payload };
          }
          return 1;
        },
      }),
    };
  };
  fn.fn = { now: () => 'NOW' };
  return { knex: fn, getRow: () => row, updates };
}

describe('20261202000010_waveguard_qualifying_note_sync', () => {
  it('updates stale April 15 waveguard_qualifying note/services in up() and restores in down()', async () => {
    const initial = {
      config_key: 'waveguard_qualifying',
      data: {
        services: ['lawn_care', 'pest_control', 'tree_shrub', 'mosquito', 'termite_bait'],
        note: 'Palm injection and rodent bait are NOT qualifiers',
      },
    };
    const { knex, getRow, updates } = makeMockKnex(initial);

    await migration.up(knex);
    expect(updates).toHaveLength(1);
    const upData = JSON.parse(getRow().data);
    expect(upData.services).toContain('rodent_bait');
    expect(upData.services).toContain('termite_bait');
    expect(upData.note).toMatch(/rodent_bait is a full WaveGuard qualifier/i);
    expect(upData.note).toMatch(/palm_injection is not a qualifier/i);

    await migration.down(knex);
    expect(updates).toHaveLength(2);
    const downData = JSON.parse(getRow().data);
    expect(downData.services).not.toContain('rodent_bait');
    expect(downData.note).toBe('Palm injection and rodent bait are NOT qualifiers');
  });

  it('no-ops cleanly when pricing_config row is absent', async () => {
    const { knex, updates } = makeMockKnex(null);
    await migration.up(knex);
    await migration.down(knex);
    expect(updates).toHaveLength(0);
  });
});
