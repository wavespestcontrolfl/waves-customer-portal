/**
 * IB split_visit (owner ruling 2026-12-24): the day board's Separate button behind a card, office logins, dark behind
 * GATE_IB_SPLIT_VISIT. The split itself is mocked here; intelligence-bar-split-visit-postgres.test.js runs the real one.
 * Synthetic data only.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockGroups = { splitChild: jest.fn(), visitActivity: jest.fn(), liveMemberSnapshot: jest.fn() };
jest.mock('../services/visit-groups', () => ({
  canSplit: (...a) => jest.requireActual('../services/visit-groups').canSplit(...a),
  splitChild: (...a) => mockGroups.splitChild(...a),
  visitActivity: (...a) => mockGroups.visitActivity(...a),
  liveMemberSnapshot: (...a) => mockGroups.liveMemberSnapshot(...a),
}));

const db = require('../models/db');
const { executeSplitVisitTool } = require('../services/intelligence-bar/split-visit-tools');
const registry = require('../services/intelligence-bar/action-registry');
const gates = require('../services/intelligence-bar/write-gates');
const OwnerDirect = require('../services/intelligence-bar/owner-direct');
const { buildContract } = require('../services/intelligence-bar/authorization-contract');

const ID = '00000000-0000-4000-8000-00000000f001';
const INPUT = { appointment_id: ID };
const OFFICE = { isAdmin: true, fullAccess: false, technicianId: 'staff-1' };
let service; let members; let after;

const preview = (context = OFFICE) => executeSplitVisitTool('split_visit', INPUT, context);
const confirm = (card, context = OFFICE) => executeSplitVisitTool('split_visit', { ...INPUT, confirmed: true, _verified_split_visit_version: card._version }, context);
const contract = (card) => buildContract({ toolName: 'split_visit', params: INPUT, preview: card });

beforeEach(() => {
  jest.clearAllMocks();
  process.env.GATE_IB_PLATFORM = 'true';
  process.env.GATE_IB_SPLIT_VISIT = 'true';
  service = { id: ID, visit_id: 'v1', status: 'confirmed', scheduled_date: '2027-01-05', window_start: '09:00:00', service_type: 'Lawn Care', first_name: 'Pat', last_name: 'Tester' };
  members = [{ id: ID, service_type: 'Lawn Care' }, { id: 'm2', service_type: 'Pest Control' }];
  after = [{ id: ID, visit_id: null }, { id: 'm2', visit_id: null }];
  db.mockImplementation(() => {
    const q = {};
    for (const m of ['where', 'whereIn', 'leftJoin', 'orderBy']) q[m] = () => q;
    q.first = async () => service && { ...service };
    q.select = async () => after;
    return q;
  });
  mockGroups.liveMemberSnapshot.mockImplementation(async () => members);
  mockGroups.visitActivity.mockResolvedValue({ status: 'open' });
  mockGroups.splitChild.mockResolvedValue({});
});
afterAll(() => { delete process.env.GATE_IB_PLATFORM; delete process.env.GATE_IB_SPLIT_VISIT; });

test('any office login, never a technician, only while its gate is on, never without a card', async () => {
  const action = registry.actions.get('split_visit');
  expect(registry.allowed(action, { role: 'admin', context: 'schedule', fullAccess: false })).toBe(true);
  expect(registry.allowed(action, { role: 'technician', context: 'tech' })).toBe(false);
  expect(gates.WRITE_TWO_STEP_TOOL_NAMES.has('split_visit')).toBe(true);
  const card = await preview();
  expect(OwnerDirect.executesWithoutCard('split_visit', INPUT, card, OwnerDirect.newRequestTaint([]), null)).toBe(false);
  expect(await executeSplitVisitTool('split_visit', { ...INPUT, confirmed: true }, OFFICE)).toMatchObject({ code: 'approval_required' });
  expect(await confirm(card, {})).toMatchObject({ code: 'permission_denied' });
  expect(await preview({ isAdmin: false })).toMatchObject({ code: 'permission_denied' });
  process.env.GATE_IB_SPLIT_VISIT = 'false';
  expect(registry.allowed(action, { role: 'admin', context: 'schedule', fullAccess: true })).toBe(false);
  expect(await confirm(card)).toMatchObject({ code: 'gate_off' });
  expect(mockGroups.splitChild).not.toHaveBeenCalled();
});

test('the card names what comes off and what stays, and says it can’t be undone and sends nothing now', async () => {
  const card = await preview();
  const text = contract(card).effects.map((e) => e.label).join('\n');
  expect(text).toMatch(/Separates Lawn Care for Pat Tester on 2027-01-05 \(starts 09:00\)/);
  expect(text).toMatch(/Leaves behind: Pest Control/);
  expect(text).toMatch(/can’t be undone/);
  expect(text).toMatch(/Nothing is sent now.*separate messages for each visit/);
  expect(contract(card)).toMatchObject({ notifies_customer: false, irreversible: true });
  expect(mockGroups.splitChild).not.toHaveBeenCalled();
});

test.each([
  ['not found', () => { service = null; }, 'not_found'],
  ['that shares no stop', () => { service.visit_id = null; }, 'not_grouped'],
  ['left alone at its stop', () => { members = members.slice(0, 1); }, 'not_grouped'],
  ['already finished', () => { service.status = 'completed'; }, 'already_finished'],
  ['on a stop with an invoice', () => mockGroups.visitActivity.mockResolvedValue({ status: 'open', childInvoices: true }), 'child_artifacts'],
  ['on a stop being completed', () => mockGroups.visitActivity.mockResolvedValue({ status: 'open', anyPacket: true }), 'packet_in_flight'],
])('refuses a service %s, also when it became so after the card', async (_name, change, code) => {
  const card = await preview();
  change();
  expect(await preview()).toMatchObject({ code });
  expect(await confirm(card)).toMatchObject({ code, preview_changed: true });
  expect(mockGroups.splitChild).not.toHaveBeenCalled();
});

test('refuses when the stop changed after the card, before the split or inside it', async () => {
  const card = await preview();
  mockGroups.splitChild.mockRejectedValueOnce(Object.assign(new Error('changed'), { code: 'VISIT_MEMBERS_CHANGED' }));
  expect(await confirm(card)).toMatchObject({ code: 'preview_changed', preview_changed: true });
  members = [...members, { id: 'm3', service_type: 'Mosquito' }];
  expect(await confirm(card)).toMatchObject({ code: 'preview_changed', preview_changed: true });
  expect(mockGroups.splitChild).toHaveBeenCalledTimes(1);
});

test('confirm splits once with the approved services pinned', async () => {
  expect(await confirm(await preview())).toMatchObject({ success: true, note: 'Lawn Care is now its own visit.' });
  expect(mockGroups.splitChild.mock.calls).toEqual([[{ visitId: 'v1', scheduledServiceId: ID, createdBy: 'admin:staff-1', expectedMembers: members }]]);
});

test('a refusal is a failure in words; an error is judged by what the stop looks like afterwards', async () => {
  const card = await preview();
  mockGroups.splitChild.mockRejectedValueOnce(Object.assign(new Error('split refused'), { code: 'VISIT_SPLIT_REFUSED', reason: 'payment_attempted' }));
  expect(await confirm(card)).toMatchObject({ failed: true, error: expect.stringMatching(/payment was already tried/) });
  mockGroups.splitChild.mockRejectedValue(new Error('connection lost'));
  expect(await confirm(card)).toMatchObject({ success: true });
  after = [{ id: ID, visit_id: 'v1' }, { id: 'm2', visit_id: 'v1' }];
  expect(await confirm(card)).toMatchObject({ failed: true, code: 'not_split' });
});

test('a stop that can’t be read back is unknown, never failed', async () => {
  const card = await preview();
  mockGroups.splitChild.mockImplementationOnce(async () => { db.mockImplementation(() => { throw new Error('gone'); }); });
  expect(await confirm(card)).toMatchObject({ outcome_unknown: true });
});
