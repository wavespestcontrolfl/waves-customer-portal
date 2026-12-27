const SKIP = !process.env.DATABASE_URL;
const { up, NAME, WINDOWS, NEW } = require('../models/migrations/20261226190100_armada_large_patch_rate');
const { calculatorUses } = require('../config/label-rate-steps');

test('it is the owner\'s medium large patch rate', () => {
  const patch = calculatorUses(NAME, []).find(({ site }) => site === 'large_patch');
  expect(patch.defaultRate / 28.3495).toBeCloseTo(NEW.rate, 2);
  expect(NEW.rate * 2).toBeLessThanOrEqual(NEW.year);
});

(SKIP ? describe.skip : describe)('Armada at the large patch rate', () => {
  let knex;
  beforeAll(() => { knex = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL }); });
  afterAll(() => knex.destroy());

  // As before both corrections: a migrated database has already lost the February row.
  const withFebruary = async (trx) => {
    const { WINDOW, ACTION } = require('../models/migrations/20261226190200_armada_off_february');
    await trx('lawn_protocol_audit_log').where({ action: ACTION }).del();
    const fall = await trx('lawn_protocol_products as p').join('lawn_protocol_windows as w', 'w.id', 'p.lawn_protocol_window_id')
      .where({ 'p.product_name': NAME, 'w.window_key': WINDOWS[0] }).first('p.*', 'w.lawn_protocol_id');
    const window = await trx('lawn_protocol_windows').where({ window_key: WINDOW, lawn_protocol_id: fall.lawn_protocol_id }).first('id');
    await trx('lawn_protocol_products').where({ product_name: NAME, lawn_protocol_window_id: window.id }).del();
    const { id: _id, lawn_protocol_id: _protocol, ...row } = fall;
    await trx('lawn_protocol_products').insert({ ...row, lawn_protocol_window_id: window.id, gates: JSON.stringify({ frac: '7', trigger: 'sds_damage_jan' }) });
  };

  test('moves the two fall rows and the catalog, leaves February, and adds the yearly warning once', async () => {
    const trx = await knex.transaction();
    try {
      await withFebruary(trx);
      const { id } = await trx('products_catalog').where({ name: NAME }).first('id');
      await trx('products_catalog').where({ id }).update({ default_rate_per_1000: 0.3, min_label_rate_per_1000: 0.2 });
      await trx('lawn_protocol_products').where({ product_name: NAME }).update({ rate_per_1000: 0.3 });
      await trx('product_limits').where({ product_id: id }).del();
      await up(trx);
      await up(trx);
      const rows = await trx('lawn_protocol_products as p').join('lawn_protocol_windows as w', 'w.id', 'p.lawn_protocol_window_id')
        .where('p.product_name', NAME).select('w.window_key', 'p.rate_per_1000', trx.raw("p.gates->>'frac' as frac"));
      expect(rows.length).toBeGreaterThan(WINDOWS.length);
      for (const row of rows) expect(row).toMatchObject({ rate_per_1000: WINDOWS.includes(row.window_key) ? '1.3500' : '0.3000', frac: '3+11' });
      const catalog = await trx('products_catalog').where({ id }).first('default_rate_per_1000', 'min_label_rate_per_1000');
      expect(catalog).toEqual({ default_rate_per_1000: '1.3500', min_label_rate_per_1000: '0.6000' });
      expect(await trx('product_limits').where({ product_id: id }).select('limit_value', 'limit_unit', 'severity')).toEqual([{ limit_value: '3.3000', limit_unit: 'oz/1000sf/year', severity: 'warning' }]);
      await trx('products_catalog').where({ id }).update({ default_rate_per_1000: 1.2 });
      await up(trx);
      expect((await trx('products_catalog').where({ id }).first('default_rate_per_1000')).default_rate_per_1000).toBe('1.2000');
    } finally { await trx.rollback(); }
  });

  test('an everyday rate from the label check moves too, and any other is left and named in the log', async () => {
    const everyday = require('../models/migrations/20261226231000_armada_everyday_rate_from_label_check');
    const trx = await knex.transaction();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const after = async (rate) => {
        await trx('products_catalog').where({ name: NAME }).update({ default_rate_per_1000: rate });
        await everyday.up(trx);
        return (await trx('products_catalog').where({ name: NAME }).first('default_rate_per_1000')).default_rate_per_1000;
      };
      expect(await after(0.6)).toBe('1.3500');
      expect(await after(1.35)).toBe('1.3500');
      expect(warn).not.toHaveBeenCalled();
      expect(await after(1.2)).toBe('1.2000');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('left at 1.2000 oz'));
    } finally { warn.mockRestore(); await trx.rollback(); }
  });

  test('February loses its Armada row, kept whole in the audit log; the fall rows stay', async () => {
    const february = require('../models/migrations/20261226190200_armada_off_february');
    const trx = await knex.transaction();
    try {
      await withFebruary(trx);
      const windows = () => trx('lawn_protocol_products as p').join('lawn_protocol_windows as w', 'w.id', 'p.lawn_protocol_window_id').where('p.product_name', NAME).pluck('w.window_key');
      expect(await windows()).toContain(february.WINDOW);
      await february.up(trx);
      await february.up(trx);
      expect((await windows()).sort()).toEqual([...WINDOWS].sort());
      const log = await trx('lawn_protocol_audit_log').where({ action: february.ACTION });
      expect(log).toHaveLength(1);
      expect(log[0].before_snapshot).toMatchObject({ product_name: NAME, id: log[0].entity_id });
    } finally { await trx.rollback(); }
  });

  test('the fall rows are for large patch only, once, with what they were in the audit log', async () => {
    const optional = require('../models/migrations/20261226190300_armada_only_for_large_patch');
    const trx = await knex.transaction();
    try {
      const fall = () => trx('lawn_protocol_products as p').join('lawn_protocol_windows as w', 'w.id', 'p.lawn_protocol_window_id')
        .where({ 'p.product_name': NAME }).whereIn('w.window_key', WINDOWS).select('p.id', 'p.default_in_plan', 'p.gates');
      const seeded = { frac: '3+11', sdsPreventive: true };
      await trx('lawn_protocol_audit_log').where({ action: optional.ACTION }).del();
      await trx('lawn_protocol_products').whereIn('id', (await fall()).map(({ id }) => id)).update({ default_in_plan: true, gates: JSON.stringify(seeded) });
      await optional.up(trx);
      await optional.up(trx);
      const rows = await fall();
      expect(rows).toHaveLength(2);
      for (const row of rows) expect(row).toMatchObject({ default_in_plan: false, gates: { frac: '3+11', trigger: 'large_patch_active' } });
      const log = await trx('lawn_protocol_audit_log').where({ action: optional.ACTION });
      expect(log.map((entry) => entry.before_snapshot)).toEqual([{ default_in_plan: true, gates: seeded }, { default_in_plan: true, gates: seeded }]);
    } finally { await trx.rollback(); }
  });
});
