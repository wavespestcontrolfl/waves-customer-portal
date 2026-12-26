/**
 * The Compliance licenses routes (routes/admin-compliance-v2.js), through a real Express app with
 * a stand-in database. What this proves: the dates and statuses ride on GET only for a technician with a hire date; the PUT
 * takes the four dates with validation; the training-day routes validate before they touch the database; every write is admin-only.
 * The SQL runs against Postgres in technician-training-dates-postgres.test.js.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/compliance', () => ({}));
jest.mock('../services/technician-training-reminders', () => ({ runTechnicianTrainingReminders: jest.fn(async () => ({ closed: 0 })) }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const users = { admin: { id: '99999999-9999-4999-8999-999999999999', role: 'admin' }, owner: { id: '99999999-9999-4999-8999-999999999999', role: 'admin', email: 'contact@wavespestcontrol.com' }, tech: { id: 'tech-1', role: 'technician' } };
    const user = users[token];
    if (!user) return res.status(401).json({ error: 'Admin authentication required' });
    req.technicianId = user.id;
    req.technician = user;
    req.techRole = user.role;
    return next();
  },
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
}));

const express = require('express');
const db = require('../models/db');
const { runTechnicianTrainingReminders } = require('../services/technician-training-reminders');
const router = require('../routes/admin-compliance-v2');

const TECH = '11111111-1111-4111-8111-111111111111';
const DAY = '22222222-2222-4222-8222-222222222222';

// A thenable query builder: every method returns the builder, awaiting it yields `result`, and the calls are recorded.
function builder(result, calls = []) {
  const b = new Proxy({}, {
    get(_t, name) {
      if (name === 'then') return (resolve, reject) => Promise.resolve(typeof result === 'function' ? result(calls) : result).then(resolve, reject);
      return (...args) => { calls.push([name, args]); return b; };
    },
  });
  return b;
}
const tables = {};
const calls = {};
function table(name, result) { tables[name] = result; calls[name] = []; }
db.mockImplementation((name) => builder(tables[name], calls[name] || (calls[name] = [])));
db.raw = jest.fn((sql) => ({ raw: sql }));
db.fn = { now: () => 'now()' };

let server;
let base;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/compliance-v2', router);
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}/api/admin/compliance-v2`;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));
beforeEach(() => {
  jest.clearAllMocks();
  for (const key of Object.keys(tables)) delete tables[key];
  for (const key of Object.keys(calls)) delete calls[key];
  table('technician_certificates', []);
  table('technician_course_hours', []);
});

async function call(method, path, body, token = 'admin') {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}

const licenseRow = (over = {}) => ({
  id: TECH, name: 'Test Tech', email: 't@example.invalid', phone: '+15555550100', fl_applicator_license: 'JE1',
  license_expiry: '2027-06-30', license_categories: ['core'], active: true, ...over,
});
const goodDay = (over = {}) => ({ training_date: '2026-10-01', hours: 8, category: 'GHP', topics: 'Label reading, PPE', trainer_name: 'Certified Operator', materials: 'Labels, SDS', ...over });

describe('training dates and training days', () => {
  test('PUT still refuses a field that is not a license field', async () => {
    const refused = await call('PUT', `/licenses/${TECH}`, { active: false });
    expect(refused.status).toBe(400);
    expect(refused.json).toEqual({ error: 'Only license fields may be updated' });
    expect(db).not.toHaveBeenCalled();
  });

  test('GET /licenses adds the blocks only for a technician with a hire date', async () => {
    const owner = licenseRow({ id: '33333333-3333-4333-8333-333333333333', name: 'Owner', license_expiry: null });
    table('technicians', (c) => (c.some(([name]) => name === 'whereNotNull')
      ? [{ id: TECH, hire_date: '2026-10-01', license_expiry: '2027-06-30', id_card_applied_on: null, id_card_issued_on: null, classroom_hours_done_on: null, renewal_training_done_on: null }]
      : [licenseRow(), owner]));
    table('technician_training_days', [
      { technician_id: TECH, training_date: '2026-10-02', hours: '8.00', category: 'GHP' },
      { technician_id: TECH, training_date: '2026-10-03', hours: '8.00', category: 'GHP' },
    ]);
    // Both reads share one call log: the list query has no whereNotNull, the hire-date query does.
    const { status, json } = await call('GET', '/licenses');
    expect(status).toBe(200);
    const [tech, ownerRow] = json.technicians;
    expect(tech.idCard).toMatchObject({ appliedOn: null, applicationDueOn: '2026-10-31', issuedOn: null });
    expect(tech.training).toMatchObject({ days: 2, hours: 16, categories: ['GHP'], fiveDaysDone: false, fortyHoursDone: false });
    expect(tech.classroom).toEqual({ dueOn: null, doneOn: null, status: null });
    expect(tech.renewalTraining).toMatchObject({ dueBy: '2027-06-30', doneOn: null });
    expect(ownerRow).not.toHaveProperty('idCard');
    expect(ownerRow).not.toHaveProperty('training');
  });

  test('PUT takes the four dates (null or empty clears) and closes settled reminders; a bad date is refused first', async () => {
    const bad = await call('PUT', `/licenses/${TECH}`, { id_card_issued_on: '2026-02-30' });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toMatch(/id_card_issued_on must be a valid YYYY-MM-DD/);
    expect(db).not.toHaveBeenCalled();
    // A completion date records something that happened: a date after today would read as done.
    const future = await call('PUT', `/licenses/${TECH}`, { classroom_hours_done_on: '2999-01-01' });
    expect(future.status).toBe(400);
    expect(future.json.error).toMatch(/classroom_hours_done_on cannot be in the future/);
    expect(db).not.toHaveBeenCalled();

    table('technicians', [{
      id: TECH, fl_applicator_license: 'JE1', license_expiry: '2027-06-30', license_categories: ['core'],
      id_card_applied_on: '2026-10-05', id_card_issued_on: null, classroom_hours_done_on: null, renewal_training_done_on: null,
    }]);
    const ok = await call('PUT', `/licenses/${TECH}`, { id_card_applied_on: '2026-10-05', id_card_issued_on: '', classroom_hours_done_on: null });
    expect(ok.status).toBe(200);
    expect(calls.technicians.find(([name]) => name === 'update')[1][0]).toEqual({ id_card_applied_on: '2026-10-05', id_card_issued_on: null, classroom_hours_done_on: null });
    expect(ok.json.technician).toMatchObject({ id: TECH, idCardAppliedOn: '2026-10-05', idCardIssuedOn: null });
    expect(runTechnicianTrainingReminders).toHaveBeenCalledWith({ technicianId: TECH, closeOnly: true });
  });

  test('a failed reminder close never fails the save', async () => {
    table('technicians', [{ id: TECH, fl_applicator_license: 'JE1', license_expiry: null, license_categories: null }]);
    runTechnicianTrainingReminders.mockRejectedValueOnce(new Error('boom'));
    const { status } = await call('PUT', `/licenses/${TECH}`, { renewal_training_done_on: '2026-10-05' });
    expect(status).toBe(200);
  });

  test.each([
    ['not an object', [], 'Training day body must be an object'],
    ['an unknown field', goodDay({ created_by: 'x' }), 'Only training day fields may be sent'],
    ['an impossible date', goodDay({ training_date: '2026-02-30' }), 'training_date must be a valid YYYY-MM-DD date'],
    ['a future date', goodDay({ training_date: '2999-01-01' }), 'training_date cannot be in the future'],
    ['zero hours', goodDay({ hours: 0 }), 'hours must be more than 0 and at most 16, in hundredths'],
    ['17 hours', goodDay({ hours: 17 }), 'hours must be more than 0 and at most 16, in hundredths'],
    ['hours as text', goodDay({ hours: '8' }), 'hours must be more than 0 and at most 16, in hundredths'],
    ['thousandths of an hour', goodDay({ hours: 1.005 }), 'hours must be more than 0 and at most 16, in hundredths'],
    ['an unknown category', goodDay({ category: 'Rodent' }), 'category must be one of GHP, L&O, Termite/WDO, Fumigation'],
    ['blank topics', goodDay({ topics: '   ' }), 'topics is required (2000 characters or fewer)'],
    ['no trainer', goodDay({ trainer_name: undefined }), 'trainer_name is required (200 characters or fewer)'],
    ['long materials', goodDay({ materials: 'x'.repeat(1001) }), 'materials must be text of 1000 characters or fewer'],
  ])('POST training-days refuses %s before any query', async (_label, body, message) => {
    const { status, json } = await call('POST', `/licenses/${TECH}/training-days`, body);
    expect(status).toBe(400);
    expect(json.error).toBe(message);
    expect(db).not.toHaveBeenCalled();
  });

  test('POST adds a day (trimmed, hours in hundredths, created_by the admin) and a duplicate answers 409', async () => {
    table('technicians', { id: TECH });
    table('technician_training_days', [{ id: DAY, training_date: '2026-10-01', hours: '7.25', category: 'GHP', topics: 'Label reading', trainer_name: 'Certified Operator', materials: null, created_by: null, created_at: 'now' }]);
    const ok = await call('POST', `/licenses/${TECH}/training-days`, goodDay({ hours: 7.25, topics: '  Label reading ', materials: '' }));
    expect(ok.status).toBe(201);
    expect(ok.json.day).toMatchObject({ id: DAY, trainingDate: '2026-10-01', hours: 7.25, category: 'GHP', trainerName: 'Certified Operator' });
    expect(calls.technician_training_days.find(([name]) => name === 'insert')[1][0]).toEqual({
      training_date: '2026-10-01', hours: 7.25, category: 'GHP', topics: 'Label reading', trainer_name: 'Certified Operator', materials: null,
      technician_id: TECH, created_by: '99999999-9999-4999-8999-999999999999',
    });

    table('technician_training_days', []); // ON CONFLICT DO NOTHING returns no row
    const dup = await call('POST', `/licenses/${TECH}/training-days`, goodDay());
    expect(dup.status).toBe(409);
  });

  test('POST for a technician that does not exist answers 404, and a bad id answers 400', async () => {
    table('technicians', undefined);
    expect((await call('POST', `/licenses/${TECH}/training-days`, goodDay())).status).toBe(404);
    expect((await call('POST', '/licenses/not-a-uuid/training-days', goodDay())).status).toBe(400);
  });

  test('DELETE removes by day and technician; unknown answers 404; a bad day id answers 400', async () => {
    table('technician_training_days', 1);
    expect((await call('DELETE', `/licenses/${TECH}/training-days/${DAY}`)).json).toEqual({ success: true });
    expect(calls.technician_training_days[0]).toEqual(['where', [{ id: DAY, technician_id: TECH }]]);
    table('technician_training_days', 0);
    expect((await call('DELETE', `/licenses/${TECH}/training-days/${DAY}`)).status).toBe(404);
    expect((await call('DELETE', `/licenses/${TECH}/training-days/nope`)).status).toBe(400);
  });

  test('the training record carries the heading, dated days, totals and the certified operator signature lines', async () => {
    table('technicians', { id: TECH, name: 'Test Tech', hire_date: '2026-10-01', fl_applicator_license: 'JE1' });
    table('technician_training_days', [
      { id: DAY, training_date: '2026-10-02', hours: '8.00', category: 'GHP', topics: 'Label reading', trainer_name: 'CO', materials: 'SDS', created_by: null, created_at: 'now' },
    ]);
    const { status, json } = await call('GET', `/licenses/${TECH}/training-record`);
    expect(status).toBe(200);
    expect(json.authority).toMatch(/5E-14\.1421/);
    expect(json.retention).toBe('Keep this record for 2 years.');
    expect(json.technician).toEqual({ id: TECH, name: 'Test Tech', hireDate: '2026-10-01' });
    expect(json.days).toHaveLength(1);
    expect(json.totals).toEqual({ days: 1, hours: 8, categories: ['GHP'], fiveDaysDone: false, fortyHoursDone: false });
    expect(json.signatures).toEqual([{ role: 'Certified operator in charge', lines: ['Printed name', 'License number', 'Signature', 'Date'] }]);
  });

  test.each([
    ['PUT', `/licenses/${TECH}`, { id_card_applied_on: '2026-10-05' }],
    ['GET', `/licenses/${TECH}/training-days`, undefined],
    ['POST', `/licenses/${TECH}/training-days`, goodDay()],
    ['DELETE', `/licenses/${TECH}/training-days/${DAY}`, undefined],
    ['GET', `/licenses/${TECH}/training-record`, undefined],
  ])('a technician (not an admin) is refused on %s %s', async (method, path, body) => {
    const { status } = await call(method, path, body, 'tech');
    expect(status).toBe(403);
    expect(db).not.toHaveBeenCalled();
  });
});

describe('ID card application', () => {
  const path = `/licenses/${TECH}/id-card-application`;
  test('an admin gets the filled PDF, kept by no cache', async () => {
    table('technicians', { id: TECH, name: 'Test Tech', role: 'technician', dob: '1998-03-09' });
    const res = await fetch(`${base}${path}`, { headers: { Authorization: 'Bearer admin' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch('application/pdf');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(Buffer.from(await res.arrayBuffer()).subarray(0, 5).toString()).toBe('%PDF-');
  });
  test('a technician is refused, a bad id is 400 and an unknown person is 404', async () => {
    table('technicians', undefined);
    expect((await call('GET', path, undefined, 'tech')).status).toBe(403);
    expect((await call('GET', '/licenses/nope/id-card-application')).status).toBe(400);
    expect((await call('GET', path)).status).toBe(404);
  });
});

describe('certificates and course hours', () => {
  const DOC = '44444444-4444-4444-8444-444444444444';
  const certificate = (over = {}) => ({ kind: 'certified_operator', county: null, categories: ['GHP'], issued_on: '2026-06-30', expires_on: '2027-06-30', proof_document_id: '', ...over });
  const course = (over = {}) => ({ course_date: '2026-10-01', hours: 2, credit: 'Core', provider: 'Test provider', subject: 'Label law', proof_document_id: '', ...over });

  test.each([
    ['an unknown field', certificate({ number: 'X' }), 'Only certificate fields may be sent'],
    ['an unknown kind', certificate({ kind: 'drone' }), /^kind must be one of/],
    ['a county card without a county', certificate({ kind: 'county_fertilizer', categories: [] }), /^county must be one of/],
    ['a county on another kind', certificate({ county: 'Manatee' }), /^county must be one of/],
    ['an unknown category', certificate({ categories: ['Rodent'] }), /^categories must be from/],
    ['categories on a fertilizer certificate', certificate({ kind: 'fertilizer' }), 'Only an operator certificate has categories'],
    ['a future issue date', certificate({ issued_on: '2999-01-01', expires_on: null }), 'issued_on cannot be in the future'],
    ['an expiry before the issue date', certificate({ expires_on: '2026-01-01' }), 'expires_on must be after issued_on'],
    ['an impossible expiry', certificate({ expires_on: '2027-02-30' }), /^expires_on must be a valid/],
  ])('PUT certificates refuses %s before any query', async (_label, body, message) => {
    const { status, json } = await call('PUT', `/licenses/${TECH}/certificates`, body);
    expect(status).toBe(400);
    expect(json.error).toEqual(typeof message === 'string' ? message : expect.stringMatching(message));
    expect(db).not.toHaveBeenCalled();
  });

  test.each([
    ['a future class', course({ course_date: '2999-01-01' }), 'course_date cannot be in the future'],
    ['an unknown credit', course({ credit: 'Rodent' }), /^credit must be one of/],
    ['no hours', course({ hours: 0 }), /^hours must be more than 0/],
    ['no provider', course({ provider: ' ' }), /^provider .* are required/],
  ])('POST courses refuses %s before any query', async (_label, body, message) => {
    const { status, json } = await call('POST', `/licenses/${TECH}/courses`, body);
    expect(status).toBe(400);
    expect(json.error).toEqual(typeof message === 'string' ? message : expect.stringMatching(message));
    expect(db).not.toHaveBeenCalled();
  });

  test('a proof file must be one of this person\'s own documents', async () => {
    table('technicians', { id: TECH });
    table('company_documents', undefined);
    const { status, json } = await call('POST', `/licenses/${TECH}/courses`, course({ proof_document_id: DOC }));
    expect(status).toBe(400);
    expect(json.error).toMatch(/must be one of this person's documents/);
    expect(calls.company_documents[0]).toEqual(['where', [{ technician_id: TECH, is_archived: false }]]);
    expect(calls.technician_course_hours).toEqual([]);
  });

  test('a saved course closes settled reminders; the same course again answers 409', async () => {
    table('technicians', { id: TECH });
    table('technician_course_hours', [{ id: DAY }]);
    expect((await call('POST', `/licenses/${TECH}/courses`, course())).status).toBe(201);
    expect(runTechnicianTrainingReminders).toHaveBeenCalledWith({ technicianId: TECH, closeOnly: true });
    table('technician_course_hours', []);
    expect((await call('POST', `/licenses/${TECH}/courses`, course())).status).toBe(409);
  });

  test.each([
    ['GET', `/licenses/${TECH}/certificates`, undefined],
    ['PUT', `/licenses/${TECH}/certificates`, certificate()],
    ['DELETE', `/licenses/${TECH}/certificates/${DAY}`, undefined],
    ['POST', `/licenses/${TECH}/courses`, course()],
    ['DELETE', `/licenses/${TECH}/courses/${DAY}`, undefined],
  ])('a technician (not an admin) is refused on %s %s', async (method, path, body) => {
    expect((await call(method, path, body, 'tech')).status).toBe(403);
    expect(db).not.toHaveBeenCalled();
  });
});

// Operations audit OP-14: license status on the ET calendar. A license is
// valid THROUGH its expiry day (repo rule, admin-contracts
// applicatorLicenseCurrent); the old UTC-midnight instant math read a
// 2026-10-30 expiry as expired from 8 PM ET on 10/29. Only Date is faked: the
// route is called over real HTTP.
describe('license status on the ET calendar', () => {
  const onlyDate = ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'];
  afterEach(() => jest.useRealTimers());

  test.each([
    ['9 PM ET the evening before', '2026-10-30T01:00:00Z', '2026-10-30', 'expiring_soon'],
    ['11:59 PM ET on the expiry day', '2026-10-31T03:59:00Z', '2026-10-30', 'expiring_soon'],
    ['12:01 AM ET the day after', '2026-10-31T04:01:00Z', '2026-10-30', 'expired'],
    ['a pg Date at UTC midnight, the day after', '2026-10-31T04:01:00Z', new Date('2026-10-30T00:00:00Z'), 'expired'],
    ['91 days out', '2026-07-31T16:00:00Z', '2026-10-30', 'active'],
    ['90 days out', '2026-08-01T16:00:00Z', '2026-10-30', 'expiring_soon'],
  ])('%s', async (_label, now, expiry, status) => {
    jest.useFakeTimers({ now: new Date(now), doNotFake: onlyDate });
    // The hire-date read (whereNotNull) finds no employee here; the list read returns the row.
    table('technicians', (c) => (c.some(([name]) => name === 'whereNotNull') ? [] : [licenseRow({ license_expiry: expiry })]));
    const { json } = await call('GET', '/licenses');
    expect(json.technicians[0].licenseStatus).toBe(status);
  });

  test('reads license_expiry as YYYY-MM-DD, the shape the edit dialog sends back', async () => {
    table('technicians', (c) => (c.some(([name]) => name === 'whereNotNull') ? [] : [licenseRow()]));
    await call('GET', '/licenses');
    const select = calls.technicians.find(([name]) => name === 'select')[1];
    expect(select).toContainEqual({ raw: "to_char(license_expiry, 'YYYY-MM-DD') as license_expiry" });
    expect(select).not.toContain('license_expiry');
  });
});

describe('cleared to work alone', () => {
  const PATH = `/licenses/${TECH}/solo-clearances`;
  const body = { service_family: 'pest', decision: 'cleared', note: 'Rode along on five visits' };

  test('only the owner account may clear or undo; the office may read; a technician may do neither', async () => {
    table('technicians', []); table('technician_training_days', []); table('technician_solo_clearances as d', []);
    expect((await call('POST', PATH, body, 'admin')).status).toBe(403);
    expect((await call('POST', PATH, body, 'tech')).status).toBe(403);
    expect((await call('GET', '/solo-clearances', undefined, 'tech')).status).toBe(403);
    expect((await call('GET', '/solo-clearances')).json).toEqual({ canDecide: false, people: [] });
    expect((await call('GET', '/solo-clearances', undefined, 'owner')).json.canDecide).toBe(true);
    expect(calls.technician_solo_clearances).toBeUndefined();
  });

  test('a bad service, decision or an empty note is refused before a write', async () => {
    for (const bad of [{ service_family: 'pool' }, { decision: 'maybe' }, { note: ' ' }]) {
      expect((await call('POST', PATH, { ...body, ...bad }, 'owner')).status).toBe(400);
    }
    expect(calls.technician_solo_clearances).toBeUndefined();
  });
});
