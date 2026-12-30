// What each paid Local Services lead cost and brought (services/ads/lsa-paid-leads.js, owner 2026-12-30), on the real tables.
// Invented rows only, rolled back. Self-skips without DATABASE_URL (a migrated local database; CI sets it).
jest.mock('../models/db', () => jest.fn());

const knexLib = require('knex');
const { randomUUID } = require('crypto');
const { loadPaidLeads } = require('../services/ads/lsa-paid-leads');

const SKIP = !process.env.DATABASE_URL;
const run = SKIP ? describe.skip : describe;
const NOW = new Date('2031-03-12T10:20:00Z');

run('paid Local Services leads on real tables', () => {
  let knex;
  beforeAll(() => {
    if (!['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('Use disposable CI or a private local QA database');
    knex = knexLib({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  afterAll(() => knex.destroy());

  test('cost, answer, booking speed, service, area and first sale of each paid lead', async () => {
    const trx = await knex.transaction();
    try {
      const add = async (table, row) => (await trx(table).insert(row).returning('id'))[0].id;
      await trx('ad_campaigns').where({ platform: 'google_lsa' }).del();
      const campaign = await add('ad_campaigns', { campaign_name: 'Test LSA', platform: 'google_lsa', campaign_type: 'google_lsa', metadata: JSON.stringify({ lsa_customer_id: '7636809139' }) });
      await trx('job_health').insert({ job_name: 'google-lsa-sync', last_success_at: NOW }).onConflict('job_name').merge();
      for (const [date, cost] of [['2031-03-10', 90], ['2031-03-11', 40]]) await trx('ad_performance_daily').insert({ campaign_id: campaign, date, cost });

      let n = 0;
      // One paid call at 10:00 AM Florida time, and what came of it.
      const paidLead = async (day, { answered = 'human', customer = null, visit = null, type = 'calls', charged = true, credit = null, customerId = null, matched = true } = {}) => {
        n += 1;
        const at = new Date(`${day}T14:0${n}:00Z`);
        const phone = `+1941555010${n}`;
        const id = customerId || (customer && await add('customers', { first_name: 'Test', last_name: `Person ${n}`, phone, zip: '34202', created_at: new Date(at.getTime() + 600000), ...customer }));
        const lead = id && await add('leads', { first_name: 'Test', phone, status: 'won', customer_id: id, created_at: at });
        const call = matched && await add('call_log', { direction: 'inbound', from_phone: phone, to_phone: '+19415550199', twilio_call_sid: `CA${randomUUID()}`, answered_by: answered, created_at: at });
        if (visit) await add('scheduled_services', { customer_id: id, status: 'confirmed', service_type: 'Quarterly Pest Control', scheduled_date: day, created_at: at, ...visit });
        await add('lsa_leads', { google_lead_id: randomUUID(), account_id: '7636809139', lead_type: type, charged, credit_state: credit, lead_created_at: at, call_log_id: call || null, lead_id: lead || null, service_id: 'ants' });
        return id;
      };
      const booked = await paidLead('2031-03-10', { customer: {}, visit: { scheduled_date: '2031-03-12', created_at: new Date('2031-03-10T17:01:00Z'), estimated_price: 175, is_recurring: true, service_address_zip: '34219-1234' } });
      await paidLead('2031-03-10', { answered: 'voicemail' });
      await paidLead('2031-03-10', { customerId: booked }); // the same new customer called again
      await paidLead('2031-03-11', { customer: { created_at: new Date('2030-01-01T00:00:00Z') }, visit: { estimated_price: 99 } }); // already a customer
      await paidLead('2031-03-11', { type: 'messages', matched: false });
      await paidLead('2031-03-11', { credit: 'CREDITED' });
      await paidLead('2031-03-11', { charged: false });
      await paidLead('2031-03-12'); // today is not over

      const result = await loadPaidLeads({ conn: trx, now: NOW, days: 7 });
      const row = (l) => [l.date, l.type, l.answered, l.cost, l.won, l.firstSale, l.hoursToBook, l.daysToVisit, l.line, l.area];
      expect(result.leads.map(row)).toEqual([
        ['2031-03-10', 'calls', true, 30, true, 175, 3, 2, 'general', 'north_river'],
        ['2031-03-10', 'calls', false, 30, false, 0, null, null, 'general', null],
        ['2031-03-10', 'calls', true, 30, false, 0, null, null, 'general', 'north_river'],
        ['2031-03-11', 'calls', true, 20, false, 0, null, null, 'general', 'ranch'],
        ['2031-03-11', 'messages', null, 20, false, 0, null, null, 'general', null],
      ]);
      expect(result.total).toEqual({ leads: 5, calls: 4, missed: 1, costed: 5, spend: 130, customers: 1, recurring: 1, firstSales: 175, hoursToBook: 3 });
      expect(result.byArea.map((a) => [a.area, a.leads, a.spend, a.customers])).toEqual([['north_river', 2, 60, 1], [null, 2, 50, 0], ['ranch', 1, 20, 0]]);

      // Before a sync ran after the day ended, that day's cost is not in: null, never $0.
      await trx('job_health').where({ job_name: 'google-lsa-sync' }).update({ last_success_at: new Date('2031-03-11T10:20:00Z') });
      const early = await loadPaidLeads({ conn: trx, now: NOW, days: 7 });
      expect([early.leads.at(-1).cost, early.total.costed, early.total.spend]).toEqual([null, 3, 90]);
      expect(JSON.stringify(result)).not.toMatch(new RegExp(`${booked}|Person|555`));
    } finally {
      await trx.rollback();
    }
  });
});
