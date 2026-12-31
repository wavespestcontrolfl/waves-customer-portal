jest.mock('../services/audit-log', () => ({ recordAuditEvent: jest.fn(async () => {}) }));
const { recordAuditEvent } = require('../services/audit-log');
const migration = require('../models/migrations/20261230090000_termite_checklist_drops_moisture_meter');

const FLASHLIGHT = { item: 'Flashlight', required: true, kit_key: 'flashlight' };
const METER = { item: 'Moisture meter', required: true, kit_key: 'moisture_meter' };

function fakeKnex(items) {
  const updates = [];
  const rows = [{ id: 't1', checklist_items: [{ category: 'Inspection', items }, { category: 'Notes' }] }];
  const knex = () => ({ where: () => Object.assign(Promise.resolve(rows), { update: async (patch) => updates.push(JSON.parse(patch.checklist_items)) }) });
  return Object.assign(knex, { schema: { hasTable: async () => true }, fn: { now: () => 'NOW()' }, updates });
}

beforeEach(() => jest.clearAllMocks());

test('takes the seeded moisture meter off the termite checklist, keeps the rest, and records the change', async () => {
  const knex = fakeKnex([FLASHLIGHT, METER]);
  await migration.up(knex);
  expect(knex.updates).toEqual([[{ category: 'Inspection', items: [FLASHLIGHT] }, { category: 'Notes' }]]);
  expect(recordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ resource_id: 't1' }));
});

test('leaves an item the office reworded or re-keyed', async () => {
  const knex = fakeKnex([{ ...METER, item: 'Moisture meter (office)' }, { ...METER, kit_key: 'other' }]);
  await migration.up(knex);
  expect(knex.updates).toEqual([]);
  expect(recordAuditEvent).not.toHaveBeenCalled();
});
