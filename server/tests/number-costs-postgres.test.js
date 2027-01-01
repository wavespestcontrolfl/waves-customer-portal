// Costs and margins against a second record, and the daily save of the Margins screen, on real PostgreSQL (one rolled-back
// transaction per test). All names and numbers are synthetic. No network, no spend, no customer.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');
const { COST_CHECKS } = require('../services/number-costs');
const { saveMarginDay } = require('../services/margin-days');

jest.setTimeout(60000);
const NOW = new Date('2003-12-20T10:30:00Z');

postgres('costs and margins against a second record (live Postgres)', () => {
  let database;
  let trx;
  let customer_id;
  let technician_id;

  beforeAll(() => {
    const target = new URL(process.env.DATABASE_URL);
    const local = ['localhost', '127.0.0.1'].includes(target.hostname);
    if (!local || !(target.pathname === '/waves_test' || /^\/waves_qa_[a-f0-9]{32}$/.test(target.pathname))) throw new Error('Use the isolated test database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  afterAll(async () => { if (database) await database.destroy(); });
  beforeEach(async () => {
    trx = await database.transaction();
    await trx('job_costs').del();
    await trx('service_margin_days').del();
    await trx('pricing_config').insert({ config_key: 'global_labor_rate', name: 'Labor', category: 'global', data: JSON.stringify({ value: 32.035 }) }).onConflict('config_key').merge(['data']);
    [customer_id, technician_id] = [randomUUID(), randomUUID()];
    await trx('customers').insert({ id: customer_id, first_name: 'Sample', last_name: 'Customer', phone: '+19415550142' });
    await trx('technicians').insert({ id: technician_id, name: 'Sample Tech' });
  });
  afterEach(() => trx.rollback());

  const check = (key, now = NOW) => COST_CHECKS.find(([name]) => name === key)[2](trx, now);
  const visit = async (service_date, service_type, costs = {}) => {
    const [scheduled_service_id, id] = [randomUUID(), randomUUID()];
    await trx('scheduled_services').insert({ id: scheduled_service_id, customer_id, scheduled_date: service_date, service_type, status: 'completed' });
    if (costs) {
      await trx('job_costs').insert({
        id, scheduled_service_id, customer_id, technician_id, service_date, service_type, revenue: 100, products_cost: 5, labor_cost: 0, drive_cost: 0, total_cost: 5, products_used: '[]', ...costs,
      });
    }
    return { id, scheduled_service_id };
  };
  const expense = async (name, amount, fields = {}) => {
    const category = name && await trx('expense_categories').where({ name }).first('id');
    await trx('expenses').insert({ category_id: category?.id ?? null, description: 'Sample bill', vendor_name: 'Sample vendor', amount, tax_deductible_amount: amount, expense_date: '2003-11-10', tax_year: 2003, ...fields });
  };
  const store = (office_cost, month = '2003-11-01') => trx('monthly_financial_snapshots').insert({ month, completed_job_revenue: 0, cash_revenue: 0, office_cost, owner_allowance: 40, paid_stops: 0, net_income: 0 });

  test('office cost: the three screens agree, home use left out, and a month stored under an old rule is named', async () => {
    await expense('AI Tools', 100);
    await expense('Office Expenses', 20);
    await expense('Utilities', 80, { tax_deductible_amount: 50 });
    await expense('Home Office', 900);
    if (!(await trx('expense_categories').where({ name: 'Rent' }).first('id'))) await trx('expense_categories').insert({ name: 'Rent' }); // made on the live books, not by a migration
    await expense('Rent', 500); // the office
    await expense('Supplies', 300);
    await expense('Software & Technology', 7, { scheduled_service_id: (await visit('2003-11-10', 'Lawn Care Service', { total_cost: 12 })).scheduled_service_id }); // on a visit, still an office bill
    await store(717);
    expect(await check('number_office')).toEqual({ off: false, rows: [], line: 'Office cost in 2003-11: the screens agree on $677.00.' });
    await trx('monthly_financial_snapshots').where({ month: '2003-11-01' }).update({ office_cost: 1147 });
    expect(await check('number_office')).toMatchObject({ off: true, line: 'Office cost in 2003-11: the screens differ (Margins $677.00, Costs $677.00, the saved month $1,107.00).' });
  });

  test('office cost: a month is judged from the 2nd, once it is stored, and one never stored is named', async () => {
    await store(40);
    expect((await check('number_office', new Date('2004-01-02T10:30:00Z'))).line).toContain('2003-11: the screens agree');
    await store(40, '2003-12-01');
    expect((await check('number_office', new Date('2004-01-02T11:00:00Z'))).line).toContain('2003-12: the screens agree');
    await trx('monthly_financial_snapshots').where({ month: '2003-12-01' }).del();
    expect(await check('number_office', new Date('2004-01-03T10:30:00Z'))).toMatchObject({ off: true, line: 'Office cost in 2003-12: the month was not saved.' });
  });

  test('every expense: a new category, or a bill with none, is reported until someone places it', async () => {
    await expense('AI Tools', 100);
    await expense('Interest', 30);
    await expense('Utilities', 80, { tax_deductible_amount: 50 });
    await expense('Supplies', 300);
    expect(await check('number_expenses')).toEqual({ off: false, rows: [], line: 'Every expense in 2003-11: all $510.00 booked is on the Costs screen, in a named place.' });
    await trx('expense_categories').insert({ name: 'Sample new category' });
    await expense('Sample new category', 60);
    await expense(null, 5);
    const found = await check('number_expenses');
    expect(found.off).toBe(true);
    expect(found.line).toContain('Sample new category $60.00');
    expect(found.line).toContain('no category $5.00');
  });

  test('every expense: the bank payment of a pay run counts only while pay runs are not the wages', async () => {
    const live = process.env.GATE_PNL_PAY_RUN_WAGES;
    try {
      await expense('AI Tools', 100);
      await expense('Payroll (counted from pay runs)', 700);
      process.env.GATE_PNL_PAY_RUN_WAGES = 'true';
      expect((await check('number_expenses')).line).toContain('all $100.00 booked');
      process.env.GATE_PNL_PAY_RUN_WAGES = 'false';
      expect((await check('number_expenses')).line).toContain('all $800.00 booked');
    } finally {
      if (live === undefined) delete process.env.GATE_PNL_PAY_RUN_WAGES; else process.env.GATE_PNL_PAY_RUN_WAGES = live;
    }
  });

  test('margins: a month that moved with the very same visits is named, a changed visit is not', async () => {
    const lawn = await visit('2003-11-10', 'Lawn Care Service', { products_cost: 40, total_cost: 40 });
    const pest = await visit('2003-11-11', 'Pest Control Service');
    expect(await check('number_margins')).toMatchObject({ off: false, line: expect.stringContaining('no earlier day is saved to compare with yet') });
    await saveMarginDay({ db: trx, now: new Date('2003-12-19T10:35:00Z') });
    expect(await check('number_margins')).toEqual({ off: false, rows: [], line: 'Margins, 3 months: the services add up to the job costs, and no month moved since 2003-12-19.' });
    expect(await check('number_margins', new Date('2003-12-22T10:30:00Z'))).toMatchObject({ off: true, line: expect.stringContaining('no figures saved since 2003-12-19') });
    await trx('job_costs').where({ id: lawn.id }).update({ products_cost: 44.99, total_cost: 44.99 });
    expect((await check('number_margins')).off).toBe(false);
    await trx('job_costs').where({ id: lawn.id }).update({ products_cost: 45, total_cost: 45 }); // five points exactly
    await saveMarginDay({ db: trx, now: NOW }); // a late email still compares with the day before
    await trx('job_costs').where({ id: pest.id }).del(); // one visit out, a dearer one in: still one visit
    await visit('2003-11-12', 'Pest Control Service', { products_cost: 60, total_cost: 60 });
    expect(await check('number_margins')).toMatchObject({ off: true, line: expect.stringMatching(/^Margins, 3 months: Lawn in 2003-11 went from \d+% to \d+% with the same visits\.$/) });
    await trx('job_costs').where({ id: lawn.id }).update({ revenue: 0 });
    expect((await check('number_margins')).line).toMatch(/Lawn in 2003-11 went from \d+% to nothing billed with the same visits/);
  });

  test('a second save on one day replaces the first, a service with no visit left included', async () => {
    const lawn = await visit('2003-11-10', 'Lawn Care Service');
    await visit('2003-11-10', 'Pest Control Service');
    expect(await saveMarginDay({ db: trx, now: NOW })).toBe(2);
    await trx('job_costs').where({ id: lawn.id }).del();
    await saveMarginDay({ db: trx, now: NOW });
    expect(await trx('service_margin_days').select('month', 'service_key', 'visits', 'billed')).toEqual([{ month: '2003-11', service_key: 'pest', visits: 1, billed: '100.00' }]);
  });

  test('finished visits: one with no costs, none of the products it should have, or a stale price is named, without the customer', async () => {
    await trx('service_product_usage').del();
    await visit('2003-12-18', 'Lawn Care Service');
    await visit('2003-12-18', 'WDO Inspection Service', { products_cost: 0 }); // uses none
    await visit('2003-12-01', 'Lawn Care Service', { products_cost: 0 }); // older than a week
    await visit('2003-12-20', 'Lawn Care Service', null); // today: its costs can still come
    await visit('2003-12-18', 'Rodent Trapping Follow-Up', { products_cost: 0 }); // the traps are already set
    const declined = await visit('2003-12-18', 'Lawn Care Service', { products_cost: 0 }); // nothing was applied
    const [record] = await trx('service_records').insert({ scheduled_service_id: declined.scheduled_service_id, customer_id, technician_id, service_date: '2003-12-18', service_type: 'Lawn Care Service', status: 'completed', structured_notes: JSON.stringify({ visitOutcome: 'customer_declined' }) }).returning('id');
    await trx('job_costs').where({ id: declined.id }).update({ service_record_id: record.id });
    expect((await check('number_costed')).off).toBe(false);
    await trx('service_records').where({ id: record.id }).update({ structured_notes: JSON.stringify({ visitOutcome: 'completed', noPesticideApplied: true }) });
    // Costs typed in against the visit's record, not the visit.
    const typed = await visit('2003-12-17', 'Pest Control Service', null);
    const service_record_id = randomUUID();
    await trx('service_records').insert({ id: service_record_id, scheduled_service_id: typed.scheduled_service_id, customer_id, technician_id, service_date: '2003-12-17', service_type: 'Pest Control Service', status: 'completed' });
    await trx('job_costs').insert({ customer_id, service_record_id, service_date: '2003-12-17', service_type: 'Pest Control Service', products_cost: 5, total_cost: 5 });
    expect(await check('number_costed')).toEqual({ off: false, rows: [], line: 'Costs of finished visits: every visit has its costs and products, at prices that are up to date.' });

    await visit('2003-12-16', 'Mosquito Service', null);
    await visit('2003-12-13', 'Rodent Trapping Service', { service_date: '2002-12-13' }); // costed on a day Margins does not read
    await visit('2003-12-15', 'Pest Control Service', { products_cost: 0 });
    await trx('job_costs').insert({ customer_id, service_date: '2003-12-14', service_type: null, products_cost: 0, total_cost: 5 }); // typed in with no name
    const product_id = randomUUID();
    await trx('products_catalog').insert({ id: product_id, name: 'Sample feed', best_price: 9, best_price_status: 'stale' });
    const free = randomUUID();
    await trx('products_catalog').insert({ id: free, name: 'Sample sticker' });
    await visit('2003-12-14', 'Lawn Care Service', { products_used: JSON.stringify([{ product_id, qty: 1, unit: 'oz', line: 5 }, { product_id: free, qty: 1, unit: 'each', line: 0 }]) });
    // On a pest list no visit has used yet, and on a list of amounts for one station, which has no plan.
    const [planned, station] = [randomUUID(), randomUUID()];
    await trx('products_catalog').insert([{ id: planned, name: 'Sample spray' }, { id: station, name: 'Sample station' }]);
    await trx('service_product_usage').insert([{ service_type: 'Quarterly Pest Control', product_id: planned, usage_amount: 1, usage_unit: 'fl_oz' }, { service_type: 'Termite Bait', product_id: station, usage_amount: 1, usage_unit: 'station' }]);
    expect(await check('number_costed')).toMatchObject({ off: true, rows: expect.arrayContaining([{ kind: 'no_costs', table: 'scheduled_services', id: expect.any(String) }]), line: 'Costs of finished visits: 2 finished but not on Margins, with no costs or costs it cannot count (Mosquito Service 2003-12-16, Rodent Trapping Service 2003-12-13); '
      + '2 in the last week with no product cost (Pest Control Service 2003-12-15, Visit 2003-12-14); 1 used products with no price, now or on some visits (Sample sticker); 1 used products with an out-of-date price (Sample feed); 1 products on a service plan with no price, or a rate that cannot be priced (Sample spray).' });
  });

  test('a visit that counts another amount than its own bill is named, a setup fee on the bill or a void bill is not', async () => {
    const LAWN = 'Lawn Care Service';
    const bill = async (date, revenue, amount, fields = {}) => {
      const { scheduled_service_id } = await visit(date, LAWN, { revenue });
      await trx('invoices').insert({
        token: randomUUID(), invoice_number: `SAMPLE-${randomUUID().slice(0, 8)}`, customer_id, scheduled_service_id, status: 'paid', service_date: date, subtotal: amount, total: amount,
        line_items: JSON.stringify([{ description: LAWN, quantity: 1, unit_price: amount, amount }]), ...fields,
      });
      return scheduled_service_id;
    };
    await bill('2003-12-01', 100, 100);
    await bill('2003-12-02', 100, 100.99); // each screen rounds on its own
    await bill('2003-12-03', 100, 199, { line_items: JSON.stringify([{ description: LAWN, amount: 100 }, { description: 'One-time setup fee', amount: 99 }]) });
    await bill('2003-12-04', 100, 60, { status: 'void' });
    await visit('2003-12-05', LAWN); // no bill: the Billing recovery list has it
    await bill('2003-09-30', 0, 75); // before the three months
    expect(await check('number_visit_bills')).toEqual({ off: false, rows: [], line: 'Visits against their bills, 3 months: no visit counts another amount than its bill.' });
    const unpaid = await bill('2003-12-06', 0, 60.75);
    const dearer = await bill('2003-12-07', 90, 80, { discount_amount: 10 });
    await trx('scheduled_services').where({ id: dearer }).update({ estimated_price: 90 }); // its price agrees, its bill does not
    expect(await check('number_visit_bills')).toEqual({
      off: true,
      rows: [dearer, unpaid].map((id) => ({ kind: 'not_its_bill', table: 'scheduled_services', id })),
      line: `Visits against their bills, 3 months: 2 of 7 count another amount than their bill (${LAWN} 2003-12-07 counted $90.00 and was billed $70.00, ${LAWN} 2003-12-06 counted $0.00 and was billed $60.75).`,
    });
  });
});
