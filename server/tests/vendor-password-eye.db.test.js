// The vendor password eye and the WordPress clear-out on real Postgres. Made-up values only; everything rolls back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('vendor password eye (real PG)', () => {
  const { getVendorLoginCredentials, encryptedPasswordRaw } = require('../services/vendor-credentials');
  const migration = require('../models/migrations/20261227010000_clear_wordpress_passwords');
  const savedKey = process.env.VENDOR_CREDENTIAL_KEY;
  let db;
  beforeAll(() => { process.env.VENDOR_CREDENTIAL_KEY = 'synthetic-key'; db = require('../models/db'); });
  afterAll(async () => {
    if (savedKey === undefined) delete process.env.VENDOR_CREDENTIAL_KEY; else process.env.VENDOR_CREDENTIAL_KEY = savedKey;
    if (db) await db.destroy();
  });
  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => { await work(trx); throw rollback; })).rejects.toBe(rollback);
  };

  test('a saved password opens, and an empty one is told apart', () => rolledBack(async (trx) => {
    const add = async (name, password) => (await trx('vendors').insert({ name, type: 'distributor', login_password_encrypted: password }).returning('id'))[0].id;
    const saved = await add('Synthetic saved', encryptedPasswordRaw(trx, 'Sample-Pass-42'));
    const empty = await add('Synthetic empty', null);
    expect(await getVendorLoginCredentials(trx, saved)).toMatchObject({ hasPassword: true, password: 'Sample-Pass-42' });
    expect(await getVendorLoginCredentials(trx, empty)).toMatchObject({ hasPassword: false, password: null });
  }));

  test('the clear-out empties every WordPress password, keeps the sites and logs only the count', () => rolledBack(async (trx) => {
    await trx('fleet_sites').update({ wp_app_password: null });
    await trx('fleet_sites').insert(['a', 'b'].map((n) => ({ domain: `${n}.synthetic.example`, name: n, wp_app_password: 'synthetic-wp-value' })));
    const before = (await trx('fleet_sites').count('* as n').first()).n;
    await migration.up(trx);
    await migration.up(trx);
    expect(await trx('fleet_sites').whereNotNull('wp_app_password')).toEqual([]);
    expect((await trx('fleet_sites').count('* as n').first()).n).toBe(before);
    const logged = await trx('audit_log').where({ action: 'migration:20261227010000_clear_wordpress_passwords' }).whereRaw('created_at = now()').select('metadata');
    expect(logged).toHaveLength(1);
    expect(logged[0].metadata).toMatchObject({ cleared: 2 });
    expect(JSON.stringify(logged)).not.toContain('synthetic-wp-value');
  }));
});
