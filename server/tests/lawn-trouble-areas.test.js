// Places and trouble areas of the lawn Fast Complete sheet (GATE_LAWN_TROUBLE_AREAS, owner 2026-10-09), without a
// database: the gate, the closed lists, the type of an area, the /complete preflight of the places and the context block's
// failure handling. The SQL (per-place limits, the store, the ledger) is proven in lawn-trouble-areas.db.test.js and
// complete-scheduled-service-lawn-places-postgres.test.js. Synthetic data.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/application-limits', () => ({ checkLimits: jest.fn() }));
jest.mock('../services/waveguard-plan-engine', () => ({ v13VisitLimits: jest.fn() }));
// The real method resolution is proven in the Postgres suites; here a stand-in with the same inputs (the catalog row, the submitted row with its
// `method` alias, the line) and the rule the lawn line uses: the explicit method, else a herbicide is a spot treatment and anything else a broadcast.
jest.mock('../services/complete-scheduled-service', () => {
  const normalize = (value) => String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  return {
    inferServiceReportApplicationMethod: (product = {}, input = {}) => normalize(input.applicationMethod || input.method || product.application_method)
      || (String(product.category || '').includes('herb') ? 'spot_treatment' : 'broadcast_spray'),
  };
});

const limits = require('../services/application-limits');
const engine = require('../services/waveguard-plan-engine');
const areas = require('../services/lawn-trouble-areas');
const { lawnTroubleAreasLive } = require('../config/feature-gates');

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const P_CEL = uuid(1);
const svc = { id: uuid(9), customer_id: 'cust-1', property_id: uuid(8), scheduled_date: '2026-10-05' };
const GATES = ['GATE_LAWN_TROUBLE_AREAS', 'GATE_LAWN_SPOT_RULES', 'GATE_LAWN_V13', 'GATE_LAWN_TREATMENT_GUIDE'];
const on = () => { for (const name of GATES) process.env[name] = 'true'; };

beforeEach(() => {
  jest.clearAllMocks();
  limits.checkLimits.mockResolvedValue({ allowed: true, blocks: [], warnings: [] });
  on();
});
afterEach(() => { for (const name of GATES) delete process.env[name]; });

describe('lawnTroubleAreasLive: strict, and only with the spot rules, the v13 program and the treatment guide', () => {
  const set = (own, spot, v13, guide = 'true') => {
    for (const [name, value] of [['GATE_LAWN_TROUBLE_AREAS', own], ['GATE_LAWN_SPOT_RULES', spot], ['GATE_LAWN_V13', v13], ['GATE_LAWN_TREATMENT_GUIDE', guide]]) {
      if (value === undefined || value === null) delete process.env[name]; else process.env[name] = value;
    }
  };
  test.each([
    ['true', 'true', 'true', true],
    ['true', 'true', undefined, false],
    ['true', undefined, 'true', false],
    ['true', undefined, undefined, false],
    [undefined, 'true', 'true', false],
    ['1', 'true', 'true', false],
    ['TRUE', 'true', 'true', false],
    ['true', 'true', '1', false],
  ])('own=%s spot rules=%s v13=%s is live: %s', (own, spot, v13, live) => {
    set(own, spot, v13);
    expect(lawnTroubleAreasLive()).toBe(live);
  });

  test('the treatment guide gate is needed too: the guide supplies the take-all and chinch sets', () => {
    set('true', 'true', 'true', null);
    expect(lawnTroubleAreasLive()).toBe(false);
    set('true', 'true', 'true', '1');
    expect(lawnTroubleAreasLive()).toBe(false);
    set('true', 'true', 'true', 'true');
    expect(lawnTroubleAreasLive()).toBe(true);
  });
});

describe('the closed lists', () => {
  test('four places', () => {
    expect(areas.PLACES.map((p) => p.id)).toEqual(['front', 'back', 'left_side', 'right_side']);
    expect(areas.isPlace('back')).toBe(true);
    for (const bad of ['roof', '', null, undefined, 3, 'Back']) expect(areas.isPlace(bad)).toBe(false);
  });

  test('the six types, the same as the table\'s CHECK', () => {
    expect(areas.TYPE_IDS).toEqual(['weeds', 'fungus', 'take_all', 'chinch', 'other_insect', 'dry_spot']);
    const migration = require('../models/migrations/20261009110000_lawn_trouble_areas');
    expect(migration.TYPES).toEqual(areas.TYPE_IDS);
    expect(migration.PLACES).toEqual(areas.PLACE_IDS);
    expect(migration.SOURCES).toEqual([...areas.SOURCES]);
  });
});

describe('troubleTypeFor: the sheet\'s hint when it is on the list, else the catalog category', () => {
  test.each([
    [{ category: 'herbicide' }, 'weeds'],
    [{ category: 'Fungicide' }, 'fungus'],
    [{ category: 'insecticide' }, 'other_insect'],
    [{ category: 'insecticide', hint: 'chinch' }, 'other_insect'],
    [{ category: 'insecticide', hint: 'chinch', chinch: true }, 'chinch'],
    [{ category: 'fungicide', hint: 'take_all' }, 'fungus'],
    [{ category: 'fungicide', hint: 'take_all', takeAll: true }, 'take_all'],
    // The server's own sets decide the special products whatever the sheet said (no hint, a generic one, or a wrong one).
    [{ category: 'fungicide', takeAll: true }, 'take_all'],
    [{ category: 'fungicide', hint: 'fungus', takeAll: true }, 'take_all'],
    [{ category: 'insecticide', chinchOnly: true }, 'chinch'],
    [{ category: 'insecticide', hint: 'other_insect', chinchOnly: true }, 'chinch'],
    // The shared rung (a rung of the ladder that is also the caterpillar product) stays hint-dependent.
    [{ category: 'insecticide', chinch: true }, 'other_insect'],
    [{ category: 'insecticide', hint: 'chinch', chinch: true }, 'chinch'],
    [{ category: 'adjuvant', hint: 'weeds' }, 'weeds'],
    [{ category: 'insecticide', hint: 'moss' }, 'other_insect'],
    [{ category: 'adjuvant' }, null],
    [{ category: 'fertilizer' }, null],
    [{}, null],
  ])('%j is %s', (input, expected) => {
    expect(areas.troubleTypeFor(input)).toBe(expected);
  });
});

describe('blocksAtPlace: a place keeps only what /complete would refuse there, and a read that failed', () => {
  test('the product count, the product interval and the v13 amount stay; a shared-ingredient cap, a stored rate and a typed non-limit go; an unreadable block stays', () => {
    const blocks = [
      { type: 'annual_max_apps', message: 'count' },
      { type: 'min_interval_days', matchType: 'product', message: 'interval' },
      { type: 'annual_max_rate', matchType: 'v13_amount', message: 'amount' },
      { type: 'annual_max_rate', matchType: 'active_ingredient', message: 'shared ai' },
      { type: 'annual_max_rate', matchType: 'product', message: 'stored rate' },
      { type: 'annual_max_apps', matchType: 'active_ingredient', message: 'shared count' },
      { type: 'lawn_prohibited_product', message: 'prohibited' },
      { message: 'could not be read' },
    ];
    expect(areas.blocksAtPlace(blocks).map((b) => b.message)).toEqual(['count', 'interval', 'amount', 'could not be read']);
    expect(areas.blocksAtPlace(blocks).filter(areas.refusesAtPlace).map((b) => b.message)).toEqual(['count', 'interval', 'amount']);
    expect(areas.blocksAtPlace(undefined)).toEqual([]);
  });

});

describe('propertyOf: the property the places work on (the shared visit-property resolver)', () => {
  const resolver = require('../services/property-service-areas');
  test('a visit with its own link uses it with no read; the gate off, or a visit with no customer, is null', async () => {
    const spy = jest.spyOn(resolver, 'resolveVisitPropertyId');
    expect(await areas.propertyOf({}, { id: 'v1', customer_id: 'c1', property_id: 'prop-1' })).toBe('prop-1');
    expect(spy).not.toHaveBeenCalled();
    expect(await areas.propertyOf({}, { id: 'v1', property_id: null })).toBeNull();
    delete process.env.GATE_LAWN_TROUBLE_AREAS;
    expect(await areas.propertyOf({}, { id: 'v1', customer_id: 'c1', property_id: 'prop-1' })).toBeNull();
    spy.mockRestore();
  });

  test('an unlinked visit asks the shared resolver once (cached on the visit); a failed or empty resolution is null', async () => {
    const spy = jest.spyOn(resolver, 'resolveVisitPropertyId').mockResolvedValue('prop-9');
    const visit = { id: 'v2', customer_id: 'c1', property_id: null };
    expect(await areas.propertyOf({}, visit)).toBe('prop-9');
    expect(await areas.propertyOf({}, visit)).toBe('prop-9');
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRejectedValue(new Error('boom'));
    expect(await areas.propertyOf({}, { id: 'v3', customer_id: 'c1', property_id: null })).toBeNull();
    spy.mockResolvedValue(null);
    expect(await areas.propertyOf({}, { id: 'v4', customer_id: 'c1', property_id: null })).toBeNull();
    spy.mockRestore();
  });

  // Codex #6256 r6 P1: a reader that stores its answer must not read a resolver outage as "no property".
  test('strict: a failed resolution REJECTS (also after a non-strict call cached null for the same visit); a good one resolves', async () => {
    const spy = jest.spyOn(resolver, 'resolveVisitPropertyId').mockRejectedValue(new Error('boom'));
    const visit = { id: 'v5', customer_id: 'c1', property_id: null };
    expect(await areas.propertyOf({}, visit)).toBeNull();
    await expect(areas.propertyOf({}, visit, { strict: true })).rejects.toThrow('boom');
    spy.mockResolvedValue('prop-9');
    expect(await areas.propertyOf({}, { id: 'v6', customer_id: 'c1', property_id: null }, { strict: true })).toBe('prop-9');
    expect(await areas.propertyOf({}, { id: 'v7', customer_id: 'c1', property_id: 'prop-1' }, { strict: true })).toBe('prop-1');
    spy.mockRestore();
  });
});

describe('take_all is never created by the hint alone', () => {
  test('troubleTypeFor: a take_all hint stands only for a product the server confirms; else the category type', () => {
    expect(areas.troubleTypeFor({ category: 'fungicide', hint: 'take_all', takeAll: true })).toBe('take_all');
    expect(areas.troubleTypeFor({ category: 'fungicide', hint: 'take_all' })).toBe('fungus');
    expect(areas.troubleTypeFor({ category: 'herbicide', hint: 'take_all' })).toBe('weeds');
    expect(areas.troubleTypeFor({ category: 'adjuvant', hint: 'take_all' })).toBeNull();
    // chinch needs the same confirmation: the product is a rung of the chinch ladder.
    expect(areas.troubleTypeFor({ category: 'insecticide', hint: 'chinch' })).toBe('other_insect');
    expect(areas.troubleTypeFor({ category: 'insecticide', hint: 'chinch', chinch: true })).toBe('chinch');
    // The other hints are unchanged.
    expect(areas.troubleTypeFor({ category: 'insecticide', hint: 'dry_spot' })).toBe('dry_spot');
  });

  test('areaRowsOf: confirmed against the take-all ids; a claim on another product, or with no ids, falls back', () => {
    const catalog = new Map([[P_CEL, { category: 'fungicide' }], [uuid(2), { category: 'fungicide' }]]);
    const inserted = [{ product_id: P_CEL, treated_place: 'front', application_method: 'spot_treatment' }, { product_id: uuid(2), treated_place: 'back', application_method: 'spot_treatment' }];
    const request = [{ productId: P_CEL, troubleType: 'take_all' }, { productId: uuid(2), troubleType: 'take_all' }];
    expect(areas.areaRowsOf({ requestRows: request, inserted, catalog, confirmed: { takeAll: new Set([P_CEL]), chinch: new Set() } }).map((r) => r.type)).toEqual(['take_all', 'fungus']);
    expect(areas.areaRowsOf({ requestRows: request, inserted, catalog }).map((r) => r.type)).toEqual(['fungus', 'fungus']);
  });
});

describe('chinch is never created by the hint alone', () => {
  test('areaRowsOf: a chinch claim stands for a rung of the ladder; any other product falls back to the category type', () => {
    const catalog = new Map([[P_CEL, { category: 'insecticide' }], [uuid(2), { category: 'insecticide' }]]);
    const inserted = [{ product_id: P_CEL, treated_place: 'front', application_method: 'spot_treatment' }, { product_id: uuid(2), treated_place: 'back', application_method: 'spot_treatment' }];
    const request = [{ productId: P_CEL, troubleType: 'chinch' }, { productId: uuid(2), troubleType: 'chinch' }];
    expect(areas.areaRowsOf({ requestRows: request, inserted, catalog, confirmed: { takeAll: new Set(), chinch: new Set([P_CEL]) } }).map((r) => r.type)).toEqual(['chinch', 'other_insect']);
    expect(areas.areaRowsOf({ requestRows: request, inserted, catalog }).map((r) => r.type)).toEqual(['other_insect', 'other_insect']);
  });
});

describe('what a completion stores', () => {
  test('storedPlaces: closed-list places, de-duplicated in the order sent, on a spot row only; an older client\'s single areaPlace is a list of one', () => {
    expect(areas.storedPlaces('spot_treatment', { areaPlace: 'front' })).toEqual(['front']);
    expect(areas.storedPlaces('spot_treatment', { areaPlaces: ['back', ' front ', 'back'] })).toEqual(['back', 'front']);
    // The list wins over the single field; an empty list falls back to it.
    expect(areas.storedPlaces('spot_treatment', { areaPlaces: ['back'], areaPlace: 'front' })).toEqual(['back']);
    expect(areas.storedPlaces('spot_treatment', { areaPlaces: [], areaPlace: 'front' })).toEqual(['front']);
    expect(areas.storedPlaces('spot_treatment', { areaPlaces: ['roof', 'left_side'] })).toEqual(['left_side']);
    expect(areas.storedPlaces('spot_treatment', { areaPlace: 'roof' })).toEqual([]);
    expect(areas.storedPlaces('spot_treatment', {})).toEqual([]);
    expect(areas.storedPlaces('broadcast_spray', { areaPlaces: ['front'] })).toEqual([]);
  });

  test('placeFields: the first place also lands in treated_place; the list only where the column exists; nothing off the gate, off a spot row or with no place', () => {
    process.env.GATE_LAWN_TROUBLE_AREAS = 'true';
    try {
      const both = { treated_place: {}, treated_places: {} };
      expect(areas.placeFields({ cols: both, applicationMethod: 'spot_treatment', input: { areaPlaces: ['back', 'front'] } })).toEqual({ treated_place: 'back', treated_places: ['back', 'front'] });
      expect(areas.placeFields({ cols: both, applicationMethod: 'spot_treatment', input: { areaPlace: 'left_side' } })).toEqual({ treated_place: 'left_side', treated_places: ['left_side'] });
      expect(areas.placeFields({ cols: { treated_place: {} }, applicationMethod: 'spot_treatment', input: { areaPlaces: ['back', 'front'] } })).toEqual({ treated_place: 'back' });
      expect(areas.placeFields({ cols: both, applicationMethod: 'broadcast_spray', input: { areaPlaces: ['front'] } })).toEqual({});
      expect(areas.placeFields({ cols: both, applicationMethod: 'spot_treatment', input: { areaPlaces: [] } })).toEqual({});
      expect(areas.placeFields({ cols: both, applicationMethod: 'spot_treatment', input: { areaPlaces: ['front'] }, enabled: false })).toEqual({});
    } finally { delete process.env.GATE_LAWN_TROUBLE_AREAS; }
    expect(areas.placeFields({ cols: { treated_place: {}, treated_places: {} }, applicationMethod: 'spot_treatment', input: { areaPlaces: ['front'] } })).toEqual({});
  });

  test('ledgerPlace and placesOfRecord: the list, else the single column of a row an older server wrote; none = {}', () => {
    expect(areas.ledgerPlace({ treated_place: 'back', treated_places: ['back', 'front'] })).toEqual({ treated_place: 'back', treated_places: ['back', 'front'] });
    expect(areas.ledgerPlace({ treated_place: 'front' })).toEqual({ treated_place: 'front', treated_places: ['front'] });
    expect(areas.ledgerPlace({ treated_place: null, treated_places: null })).toEqual({});
    expect(areas.placesOfRecord({ treated_place: 'front', treated_places: ['back', 'roof', 'back'] })).toEqual(['back']);
  });

  test('areaRowsOf: one spray on two places is one area per place', () => {
    const catalog = new Map([[P_CEL, { category: 'herbicide' }]]);
    const inserted = [{ product_id: P_CEL, treated_place: 'front', treated_places: ['front', 'back'], application_method: 'spot_treatment' }];
    expect(areas.areaRowsOf({ requestRows: [{ productId: P_CEL }], inserted, catalog })).toEqual([
      { place: 'front', type: 'weeds', source: undefined },
      { place: 'back', type: 'weeds', source: undefined },
    ]);
  });

  test('areaRowsOf: only spot rows with a place that resolve to a type; the hints come from the request row', () => {
    const catalog = new Map([[P_CEL, { category: 'herbicide' }], [uuid(2), { category: 'insecticide' }], [uuid(3), { category: 'fertilizer' }]]);
    const inserted = [
      { product_id: P_CEL, treated_place: 'front', application_method: 'spot_treatment' },
      { product_id: uuid(2), treated_place: 'back', application_method: 'spot_treatment' },
      { product_id: uuid(3), treated_place: 'back', application_method: 'spot_treatment' },
      { product_id: P_CEL, treated_place: null, application_method: 'spot_treatment' },
      { product_id: P_CEL, treated_place: 'front', application_method: 'broadcast_spray' },
    ];
    const request = [{ productId: uuid(2).toUpperCase(), troubleType: 'chinch', troubleSource: 'guide_card' }, { productId: P_CEL }];
    expect(areas.areaRowsOf({ requestRows: request, inserted, catalog, confirmed: { takeAll: new Set(), chinch: new Set([uuid(2)]) } })).toEqual([
      { place: 'front', type: 'weeds', source: undefined },
      { place: 'back', type: 'chinch', source: 'guide_card' },
    ]);
  });
});

describe('limitWarnings: the yearly-limit words, read once for the whole lawn', () => {
  const read = (capped, products = [{ id: P_CEL, name: 'Celsius' }]) => {
    engine.v13VisitLimits.mockResolvedValue({ capped: new Map(Object.entries(capped)), warnings: [], blocks: [] });
    return areas.limitWarnings({ knex: {}, svc, products, rows: new Map() });
  };

  test('a typed limit of the product gives its words; an unreadable or shared-ingredient block gives none; no place is ever named', async () => {
    const words = await read({
      [P_CEL]: [{ type: 'annual_max_apps', matchType: 'product', message: 'Celsius: 2/2 this year.' }],
      [uuid(2)]: [{ message: 'application limits could not be read.' }],
      [uuid(3)]: [{ type: 'annual_max_rate', matchType: 'active_ingredient', message: 'shared' }],
    });
    expect(words).toEqual({ [P_CEL]: 'Celsius: 2/2 this year.' });
    expect(engine.v13VisitLimits).toHaveBeenCalledTimes(1);
    expect(engine.v13VisitLimits.mock.calls[0][5]).not.toHaveProperty('place');
  });

  test('no products: nothing is read', async () => {
    expect(await read({}, [])).toEqual({});
    expect(engine.v13VisitLimits).not.toHaveBeenCalled();
  });
});

describe('preflightPlaces: the /complete check of the places', () => {
  const spot = (extra = {}) => ({ productId: P_CEL, name: 'Celsius WG', applicationMethod: 'spot_treatment', ...extra });
  // The catalog the preflight reads for the method default: the fixture product is an insecticide (broadcast by default) unless a test says so.
  let catalogRows;
  const knex = () => ({ whereIn: () => ({ select: async () => catalogRows }) });
  beforeEach(() => { catalogRows = [{ id: P_CEL, category: 'insecticide' }, { id: uuid(2), category: 'insecticide' }]; });
  const run = (products) => areas.preflightPlaces({ knex, svc, products });

  test('gate off: nothing is looked at', async () => {
    delete process.env.GATE_LAWN_TROUBLE_AREAS;
    expect(await run([spot()])).toBeNull();
    expect(limits.checkLimits).not.toHaveBeenCalled();
  });

  test('the method is resolved as the completion resolves it: a missing method on a spot-default product, and the `method` alias, are spot rows; an explicit non-spot method on a spot-default product is not', async () => {
    catalogRows = [{ id: P_CEL, category: 'herbicide' }];
    // No method, herbicide default (spot): a bad place is refused.
    expect(await run([{ productId: P_CEL, name: 'Celsius WG', areaPlace: 'roof' }])).toMatchObject({ status: 400, payload: { code: 'lawn_place_invalid' } });
    // The `method` alias.
    expect(await run([{ productId: P_CEL, name: 'Celsius WG', method: 'Spot treatment', areaPlace: 'roof' }])).toMatchObject({ status: 400, payload: { code: 'lawn_place_invalid' } });
    // A spot row with a place passes, whatever the yearly limits say (owner 2026-10-30: warnings, not blocks).
    limits.checkLimits.mockResolvedValue({ allowed: false, blocks: [{ type: 'annual_max_apps', matchType: 'product', message: 'closed' }], warnings: [] });
    expect(await run([{ productId: P_CEL, name: 'Celsius WG', areaPlace: 'front' }])).toBeNull();
    // An explicit non-spot method on the spot-default product is not a spot row: its place is not looked at.
    limits.checkLimits.mockClear();
    expect(await run([{ productId: P_CEL, name: 'Celsius WG', applicationMethod: 'broadcast_spray', areaPlace: 'roof' }, { productId: P_CEL, method: 'Granular broadcast' }])).toBeNull();
    expect(limits.checkLimits).not.toHaveBeenCalled();
    // A non-herbicide with no method is a broadcast by default.
    catalogRows = [{ id: P_CEL, category: 'fertilizer' }];
    expect(await run([{ productId: P_CEL, name: 'Feed' }])).toBeNull();
  });

  // Owner 2026-12-26: a spray names no side of the lawn.
  test('a spot row with no place passes; one it still names must be on the list', async () => {
    expect(await run([spot()])).toBeNull();
    expect(await run([spot({ areaPlace: '  ' })])).toBeNull();
    expect(await run([spot({ areaPlace: 'roof' })])).toMatchObject({ status: 400, payload: { code: 'lawn_place_invalid' } });
    expect(limits.checkLimits).not.toHaveBeenCalled();
  });

  test('a whole-lawn row is not judged by place, however it is spelled; a row that is not an object is ignored', async () => {
    expect(await run([spot({ applicationMethod: 'Broadcast Spray' }), spot({ applicationMethod: undefined }), null, 'x'])).toBeNull();
    expect(limits.checkLimits).not.toHaveBeenCalled();
  });

  test('a yearly limit never refuses a placed row, and the limit reader is not asked here (the closeout audit judges it after the commit)', async () => {
    limits.checkLimits.mockResolvedValue({ allowed: false, blocks: [{ type: 'annual_max_apps', matchType: 'product', message: 'Celsius WG: LIMIT REACHED.' }], warnings: [] });
    expect(await run([spot({ areaPlace: 'back', rate: 0.147, rateUnit: 'oz', totalAmount: 0.05, amountUnit: 'oz', areaValue: 100.4, areaUnit: 'sqft' })])).toBeNull();
    expect(limits.checkLimits).not.toHaveBeenCalled();
  });

  test('a typed quantity with no rate carries the quantity and the whole-square-foot spot area; a "/gal" unit is stored as its base unit; no area or a non-sqft area carries none', () => {
    expect(areas.proposedRow({ totalAmount: '2', amountUnit: 'fl_oz/gal', areaValue: 250, areaUnit: 'sqft' }))
      .toEqual({ application_rate: null, rate_unit: null, quantity_applied: 2, quantity_unit: 'fl_oz', area_treated_sqft: 250 });
    expect(areas.proposedRow({ totalAmount: 2, amountUnit: 'oz', areaValue: 40, areaUnit: 'linear_ft' }).area_treated_sqft).toBeNull();
    expect(areas.proposedRow({ rate: 0.1, rateUnit: 'oz' })).toEqual({ application_rate: 0.1, rate_unit: 'oz', quantity_applied: null, quantity_unit: null, area_treated_sqft: null });
  });

  test('which limits refuse at a place: the product\'s own count and interval, and the v13 yearly amount, and nothing else', () => {
    expect(areas.refusesAtPlace({ type: 'annual_max_apps', matchType: 'product' })).toBe(true);
    expect(areas.refusesAtPlace({ type: 'annual_max_apps', matchType: null })).toBe(true);
    expect(areas.refusesAtPlace({ type: 'min_interval_days', matchType: 'product' })).toBe(true);
    expect(areas.refusesAtPlace({ type: 'annual_max_rate', matchType: 'v13_amount' })).toBe(true);
    // The shared active-ingredient cap, a stored yearly rate, MOA rotation, a blackout and a count on another match type: advisory.
    for (const block of [
      { type: 'annual_max_rate', matchType: 'active_ingredient', matchValue: 'prodiamine' },
      { type: 'annual_max_rate', matchType: 'product' },
      { type: 'annual_max_rate', matchType: null },
      { type: 'annual_max_apps', matchType: 'nitrogen' },
      { type: 'moa_rotation_max', matchType: 'moa_group' },
      { type: 'consecutive_use_max', matchType: 'moa_group' },
      { type: 'seasonal_blackout', matchType: 'nitrogen' },
    ]) expect(areas.refusesAtPlace(block)).toBe(false);
  });

  test.each([
    [{ type: 'annual_max_apps', matchType: 'product', message: 'Celsius WG: LIMIT REACHED.' }],
    [{ type: 'min_interval_days', matchType: 'product', message: 'Celsius WG: only 3 days from another application (min 56).' }],
    [{ type: 'annual_max_rate', matchType: 'v13_amount', message: 'Arena: THIS APPLICATION WOULD EXCEED IT.' }],
    [{ type: 'annual_max_rate', matchType: 'active_ingredient', matchValue: 'prodiamine', message: 'shared cap' }],
    [{ type: 'moa_rotation_max', message: 'rotate' }],
  ])('a violation (%j) never produces lawn_place_limit: the row completes and the audit flags it', async (block) => {
    limits.checkLimits.mockResolvedValue({ allowed: false, blocks: [block], warnings: [] });
    expect(await run([spot({ areaPlace: 'front' })])).toBeNull();
  });
});

describe('buildContextBlock', () => {
  const failures = () => new Set();
  test('gate off: nothing', async () => {
    delete process.env.GATE_LAWN_TROUBLE_AREAS;
    expect(await areas.buildContextBlock({ knex: jest.fn(), svc, products: [], rows: new Map(), readFailures: failures() })).toEqual({});
  });

  test('a failed read of the limits is named and sends no limit words (the sheet\'s own unreadable handling stands); the known areas still show', async () => {
    engine.v13VisitLimits.mockRejectedValue(new Error('db down'));
    const knex = Object.assign(jest.fn(() => { const q = {}; for (const m of ['where', 'orderByRaw']) q[m] = () => q; q.select = async () => []; return q; }), {});
    const readFailures = failures();
    const { troubleAreas } = await areas.buildContextBlock({ knex, svc, products: [{ id: P_CEL, name: 'x' }], rows: new Map(), readFailures });
    expect(troubleAreas).toMatchObject({ v: 1, known: [], knownUnavailable: false, limitWarned: {}, places: [] });
    expect([...readFailures]).toEqual(['trouble_area_limits']);
  });
});
