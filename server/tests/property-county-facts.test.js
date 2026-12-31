jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/property-lookup/county-parcel-gis', () => ({
  ...jest.requireActual('../services/property-lookup/county-parcel-gis'), lookupCountyParcelByPoint: jest.fn(),
}));
jest.mock('../services/property-lookup/ai-property-lookup', () => ({
  ...jest.requireActual('../services/property-lookup/ai-property-lookup'), lookupPropertyFromCountyByParcel: jest.fn(),
}));
jest.mock('../services/property-lookup/fema-nfhl', () => ({ lookupFloodZoneByPoint: jest.fn() }));
jest.mock('../services/property-lookup/swfwmd-water', () => ({ lookupWaterGisByParcel: jest.fn() }));
jest.mock('../services/property-lookup/manatee-permit-sync', () => ({
  ...jest.requireActual('../services/property-lookup/manatee-permit-sync'), findSyncedPoolPermit: jest.fn(),
}));
jest.mock('../services/exclusion-starter-footprint', () => ({ fetchStarterFootprint: jest.fn() }));

const gis = require('../services/property-lookup/county-parcel-gis');
const { lookupPropertyFromCountyByParcel } = require('../services/property-lookup/ai-property-lookup');
const { lookupFloodZoneByPoint } = require('../services/property-lookup/fema-nfhl');
const { lookupWaterGisByParcel } = require('../services/property-lookup/swfwmd-water');
const { findSyncedPoolPermit } = require('../services/property-lookup/manatee-permit-sync');
const { fetchStarterFootprint } = require('../services/exclusion-starter-footprint');
const { addressKey } = require('../services/customer-properties');
const { collectCountyFacts, savedCountyFacts, customerHomeFacts, sweepCountyFacts } = require('../services/property-county-facts');

const NOW = new Date('2026-12-30T12:00:00Z');
const home = (over = {}) => {
  const row = { id: 'p1', address_line1: '104 Sample Way', address_line2: null, city: 'Parrish', state: 'FL', zip: '34219',
    latitude: '27.58', longitude: '-82.42', property_type: 'single_family', county_facts: null, ...over };
  return { address_key: addressKey(row), ...row };
};
const PARCEL = { county: 'Manatee', parcelId: '1000', paoParcelId: '1000', situsAddress: '104 SAMPLE WAY', lotSqft: 9000, livingAreaSqft: 2000,
  stories: 1, yearBuilt: 2004, residentialUnits: 1, landUseDescription: 'Single Family Residential', poolFlag: true, openPoolPermit: false,
  imperviousAreaSf: 1200, polygon: [[[0, 0], [0, 1], [1, 1], [0, 0]]] };
const RECORD = { squareFootage: 2010, lotSize: 9000, stories: 1, yearBuilt: 2004, constructionMaterial: 'CBS', foundationType: 'UNKNOWN', roofType: 'Tile' };

beforeEach(() => {
  jest.clearAllMocks();
  process.env.GATE_COUNTY_HOME_FACTS = 'true';
  gis.lookupCountyParcelByPoint.mockResolvedValue(PARCEL);
  lookupPropertyFromCountyByParcel.mockResolvedValue(RECORD);
  lookupFloodZoneByPoint.mockResolvedValue({ floodZone: 'X', sfha: false });
  lookupWaterGisByParcel.mockResolvedValue({ nearWater: true, waterProximity: 'CANAL_ADJACENT' });
  findSyncedPoolPermit.mockResolvedValue({ issuedAt: '2026-10-01', status: 'Permit Issued' });
  fetchStarterFootprint.mockResolvedValue({ perimeterFt: 258, areaSqFt: 2600 });
});
afterAll(() => { delete process.env.GATE_COUNTY_HOME_FACTS; });

describe('collectCountyFacts', () => {
  test('keeps one home\'s sizes and facts, and leaves an unknown out', async () => {
    expect(await collectCountyFacts(home())).toMatchObject({
      status: 'matched', county: 'Manatee', homeSqft: 2010, lotSqft: 9000, stories: 1, linearFt: 250, yearBuilt: 2004, wallType: 'CBS',
      foundation: null, roofType: 'Tile', units: 1, pavedSqft: 1200, pool: true, floodZone: 'X', floodRisk: false,
      nearWater: true, waterType: 'CANAL_ADJACENT', poolPermit: { issuedAt: '2026-10-01', status: 'Permit Issued' },
    });
  });

  test.each([['another house number', '110 SAMPLE WAY'], ['another street', '104 OTHER WAY'], ['no address', null]])('keeps nothing from a parcel with %s', async (_, situsAddress) => {
    gis.lookupCountyParcelByPoint.mockResolvedValue({ ...PARCEL, situsAddress });
    expect(await collectCountyFacts(home())).toEqual({ addressKey: home().address_key, checkedAt: expect.any(String), status: 'no_match' });
    expect(lookupPropertyFromCountyByParcel).not.toHaveBeenCalled();
  });

  test.each([['a unit', { address_line2: 'Unit 4' }, {}], ['a unit on the street line', { address_line1: '104 Sample Way Apt 4' }, { residentialUnits: null }], ['a building of many units', {}, { residentialUnits: 40 }]])('%s gets facts but no sizes', async (_, row, parcel) => {
    gis.lookupCountyParcelByPoint.mockResolvedValue({ ...PARCEL, ...parcel });
    const facts = await collectCountyFacts(home(row));
    expect(facts.yearBuilt).toBe(2004);
    expect([facts.homeSqft, facts.lotSqft, facts.stories, facts.linearFt]).toEqual([undefined, undefined, undefined, null]);
    expect(fetchStarterFootprint).not.toHaveBeenCalled();
  });

  test('an outline far from the living area, or one that cannot be checked, gives no feet', async () => {
    fetchStarterFootprint.mockResolvedValue({ perimeterFt: 695, areaSqFt: 9000 });
    expect((await collectCountyFacts(home())).linearFt).toBeNull();
    fetchStarterFootprint.mockClear();
    gis.lookupCountyParcelByPoint.mockResolvedValue({ ...PARCEL, stories: null });
    lookupPropertyFromCountyByParcel.mockResolvedValue({ ...RECORD, stories: null });
    expect((await collectCountyFacts(home())).linearFt).toBeNull();
    expect(fetchStarterFootprint).not.toHaveBeenCalled();
  });

  test('a flood map that is away leaves its fact unknown and the home is asked again sooner', async () => {
    lookupFloodZoneByPoint.mockResolvedValue(null);
    expect(await collectCountyFacts(home())).toMatchObject({ status: 'partial', homeSqft: 2010, floodZone: null, floodRisk: null });
  });

  test('a county that did not answer is an error, never "no match"', async () => {
    gis.lookupCountyParcelByPoint.mockImplementation(async (_lat, _lng, { diag }) => { diag.errors.push({ county: 'Manatee' }); return null; });
    await expect(collectCountyFacts(home())).rejects.toThrow('did not answer');
  });
});

describe('savedCountyFacts', () => {
  const saved = (facts = {}) => home({ county_facts: { status: 'matched', addressKey: home().address_key, homeSqft: 2010, ...facts } });
  test('reads this address\'s facts only, and only while the switch is on', () => {
    expect(savedCountyFacts(saved()).homeSqft).toBe(2010);
    expect(savedCountyFacts({ ...saved(), address_line1: '9 New Road' })).toBeNull();
    expect(savedCountyFacts(saved({ status: 'no_match' }))).toBeNull();
    process.env.GATE_COUNTY_HOME_FACTS = '';
    expect(savedCountyFacts(saved())).toBeNull();
  });
});

describe('customerHomeFacts', () => {
  const rows = [
    { ...home({ county_facts: { status: 'matched', addressKey: home().address_key, homeSqft: 2010, county: 'Manatee', checkedAt: 'x' } }), is_primary: true },
    { ...home({ id: 'p2', address_line1: '9 New Road' }), is_primary: false },
  ];
  const conn = jest.fn(() => { const chain = { where: () => chain, orderBy: () => chain, select: async () => rows }; return chain; });
  test('gives each home its shown facts and nothing else, and reads nothing while the switch is off', async () => {
    expect(await customerHomeFacts('c1', conn)).toEqual([
      { propertyId: 'p1', isPrimary: true, address: '104 Sample Way', homeSqft: 2010 }, { propertyId: 'p2', isPrimary: false, address: '9 New Road' },
    ]);
    process.env.GATE_COUNTY_HOME_FACTS = '';
    conn.mockClear();
    expect(await customerHomeFacts('c1', conn)).toEqual([]);
    expect(conn).not.toHaveBeenCalled();
  });
  test('a technician gets the main home only: the other addresses on the account are office only', () => {
    const { techSafe360Payload } = require('../routes/admin-customers')._private;
    expect(techSafe360Payload({ customer: { property: { type: 'x', countyHomes: [{ isPrimary: true, propertyId: 'p1' }, { isPrimary: false, propertyId: 'p2' }] } } }).customer.property)
      .toEqual({ type: 'x', countyHomes: [{ isPrimary: true, propertyId: 'p1' }] });
  });
});

describe('sweepCountyFacts', () => {
  function fakeConn(rows) {
    const writes = [];
    const conn = () => {
      const rec = {};
      const chain = new Proxy({}, { get: (_t, op) => {
        if (op === 'then') return (resolve) => resolve(rows);
        return (...args) => {
          if (op === 'where') rec.where = args[0];
          if (op === 'update') { writes.push({ where: rec.where, patch: args[0] }); return Promise.resolve(1); }
          return chain;
        };
      } });
      return chain;
    };
    return { conn, writes };
  }
  const run = (conn) => sweepCountyFacts({ conn, now: NOW, pauseMs: 0 });

  test('off: reads and writes nothing', async () => {
    process.env.GATE_COUNTY_HOME_FACTS = '';
    const { conn, writes } = fakeConn([home()]);
    expect(await run(conn)).toEqual({ skipped: 'gated' });
    expect(writes).toEqual([]);
  });

  test('saves onto the home exactly as read, and touches no size a person enters', async () => {
    const { conn, writes } = fakeConn([home()]);
    expect(await run(conn)).toMatchObject({ checked: 1, matched: 1 });
    expect(writes[0].where).toEqual({ id: 'p1', active: true, address_key: home().address_key, latitude: '27.58', longitude: '-82.42' });
    expect(Object.keys(writes[0].patch)).toEqual(['county_facts', 'county_facts_next_check_at']);
    expect(writes[0].patch.county_facts_next_check_at.toISOString()).toBe('2027-06-28T12:00:00.000Z');
  });

  test('an outage keeps the old facts, sets the home aside and stops after three in a row', async () => {
    gis.lookupCountyParcelByPoint.mockImplementation(async (_lat, _lng, { diag }) => { diag.errors.push({}); return null; });
    const { conn, writes } = fakeConn([1, 2, 3, 4, 5].map((id) => home({ id })));
    expect(await run(conn)).toMatchObject({ checked: 3, outages: 3 });
    expect(writes.map((w) => Object.keys(w.patch))).toEqual(Array(3).fill(['county_facts_next_check_at']));
  });
});
