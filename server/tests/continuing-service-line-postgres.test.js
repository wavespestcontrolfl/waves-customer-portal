/**
 * A customer drops one service and keeps another: the text and email name what the kept one costs now (owner
 * 2026-12-30). Live Postgres, the real plan readers; only the send itself is a stand-in.
 */
const mockSend = jest.fn();
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: (...a) => mockSend(...a) }));
const mockEmail = jest.fn();
jest.mock('../services/email-template-library', () => ({ ...jest.requireActual('../services/email-template-library'), sendTemplate: (...a) => mockEmail(...a) }));

const { etDateString, addETDays } = require('../utils/datetime-et');
const { countSegments, detectEncoding } = require('../services/messaging/segment-counter');
const { CANCELLATION_PRICE_BODY } = require('../models/migrations/20261230080000_cancel_confirm_price_sms');

jest.setTimeout(30000); // the first visit price loads the whole schedule route
const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;
const day = (offset) => etDateString(addETDays(new Date(), offset));
const PEST = { service_type: 'Quarterly Pest Control Service', is_recurring: true, recurring_ongoing: true, recurring_pattern: 'quarterly' };
const MOSQUITO = { ...PEST, service_type: 'Monthly Mosquito Control Service', recurring_pattern: 'monthly' };

// It writes customers and visits, so only a disposable database: CI's own, or this checkout's private test database.
function disposableDatabase(connection) {
  const url = new URL(connection);
  const localCi = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname === '/waves_test';
  const ownedQa = process.env.WAVES_LOCAL_DEV === '1'
    && url.pathname === `/waves_qa_${String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '')}`;
  return localCi || ownedQa;
}

maybeDescribe('what a one-service cancel says about the service kept', () => {
  let db;
  let sendCancellationConfirmations;
  const customers = [];
  beforeAll(() => {
    if (!disposableDatabase(process.env.DATABASE_URL)) throw new Error('Use disposable CI or this checkout\'s private QA database');
    db = require('../models/db');
    ({ sendCancellationConfirmations } = require('../services/cancellation-confirmations'));
  });
  beforeEach(() => {
    mockSend.mockReset().mockResolvedValue({ sent: true });
    mockEmail.mockReset().mockResolvedValue({ sent: true, message: { id: 'm' } });
  });
  afterAll(async () => {
    if (!db) return;
    await db('invoices').whereIn('customer_id', customers).del();
    await db('scheduled_services').whereIn('customer_id', customers).del();
    await db('customers').whereIn('id', customers).del();
    await db.destroy();
  });

  const customer = async (fields) => {
    const n = customers.length + 1;
    const [row] = await db('customers').insert({ first_name: 'Pat', last_name: `Kept ${n}`, phone: `+1555558${1000 + n}`,
      email: `kept-${n}-${Date.now()}@example.invalid`, active: true, pipeline_stage: 'active_customer', waveguard_tier: 'Bronze', ...fields }).returning('*');
    customers.push(row.id);
    return row;
  };
  const visit = async (c, offset, price, fields = PEST) => (await db('scheduled_services')
    .insert({ customer_id: c.id, scheduled_date: day(offset), status: 'confirmed', estimated_price: price, ...fields }).returning('*'))[0];
  const confirm = async (c, result = { scope: ['lawn_care'], remaining: ['pest_control'], tierAfter: 'Bronze' }) => {
    await sendCancellationConfirmations({ customer: c, request: { id: require('node:crypto').randomUUID(), created_at: new Date() }, result, processed: true });
    return { text: mockSend.mock.calls[0][0].body, email: mockEmail.mock.calls[0][0].payload.outcome_line };
  };
  const PRICED = 'Your Pest Control service continues at $90 per visit, starting with your next visit.';

  test('billed per visit: the text and the email name the price of each visit', async () => {
    const c = await customer({ billing_mode: 'per_application' });
    const root = await visit(c, 10, 90);
    await visit(c, 100, 90, { ...PEST, recurring_parent_id: root.id });
    const { text, email } = await confirm(c);
    expect(text).toContain(`${PRICED} Completed visits are still payable.`);
    expect(text).not.toContain('as before');
    expect(email).toContain(`${PRICED} It continues under WaveGuard Bronze, and AutoPay stays as it was for it.`);
  });

  test('billed monthly: the text names the monthly price', async () => {
    const c = await customer({ billing_mode: 'monthly_membership', monthly_rate: 50 });
    await db('customer_plan_rates').insert({ customer_id: c.id, family_key: 'pest_control', monthly_rate: 50 });
    await visit(c, 10, null);
    expect((await confirm(c)).text).toContain('Your Pest Control service continues at $50 per month. Completed');
  });

  test('a retry that no longer knows what was kept still names it and its price', async () => {
    const c = await customer({ billing_mode: 'per_application' });
    await visit(c, 10, 90);
    const { text, email } = await confirm(c, { scope: ['lawn_care'], remaining: [] });
    expect(text).toContain(PRICED);
    expect(email).toContain(PRICED);
  });

  test.each([
    ['visits at different prices', async (c) => { await visit(c, 10, 90); await visit(c, 100, 81); }],
    ['a next visit already invoiced at the old price', async (c) => {
      const v = await visit(c, 10, 90);
      await db('invoices').insert({ customer_id: c.id, scheduled_service_id: v.id, invoice_number: `T-${v.id.slice(0, 8)}`, token: v.id, status: 'sent', total: 90 });
    }],
    ['a series whose later visits are added at another price', async (c) => { await visit(c, 10, 90, { ...PEST, recurring_template_overrides: JSON.stringify({ anchored_split_per_visit: 81 }) }); }],
    ['no price on the visit', async (c) => { await visit(c, 10, null); }],
    ['a second service kept', async (c) => { await visit(c, 10, 90); await visit(c, 12, 60, MOSQUITO); }],
    ['a visit already paid for', async (c) => { await visit(c, 10, 90, { ...PEST, prepaid_amount: 90 }); }],
  ])('%s: no price is named and the message keeps its words', async (_, arrange) => {
    const c = await customer({ billing_mode: 'per_application' });
    await arrange(c);
    const { text, email } = await confirm(c);
    expect(text).toContain('Pest Control continue as before. Completed visits are still payable.');
    expect(email).toContain('Pest Control continues under WaveGuard Bronze, and AutoPay stays as it was for it.');
    expect(text + email).not.toContain('$');
  });

  test('a billing type whose prices a tier change does not move keeps the old words', async () => {
    const c = await customer({ billing_mode: 'per_visit' });
    await visit(c, 10, 90);
    expect((await confirm(c)).text).toContain('Pest Control continue as before.');
  });
});

test('the text stays within two segments with a long name, date and service', () => {
  const text = CANCELLATION_PRICE_BODY.replace('{first_name}', 'Christopher-Alexander').replace('{service}', 'Termite Bait')
    .replace('{effective_date}', 'September 30, 2026')
    .replace('{continuing_line}', 'Your Tree & Shrub service continues at $1,112.50 per visit, starting with your next visit.');
  expect(detectEncoding(text).encoding).toBe('GSM_7');
  expect(countSegments(text).segmentCount).toBeLessThanOrEqual(2);
});
