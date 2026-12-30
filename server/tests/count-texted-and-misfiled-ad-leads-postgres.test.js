// Real PostgreSQL, rolled back. All names and numbers are made up.
const { randomUUID } = require('node:crypto');
const migration = require('../models/migrations/20261230020000_count_texted_and_misfiled_ad_leads');
const numbers = require('../config/twilio-numbers');

const SKIP = !process.env.DATABASE_URL;
const LEAD = '28be8979-8a10-40ac-8d73-1c63fa89e530';
(SKIP ? describe.skip : describe)('the ad leads the report missed', () => {
  let knex;
  let trx;
  beforeAll(() => { knex = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  beforeEach(async () => { trx = await knex.transaction(); });
  afterEach(() => trx.rollback());
  afterAll(() => knex.destroy());

  const source = (type, line) => trx('lead_sources').where({ source_type: type }).modify((q) => line && q.where('twilio_phone_number', 'like', `%${line.slice(-10)}`)).first();
  const adRow = (id) => trx('ad_service_attribution').where({ lead_id: id });
  const lead = async (fields) => (await trx('leads').insert({ first_name: 'Sam', last_name: 'Example', phone: '+12395550177', status: 'new', ...fields }).returning('id'))[0].id;
  const PAID_LINE = numbers.paidTracking.googleAdsPest.number;

  test('texts to an ad number get one row at their own day and stage; other texts and calls get none', async () => {
    const google = await source('google_ads', PAID_LINE);
    const texted = await lead({ lead_type: 'inbound_sms', lead_source_id: google.id, status: 'contacted', first_contact_at: '2026-12-28T00:15:00Z', service_interest: 'Termite Inspection' });
    const office = await lead({ lead_type: 'inbound_sms', lead_source_id: (await source('main_site')).id });
    const called = await lead({ lead_type: 'inbound_call', lead_source_id: google.id });
    await migration.up(trx);
    await migration.up(trx);
    expect(await adRow(texted)).toMatchObject([{ lead_source: 'google_ads', is_paid: true, funnel_stage: 'contacted', lead_source_detail: google.name }]);
    expect((await trx.raw('select lead_date::text as d from ad_service_attribution where lead_id = ?', [texted])).rows[0].d).toBe('2026-12-27');
    expect([...await adRow(office), ...await adRow(called)]).toEqual([]);
  });

  const misfiled = async (toPhone) => {
    const [{ id: customer }] = await trx('customers').insert({ first_name: 'Sam', last_name: 'Example', phone: '+12395550177', lead_source: 'referral', lead_source_detail: 'Referred by neighbor' }).returning('id');
    const sid = `CA${randomUUID().replace(/-/g, '')}`;
    await trx('call_log').insert({ twilio_call_sid: sid, direction: 'inbound', from_phone: '+12395550177', to_phone: toPhone });
    await lead({ id: LEAD, customer_id: customer, lead_type: 'inbound_call', lead_source_id: (await source('referral')).id, twilio_call_sid: sid });
    await trx('ad_service_attribution').insert({ lead_id: LEAD, customer_id: customer, lead_date: '2026-12-26', lead_source: 'referral', funnel_stage: 'estimate_viewed', is_paid: false });
    await migration.up(trx);
    return { row: (await adRow(LEAD))[0], customer: await trx('customers').where({ id: customer }).first(), lead: await trx('leads').where({ id: LEAD }).first() };
  };

  test('the misfiled call is credited to the Google Ads number it dialed, at the stage it had', async () => {
    const google = await source('google_ads', PAID_LINE);
    const after = await misfiled(PAID_LINE);
    expect(after.row).toMatchObject({ lead_source: 'google_ads', is_paid: true, funnel_stage: 'estimate_viewed' });
    expect(after.customer).toMatchObject({ lead_source: 'google_ads', lead_source_detail: google.name });
    expect(after.lead.lead_source_id).toBe(google.id);
  });

  test('a call to any other number keeps its referral', async () => {
    const after = await misfiled(numbers.locations.parrish.number);
    expect(after.row).toMatchObject({ lead_source: 'referral', is_paid: false });
    expect(after.customer.lead_source).toBe('referral');
  });
});
