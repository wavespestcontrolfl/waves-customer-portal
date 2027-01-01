/** A wrong input is refused by every tool the full Claude key has, and the answer says what the tool takes. No database: the check comes first. */
jest.mock('../models/db', () => { const db = () => { throw new Error('read the database'); }; return Object.assign(db, { raw: db, transaction: db, fn: { now: db } }); });
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/intelligence-bar/tool-events', () => ({ recordToolEvent: jest.fn() }));

process.env.GATE_IB_PLATFORM = 'true';
const { toolsFor } = require('../routes/mcp-admin')._private;
const tools = toolsFor({ id: 'x', full: true, canChange: true, areasOff: [], tech: { id: 'x', role: 'admin' }, authorization: () => ({}) });

test('every look-up and every own tool refuses a wrong input and names its own', async () => {
  expect(tools.map(({ name }) => name)).toEqual(expect.arrayContaining(['query_customers', 'look_up', 'find_notes', 'save_note', 'list_checks']));
  const silent = [];
  for (const { name, inputSchema, execute } of tools) {
    const answer = await execute({ no_such_input: 'zzz' });
    const known = Object.keys(inputSchema.properties || {});
    if (answer.code !== 'invalid_input' || !known.every((input) => answer.takes.some((one) => one.split(' ')[0] === input)) || JSON.stringify(answer).includes('zzz')) silent.push(name);
  }
  expect(silent).toEqual([]);
});

test('an input the tool cannot do without is marked', async () => {
  const answer = await tools.find(({ name }) => name === 'look_up').execute({});
  expect(answer).toMatchObject({ code: 'invalid_input', takes: ['question (required)'] });
});
