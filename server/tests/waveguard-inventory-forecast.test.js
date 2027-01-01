// Exercise the real forecast, both HTTP handlers and the cron coordinator.
// Only persistence, plan lookup and auth are mocked; conversion/date math stay real.
jest.mock('../models/db', () => Object.assign(jest.fn(), { transaction: jest.fn() }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/waveguard-plan-engine', () => ({ buildPlanForService: jest.fn(), customerBillingModeColumnExists: jest.fn(async () => true) }));
jest.mock('../services/truck-split', () => ({ ...jest.requireActual('../services/truck-split'), splitTrucks: async () => null })); // one truck: truck-limits.db.test.js has two
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: jest.fn(), requireTechOrAdmin: jest.fn(), requireAdmin: jest.fn(),
}));

const db = require('../models/db');
const { buildPlanForService, customerBillingModeColumnExists } = require('../services/waveguard-plan-engine');
const { DEFAULT_FORECAST_DAYS, buildWaveGuardInventoryForecast, forecastForTechnician, runWaveGuardInventoryForecastCheck } = require('../services/waveguard-inventory-forecast');
const router = require('../routes/admin-inventory');

// Read-only query double: unexpected tables/writes fail instead of touching a DB.
function readQuery(rows) {
  const q = {};
  for (const method of ['leftJoin', 'whereBetween', 'whereNotIn', 'whereIn', 'where', 'select', 'orderBy']) {
    q[method] = jest.fn(() => q);
  }
  q.limit = jest.fn(async () => rows);
  return q;
}

function item(id, amount, amountUnit, inventory) {
  return { product: { id, name: id, inventory }, mix: { amount, amountUnit } };
}

async function get(path, query = {}, req = {}) {
  const route = router.stack.find((layer) => layer.route?.path === path && layer.route.methods.get);
  const res = { json: jest.fn() };
  const next = jest.fn();
  await route.route.stack[0].handle({ query, techRole: 'admin', ...req }, res, next);
  return { body: res.json.mock.calls[0]?.[0], next };
}

let visits;
let products;
beforeEach(() => {
  jest.resetAllMocks();
  customerBillingModeColumnExists.mockResolvedValue(true);
  // Fixed clock deliberately straddles UTC/ET dates; no freshness validator involved.
  jest.useFakeTimers().setSystemTime(new Date('2030-01-10T02:00:00Z'));
  visits = readQuery([
    { id: 'visit-1', scheduled_date: '2030-01-09' },
    { id: 'visit-2', scheduled_date: '2030-01-10' },
    { id: 'visit-3', scheduled_date: '2030-01-11' },
  ]);
  products = readQuery([]);
  db.mockImplementation((table) => {
    if (table === 'scheduled_services as ss') return visits;
    if (table === 'products_catalog') return products;
    throw new Error(`Unexpected table: ${table}`);
  });
  const stock = { unit: 'gal', onHand: 1, lowStockThreshold: 0.25 };
  buildPlanForService.mockImplementation(async (id) => {
    if (id === 'visit-3') throw new Error('Plan unavailable');
    const items = id === 'visit-2' ? [item('short', 96, 'fl_oz', stock)] : [
      item('short', 64, 'fl_oz', stock),
      item('warning', 96, 'fl_oz', stock),
      item('mismatch', 2, 'lb', { unit: 'gal', onHand: 10 }),
      item('untracked', 2, 'lb', { unit: 'lb', onHand: null }),
      item('ok', 1, 'lb', { unit: 'lb', onHand: 4 }),
      item('zero', 0, 'gal', stock),
    ];
    return { propertyGate: { serviceTier: 'Silver' }, mixCalculator: { items } };
  });
});
afterEach(() => jest.useRealTimers());

test('the day a product runs out follows the calendar when visit days come back as dates', async () => {
  // A Wednesday and a Thursday: compared as text, "Thu" comes first and the Wednesday visit looks like the last one.
  visits = readQuery([
    { id: 'visit-1', scheduled_date: new Date('2030-01-09T00:00:00Z') },
    { id: 'visit-2', scheduled_date: new Date('2030-01-10T00:00:00Z') },
  ]);
  const { products: [product] } = await buildWaveGuardInventoryForecast({ days: 2, limit: 20 });
  expect(product).toMatchObject({ productId: 'short', firstShortDate: '2030-01-10' });
  expect(product.appointments.map((visit) => visit.scheduledDate)).toEqual(['2030-01-09', '2030-01-10']);
});

test('forecast converts quantities, orders risks and preserves partial plan failures', async () => {
  const result = await buildWaveGuardInventoryForecast({ days: 2, limit: 20 });
  expect(result).toMatchObject({
    startDate: '2030-01-09', endDate: '2030-01-11', days: 2,
    serviceCount: 3, productCount: 5,
    statusCounts: { short: 1, warning: 1, unit_mismatch: 1, not_tracked: 1, ok: 1 },
    generatedAt: '2030-01-10T02:00:00.000Z',
    errors: [{ serviceId: 'visit-3', scheduledDate: '2030-01-11', customerName: 'Customer', message: 'Plan unavailable' }],
  });
  expect(result.products.map(({ productId, status, committedDemand, projectedRemaining, recommendedOrderQuantity }) =>
    [productId, status, committedDemand, projectedRemaining, recommendedOrderQuantity])).toEqual([
    ['short', 'short', 1.25, -0.25, 0.5],
    ['warning', 'warning', 0.75, 0.25, 0],
    ['mismatch', 'unit_mismatch', 0, 10, 0],
    ['untracked', 'not_tracked', 2, null, 2],
    ['ok', 'ok', 1, 3, 0],
  ]);
  expect(result.products[0]).toMatchObject({
    firstShortDate: '2030-01-10', priority: 'urgent', shortfall: 0.25,
    conversionConfidence: 'converted', targetStock: 1.5,
    appointments: [{ serviceId: 'visit-1', inventoryAmount: 0.5 }, { serviceId: 'visit-2', inventoryAmount: 0.75 }],
  });
  expect(result.products[2]).toMatchObject({
    unconvertedDemand: 2, unitMismatchCount: 1, conversionConfidence: 'needs_review', appointments: [],
    mismatchAppointments: [{ serviceId: 'visit-1', amount: 2, inventoryAmount: null }],
  });
  expect(visits.whereBetween).toHaveBeenCalledWith('ss.scheduled_date', ['2030-01-09', '2030-01-11']);
  expect(visits.whereIn).toHaveBeenCalledWith('c.waveguard_tier', ['Bronze', 'Silver', 'Gold', 'Platinum']);
  expect(visits.whereNotIn).toHaveBeenCalledWith('ss.status', ['completed', 'cancelled', 'canceled', 'void']);
  expect(visits.limit).toHaveBeenCalledWith(20);
  expect(db.transaction).not.toHaveBeenCalled();
});

test.each([
  ['lawn_archived_recipe_unavailable', 'The assigned archived recipe cannot be reproduced with the current products and rates. Review the assigned protocol and enter the actual work.'],
  ['lawn_protocol_unresolved', 'The appointment has no matching lawn protocol; suggested amounts are unavailable.'],
  ['lawn_property_unresolved', 'The saved turf profile does not prove this service property; suggested amounts are unavailable.'],
])('forecast reports an appointment the planner withheld (%s) instead of counting zero demand', async (code, message) => {
  visits = readQuery([{ id: 'visit-withheld', scheduled_date: '2030-01-10', first_name: 'Ada', last_name: 'Lovelace' }]);
  buildPlanForService.mockResolvedValue({
    mixCalculator: { items: [] },
    propertyGate: { serviceTier: 'Silver', blocks: [{ code, severity: 'block', message }] },
  });
  const result = await buildWaveGuardInventoryForecast({ days: 2, limit: 20 });
  expect(result.errors).toEqual([{ serviceId: 'visit-withheld', scheduledDate: '2030-01-10', customerName: 'Ada Lovelace', message }]);
  expect(result).toMatchObject({ serviceCount: 1, productCount: 0, products: [] });
});

test.each([
  ['per_visit', {}, true],
  ['one_time', {}, false],
  ['per_application', {}, true],
  ['one_time', { protocolKey: 'protocol', protocolVersion: '1', windowKey: 'june' }, true],
])('forecast counts a lingering-tier visit on an explicit %s lane only when the program predicate applies (per_visit with a tier is a program, owner 2026-10-26) (assignment %j → counted %s) (codex #4365 r7 P2)', async (billingMode, appointmentAssignment, counted) => {
  visits = readQuery([{ id: 'visit-lane', scheduled_date: '2030-01-10', first_name: 'Ada', last_name: 'Lovelace' }]);
  buildPlanForService.mockResolvedValue({
    propertyGate: { serviceTier: 'Silver', billingMode },
    appointmentAssignment,
    mixCalculator: { items: [item('short', 64, 'fl_oz', { unit: 'gal', onHand: 1, lowStockThreshold: 0.25 })] },
  });
  const result = await buildWaveGuardInventoryForecast({ days: 2, limit: 20 });
  expect(result.errors).toEqual([]);
  if (counted) {
    expect(result.productCount).toBe(1);
    expect(result.skippedNonProgram).toEqual([]);
  } else {
    expect(result.productCount).toBe(0);
    // Office-only lane stays out of the (technician-readable) response (codex #4365 r8 P2).
    expect(result.skippedNonProgram).toEqual([{ serviceId: 'visit-lane', scheduledDate: '2030-01-10', customerName: 'Ada Lovelace' }]);
  }
});

const laneWhereClause = (query) => {
  const clauses = query.where.mock.calls.map(([arg]) => arg).filter((arg) => typeof arg === 'function' && arg.name === 'programLane');
  if (!clauses.length) return null;
  const calls = [];
  const builder = {};
  for (const method of ['whereNull', 'orWhereNotIn', 'orWhere', 'whereNotNull']) {
    builder[method] = jest.fn((...args) => { calls.push([method, ...args]); if (method === 'orWhere' && typeof args[0] === 'function') args[0].call(builder); return builder; });
  }
  clauses[0].call(builder);
  return calls;
};

test('non-program lanes are excluded in SQL before the limit when the column exists (codex #4365 r8 P2)', async () => {
  await buildWaveGuardInventoryForecast({ days: 2, limit: 20 });
  const calls = laneWhereClause(visits);
  expect(calls).toEqual([
    ['whereNull', 'c.billing_mode'],
    ['orWhereNotIn', 'c.billing_mode', ['one_time']],
    ['orWhere', expect.any(Function)],
    ['whereNotNull', 'ss.lawn_protocol_key'],
    ['whereNotNull', 'ss.lawn_protocol_version'],
    ['whereNotNull', 'ss.lawn_protocol_window_key'],
  ]);
  // The lane clause is applied before the limit consumes the window's slots.
  expect(visits.where.mock.invocationCallOrder.at(-1)).toBeLessThan(visits.limit.mock.invocationCallOrder[0]);
});

test('a caller\'s narrowing (the weekly buy list) is applied before the limit; without it nothing more is asked', async () => {
  await buildWaveGuardInventoryForecast({ days: 2, limit: 20 });
  expect(visits.whereNotIn).toHaveBeenCalledTimes(1);
  visits.whereNotIn.mockClear();
  visits.where.mockClear();
  await buildWaveGuardInventoryForecast({ days: 2, limit: 20, narrow: { excludeStatuses: ['rescheduled', 'skipped', 'no_show'], bookedOnly: true } });
  expect(visits.whereNotIn).toHaveBeenCalledWith('ss.status', ['rescheduled', 'skipped', 'no_show']);
  const narrowed = visits.whereNotIn.mock.invocationCallOrder.at(-1);
  expect(narrowed).toBeLessThan(visits.limit.mock.invocationCallOrder.at(-1));
  expect(visits.where.mock.invocationCallOrder.at(-1)).toBeLessThan(visits.limit.mock.invocationCallOrder.at(-1));
});

test('a legacy schema (no billing_mode column) adds no lane clause', async () => {
  customerBillingModeColumnExists.mockResolvedValue(false);
  await buildWaveGuardInventoryForecast({ days: 2, limit: 20 });
  expect(laneWhereClause(visits)).toBeNull();
});

test('forecast HTTP handler returns computed demand and forwards query bounds', async () => {
  const { body, next } = await get('/waveguard-forecast', { days: '2', limit: '20' });
  expect(next).not.toHaveBeenCalled();
  expect(body.forecast).toMatchObject({ days: 2, endDate: '2030-01-11', productCount: 5 });
  expect(body.forecast.products[0]).toMatchObject({ productId: 'short', committedDemand: 1.25, recommendedOrderQuantity: 0.5 });
  expect(visits.limit).toHaveBeenCalledWith(20);
  expect(db.transaction).not.toHaveBeenCalled();
});

test('small doses sum at full precision: 100 x 1 ml against gallon stock is 0.0264 gal, not 0.03 (metrics audit 2026-11-01)', async () => {
  visits = readQuery(Array.from({ length: 100 }, (_, i) => ({ id: `dose-${i}`, scheduled_date: '2030-01-10' })));
  buildPlanForService.mockResolvedValue({
    propertyGate: { serviceTier: 'Silver' },
    mixCalculator: { items: [item('igr', 1, 'ml', { unit: 'gal', onHand: 0.0265 })] },
  });
  const result = await buildWaveGuardInventoryForecast({ days: 2, limit: 200 });
  expect(result.products).toHaveLength(1);
  expect(result.products[0]).toMatchObject({ committedDemand: 0.0264, projectedRemaining: 0.0001, status: 'ok', firstShortDate: null });
  expect(result.products[0].appointments[0].inventoryAmount).toBeCloseTo(0.033814 / 128, 12);
});

test('float noise never makes exact stock short or hides a low-stock warning: 3 x 0.1 gal fits 0.3 gal on hand', async () => {
  visits = readQuery([0, 1, 2].map((i) => ({ id: `tenth-${i}`, scheduled_date: '2030-01-10' })));
  buildPlanForService.mockResolvedValue({
    propertyGate: { serviceTier: 'Silver' },
    mixCalculator: { items: [item('exact', 0.1, 'gal', { unit: 'gal', onHand: 0.3 })] },
  });
  const exact = await buildWaveGuardInventoryForecast({ days: 2, limit: 20 });
  expect(exact.products[0]).toMatchObject({ committedDemand: 0.3, projectedRemaining: 0, status: 'ok', firstShortDate: null, shortfall: 0 });

  visits = readQuery([{ id: 'tenth-0', scheduled_date: '2030-01-10' }]);
  buildPlanForService.mockResolvedValue({
    propertyGate: { serviceTier: 'Silver' },
    mixCalculator: { items: [item('threshold', 0.1, 'gal', { unit: 'gal', onHand: 0.4, lowStockThreshold: 0.3 })] },
  });
  const atThreshold = await buildWaveGuardInventoryForecast({ days: 2, limit: 20 });
  expect(atThreshold.products[0]).toMatchObject({ projectedRemaining: 0.3, status: 'warning' });
});

test.each([
  [{ days: 'abc' }, 'days must be a number from 1 to 90'],
  [{ limit: '7rows' }, 'limit must be a number from 1 to 300'],
])('a malformed forecast bound %j is a 400 with a message, not a failed date range (metrics audit 2026-11-01)', async (query, message) => {
  await expect(buildWaveGuardInventoryForecast(query)).rejects.toMatchObject({ statusCode: 400, isOperational: true, message });
  const { body, next } = await get('/waveguard-forecast', query);
  expect(body).toBeUndefined();
  expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400, message }));
  expect(visits.whereBetween).not.toHaveBeenCalled();
});

test('numeric forecast bounds are held to their range, as before', async () => {
  const result = await buildWaveGuardInventoryForecast({ days: '500', limit: '2.9' });
  expect(result.days).toBe(90);
  expect(visits.limit).toHaveBeenCalledWith(2);
});

test('forecast defaults to a one-week window when no days are given (owner 2026-10-26)', async () => {
  expect(DEFAULT_FORECAST_DAYS).toBe(7);
  const result = await buildWaveGuardInventoryForecast({ limit: 20 });
  expect(result).toMatchObject({ startDate: '2030-01-09', endDate: '2030-01-16', days: 7 });
  expect(visits.whereBetween).toHaveBeenCalledWith('ss.scheduled_date', ['2030-01-09', '2030-01-16']);
});

test('forecast and unit-review routes default to the one-week window', async () => {
  const forecast = await get('/waveguard-forecast');
  expect(forecast.next).not.toHaveBeenCalled();
  expect(forecast.body.forecast).toMatchObject({ days: 7, endDate: '2030-01-16' });
  visits.whereBetween.mockClear();
  const review = await get('/unit-review');
  expect(review.next).not.toHaveBeenCalled();
  expect(visits.whereBetween).toHaveBeenCalledWith('ss.scheduled_date', ['2030-01-09', '2030-01-16']);
});

test('unit-review HTTP handler keeps only mismatches from the computed forecast', async () => {
  const { body, next } = await get('/unit-review', { days: '2', limit: '20' });
  expect(next).not.toHaveBeenCalled();
  expect(body).toMatchObject({ products: [], forecastError: null, counts: { products: 0, forecastRows: 1 } });
  expect(body.forecastRows).toEqual([{
    productId: 'mismatch', productName: 'mismatch', inventoryUnit: 'gal', demandUnit: 'lb',
    unconvertedDemand: 2, unitMismatchCount: 1,
    appointments: [expect.objectContaining({ serviceId: 'visit-1', inventoryAmount: null, unit: 'lb' })],
  }]);
  expect(visits.limit).toHaveBeenCalledWith(20);
  expect(db.transaction).not.toHaveBeenCalled();
});

test('forecast failures propagate on the forecast route but preserve the unit-review catalog', async () => {
  const failure = new Error('Forecast read unavailable');
  visits.limit.mockRejectedValue(failure);
  products.limit.mockResolvedValue([{ id: 'catalog-1', name: 'Untracked product', inventory_unit: 'bottle' }]);
  const forecast = await get('/waveguard-forecast');
  expect(forecast.body).toBeUndefined();
  expect(forecast.next).toHaveBeenCalledWith(failure);
  const review = await get('/unit-review');
  expect(review.next).not.toHaveBeenCalled();
  expect(review.body).toMatchObject({ forecastRows: [], forecastError: failure.message, counts: { products: 1, forecastRows: 0 } });
  expect(review.body.products).toHaveLength(1);
});

test('cron runs forecast and deduplicated alert writes on its locked transaction', async () => {
  const alert = {};
  for (const method of ['insert', 'onConflict', 'merge']) alert[method] = jest.fn(() => alert);
  alert.returning = jest.fn(async () => [{ id: 'alert-1' }]);
  const trx = jest.fn((table) => {
    if (table === 'scheduled_services as ss') return visits;
    if (table === 'admin_alerts') return alert;
    throw new Error(`Unexpected transaction table: ${table}`);
  });
  trx.raw = jest.fn(async () => undefined);
  trx.schema = { hasTable: jest.fn(async () => true) };
  db.transaction.mockImplementation(async (fn) => fn(trx));

  const result = await runWaveGuardInventoryForecastCheck({ days: 2, limit: 20 });
  expect(result).toMatchObject({ skipped: false, productCount: 5, serviceCount: 3, short: 1, alert: { alertId: 'alert-1', actionable: 4 } });
  expect(db).not.toHaveBeenCalled();
  expect(db.transaction).toHaveBeenCalledTimes(1);
  expect(trx.raw).toHaveBeenCalledWith('SELECT pg_advisory_xact_lock(hashtext(?))', ['waveguard-inventory-forecast-cron']);
  expect(trx.raw.mock.invocationCallOrder[0]).toBeLessThan(buildPlanForService.mock.invocationCallOrder[0]);
  // One schema probe per batch, passed to every plan build (codex #4365 r4 P2).
  expect(customerBillingModeColumnExists).toHaveBeenCalledTimes(1);
  expect(customerBillingModeColumnExists).toHaveBeenCalledWith(trx);
  const [[, { once }]] = buildPlanForService.mock.calls; // one reader for every visit: the shared tables are read one time
  expect(once).toEqual(expect.any(Function));
  expect(buildPlanForService.mock.calls).toEqual([
    ['visit-1', { db: trx, billingModeColumnExists: true, once }], ['visit-2', { db: trx, billingModeColumnExists: true, once }], ['visit-3', { db: trx, billingModeColumnExists: true, once }],
  ]);
  expect(alert.insert).toHaveBeenCalledWith(expect.objectContaining({ dedupe_key: 'waveguard_inventory_forecast', severity: 'high' }));
  expect(alert.onConflict).toHaveBeenCalledWith('dedupe_key');
  expect(alert.merge).toHaveBeenCalledWith(expect.objectContaining({ status: 'open', severity: 'high' }));
});

test('cron check defaults to the one-week window', async () => {
  const alert = {};
  for (const method of ['insert', 'onConflict', 'merge']) alert[method] = jest.fn(() => alert);
  alert.returning = jest.fn(async () => [{ id: 'alert-1' }]);
  const trx = jest.fn((table) => {
    if (table === 'scheduled_services as ss') return visits;
    if (table === 'admin_alerts') return alert;
    throw new Error(`Unexpected transaction table: ${table}`);
  });
  trx.raw = jest.fn(async () => undefined);
  trx.schema = { hasTable: jest.fn(async () => true) };
  db.transaction.mockImplementation(async (fn) => fn(trx));

  await runWaveGuardInventoryForecastCheck({ limit: 20 });
  expect(visits.whereBetween).toHaveBeenCalledWith('ss.scheduled_date', ['2030-01-09', '2030-01-16']);
  expect(alert.insert).toHaveBeenCalledWith(expect.objectContaining({
    description: expect.stringContaining('for 2030-01-09 through 2030-01-16.'),
  }));
});

describe('technician forecast (audit A2 / C1): product totals for all, names only on own visits', () => {
  const people = {
    'visit-1': { customer_id: 'cust-1', first_name: 'Pat', last_name: 'Example', city: 'Testville', waveguard_tier: 'Gold' },
    'visit-2': { customer_id: 'cust-2', first_name: 'Sam', last_name: 'Sample', city: 'Exampleton', waveguard_tier: 'Silver' },
    'visit-3': { customer_id: 'cust-3', first_name: 'Lee', last_name: 'Sample', city: 'Exampleton', waveguard_tier: 'Bronze' },
  };
  let ownQuery;
  beforeEach(() => {
    visits = readQuery([
      { id: 'visit-1', scheduled_date: '2030-01-09', ...people['visit-1'] },
      { id: 'visit-2', scheduled_date: '2030-01-10', ...people['visit-2'] },
      { id: 'visit-3', scheduled_date: '2030-01-11', ...people['visit-3'] },
    ]);
    // The technician's own current visits among the ids the forecast used.
    ownQuery = readQuery([]);
    ownQuery.select = jest.fn(async () => [{ id: 'visit-1' }]);
    db.mockImplementation((table) => {
      if (table === 'scheduled_services as ss') return visits;
      if (table === 'scheduled_services') return ownQuery;
      if (table === 'products_catalog') return products;
      throw new Error(`Unexpected table: ${table}`);
    });
  });
  const technician = { techRole: 'technician', technicianId: 'tech-1' };
  const customerFields = ['customerName', 'customerId', 'city', 'waveguardTier'];

  test('a technician keeps customer fields on the own visit only; every other visit loses them', async () => {
    const { body, next } = await get('/waveguard-forecast', { days: '2', limit: '20' }, technician);
    expect(next).not.toHaveBeenCalled();
    const shortRow = body.forecast.products.find((row) => row.productId === 'short');
    const own = shortRow.appointments.find((a) => a.serviceId === 'visit-1');
    const other = shortRow.appointments.find((a) => a.serviceId === 'visit-2');
    expect(own).toMatchObject({ customerName: 'Pat Example', customerId: 'cust-1', city: 'Testville', waveguardTier: 'Gold' });
    for (const field of customerFields) expect(other).not.toHaveProperty(field);
    // The visit itself still counts: date, amount and window stay.
    expect(other).toMatchObject({ serviceId: 'visit-2', scheduledDate: '2030-01-10', inventoryAmount: 0.75 });
    const mismatch = body.forecast.products.find((row) => row.productId === 'mismatch').mismatchAppointments[0];
    expect(mismatch).toMatchObject({ serviceId: 'visit-1', customerName: 'Pat Example' });
  });

  test('a technician sees no other customer name anywhere in the response, plan errors included', async () => {
    const { body } = await get('/waveguard-forecast', { days: '2', limit: '20' }, technician);
    const text = JSON.stringify(body);
    expect(text).not.toContain('Sam Sample');
    expect(text).not.toContain('Lee Sample');
    expect(text).not.toContain('Exampleton');
    expect(text).not.toContain('cust-2');
    expect(body.forecast.errors).toEqual([{ serviceId: 'visit-3', scheduledDate: '2030-01-11', message: 'Plan unavailable' }]);
  });

  test('product totals are the same for a technician and an admin', async () => {
    const tech = (await get('/waveguard-forecast', { days: '2', limit: '20' }, technician)).body.forecast;
    const admin = (await get('/waveguard-forecast', { days: '2', limit: '20' })).body.forecast;
    const totals = (forecast) => forecast.products.map(({ productId, status, committedDemand, unconvertedDemand, projectedRemaining, shortfall, recommendedOrderQuantity, firstShortDate }) =>
      ({ productId, status, committedDemand, unconvertedDemand, projectedRemaining, shortfall, recommendedOrderQuantity, firstShortDate }));
    expect(totals(tech)).toEqual(totals(admin));
    expect(tech.statusCounts).toEqual(admin.statusCounts);
    expect(tech.serviceCount).toBe(admin.serviceCount);
  });

  test('the own-visit lookup is the technician assignment scope', async () => {
    await get('/waveguard-forecast', { days: '2', limit: '20' }, technician);
    expect(ownQuery.where).toHaveBeenCalledWith('scheduled_services.technician_id', 'tech-1');
    expect(ownQuery.whereIn).toHaveBeenCalledWith('scheduled_services.id', expect.arrayContaining(['visit-1', 'visit-2', 'visit-3']));
  });

  test('an admin still gets every customer name and no scope lookup', async () => {
    const { body } = await get('/waveguard-forecast', { days: '2', limit: '20' });
    const shortRow = body.forecast.products.find((row) => row.productId === 'short');
    expect(shortRow.appointments.map((a) => a.customerName)).toEqual(['Pat Example', 'Sam Sample']);
    expect(body.forecast.errors[0]).toMatchObject({ customerName: 'Lee Sample' });
    expect(ownQuery.where).not.toHaveBeenCalled();
  });

  test('skipped non-program visits drop out unless they are the own visit', async () => {
    const forecast = {
      products: [],
      errors: [],
      skippedNonProgram: [
        { serviceId: 'visit-1', scheduledDate: '2030-01-09', customerName: 'Pat Example' },
        { serviceId: 'visit-2', scheduledDate: '2030-01-10', customerName: 'Sam Sample' },
      ],
    };
    const projected = await forecastForTechnician(forecast, { technicianId: 'tech-1' }, db);
    expect(projected.skippedNonProgram).toEqual([{ serviceId: 'visit-1', scheduledDate: '2030-01-09', customerName: 'Pat Example' }]);
  });

  test('the list of every visit read (serviceIds, for procurement) never reaches a technician: not the projection, not the route', async () => {
    const forecast = { products: [], errors: [], skippedNonProgram: [], serviceIds: ['visit-1', 'visit-2', 'visit-3'] };
    const projected = await forecastForTechnician(forecast, { technicianId: 'tech-1' }, db);
    expect(projected).not.toHaveProperty('serviceIds');
    const technician = { techRole: 'technician', technicianId: 'tech-1' };
    const { body } = await get('/waveguard-forecast', { days: '2', limit: '20' }, technician);
    expect(body.forecast).not.toHaveProperty('serviceIds');
    expect((await get('/waveguard-forecast', { days: '2', limit: '20' })).body.forecast.serviceIds).toEqual(['visit-1', 'visit-2', 'visit-3']);
  });
});

describe('visits whose plan gives no usable amounts (the weekly buy list warns instead of reading zero)', () => {
  const blocked = (code, items) => ({
    propertyGate: { serviceTier: 'Silver', billingMode: 'per_visit', blocks: [{ code, severity: 'block', message: code }] },
    appointmentAssignment: {},
    mixCalculator: { items },
  });
  const stock = { unit: 'gal', onHand: 1, lowStockThreshold: 0.25 };
  const run = async (plansById) => {
    visits = readQuery([{ id: 'v-a', scheduled_date: '2030-01-10' }, { id: 'v-b', scheduled_date: '2030-01-10' }, { id: 'v-c', scheduled_date: '2030-01-10' }, { id: 'v-d', scheduled_date: '2030-01-10' }]);
    buildPlanForService.mockImplementation(async (id) => plansById[id]);
    return buildWaveGuardInventoryForecast({ days: 2, limit: 20 });
  };

  test('every kind of block that leaves no amount is reported; a block that still gave an amount, and a plain empty visit, are not', async () => {
    const result = await run({
      'v-a': blocked('missing_lawn_area', [item('short', null, 'fl_oz', stock)]), // sqft missing: amounts are null
      'v-b': blocked('missing_protocol_visit', []), // no visit in the program: no lines at all
      'v-c': blocked('missing_nutrient_rate', [item('short', 64, 'fl_oz', stock)]), // blocked, but the amount is there
      'v-d': { propertyGate: { serviceTier: 'Silver', billingMode: 'per_visit', blocks: [] }, appointmentAssignment: {}, mixCalculator: { items: [] } }, // nothing planned, nothing wrong
    });
    expect(result.noUsablePlan).toEqual(['v-a', 'v-b']);
    expect(result.errors).toEqual([]);
    expect(result.products.find((row) => row.productId === 'short').appointments.map((a) => a.serviceId)).toEqual(['v-c']);
  });

  test('lines with no amount and no block still read as no usable plan (an unmatched product, a zero amount)', async () => {
    const result = await run({
      'v-a': { propertyGate: { serviceTier: 'Silver', billingMode: 'per_visit', blocks: [] }, appointmentAssignment: {}, mixCalculator: { items: [{ product: null, mix: { amount: 5 } }, item('short', 0, 'fl_oz', stock)] } },
      'v-b': blocked('x', [item('short', 64, 'fl_oz', stock)]),
      'v-c': blocked('x', [item('short', 64, 'fl_oz', stock)]),
      'v-d': blocked('x', [item('short', 64, 'fl_oz', stock)]),
    });
    expect(result.noUsablePlan).toEqual(['v-a']);
  });

  test('a visit planned for some lines only is reported as partial: the lines with no product, no rate or no amount are missing from its totals', async () => {
    const planned = (items) => ({ propertyGate: { serviceTier: 'Silver', billingMode: 'per_visit', blocks: [] }, appointmentAssignment: {}, mixCalculator: { items } });
    const result = await run({
      'v-a': planned([item('short', 64, 'fl_oz', stock), { product: null, mix: { amount: 5 } }]), // an unknown product
      'v-b': planned([item('short', 64, 'fl_oz', stock), item('warning', null, 'fl_oz', stock)]), // a line with no rate, so no amount
      'v-c': planned([item('short', 64, 'fl_oz', stock), item('warning', 32, 'fl_oz', stock)]), // complete
      'v-d': planned([item('short', 64, 'fl_oz', stock), item('warning', 0, 'fl_oz', stock)]), // a zero amount
    });
    expect(result.partialPlan).toEqual(['v-a', 'v-b', 'v-d']);
    expect(result.noUsablePlan).toEqual([]);
  });

  test('the technician projection never carries the ids, as with serviceIds', async () => {
    const projected = await forecastForTechnician({ products: [], errors: [], skippedNonProgram: [], serviceIds: ['v-a'], noUsablePlan: ['v-a'], partialPlan: ['v-a'] }, { technicianId: 'tech-1' }, db);
    expect(projected).not.toHaveProperty('noUsablePlan');
    expect(projected).not.toHaveProperty('partialPlan');
    expect(projected).not.toHaveProperty('serviceIds');
  });
});

describe('explicit date range (the weekly buy list reads a Monday-Saturday week)', () => {
  test('an explicit range replaces the rolling window and names the visits it read', async () => {
    const result = await buildWaveGuardInventoryForecast({ days: 2, limit: 20, startDate: '2030-02-04', endDate: '2030-02-09' });
    expect(visits.whereBetween).toHaveBeenCalledWith('ss.scheduled_date', ['2030-02-04', '2030-02-09']);
    expect(result).toMatchObject({ startDate: '2030-02-04', endDate: '2030-02-09', serviceCount: 3 });
    expect(result.serviceIds).toEqual(['visit-1', 'visit-2', 'visit-3']);
  });

  test('no range keeps today through today + days, as before', async () => {
    const result = await buildWaveGuardInventoryForecast({ days: 2, limit: 20 });
    expect(visits.whereBetween).toHaveBeenCalledWith('ss.scheduled_date', ['2030-01-09', '2030-01-11']);
    expect(result).toMatchObject({ startDate: '2030-01-09', endDate: '2030-01-11' });
  });

  test.each([
    ['one end only', { startDate: '2030-02-04' }],
    ['an impossible date', { startDate: '2030-02-30', endDate: '2030-03-02' }],
    ['a start after the end', { startDate: '2030-02-09', endDate: '2030-02-04' }],
    ['text that is not a date', { startDate: 'Monday', endDate: 'Saturday' }],
  ])('%s is a 400, not a bad query', async (_label, range) => {
    await expect(buildWaveGuardInventoryForecast({ days: 2, limit: 20, ...range })).rejects.toMatchObject({ statusCode: 400 });
    expect(db).not.toHaveBeenCalled();
  });
});
