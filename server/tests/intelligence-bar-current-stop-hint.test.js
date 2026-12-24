let mockRows = [];
const mockWhere = jest.fn();
jest.mock('../models/db', () => jest.fn(() => {
  const query = { join: () => query, where: (w) => { mockWhere(w); return query; }, whereNull: () => query, orderBy: () => query, limit: () => query,
    select: async () => { if (mockRows instanceof Error) throw mockRows; return mockRows; } };
  return query;
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { currentStopHint } = require('../services/intelligence-bar/current-stop-hint');
const OwnerDirect = require('../services/intelligence-bar/owner-direct');

const CUSTOMER = '10000000-0000-4000-8000-000000000001';
const visit = (extra = {}) => ({ appointment_id: '20000000-0000-4000-8000-000000000001', customer_id: CUSTOMER, service_type: 'Pest Control', first_name: 'Sample', last_name: 'Person', ...extra });
const nobody = { target: null, targets: [], candidates: [], page: { ids: {}, records: {} } };
const hint = taskContext => currentStopHint({ technicianId: 'tech-1', taskContext });

beforeEach(() => { mockRows = [visit()]; mockWhere.mockClear(); });

test('the one customer whose visit is on site today, for the person who asks', async () => {
  const { current_stop_hint: stop } = await hint(nobody);
  expect(stop).toMatchObject({ customer_id: CUSTOMER, customer_name: 'Sample Person', visits: [{ service_type: 'Pest Control' }] });
  expect(stop.note).toContain('did not name this customer');
  expect(mockWhere).toHaveBeenCalledWith(expect.objectContaining({ 's.technician_id': 'tech-1', 's.status': 'on_site' }));
});

test('two services at one home are one stop; two homes are no hint', async () => {
  mockRows = [visit(), visit({ appointment_id: '20000000-0000-4000-8000-000000000002', service_type: 'Lawn Care' })];
  expect((await hint(nobody)).current_stop_hint.visits).toHaveLength(2);
  mockRows = [visit(), visit({ customer_id: '10000000-0000-4000-8000-000000000002' })];
  expect(await hint(nobody)).toEqual({});
});

test.each([
  ['a customer is named', { ...nobody, target: { customer_id: 'x' } }],
  ['a name did not resolve', { ...nobody, namesRequested: true }],
  ['a phone or email is typed', { ...nobody, contactRequested: true }],
  ['a record is open on screen', { ...nobody, page: { ids: { invoice_id: 'x' }, records: {} } }],
])('no hint when %s', async (_name, taskContext) => {
  expect(await hint(taskContext)).toEqual({});
  expect(mockWhere).not.toHaveBeenCalled();
});

test('a failed read never fails the question', async () => {
  mockRows = Object.assign(new Error('down'), { code: '57P01' });
  expect(await hint(nobody)).toEqual({});
});

// Owner rule: only a customer the message names, or a record open on screen, may be edited without a card.
test('the hint is not the owner naming the customer: the edit it leads to keeps its card', async () => {
  const taskContext = { ...nobody, ownerDirect: true };
  const before = JSON.stringify(taskContext);
  await hint(taskContext);
  expect(JSON.stringify(taskContext)).toBe(before);
  const edit = { customer_id: CUSTOMER, updates: { first_name: 'Sam' } };
  const taint = {};
  expect(OwnerDirect.executesWithoutCard('update_customer', edit, {}, taint, OwnerDirect.targetGrounding(taskContext))).toBe(false);
  const named = { ...taskContext, page: { ids: { customer_id: CUSTOMER }, records: {} } };
  expect(OwnerDirect.executesWithoutCard('update_customer', edit, {}, taint, OwnerDirect.targetGrounding(named))).toBe(true);
});
