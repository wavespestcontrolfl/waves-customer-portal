// Technician training dates through PostgreSQL: the migration (columns, checks, unique key, cascade, up/down/up), the training-day
// routes against the real table (add, duplicate, delete, record, the licenses read and the date save), and the daily sweep's
// dedupe and close on real notifications rows. Every write runs in a transaction that is rolled back. Synthetic data only.
// The sweep writes admin bell rows and nothing else: no text, email or push. Skips without DATABASE_URL (CI runs it against the
// migrated database).
const SKIP = !process.env.DATABASE_URL;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

jest.mock('../models/db', () => {
  const db = (...args) => mockPg(...args);
  for (const name of ['raw', 'transaction', 'queryBuilder', 'ref']) db[name] = (...args) => mockPg[name](...args);
  for (const name of ['schema', 'fn']) Object.defineProperty(db, name, { get: () => mockPg[name] });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/compliance', () => ({}));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => { req.techRole = 'admin'; req.technicianId = mockAdminId; req.technician = { email: 'contact@wavespestcontrol.com' }; next(); },
  requireAdmin: (req, res, next) => next(),
}));

const knex = require('knex');
const express = require('express');
const { randomUUID } = require('crypto');
const migration = require('../models/migrations/20261029120000_technician_training_dates');
const reminders = require('../services/technician-training-reminders');

const describeDb = SKIP ? describe.skip : describe;
jest.setTimeout(60000);
let database;
let mockPg;
let mockAdminId = randomUUID();
let server;
let baseUrl;

describeDb('Technician training dates (PostgreSQL)', () => {
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    const ciTest = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname === '/waves_test';
    if (!privateQa && !ciTest) throw new Error('Use a verified, task-private QA database or the isolated CI database');
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } });
    mockPg = database;
    const app = express();
    app.use(express.json());
    app.use('/api/admin/compliance-v2', require('../routes/admin-compliance-v2'));
    app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
    server = await new Promise((resolve) => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    baseUrl = `http://127.0.0.1:${server.address().port}/api/admin/compliance-v2`;
  });
  beforeEach(async () => {
    mockPg = await database.transaction();
    mockAdminId = randomUUID();
    await mockPg('technicians').insert({ id: mockAdminId, name: 'Fixture admin', role: 'admin' });
  });
  afterEach(async () => { const trx = mockPg; mockPg = database; await trx.rollback(); });
  afterAll(async () => {
    if (server) await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    if (database) await database.destroy();
  });

  const call = async (method, url, body) => {
    const res = await fetch(`${baseUrl}${url}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  const employee = async (over = {}) => {
    const id = randomUUID();
    await mockPg('technicians').insert({ id, name: 'Fixture employee', hire_date: '2026-10-01', role: 'technician', ...over });
    return id;
  };
  const day = (over = {}) => ({ training_date: '2026-10-02', hours: 8, category: 'GHP', topics: 'Label reading, PPE', trainer_name: 'Fixture operator', materials: 'SDS', ...over });
  const bells = (techId) => mockPg('notifications').where({ recipient_type: 'admin' }).whereRaw("metadata->>'dedupeKey' LIKE ?", [`tech-training:%:${techId}:%`]).orderBy('created_at');

  describe('migration', () => {
    test('adds four date columns and the training-days table with its checks, unique key and cascade', async () => {
      const columns = await mockPg('information_schema.columns').where({ table_name: 'technicians' })
        .whereIn('column_name', ['id_card_applied_on', 'id_card_issued_on', 'classroom_hours_done_on', 'renewal_training_done_on']).select('column_name', 'data_type', 'is_nullable');
      expect(columns).toHaveLength(4);
      expect(columns.every((c) => c.data_type === 'date' && c.is_nullable === 'YES')).toBe(true);

      const id = await employee();
      const insert = (over) => mockPg('technician_training_days').insert({ technician_id: id, training_date: '2026-10-02', hours: 8, category: 'GHP', topics: 't', trainer_name: 'x', ...over });
      await insert({});
      const attempt = async (over) => { await mockPg.raw('SAVEPOINT s'); try { await insert(over); } catch (err) { await mockPg.raw('ROLLBACK TO SAVEPOINT s'); return err.constraint || err.code; } await mockPg.raw('RELEASE SAVEPOINT s'); return null; };
      expect(await attempt({})).toBe('technician_training_days_day_category_uniq');
      expect(await attempt({ training_date: '2026-10-03', hours: 0 })).toBe('technician_training_days_hours_check');
      expect(await attempt({ training_date: '2026-10-03', hours: 16.01 })).toBe('technician_training_days_hours_check');
      expect(await attempt({ training_date: '2026-10-03', category: 'Rodent' })).toBe('technician_training_days_category_check');
      expect(await attempt({ training_date: '2026-10-03', topics: null })).toBe('23502');
      expect(await attempt({ training_date: '2026-10-03', category: 'L&O' })).toBeNull();
      expect(await attempt({ training_date: '2026-10-03', category: 'Termite/WDO', hours: 16 })).toBeNull();

      await mockPg('technicians').where({ id }).del();
      expect(Number((await mockPg('technician_training_days').where({ technician_id: id }).count('* as n').first()).n)).toBe(0);
    });

    test('down removes only what this migration added, and up restores it (idempotent)', async () => {
      await migration.down(mockPg);
      expect(await mockPg.schema.hasTable('technician_training_days')).toBe(false);
      expect(await mockPg.schema.hasColumn('technicians', 'id_card_issued_on')).toBe(false);
      expect(await mockPg.schema.hasColumn('technicians', 'hire_date')).toBe(true);
      await migration.up(mockPg);
      await migration.up(mockPg);
      expect(await mockPg.schema.hasTable('technician_training_days')).toBe(true);
      expect(await mockPg.schema.hasColumn('technicians', 'renewal_training_done_on')).toBe(true);
    });
  });

  describe('routes', () => {
    test('add, list in date order, duplicate, delete, and the printable record', async () => {
      const id = await employee();
      expect((await call('POST', `/licenses/${id}/training-days`, day({ training_date: '2026-10-05', topics: 'Termite biology', category: 'Termite/WDO', hours: 7.5 }))).status).toBe(201);
      const first = await call('POST', `/licenses/${id}/training-days`, day());
      expect(first.status).toBe(201);
      expect(first.body.day).toMatchObject({ trainingDate: '2026-10-02', hours: 8, category: 'GHP', trainerName: 'Fixture operator', createdBy: mockAdminId });
      expect((await call('POST', `/licenses/${id}/training-days`, day())).status).toBe(409);
      expect((await call('POST', `/licenses/${randomUUID()}/training-days`, day())).status).toBe(404);

      const list = await call('GET', `/licenses/${id}/training-days`);
      expect(list.body.days.map((d) => d.trainingDate)).toEqual(['2026-10-02', '2026-10-05']);
      expect(list.body.summary).toMatchObject({ days: 2, hours: 15.5, categories: ['GHP', 'Termite/WDO'], fiveDaysDone: false });

      const record = await call('GET', `/licenses/${id}/training-record`);
      expect(record.body.technician).toMatchObject({ id, name: 'Fixture employee', hireDate: '2026-10-01' });
      expect(record.body.totals).toMatchObject({ days: 2, hours: 15.5 });
      expect(record.body.signatures[0].role).toBe('Certified operator in charge');

      expect((await call('DELETE', `/licenses/${randomUUID()}/training-days/${first.body.day.id}`)).status).toBe(404);
      expect((await call('DELETE', `/licenses/${id}/training-days/${first.body.day.id}`)).status).toBe(200);
      expect((await call('GET', `/licenses/${id}/training-days`)).body.days).toHaveLength(1);
    });

    test('a training day is corrected in place, and what it said before stays in the audit log', async () => {
      const id = await employee();
      const first = (await call('POST', `/licenses/${id}/training-days`, day())).body.day;
      await call('POST', `/licenses/${id}/training-days`, day({ training_date: '2026-10-05' }));
      const url = `/licenses/${id}/training-days/${first.id}`;
      const saved = await call('PUT', url, day({ hours: 6.5, topics: 'PPE only', materials: null }));
      expect(saved.status).toBe(200);
      expect(saved.body.day).toMatchObject({ id: first.id, trainingDate: '2026-10-02', hours: 6.5, topics: 'PPE only', materials: null, createdBy: mockAdminId });
      const audit = await mockPg('audit_log').where({ action: 'training_day_edited', resource_id: first.id }).first();
      expect(audit.metadata.before).toMatchObject({ hours: 8, topics: 'Label reading, PPE' });

      expect((await call('PUT', url, day({ training_date: '2026-10-05' }))).status).toBe(409);
      expect((await call('PUT', url, day({ hours: 0 }))).status).toBe(400);
      expect((await call('PUT', `/licenses/${randomUUID()}/training-days/${first.id}`, day())).status).toBe(404);
      expect((await call('GET', `/licenses/${id}/training-days`)).body.summary).toMatchObject({ days: 2, hours: 14.5 });
    });

    test('GET /licenses carries the blocks for an employee and nothing new for a row with no hire date; the dates save and read back', async () => {
      const id = await employee({ license_expiry: '2027-06-30' });
      const owner = await employee({ name: 'Fixture owner', hire_date: null });
      for (const d of ['02', '03', '04', '05', '06']) await call('POST', `/licenses/${id}/training-days`, day({ training_date: `2026-10-${d}` }));

      const saved = await call('PUT', `/licenses/${id}`, { id_card_applied_on: '2026-10-20', id_card_issued_on: '2026-10-27', classroom_hours_done_on: null, renewal_training_done_on: '2026-10-28' });
      expect(saved.status).toBe(200);
      expect(saved.body.technician).toMatchObject({ idCardAppliedOn: '2026-10-20', idCardIssuedOn: '2026-10-27', classroomHoursDoneOn: null, renewalTrainingDoneOn: '2026-10-28' });

      const { body } = await call('GET', '/licenses');
      const row = body.technicians.find((t) => t.id === id);
      expect(row.training).toEqual({ days: 5, hours: 40, categories: ['GHP'], fiveDaysDone: true, fortyHoursDone: true });
      expect(row.idCard).toMatchObject({ appliedOn: '2026-10-20', applicationDueOn: '2026-10-31', issuedOn: '2026-10-27', status: 'done' });
      expect(row.classroom).toMatchObject({ dueOn: '2027-04-27', doneOn: null });
      expect(row.renewalTraining).toMatchObject({ dueBy: '2027-06-30', doneOn: '2026-10-28' });
      const ownerRow = body.technicians.find((t) => t.id === owner);
      expect(ownerRow).not.toHaveProperty('idCard');
      expect(ownerRow).not.toHaveProperty('training');
    });
  });

  describe('certificates and course hours', () => {
    const certificatesMigration = require('../models/migrations/20261222030000_technician_certificates');
    const operator = (over = {}) => ({ kind: 'certified_operator', categories: ['GHP', 'L&O'], issued_on: null, expires_on: '2026-11-30', ...over });
    const course = (over = {}) => ({ course_date: '2026-10-02', hours: 2, credit: 'Core', provider: 'Fixture provider', subject: 'Label law', ...over });

    test('down removes only its two tables, and up restores them (idempotent)', async () => {
      await certificatesMigration.down(mockPg);
      expect(await mockPg.schema.hasTable('technician_certificates')).toBe(false);
      expect(await mockPg.schema.hasTable('technician_training_days')).toBe(true);
      await certificatesMigration.up(mockPg);
      await certificatesMigration.up(mockPg);
      expect(await mockPg.schema.hasTable('technician_course_hours')).toBe(true);
    });

    test('save, save again (one row per kind and county), count hours, refuse another person\'s proof, delete', async () => {
      const id = await employee({ hire_date: null });
      const other = await employee();
      const [doc] = await mockPg('company_documents').insert({ title: 'Fixture proof', file_name: 'p.pdf', s3_key: 'k', technician_id: other }).returning('id');
      const url = `/licenses/${id}`;
      expect((await call('PUT', `${url}/certificates`, operator({ proof_document_id: doc.id }))).status).toBe(400);
      expect((await call('PUT', `${url}/certificates`, operator())).status).toBe(200);
      expect((await call('PUT', `${url}/certificates`, operator({ expires_on: '2027-06-30' }))).status).toBe(200);
      for (const county of ['Manatee', 'Sarasota']) expect((await call('PUT', `${url}/certificates`, { kind: 'county_fertilizer', county })).status).toBe(200);
      for (const credit of ['Core', 'GHP']) expect((await call('POST', `${url}/courses`, course({ credit }))).status).toBe(201);
      expect((await call('POST', `${url}/courses`, course())).status).toBe(409);

      const { body } = await call('GET', `${url}/certificates`);
      expect(body.certificates.map((c) => [c.kind, c.county, c.expiresOn])).toEqual([['certified_operator', null, '2027-06-30'], ['county_fertilizer', 'Manatee', null], ['county_fertilizer', 'Sarasota', null]]);
      expect(body.certificates[0].hours).toMatchObject({ missing: 2, met: false, lines: [{ label: 'Core', have: 2 }, { label: 'GHP', have: 2 }, { label: 'L&O', have: 0 }] });
      expect(body.courses).toHaveLength(2);
      const listed = (await call('GET', '/licenses')).body.technicians.find((t) => t.id === id);
      expect(listed.certificates).toHaveLength(3);

      // The proof counts only while the file is still this person's own.
      const [own] = await mockPg('company_documents').insert({ title: 'Own proof', file_name: 'o.pdf', s3_key: 'k2', technician_id: id }).returning('id');
      const proofs = async () => { const { body: b } = await call('GET', `${url}/certificates`); return [b.certificates[0].proofDocumentId, b.courses.find((c) => c.credit === 'L&O').proofDocumentId]; };
      expect((await call('PUT', `${url}/certificates`, operator({ expires_on: '2027-06-30', proof_document_id: own.id }))).status).toBe(200);
      expect((await call('POST', `${url}/courses`, course({ credit: 'L&O', proof_document_id: own.id }))).status).toBe(201);
      expect(await proofs()).toEqual([own.id, own.id]);
      await mockPg('company_documents').where({ id: own.id }).update({ technician_id: other });
      expect(await proofs()).toEqual([null, null]);

      expect((await call('DELETE', `/licenses/${other}/certificates/${body.certificates[0].id}`)).status).toBe(404);
      expect((await call('DELETE', `${url}/certificates/${body.certificates[0].id}`)).status).toBe(200);
      expect((await call('DELETE', `${url}/courses/${body.courses[0].id}`)).status).toBe(200);
    });

    test('the expiry rings one bell even with no hire date, and a renewed expiry closes it', async () => {
      const id = await employee({ hire_date: null });
      await call('PUT', `/licenses/${id}/certificates`, operator());
      const run = () => reminders.runTechnicianTrainingReminders({ today: '2026-11-10' });
      expect(await run()).toMatchObject({ raised: 1 });
      expect(await run()).toMatchObject({ raised: 0 });
      expect((await bells(id)).map((b) => [b.metadata.deadline, b.metadata.stage, b.done_at])).toEqual([['certified_operator', 'd30', null]]);
      await call('PUT', `/licenses/${id}/certificates`, operator({ expires_on: '2099-11-30' }));
      expect((await bells(id)).every((b) => b.done_at)).toBe(true);
    });

    test('hours logged after the bell rang change its words, and it stays one bell that does not ring again', async () => {
      const id = await employee({ hire_date: null });
      await call('PUT', `/licenses/${id}/certificates`, operator({ categories: ['GHP'] }));
      const run = (extra = {}) => reminders.runTechnicianTrainingReminders({ today: '2026-11-10', ...extra });
      expect(await run()).toMatchObject({ raised: 1 });
      expect((await bells(id))[0].body).toContain('4 course hours are still missing');
      await mockPg('notifications').whereRaw("metadata->>'technicianId' = ?", [id]).update({ read_at: new Date() });
      for (const credit of ['Core', 'GHP']) {
        await mockPg('technician_course_hours').insert({ technician_id: id, course_date: '2026-10-02', provider: 'Fixture provider', subject: 'Label law', credit, hours: 2 });
      }
      expect(await run({ technicianId: id, closeOnly: true })).toMatchObject({ raised: 0, closed: 0 });
      const after = await bells(id);
      expect(after).toHaveLength(1);
      expect(after[0].body).toContain('the course hours are logged');
      expect(after[0].read_at).not.toBeNull();
    });
  });

  describe('cleared to work alone', () => {
    const clearanceMigration = require('../models/migrations/20261222040000_technician_solo_clearances');

    test('down removes only its table, and up restores it (idempotent)', async () => {
      await clearanceMigration.down(mockPg);
      expect(await mockPg.schema.hasTable('technician_solo_clearances')).toBe(false);
      expect(await mockPg.schema.hasTable('technician_certificates')).toBe(true);
      await clearanceMigration.up(mockPg);
      await clearanceMigration.up(mockPg);
      expect(await mockPg.schema.hasTable('technician_solo_clearances')).toBe(true);
    });

    test('clear with items still open, refuse a repeat, undo, and keep both decisions', async () => {
      const id = await employee({ hire_date: '2026-10-01' });
      await mockPg('technician_training_days').insert({ technician_id: id, training_date: '2026-10-05', category: 'GHP', hours: 8, topics: 'Fixture topics', trainer_name: 'Fixture trainer' });
      const pest = async () => {
        const { body } = await call('GET', '/solo-clearances');
        return body.people.find((person) => person.id === id).services.find((service) => service.family === 'pest');
      };
      const decide = (decision, note) => call('POST', `/licenses/${id}/solo-clearances`, { service_family: 'pest', decision, note });
      expect(await pest()).toMatchObject({ cleared: false, history: [], fieldDays: [{ category: 'GHP', days: 1, shared: 0, needed: 5 }] });
      expect((await decide('undone', 'Nothing to undo')).status).toBe(409);
      expect((await decide('cleared', 'Rode along on five visits')).status).toBe(201);
      expect((await decide('cleared', 'Twice')).status).toBe(409);
      expect(await pest()).toMatchObject({ cleared: true, openItems: ['field days', 'training hours', 'ID card'] });
      expect((await decide('undone', 'Needs another week')).status).toBe(201);
      const after = await pest();
      expect(after.cleared).toBe(false);
      expect(after.history.map((row) => [row.decision, row.note])).toEqual([['undone', 'Needs another week'], ['cleared', 'Rode along on five visits']]);
    });
  });

  describe('daily sweep', () => {
    test('rings once per technician and deadline, dedupes a second run, escalates a stage, and closes when the date is entered', async () => {
      const id = await employee({ hire_date: '2026-10-01' });
      const run = (today, extra = {}) => reminders.runTechnicianTrainingReminders({ today, ...extra });

      // Oct 20: 11 days left, the 14-day stage.
      expect(await run('2026-10-20')).toMatchObject({ raised: 1, closed: 0 });
      expect((await bells(id)).length).toBe(1);
      expect(await run('2026-10-20')).toMatchObject({ raised: 0, closed: 0 });
      expect((await bells(id)).length).toBe(1);
      const [first] = await bells(id);
      expect(first).toMatchObject({ category: 'system', done_at: null });
      expect(first.title).toMatch(/^System — .*Fixture employee/);
      expect(first.link).toBe('/admin/compliance?tab=licenses');

      // Oct 29: the 3-day stage rings its own bell and the 14-day bell closes.
      expect(await run('2026-10-29')).toMatchObject({ raised: 1, closed: 1 });
      const afterEscalation = await bells(id);
      expect(afterEscalation.length).toBe(2);
      expect(afterEscalation.filter((b) => !b.done_at).map((b) => b.metadata.stage)).toEqual(['d3']);

      // The card application is entered: the standing bell closes right away, with nothing new raised.
      await mockPg('technicians').where({ id }).update({ id_card_applied_on: '2026-10-28' });
      expect(await run('2026-10-29', { technicianId: id, closeOnly: true })).toMatchObject({ raised: 0, closed: 1 });
      expect((await bells(id)).every((b) => b.done_at)).toBe(true);
      expect(await run('2026-11-05')).toMatchObject({ raised: 0 });
    });

    test('a date cleared after its reminder closed rings that reminder again on the next sweep', async () => {
      const id = await employee({ hire_date: '2026-10-01' });
      const run = (today, extra = {}) => reminders.runTechnicianTrainingReminders({ today, ...extra });
      expect(await run('2026-10-29')).toMatchObject({ raised: 1 });
      await mockPg('technicians').where({ id }).update({ id_card_applied_on: '2026-10-28' });
      expect(await run('2026-10-29', { technicianId: id, closeOnly: true })).toMatchObject({ raised: 0, closed: 1 });
      expect((await bells(id)).every((b) => b.done_at)).toBe(true);
      // The date was a mistake and is cleared: the same reminder (same day, same stage) comes back.
      await mockPg('technicians').where({ id }).update({ id_card_applied_on: null });
      expect(await run('2026-10-29')).toMatchObject({ raised: 1 });
      expect((await bells(id)).filter((b) => !b.done_at).map((b) => b.metadata.stage)).toEqual(['d3']);
    });

    test('an inactive employee, a row with no hire date and a far-off deadline raise nothing', async () => {
      const inactive = await employee({ active: false, employment_status: 'inactive' });
      const owner = await employee({ hire_date: null });
      const far = await employee({ hire_date: '2026-10-19' });
      expect(await reminders.runTechnicianTrainingReminders({ today: '2026-10-20' })).toMatchObject({ raised: 0 });
      for (const id of [inactive, owner, far]) expect((await bells(id)).length).toBe(0);
    });
  });
});
