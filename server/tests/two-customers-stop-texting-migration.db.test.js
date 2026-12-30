// Migration 20261230200000 on real Postgres, inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;
jest.setTimeout(30000);

(SKIP ? describe.skip : describe)('two customers who asked us to stop texting (real PG)', () => {
  const migration = require('../models/migrations/20261230200000_two_customers_who_asked_us_to_stop_texting');
  const { CUSTOMER_IDS, SOURCE } = migration._internals;
  const [LISTED_NOW, CAME_BACK] = CUSTOMER_IDS;
  const PHONES = { [LISTED_NOW]: '(941) 555-0161', [CAME_BACK]: '+19415550162' };
  let db;
  beforeAll(() => { db = require('../models/db'); }, 60000);
  afterAll(async () => { if (db) await db.destroy(); });

  test('writes what a STOP writes, once, for them only, and leaves a phone with newer news alone', async () => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      const other = '00000000-0000-4000-8000-000000000163';
      for (const id of [...CUSTOMER_IDS, other]) {
        await trx('customers').insert({ id, first_name: 'Test', last_name: 'Person', phone: PHONES[id] || '9415550163' });
        await trx('notification_prefs').insert({ customer_id: id, sms_enabled: true, updated_at: '2026-01-02T00:00:00Z' })
          .onConflict('customer_id').merge();
      }
      await trx('messaging_suppression').insert({ phone: '+19415550162', reason: 'opt_out_keyword', active: false });
      const smsEnabled = async (id) => (await trx('notification_prefs').where({ customer_id: id }).first()).sms_enabled;

      await migration.up(trx);
      await migration.up(trx);

      expect(await trx('messaging_suppression').where({ phone: '+19415550161' }).first())
        .toMatchObject({ active: true, reason: 'opt_out_natural_language', source: SOURCE });
      expect(await smsEnabled(LISTED_NOW)).toBe(false);
      const prefs = await trx('notification_prefs').where({ customer_id: LISTED_NOW }).first();
      expect(new Date(prefs.updated_at).toISOString()).toBe('2026-01-02T00:00:00.000Z');
      expect(await trx('activity_log').where({ customer_id: LISTED_NOW, action: 'sms_opt_out' })).toHaveLength(1);

      expect(await trx('messaging_suppression').where({ phone: '+19415550162' }).first()).toMatchObject({ active: false });
      expect(await smsEnabled(CAME_BACK)).toBe(true);
      expect(await trx('messaging_suppression').where({ phone: '+19415550163' })).toHaveLength(0);
      expect(await smsEnabled(other)).toBe(true);
      throw rollback;
    })).rejects.toBe(rollback);
  });
});
