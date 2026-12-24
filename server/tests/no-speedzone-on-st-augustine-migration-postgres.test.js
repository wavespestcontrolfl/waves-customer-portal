// Migration 20261222070000 on real Postgres (owner 2026-12-22: no SpeedZone on any St. Augustine).
// Runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('no SpeedZone on St. Augustine migration (real PG)', () => {
  const KEY = 'swfl_st_augustine_10_10';
  const OLD_RULE = 'Do not apply SpeedZone to Floratam, Bitterblue, or unknown/high-risk St. Augustine.';
  const NEW_RULE = 'Do not apply SpeedZone to any St. Augustine lawn, whatever the variety.';
  const migration = require('../models/migrations/20261222070000_no_speedzone_on_st_augustine');
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  // The suite's database has already run the migration, so each test first puts the seeded rows back.
  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => { await migration.down(trx); await work(trx); throw rollback; })).rejects.toBe(rollback);
  };
  const gates = (trx) => trx('lawn_protocol_gates as g').join('lawn_protocols as p', 'p.id', 'g.lawn_protocol_id')
    .where({ 'p.protocol_key': KEY, 'g.gate_key': 'speedzone_cultivar_gate' }).orderBy('p.version')
    .select('g.id', 'p.version', 'g.title', 'g.rule_text', 'g.logic', 'g.severity');
  const windows = (trx) => trx('lawn_protocol_windows as w').join('lawn_protocols as p', 'p.id', 'w.lawn_protocol_id')
    .where({ 'p.protocol_key': KEY, 'p.version': '2026.05' }).orderBy('w.month')
    .select('w.id', 'w.window_key', 'w.required_tasks', 'w.assessment_bridge', 'w.wiki_refs');
  const others = (trx) => Promise.all(['lawn_protocol_gates', 'lawn_protocol_windows'].map((table) => trx(`${table} as t`)
    .join('lawn_protocols as p', 'p.id', 't.lawn_protocol_id').whereNot('p.protocol_key', KEY).orderBy('t.id').select('t.*')));

  test('both versions ban every variety, the two task tags go, and the other grasses are untouched', () => rolledBack(async (trx) => {
    const otherBefore = await others(trx);
    expect((await gates(trx)).map((row) => [row.version, row.rule_text])).toEqual([['2026.05', OLD_RULE], ['2026.10-v13', OLD_RULE]]);
    await migration.up(trx);
    for (const row of await gates(trx)) {
      expect(row).toMatchObject({ rule_text: NEW_RULE, severity: 'block', logic: { product: 'SpeedZone', blockedCultivars: ['all'] } });
    }
    const after = await windows(trx);
    expect(after).toHaveLength(12);
    expect(JSON.stringify(after)).not.toMatch(/speedzone/i);
    expect(after.find((row) => row.window_key === 'apr_insect_preventive').required_tasks).toEqual(['premium_pgr_gate', 'north_port_zero_np']);
    expect(after.find((row) => row.window_key === 'sep_blackout_closeout').required_tasks).toEqual(['large_patch_mapping', 'sedge_spot_only']);
    expect(await others(trx)).toEqual(otherBefore);
  }));

  test('a second run changes nothing, and down restores the rows exactly', () => rolledBack(async (trx) => {
    const before = [await gates(trx), await windows(trx)];
    await migration.up(trx);
    const once = await trx('lawn_protocol_audit_log').where({ action: 'no_speedzone_st_augustine' }).count('* as n').first();
    expect(Number(once.n)).toBe(4);
    await migration.up(trx);
    expect(await trx('lawn_protocol_audit_log').where({ action: 'no_speedzone_st_augustine' }).count('* as n').first()).toEqual(once);
    await migration.down(trx);
    expect([await gates(trx), await windows(trx)]).toEqual(before);
  }));

  test('a rule staff edited is left alone, going up and coming down', () => rolledBack(async (trx) => {
    const [first, second] = await gates(trx);
    await trx('lawn_protocol_gates').where({ id: first.id }).update({ rule_text: 'Edited before' });
    await migration.up(trx);
    expect((await gates(trx)).map((row) => row.rule_text)).toEqual(['Edited before', NEW_RULE]);
    await trx('lawn_protocol_gates').where({ id: second.id }).update({ rule_text: 'Edited after' });
    await migration.down(trx);
    expect((await gates(trx)).map((row) => row.rule_text)).toEqual(['Edited before', 'Edited after']);
  }));
});
