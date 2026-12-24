// Real migrated PostgreSQL, synthetic records, rolled back after every test: the "Alerts and replies" section of the
// 5:30 AM email, from the rows themselves to the printed lines.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

const { randomUUID } = require('node:crypto');

let mockConnection;
jest.mock('../models/db', () => new Proxy((...args) => mockConnection(...args), {
  get(_target, key) {
    const value = mockConnection?.[key];
    return typeof value === 'function' ? value.bind(mockConnection) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { runAlertAuditChecks, alertAuditLines } = require('../services/morning-ops-alert-audit');
const { _private: { runCheck } } = require('../services/morning-ops-audit-checks');

jest.setTimeout(120000);

postgres('alerts and replies on real tables', () => {
  // Far ahead, so rows other suites left behind fall outside the 7 days.
  const NOW = new Date('2031-03-05T10:30:00Z'); // Wed 5:30 AM ET
  const at = (hours) => new Date(Date.parse('2031-03-04T15:00:00Z') + hours * 3600000); // Tue 10 AM ET + hours
  const OURS = '+12025550199';
  let database;
  let trx;

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    if (!['localhost', '127.0.0.1'].includes(new URL(connection).hostname)) throw new Error('Use disposable CI or a private local QA database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => { trx = await database.transaction(); mockConnection = trx; });
  afterEach(async () => { await trx.rollback(); });
  afterAll(async () => { await database.destroy(); });

  async function customer(first, phone) {
    const id = randomUUID();
    await trx('customers').insert({ id, first_name: first, last_name: 'Synthetic', phone, email: `${id}@example.invalid`, property_type: 'residential' });
    return { id, phone };
  }
  const text = (c, direction, body, hours, type) => trx('sms_log').insert({
    customer_id: c.id, direction, message_body: body, message_type: type || (direction === 'inbound' ? 'inbound' : 'manual'), status: direction === 'inbound' ? 'received' : 'delivered',
    from_phone: direction === 'inbound' ? c.phone : OURS, to_phone: direction === 'inbound' ? OURS : c.phone, created_at: at(hours), updated_at: at(hours),
    metadata: JSON.stringify(direction === 'outbound' && !type ? { human_authored: true } : {}),
  });
  const lines = async () => {
    const checks = await runAlertAuditChecks(trx, NOW, runCheck);
    expect(checks.filter((c) => !c.ok).map((c) => c.error)).toEqual([]);
    return alertAuditLines(checks);
  };

  test('a person text answers, an automatic one does not', async () => {
    const [pat, lee] = [await customer('Pat', '+12025550141'), await customer('Lee', '+12025550142')];
    await text(pat, 'inbound', 'Can you come Friday?', 0);
    await text(pat, 'outbound', 'Yes, we can.', 0.5);
    await text(lee, 'inbound', 'How much is a quote?', 1);
    await text(lee, 'outbound', 'We got your message.', 1.01, 'ai_assistant');
    const out = await lines();
    expect(out).toContain('Yesterday 2 people wrote or called and needed an answer: 1 got one from a person (typical wait 30 min), 1 did not (Lee Synthetic). Still waiting from the last 7 days: 1.');
    expect(out).toContain('Lee Synthetic texted, waiting since Tue, Mar 4 11:00 AM. Next: answer the text.');
  });
});
