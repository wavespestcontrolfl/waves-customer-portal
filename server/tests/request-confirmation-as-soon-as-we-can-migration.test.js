/** 20261228140000: the portal-request confirmation text stops promising a time; an administrator's own words stay. */
const knex = require('knex');
const { up } = require('../models/migrations/20261228140000_request_confirmation_as_soon_as_we_can');

// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const pg = SKIP ? describe.skip : describe;
pg('the confirmation text migration', () => {
  let db;
  beforeAll(() => { db = knex({ client: 'pg', connection: process.env.DATABASE_URL }); });
  afterAll(() => db.destroy());

  test.each([
    ["Hi {first_name}, Waves got your {category} request. We'll review it within {response_time}, then follow up.",
      "Hi {first_name}, Waves got your {category} request. We'll reply as soon as we can."],
    ['Hey {first_name}! Quick note, we answer within {response_time}.', 'Hey {first_name}! Quick note, we answer as soon as we can.'],
    ['Got it, {first_name}. Talk soon.', 'Got it, {first_name}. Talk soon.'],
  ])('%s', async (before, after) => {
    const trx = await db.transaction();
    try {
      await trx('sms_templates').where({ template_key: 'service_request_confirmation' }).update({ body: before });
      await up(trx);
      expect((await trx('sms_templates').where({ template_key: 'service_request_confirmation' }).first('body')).body).toBe(after);
      await up(trx);
      expect((await trx('sms_templates').where({ template_key: 'service_request_confirmation' }).first('body')).body).toBe(after);
    } finally { await trx.rollback(); }
  });
});
