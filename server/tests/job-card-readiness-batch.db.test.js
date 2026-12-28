// The Schedule readiness batch on real Postgres: six visits checked together read the company-wide tables once, read nothing
// that only the full Job Card shows, and answer what six separate checks answer. Always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('readiness for a batch of visits (real PG)', () => {
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  const VISITS = [
    ['Lawn Care', 'lawn_care', 'st_augustine'], ['Lawn Care', 'lawn_care', 'bermuda'], ['Lawn Care', 'lawn_care', 'st_augustine'],
    ['General Pest Control', 'pest_general_quarterly'], ['Mosquito Treatment', 'mosquito_monthly'], ['Tree & Shrub', 'tree_shrub'],
  ];
  const now = new Date('2026-06-15T13:00:00Z');

  const book = async (trx, [serviceType, serviceKey, grass], index) => {
    const address = { address_line1: `${index} Sample St`, city: 'Bradenton', state: 'FL', zip: '34205' };
    const [customer] = await trx('customers').insert({ first_name: 'Sample', last_name: `Batch ${index}`, phone: `+1555010${index}`, ...address }).returning('id');
    const [property] = await trx('customer_properties').insert({ customer_id: customer.id, ...address }).returning('id');
    if (grass) await trx('customer_turf_profiles').insert({ customer_id: customer.id, grass_type: grass, active: true, lawn_sqft: 5000 });
    const [visit] = await trx('scheduled_services').insert({
      customer_id: customer.id, property_id: property.id, scheduled_date: '2026-06-15', service_type: serviceType, service_key_snapshot: serviceKey,
    }).returning('id');
    return visit.id;
  };

  test('same answers, one read of each shared table, and no customer display data', async () => {
    const { buildJobCard } = require('../services/job-card');
    const { readOnce } = require('../utils/read-once');
    const trx = await db.transaction();
    try {
      const ids = [];
      for (const [index, visit] of VISITS.entries()) ids.push(await book(trx, visit, index));
      let statements = [];
      trx.on('query', ({ sql }) => statements.push(sql));
      const check = async (shared) => {
        statements = [];
        const visits = [];
        for (const id of ids) {
          visits.push(await buildJobCard(id, { dbh: trx, now, readinessOnly: true, deps: { getHourly: async () => null, recordSprayRainShadow: async () => {}, ...shared } }));
        }
        return { visits, statements };
      };
      const alone = await check({});
      const batch = await check({ once: readOnce() });

      expect(JSON.stringify(batch.visits)).toBe(JSON.stringify(alone.visits));
      const reads = (table) => batch.statements.filter((sql) => sql.startsWith('select') && sql.includes(`from "${table}"`)).length;
      expect(alone.statements.length - batch.statements.length).toBeGreaterThan(30);
      // The card's catalog, and the lawn plan's own columns of it.
      expect(reads('product_aliases')).toBe(2);
      // One per lawn program: St. Augustine and bermuda.
      expect(reads('lawn_protocol_windows')).toBeLessThanOrEqual(2);
      for (const table of ['property_preferences', 'property_preference_overrides', 'service_requests', 'customer_interactions', 'service_records as sr']) {
        expect([table, batch.statements.filter((sql) => sql.includes(`from "${table.split(' ')[0]}"`) && !sql.includes('service_products')).length]).toEqual([table, 0]);
      }
    } finally {
      await trx.rollback();
    }
  });
});
