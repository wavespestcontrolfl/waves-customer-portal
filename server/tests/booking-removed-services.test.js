// Work off the list since 2026-12-27 books online only from a quote that carries it, at the offer and at the commit.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/area-addon-limits', () => ({ assertSelfBookingAddOnLimits: jest.fn() }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const db = require('../models/db');
const policy = require('../services/scheduling/service-booking-policy');
const { buildFunnelAvailability } = require('../routes/booking')._internals;

const QUOTE = '44444444-4444-4444-8444-444444444444';
const quoteWith = (...services) => ({ id: QUOTE, status: 'sent', estimate_data: { result: { oneTime: { items: services.map((service) => ({ service, price: 149 })) } } } });
const conn = (quote) => jest.fn((table) => ({ where: () => ({ first: async () => (table === 'estimates' ? quote : { id: 'svc', is_active: true, is_archived: false, booking_enabled: true }) }) }));
// The step /confirm runs in its booking transaction, before the visit is written.
const commit = (quote, args) => policy.resolveSelfBookingCatalogLink(conn(quote), { callbackVisit: null, catalogKeys: policy.UNLOCKED_FUNNEL_CATALOG_KEYS, address: '1 Test Way', date: '2026-07-15', ...args });

test('the commit refuses Tick Control or Fire Ant Yard without a quote for it', async () => {
  const refused = { statusCode: 409, code: 'SERVICE_NOT_BOOKABLE' };
  await expect(commit(null, { serviceKey: 'tick_control' })).rejects.toMatchObject(refused);
  await expect(commit(null, { serviceKey: 'area_addon_fire_ant_yard', sourceEstimateId: QUOTE })).rejects.toMatchObject(refused);
  await expect(commit(quoteWith('one_time_pest'), { serviceKey: 'tick_control', sourceEstimateId: QUOTE })).rejects.toMatchObject(refused);
  await expect(commit(quoteWith('one_time_pest'), { serviceKey: 'pest_control+tick_control', sourceEstimateId: QUOTE })).rejects.toMatchObject(refused);
});

test('the commit takes one the quote carries, and everything still sold', async () => {
  await expect(commit(quoteWith('tick_control'), { serviceKey: 'tick_control', sourceEstimateId: QUOTE })).resolves.toMatchObject({ service_id: 'svc' });
  await expect(commit(null, { serviceKey: 'mud_dauber_removal' })).resolves.toMatchObject({ service_id: 'svc' });
  await expect(commit(null, { serviceKey: 'tick_control', callbackVisit: { id: 'again' } })).resolves.toEqual({});
});

test('no times are offered for one without a quote', async () => {
  db.mockImplementation(conn(quoteWith('one_time_pest')));
  await expect(buildFunnelAvailability({ serviceKey: 'tick_control', estimateId: QUOTE })).resolves.toEqual({ slots: [], days: [], nearby: false, total_feasible: 0 });
  // It stopped at the quote: nothing about the calendar was read.
  expect(db.mock.calls.flat()).toEqual(['services', 'estimates']);
});

test('bed weeds, off sale while GATE_BED_WEEDS is off, books from the quote that carries it and no other way', async () => {
  const beds = 'area_addon_bed_pre_emergent';
  const quoted = { id: QUOTE, status: 'sent', estimate_data: { result: { oneTime: { items: [{ service: 'area_addon', addOnKey: 'bed_pre_emergent', price: 99 }] } } } };
  await expect(commit(quoted, { serviceKey: beds, sourceEstimateId: QUOTE })).resolves.toEqual({});
  await expect(commit(quoteWith('one_time_pest'), { serviceKey: beds, sourceEstimateId: QUOTE })).rejects.toMatchObject({ statusCode: 409, code: 'SERVICE_NOT_BOOKABLE' });
});
