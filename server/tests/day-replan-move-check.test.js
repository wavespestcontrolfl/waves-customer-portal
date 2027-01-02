/**
 * The AI move check on the 4:40 AM re-plan (owner 2027-01-02): a visit whose customer record sets a time keeps its
 * hour, the rest of the day is still planned, and nothing unchecked is written. The model and the record are faked.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/route-reorder', () => ({ _internals: { LIVE_HOLD_SQL: '(live-hold)' }, CUSTOMER_PREMISE_ALIASES: [] }));
jest.mock('../services/auto-dispatch/preferences', () => ({ getCustomerSchedulingPreferences: jest.fn(async () => ({ preferred_time_window: null })) }));
jest.mock('../services/scheduling/occupancy', () => ({ techScopedConfirmActive: jest.fn(() => false) }));
jest.mock('../services/auto-dispatch/candidate-slots', () => ({ DAY_OPEN: 8 * 60, DAY_CLOSE: 17 * 60 }));
jest.mock('../services/auto-dispatch/proofreader', () => ({
  ...jest.requireActual('../services/auto-dispatch/proofreader'),
  buildCustomerRecord: jest.fn(),
  proofreadMove: jest.fn(),
}));

const proofreader = require('../services/auto-dispatch/proofreader');
const { runDayReplanIfEnabled } = require('../services/day-replan');
const moveCheck = require('../services/day-replan/move-check');
const { makeDb, zigzagRows, makeApplyDeps } = require('./helpers/day-replan-db');

const NOW = new Date('2026-11-03T12:00:00Z');
const savedEnv = { ...process.env };
const ALLOW = { verdict: 'allow', why: 'nothing_breaks' };
const HOLD = { verdict: 'hold', why: 'quoted_statement', entry_id: 'E1', quote: 'never after noon', reason: 'customer words' };
const UNSURE = { verdict: 'unknown', why: 'model_unsure', reason: 'customer words' };
const recordOf = (customerId, text = 'Mornings are best for us.') => ({
  entries: [{ id: 'E1', channel: 'text', from: 'customer', at: '2026-09-01T10:00:00-04:00', text: `${customerId}: ${text}` }],
  unread: [], serviceTypes: ['Quarterly Pest Control'], tooLong: false,
});

function setup(rows = zigzagRows()) {
  const { conn, db } = makeDb({ rows });
  const { deps, mocks } = makeApplyDeps(db, { now: NOW, over: { newMoveCheck: moveCheck.newMoveCheck, assertMovesApproved: moveCheck.assertMovesApproved } });
  const hours = () => Object.fromEntries(db.rows.map((r) => [r.id, String(r.window_start).slice(0, 5)]));
  return { db, ...mocks, hours, before: hours(), run: () => runDayReplanIfEnabled({ now: NOW, conn, deps }) };
}
const planOf = (w) => w.db.inserts.find((i) => i.table === 'day_replan_plans').row;
// The model's answer by visit: the record carries the customer, who is cust-<visit>.
const answers = (byVisit) => proofreader.proofreadMove.mockImplementation(async ({ record }) => {
  const id = /^cust-(\w+)/.exec(record.entries[0].text)[1];
  return byVisit[id] || ALLOW;
});

beforeEach(() => {
  jest.clearAllMocks();
  process.env.GATE_DAY_REPLAN = 'true';
  process.env.GATE_AUTO_DISPATCH_PROOFREADER = 'true';
  delete process.env.GATE_TECH_START_POINTS;
  proofreader.buildCustomerRecord.mockImplementation(async (_conn, { customerId }) => recordOf(customerId));
  answers({});
});
afterAll(() => { process.env = savedEnv; });

test('every new hour allowed: the day is written, and each moved visit was read once', async () => {
  const w = setup();
  const out = await w.run();
  expect(out.status).toBe('completed');
  expect(out.appliedVisits).toBeGreaterThan(0);
  expect(proofreader.proofreadMove).toHaveBeenCalledTimes(out.appliedVisits);
});

test('the switch off: nothing is read and the day is written as before', async () => {
  delete process.env.GATE_AUTO_DISPATCH_PROOFREADER;
  const out = await setup().run();
  expect(out.appliedVisits).toBeGreaterThan(0);
  expect(proofreader.buildCustomerRecord).not.toHaveBeenCalled();
});

test.each([['hold', HOLD], ['unsure', UNSURE]])('%s: that visit keeps its hour and every hour written was allowed', async (_name, answer) => {
  const free = setup();
  await free.run();
  const moved = Object.keys(free.before).find((id) => free.hours()[id] !== free.before[id]);
  jest.clearAllMocks();
  answers({ [moved]: answer });

  const w = setup();
  await w.run();
  expect(w.hours()[moved]).toBe(w.before[moved]);
  const plan = planOf(w);
  expect(JSON.parse(plan.changes).map((c) => c.id)).not.toContain(moved);
  const fixed = JSON.parse(plan.fixed).find((f) => f.id === moved);
  expect(fixed).toEqual({ id: moved, why: 'proofreader_hold', check: { verdict: answer.verdict, why: answer.why, question: expect.any(String) } });
  // Codes and a hash only: never a customer's words.
  expect(plan.fixed).not.toMatch(/noon|customer words|Mornings/);
});

test('every visit held: nothing is written and the run is healthy', async () => {
  proofreader.proofreadMove.mockResolvedValue(HOLD);
  const w = setup();
  const out = await w.run();
  expect(w.hours()).toEqual(w.before);
  expect(out).toMatchObject({ status: 'completed', appliedVisits: 0 });
});

test('the model fails: no hour changes and the run shows the broken check', async () => {
  proofreader.proofreadMove.mockResolvedValue({ verdict: 'unknown', why: 'model_failed', reason: 'anthropic_400' });
  const w = setup();
  const out = await w.run();
  expect(w.hours()).toEqual(w.before);
  expect(out.status).toBe('completed_with_errors');
});

test('a message that lands after the answer stops the write', async () => {
  const seen = new Map();
  // Read for the question, read again after the allow, then read a third time in the write: new words there.
  proofreader.buildCustomerRecord.mockImplementation(async (_conn, { customerId }) => {
    seen.set(customerId, (seen.get(customerId) || 0) + 1);
    return recordOf(customerId, seen.get(customerId) > 2 ? 'Please come at 9 only.' : undefined);
  });
  const w = setup();
  const out = await w.run();
  expect(w.hours()).toEqual(w.before);
  expect(out.apply).toEqual([expect.objectContaining({ status: 'skipped', reason: 'visit_not_movable:changed_during_check' })]);
});

test('an hour nobody checked is refused in the transaction', async () => {
  const check = moveCheck.newMoveCheck();
  await expect(moveCheck.assertMovesApproved(jest.fn(), check, { moves: [{ id: 'a', toStart: 540 }], rows: [{ id: 'a' }] }))
    .rejects.toMatchObject({ code: 'NOT_MOVABLE', why: 'not_checked' });
});

test.each([[0, 0], [1, 1], [2, 2]])('with %i paid reads left in the night, %i are made and a visit not asked about stays', async (left, made) => {
  const nearlyFull = () => { const check = moveCheck.newMoveCheck(); check.run.proofreader.calls = moveCheck.MAX_CALLS - left; return check; };
  const { conn, db } = makeDb({ rows: zigzagRows() });
  const before = db.rows.map((r) => r.window_start);
  const { deps } = makeApplyDeps(db, { now: NOW, over: { newMoveCheck: nearlyFull, assertMovesApproved: moveCheck.assertMovesApproved } });
  await runDayReplanIfEnabled({ now: NOW, conn, deps });
  expect(proofreader.proofreadMove).toHaveBeenCalledTimes(made);
  if (!left) expect(db.rows.map((r) => r.window_start)).toEqual(before);
});
