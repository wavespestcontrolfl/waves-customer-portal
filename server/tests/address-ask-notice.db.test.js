/**
 * The address-box loader on real PostgreSQL: which address it judges (a picked home, the text on an
 * estimate, else the only saved home) and what counts as the customer's own word for it. Synthetic data.
 */
const { randomUUID } = require('crypto');
const knexFactory = require('knex');

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

// CI's DB-gated step selects suites by this exact line (.github/workflows/tests.yml).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

postgres('loadAddressAskNotice (real queries)', () => {
  const { loadAddressAskNotice } = require('../services/address-ask-notice');
  let knex; let trx; let customerId; let callId; let homeId;
  const HOME = { address_line1: '418 Oak St', city: 'Bradenton', zip: '34205' };

  beforeAll(() => { knex = knexFactory({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  afterAll(async () => { await knex.destroy(); await require('../models/db').destroy(); });
  beforeEach(async () => {
    trx = await knex.transaction();
    [customerId, callId, homeId] = [randomUUID(), randomUUID(), randomUUID()];
    await trx('customers').insert({ id: customerId, first_name: 'Fixture', phone: '+19415550100', ...HOME, state: 'FL' });
    await trx('customer_properties').where({ customer_id: customerId }).del();
    await trx('customer_properties').insert({ id: homeId, customer_id: customerId, active: true, is_primary: true, ...HOME, state: 'FL', address_key: '418oakstreet34205' });
    await trx('call_log').insert({ id: callId, customer_id: customerId, ai_address_validation: JSON.stringify({ status: 'missing_component' }) });
  });
  afterEach(() => trx.rollback());

  const card = (street) => ({
    id: randomUUID(), call_log_id: callId, reason_code: 'address_unverified', created_at: new Date(),
    payload: { heard_address: { street_line_1: street } },
  });
  const load = (street, over = {}) => loadAddressAskNotice(trx, { customerId, cards: [card(street)], ...over });
  const visit = (over) => trx('scheduled_services').insert({
    id: randomUUID(), customer_id: customerId, scheduled_date: '2026-12-01', service_type: 'pest_control', status: 'completed', ...over,
  });
  const quote = (address, status = 'accepted') => trx('estimates').insert({ id: randomUUID(), customer_id: customerId, status, address });
  const form = (typed, channel = 'form') => trx('leads').insert({
    id: randomUUID(), customer_id: customerId, first_contact_channel: channel, address: '418 Oak St, Bradenton', extracted_data: JSON.stringify({ address: typed }),
  });

  test('nothing ties the customer to the heard address yet -> shows', async () => {
    expect(await load('418 Oak St')).toMatchObject({ kind: 'unconfirmed' });
    expect(await load(null)).toBeNull();
  });

  test.each([
    ['an accepted quote showing it', () => quote('418 Oak Street, Bradenton, FL 34205, USA')],
    ['a finished visit at it', () => visit({ service_address_line1: '418 Oak St', service_address_zip: '34205' })],
    ['a finished visit at the saved home', () => visit({ property_id: homeId })],
    ['a web form the customer typed', () => form({ raw: '418 oak street', line1: '418 Oak Street', line2: null, city: 'Bradenton', state: 'FL', zip: '34205' })],
    ['an older form kept as plain text', () => form('418 Oak St, Bradenton, FL 34205')],
  ])('%s hides the unproven address, and never a different one', async (_label, prove) => {
    await prove();
    expect(await load('418 Oak St')).toBeNull();
    expect(await load('412 Oak St')).toMatchObject({ kind: 'differs' });
  });

  test.each([
    ['an open quote', () => quote('418 Oak St, Bradenton, FL 34205', 'sent')],
    ['a quote for another house', () => quote('99 Elm St, Bradenton, FL 34205')],
    ['a visit that was not finished', () => visit({ status: 'confirmed', property_id: homeId })],
    ['a finished visit with no address of its own', () => visit({})],
    ['a form whose lead address staff changed later', () => form('99 Elm St, Bradenton, FL 34205')],
    ['a lead from a phone call', () => form('418 Oak St, Bradenton, FL 34205', 'call')],
  ])('%s is not proof', async (_label, add) => {
    await add();
    expect(await load('418 Oak St')).toMatchObject({ kind: 'unconfirmed' });
  });

  test('judges the picked home, else the text on the estimate, never another customer\'s home', async () => {
    const [rentalId, strangerId, strangerHome] = [randomUUID(), randomUUID(), randomUUID()];
    await trx('customer_properties').insert({ id: rentalId, customer_id: customerId, active: true, label: 'Rental', address_line1: '412 Oak St', city: 'Bradenton', zip: '34205', address_key: '412oakstreet34205' });
    await trx('customers').insert({ id: strangerId, first_name: 'Other', phone: '+19415550101' });
    await trx('customer_properties').insert({ id: strangerHome, customer_id: strangerId, active: true, address_line1: '412 Oak St', city: 'Bradenton', zip: '34205', address_key: '412oakstreet34205' });

    expect((await load('412 Oak St', { propertyId: homeId })).message).toContain('another home on this account: Rental');
    expect(await load('412 Oak St', { propertyId: rentalId })).toMatchObject({ kind: 'unconfirmed' });
    expect(await load('412 Oak St', { propertyId: strangerHome })).toMatchObject({ kind: 'differs' });
    expect(await load(null)).toMatchObject({ kind: 'which_home' });
    expect(await load(null, { propertyId: rentalId })).toBeNull();
    expect(await load(null, { serviceAddress: '77 New Rd, Venice, FL 34293' })).toBeNull();
    expect((await load('412 Oak St', { serviceAddress: '77 New Rd, Venice, FL 34293' })).message).toMatch(/^On this estimate: 77 New Rd/);
    expect((await load('412 Oak St', { propertyId: homeId })).message).toMatch(/^On file: 418 Oak St/);
    expect(await load(null, { serviceAddress: '' })).toMatchObject({ kind: 'incomplete' });
  });
});
