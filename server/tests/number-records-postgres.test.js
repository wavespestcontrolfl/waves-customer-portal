// The weekly records on real PostgreSQL (one rolled-back transaction per test). All names and numbers are synthetic. No network, no spend, no customer.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');
const { DAILY_CHECKS, WEEKLY_CHECKS } = require('../services/number-records');

jest.setTimeout(60000);
const NOW = new Date('2003-12-22T10:30:00Z');

postgres('records looked at once a week (live Postgres)', () => {
  let database;
  let trx;
  let customer_id;

  beforeAll(() => {
    const target = new URL(process.env.DATABASE_URL);
    const local = ['localhost', '127.0.0.1'].includes(target.hostname);
    if (!local || !(target.pathname === '/waves_test' || /^\/waves_qa_[a-f0-9]{32}$/.test(target.pathname))) throw new Error('Use the isolated test database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  afterAll(async () => { if (database) await database.destroy(); });
  beforeEach(async () => {
    trx = await database.transaction();
    customer_id = randomUUID();
    await trx('customers').insert({ id: customer_id, first_name: 'Sample', last_name: 'Customer', phone: '+19415550142', zip: '34201' });
  });
  afterEach(() => trx.rollback());

  const check = (key) => WEEKLY_CHECKS.find(([name]) => name === key)[2](trx, NOW);
  const daily = (key, now = NOW) => DAILY_CHECKS.find(([name]) => name === key)[2](trx, now);
  const visit = async (scheduled_date, fields = {}, revenue = null) => {
    const [id, service_type] = [randomUUID(), fields.service_type || 'Quarterly Pest Control Service'];
    await trx('scheduled_services').insert({ id, customer_id, scheduled_date, service_type, status: 'completed', ...fields });
    if (revenue != null) await trx('job_costs').insert({ scheduled_service_id: id, customer_id, service_date: scheduled_date, service_type, revenue, products_cost: 0, labor_cost: 0, drive_cost: 0, total_cost: 0, products_used: '[]' });
    return id;
  };
  const bill = async (fields = {}) => {
    const id = randomUUID();
    await trx('invoices').insert({ id, customer_id, invoice_number: `T-${id.slice(0, 8)}`, token: randomUUID(), status: 'paid', total: 100, subtotal: 100, tax_amount: 0, created_at: '2003-12-10T15:00:00Z', ...fields });
    return id;
  };
  const paidYear = async (fields = {}) => {
    const prepay_invoice_id = await bill({ total: 400, subtotal: 400 });
    const [row] = await trx('annual_prepay_terms').insert({ customer_id, prepay_invoice_id, status: 'active', prepay_amount: 400, term_start: '2003-06-01', term_end: '2004-05-31', coverage_visit_count: 4, coverage_service_type: 'Quarterly Pest Control Service', ...fields }).returning('id');
    return row.id || row;
  };

  test('visits at $0: a priced one and one with no price are named, a return, a look and a paid year are not', async () => {
    await visit('2003-12-01', { estimated_price: 80, is_callback: true }, 0);
    await visit('2003-12-01', { service_type: 'Waves Assessment' }, 0);
    await visit('2003-12-01', { annual_prepay_term_id: await paidYear() }, 0);
    await visit('2003-12-01', { estimated_price: 80 }, 80);
    await trx('visit_billing_dispositions').insert({ scheduled_service_id: await visit('2003-12-01', { estimated_price: 80 }, 0), disposition: 'intentionally_free' });
    expect(await check('number_free')).toEqual({ off: false, rows: [], line: 'Visits at $0, 90 days: each one has a reason.' });
    await visit('2003-12-02', { estimated_price: 80 }, 0);
    await visit('2003-12-03', {}, 0);
    expect((await check('number_free')).line).toBe('Visits at $0, 90 days: 1 with a price on the visit but $0 in the job costs (Sample Customer); 1 with no price and no reason (Sample Customer).');
  });

  test('treatment records: a typed rate or an amount over an area counts, an amount alone does not', async () => {
    const product_id = randomUUID();
    await trx('products_catalog').insert({ id: product_id, name: 'Sample Spray', category: 'insecticide' });
    const use = async (fields) => {
      const service_record_id = randomUUID();
      await trx('service_records').insert({ id: service_record_id, customer_id, service_date: '2003-12-18', service_type: 'Lawn Care Service', status: 'completed' });
      await trx('property_application_history').insert({ customer_id, service_record_id, product_id, application_date: '2003-12-18', ...fields });
    };
    await use({ application_rate: 0.5, rate_unit: 'fl_oz' });
    await use({ quantity_applied: 4, quantity_unit: 'fl_oz', area_treated_sqft: 4000 });
    expect((await check('number_rates')).off).toBe(false);
    await use({ quantity_applied: 4, quantity_unit: 'fl_oz' });
    await use({ quantity_applied: 4, quantity_unit: 'fl_oz', retracted_at: NOW });
    await use({ product_id: null, product_name_snapshot: 'Old Spray', quantity_applied: 4, quantity_unit: 'fl_oz' });
    expect(await check('number_rates')).toMatchObject({ off: true, rows: [{ kind: 'no_rate', table: 'property_application_history' }, { kind: 'no_rate' }], line: 'Treatment records, 7 days: 2 of 4 products logged with no rate (Old Spray, Sample Spray).' });
  });

  test('treatment records, daily: yesterday\'s visits and yesterday\'s late close-outs, each named on one day only', async () => {
    const product_id = randomUUID();
    await trx('products_catalog').insert({ id: product_id, name: 'Sample Spray', category: 'insecticide' });
    const use = async (application_date, created_at, fields = {}) => {
      const service_record_id = randomUUID();
      await trx('service_records').insert({ id: service_record_id, customer_id, service_date: application_date, service_type: 'Quarterly Pest Control Service', status: 'completed' });
      await trx('property_application_history').insert({ customer_id, service_record_id, product_id, application_date, created_at, quantity_applied: 4, quantity_unit: 'fl_oz', ...fields });
    };
    await use('2003-12-20', '2003-12-20T18:00:00Z'); // two days ago
    await use('2003-12-21', '2003-12-21T18:00:00Z', { application_rate: 0.5, rate_unit: 'fl_oz' });
    for (const application_method of ['bait_placement', 'station_check', 'station_placement']) await use('2003-12-21', '2003-12-21T18:00:00Z', { application_method });
    expect(await daily('number_rates')).toEqual({ off: false, rows: [], line: 'Treatment records, yesterday: all 1 products have a rate.' });
    await use('2003-12-21', '2003-12-21T18:00:00Z', { application_method: 'spot_treatment' });
    await use('2003-12-02', '2003-12-22T03:00:00Z'); // closed out late, still yesterday evening here
    await use('2003-12-21', '2003-12-22T08:00:00Z'); // saved this morning: tomorrow's to name
    expect((await daily('number_rates')).line).toBe('Treatment records, yesterday: 2 of 3 products logged with no rate (Sample Spray).');
    expect((await daily('number_rates', new Date('2003-12-23T10:30:00Z'))).line).toBe('Treatment records, yesterday: 1 of 1 products logged with no rate (Sample Spray).');
    expect((await check('number_rates')).line).toBe('Treatment records, 7 days: 4 of 5 products logged with no rate (Sample Spray).');
  });

  test('sales tax, daily: only the bills made yesterday', async () => {
    await trx('customers').where({ id: customer_id }).update({ property_type: 'commercial' });
    await bill({ service_type: 'Quarterly Pest Control Service' }); // Dec 10
    expect(await daily('number_tax')).toEqual({ off: false, rows: [], line: 'Sales tax, yesterday: all 0 bills have a property type, and the commercial ones their tax.' });
    const id = await bill({ service_type: 'Quarterly Pest Control Service', created_at: '2003-12-22T03:00:00Z' });
    expect(await daily('number_tax')).toEqual({ off: true, rows: [{ kind: 'no_tax', table: 'invoices', id }], line: 'Sales tax, yesterday: 1 bill for a commercial property with no tax, about $7 (Sample Customer).' });
    expect((await daily('number_tax', new Date('2003-12-23T10:30:00Z'))).off).toBe(false);
  });

  test('prepaid plans: the first visit counts without a link, and the year booked on it beside the shares is named', async () => {
    const annual_prepay_term_id = await paidYear();
    const first = await visit('2003-06-01', {}, 100);
    await visit('2003-09-01', { annual_prepay_term_id }, 100);
    await visit('2003-12-01', { annual_prepay_term_id }, 100);
    const last = await visit('2004-03-01', { annual_prepay_term_id, status: 'pending' });
    expect(await check('number_prepaid')).toEqual({ off: false, rows: [], line: 'Prepaid plans: all 1 match the visits sold and paid.' });
    await trx('job_costs').where({ scheduled_service_id: first }).update({ revenue: 400 });
    await trx('scheduled_services').where({ id: last }).update({ status: 'cancelled' });
    expect((await check('number_prepaid')).line).toBe("Prepaid plans: 1 with fewer visits done and booked than were sold (Sample Customer); 1 with $300 more in the job costs than their visits' share of the year (Sample Customer).");
  });

  test('prepaid plans: another service of the same line is not the plan, and a short year booked twice is named', async () => {
    const lawn = 'Monthly Lawn Care Service';
    await paidYear({ coverage_visit_count: 2, coverage_service_type: lawn });
    await visit('2003-07-01', { service_type: lawn }, 200);
    const second = await visit('2003-08-01', { service_type: lawn }, 200);
    await visit('2003-09-01', { service_type: 'Lawn Aeration Service' }, 300);
    expect((await check('number_prepaid')).off).toBe(false);
    await trx('job_costs').where({ scheduled_service_id: second }).update({ revenue: 400 });
    expect((await check('number_prepaid')).line).toBe("Prepaid plans: 1 with $200 more in the job costs than their visits' share of the year (Sample Customer).");
  });

  test('prepaid plans: a visit of the year booked after its last day is still one they get, a cancelled one is not', async () => {
    const annual_prepay_term_id = await paidYear({ coverage_visit_count: 2 });
    await visit('2003-07-01', { annual_prepay_term_id }, 200);
    const late = await visit('2004-06-20', { annual_prepay_term_id, status: 'pending' });
    expect((await check('number_prepaid')).off).toBe(false);
    await trx('scheduled_services').where({ id: late }).update({ status: 'cancelled' });
    expect((await check('number_prepaid')).rows).toEqual([{ kind: 'short', table: 'annual_prepay_terms', id: annual_prepay_term_id }]);
  });

  test('prepaid plans: two homes on the same plan keep their own visits', async () => {
    const homes = [randomUUID(), randomUUID()];
    for (const [i, id] of homes.entries()) await trx('customer_properties').insert({ id, customer_id, address_line1: `${i} Sample St`, city: 'Bradenton', zip: '34201', is_primary: i === 0 });
    const plans = [await paidYear({ coverage_visit_count: 2 }), await paidYear({ coverage_visit_count: 2 })];
    for (const [i, property_id] of homes.entries()) {
      await visit('2003-07-01', { property_id }, 200); // the first one often has no link
      await visit('2003-10-01', { property_id, annual_prepay_term_id: plans[i] }, 200);
    }
    expect(await check('number_prepaid')).toEqual({ off: false, rows: [], line: 'Prepaid plans: all 2 match the visits sold and paid.' });
  });

  test('prepaid plans: an ended year still short is named, and so is unbilled work before the next one', async () => {
    await paidYear({ term_start: '2002-07-01', term_end: '2003-06-30', coverage_visit_count: 2 });
    await paidYear({ term_start: '2003-08-01', term_end: '2004-07-31', coverage_visit_count: 1 });
    await visit('2003-02-01', {}, 200);
    await visit('2003-07-10');
    await visit('2003-09-01', {}, 400);
    expect((await check('number_prepaid')).line).toBe('Prepaid plans: 1 with fewer visits done and booked than were sold (Sample Customer); 1 visit after the paid year ended, with no bill (Sample Customer).');
  });

  test('prepaid plans: work after the paid year with no bill is named, a billed visit is not', async () => {
    await paidYear({ term_start: '2002-11-01', term_end: '2003-10-31', coverage_visit_count: 1 });
    await visit('2003-02-01', {}, 400);
    await bill({ scheduled_service_id: await visit('2003-11-05') });
    expect((await check('number_prepaid')).off).toBe(false);
    await visit('2003-12-05');
    expect((await check('number_prepaid')).line).toBe('Prepaid plans: 1 visit after the paid year ended, with no bill (Sample Customer).');
  });

  test('sales tax: a commercial property is judged by its own type, lawn work is not taxed, and no type cannot be judged', async () => {
    const [property_id, home] = [randomUUID(), randomUUID()];
    await trx('customer_properties').insert({ id: property_id, customer_id, address_line1: '1 Sample St', city: 'Bradenton', zip: '34201', property_type: 'commercial' });
    await trx('customer_properties').insert({ id: home, customer_id, address_line1: '2 Sample St', city: 'Bradenton', zip: '34201', property_type: 'single_family', is_primary: false });
    await bill({ scheduled_service_id: await visit('2003-12-10', { property_id: home }) });
    await bill({ scheduled_service_id: await visit('2003-12-10', { property_id, service_type: 'Lawn Care Service' }) });
    await bill({ scheduled_service_id: await visit('2003-12-10', { property_id }), tax_amount: 7 });
    expect(await check('number_tax')).toEqual({ off: false, rows: [], line: 'Sales tax, 90 days: all 3 bills have a property type, and the commercial ones their tax.' });
    // Taxed only at a business: the customer's own card has no type, so the property has to say it.
    await bill({ scheduled_service_id: await visit('2003-12-10', { property_id, service_type: 'Monthly Mosquito Control Service' }) });
    await bill();
    const { line } = await check('number_tax');
    expect(line).toContain('1 bill for a commercial property with no tax, about $7 (Sample Customer)');
    expect(line).toContain('1 of 5 bills with no property type on file');
  });

  test('sales tax: a bill on no visit is judged by its own service or title', async () => {
    await trx('customers').where({ id: customer_id }).update({ property_type: 'commercial' });
    await bill({ title: 'Lawn Care Service' });
    expect((await check('number_tax')).off).toBe(false);
    await bill({ title: 'Lawn Care Service', service_type: 'Quarterly Pest Control Service' });
    expect((await check('number_tax')).line).toContain('1 bill for a commercial property with no tax');
  });
});
