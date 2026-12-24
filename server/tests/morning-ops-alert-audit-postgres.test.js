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
  async function alert(fields) {
    const id = randomUUID();
    await trx('notifications').insert({ id, recipient_type: 'admin', category: 'alert', title: 'Synthetic alert', body: 'x', created_at: at(0), ...fields, metadata: JSON.stringify(fields.metadata || {}) });
    return id;
  }
  const lines = async () => {
    const checks = await runAlertAuditChecks(trx, NOW, runCheck);
    expect(checks.filter((c) => !c.ok).map((c) => c.error)).toEqual([]);
    return alertAuditLines(checks);
  };

  const score = async () => (await lines()).find((l) => l.startsWith('Yesterday'));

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

  test('an automated call is not an answer, a staff call is', async () => {
    const [pat, lee] = [await customer('Pat', '+12025550141'), await customer('Lee', '+12025550142')];
    const call = (c, source) => trx('call_log').insert({
      customer_id: c.id, direction: 'outbound', from_phone: OURS, to_phone: c.phone, status: 'completed', duration_seconds: 90, source, twilio_call_sid: `CA${randomUUID()}`, created_at: at(1), updated_at: at(1),
    });
    for (const c of [pat, lee]) await text(c, 'inbound', 'Can you come Friday?', 0);
    await call(pat, 'admin-click');
    await call(lee, 'collections_voice');
    expect(await score()).toContain('1 got one from a person (typical wait 1 hour), 1 did not (Lee Synthetic)');
  });

  test('a portal request still inside its 24 hours is neither settled nor waiting', async () => {
    const pat = await customer('Pat', '+12025550141');
    const request = (status) => trx('service_requests').insert({ customer_id: pat.id, category: 'other', subject: 'Synthetic', description: 'x', urgency: 'routine', status, created_at: at(0), updated_at: at(0) });
    await request('new');
    expect(await lines()).toContain('Nobody who wrote or called yesterday needed an answer. Nobody is waiting from the last 7 days.');
    await trx('service_requests').where({ customer_id: pat.id }).update({ status: 'resolved' });
    expect(await score()).toContain('1 needed no reply in the end');
  });

  test('a waiting text that is only in Messages counts next to an older answered one', async () => {
    const pat = await customer('Pat', '+12025550141');
    await text(pat, 'inbound', 'Can you come Friday?', 0);
    await text(pat, 'outbound', 'Yes, we can.', 0.5);
    const [conversation] = await trx('conversations').insert({ customer_id: pat.id, channel: 'sms', our_endpoint_id: OURS, contact_phone: pat.phone, created_at: at(0) }).returning('id');
    await trx('messages').insert({ conversation_id: conversation.id, channel: 'sms', direction: 'inbound', author_type: 'customer', body: 'Can you also do the garage?', twilio_sid: `SM${randomUUID()}`, created_at: at(2) });
    expect(await lines()).toContain('Pat Synthetic texted, waiting since Tue, Mar 4 12:00 PM. Next: answer the text.');
  });

  test('grades the agent by what happened after: a comeback, a reopened close, and who was contacted', async () => {
    const [pat, lee] = [await customer('Pat', '+12025550141'), await customer('Lee', '+12025550142')];
    const said = { done_by: 'claude', done_at: at(-1), created_at: at(-60), resolution: 'Alert agent: it was paid.' };
    const promise = { dedupeKey: `sms-commitment-customer:${pat.id}`, itemKeys: [randomUUID()] };
    const closedIds = [
      await alert({ ...said, title: 'Stays closed' }),
      await alert({ ...said, title: 'Reopened later', done_at: null, done_by: null, resolution: null, created_at: at(-400) }),
      await alert({ ...said, title: 'Rang again', metadata: promise }),
    ];
    await alert({ title: 'Rang again', metadata: promise, created_at: at(2) });
    await alert({ created_at: at(-1), metadata: { opsJob: 'alert-agent', level: 'list', run: { closedIds, people: [{ name: 'Pat Synthetic', customerId: pat.id }, { name: 'Lee Synthetic', customerId: lee.id }] } } });
    await text(pat, 'outbound', 'Checking in with you.', 3);
    const out = await lines();
    const agent = out.find((l) => l.startsWith('The alert agent'));
    expect(agent).toMatch(/^The alert agent ran yesterday and closed 3 alerts\. 2 wrong closes in the last 3 days: /);
    expect(agent).toContain('Reopened later');
    expect(agent).toContain('Rang again');
    expect(agent).toContain('Of 2 people it named, 1 heard from one of us since.');
    expect(out.find((l) => l.includes('rang yesterday'))).toMatch(/^1 alert rang yesterday, .* 1 came back after being closed/);
  });

  test('a run with nothing to say is not a missing run', async () => {
    await alert({ created_at: at(-1), done_at: at(-1), done_by: 'ops-bells', metadata: { opsJob: 'alert-agent', feed: 'activity', run: { closedIds: [], people: [] } } });
    expect(await lines()).toContain('The alert agent ran yesterday and closed 0 alerts. It named nobody.');
  });
});
