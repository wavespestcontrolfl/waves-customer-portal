// Real migrated PostgreSQL, synthetic records deleted afterwards: a payer the caller named without an invoice email is
// linked by name and phone together, never by a guess (owner 2026-12-29).
process.env.GATE_CALL_PAYER_LINKING = 'true';
process.env.GATE_CALL_SECONDARY_CONTACT = 'true';
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const CALLER = { firstName: 'Synthetic', lastName: 'Tenant', phones: ['+19415550123'], emails: ['tenant@example.invalid'], customer: { first_name: 'Synthetic', last_name: 'Tenant', phone: '+19415550123' } };
const MANAGER = { first_name: 'Qzmanager', last_name: 'Homes', phone: '+19415550188', is_billing_party: true };

postgres('a payer named on a call without an email', () => {
  let db;
  const { resolveCallBillingPayer } = SKIP ? {} : require('../services/call-recording-processor')._test;
  const saved = () => db('payers').where('display_name', 'ilike', 'qz%').orderBy('id');
  const link = (contacts, caller = CALLER) => resolveCallBillingPayer(contacts, null, caller);

  beforeAll(() => {
    if (!['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('Use a disposable local or CI database');
    db = require('../models/db');
  });
  afterEach(() => db('payers').where('display_name', 'ilike', 'qz%').del());
  afterAll(() => db.destroy());

  test('is saved once with no email, and the same call read again finds it', async () => {
    const id = await link([MANAGER]);
    expect(await saved()).toMatchObject([{ id, display_name: 'Qzmanager Homes', ap_phone: '+19415550188', ap_email: null, active: true }]);
    expect(await Promise.all([link([MANAGER]), link([MANAGER])])).toEqual([id, id]);
    expect(await saved()).toHaveLength(1);
  });

  test('one person heard twice is saved under the fuller name', async () => {
    await link([{ ...MANAGER, last_name: null }, MANAGER]);
    expect(await saved()).toMatchObject([{ display_name: 'Qzmanager Homes' }]);
  });

  test('finds a payer already on file however its phone was typed', async () => {
    const [onFile] = await db('payers').insert({ display_name: 'qzmanager homes', ap_phone: '(941) 555-0188', ap_email: 'ap@example.invalid' }).returning('*');
    expect(await link([MANAGER])).toBe(onFile.id);
  });

  test.each([
    ['only a name', [{ ...MANAGER, phone: null }]],
    ['two different people', [MANAGER, { ...MANAGER, first_name: 'Qzother', phone: '+19415550177' }]],
    ['two people on one phone', [MANAGER, { ...MANAGER, first_name: 'Qzother' }]],
    ['a first name that fits two people', [{ ...MANAGER, last_name: null }, MANAGER, { ...MANAGER, last_name: 'Smith' }]],
    ['two people, one unnamed', [MANAGER, { is_billing_party: true, phone: '+19415550177' }]],
    ['the caller', [{ ...MANAGER, phone: '+19415550123' }]],
    ['the caller by name', [{ ...MANAGER, first_name: 'Synthetic', last_name: 'Tenant' }]],
    ['somebody who is not paying', [{ ...MANAGER, is_billing_party: false }]],
  ])('links and saves nobody: %s', async (_, contacts) => {
    expect(await link(contacts)).toBeNull();
    expect(await saved()).toHaveLength(0);
  });

  test('leaves a switched-off payer off', async () => {
    await db('payers').insert({ display_name: 'Qzmanager Homes', ap_phone: '+19415550188', active: false });
    expect(await link([MANAGER])).toBeNull();
    expect(await saved()).toHaveLength(1);
  });
});
