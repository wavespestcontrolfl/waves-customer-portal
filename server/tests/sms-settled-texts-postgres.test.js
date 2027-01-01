// Real migrated PostgreSQL, synthetic records, rolled back after every test. The 90 seconds are released by hand.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

let mockTrx;
jest.mock('../models/db', () => {
  const db = (...args) => mockTrx(...args);
  db.raw = (...args) => mockTrx.raw(...args);
  db.transaction = (...args) => mockTrx.transaction(...args);
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/estimate-conversion-agent', () => ({
  ...jest.requireActual('../services/estimate-conversion-agent'), processInboundSms: jest.fn(async () => 'drafted'),
}));
jest.mock('../services/sms-draft-spend', () => ({ takeCheck: jest.fn(async () => true), takeDraft: jest.fn(async () => true), finishCheck: jest.fn(), finishDraft: jest.fn() }));
jest.mock('../services/sms-person-check', () => ({ personCheck: jest.fn(async () => 'no') }));

const { randomUUID } = require('node:crypto');
const agent = require('../services/estimate-conversion-agent');
const { personCheck } = require('../services/sms-person-check');
const drafter = require('../services/sms-shadow-drafter');
const { suggestWhenSettled, practiceWhenSettled, QUIET_MS } = require('../services/sms-settled-texts');
const { agentDecisionSendBlockReason } = require('../services/agent-decision-send-checks');

jest.setTimeout(15000);

postgres('the suggested reply waits for the customer to finish', () => {
  const PHONE = '+19415550177';
  const LINE = '+19415550000';
  let database;
  let customer;
  let release;
  let start;

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    if (!['localhost', '127.0.0.1'].includes(new URL(connection).hostname)) throw new Error('Use disposable CI or a private local QA database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    mockTrx = await database.transaction();
    [customer] = await mockTrx('customers').insert({ first_name: 'Testa', last_name: 'Waiter', phone: PHONE }).returning('*');
    agent.processInboundSms.mockClear();
    personCheck.mockClear();
    start = Date.now() - 10 * 60 * 1000;
    release = [];
    const real = global.setTimeout;
    jest.spyOn(global, 'setTimeout').mockImplementation((fn, ms, ...rest) => {
      if (ms !== QUIET_MS) return real(fn, ms, ...rest);
      release.push(fn);
      return {};
    });
  });
  afterEach(async () => { jest.restoreAllMocks(); await mockTrx.rollback(); });
  afterAll(async () => { await database.destroy(); });

  async function sms(seconds, body, fields = {}) {
    const id = randomUUID();
    await mockTrx('sms_log').insert({
      id, customer_id: customer.id, direction: 'inbound', from_phone: PHONE, to_phone: LINE, message_type: 'manual', status: 'received',
      message_body: body, created_at: new Date(start + seconds * 1000), ...fields,
    });
    return id;
  }
  const ours = (seconds, body, fields = {}) => sms(seconds, body, { direction: 'outbound', from_phone: LINE, to_phone: PHONE, status: 'delivered', ...fields });
  const wait = (smsLogId, body, more = {}) => suggestWhenSettled({ customer, from: PHONE, to: LINE, body, smsLogId, sourceMessageId: smsLogId, ...more });
  async function settle(...runs) {
    while (release.length < runs.length) await new Promise((r) => { setImmediate(r); });
    release.splice(0).forEach((fn) => fn());
    return Promise.all(runs);
  }
  const drafted = () => agent.processInboundSms.mock.calls.map(([args]) => args);

  test('three texts in a row get one draft, for all of them, on the last one', async () => {
    const a = await sms(0, 'My kitchen');
    const b = await sms(40, 'has ants again.');
    const c = await sms(110, 'Can you come Friday?');
    await settle(wait(a, 'My kitchen'), wait(b, 'has ants again.'), wait(c, 'Can you come Friday?'));
    expect(drafted()).toEqual([expect.objectContaining({ body: 'My kitchen has ants again. Can you come Friday?', smsLogId: c, sourceMessageId: c, joinedIds: [a, b] })]);
  });

  test('nothing is drafted before the customer has been quiet', async () => {
    const a = await sms(0, 'Can you come Friday?');
    const run = wait(a, 'Can you come Friday?');
    while (!release.length) await new Promise((r) => { setImmediate(r); });
    expect(drafted()).toEqual([]);
    await settle(run);
    expect(drafted()).toHaveLength(1);
  });

  test('a text from longer ago, or from before our own message, is not joined', async () => {
    await sms(0, 'Old thought');
    await sms(200, 'Is it safe for the dog?');
    await ours(210, 'Yes, once it is dry.');
    const c = await sms(230, 'Can you come Friday?');
    await settle(wait(c, 'Can you come Friday?'));
    expect(drafted()).toEqual([expect.objectContaining({ body: 'Can you come Friday?', joinedIds: [] })]);
  });

  test('a person who answered during the wait, or whose reply is going out, leaves nothing to draft', async () => {
    const a = await sms(0, 'Can you come Friday?');
    await ours(30, 'Yes, 9 AM.');
    await settle(wait(a, 'Can you come Friday?'));
    await mockTrx('sms_log').where({ direction: 'outbound' }).update({ status: 'sending' });
    await settle(wait(a, 'Can you come Friday?'));
    expect(drafted()).toEqual([]);
  });

  test('a heart or an automatic text during the wait does not cost the question its answer', async () => {
    const a = await sms(0, 'Can you come Friday?');
    await sms(20, 'Loved “See you soon”');
    await ours(40, 'Your invoice is ready.', { message_type: 'invoice' });
    await settle(wait(a, 'Can you come Friday?'));
    expect(drafted()).toEqual([expect.objectContaining({ body: 'Can you come Friday?' })]);
  });

  test('another customer texting at the same moment is never joined', async () => {
    const a = await sms(0, 'Can you come Friday?');
    await sms(20, 'My code is 4411', { from_phone: '+19415550178' });
    await settle(wait(a, 'Can you come Friday?'));
    expect(drafted()).toEqual([expect.objectContaining({ body: 'Can you come Friday?', joinedIds: [] })]);
  });

  test('an unknown sender does not wait', async () => {
    const a = await sms(0, 'Do you do termites?', { customer_id: null });
    await expect(wait(a, 'Do you do termites?', { customer: null })).resolves.toBe('drafted');
    expect(release).toEqual([]);
  });

  test('a new text takes the older suggestion off the screen, and no other conversation\'s', async () => {
    const card = async (smsLogId, workflow = 'customer_sms_triage') => {
      const id = randomUUID();
      await mockTrx('agent_decisions').insert({
        id, workflow, agent_name: 'test', decision_version: 'v1', status: 'pending_review', customer_id: customer.id,
        sms_log_id: smsLogId, suggested_message: 'Friday works.', idempotency_key: id,
      });
      return id;
    };
    const old = await card(await sms(0, 'Can you come Friday?'));
    const houseVoice = await card(await sms(5, 'Is it safe for pets?'), 'sms_house_voice_suggest');
    const spouse = await card(await sms(10, 'Is it safe?', { from_phone: '+19415550178' }));
    const b = await sms(300, 'Actually Monday');
    const run = wait(b, 'Actually Monday');
    while (!release.length) await new Promise((r) => { setImmediate(r); });
    const status = async (id) => (await mockTrx('agent_decisions').where({ id }).first('status')).status;
    await expect(Promise.all([status(old), status(houseVoice), status(spouse)])).resolves.toEqual(['superseded', 'superseded', 'pending_review']);
    await settle(run);
  });

  test('the practice drafter, which can also show a card, waits for the same joined text', async () => {
    const draft = jest.spyOn(drafter, 'draftShadowReply').mockResolvedValue(null);
    const a = await sms(0, 'My kitchen has ants', { metadata: JSON.stringify({ media: [{ url: 'x' }] }) });
    const b = await sms(40, 'Can you come Friday?', { metadata: JSON.stringify({ media: [] }) });
    const practice = (smsLogId, body) => practiceWhenSettled({ customer, from: PHONE, body, smsLogId, hasMedia: false });
    await settle(practice(a, 'My kitchen has ants'), practice(b, 'Can you come Friday?'));
    expect(draft.mock.calls).toEqual([[expect.objectContaining({
      inboundMessage: 'My kitchen has ants Can you come Friday?', smsLogId: b, joinedIds: [a], schedulingIntent: true, hasMedia: true, source: 'live_webhook',
    })]]);
  });

  describe('the person check reads the texts together', () => {
    const admit = (smsLogId, body, joinedIds) => agent._test.admitDraft({ customer, smsLogId, body, joinedIds });
    const verdict = async (id) => (await mockTrx('sms_log').where({ id }).first('person_check')).person_check;

    test('a complaint split over two texts is held', async () => {
      const a = await sms(0, 'My dog');
      const b = await sms(20, 'is throwing up');
      await expect(admit(b, 'My dog is throwing up', [a])).resolves.toBe(false);
    });

    test('one check covers them all, and its answer is kept on each', async () => {
      const a = await sms(0, 'Forget it');
      const b = await sms(20, 'on Friday');
      personCheck.mockResolvedValueOnce('yes');
      await expect(admit(b, 'Forget it on Friday', [a])).resolves.toBe(false);
      expect(personCheck.mock.calls).toEqual([['Forget it on Friday', []]]);
      await expect(Promise.all([verdict(a), verdict(b)])).resolves.toEqual(['yes', 'yes']);
    });

    test('a joined text already known to need a person holds the reply', async () => {
      const a = await sms(0, 'Hmm', { person_check: 'yes' });
      const b = await sms(20, 'Can you come Friday?');
      await expect(admit(b, 'Hmm Can you come Friday?', [a])).resolves.toBe(false);
      expect(personCheck).not.toHaveBeenCalled();
    });
  });
});

test('the send checks read every text a joined draft answers', async () => {
  const amounts = jest.spyOn(require('../services/sms-amount-recheck'), 'outgoingAmountsStale').mockResolvedValue({ stale: true, reason: 'stop here' });
  const all = 'I already paid. Can you come Friday?';
  const last = 'Can you come Friday?';
  const readBy = async (prompt_version, input_snapshot, outgoingBody) => {
    amounts.mockClear();
    await agentDecisionSendBlockReason({ decision: { customer_id: 'c1', prompt_version, inbound_message: last, suggested_message: outgoingBody, input_snapshot }, outgoingBody });
    return amounts.mock.calls[0][0].inboundMessage;
  };
  await expect(readBy('house_voice_v12', { sms: { body: all } }, 'Yes.')).resolves.toBe(all);
  await expect(readBy('house_voice_v8', {}, 'You can pay by Zelle.')).resolves.toBe(last); // an older card, saved without the words
});
