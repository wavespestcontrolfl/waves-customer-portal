/**
 * A service form sends the updated_at it opened with, and an older one is refused.
 * PostgreSQL keeps microseconds and the browser only gets milliseconds, so this needs the real column.
 */
const { randomUUID } = require('node:crypto');

jest.mock('../services/audit-log', () => ({
  auditServiceCatalogChange: jest.fn(async () => {}),
  auditServicePackageChange: jest.fn(async () => {}),
}));

const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

describeDb('saving a service opened on an older copy (PostgreSQL)', () => {
  const db = require('../models/db');
  const serviceLibrary = require('../services/service-library');
  let id;

  beforeAll(async () => {
    [{ id }] = await db('services').insert({
      service_key: `qa_stale_save_${randomUUID()}`, name: 'QA Stale Save', category: 'other', billing_type: 'one_time',
      pricing_type: 'variable', updated_at: db.raw("'2026-12-19 15:00:00.123456+00'::timestamptz"),
    }).returning('id');
  });
  afterAll(async () => {
    if (id) await db('services').where({ id }).del();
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

  test('a save that names no copy cannot write over one that landed while it was prepared', async () => {
    const landed = { name: 'QA Landed First', updated_at: new Date(Date.now() + 60_000) };
    const other = await db.transaction();
    let late;
    try {
      await other('services').where({ id }).update(landed);
      late = serviceLibrary.updateService(id, { name: 'QA Late' }).then(() => 'saved', (err) => err.code);
      // Asked on the connection that holds the lock, so the test needs no more than two.
      const blocked = () => other.raw('SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))');
      for (let tries = 0; !(await blocked()).rows.length; tries += 1) {
        if (tries === 200) throw new Error('the late save never reached its UPDATE');
        await new Promise((done) => setTimeout(done, 20));
      }
      await other.commit();
    } finally {
      if (!other.isCompleted()) await other.rollback();
    }

    expect(await late).toBe('record_changed');
    expect(await db('services').where({ id }).first('name', 'updated_at')).toEqual(landed);
  });

  test('an archive from an older copy is refused; from the latest one it lands', async () => {
    const opened = JSON.parse(JSON.stringify(await db('services').where({ id }).first())).updated_at;
    const saved = await serviceLibrary.updateService(id, { name: 'QA Renamed', expected_updated_at: opened });

    await expect(serviceLibrary.deactivateService(id, { opened })).rejects.toMatchObject({ status: 409, code: 'record_changed' });
    expect(await db('services').where({ id }).first('is_archived')).toEqual({ is_archived: false });
    await expect(serviceLibrary.deactivateService(id, { opened: saved.updated_at.toISOString() }))
      .resolves.toMatchObject({ is_archived: true, is_active: false });
  });
});
