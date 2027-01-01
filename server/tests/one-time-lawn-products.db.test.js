const knex = require('knex');

// The real job card over the migrated catalog and the staged lawn program: what a one-time lawn visit lists and leads with.
const SKIP = !process.env.DATABASE_URL;
const run = SKIP ? describe.skip : describe;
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
    // The card opens the app's shared pool too; left open, the serial CI lane never exits.
    await require('../models/db').destroy();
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

  test('weeds in winter: Celsius and the surfactant lead, Certainty is an add-on, and no feeding', async () => {
    const built = await card('weed');
    expect(built.strip.program).toBe('One-Time Lawn Weed Control Service');
    expect(names(built, false)).toEqual(['Celsius WG', 'LESCO 90/10 Nonionic Surfactant']);
    expect(built.products.filter((p) => p.visitAddOn).map((p) => [p.name, p.conditional])).toEqual([['Certainty Turf Herbicide', true]]);
    expect(built.treatmentSheet).toEqual({ title: 'Weed mix', note: 'Leave the surfactant out if it is 90°F or hotter.' });
    // The staged rates, as the sheet reads them.
    expect(built.products.filter((p) => !p.conditional).map((p) => p.lawnDose.rate)).toMatchObject([{ ratePer1000: 0.085, unit: 'oz' }, { percent: 0.25 }]);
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

  // The mix goes over the whole lawn from the truck or on spots (LawnMixSheet): the card once had only its Celsius, with no surfactant and no amount.
  test('the step card is for what was sold, never the month\'s program', async () => {
    const steps = async (...visit) => (await card(...visit)).protocol.procedure;
    const seen = ({ lawn }) => lawn.spots.map(({ see }) => see);
    const weed = await steps('weed');
    expect(weed.lawn).toMatchObject({ ways: ['Spray'], whole: [], spots: [], weeds: { onLawn: true } });
    expect(weed.lawn.weeds.mix.map(({ name, addOn }) => [name, addOn])).toEqual([['Celsius WG', undefined], ['LESCO 90/10 Nonionic Surfactant', undefined], ['Certainty Turf Herbicide', true]]);
    expect(Object.keys(weed.lawn.gear)).toEqual(expect.arrayContaining(['lawn_rig', 'weed_backpack']));
    expect(weed.lawn.gear).not.toHaveProperty('bg_sprayer');
    expect([weed.visitNotes, weed.notes]).toEqual([[], []]);
    const june = await steps('weed', '2027-06-14');
    expect(june.lawn).toMatchObject({ ways: ['Spray'], whole: [], weeds: { alone: true, onLawn: true } });
    expect(seen(june)).toEqual(['Sedge and kyllinga']);
    // February's weeds are light spots only, while the lawn greens up.
    expect((await steps('weed', '2027-02-14')).lawn).toMatchObject({ ways: [], weeds: { alone: true } });
    const feeding = await steps('fert', '2027-06-14');
    expect(feeding.lawn).toMatchObject({ ways: ['Spray'], weeds: null, spots: [] });
    expect(feeding.lawn.gear).not.toHaveProperty('weed_backpack');
    expect(feeding.visitNotes.join()).toMatch(/No N or P/);
    const insects = await steps('pest', '2027-06-14');
    expect(insects.lawn).toMatchObject({ ways: [], weeds: null });
    expect(seen(insects)).toEqual(['Chinch bugs', 'Mole crickets', 'Grubs', 'Fire ant mounds', 'Red, sticky blades']);
    const fungus = await steps('fungicide');
    expect(fungus.lawn).toMatchObject({ ways: [], weeds: null });
    expect(seen(fungus)).toEqual(['Large patch']);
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
    expect(built.protocol.procedure).toBeNull();
    const strip = await card(null, '2026-12-28', { readinessOnly: true });
    expect(strip.issues.map((issue) => issue.label)).toEqual(['No treatment picked']);
  });

  test('a home with a second property still reads its own lawn: the variety and the patches on file', async () => {
    const home = (is_primary, address_line1) => ({ customer_id: customerId, active: true, is_primary, address_line1, city: 'Bradenton', state: 'FL', zip: '34202' });
    const [primary] = await trx('customer_properties').insert([home(true, '1 Test St'), home(false, '2 Test St')]).returning('id');
    await trx('customer_turf_profiles').where({ customer_id: customerId }).update({ cultivar: 'Palmetto', other_grasses: ['bahiagrass'] });
    const { loadLawnGrass } = require('../services/job-card-lawn-grass');
    const [{ id }] = await trx('scheduled_services').insert({ customer_id: customerId, property_id: primary.id, scheduled_date: '2026-12-28', service_type: 'One-Time Lawn Care Service' }).returning('id');
    expect(await loadLawnGrass({ customerId, serviceId: id, lawnSqft: 4800 }, trx)).toMatchObject({ cultivar: 'Palmetto', otherGrasses: ['bahiagrass'] });
  });

  test('a home whose Bahia is only on its own property row is named Bahia, whatever the older customer text says', async () => {
    const [home] = await trx('customer_properties').insert({ customer_id: customerId, active: true, is_primary: true, address_line1: '1 Test St', city: 'Bradenton', state: 'FL', zip: '34202', lawn_type: 'Bahia' }).returning('id');
    await trx('customers').where({ id: customerId }).update({ lawn_type: 'St. Augustine' });
    await trx('customer_turf_profiles').where({ customer_id: customerId }).update({ grass_type: null, track_key: null });
    const { loadLawnGrass, visitGrassType } = require('../services/job-card-lawn-grass');
    const [{ id }] = await trx('scheduled_services').insert({ customer_id: customerId, property_id: home.id, scheduled_date: '2026-12-28', service_type: 'One-Time Lawn Care Service' }).returning('id');
    expect(await visitGrassType(id, trx)).toBe('bahia');
    expect(await loadLawnGrass({ customerId, serviceId: id, lawnSqft: 4800 }, trx)).toMatchObject({ grassType: 'bahia', grassLabel: 'Bahia' });
  });

  test('the weed mix still carries this lawn\'s yearly use, like any spot product', async () => {
    const built = await card('weed');
    expect(built.products.find((product) => product.name === 'Celsius WG').yearUse).toBeTruthy();
  });
});

describe('what a treatment keeps of the plan', () => {
  const { treatmentLines } = require('../services/one-time-lawn-products');
  const { LAWN_V13_VERSION } = require('../services/lawn-program');
  const row = (id, role, gates = {}) => ({ productId: id, productName: id, role, applicationMode: role === 'nutrition' ? 'broadcast' : 'spot', gates });
  const line = (id, extra) => ({ product: { id }, selectionId: id, selected: false, ...extra });
  const structured = { version: LAWN_V13_VERSION, products: [row('lead', 'post_emergent_spot'), row('wetter', 'adjuvant_spot', { tankMixWith: 'lead' }), row('food', 'nutrition')] };
  const plan = (extra = {}, blocks = []) => ({ structured, blocks, lines: [line('food', { selected: true }), line('lead', extra), line('wetter')] });
  const weed = { treatment: 'weed' };

  test('a mix held until the turf is known stays held, its surfactant too', () => {
    const { lines } = treatmentLines(weed, plan({ fieldHold: 'fixture_hold' }));
    expect(lines.map((kept) => [kept.product.id, kept.selected, kept.visitMix])).toEqual([['lead', false, undefined], ['wetter', false, undefined]]);
    expect(treatmentLines(weed, plan()).lines.every((kept) => kept.visitMix && kept.selected)).toBe(true);
  });

  test('a block about a product the visit dropped goes with it; every other block stays', () => {
    const blocks = [{ code: 'inventory_depleted', productId: 'food' }, { code: 'inventory_depleted', productId: 'lead' }, { code: 'nitrogen_blackout' }, { code: 'missing_lawn_area' }];
    expect(treatmentLines(weed, plan({}, blocks)).blocks).toEqual([blocks[1], blocks[3]]);
    expect(treatmentLines({ treatment: 'fertilizer' }, plan({}, blocks)).blocks).toEqual([blocks[0], blocks[2], blocks[3]]);
  });

  test('any other visit is untouched', () => {
    const resolved = plan();
    expect(treatmentLines(null, resolved)).toBe(resolved);
  });
});
