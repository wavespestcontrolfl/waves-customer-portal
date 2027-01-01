// Deleting an equipment item on real PostgreSQL. Rows are made here and removed after.
const SKIP = !process.env.DATABASE_URL;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

(SKIP ? describe.skip : describe)('deleting an equipment item (real PG)', () => {
  let db;
  let deleteEquipment;
  const ids = [];

  beforeAll(() => {
    db = require('../models/db');
    ({ deleteEquipment } = require('../services/equipment-delete'));
  });
  afterEach(async () => { await db('equipment').whereIn('id', ids.splice(0)).del(); });
  afterAll(() => db.destroy());

  async function item(fields = {}) {
    const [row] = await db('equipment').insert({ name: 'Synthetic item', category: 'tool', status: 'active', ...fields }).returning('*');
    ids.push(row.id);
    return row;
  }
  const remove = (row) => db.transaction((trx) => deleteEquipment(trx, { id: row.id }));
  const kept = async (row) => Boolean(await db('equipment').where({ id: row.id }).first('id'));

  test('an item with no records goes, also from a truck, and the row is kept in the audit log', async () => {
    const truck = await item({ category: 'vehicle' });
    const tool = await item({ assigned_vehicle_id: truck.id });
    expect(await remove(tool)).toBeNull();
    expect([await kept(tool), await kept(truck)]).toEqual([false, true]);
    const [saved] = await db('audit_log').where({ resource_type: 'equipment', resource_id: tool.id });
    expect([saved.action, saved.metadata.before.name]).toEqual(['equipment_deleted', 'Synthetic item']);
  });

  test('saved records are named, and nothing goes', async () => {
    const truck = await item({ name: 'Synthetic truck', category: 'vehicle' });
    const tool = await item({ assigned_vehicle_id: truck.id });
    await db('maintenance_records').insert({ equipment_id: truck.id, task_name: 'Oil change', maintenance_type: 'scheduled', performed_at: new Date() });
    await db('equipment_checks').insert({ vehicle_id: truck.id, results: JSON.stringify([{ equipment_id: tool.id, state: 'present' }]) });
    expect(await remove(truck)).toEqual({ status: 409, error: 'Synthetic truck has service entries, truck checks, and items on it. Deleting it would lose them, so it was not deleted. Set its status to retired instead.' });
    expect((await remove(tool)).error).toContain('Synthetic item has truck checks.');
    expect([await kept(truck), await kept(tool), await db('maintenance_records').where({ equipment_id: truck.id }).then((r) => r.length)]).toEqual([true, true, 1]);
  });

  test('a truck with an insurance card stays', async () => {
    const truck = await item({ name: 'Synthetic truck', category: 'vehicle' });
    const [card] = await db('company_documents').insert({ title: 'Sample card', category: 'insurance', file_name: 'c.pdf', s3_key: 'k', equipment_id: truck.id }).returning('id');
    const answer = await remove(truck);
    await db('company_documents').where({ id: card.id }).del();
    expect(answer.error).toContain('Synthetic truck has an insurance card.');
    expect(await kept(truck)).toBe(true);
  });

  test('every table that points at equipment is checked', async () => {
    const { rows } = await db.raw(`SELECT c.conrelid::regclass::text AS table, a.attname AS column FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey) WHERE c.contype = 'f' AND c.confrelid = 'equipment'::regclass`);
    const source = require('fs').readFileSync(require.resolve('../services/equipment-delete'), 'utf8');
    expect(rows.length).toBeGreaterThan(20);
    expect(rows.filter((row) => !source.includes(`['${row.table}'`) || !source.includes(`'${row.column}'`))).toEqual([]);
  });

  test('an item that is gone answers 404', async () => {
    expect((await remove({ id: '00000000-0000-4000-8000-000000000000' })).status).toBe(404);
  });
});
