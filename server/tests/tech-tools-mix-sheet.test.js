/** get_mix_sheet: a technician reads the sheet of a visit on their own route only. */
const { etDateString, addETDays } = require('../utils/datetime-et');

const mockRows = { scheduled_services: [], customers: [] };
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/stop-mix-sheet', () => ({ stopMixSheet: jest.fn(async (id) => ({ products: [], note: `sheet of ${id}` })), mixSheetLines: jest.fn() }));
jest.mock('../services/tech-instant-answers', () => ({ pickStop: jest.fn(async () => ({ id: 'v-next', service_type: 'Pest', scheduled_date: '2026-11-02' })) }));
jest.mock('../models/db', () => {
  const cell = (row, col) => row[String(col).split('.').pop()];
  const db = (table) => {
    const tests = [];
    const matches = () => mockRows[table].filter((row) => tests.every((t) => t(row)));
    const q = {
      where(a, op, val) {
        if (typeof a === 'function') return q;
        if (typeof a === 'object') Object.entries(a).forEach(([k, v]) => tests.push((r) => cell(r, k) === v));
        else if (val === undefined) tests.push((r) => cell(r, a) === op);
        else tests.push((r) => (op === '>=' ? cell(r, a) >= val : cell(r, a) <= val));
        return q;
      },
      whereIn(c, list) { tests.push((r) => list.includes(cell(r, c))); return q; },
      whereNotIn(c, list) { tests.push((r) => !list.includes(cell(r, c))); return q; },
      first: async () => matches()[0],
      then: (ok, no) => Promise.resolve(matches()).then(ok, no),
    };
    for (const m of ['orderBy', 'orderByRaw', 'limit', 'select', 'distinct', 'whereNull', 'whereRaw']) q[m] = () => q;
    q.pluck = async (c) => matches().map((r) => cell(r, c));
    return q;
  };
  db.raw = (sql) => sql;
  return db;
});
const { stopMixSheet } = require('../services/stop-mix-sheet');
const { executeTechTool } = require('../services/intelligence-bar/tech-tools');

const TODAY = etDateString();
const day = (n) => etDateString(addETDays(new Date(), n));
const visit = (over) => ({ id: 'v1', customer_id: 'c1', technician_id: 't1', status: 'confirmed', scheduled_date: TODAY, service_type: 'Pest', ...over });
const ask = (input, context = { techId: 't1', techRole: 'technician' }) => executeTechTool('get_mix_sheet', input, context);

beforeEach(() => {
  jest.clearAllMocks();
  mockRows.customers = [{ id: 'c1', first_name: 'Pat', last_name: 'Sample' }];
  mockRows.scheduled_services = [visit()];
});

test('with no input it reads the stop they are at, else the next one', async () => {
  expect(await ask({})).toMatchObject({ stop: { service_id: 'v-next', service: 'Pest' }, note: 'sheet of v-next' });
});

test('the answer carries product warnings only while the technician alerts are on', async () => {
  const had = process.env.GATE_TECH_ALERTS;
  try {
    for (const on of [false, true]) {
      process.env.GATE_TECH_ALERTS = String(on);
      await ask({});
      expect(stopMixSheet).toHaveBeenLastCalledWith('v-next', { productWarnings: on });
    }
  } finally {
    if (had === undefined) delete process.env.GATE_TECH_ALERTS; else process.env.GATE_TECH_ALERTS = had;
  }
});

test.each([
  ['another technician\'s visit', { technician_id: 't2' }],
  ['a cancelled visit', { status: 'cancelled' }],
  ['a visit from weeks ago', { scheduled_date: day(-30) }],
])('%s is refused by id and nothing is read', async (_case, over) => {
  mockRows.scheduled_services = [visit(over)];
  expect(await ask({ service_id: 'v1' })).toEqual({ error: 'No open stop on your route matches that.' });
  expect(stopMixSheet).not.toHaveBeenCalled();
});

test('a customer on the route reads their open visit; two that day are asked about', async () => {
  expect(await ask({ customer_id: 'c1' })).toMatchObject({ stop: { service_id: 'v1', date: TODAY } });
  mockRows.scheduled_services = [visit(), visit({ id: 'v2', service_type: 'Lawn' }), visit({ id: 'v3', scheduled_date: day(3) })];
  stopMixSheet.mockClear();
  expect((await ask({ customer_id: 'c1' })).choices.map((c) => c.service_id)).toEqual(['v1', 'v2']);
  expect(stopMixSheet).not.toHaveBeenCalled();
});

test('a customer who is not on the route is refused', async () => {
  mockRows.scheduled_services = [visit({ technician_id: 't2' })];
  expect(await ask({ customer_id: 'c1' })).toEqual({ error: 'No open stop on your route matches that.' });
});
