const knex = require('knex');
const { priceOneTimeLawn } = require('../services/pricing-engine/service-pricing');
const { oneTimeLawnVisits, oneTimeLawnNamer, oneTimeLawnVisit } = require('../services/one-time-lawn-visit');

// The real read against real rows: visit -> source estimate -> the treatment that estimate sold.
const SKIP = !process.env.DATABASE_URL;
const run = SKIP ? describe.skip : describe;

run('what a one-time lawn visit treats', () => {
  let conn;
  let trx;
  let customerId;
  beforeAll(() => { conn = knex({ client: 'pg', connection: process.env.DATABASE_URL }); });
  afterAll(() => conn.destroy());
  beforeEach(async () => {
    trx = await conn.transaction();
    [{ id: customerId }] = await trx('customers').insert({ first_name: 'Test', last_name: 'Lawn', phone: '+19415550100' }).returning('id');
  });
  afterEach(() => trx.rollback());

  const row = (treatmentType) => ({ service: 'one_time_lawn', name: `One-Time Lawn ${treatmentType || ''}`, price: treatmentType === 'pest' ? 138 : 115, ...(treatmentType ? { treatmentType } : {}) });
  async function visit({ sold = null, key = 'lawn_care_one_time', data = sold && { engineResult: { lineItems: sold } } } = {}) {
    let estimateId = null;
    if (data) [{ id: estimateId }] = await trx('estimates').insert({ customer_id: customerId, status: 'accepted', estimate_data: JSON.stringify(data), token: `t-${Math.random()}` }).returning('id');
    const [{ id }] = await trx('scheduled_services').insert({ customer_id: customerId, scheduled_date: '2026-12-28', service_type: 'One-Time Lawn Care Service', service_key_snapshot: key, source_estimate_id: estimateId }).returning('id');
    return id;
  }
  const read = async (id) => (await oneTimeLawnVisits([id], trx)).get(String(id));

  test.each([['weed', 'Weed Control'], ['fert', 'Fertilization'], ['fertilizer', 'Fertilization'], ['pest', 'Pest Control'], ['fungicide', 'Fungus Control']])('%s sold reads One-Time Lawn %s Service', async (treatment, name) => {
    expect(await read(await visit({ sold: [row(treatment)] }))).toEqual({ treatment: treatment === 'fert' ? 'fertilizer' : treatment, name: `One-Time Lawn ${name} Service` });
  });

  // The spelling comes from the price engine itself, so a renamed key there fails here.
  test.each([['weed', 'Weed Control'], ['fertilizer', 'Fertilization'], ['pest', 'Pest Control'], ['fungicide', 'Fungus Control']])('what the price engine saves for %s reads %s', async (treatmentType, name) => {
    const line = priceOneTimeLawn({ lawnSqFt: 4800, turfSf: 4800 }, { treatmentType });
    expect((await read(await visit({ sold: [line] }))).name).toBe(`One-Time Lawn ${name} Service`);
  });

  test('a quote saved by the estimate form is read from its own pick', async () => {
    const data = { inputs: { svcOnetimeLawn: true, otLawnType: 'FUNGICIDE' }, result: { oneTime: { items: [row()] } } };
    expect((await read(await visit({ data }))).treatment).toBe('fungicide');
  });

  test('a weed visit and an insect visit from one estimate each keep their own', async () => {
    const sold = [row('pest'), row('weed')];
    expect((await read(await visit({ sold }))).treatment).toBe('weed');
    expect((await read(await visit({ sold, key: 'lawn_pest_knockdown' }))).treatment).toBe('pest');
  });

  test.each([['lawn_weed_one_time', 'weed'], ['lawn_fertilization_one_time', 'fertilizer'], ['lawn_fungus_one_time', 'fungicide']])('a visit booked as %s says so itself, estimate or not', async (key, treatment) => {
    expect((await read(await visit({ key }))).treatment).toBe(treatment);
    expect((await read(await visit({ key, sold: [row('pest')] }))).treatment).toBe(treatment);
  });

  test('no estimate, or one that sold no one-time lawn, has no treatment', async () => {
    expect(await read(await visit())).toEqual({ treatment: null, name: 'One-Time Lawn Care Service' });
    expect((await read(await visit({ sold: [{ service: 'one_time_pest', name: 'One-Time Pest', price: 199 }] }))).treatment).toBeNull();
  });

  test('any other visit keeps its booked name, and a failed read keeps every name', async () => {
    const other = await visit({ key: 'lawn_care_recurring', sold: [row('weed')] });
    const mine = await visit({ sold: [row('weed')] });
    const nameOf = await oneTimeLawnNamer([{ id: other }, { id: mine }], trx);
    expect([nameOf(other, 'Lawn Care'), nameOf(mine, 'x')]).toEqual(['Lawn Care', 'One-Time Lawn Weed Control Service']);
    expect(await oneTimeLawnVisit({ id: other, service_key: 'lawn_care_recurring' }, trx)).toBeNull();
    const broken = () => { throw new Error('down'); };
    expect((await oneTimeLawnNamer([{ id: mine }], broken))(mine, 'One-Time Lawn Care Service')).toBe('One-Time Lawn Care Service');
    expect(await oneTimeLawnVisit({ id: mine, service_key: 'lawn_care_one_time' }, broken)).toBeNull();
  });
});
