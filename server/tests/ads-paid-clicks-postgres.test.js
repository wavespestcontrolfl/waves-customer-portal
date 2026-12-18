// Real migrated PostgreSQL, synthetic records, rolled back after every test.
// Proves:
//  - ad_paid_clicks UNIQUE(gclid, ip) dedupes same-IP reloads while preserving
//    cross-IP replays of a click ID
//  - ET-day per-IP-bucket cap (25/day) across IPv4 and equivalent IPv6 /64s
//  - readRepeatPaidClickIps groups IPv6 /64 buckets and flags becameLead
//  - purgeExpiredPaidClicks(60) deletes >60d rows and keeps <=60d rows
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  Object.defineProperty(db, 'schema', { get: () => db.connection.schema });
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../services/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn() }));

const { randomUUID } = require('node:crypto');
const visitCheck = require('../routes/public-visit-check');
const PaidClicks = require('../services/ads/paid-clicks');

postgres('ad_paid_clicks against migrated PostgreSQL', () => {
  let database;
  let trx;

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    const url = new URL(connection);
    const localCI = ['localhost', '127.0.0.1'].includes(url.hostname);
    const ownedQA = process.env.WAVES_LOCAL_DEV === '1'
      && url.pathname === `/waves_qa_${String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '')}`;
    if (!localCI && !ownedQA) throw new Error('Use disposable CI or this worktree\'s private QA database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
    require('../models/db').connection = database;
  });

  beforeEach(async () => {
    trx = await database.transaction();
    require('../models/db').connection = trx;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    if (trx) await trx.rollback();
  });

  afterAll(async () => {
    await database?.destroy();
  });

  test('dedupes same (gclid, ip) reloads while allowing cross-IP replays and enforcing per-IP /64 cap', async () => {
    const gclid = `SYNTH_GCLID_${randomUUID().replace(/-/g, '')}`;
    const r1 = await visitCheck._private.recordPaidClick({
      gclid, ip: '198.51.100.10', userAgent: 'Mozilla/5.0', isWebdriver: false,
    });
    expect(r1.status).toBe('inserted');

    const r2 = await visitCheck._private.recordPaidClick({
      gclid, ip: '198.51.100.10', userAgent: 'Mozilla/5.0', isWebdriver: false,
    });
    expect(r2.status).toBe('duplicate');

    const r3 = await visitCheck._private.recordPaidClick({
      gclid, ip: '198.51.100.11', userAgent: 'Mozilla/5.0', isWebdriver: false,
    });
    expect(r3.status).toBe('inserted');

    for (let i = 1; i <= 25; i += 1) {
      const res = await visitCheck._private.recordPaidClick({
        gclid: `SYNTH_V6_${i}_${randomUUID().replace(/-/g, '')}`,
        ip: `2001:db8:abcd:1::${i.toString(16)}`,
        userAgent: 'Mozilla/5.0',
        isWebdriver: false,
      });
      expect(res.status).toBe('inserted');
    }
    const over = await visitCheck._private.recordPaidClick({
      gclid: `SYNTH_V6_26_${randomUUID().replace(/-/g, '')}`,
      ip: '2001:db8:abcd:1::9999',
      userAgent: 'Mozilla/5.0',
      isWebdriver: false,
    });
    expect(over.status).toBe('ip_cap');
  });

  test('readRepeatPaidClickIps groups IPv6 /64 repeats, flags becameLead, and purgeExpiredPaidClicks removes >60d rows', async () => {
    const leadGclid = `SYNTH_LEAD_${randomUUID().replace(/-/g, '')}`;
    const otherGclid = `SYNTH_OTHER_${randomUUID().replace(/-/g, '')}`;
    await trx('leads').insert({
      id: randomUUID(),
      first_name: 'Synthetic',
      last_name: 'Lead',
      phone: '0005550199',
      gclid: leadGclid,
      status: 'new',
    });

    await trx.raw(
      `INSERT INTO ad_paid_clicks (gclid, ip, user_agent, is_webdriver, google_verified, google_device, clicked_at)
       VALUES (?, '2001:db8:feed:1::10'::inet, 'Mozilla/5.0 iPhone', false, true, 'MOBILE', now() - interval '2 hours'),
              (?, '2001:db8:feed:1::99'::inet, 'Mozilla/5.0 Desktop', true, false, NULL, now() - interval '1 hour'),
              (?, '198.51.100.77'::inet, 'Old UA', false, false, NULL, now() - interval '61 days')`,
      [leadGclid, otherGclid, `SYNTH_OLD_${randomUUID().replace(/-/g, '')}`],
    );

    const summary = await PaidClicks.readRepeatPaidClickIps(new Date());
    const bucket = summary.repeatIps.find((r) => r.ipBucket === '2001:db8:feed:1::/64');
    expect(bucket).toBeTruthy();
    expect(bucket.distinctClicks).toBe(2);
    expect(bucket.verifiedClicks).toBe(1);
    expect(bucket.unverifiedClicks).toBe(1);
    expect(bucket.becameLead).toBe(true);
    expect(bucket.isMobileHint).toBe(true);
    expect(bucket.hasWebdriver).toBe(true);

    const purged = await PaidClicks.purgeExpiredPaidClicks(60);
    expect(purged).toBeGreaterThanOrEqual(1);
    const remaining = await trx('ad_paid_clicks').whereIn('gclid', [leadGclid, otherGclid]);
    expect(remaining).toHaveLength(2);
  });
});
