// Real PostgreSQL transactions (rolled back): the minimum paid week (payroll-week-minimum.js). A short week topped up
// on its own line (stub, CSV, frozen once final), rule *a* (the minimum less unpaid time off), the first week from the
// hire date, the week of the last day the owner typed, a technician with no minimum unchanged, and the owner-only
// setting. All names are synthetic. DATABASE_URL-gated like the other *-postgres suites.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
let mockConnection;
jest.mock('../models/db', () => new Proxy((...args) => mockConnection(...args), {
  get(_target, key) {
    const value = mockConnection?.[key];
    return typeof value === 'function' ? value.bind(mockConnection) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    req.technicianId = req.headers['x-test-admin'] || null;
    req.techRole = req.headers['x-test-role'] || 'admin';
    // The login's own email: the owner-account predicate reads it (ib-access.js).
    req.technician = { email: req.headers['x-test-email'] || '' };
    next();
  },
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn(), PutObjectCommand: jest.fn(), GetObjectCommand: jest.fn(), DeleteObjectCommand: jest.fn(),
}));
jest.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: jest.fn() }));

const { randomUUID } = require('node:crypto');
const express = require('express');
const router = require('../routes/admin-payroll');
const { NO_HIRE_DATE } = require('../services/payroll-week-minimum');
const { addStaffWorkDays, staffWeekStartForWorkDate } = require('../utils/staff-time-work-date');
const { etDateString } = require('../utils/datetime-et');

jest.setTimeout(60000);

const W1 = '2026-09-14'; // Monday; pay Fri 2026-09-25
const LONG_AGO = '2026-01-05';
const OWNER = 'contact@wavespestcontrol.com';

postgres('payroll minimum paid week', () => {
  let database;
  let server;
  let baseUrl;
  let trx;
  const OLD_GATE = process.env.GATE_PAYROLL;
  const OLD_OFF = process.env.GATE_PAYROLL_TIME_OFF;
  const ADMIN_ID = randomUUID();
  const addDays = (ymd, n) => addStaffWorkDays(ymd, n);

  const tech = async (name, { minimum = '40', hours = null, hired = LONG_AGO, ...patch } = {}) => {
    const id = randomUUID();
    await trx('technicians').insert({
      id, name, employment_type: 'w2', employment_status: 'active', pay_rate: '22.00',
      pto_hours_per_year: hours, hire_date: hired, paid_week_minimum_hours: minimum, ...patch,
    });
    // The minimum applies from a pay week (payroll_week_minimum_changes): here from long before every test week.
    if (minimum != null) await trx('payroll_week_minimum_changes').insert({ technician_id: id, from_week: '2020-01-06', hours: minimum });
    await trx('payroll_w4_elections').insert({
      technician_id: id, form_year: 2026, filing_status: 'single', signed_on: '2026-01-02', effective_on: '2026-01-02',
    });
    return id;
  };
  const worked = (technicianId, weekStart, hours) => trx('time_weekly_summary').insert({
    technician_id: technicianId, week_start: weekStart, week_end: addDays(weekStart, 6), status: 'approved',
    regular_minutes: (hours * 60).toFixed(2), overtime_minutes: '0.00',
  });
  const offDay = (technicianId, workDate, hours, kind = 'pto') => trx('payroll_time_off').insert({
    technician_id: technicianId, work_date: workDate, kind, minutes: (hours * 60).toFixed(2),
  });
  const refused = async (work) => {
    await trx.raw('SAVEPOINT attempt');
    let error;
    try { await work(); } catch (err) { error = err; }
    await trx.raw('ROLLBACK TO SAVEPOINT attempt');
    return error;
  };
  const api = async (method, path, opts = {}) => {
    const { body, raw = false } = opts;
    const email = 'email' in opts ? opts.email : 'contact@wavespestcontrol.com';
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-test-admin': ADMIN_ID, ...(email ? { 'x-test-email': email } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (raw) return { status: response.status, text: await response.text() };
    return { status: response.status, body: await response.json().catch(() => ({})) };
  };
  const draft = (weekStart) => api('POST', '/runs', { body: { weekStart } });
  const finalize = async (runId) => {
    const shown = await api('GET', `/runs/${runId}`);
    return api('POST', `/runs/${runId}/finalize`, { body: { token: shown.body.run.token } });
  };
  const byName = (run, name) => run.checks.find((c) => c.name === name);

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = process.env.WAVES_DATABASE_ENVIRONMENT === 'test'
      && /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    if (!['localhost', '127.0.0.1'].includes(url.hostname) && !privateQa) {
      throw new Error('Use an isolated local/CI database or labeled private QA database');
    }
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    const app = express();
    app.use(express.json());
    app.use('/api/admin/payroll', router);
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}/api/admin/payroll`;
  });
  beforeEach(async () => {
    process.env.GATE_PAYROLL = 'true';
    process.env.GATE_PAYROLL_TIME_OFF = 'true';
    trx = await database.transaction();
    mockConnection = trx;
    await trx('technicians').insert({ id: ADMIN_ID, name: 'Sample Admin', role: 'admin', employment_type: '1099', employment_status: 'active' });
  });
  afterEach(async () => {
    await trx.rollback();
    if (OLD_GATE === undefined) delete process.env.GATE_PAYROLL; else process.env.GATE_PAYROLL = OLD_GATE;
    if (OLD_OFF === undefined) delete process.env.GATE_PAYROLL_TIME_OFF; else process.env.GATE_PAYROLL_TIME_OFF = OLD_OFF;
  });
  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.destroy();
  });

  it('tops a 30-hour week up to 40 on its own line, shows it on the stub and the CSV, and freezes it once final', async () => {
    const id = await tech('Sample Alpha');
    const plain = await tech('Sample Bravo', { minimum: null });
    await worked(id, W1, 30);
    await worked(plain, W1, 30);
    const created = (await draft(W1)).body.run;
    expect(byName(created, 'Sample Alpha')).toMatchObject({
      regularHours: '30.00', overtimeHours: '0.00', minimumWeekHours: '10.00',
      regularPayCents: 66000, overtimePayCents: 0, minimumWeekPayCents: 22000, grossCents: 88000,
    });
    // No minimum: exactly the earlier check, no minimum keys.
    const other = byName(created, 'Sample Bravo');
    expect(other.grossCents).toBe(66000);
    expect(other).not.toHaveProperty('minimumWeekHours');
    expect(created.totals).toMatchObject({ grossCents: 154000, minimumWeekPayCents: 22000 });

    const done = (await finalize(created.id)).body.run;
    const checkId = byName(done, 'Sample Alpha').id;
    const stub = (await api('GET', `/checks/${checkId}/stub`)).body.stub;
    expect(stub.hours).toMatchObject({ regular: '30.00', minimumWeek: '10.00' });
    expect(stub.earnings).toMatchObject({ regularPayCents: 66000, minimumWeekPayCents: 22000, grossCents: 88000 });

    const csv = (await api('GET', `/runs/${done.id}/export.csv`, { raw: true })).text.split('\n');
    expect(csv[0].endsWith(',Holiday Pay,Minimum Week Hours,Minimum Week Pay')).toBe(true);
    expect(csv.find((line) => line.startsWith('Sample Alpha,')).endsWith(',10.00,220.00')).toBe(true);
    expect(csv.find((line) => line.startsWith('Sample Bravo,')).endsWith(',0.00,0.00')).toBe(true);

    const error = await refused(() => trx('payroll_checks').where({ id: checkId }).update({ minimum_week_pay_cents: 0 }));
    expect(error).toBeDefined();
  });

  it('paid time off and holidays count toward the minimum', async () => {
    const id = await tech('Sample Alpha');
    await worked(id, W1, 30);
    await offDay(id, addDays(W1, 3), 10, 'holiday');
    const check = byName((await draft(W1)).body.run, 'Sample Alpha');
    expect(check).toMatchObject({ holidayHours: '10.00', minimumWeekHours: '0.00', minimumWeekPayCents: 0, grossCents: 88000 });
  });

  it('rule a: the minimum less the time off the bank could not pay', async () => {
    // An empty bank pays none of the 10 h of time off: minimum 40 - 10 = 30, worked 20, so 10 h added.
    const id = await tech('Sample Alpha', { hours: '80' });
    await worked(id, W1, 20);
    await offDay(id, addDays(W1, 2), 10);
    const check = byName((await draft(W1)).body.run, 'Sample Alpha');
    expect(check).toMatchObject({ ptoHours: '0.00', regularHours: '20.00', minimumWeekHours: '10.00', grossCents: 66000 });
  });

  it('the first week counts the scheduled days from the hire date', async () => {
    // Hired Wednesday: Wed + Thu of Mon-Thu = 20 h minimum; worked 12 h, so 8 h added.
    const id = await tech('Sample Alpha', { hired: addDays(W1, 2) });
    await worked(id, W1, 12);
    expect(byName((await draft(W1)).body.run, 'Sample Alpha')).toMatchObject({ minimumWeekHours: '8.00', grossCents: 44000 });
  });

  it('the week of the last day the owner typed counts the scheduled days up to it', async () => {
    // Last day Tuesday: Mon + Tue = 20 h minimum; 15 h worked, so 5 h added (25 h in a full week). Nothing is guessed:
    // time off booked after the last day changes nothing.
    const id = await tech('Sample Alpha', { paid_week_minimum_last_day: addDays(W1, 1) });
    await worked(id, W1, 15);
    await offDay(id, addDays(W1, 8), 8);
    expect(byName((await draft(W1)).body.run, 'Sample Alpha')).toMatchObject({ regularHours: '15.00', minimumWeekHours: '5.00' });
  });

  it('in the last week, time off the bank did not pay lowers the minimum only up to the last day', async () => {
    // Empty bank. Last day Tuesday: 20 h minimum. Unpaid time off Thursday (after it) changes nothing: 15 worked, 5 added.
    const after = await tech('Sample Alpha', { hours: '80', paid_week_minimum_last_day: addDays(W1, 1) });
    await worked(after, W1, 15);
    await offDay(after, addDays(W1, 3), 10);
    // Unpaid time off Monday (before it) lowers the minimum: 20 - 8 = 12, worked 5, so 7 added.
    const before = await tech('Sample Bravo', { hours: '80', paid_week_minimum_last_day: addDays(W1, 1) });
    await worked(before, W1, 5);
    await offDay(before, W1, 8);
    const run = (await draft(W1)).body.run;
    expect(byName(run, 'Sample Alpha')).toMatchObject({ ptoHours: '0.00', minimumWeekHours: '5.00' });
    expect(byName(run, 'Sample Bravo')).toMatchObject({ ptoHours: '0.00', minimumWeekHours: '7.00' });
  });

  it('no bank: paid time off in the last week counts toward the minimum', async () => {
    // Last day Tuesday: 20 h minimum; 5 h worked + 8 h of paid time off Monday, so 7 h added.
    const id = await tech('Sample Alpha', { paid_week_minimum_last_day: addDays(W1, 1) });
    await worked(id, W1, 5);
    await offDay(id, W1, 8);
    expect(byName((await draft(W1)).body.run, 'Sample Alpha')).toMatchObject({ ptoHours: '8.00', minimumWeekHours: '7.00' });
  });

  it('refuses a new last day in a week a final run closed with the time off unpaid and no check', async () => {
    // Empty bank, last day Monday, only unpaid time off: the run has no check for them and is final.
    const id = await tech('Sample Alpha', { hours: '80', paid_week_minimum_last_day: W1 });
    await offDay(id, W1, 10);
    const run = (await draft(W1)).body.run;
    expect(run.checks).toEqual([]);
    expect((await finalize(run.id)).status).toBe(200);
    const moved = await api('PUT', `/technicians/${id}/week-minimum`, { body: { hours: '40', lastDay: addDays(W1, 1) }, email: OWNER });
    expect(moved.status).toBe(409);
  });

  it('no hire date: the minimum cannot be set, and a week of one set before is held', async () => {
    const id = await tech('Sample Alpha', { hired: null, minimum: null });
    const set = await api('PUT', `/technicians/${id}/week-minimum`, { body: { hours: '40' }, email: OWNER });
    expect([set.status, set.body.error]).toEqual([409, 'Enter a readable hire date first (Staff), then set the minimum.']);
    await trx('technicians').where({ id }).update({ paid_week_minimum_hours: '40' });
    await trx('payroll_week_minimum_changes').insert({ technician_id: id, from_week: '2020-01-06', hours: '40' });
    await worked(id, W1, 12);
    expect((await draft(W1)).body.run.blocked).toEqual([{ technicianId: id, name: 'Sample Alpha', reason: NO_HIRE_DATE }]);
    // A hire date the calendar code cannot read (year 20251) counts as none.
    await trx('technicians').where({ id }).update({ hire_date: '20251-01-05' });
    expect((await api('PUT', `/technicians/${id}/week-minimum`, { body: { hours: '38' }, email: OWNER })).status).toBe(409);
  });

  it('no hire date and an old last day on file: the week is held, never paid without the minimum', async () => {
    const id = await tech('Sample Alpha', { paid_week_minimum_last_day: addDays(W1, -30) });
    await trx('technicians').where({ id }).update({ hire_date: null });
    await worked(id, W1, 30);
    expect((await draft(W1)).body.run.blocked).toEqual([{ technicianId: id, name: 'Sample Alpha', reason: NO_HIRE_DATE }]);
  });

  it('refuses a new last day before the hire date', async () => {
    const id = await tech('Sample Alpha', { hired: W1 });
    const early = await api('PUT', `/technicians/${id}/week-minimum`, { body: { hours: '40', lastDay: addDays(W1, -1) }, email: OWNER });
    expect([early.status, early.body.error]).toEqual([400, `The last day must be on or after the hire date (${W1}).`]);
  });

  it('a holiday-only week after a rehire is not held as an earlier stay', async () => {
    const id = await tech('Sample Alpha', { hired: addDays(W1, 21) });
    await offDay(id, addDays(W1, 2), 8, 'holiday');
    const run = (await draft(W1)).body.run;
    expect(run.blocked).toEqual([]);
  });

  it('a rehire: the last day of the earlier stay is not read, and can be cleared after its week is paid', async () => {
    const id = await tech('Sample Alpha', { paid_week_minimum_last_day: addDays(W1, 1) });
    await worked(id, W1, 15);
    expect((await finalize((await draft(W1)).body.run.id)).status).toBe(200);
    // Rehired three weeks later: a short week pays the full minimum again.
    const back = addDays(W1, 21);
    await trx('technicians').where({ id }).update({ hire_date: back });
    await worked(id, back, 30);
    expect(byName((await draft(back)).body.run, 'Sample Alpha')).toMatchObject({ minimumWeekHours: '10.00' });
    const cleared = await api('PUT', `/technicians/${id}/week-minimum`, { body: { hours: '40', lastDay: null }, email: OWNER });
    expect([cleared.status, cleared.body.technician.paidWeekMinimumLastDay]).toEqual([200, null]);
  });

  it('refuses a save from a page that showed other settings', async () => {
    const id = await tech('Sample Alpha', { paid_week_minimum_last_day: addDays(W1, 1) });
    const put = (shown) => api('PUT', `/technicians/${id}/week-minimum`, { body: { hours: '38', lastDay: null, shown }, email: OWNER });
    const stale = await put({ hours: 40, lastDay: null });
    expect([stale.status, stale.body.error]).toEqual([409, 'The minimum or the last day changed since this page was read. Read the page again.']);
    expect((await put({ hours: 40, lastDay: addDays(W1, 1) })).status).toBe(200);
  });

  it('a week after the last day pays no minimum', async () => {
    const id = await tech('Sample Alpha', { paid_week_minimum_last_day: addDays(W1, -3) });
    await worked(id, W1, 6);
    const check = byName((await draft(W1)).body.run, 'Sample Alpha');
    expect(check.grossCents).toBe(13200);
    expect(check).not.toHaveProperty('minimumWeekHours');
  });

  it('the last day: set and cleared by the owner, refused once a final check covers its week, and cleared with the minimum', async () => {
    const id = await tech('Sample Alpha');
    const put = (body) => api('PUT', `/technicians/${id}/week-minimum`, { body, email: OWNER });
    expect((await put({ hours: '40', lastDay: 'soon' })).status).toBe(400);
    const set = await put({ hours: '40', lastDay: addDays(W1, 1) });
    expect([set.status, set.body.technician]).toEqual([200, { id, paidWeekMinimumHours: 40, paidWeekMinimumLastDay: addDays(W1, 1) }]);
    // Hours alone keep the last day.
    expect((await put({ hours: '38' })).body.technician.paidWeekMinimumLastDay).toBe(addDays(W1, 1));
    await worked(id, W1, 15);
    const created = (await draft(W1)).body.run;
    expect((await finalize(created.id)).status).toBe(200);
    // The week is paid: moving the last day there, or to an earlier week, or clearing it, is refused.
    for (const lastDay of [addDays(W1, 3), addDays(W1, -7), null]) {
      const refused = await put({ hours: '38', lastDay });
      expect([refused.status, refused.body.error]).toEqual([409, `A final pay run already paid this employee for the week of ${lastDay && lastDay < W1 ? addDays(W1, -7) : W1} or later, so the last day cannot change there. Void that pay run first.`]);
    }
    // Clearing the minimum is always open: the last day stays on file.
    const retired = await put({ hours: null });
    expect([retired.status, retired.body.technician]).toEqual([200, { id, paidWeekMinimumHours: null, paidWeekMinimumLastDay: addDays(W1, 1) }]);
    // A later last day whose week has no final check is fine.
    const tech2 = await tech('Sample Bravo', { paid_week_minimum_last_day: addDays(W1, 1) });
    const later = await api('PUT', `/technicians/${tech2}/week-minimum`, { body: { hours: '40', lastDay: addDays(W1, 15) }, email: OWNER });
    expect(later.body.technician.paidWeekMinimumLastDay).toBe(addDays(W1, 15));
    const cleared = await api('PUT', `/technicians/${tech2}/week-minimum`, { body: { hours: null, lastDay: null }, email: OWNER });
    expect(cleared.body.technician).toEqual({ id: tech2, paidWeekMinimumHours: null, paidWeekMinimumLastDay: null });
  });

  it('lists an employee who has left while a minimum is set, so it can be cleared', async () => {
    const id = await tech('Sample Alpha', { employment_status: 'inactive' });
    const gone = await tech('Sample Bravo', { employment_status: 'inactive', minimum: null });
    const listed = (await api('GET', '/technicians')).body.technicians.map((row) => row.id);
    expect(listed).toContain(id);
    expect(listed).not.toContain(gone);
    // The Time off panel's roster does not offer a person kept only for their minimum.
    expect((await api('GET', '/technicians?formerBank=1')).body.technicians.map((row) => row.id)).not.toContain(id);
  });

  it('a week before the hire date on file (an earlier stay) gets no minimum, and no row is blocked', async () => {
    // Rehired later: the hire date moved past this week, which has 15 hours of shifts.
    const id = await tech('Sample Alpha', { hired: addDays(W1, 21) });
    await worked(id, W1, 15);
    const run = (await draft(W1)).body.run;
    expect(run.blocked).toEqual([]);
    expect(byName(run, 'Sample Alpha')).toMatchObject({ regularHours: '15.00', grossCents: 33000 });
    expect(byName(run, 'Sample Alpha')).not.toHaveProperty('minimumWeekHours');
  });

  it('a day of time off before the hire date is not an earlier stay', async () => {
    // Hired Wednesday; time off booked Monday (the bank pays nothing before the hire date); worked Thursday.
    const id = await tech('Sample Alpha', { hours: '80', hired: addDays(W1, 2) });
    await worked(id, W1, 10);
    await offDay(id, W1, 8);
    await trx('time_entry_daily_summary').insert({ technician_id: id, work_date: addDays(W1, 3), total_shift_minutes: 600 });
    const run = (await draft(W1)).body.run;
    expect(run.blocked).toEqual([]);
    expect(byName(run, 'Sample Alpha')).toMatchObject({ minimumWeekHours: '10.00' });
  });

  it('the run list totals carry the minimum pay like the run itself', async () => {
    const id = await tech('Sample Alpha');
    await worked(id, W1, 30);
    const created = (await draft(W1)).body.run;
    const listed = (await api('GET', '/runs')).body.runs.find((row) => row.id === created.id);
    expect(listed.totals).toMatchObject({ grossCents: 88000, minimumWeekPayCents: 22000 });
  });

  it('the setting can be cleared for a person who is no longer W-2, and not set', async () => {
    const id = await tech('Sample Alpha');
    await trx('technicians').where({ id }).update({ employment_type: '1099' });
    expect((await api('PUT', `/technicians/${id}/week-minimum`, { body: { hours: '40' }, email: OWNER })).status).toBe(409);
    const row = (await api('GET', '/technicians')).body.technicians.find((tech) => tech.id === id);
    expect(row).toMatchObject({ notW2: true, paidWeekMinimumHours: 40 });
    const cleared = await api('PUT', `/technicians/${id}/week-minimum`, { body: { hours: null }, email: OWNER });
    expect([cleared.status, cleared.body.technician.paidWeekMinimumHours]).toEqual([200, null]);
    expect((await api('GET', '/technicians')).body.technicians.map((tech) => tech.id)).not.toContain(id);
  });

  it('a week with no work and no time off on file gets no check from the minimum', async () => {
    await tech('Sample Alpha');
    const created = await draft(W1);
    // No paycheck to make: the server refuses the draft with its plain reason, never a server error.
    expect(created.status).not.toBe(500);
    expect(created.status === 201 ? created.body.run.checks : []).toEqual([]);
  });

  it('a full storm-closure week approved through timesheet-approval (allowZeroHours + notes) pays the full 40-hour minimum and skips techs without a floor', async () => {
    const timesheetApproval = require('../services/timesheet-approval');
    const guaranteed = await tech('Sample StormTech', { pay_rate: '23.00' });
    const hourlyOnly = await tech('Sample NoFloor', { minimum: null, pay_rate: '23.00' });
    const unpaidAllWeek = await tech('Sample UnpaidWeek', { pay_rate: '23.00' });

    // Normal approval rejects a 0-entry week (404), and allowZeroHours requires explicit closure notes (400).
    const detail = await timesheetApproval.getWeekDetail(guaranteed, W1);
    await expect(timesheetApproval.approveWeek({
      technicianId: guaranteed, weekStart: W1, adminId: ADMIN_ID, reviewToken: detail.reviewToken, settleBell: false,
    })).rejects.toMatchObject({ statusCode: 404 });
    await expect(timesheetApproval.approveWeek({
      technicianId: guaranteed, weekStart: W1, adminId: ADMIN_ID, reviewToken: detail.reviewToken, allowZeroHours: true, notes: '   ', settleBell: false,
    })).rejects.toMatchObject({ statusCode: 400 });

    // Owner explicitly approves each 0-hour storm-closure week through the real approval service.
    for (const id of [guaranteed, hourlyOnly, unpaidAllWeek]) {
      const week = await timesheetApproval.getWeekDetail(id, W1);
      await timesheetApproval.approveWeek({
        technicianId: id, weekStart: W1, adminId: ADMIN_ID, notes: 'Hurricane closure',
        reviewToken: week.reviewToken, allowZeroHours: true, settleBell: false,
      });
    }
    for (let d = 0; d < 4; d += 1) await offDay(unpaidAllWeek, addDays(W1, d), 10, 'unpaid');

    const created = (await draft(W1)).body.run;
    expect(created.checks).toHaveLength(1);
    expect(byName(created, 'Sample StormTech')).toMatchObject({
      regularHours: '0.00', overtimeHours: '0.00', minimumWeekHours: '40.00',
      regularPayCents: 0, minimumWeekPayCents: 92000, grossCents: 92000,
    });
    expect(byName(created, 'Sample NoFloor')).toBeUndefined();
    expect(byName(created, 'Sample UnpaidWeek')).toBeUndefined();
  });

  it('the setting: owner account only, 0 to 40 hours, each change applies from the week it is saved in, and audited', async () => {
    const id = await tech('Sample Alpha', { minimum: null });
    await worked(id, W1, 30);
    const put = (body, email = OWNER) => api('PUT', `/technicians/${id}/week-minimum`, { body, email });
    expect((await put({ hours: '40' }, null)).status).toBe(403);
    expect((await put({ hours: '41' })).status).toBe(400);
    expect((await put({ hours: '0' })).status).toBe(400);
    // A change applies from the pay week it is saved in: week 1, earlier, keeps no minimum when it is paid late.
    const set = await put({ hours: '40' });
    expect([set.status, set.body]).toEqual([200, { technician: { id, paidWeekMinimumHours: 40, paidWeekMinimumLastDay: null } }]);
    const listed = (await api('GET', '/technicians')).body.technicians.find((row) => row.id === id);
    expect(listed.paidWeekMinimumHours).toBe(40);
    const late = (await draft(W1)).body.run;
    expect(byName(late, 'Sample Alpha')).toMatchObject({ regularHours: '30.00' });
    expect(byName(late, 'Sample Alpha')).not.toHaveProperty('minimumWeekHours');
    const thisWeek = staffWeekStartForWorkDate(etDateString());
    const changes = () => trx('payroll_week_minimum_changes').where({ technician_id: id })
      .select(trx.raw("to_char(from_week, 'YYYY-MM-DD') AS from_week"), 'hours');
    expect(await changes()).toEqual([{ from_week: thisWeek, hours: '40.00' }]);
    // A second change in the same week replaces that week's row; a last day alone adds none.
    expect((await put({ hours: '' })).status).toBe(200);
    expect((await put({ hours: '', lastDay: addDays(W1, 8) })).status).toBe(200);
    expect(await changes()).toEqual([{ from_week: thisWeek, hours: null }]);
    const audit = await trx('audit_log').where({ action: 'payroll.week_minimum_changed', resource_id: id }).count('* as n').first();
    expect(Number(audit.n)).toBe(3);

    // An explicit fromWeek applies even when the submitted hours match the current technician-level minimum.
    expect((await put({ hours: '32' })).status).toBe(200);
    expect((await put({ hours: '32', fromWeek: W1 })).status).toBe(200);
    const backdated = (await api('POST', `/runs/${late.id}/recompute`)).body.run;
    expect(byName(backdated, 'Sample Alpha')).toMatchObject({ regularHours: '30.00', minimumWeekHours: '2.00' });
  });

  it('a draft read before a last-day change goes stale', async () => {
    const id = await tech('Sample Alpha');
    await worked(id, W1, 15);
    const created = (await draft(W1)).body.run;
    const shown = (await api('GET', `/runs/${created.id}`)).body.run;
    expect((await api('PUT', `/technicians/${id}/week-minimum`, { body: { hours: '40', lastDay: addDays(W1, 1) }, email: OWNER })).status).toBe(200);
    expect((await api('POST', `/runs/${created.id}/finalize`, { body: { token: shown.token } })).status).toBe(409);
  });

  it('explicit unpaid time off lowers the weekly minimum without draining the PTO bank, and never creates a $0 check alone', async () => {
    const id = await tech('Sample Alpha', { hours: 80 });
    await worked(id, W1, 20);
    // 10 h explicit unpaid leave lowers 40 h minimum -> 30 h target (10 h added), leaving PTO paid at 0.
    const saved = await api('POST', '/time-off', { body: { technicianId: id, workDate: addDays(W1, 2), kind: 'unpaid', hours: '10', note: 'Agreed day off' } });
    expect([saved.status, saved.body.entry.kind, saved.body.warning]).toEqual([201, 'unpaid', null]);
    const run = (await draft(W1)).body.run;
    expect(byName(run, 'Sample Alpha')).toMatchObject({
      regularHours: '20.00', ptoHours: '0.00', holidayHours: '0.00', minimumWeekHours: '10.00',
    });
    expect(run.unpaidTimeOff || []).toEqual([]);

    // Adding a second unpaid day while the draft is open makes the draft token stale on finalize.
    const shown = (await api('GET', `/runs/${run.id}`)).body.run;
    const extra = await api('POST', '/time-off', { body: { technicianId: id, workDate: addDays(W1, 3), kind: 'unpaid', hours: '5' } });
    expect(extra.status).toBe(201);
    expect((await api('POST', `/runs/${run.id}/finalize`, { body: { token: shown.token } })).status).toBe(409);
    const recomputed = (await api('POST', `/runs/${run.id}/recompute`)).body.run;
    expect(byName(recomputed, 'Sample Alpha')).toMatchObject({ minimumWeekHours: '5.00' });
    expect((await finalize(run.id)).status).toBe(200);
    // Once finalized, unpaid entries for that week cannot be deleted.
    expect((await api('DELETE', `/time-off/${extra.body.entry.id}`)).status).toBe(409);

    // Unpaid leave alone in a later week creates no paycheck and does not count as an unpaid week.
    const w2 = addDays(W1, 7);
    await offDay(id, addDays(w2, 1), 10, 'unpaid');
    const solo = await draft(w2);
    expect(solo.status).not.toBe(500);
    expect(solo.status === 201 ? solo.body.run.checks : []).toEqual([]);
  });
});
