const SKIP = !process.env.DATABASE_URL;
const { up, WHERE, OLD_RATE, ACTION } = require('../models/migrations/20261226231100_arena_july_on_the_first_program');

(SKIP ? describe.skip : describe)('Arena on the first St. Augustine program', () => {
  let knex;
  beforeAll(() => { knex = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL }); });
  afterAll(() => knex.destroy());

  test('its July row moves to 6.2 g once, and a rate someone set is left', async () => {
    const trx = await knex.transaction();
    try {
      const row = () => trx('lawn_protocol_products as p').join('lawn_protocol_windows as w', 'p.lawn_protocol_window_id', 'w.id')
        .join('lawn_protocols as l', 'w.lawn_protocol_id', 'l.id').where(WHERE).first('p.id', 'p.rate_per_1000');
      const { id } = await row();
      const set = (rate) => trx('lawn_protocol_products').where({ id }).update({ rate_per_1000: rate });
      await trx('lawn_protocol_audit_log').where({ action: ACTION }).del();
      await set(OLD_RATE);
      await up(trx);
      await up(trx);
      expect((await row()).rate_per_1000).toBe('0.2203');
      const log = await trx('lawn_protocol_audit_log').where({ action: ACTION });
      expect(log.map((one) => one.before_snapshot)).toEqual([{ rate_per_1000: OLD_RATE }]);
      await set(0.25);
      await up(trx);
      expect((await row()).rate_per_1000).toBe('0.2500');
    } finally { await trx.rollback(); }
  });
});
