/**
 * IB staff_login (owner ruling 2026-12-24): who may use it, and what happens when the Staff page refuses or fails. The
 * changes themselves are made in intelligence-bar-staff-login-postgres.test.js. Synthetic data only.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const db = require('../models/db');
const { _handlers: handlers, _staffLogin: checks } = require('../routes/admin-timetracking');
const { executeStaffLoginTool } = require('../services/intelligence-bar/staff-login-tools');
const employmentPeriods = require('../services/technician-employment-periods');
const registry = require('../services/intelligence-bar/action-registry');
const gates = require('../services/intelligence-bar/write-gates');

const SAM = { id: '00000000-0000-4000-8000-00000000a001', name: 'Sam Tester', email: 'sam@example.test', role: 'technician', employment_status: 'active', active: true, auth_token_version: 1 };
const OWNER = { fullAccess: true, technicianId: '00000000-0000-4000-8000-00000000a009' };
const INPUT = { action: 'turn_off', staff_id: SAM.id };
const run = (input = INPUT, context = OWNER) => executeStaffLoginTool('staff_login', input, context);
const confirm = (card, context = {}) => run({ ...INPUT, confirmed: true, _verified_staff_login_version: card._version }, { ...OWNER, confirmed: true, ...context });

let staff;
beforeEach(() => {
  staff = [SAM];
  process.env.GATE_IB_PLATFORM = 'true';
  process.env.GATE_IB_STAFF_LOGINS = 'true';
  db.mockImplementation((table) => {
    const rows = table === 'technicians' ? staff : [];
    const q = { first: async () => rows[0], then: (ok, no) => Promise.resolve(rows).then(ok, no) };
    for (const m of ['where', 'whereIn', 'whereNot', 'whereRaw', 'orderBy', 'forUpdate']) q[m] = () => q;
    return q;
  });
  jest.spyOn(employmentPeriods, 'previewEmploymentPeriods').mockResolvedValue({ employmentEndedOn: '2026-12-24' });
  jest.spyOn(checks, 'listFutureAssignedVisits').mockResolvedValue([]);
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => { delete process.env.GATE_IB_PLATFORM; delete process.env.GATE_IB_STAFF_LOGINS; });

test('owner login only, only while its gate is on, never without a card', async () => {
  const off = jest.spyOn(handlers, 'deactivateTechnician');
  const action = registry.actions.get('staff_login');
  expect(registry.allowed(action, { role: 'admin', context: 'dashboard', fullAccess: true })).toBe(true);
  expect(registry.allowed(action, { role: 'admin', context: 'dashboard', fullAccess: false })).toBe(false);
  expect(registry.allowed(action, { role: 'technician', context: 'tech' })).toBe(false);
  expect(gates.WRITE_TWO_STEP_TOOL_NAMES.has('staff_login')).toBe(true);
  expect(await run(INPUT, { isAdmin: true })).toMatchObject({ code: 'permission_denied' });
  const card = await run();
  expect(card.preview).toBe(true);
  expect(await confirm(card, { fullAccess: false, isAdmin: true })).toMatchObject({ code: 'permission_denied' });
  expect(await run({ ...INPUT, confirmed: true })).toMatchObject({ code: 'approval_required' });
  expect(await confirm(card, { technicianId: null })).toMatchObject({ code: 'permission_denied' });
  delete process.env.GATE_IB_STAFF_LOGINS;
  expect(registry.allowed(action, { role: 'admin', context: 'dashboard', fullAccess: true })).toBe(false);
  expect(await confirm(card)).toMatchObject({ code: 'gate_off' });
  expect(off).not.toHaveBeenCalled();
});

test('the last admin and your own login are refused before a card', async () => {
  jest.spyOn(checks, 'deactivationBlocker').mockResolvedValue('You cannot deactivate your own staff account');
  expect(await run()).toMatchObject({ code: 'cannot_turn_off', error: 'You cannot deactivate your own staff account.' });
});

test('a login that changed after the card is caught by the check the handler makes under its locks', async () => {
  const card = await run();
  jest.spyOn(handlers, 'deactivateTechnician').mockImplementation(async (req, res, next) => {
    try { await req.recheckStaff(db); res.json({ technician: SAM }); } catch (err) { next(err); }
  });
  expect(await confirm(card)).toMatchObject({ success: true });
  for (const change of [{ role: 'admin' }, { auth_token_version: 2 }]) {
    staff = [{ ...SAM, ...change }];
    expect(await confirm(card)).toMatchObject({ code: 'preview_changed' });
  }
  staff = [{ ...SAM, employment_status: 'inactive' }];
  expect(await confirm(card)).toMatchObject({ code: 'no_change', preview_changed: true });
});

test('a refusal from the Staff page changed nothing; a failure is unknown', async () => {
  const off = jest.spyOn(handlers, 'deactivateTechnician');
  const card = await run();
  off.mockImplementationOnce(async (_req, res) => res.status(409).json({ error: 'Close the time entry first' }));
  expect(await confirm(card)).toMatchObject({ failed: true, error: 'Nothing was changed: Close the time entry first' });
  off.mockImplementationOnce(async (_req, _res, next) => next(new Error('connection lost')));
  const lost = await confirm(card);
  expect(lost).toMatchObject({ outcome_unknown: true });
  expect(lost.failed).toBeUndefined();
});
