/**
 * A service form sends the updated_at it opened with, and the UPDATE refuses an older one.
 * PostgreSQL keeps microseconds and the browser only gets milliseconds, so this needs the real column.
 */
jest.mock('../services/audit-log', () => ({
  auditServiceCatalogChange: jest.fn(async () => {}),
  auditServicePackageChange: jest.fn(async () => {}),
}));

const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

describeDb('saving a service opened on an older copy (PostgreSQL)', () => {
  const db = require('../models/db');
  const serviceLibrary = require('../services/service-library');
  const key = `qa_stale_save_${process.pid}`;
  let id;

  beforeAll(async () => {
    [{ id }] = await db('services').insert({
      service_key: key, name: 'QA Stale Save', category: 'other', billing_type: 'one_time',
      pricing_type: 'variable', updated_at: db.raw("'2026-12-19 15:00:00.123456+00'::timestamptz"),
    }).returning('id');
  });
  afterAll(async () => {
    await db('services').where({ service_key: key }).del();
    await db.destroy();
  });

  test('the copy the browser holds saves once; the same copy is refused after that', async () => {
    const opened = JSON.parse(JSON.stringify(await db('services').where({ id }).first())).updated_at;
    expect(opened).toBe('2026-12-19T15:00:00.123Z');

    const saved = await serviceLibrary.updateService(id, { name: 'QA First Save', expected_updated_at: opened });
    expect(saved.name).toBe('QA First Save');

    await expect(serviceLibrary.updateService(id, { name: 'QA Second Save', expected_updated_at: opened }))
      .rejects.toMatchObject({ status: 409, code: 'record_changed' });
    expect(await db('services').where({ id }).first('name')).toEqual({ name: 'QA First Save' });

    const again = JSON.parse(JSON.stringify(saved)).updated_at;
    await expect(serviceLibrary.updateService(id, { name: 'QA Third Save', expected_updated_at: again }))
      .resolves.toMatchObject({ name: 'QA Third Save' });
  });

  test('two people saving the same copy at once: one save lands, the other is refused', async () => {
    const opened = JSON.parse(JSON.stringify(await db('services').where({ id }).first())).updated_at;
    const results = await Promise.allSettled(['QA Left', 'QA Right']
      .map((name) => serviceLibrary.updateService(id, { name, expected_updated_at: opened })));

    const landed = results.filter((result) => result.status === 'fulfilled');
    expect(landed).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected').reason).toMatchObject({ status: 409, code: 'record_changed' });
    expect(await db('services').where({ id }).first('name')).toEqual({ name: landed[0].value.name });
  });
});
