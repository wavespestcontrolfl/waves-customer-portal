const knex = require('knex');

// The real job card over the migrated catalog and the staged lawn program: what a one-time lawn visit lists and leads with.
const run = process.env.DATABASE_URL ? describe : describe.skip;
// The first card loads the whole plan engine, which can pass the 5 second default on a busy machine.
jest.setTimeout(30000);
const GATES = ['GATE_LAWN_V13', 'GATE_LAWN_SPOT_RULES'];

run('the job card of a one-time lawn visit', () => {
  const before = Object.fromEntries(GATES.map((key) => [key, process.env[key]]));
  let conn;
  let trx;
  let customerId;
  let buildJobCard;
  beforeAll(() => {
    GATES.forEach((key) => { process.env[key] = 'true'; });
    ({ buildJobCard } = require('../services/job-card'));
    conn = knex({ client: 'pg', connection: process.env.DATABASE_URL });
  });
  afterAll(async () => {
    GATES.forEach((key) => { if (before[key] === undefined) delete process.env[key]; else process.env[key] = before[key]; });
    await conn.destroy();
  });
  beforeEach(async () => {
    trx = await conn.transaction();
    [{ id: customerId }] = await trx('customers').insert({ first_name: 'Test', last_name: 'Lawn', phone: '+19415550100', address_line1: '1 Test St', city: 'Bradenton', zip: '34202' }).returning('id');
    await trx('customer_turf_profiles').insert({ customer_id: customerId, grass_type: 'st_augustine', lawn_sqft: 4800 });
  });
  afterEach(() => trx.rollback());

  async function card(treatmentType, date = '2026-12-28', opts = {}) {
    let estimateId = null;
    if (treatmentType) {
      const data = { engineResult: { lineItems: [{ service: 'one_time_lawn', name: 'One-Time Lawn', price: 115, treatmentType }] } };
      [{ id: estimateId }] = await trx('estimates').insert({ customer_id: customerId, status: 'accepted', token: `t-${Math.random()}`, estimate_data: JSON.stringify(data) }).returning('id');
    }
    const [{ id }] = await trx('scheduled_services').insert({
      customer_id: customerId, scheduled_date: date, service_type: 'One-Time Lawn Care Service', service_key_snapshot: 'lawn_care_one_time', service_category_snapshot: 'lawn_care', source_estimate_id: estimateId,
    }).returning('id');
    return buildJobCard(id, { dbh: trx, deps: { getHourly: async () => [] }, ...opts });
  }
  const names = (built, conditional) => built.products.filter((product) => Boolean(product.conditional) === conditional).map((product) => product.name);

  test('weeds in winter: the three-product mix leads, and no feeding', async () => {
    const built = await card('weed');
    expect(built.strip.program).toBe('One-Time Lawn: Weeds');
    expect(names(built, false)).toEqual(['Celsius WG', 'Certainty Turf Herbicide', 'LESCO 90/10 Nonionic Surfactant']);
    expect(built.treatmentSheet).toEqual({ title: 'Weed mix', note: 'Leave the surfactant out if it is 90°F or hotter.' });
    // The staged rates, as the sheet reads them.
    expect(built.products.filter((p) => !p.conditional).map((p) => p.lawnDose.rate)).toMatchObject([{ ratePer1000: 0.085, unit: 'oz' }, { ratePer1000: 0.028, unit: 'oz' }, { percent: 0.25 }]);
  });

  test('weeds in summer: Celsius alone at the summer water, no surfactant', async () => {
    const built = await card('weed', '2027-06-14');
    expect(names(built, false)).toEqual(['Celsius WG']);
    expect(built.treatmentSheet).toEqual({ title: 'Weed mix', note: null });
  });

  test('fertilizer keeps the month\'s feeding with its planned amount, and no weed spray', async () => {
    const built = await card('fert');
    expect(built.treatmentSheet).toEqual({ title: null, note: null });
    expect(built.products.length).toBeGreaterThan(0);
    expect(built.products.every((product) => product.planned?.amount > 0)).toBe(true);
    expect(names(built, true)).toEqual([]);
  });

  test('insects and fungus list only their own products, each picked on site', async () => {
    const insects = await card('pest', '2027-06-14');
    expect(names(insects, false)).toEqual([]);
    expect(names(insects, true)).toEqual(expect.arrayContaining(['Arena 50 WDG']));
    expect(names(insects, true)).not.toEqual(expect.arrayContaining(['Celsius WG']));
    const fungus = await card('fungicide', '2027-06-14');
    expect(names(fungus, true)).toEqual(expect.arrayContaining(['Velista']));
    expect(names(fungus, true)).not.toEqual(expect.arrayContaining(['Arena 50 WDG']));
  });

  test('no treatment picked: no products, and the strip says only that', async () => {
    const built = await card(null);
    expect(built.products).toEqual([]);
    expect(built.lineNote).toBe('No treatment picked');
    const strip = await card(null, '2026-12-28', { readinessOnly: true });
    expect(strip.issues.map((issue) => issue.label)).toEqual(['No treatment picked']);
  });
});
