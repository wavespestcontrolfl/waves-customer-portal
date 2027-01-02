// Real migrated PostgreSQL, synthetic rows, rolled back after every test. Runs in the existing DB-gated CI step.
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const { fuelCharges, truckUse, vanCosts, oneTruck, truckDays, fillTripGallons } = require('../services/vehicle-mileage');

describeDb('truck miles, gallons and fuel dollars', () => {
  let database;
  let trx;
  let rows = 0;
  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    if (!['localhost', '127.0.0.1'].includes(new URL(connection).hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    trx = await database.transaction();
    require('../models/db').connection = trx;
  });
  afterEach(() => trx.rollback());
  afterAll(() => database.destroy());

  const JULY = { from: '2031-07-01', to: '2031-07-31' };
  const truck = async (name) => (await trx('equipment').insert({ name, category: 'vehicle' }).returning('id'))[0].id;
  const trip = (equipmentId, day, miles, gallons, fields = {}) => trx('mileage_log').insert({ equipment_id: equipmentId, trip_date: day, distance_miles: miles, fuel_consumed_gal: gallons, is_business: false, purpose: 'unclassified', ...fields });
  const charge = (day, amount, fields = {}) => {
    rows += 1;
    return trx('bank_transactions').insert({ account_label: 'sample-card', account_type: 'card', txn_date: day, description: 'SHELL OIL 0001', amount, direction: 'debit', row_hash: `fx-fuel-${rows}`, ...fields });
  };

  test('counts gas station charges, takes off refunds, and leaves out personal ones and anything booked as something else', async () => {
    const [meals] = await trx('expense_categories').insert({ name: 'Sample meals' }).returning('id');
    const [lunch] = await trx('expenses').insert({ description: 'Synthetic', amount: 9, expense_date: '2031-07-04', category_id: meals.id }).returning('id');
    await charge('2031-07-01', 50, { description: 'SHELL 0001' });
    await charge('2031-07-02', 60, { description: 'CIRCLEK 0002' });
    await charge('2031-07-03', 10, { direction: 'credit' });
    await charge('2031-07-04', 9, { matched_expense_id: lunch.id, status: 'matched_expense' });
    await charge('2031-07-08', 9, { direction: 'credit', status: 'refund_applied', suggestion: { refundAppliedTo: lunch.id } });
    await charge('2031-07-05', 30, { status: 'ignored', suggestion: { ignore: true } });
    await charge('2031-07-06', 31, { suggestion: { personal: true } });
    await charge('2031-07-07', 500, { description: 'SITEONE LANDSCAPE' });
    await charge('2031-08-01', 70);
    expect((await truckUse(JULY, trx)).fuelCost).toBe(100);
    expect(await fuelCharges(JULY, trx)).toHaveLength(3);
  });

  test('sets booked gas and upkeep beside the miles and the cost cards, from the first day a trip was logged', async () => {
    await trx('mileage_log').del();
    const named = async (name) => (await trx('expense_categories').where({ name }).first('id'))?.id || (await trx('expense_categories').insert({ name }).returning('id'))[0].id;
    const [vehicle, meals] = [await named('Vehicle Expenses'), await named('Sample meals')];
    const book = (expense_date, amount, vendor_name, category_id = vehicle) => trx('expenses').insert({ description: 'Synthetic', vendor_name, amount, expense_date, category_id });
    const costs = (from) => vanCosts({ from, to: '2031-07-31' }, null, trx);
    await book('2031-06-20', 900, 'Shell'); // before any trip was logged
    await book('2031-07-05', 40, 'Shell');
    await book('2031-07-31', 20, 'Costco Gas');
    await book('2031-07-08', 15, 'Sample tire shop');
    await book('2031-07-09', 12, 'Wawa', meals);
    await book('2031-08-01', 70, 'Shell');
    expect(await costs('2031-07-01')).toEqual({ since: null, miles: 0, gas: 60, upkeep: 15, target: null });
    const [one, two] = [await truck('Sample one'), await truck('Sample two')];
    const card = (equipment_id, effective_date, fuel_per_mile, upkeep_per_mile) => trx('vehicle_cost_cards').insert({ equipment_id, effective_date, fuel_per_mile, upkeep_per_mile });
    await trip(one, '2031-07-02', 300, 20);
    await trip(two, '2031-07-31', 100, 5);
    await trip(two, '2031-08-01', 999, 50);
    await card(one, '2031-01-01', 0.9, 0.9);
    await card(one, '2031-07-10', 0.2, 0.04);
    expect(await costs('2031-01-01')).toEqual({ since: '2031-07-02', miles: 400, gas: 60, upkeep: 15, target: null }); // the second truck has no card
    await card(two, '2031-07-01', 0.4, 0.08);
    const { target, ...rest } = await costs('2031-07-05');
    expect(rest).toEqual({ since: null, miles: 100, gas: 60, upkeep: 15 });
    expect(target).toEqual({ gas: 0.4, upkeep: 0.08 });
    const both = (await costs('2031-07-02')).target;
    expect([both.gas, both.upkeep].map((value) => Math.round(value * 1000) / 1000)).toEqual([0.25, 0.05]);
  });

  test('shares each month by the gallons burned that month, or by miles when a truck has no gallons', async () => {
    const [one, two] = [await truck('Sample one'), await truck('Sample two')];
    await trip(one, '2031-07-02', 100, 6);
    await trip(two, '2031-07-02', 100, 2);
    await trip(one, '2031-08-02', 90, 5);
    await trip(two, '2031-08-02', 10, null);
    await charge('2031-07-10', 80);
    await charge('2031-08-10', 100);
    const cost = async (days) => Object.fromEntries((await truckUse(days, trx)).trucks.filter(({ id }) => [one, two].includes(id)).map((t) => [t.name, t.total_fuel_cost]));
    expect(await cost(JULY)).toEqual({ 'Sample one': 60, 'Sample two': 20 });
    expect(await cost({ from: '2031-07-01', to: '2031-08-31' })).toEqual({ 'Sample one': 150, 'Sample two': 30 });
  });

  test('a charge splits the same way in a period that starts mid-month', async () => {
    const [one, two] = [await truck('Sample one'), await truck('Sample two')];
    await trip(one, '2031-07-01', 50, 5);
    await trip(two, '2031-07-20', 50, 5);
    await charge('2031-07-25', 100);
    const { trucks } = await truckUse({ from: '2031-07-16', to: '2031-08-14' }, trx);
    expect(trucks.map((t) => [t.name, t.total_miles, t.total_fuel_cost]).sort()).toEqual([['Sample one', 0, 50], ['Sample two', 50, 50]]);
  });

  test('miles per gallon uses only trips that have gallons, and a day shows its business share once every trip is marked', async () => {
    const id = await truck('Sample truck');
    await trip(id, '2031-07-01', 40, 2, { is_business: true, purpose: 'business', deduction_amount: 30 });
    await trip(id, '2031-07-01', 10, null, { purpose: 'personal' });
    await trip(id, '2031-07-02', 20, 2);
    expect(await oneTruck(id, trx)).toMatchObject({ total_miles: 70, business_miles: 40, personal_miles: 10, total_fuel_gallons: 4, avg_mpg: 15, total_irs_deduction: 30 });
    expect(await truckDays(id, {}, trx)).toEqual([
      expect.objectContaining({ log_date: '2031-07-02', total_miles: 20, fuel_gallons: 2, business_pct: null }),
      expect.objectContaining({ log_date: '2031-07-01', total_miles: 50, fuel_gallons: 2, business_pct: 80 }),
    ]);
  });

  test('an older trip that gets its gallons has its saved day and month totals worked out again', async () => {
    const id = await truck('Sample truck');
    await trip(id, '2031-05-06', 15, null, { vehicle_id: 'fx-imei', bouncie_trip_id: 'fx-old' });
    await trx('mileage_daily_summary').insert({ equipment_id: id, summary_date: '2031-05-06', total_miles: 15 });
    await trx('bouncie_webhook_log').insert({ event_type: 'trip-end', vehicle_imei: 'fx-imei', payload: { transactionId: 'fx-old', end: { fuelConsumed: 0.8 } } });
    await fillTripGallons(trx);
    for (const table of ['mileage_daily_summary', 'mileage_monthly_summary']) {
      const saved = await trx(table).where({ equipment_id: id });
      expect(saved.map((row) => [Number(row.total_miles), Number(row.fuel_consumed_gal), Number(row.avg_mpg)])).toEqual([[15, 0.8, 18.8]]);
    }
  });

  test("copies the gallons of a trip from Bouncie's trip-end event, and never over a reading it already has", async () => {
    const id = await truck('Sample truck');
    const ended = (tripId, fuelConsumed, imei = 'fx-imei') => trx('bouncie_webhook_log').insert({ event_type: 'trip-end', vehicle_imei: imei, payload: { transactionId: tripId, end: { fuelConsumed } } });
    const saved = (tripId, miles, gallons) => trip(id, '2031-07-01', miles, gallons, { vehicle_id: 'fx-imei', bouncie_trip_id: tripId });
    await saved('fx-new', 15, null);
    await saved('fx-kept', 15, 3);
    await saved('fx-other-truck', 15, null);
    await saved('fx-odd', 15, null);
    await ended('fx-new', 0.8);
    await ended('fx-kept', 9);
    await ended('fx-other-truck', 1, 'fx-imei-2');
    await ended('fx-odd', 'n/a');
    expect(await fillTripGallons(trx)).toBe(1);
    const read = await trx('mileage_log').where({ equipment_id: id }).select('bouncie_trip_id', 'fuel_consumed_gal', 'fuel_economy_mpg');
    expect(Object.fromEntries(read.map((r) => [r.bouncie_trip_id, r.fuel_consumed_gal && Number(r.fuel_consumed_gal)]))).toEqual({ 'fx-new': 0.8, 'fx-kept': 3, 'fx-other-truck': null, 'fx-odd': null });
    expect(Number(read.find((r) => r.bouncie_trip_id === 'fx-new').fuel_economy_mpg)).toBe(18.8);
  });
});
