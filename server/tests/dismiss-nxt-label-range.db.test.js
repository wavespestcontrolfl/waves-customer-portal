const SKIP = !process.env.DATABASE_URL;
const migration = require('../models/migrations/20261226190000_dismiss_nxt_and_speedzone_label_range');
const { calculatorUses } = require('../config/label-rate-steps');

(SKIP ? describe.skip : describe)('the label ranges of Dismiss NXT and SpeedZone Southern', () => {
  let knex;
  beforeAll(() => { knex = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL }); });
  afterAll(() => knex.destroy());

  test('moves only the old value, and holds every rate the calculator offers', async () => {
    const trx = await knex.transaction();
    try {
      const read = (name) => trx('products_catalog').where({ name }).first('min_label_rate_per_1000 as min', 'max_label_rate_per_1000 as max');
      await trx('products_catalog').where({ name: 'Dismiss NXT' }).update({ max_label_rate_per_1000: 0.275 });
      await trx('products_catalog').where({ name: 'SpeedZone Southern' }).update({ min_label_rate_per_1000: 0.75 });
      await migration.up(trx);
      for (const name of ['Dismiss NXT', 'SpeedZone Southern']) {
        const { min, max } = await read(name);
        for (const { steps, rateMax } of calculatorUses(name, []).filter((use) => use.steps)) {
          expect(steps[0].rate).toBeGreaterThanOrEqual(Number(min));
          expect(rateMax).toBeLessThanOrEqual(Number(max));
        }
      }
      await trx('products_catalog').where({ name: 'Dismiss NXT' }).update({ max_label_rate_per_1000: 0.3 });
      await migration.up(trx);
      expect(Number((await read('Dismiss NXT')).max)).toBe(0.3);
    } finally { await trx.rollback(); }
  });
});
