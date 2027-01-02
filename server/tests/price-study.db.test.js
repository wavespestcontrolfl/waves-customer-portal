// The price check, competitor prices and the monthly bell, on real PostgreSQL (one rolled-back transaction per test). All names
// and numbers are synthetic. No network, no spend, no customer. CI runs a DB suite only when it carries this exact line.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
let mockConnection;
jest.mock('../models/db', () => new Proxy((...args) => mockConnection(...args), {
  get(_target, key) {
    const value = mockConnection?.[key];
    return typeof value === 'function' ? value.bind(mockConnection) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockAlert = jest.fn().mockResolvedValue({ id: 'n1' });
jest.mock('../services/admin-alert-compose', () => ({ ...jest.requireActual('../services/admin-alert-compose'), raiseAdminAlert: (...args) => mockAlert(...args) }));

const { randomUUID } = require('node:crypto');
const { getPriceStudy, verdictOf } = require('../services/price-study');
const { runPriceStudyMonthly } = require('../services/price-study-monthly');
const { composeAdminAlert } = jest.requireActual('../services/admin-alert-compose');

jest.setTimeout(60000);
const NOW = new Date('2026-12-28T17:00:00Z');

describe('the verdict', () => {
  const sides = (usualWon, usualOf, dearerWon, dearerOf, marginPct = null) => ({ sizes: [{ usual: { won: usualWon, of: usualOf }, dearer: { won: dearerWon, of: dearerOf } }], marginPct });
  test.each([
    ['too few on one side', sides(9, 30, 1, 9), 'unsure'],
    ['dearer ones clearly lose', sides(24, 40, 12, 40), 'high'],
    ['a gap that can be luck', sides(6, 10, 4, 10), 'right'],
    ['wins easily at any price', sides(28, 40, 27, 40), 'low'],
    ['a thin margin, and the dearer ones sell as well', sides(16, 40, 16, 40, 30), 'low'],
    ['a healthy margin and an ordinary win rate', sides(16, 40, 16, 40, 60), 'right'],
    ['everything won', sides(20, 20, 20, 20), 'low'],
    ['nothing won', sides(0, 20, 0, 20), 'right'],
  ])('%s', (_name, given, answer) => expect(verdictOf(given)).toBe(answer));

  test('sizes that win differently, each the same at both prices, are not a price effect', () => {
    const small = { usual: { won: 90, of: 100 }, dearer: { won: 9, of: 10 } };
    const large = { usual: { won: 6, of: 60 }, dearer: { won: 5, of: 50 } };
    expect(verdictOf({ sizes: [small, large], marginPct: 60 })).toBe('right');
  });
});

postgres('the price check (live Postgres)', () => {
  let database;
  let trx;

  const customer = async (first_name = 'Sample') => {
    const id = randomUUID();
    await trx('customers').insert({ id, first_name, last_name: 'Oak', phone: '+19415550142', zip: '34201' });
    return id;
  };
  const estimate = async (monthly_total, status, { home = 2000, services = ['Pest Control'], ...fields } = {}) => {
    const id = randomUUID();
    const estimate_data = { inputs: { homeSqFt: home }, result: { recurring: { services: services.map((name) => ({ name, mo: monthly_total / services.length })) } } };
    const at = '2026-11-10T15:00:00Z';
    await trx('estimates').insert({
      id, token: randomUUID(), status, monthly_total, estimate_data, customer_name: 'Sample Oak', view_count: 2, sent_at: '2026-11-01T15:00:00Z', created_at: '2026-11-01T15:00:00Z', updated_at: at, expires_at: at,
      ...(status === 'accepted' ? { accepted_at: at } : {}), ...(status === 'declined' ? { declined_at: at } : {}), ...fields,
    });
    return id;
  };
  const many = async (n, ...args) => { for (let i = 0; i < n; i += 1) await estimate(...args); };
  // 20 at $40 (15 won) and 20 at $60 (5 won), all one size.
  const tooDear = async () => { await many(15, 40, 'accepted'); await many(5, 40, 'expired'); await many(5, 60, 'accepted'); await many(15, 60, 'declined'); };
  const visit = async (customer_id, fields = {}, { is_recurring = true, service_type = 'Quarterly Pest Control Service', source_estimate_id = null, ...booking } = {}) => {
    const scheduled_service_id = randomUUID();
    const base = { customer_id, service_type };
    await trx('scheduled_services').insert({ ...base, id: scheduled_service_id, scheduled_date: '2026-12-01', status: 'completed', is_recurring, source_estimate_id, ...booking });
    await trx('job_costs').insert({ ...base, scheduled_service_id, service_date: '2026-12-01', labor_cost: 0, drive_cost: 0, products_cost: 40, total_cost: 40, revenue: 100, products_used: '[]', charged_on_job_minutes: 1, charged_drive_minutes: 0, ...fields });
    return scheduled_service_id;
  };
  const call = (customer_id, amount_usd, quote, fields = {}) => trx('call_log').insert({
    customer_id, direction: 'inbound', from_phone: '+19415550142', to_phone: '+19415550100', v2_extraction_status: 'valid', processing_status: 'processed', created_at: '2026-12-05T15:00:00Z',
    ai_extraction_enriched: { customer_history: { competitor_name: 'Sample Rival' }, service_request: { primary_service_category: 'pest_general', price: { amount_usd, unit: 'per_quarter', stated_by: 'caller', accepted: null, evidence_quote: quote } } },
    ...fields,
  });
  const study = () => getPriceStudy(trx, { now: NOW });

  beforeAll(() => { database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL }); });
  afterAll(() => database.destroy());
  beforeEach(async () => { trx = await database.transaction(); mockConnection = trx; mockAlert.mockClear(); });
  afterEach(() => trx.rollback());

  test('says too high when homes of one size buy less at the higher price', async () => {
    await tooDear();
    const { services: [pest] } = await study();
    expect(pest).toMatchObject({ key: 'pest:month', decided: 40, won: 20, price: 50, usual: { of: 20, rate: 0.75 }, dearer: { of: 20, rate: 0.25 }, verdict: 'high', marginPct: null });
    expect(pest.sizes).toMatchObject([{ key: 'middle', name: '1,500 to 2,499 sq ft', verdict: 'high' }]);
  });

  test('a bigger home that costs more is not a higher price', async () => {
    await many(12, 40, 'accepted', { home: 1200 });
    await many(12, 80, 'expired', { home: 3000 });
    const { services: [pest] } = await study();
    expect(pest.dearer.of).toBe(0);
    expect(pest.verdict).toBe('unsure');
  });

  test('leaves out bundles, unopened losses, test records, archived rows and older ones', async () => {
    await estimate(40, 'accepted');
    await estimate(90, 'accepted', { services: ['Pest Control', 'Lawn Care'] });
    await estimate(40, 'expired', { view_count: 0 });
    await estimate(40, 'declined', { view_count: 0 });
    await estimate(40, 'accepted', { archived_at: '2026-12-01T15:00:00Z' });
    await estimate(40, 'accepted', { customer_name: require('../services/internal-test-customers').INTERNAL_TEST_CUSTOMERS[0] });
    await estimate(40, 'accepted', { accepted_at: '2025-11-10T15:00:00Z' });
    const found = await study();
    expect(found.bundles).toBe(1);
    expect(found.services).toMatchObject([{ decided: 2, won: 1, neverOpened: 1 }]);
  });

  test('a plan sold with a one-time job of another service is a bundle', async () => {
    const plan = { inputs: { homeSqFt: 2000 }, result: { recurring: { services: [{ name: 'Pest Control', mo: 40 }] }, oneTime: { items: [{ service: 'rodent_trapping', name: 'Rodent Trapping', price: 395 }] } } };
    await estimate(40, 'accepted', { estimate_data: plan });
    await estimate(40, 'accepted', { estimate_data: { ...plan, result: { ...plan.result, oneTime: { items: [{ name: 'Bed Bug Treatment', price: 900 }] } } } });
    expect(await study()).toMatchObject({ services: [], bundles: 2 });
  });

  test('reads only the priced part of each saved estimate, and the answer is the one the whole estimate gives', async () => {
    const { PRICED_DATA, currentData, oneServiceOf } = require('../services/estimate-one-service');
    const { dimensionsFrom } = require('../services/estimate-pricing-audit');
    const unread = { sendSnapshot: { pricingBundle: { text: 'frozen copy' } } };
    const pest = { recurring: { services: [{ name: 'Pest Control', mo: 40 }] }, property: { homeSqFt: 2100 } };
    const lawn = { lineItems: [{ service: 'lawn_care', monthly: 60, annual: 720, bedArea: 400 }] };
    const profile = { homeSqFt: 1400, lotSqFt: 9000, measuredTurfSf: 3000, bedArea: 700, _aiAnalysis: { text: 'property look-up' } };
    const saved = [
      [{ ...unread, result: pest, engineResult: lawn, engineRequest: { profile } }, 'SERVER'],
      [{ ...unread, result: pest, engineResult: lawn, engineRequest: { profile: {} } }, null],
      [{ ...unread, result: { notes: 'prices nothing' }, engineResult: lawn, inputs: { homeSqFt: 1800 } }, null],
      [{ ...unread, result: { notes: 'prices nothing' }, engineResult: lawn, pricingAuthorityAtLock: 'SERVER', inputs: { svcMosquito: true, lotSqFt: 9000 } }, null],
      [{ ...unread, engineResult: lawn, engineInput: { homeSqFt: 2400 } }, 'SERVER'],
      [{ ...unread, result: { notes: 'nothing priced' }, engineRequest: { options: { areaAddOns: ['fire_ant_yard'] } }, automation: { draftEstimateAutomation: { engineInput: { homeSqFt: 1300 } } } }, null],
      [{ ...unread, result: pest, proposal: { enabled: true } }, null],
      [{ ...unread, result: {}, manualQuoteLines: [{ service: 'commercial_pest', quoteRequired: true }] }, null],
      [{ ...unread, result: {}, engineInputs: { svcTs: true, bedArea: 1500 } }, null],
      [{ oneTime: { items: [{ service: 'pre_slab_termidor', name: 'Pre-Slab', price: 500 }] } }, null], // no saved result: an old one
      ['not an object', null], [['a list'], null], [null, null],
    ];
    for (const [data, pricing_authority] of saved) {
      const id = await estimate(0, 'accepted', { estimate_data: JSON.stringify(data), pricing_authority });
      const whole = await trx('estimates').where({ id }).first();
      const read = await trx('estimates').where({ id }).first('id', 'monthly_total', 'pricing_authority', 'service_interest', 'notes', trx.raw(PRICED_DATA));
      const seen = (row) => [oneServiceOf(row), dimensionsFrom(currentData(row))];
      expect({ data, seen: seen(read) }).toEqual({ data, seen: seen(whole) });
      expect(JSON.stringify(read.estimate_data)).not.toMatch(/frozen copy|property look-up/);
      if (pricing_authority === 'SERVER' && data.result) expect(read.estimate_data.engineResult).toBeNull();
    }
  });

  test('sends no whole estimate from the database, and no read that only Margins shows', async () => {
    const own = await customer();
    const id = await estimate(40, 'accepted', { customer_id: own });
    await trx('estimates').where({ id }).update({ estimate_data: trx.raw("estimate_data || '{\"sendSnapshot\":{\"text\":\"frozen copy\"}}'") });
    await visit(own);
    const reads = [];
    const onRead = (rows, { sql }) => reads.push({ sql, rows });
    database.client.on('query-response', onRead);
    await study();
    database.client.off('query-response', onRead);
    expect(reads.length).toBeGreaterThan(0);
    expect(JSON.stringify(reads.map(({ rows }) => rows.rows || rows))).not.toContain('frozen copy');
    expect(reads.filter(({ sql }) => /service_product_usage|property_application_history|lawn_protocol/.test(sql)).map(({ sql }) => sql)).toEqual([]);
  });

  test('a visit with only a yard sign on file still counts as having no products', async () => {
    const own = await customer();
    await estimate(40, 'accepted', { customer_id: own });
    const [{ id: sign }] = await trx('products_catalog').insert({ name: 'Sample Yard Sign', category: 'Supplies' }).returning('id');
    for (let i = 0; i < 10; i += 1) await visit(own, { products_cost: 2, total_cost: 2, products_used: JSON.stringify([{ product_id: sign, qty: 1, unit: 'each', line: 2 }]) });
    expect((await study()).services[0].marginPct).toBeNull();
  });

  const job = (name, onetime_total, { data, ...fields } = {}) => estimate(0, 'accepted', { onetime_total, estimate_data: { inputs: { homeSqFt: 2000 }, result: { oneTime: { items: [{ name, price: onetime_total }] } }, ...data }, ...fields });

  test('compares a one-time job only with the same job, beside the margin of the visits it sold', async () => {
    const own = await customer();
    const sold = await job('WDO Inspection', 200, { customer_id: own });
    for (let i = 0; i < 3; i += 1) await job('WDO Inspection', 200);
    for (let i = 0; i < 4; i += 1) await job('Termite Trenching', 1200);
    await job('Bed Bug Treatment', 900);
    for (let i = 0; i < 10; i += 1) await visit(own, {}, { service_type: 'WDO Inspection', is_recurring: false, source_estimate_id: sold });
    const { services, rareJobs } = await study();
    const byName = new Map(services.map((one) => [one.name, one]));
    expect([...byName.keys()].sort()).toEqual(['Termite trenching', 'WDO inspection']);
    expect(byName.get('WDO inspection')).toMatchObject({ decided: 4, price: 200 });
    expect(byName.get('WDO inspection').marginPct).toBeGreaterThan(0);
    expect(byName.get('Termite trenching').marginPct).toBeNull();
    expect(rareJobs).toBe(1);
  });

  test('reads a revised estimate as it is now, not the older pricing it still holds', async () => {
    const older = { engineResult: { oneTime: { items: [{ name: 'Rodent Sanitation', price: 700 }] } } };
    for (let i = 0; i < 4; i += 1) await job('Rodent Trapping', 395, { data: older });
    expect(await study()).toMatchObject({ bundles: 0, services: [{ name: 'Rodent trapping', decided: 4 }] });
  });

  test('has a row for palm injection, by number of palms, beside the margin of palm visits', async () => {
    const own = await customer();
    const palms = (count) => ({ result: { recurring: { services: [], palmInjectionMo: 45 }, results: { injection: { palms: count, mo: 45 } } } });
    await estimate(45, 'accepted', { customer_id: own, estimate_data: palms(5) });
    for (let i = 0; i < 10; i += 1) await visit(own, {}, { service_type: 'Palm Injection Service' });
    const { services } = await study();
    expect(services).toMatchObject([{ key: 'palm_injection:month', decided: 1, sizes: [{ name: '4 to 9 palms' }] }]);
    expect(services[0].marginPct).toBeGreaterThan(0);
  });

  test('does not compare prices of homes whose size is not known', async () => {
    await many(15, 40, 'accepted', { home: 0 });
    await many(15, 90, 'expired', { home: 0 });
    const { services: [pest] } = await study();
    expect(pest).toMatchObject({ decided: 30, verdict: 'unsure', sizes: [{ name: 'Size not known', verdict: 'unsure' }] });
  });

  const raw = (...lineItems) => ({ data: { result: null, engineResult: { lineItems } } });

  test('reads one-time jobs by name from raw engine lines, and two of them are a bundle', async () => {
    const [trapping, sanitation] = [{ service: 'rodent_trapping', name: 'Rodent Trapping', price: 395 }, { service: 'rodent_sanitation', name: 'Rodent Sanitation', price: 700 }];
    for (let i = 0; i < 4; i += 1) await job('Rodent Trapping', 395, raw(trapping));
    await job('both', 1095, raw(trapping, sanitation));
    expect(await study()).toMatchObject({ bundles: 1, services: [{ name: 'Rodent trapping', decided: 4 }] });
  });

  test('a job sold beside a plan of the same family is a bundle, the plan setup and included work are not', async () => {
    const plan = (...items) => ({ estimate_data: { inputs: { homeSqFt: 2000 }, result: { recurring: { services: [{ name: 'Rodent Bait Stations', mo: 49 }] }, oneTime: { items } } } });
    await estimate(49, 'accepted', plan({ service: 'rodent_bait_setup', name: 'Bait Station Setup', price: 199 }, { service: 'rodent_trapping', name: 'Rodent Trapping', price: 395, onProg: true }));
    await estimate(49, 'accepted', plan({ service: 'rodent_trapping', name: 'Rodent Trapping', price: 395 }));
    expect(await study()).toMatchObject({ bundles: 1, services: [{ key: 'rodent:month', decided: 1 }] });
  });

  const planOf = (name, mo, fields, inputs) => ({ estimate_data: { inputs, result: { recurring: { services: [{ name, mo, ...fields }] } } } });

  test('compares mosquito prices by lot, not by house', async () => {
    for (let i = 0; i < 15; i += 1) {
      await estimate(80, 'accepted', planOf('Mosquito Control', 80, {}, { homeSqFt: 2000, lotSqFt: 8000 }));
      await estimate(190, 'expired', planOf('Mosquito Control', 190, {}, { homeSqFt: 2000, lotSqFt: 30000 }));
    }
    const { services: [mosquito] } = await study();
    expect(mosquito).toMatchObject({ verdict: 'unsure', sizes: [{ name: 'Under 10,000 sq ft' }, { name: '20,000 sq ft and over' }] });
  });

  test('compares a plan only with plans of as many visits', async () => {
    for (let i = 0; i < 15; i += 1) {
      await estimate(40, 'accepted', planOf('Pest Control', 40, { visitsPerYear: 4 }, { homeSqFt: 2000 }));
      await estimate(90, 'expired', planOf('Pest Control', 90, { visitsPerYear: 12 }, { homeSqFt: 2000 }));
    }
    const { services: [pest] } = await study();
    expect(pest).toMatchObject({ decided: 30, verdict: 'unsure', sizes: [{ verdict: 'unsure' }] });
  });

  test('counts the palms on a raw engine line', async () => {
    await estimate(45, 'accepted', { estimate_data: { engineResult: { lineItems: [{ service: 'palm_injection', name: 'Palm Injection', monthly: 45, palmCount: 5 }] } } });
    expect(await study()).toMatchObject({ services: [{ key: 'palm_injection:month', sizes: [{ name: '4 to 9 palms' }] }] });
  });

  test('leaves out a proposal written by hand, whatever pricing sits behind it', async () => {
    const behind = { inputs: { homeSqFt: 2000 }, result: { recurring: { services: [{ name: 'Pest Control', mo: 40 }] } } };
    await estimate(40, 'accepted', { estimate_data: behind });
    await estimate(300, 'accepted', { estimate_data: { ...behind, proposal: { enabled: true, programs: [{ name: 'Lawn' }, { name: 'Mosquito' }] } } });
    expect(await study()).toMatchObject({ services: [{ key: 'pest:month', decided: 1, price: 40 }] });
  });

  test('gives the margin of each of one customer\'s homes to its own size', async () => {
    const own = await customer();
    const small = await estimate(40, 'accepted', { customer_id: own, estimate_data: { inputs: { homeSqFt: 1200 }, result: { recurring: { services: [{ name: 'Pest Control', mo: 40 }] } } } });
    await estimate(90, 'accepted', { customer_id: own, estimate_data: { inputs: { homeSqFt: 4000 }, result: { recurring: { services: [{ name: 'Pest Control', mo: 90 }] } } } });
    for (let i = 0; i < 10; i += 1) await visit(own, {}, { source_estimate_id: small });
    for (let i = 0; i < 10; i += 1) await visit(own);
    const { services: [{ marginPct, sizes }] } = await study();
    expect(marginPct).toBeGreaterThan(0);
    expect(sizes).toMatchObject([{ key: 'small', marginPct: expect.any(Number) }, { key: 'large', marginPct: null }]);
  });

  test('goes by what was priced, not by words in the notes', async () => {
    for (let i = 0; i < 4; i += 1) await job('Rodent Trapping', 395, { notes: 'No termite treatment requested', service_interest: 'Termite and pest control' });
    expect(await study()).toMatchObject({ bundles: 0, services: [{ name: 'Rodent trapping', decided: 4 }] });
  });

  test('an included second visit is a cost of the job it follows', async () => {
    const own = await customer();
    const sold = await job('Cockroach Treatment', 300, { customer_id: own });
    for (let i = 0; i < 3; i += 1) await job('Cockroach Treatment', 300);
    const treatment = { is_recurring: false, service_type: 'Cockroach Treatment' };
    const firsts = [];
    for (let i = 0; i < 10; i += 1) firsts.push(await visit(own, {}, { ...treatment, source_estimate_id: sold }));
    const { services: [{ marginPct: before }] } = await study();
    for (const parent_service_id of firsts) await visit(own, { revenue: 0 }, { ...treatment, parent_service_id, followup_source_service_id: parent_service_id, followup_included: true });
    const { services: [{ marginPct: after }] } = await study();
    expect(before - after).toBeGreaterThan(35);
  });

  test('uses the real margin of the plan visits, and of each size', async () => {
    const own = await customer();
    await estimate(40, 'accepted', { customer_id: own });
    for (let i = 0; i < 10; i += 1) await visit(own);
    const { services: [pest], targetPct } = await study();
    expect(pest.marginPct).toBeGreaterThan(55);
    expect(pest.marginPct).toBeLessThanOrEqual(60);
    expect(pest.sizes[0].marginPct).toBe(pest.marginPct);
    expect(pest.targetPrice).toBeCloseTo((40 * (100 - pest.marginPct)) / (100 - targetPct), 1);
  });

  test('gives no margin while a third of the visits have no product cost', async () => {
    const own = await customer();
    await estimate(40, 'accepted', { customer_id: own });
    for (let i = 0; i < 12; i += 1) await visit(own, i < 4 ? { products_cost: 0, total_cost: 0 } : {});
    expect((await study()).services[0].marginPct).toBeNull();
  });

  test('reads what a customer pays another company, once, beside our price', async () => {
    const own = await customer();
    await estimate(49, 'expired', { customer_id: own });
    await call(own, 120, 'I pay Sample Rival $120 a quarter');
    await call(own, 120, 'I pay Sample Rival $120 a quarter');
    await call(own, 120, 'I pay Sample Rival $120 a month', { created_at: '2026-12-04T15:00:00Z', ai_extraction_enriched: { customer_history: { competitor_name: 'Sample Rival' }, service_request: { primary_service_category: 'lawn_care', price: { amount_usd: 120, unit: 'per_month', stated_by: 'caller', evidence_quote: 'I pay Sample Rival $120 a month' } } } });
    await call(own, 99, 'My budget is $99');
    await call(null, 150, 'Sample Rival charges $150', { created_at: '2025-06-01T15:00:00Z' });
    expect((await study()).competitors).toEqual([{ company: 'Sample Rival', price: 120, unit: 'per_quarter', service: 'Pest', customerId: own, day: '2026-12-05', perMonth: 40, ours: 49 },
      { company: 'Sample Rival', price: 120, unit: 'per_month', service: 'Lawn', customerId: own, day: '2026-12-04', perMonth: 120, ours: null }]);
  });

  test('includes a price the office saved on a lost estimate', async () => {
    await estimate(49, 'declined', { disposition: 'declined_competitor', disposition_at: '2026-11-10T15:00:00Z', competitor_name: 'Other Rival', competitor_price: 35 });
    expect((await study()).competitors).toMatchObject([{ company: 'Other Rival', price: 35, unit: 'unknown', service: 'Pest' }]);
  });

  test('rings once for a price that is off, not again next month, and changes no price', async () => {
    await tooDear();
    expect(await runPriceStudyMonthly({ now: NOW })).toEqual({ found: 1 });
    const [category, spec, opts] = mockAlert.mock.calls[0];
    expect(composeAdminAlert(spec)).toMatchObject({ headline: 'Estimates — check one service price', why: 'Recurring pest looks too high after 12 months of estimates.' });
    await trx('notifications').insert({ recipient_type: 'admin', category, title: 'x', body: 'x', metadata: { ...opts.metadata, dedupeKey: opts.dedupeKey } });
    expect(await runPriceStudyMonthly({ now: NOW })).toEqual({ skipped: 'already_said' });
    expect(await runPriceStudyMonthly({ now: new Date('2027-01-02T12:00:00Z') })).toEqual({ found: 0 });
    expect(mockAlert).toHaveBeenCalledTimes(1);
  });

  test('names a plan and a job as the Margins rows do, and keeps two jobs of one row apart', async () => {
    for (let i = 0; i < 4; i += 1) for (const name of ['Cockroach Treatment', 'Initial Native Roach Knockdown', 'One-Time Pest Control']) await job(name, 300);
    await estimate(40, 'accepted');
    expect((await study()).services.map(({ name }) => name).sort()).toEqual(['Cockroach treatment', 'Initial native roach knockdown', 'One-time pest', 'Recurring pest']);
  });

  test('calls a one-time price one-time, also when its estimate has only the name of the service, on the screen and in the bell', async () => {
    const bare = { estimate_data: { inputs: { homeSqFt: 2000, leadServiceInterest: 'Pest Control' } }, service_interest: 'Pest Control' };
    await tooDear();
    for (const [count, price, status] of [[15, 200, 'accepted'], [5, 200, 'expired'], [5, 300, 'accepted'], [15, 300, 'declined']]) for (let i = 0; i < count; i += 1) await estimate(0, status, { ...bare, onetime_total: price });
    const names = async () => Object.fromEntries((await study()).services.map(({ key, name }) => [key, name]));
    expect(await names()).toEqual({ 'pest:month': 'Recurring pest', 'pest control:once': 'One-time pest' });
    await runPriceStudyMonthly({ now: NOW });
    const { why } = composeAdminAlert(mockAlert.mock.calls[0][1]);
    expect(why.toLowerCase()).toContain('recurring pest looks too high');
    expect(why.toLowerCase()).toContain('one-time pest looks too high');
    for (let i = 0; i < 4; i += 1) await job('One-Time Pest Control', 250);
    expect(await names()).toEqual({ 'pest:month': 'Recurring pest', 'pest control:once': 'Pest control, one time', 'one-time pest control:once': 'One-time pest control' });
  });

  test('lists old one-time estimates of a service that Margins has no row for', async () => {
    const bare = { estimate_data: { inputs: { homeSqFt: 2000, leadServiceInterest: 'Bed Weed Control' } }, service_interest: 'Bed Weed Control' };
    for (let i = 0; i < 4; i += 1) await estimate(0, 'accepted', { ...bare, onetime_total: 99 });
    expect((await study()).services.map(({ name }) => name)).toContain('One-time bed weed control');
  });

  test('says nothing while there is not enough to say', async () => {
    await estimate(40, 'accepted');
    expect(await runPriceStudyMonthly({ now: NOW })).toEqual({ found: 0 });
    expect(mockAlert).not.toHaveBeenCalled();
  });
});
