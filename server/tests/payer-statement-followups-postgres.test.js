/**
 * Statement reminders whose email fails, on real PostgreSQL with the real email library: it decides whether a failed
 * request may be sent again. Only the provider request is replaced. The tests count provider requests, since each one
 * can be an email to an outside company.
 *
 * Skips without DATABASE_URL; runs in CI against the migrated database. Every row is synthetic and removed afterwards.
 */
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

jest.setTimeout(60000);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../models/marker-db', () => () => require('../models/db')); // one pool, closed below
const mockSendOne = jest.fn();
jest.mock('../services/sendgrid-mail', () => ({
  ...jest.requireActual('../services/sendgrid-mail'), isConfigured: () => true, sendOne: (...a) => mockSendOne(...a),
}));
process.env.GATE_PAYER_STATEMENTS = 'true'; // read once, when feature-gates loads; each test file has its own process.env

const { randomUUID } = require('node:crypto');
const db = require('../models/db');
const Followups = require('../services/payer-statement-followups');

const rejected = (status) => Object.assign(new Error(`SendGrid ${status}`), { status });

describeDb('statement reminders whose email fails', () => {
  let payerId;
  let statementId;
  const sequence = () => db('payer_statement_followups').where({ statement_id: statementId }).first();
  const emails = () => db('email_messages').whereRaw('idempotency_key LIKE ?', [`payer_statement_followup:${statementId}:%`]).orderBy('created_at');
  const step = (index = 0) => Followups.fireStep(statementId, index);

  beforeEach(async () => {
    mockSendOne.mockReset();
    mockSendOne.mockImplementation(async () => ({ messageId: randomUUID() }));
    const [payer] = await db('payers').insert({ display_name: 'QA Builders', company_name: 'QA Builders', ap_email: `ap-${randomUUID()}@example.invalid`, payment_terms: 'net30', active: true }).returning('id');
    payerId = payer.id;
    const [row] = await db('payer_statements').insert({
      payer_id: payerId, period_start: '2020-05-01', period_end: '2020-05-28', due_date: '2020-06-27', status: 'sent', terms_snapshot: 'net30',
      total: 321, subtotal: 321, invoice_count: 1, token: randomUUID(),
    }).returning('id');
    statementId = row.id;
  });
  afterEach(async () => {
    const ids = (await emails()).map((row) => row.id);
    await db('email_message_events').whereIn('email_message_id', ids).del();
    await db('email_messages').whereIn('id', ids).del();
    await db('payer_statement_followups').where({ statement_id: statementId }).del();
    await db('payer_statements').where({ id: statementId }).del();
    await db('payers').where({ id: payerId }).del();
  });
  afterAll(() => db.destroy());

  test('an outage: nothing more that run, then the next run sends it once', async () => {
    mockSendOne.mockRejectedValueOnce(rejected(503));
    await step();
    expect(mockSendOne).toHaveBeenCalledTimes(1);
    expect(await sequence()).toMatchObject({ status: 'active', step_index: 0, failed_attempts: 1 });

    expect(await step()).toMatchObject({ fired: true });
    expect(mockSendOne).toHaveBeenCalledTimes(2);
    expect(await sequence()).toMatchObject({ status: 'active', step_index: 1, failed_attempts: 0, touches_sent: 1 });
  });

  test('an outage after which the provider reports the email delivered: it is not sent again', async () => {
    mockSendOne.mockRejectedValueOnce(rejected(503));
    await step();
    await db('email_messages').where({ id: (await emails())[0].id }).update({ status: 'delivered' });
    await step();
    expect(mockSendOne).toHaveBeenCalledTimes(1);
    expect(await sequence()).toMatchObject({ status: 'active', step_index: 1, touches_sent: 0 });
  });

  test('a refused request is tried on three runs in all, then the reminders pause with the reason', async () => {
    mockSendOne.mockRejectedValue(rejected(400));
    for (let run = 0; run < 5; run += 1) await step();
    expect(mockSendOne).toHaveBeenCalledTimes(3);
    expect(await sequence()).toMatchObject({ status: 'paused', paused_reason: 'SendGrid 400', step_index: 0 });
  });

  test('after an outage of three runs the office resumes and the reminder still goes out', async () => {
    mockSendOne.mockRejectedValue(rejected(503));
    for (let run = 0; run < 5; run += 1) await step();
    expect(mockSendOne).toHaveBeenCalledTimes(3);
    expect((await sequence()).status).toBe('paused');
    mockSendOne.mockImplementation(async () => ({ messageId: randomUUID() }));
    await Followups.resumeSequence(statementId);
    await step();
    expect(mockSendOne).toHaveBeenCalledTimes(4);
    expect(await sequence()).toMatchObject({ status: 'active', step_index: 1 });
  });

  test('an outage, then a blocked address on the second try: "Send now" reaches the office once the block is cleared', async () => {
    mockSendOne.mockRejectedValueOnce(rejected(503));
    await step();
    const { ap_email: email } = await db('payers').where({ id: payerId }).first();
    await db('email_suppressions').insert({ email, suppression_type: 'bounce', status: 'active' });
    try {
      await step();
    } finally {
      await db('email_suppressions').where({ email }).del();
    }
    expect(mockSendOne).toHaveBeenCalledTimes(1);
    expect((await sequence()).status).toBe('paused');

    await Followups.resumeSequence(statementId);
    expect(await Followups.fireStep(statementId, 0, { forceRetry: true })).toMatchObject({ fired: true });
    expect(mockSendOne).toHaveBeenCalledTimes(2);
    expect(await sequence()).toMatchObject({ status: 'active', step_index: 1 });
  });

  test('"Send now" during an outage does not use up the next "Send now"', async () => {
    const sendNow = () => Followups.fireStep(statementId, 0, { forceRetry: true });
    mockSendOne.mockRejectedValueOnce(rejected(503));
    await sendNow();
    expect((await sequence()).status).toBe('paused');
    await Followups.resumeSequence(statementId);
    expect(await sendNow()).toMatchObject({ fired: true });
    expect(mockSendOne).toHaveBeenCalledTimes(2);
  });
});
