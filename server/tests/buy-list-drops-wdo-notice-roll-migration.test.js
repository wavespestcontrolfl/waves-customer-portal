jest.mock('../services/audit-log', () => ({ recordAuditEvent: jest.fn(async () => {}) }));
const { recordAuditEvent } = require('../services/audit-log');
const migration = require('../models/migrations/20261230180000_buy_list_drops_wdo_notice_roll');

function fakeKnex(rows) {
  const knex = () => ({ where: (match) => ({ update: (patch) => ({ returning: async () => rows
    .filter((row) => Object.entries(match).every(([key, value]) => row[key] === value)).map((row) => Object.assign(row, patch)) }) }) });
  return Object.assign(knex, { schema: { hasTable: async () => true }, fn: { now: () => 'NOW()' } });
}
const line = (over) => ({ id: 'a1', client_id: '20261228-1001-4000-8000-000000000016', name: 'WDO inspection notice stickers, roll, 5.45 x 4 in', status: 'open', ...over });

beforeEach(() => jest.clearAllMocks());

test('closes the open WDO notice line as not wanted, records it, and touches no other line', async () => {
  const rows = [line(), line({ id: 'b2', client_id: 'other', name: 'Trelona ATBS bait stations' })];
  await migration.up(fakeKnex(rows));
  expect(rows.map(({ status }) => status)).toEqual(['declined', 'open']);
  expect(recordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ resource_id: 'a1' }));
});

test('leaves a line that was already bought', async () => {
  const rows = [line({ status: 'bought' })];
  await migration.up(fakeKnex(rows));
  expect(rows[0].status).toBe('bought');
  expect(recordAuditEvent).not.toHaveBeenCalled();
});
