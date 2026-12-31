/**
 * What a customer reads after a cancellation: the finished text and the finished email, on the live templates (owner
 * 2026-12-30). Live Postgres, the real plan readers; only the send itself is a stand-in.
 */
const mockSend = jest.fn();
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: (...a) => mockSend(...a) }));
const mockEmail = jest.fn();
jest.mock('../services/email-template-library', () => ({ ...jest.requireActual('../services/email-template-library'), sendTemplate: (...a) => mockEmail(...a) }));

const { etDateString, addETDays } = require('../utils/datetime-et');
const { countSegments, detectEncoding } = require('../services/messaging/segment-counter');
const { loadTemplateByKey, renderTemplate } = jest.requireActual('../services/email-template-library');
const { lintComms } = require('../services/comms-lint');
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
  // The email exactly as the customer gets it: the live template filled with what the sender passed.
  const finishedEmail = async () => {
    const { template, activeVersion } = await loadTemplateByKey('account.cancellation_received');
    const { payload } = mockEmail.mock.calls[0][0];
    const { text, previewText } = renderTemplate({ template, version: activeVersion, payload: { first_name: 'Pat', company_phone: '(941) 297-5749', ...payload } });
    return { email: text, preview: previewText };
  };
  const confirm = async (c, result = { scope: ['lawn_care'], remaining: ['pest_control'], tierAfter: 'Bronze' }, more = {}) => {
    await sendCancellationConfirmations({ customer: c, request: { id: require('node:crypto').randomUUID(), created_at: new Date() }, result, processed: true, ...more });
    const text = mockSend.mock.calls[0][0].body;
    const { email, preview } = await finishedEmail();
    // Every message passes the texting and email wording rules.
    expect(lintComms(text).failures).toEqual([]);
    expect(lintComms(email, { channel: 'email' }).failures).toEqual([]);
    expect(email).not.toMatch(/follow up|undefined|\{\{/);
    return { text, email, preview };
  };
  const PRICED = 'Your Pest Control service continues at $90 per application, starting with your next visit.';

  test('billed per application: the text and the email name the price', async () => {
    const c = await customer({ billing_mode: 'per_application' });
    const root = await visit(c, 10, 90);
    await visit(c, 100, 90, { ...PEST, recurring_parent_id: root.id });
    const { text, email } = await confirm(c);
    expect(text).toContain(`${PRICED} Completed visits are still payable.`);
    expect(text).not.toContain('as before');
    expect(email).toMatch(/Your Lawn Care service is cancelled as of \w+ \d+, \d{4}\. /);
    expect(email).toContain(`${PRICED}\n\nCompleted visits are still payable.\n\nQuestions, or did not make this request?`);
  });

  test('two services kept: both prices are named', async () => {
    const c = await customer({ billing_mode: 'per_application' });
    await visit(c, 10, 90);
    await visit(c, 12, 60, MOSQUITO);
    const line = 'Your Pest Control service continues at $90 per application and Mosquito at $60, starting with your next visit.';
    const { text, email } = await confirm(c);
    expect(text).toContain(line);
    expect(email).toContain(line);
  });

  test('two services kept and one has no single price: both are named without one', async () => {
    const c = await customer({ billing_mode: 'per_application' });
    await visit(c, 10, 90);
    await visit(c, 12, null, MOSQUITO);
    const { text, email } = await confirm(c);
    expect(text).toContain('Your Pest Control and Mosquito services continue. Completed');
    expect(text + email).not.toContain('$');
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
    ['a visit already paid for', async (c) => { await visit(c, 10, 90, { ...PEST, prepaid_amount: 90 }); }],
  ])('%s: the service continues, with no price named', async (_, arrange) => {
    const c = await customer({ billing_mode: 'per_application' });
    await arrange(c);
    const { text, email } = await confirm(c);
    expect(text).toContain('Your Pest Control service continues. Completed visits are still payable.');
    expect(email).toContain('Your Pest Control service continues.');
    expect(text + email).not.toContain('$');
  });

  test('a billing type whose prices a tier change does not move names no price', async () => {
    const c = await customer({ billing_mode: 'per_visit' });
    await visit(c, 10, 90);
    expect((await confirm(c)).text).toContain('Your Pest Control service continues. Completed');
  });

  const FEE = 'A visit already inside its late-cancellation window keeps its scheduled-visit fee.';
  test.each([
    ['whole plan', {}, {}, /Your Waves plan is cancelled as of \w+ \d+, \d{4}\. Upcoming visits are off the calendar and autopay is off\./, `Completed visits are still payable. ${FEE}`],
    ['whole plan, fee waived', { lateFeeWaived: true }, {}, /Your Waves plan is cancelled as of/, 'Completed visits are still payable. Our office waived the scheduled-visit fee.'],
    ['paid visits still to come', {}, { keptThrough: true, effectiveAt: '2027-03-15T16:00:00Z' },
      /Your Waves plan is cancelled and won't renew\. Paid visits stay on the calendar through March 15, 2027\. After that, nothing new is scheduled or charged\./, 'Completed visits are still payable.'],
    ['office finishes by hand', {}, { processed: false }, /We got your cancellation request\. A team member will confirm what has stopped within 1 business day\./, null],
  ])('%s: the email leads with what happened', async (_, result, more, news, owed) => {
    const c = await customer({ billing_mode: 'per_application' });
    const { email, preview } = await confirm(c, result, more);
    expect(email).toMatch(news);
    expect(preview).toMatch(news);
    if (owed) expect(email).toContain(`\n\n${owed}\n\n`);
    else expect(email).not.toContain('payable');
  });
});

test.each([
  'Your Tree & Shrub service continues at $1112.50 per application, starting with your next visit.',
  'Your Tree & Shrub service continues at $112.50 per application and Termite Bait at $112.50, starting with your next visit.',
  'Your Pest Control, Tree & Shrub, Mosquito, and Termite Bait services continue.',
])('the text stays within two segments: %s', (line) => {
  const text = CANCELLATION_PRICE_BODY.replace('{first_name}', 'Christopher-Alexander').replace('{service}', 'Lawn Care')
    .replace('{effective_date}', 'September 30, 2026').replace('{continuing_line}', line);
  expect(detectEncoding(text).encoding).toBe('GSM_7');
  expect(countSegments(text).segmentCount).toBeLessThanOrEqual(2);
});
