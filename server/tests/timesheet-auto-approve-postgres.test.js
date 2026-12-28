/**
 * GATE_TIMESHEET_AUTO_APPROVE on real PostgreSQL, through the technician's own sign-week route: a clean signed week is
 * approved, and a week with anything to look at stays pending with its signature kept. Pay runs use approved weeks.
 *
 * Skips without DATABASE_URL; runs in CI against the migrated database. Every row is synthetic and removed afterwards.
 */
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

jest.setTimeout(60000);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/timesheet-approval-bells', () => ({ settleWeekBell: jest.fn() }));

const { randomUUID } = require('node:crypto');
const db = require('../models/db');
const approval = require('../services/timesheet-approval');
const { reasonToWait } = require('../services/timesheet-auto-approve');
const { parseETDateTime } = require('../utils/datetime-et');

const router = SKIP ? null : require('../routes/tech-timetracking');
const WEEK = '2020-01-06'; // a Monday far in the past
const at = (day, time) => parseETDateTime(`2020-01-${String(6 + day).padStart(2, '0')}T${time}`);

describeDb('a signed week with no problems approves itself', () => {
  const techIds = [];
  const signRoute = () => {
    const layer = router.stack.find((l) => l.route?.path === '/sign-week');
    return layer.route.stack.at(-1).handle;
  };

  async function technicianWithWeek({ hours = 8, days = 5, entry = {} } = {}) {
    const id = randomUUID();
    techIds.push(id);
    await db('technicians').insert({ id, name: 'QA Signer', email: `qa-sign-${id}@example.invalid`, role: 'technician', active: true });
    for (let day = 0; day < days; day += 1) {
      const start = at(day, '07:00');
      await db('time_entries').insert({
        id: randomUUID(), technician_id: id, entry_type: 'shift', status: 'completed',
        clock_in: start, clock_out: new Date(start.getTime() + hours * 3600000), duration_minutes: hours * 60,
        ...(day === 0 ? entry : {}),
      });
    }
    return id;
  }

  async function sign(technicianId) {
    const { reviewToken } = await approval.getWeekDetail(technicianId, WEEK);
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; } };
    await signRoute()({ body: { weekStart: WEEK, signature: 'QA Signer', reviewToken }, technicianId, techRole: 'technician' }, res, (err) => { throw err; });
    expect(res).toMatchObject({ statusCode: 200, body: { success: true } });
    return db('time_weekly_summary').where({ technician_id: technicianId, week_start: WEEK }).first();
  }

  beforeEach(() => { process.env.GATE_TIMESHEET_AUTO_APPROVE = 'true'; });
  afterEach(() => { delete process.env.GATE_TIMESHEET_AUTO_APPROVE; });
  afterAll(async () => {
    await db('notifications').whereRaw("metadata->>'dedupeKey' like 'missed-time:%'").whereIn(db.raw("metadata->>'technicianId'"), techIds).del();
    for (const table of ['time_entries', 'time_entry_daily_summary', 'time_weekly_summary']) await db(table).whereIn('technician_id', techIds).del();
    await db('technicians').whereIn('id', techIds).del();
    await db.destroy();
  });

  test('five 8-hour days: the week and every entry are approved, and an admin can still unlock it', async () => {
    const tech = await technicianWithWeek();
    expect(await sign(tech)).toMatchObject({ status: 'approved', approved_by: null, approval_notes: 'Approved automatically', tech_signature: 'QA Signer' });
    expect(await db('time_entries').where({ technician_id: tech }).pluck('approval_status')).toEqual(Array(5).fill('approved'));
    const { reviewToken } = await approval.getWeekDetail(tech, WEEK);
    const reopened = await approval.unlockWeek({ technicianId: tech, weekStart: WEEK, reason: 'QA', reviewToken });
    expect(reopened.weekly).toMatchObject({ status: 'pending', approval_notes: null, tech_signed_at: null });
  });

  test('switched off, a clean signed week waits for an admin', async () => {
    delete process.env.GATE_TIMESHEET_AUTO_APPROVE;
    expect(await sign(await technicianWithWeek())).toMatchObject({ status: 'pending', tech_signature: 'QA Signer' });
  });

  test.each([
    ['overtime', { hours: 9 }],
    ['a shift over 12 hours', { hours: 13, days: 1 }],
    ['an automatic clock-out nobody reviewed', { entry: { auto_closed_at: new Date(), auto_close_reason: 'cron_11pm' } }],
  ])('%s: the signature is kept and the week waits', async (_, week) => {
    expect(await sign(await technicianWithWeek(week))).toMatchObject({ status: 'pending', tech_signature: 'QA Signer' });
  });

  test('an open missed-time report for that week makes it wait; one for another week does not', async () => {
    const report = (technicianId, workDate) => db('notifications').insert({
      recipient_type: 'admin', category: 'payroll', title: 'QA missed time',
      metadata: JSON.stringify({ dedupeKey: `missed-time:${technicianId}:qa`, technicianId, workDate }),
    });
    const [thisWeek, otherWeek] = [await technicianWithWeek(), await technicianWithWeek()];
    await report(thisWeek, '2020-01-08');
    await report(otherWeek, '2020-02-05');
    expect((await sign(thisWeek)).status).toBe('pending');
    expect((await sign(otherWeek)).status).toBe('approved');
  });
});

test('an unsigned week, or one an admin already decided, is never approved', () => {
  const entries = [];
  expect(reasonToWait({ weekly: { status: 'pending' }, entries })).toBe('not signed');
  expect(reasonToWait({ weekly: { status: 'approved', tech_signed_at: new Date() }, entries })).toBe('week is approved');
  expect(reasonToWait({ weekly: { status: 'pending', tech_signed_at: new Date(), overtime_minutes: '0.00' }, entries })).toBeNull();
});
