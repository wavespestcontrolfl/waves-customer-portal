'use strict';

// The 6 visits of the bed weed plan (owner 2027-01-01): every visit sprays what is up, and three of them, four months apart, also put
// down granules. The month of the visit picks the step, whichever month the plan starts in.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const protocols = require('../config/protocols.json');
const jobCard = require('../services/job-card');
const { matchServiceProtocol } = require('../services/protocol-matcher');
const { resolveCompletionDefaultProductNames } = require('../services/completion-product-defaults');
const { specialtyServiceKey } = require('../../shared/specialty-service-closeouts');

const KEY = { serviceKey: 'bed_weed_control' };
const SPRAY = 'Ranger Pro Herbicide';
const STONEWALL = 'LESCO Stonewall 0.43% 0-0-8 AM 2.72% S 2% Cl SOP Pre-Emergent Mini Granular Herbicide Plus Fertilizer';
const SNAPSHOT = 'Snapshot 2.5TG';
const catalog = [SPRAY, STONEWALL, SNAPSHOT, 'LESCO 8-0-12', 'Celsius WG'].map((name, i) => ({ id: `p${i}`, name }));
const cardOf = (month) => jobCard.resolveVisitLines({
  facts: { serviceType: 'Bed Weed Control', serviceCategory: 'lawn_care', ...KEY, scheduledDate: `2027-${String(month).padStart(2, '0')}-04`, addons: [] }, protocols, catalog, dbh: () => ({}),
});
const selected = async (month) => (await cardOf(month)).lines.filter((line) => line.selected).map((line) => line.product.name);

test.each([1, 2])('a plan that starts in month %i gets its granules three times a year, in the right order', async (start) => {
  const year = [];
  for (let month = start; month <= 12; month += 2) year.push(await selected(month));
  expect(year).toEqual([[SPRAY, STONEWALL], [SPRAY], [SPRAY, SNAPSHOT], [SPRAY], [SPRAY, STONEWALL], [SPRAY]]);
});

test('no month pulls weeds, feeds, or names a lawn product', () => {
  for (const visit of protocols.bed_weeds.visits) {
    expect(visit.notes).toMatch(/^Do not pull weeds\./);
    expect(JSON.stringify(visit)).not.toMatch(/Celsius|FreeHand|8-0-12/i);
  }
});

test('the year stays inside the label: two Stonewall rounds under 8.01 lb, and one Snapshot', () => {
  const pounds = (name, months) => months.flatMap((m) => protocols.bed_weeds.visits[m - 1].mixRates).filter((row) => row.product === name).reduce((sum, row) => sum + Number.parseFloat(row.dose), 0);
  for (const months of [[1, 3, 5, 7, 9, 11], [2, 4, 6, 8, 10, 12]]) expect([pounds(STONEWALL, months), pounds(SNAPSHOT, months)]).toEqual([8, 3.4]);
});

test('the key and the plan name find it; the one-time job and lawn weed work do not', () => {
  const program = (name, opts) => matchServiceProtocol(protocols, name, { month: 3, ...opts }).programKey;
  expect([program('Bed Weed Control', KEY), program('Bed Weed Control')]).toEqual(['bed_weeds', 'bed_weeds']);
  expect(program('One-Time Bed Weed Control Service', { serviceKey: 'area_addon_bed_pre_emergent' })).toBe('area_addon');
  expect(program('Weed Control')).not.toBe('bed_weeds');
});

test('the Complete sheet starts with the month\'s own products, and closes out like the one-time job', () => {
  const names = (month) => resolveCompletionDefaultProductNames({ protocols, serviceType: 'Bed Weed Control', ...KEY, month }).names.map((entry) => entry.name || entry);
  expect([names(3), names(6), names(10)]).toEqual([[SPRAY], [SPRAY, SNAPSHOT], [SPRAY, STONEWALL]]);
  expect(specialtyServiceKey({ serviceKey: 'bed_weed_control', serviceType: 'Bed Weed Control' })).toBe('area_addon_bed_pre_emergent');
});

test('a bed job is told by its whole name, so a shrub visit beside it keeps its own finish steps', () => {
  const { isBedWeedJob, plantRecordLine } = require('../utils/bed-weed-plan-identity');
  expect([plantRecordLine('tree_shrub', 'Bed Weed Control'), plantRecordLine('tree_shrub', 'Tree & Shrub Care')]).toEqual([null, 'tree_shrub']);
  expect(['Bed Weed Control', 'One-Time Bed Weed Control', 'Tree & Shrub + Bed Weed Control', 'Tree & Shrub Care', null].map(isBedWeedJob)).toEqual([true, true, false, false, false]);
});

test('the report says the beds were treated and the granules stop new weeds; a shrub visit says neither', () => {
  const { bedWeedReportFields } = require('../utils/bed-weed-plan-identity');
  const fields = (type, name) => bedWeedReportFields(type, { product_name: name });
  expect([SPRAY, STONEWALL, SNAPSHOT].map((name) => fields('Bed Weed Control', name))).toEqual([
    { areaUse: 'Your landscape beds' }, { areaUse: 'Your landscape beds', weedBarrier: true }, { areaUse: 'Your landscape beds', weedBarrier: true },
  ]);
  expect(fields('Tree & Shrub Care', SNAPSHOT)).toEqual({});
});

test('the spray is recorded as a spot treatment, never a leaf spray', () => {
  const { methodsByName } = resolveCompletionDefaultProductNames({ protocols, serviceType: 'Bed Weed Control', ...KEY, month: 1 });
  expect(methodsByName).toEqual({ [SPRAY.toLowerCase()]: 'spot_treatment' });
});

describe('the Complete sheet on a plan visit', () => {
  const { withBedDoses } = require('../services/tree-shrub-dose-plan');
  const HOME = { id: 'home', customer_id: 'c1', active: true, address_line1: '100 Fixture St', city: 'Sarasota', zip: '34231' };
  const visit = { id: 'v1', customer_id: 'c1', property_id: 'home', scheduled_date: '2027-05-04', service_type: 'Bed Weed Control' };
  const products = [{ id: 1, name: SPRAY }, { id: 2, name: STONEWALL }, { id: 3, name: SNAPSHOT }];
  const bed = { programKey: 'bed_weeds', products };
  const put = (name, date) => ({ application_date: date, ledger_property_id: 'home', catalog_name: name });
  // Just enough database: the customer's properties and the application history.
  function database({ properties = [HOME], history = [] } = {}) {
    const reads = [];
    const query = (rows) => new Proxy({}, { get: (_, key) => {
      if (key === 'then') return (ok, no) => Promise.resolve(rows).then(ok, no);
      if (key === 'first') return async () => rows[0] || null;
      return () => query(rows);
    } });
    const conn = (table) => {
      reads.push(table);
      return query(table === 'customer_properties' ? properties : /^property_application_history/.test(table) ? history : []);
    };
    return { conn, reads };
  }
  const names = ({ products: rows }) => rows.map((row) => row.name);

  test('gets the card\'s rate, label ceiling and pounds for the beds, from one read of the property; other programs are untouched', async () => {
    const { conn, reads } = database();
    const { products: out } = await withBedDoses(bed, visit, conn);
    expect(out.map((row) => row.bedDose || null)).toEqual([null, { ratePer1000: 4, maxPer1000: 8.01, areaSqFt: null, lb: null }, { ratePer1000: 3.4, maxPer1000: 4.6, areaSqFt: null, lb: null }]);
    expect(reads.filter((table) => table === 'scheduled_services')).toEqual([]);
    expect(reads.filter((table) => table === 'customer_properties')).toHaveLength(1);
    const shrubs = { programKey: 'tree_shrub', products };
    expect(await withBedDoses(shrubs, visit, conn)).toBe(shrubs);
  });

  test('leaves off a granule the card says to skip', async () => {
    const out = await withBedDoses(bed, visit, database({ history: [put(SNAPSHOT, '2027-04-01')] }).conn);
    expect([names(out), out.holds]).toEqual([[SPRAY, STONEWALL], [{ name: SNAPSHOT, reason: expect.stringMatching(/60 days/) }]]);
    expect(names(await withBedDoses(bed, visit, database({ history: [put(STONEWALL, '2027-03-01')] }).conn))).toEqual([SPRAY, SNAPSHOT]);
  });

  test('agrees with the card at a home staff measured with no beds', async () => {
    const { addressKey } = require('../services/customer-properties');
    const reviewed = { areas: { beds: { sqft: 0, source: 'field', reviewedAt: '2027-01-02', reviewedBy: 't1' } } };
    const bare = { ...HOME, bed_sqft: 0, service_area_measurements: { addressKey: addressKey(HOME), ...reviewed } };
    const out = await withBedDoses(bed, visit, database({ properties: [bare] }).conn);
    expect([names(out), out.holds[0]]).toEqual([[SPRAY], { name: STONEWALL, reason: 'This property has no beds.' }]);
  });

  test('offers only the spray when it is not clear which home the visit is at', async () => {
    const two = database({ properties: [HOME, { ...HOME, id: 'rental' }] });
    const out = await withBedDoses(bed, { ...visit, property_id: null }, two.conn);
    expect([names(out), out.holds.map((hold) => hold.name)]).toEqual([[SPRAY], [STONEWALL, SNAPSHOT]]);
  });
});

test('Stonewall waits 112 days, goes down twice a year, and stays under the label\'s yearly pounds', () => {
  const { treeShrubDueReason } = require('../services/tree-shrub-completion-defaults');
  const put = (date, more = {}) => ({ product_name: STONEWALL, application_date: date, property_id: 'home', total_amount: 7.2, amount_unit: 'lb', area_value: 1800, area_unit: 'sqft', ...more });
  const due = (rows, day) => treeShrubDueReason('stonewall', rows, day, 'home');
  expect(due([], '2027-02-10')).toBeNull();
  expect(due([put('2027-01-12')], '2027-02-10')).toMatch(/less than 112 days/);
  expect([due([put('2027-01-12')], '2027-05-03'), due([put('2027-01-12')], '2027-05-04')]).toEqual([expect.stringMatching(/112/), null]);
  expect(due([put('2027-01-12'), put('2027-05-04')], '2027-09-14')).toMatch(/Two Stonewall/);
  // The plan's own year: January, September, then the next January, a day short of 12 months.
  expect(due([put('2027-01-12'), put('2027-09-14')], '2028-01-11')).toBeNull();
  const heavy = put('2027-01-12', { application_rate: 5, rate_unit: 'lb' });
  expect([due([heavy], '2027-09-14'), due([put('2027-09-14', { application_rate: 5, rate_unit: 'lb' })], '2028-01-11')]).toEqual([expect.stringMatching(/yearly limit/), null]);
  // An earlier dose nobody can read is checked, never taken for 4 lb.
  for (const unread of [{ application_rate: 80, rate_unit: 'oz' }, { area_value: null }, { total_amount: null }]) {
    expect(due([put('2027-01-12', unread)], '2027-09-14')).toMatch(/Review prior Stonewall rates/);
  }
  // Another home, or another Stonewall bag on the lawn, does not count.
  expect(due([put('2027-01-12', { property_id: 'other' }), { ...put('2027-01-12'), product_name: 'LESCO Stonewall 0.37% 18-0-10' }], '2027-02-10')).toBeNull();
});
