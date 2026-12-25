/**
 * What a merge may change on the kept customer when the duplicate is a record nobody ever touched (live Postgres, real
 * executeMerge). customers.autopay_enabled defaults to false, so an empty lead once switched a paying customer's Auto Pay
 * off. A real turn-off still wins. Made-up records, deleted after.
 */
const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;

jest.setTimeout(60000);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

maybeDescribe('merging in a duplicate nobody ever touched (live Postgres)', () => {
  let db;
  let dedupe;
  let serial = 0;
  const made = [];
  beforeAll(() => { db = require('../models/db'); dedupe = require('../services/customer-dedupe'); });
  afterAll(async () => {
    await db('customer_merge_journal').whereIn('winner_customer_id', made).del();
    await db('activity_log').whereIn('customer_id', made).del();
    await db('customers').whereIn('id', made).del();
    await db.destroy();
  });

  async function customer(phone, patch = {}, prefs = {}) {
    const [{ id }] = await db('customers').insert({ first_name: 'Synthetic', last_name: 'Fixture', phone, ...patch }).returning('id');
    made.push(id);
    await db('notification_prefs').insert({ customer_id: id, ...prefs }).onConflict('customer_id').merge();
    return id;
  }
  const card = (customerId, patch = {}) => db('payment_methods').insert({
    customer_id: customerId, processor: 'stripe', stripe_customer_id: `cus_fixture_${customerId.slice(0, 8)}`, stripe_payment_method_id: `pm_fixture_${customerId.slice(0, 8)}`,
    is_default: true, autopay_enabled: true, ...patch,
  });
  const phone = () => `+1555556${7000 + (serial += 1)}`;
  // A customer whose Auto Pay is on with a card, and a duplicate with every setting at its default.
  async function pair({ kept = {}, keptPrefs = {}, copy = {}, copyPrefs = {} } = {}) {
    const number = phone();
    const winnerId = await customer(number, { autopay_enabled: true, ...kept }, keptPrefs);
    await db('customers').where({ id: winnerId }).update({ stripe_customer_id: `cus_fixture_${winnerId.slice(0, 8)}` });
    await card(winnerId);
    return { winnerId, loserId: await customer(number, copy, copyPrefs) };
  }
  const merge = (ids) => dedupe.executeMerge({ ...ids, performedBy: 'fixture' });
  const customerRow = (id) => db('customers').where({ id }).first();
  const prefsRow = (customerId) => db('notification_prefs').where({ customer_id: customerId }).first();

  test.each([
    ['nothing on record', () => {}],
    ['only the rows the daily billing run writes for anyone it passes over', (id) => db('autopay_log').insert([
      { customer_id: id, event_type: 'skipped_disabled' }, { customer_id: id, event_type: 'skipped_billing_mode' }])],
    ['only a declined manual charge and a new billing day', (id) => db('autopay_log').insert([
      { customer_id: id, event_type: 'charge_failed' }, { customer_id: id, event_type: 'billing_day_changed' }])],
  ])('Auto Pay stays on when the duplicate has %s, and the preview says so', async (_name, act) => {
    const ids = await pair();
    await act(ids.loserId);
    expect(await customerRow(ids.loserId)).toMatchObject({ autopay_enabled: false });
    const preview = await dedupe.describeMergeEffects(db, await customerRow(ids.winnerId), await customerRow(ids.loserId));
    expect(preview.financial_effects.autopay_restrictions_inherited).toEqual({});
    const result = await merge(ids);
    expect(await customerRow(ids.winnerId)).toMatchObject({ autopay_enabled: true });
    expect(result.repointed['customers.autopay_restrictions']).toBeUndefined();
  });

  test.each([
    ['turned Auto Pay off', (id) => db('autopay_log').insert({ customer_id: id, event_type: 'autopay_disabled' })],
    ['has a card with Auto Pay off', async (id, winnerId) => card(id, { is_default: false, autopay_enabled: false, stripe_customer_id: `cus_fixture_${winnerId.slice(0, 8)}` })],
  ])('a duplicate that %s turns it off on the kept customer', async (_name, act) => {
    const ids = await pair();
    await act(ids.loserId, ids.winnerId);
    const preview = await dedupe.describeMergeEffects(db, await customerRow(ids.winnerId), await customerRow(ids.loserId));
    expect(preview.financial_effects.autopay_restrictions_inherited).toEqual({ autopay_enabled: false });
    await merge(ids);
    expect(await customerRow(ids.winnerId)).toMatchObject({ autopay_enabled: false });
  });

  test('"use my credit" off on either record stays off: nothing records whether it was chosen', async () => {
    const ids = await pair({ kept: { auto_apply_account_credit: true } });
    await merge(ids);
    expect(await customerRow(ids.winnerId)).toMatchObject({ autopay_enabled: true, auto_apply_account_credit: false });
  });

  test('a merge never turns Auto Pay on', async () => {
    const ids = await pair({ kept: { autopay_enabled: false }, copy: { autopay_enabled: true } });
    await merge(ids);
    expect(await customerRow(ids.winnerId)).toMatchObject({ autopay_enabled: false });
  });

  test('the kept customer\'s own message choices survive; a real opt-out on the duplicate still wins', async () => {
    const ids = await pair({
      keptPrefs: {
        en_route_channel: 'sms', en_route_channel_explicit: true, service_complete_channel: 'both', service_complete_channel_explicit: true,
        billing_email: 'billing@example.invalid', service_report_notify_billing: true,
      },
      copyPrefs: {
        tech_arrived_channel: 'email', tech_arrived_channel_explicit: true, seasonal_tips: false,
        service_reminder_72h_channel: 'sms', service_reminder_72h_channel_explicit: true, // the other person's Text choice stays theirs
      },
    });
    await merge(ids);
    expect(await prefsRow(ids.winnerId)).toMatchObject({
      en_route_channel: 'sms', en_route_channel_explicit: true, service_complete_channel: 'both', service_complete_channel_explicit: true,
      service_report_notify_billing: true, tech_arrived_channel: 'email', tech_arrived_channel_explicit: true, seasonal_tips: false,
      service_reminder_72h_channel: 'sms', service_reminder_72h_channel_explicit: false,
    });
  });

  test('reports to a billing contact stay off when the duplicate had a billing contact and it was off', async () => {
    const ids = await pair({ keptPrefs: { service_report_notify_billing: true }, copyPrefs: { billing_email: 'billing@example.invalid' } });
    await merge(ids);
    expect(await prefsRow(ids.winnerId)).toMatchObject({ service_report_notify_billing: false });
  });
});
