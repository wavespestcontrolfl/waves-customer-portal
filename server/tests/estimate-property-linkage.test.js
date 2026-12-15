jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn() }));
jest.mock('../services/package-followup-booking', () => ({ mirrorPrimaryAddressOntoPackageChildren: jest.fn().mockResolvedValue() }));

const {
  parseEstimateAddress,
} = require('../services/estimate-property-linkage');
const {
  ensureEstimateGroupId,
  resolveEstimatePropertyLinkage,
} = require('../services/admin-estimate-persistence');

describe('parseEstimateAddress', () => {
  test('parses the Google Places formatted shape', () => {
    expect(parseEstimateAddress('123 Main St, Bradenton, FL 34205')).toEqual({
      address_line1: '123 Main St',
      address_line2: null,
      city: 'Bradenton',
      state: 'FL',
      zip: '34205',
      partial: false,
    });
  });

  test('strips a trailing USA and tolerates ZIP+4', () => {
    expect(parseEstimateAddress('123 Main St, Bradenton, FL 34205-1234, USA')).toEqual({
      address_line1: '123 Main St',
      address_line2: null,
      city: 'Bradenton',
      state: 'FL',
      zip: '34205',
      partial: false,
    });
  });

  test('canonicalizes a leading unit prefix into address_line2 (codex r6)', () => {
    // Existing customer_properties rows keep the unit in line 2, and
    // addressKey preserves token order — the split keeps one property from
    // producing two different keys.
    expect(parseEstimateAddress('Unit 4, 100 Beach Rd, Venice, FL 34285')).toEqual({
      address_line1: '100 Beach Rd',
      address_line2: 'Unit 4',
      city: 'Venice',
      state: 'FL',
      zip: '34285',
      partial: false,
    });
  });

  test('parses the ONE-comma shape "street, City ST ZIP" (codex #3431 r1)', () => {
    // Without this, the whole trailing segment collapsed into a partial
    // street token embedding the locality — scope keys built from it could
    // never equal a structured key for the SAME property, so adoption and
    // the duplicate-series guard mis-compared.
    expect(parseEstimateAddress('1 Test St, Bradenton FL 34208')).toEqual({
      address_line1: '1 Test St',
      address_line2: null,
      city: 'Bradenton',
      state: 'FL',
      zip: '34208',
      partial: false,
    });
  });

  test('one-comma shape keeps multi-word cities intact', () => {
    expect(parseEstimateAddress('2 Oak Ave, North Port FL 34287')).toEqual({
      address_line1: '2 Oak Ave',
      address_line2: null,
      city: 'North Port',
      state: 'FL',
      zip: '34287',
      partial: false,
    });
  });

  test('unparseable text falls back to partial with the whole line as street', () => {
    expect(parseEstimateAddress('the yellow house behind the marina')).toEqual({
      address_line1: 'the yellow house behind the marina',
      address_line2: null,
      city: '',
      state: 'FL',
      zip: '',
      partial: true,
    });
  });

  test('blank input returns null', () => {
    expect(parseEstimateAddress('')).toBeNull();
    expect(parseEstimateAddress(null)).toBeNull();
  });
});

describe('resolveEstimatePropertyLinkage', () => {
  const PROPERTY_ID = '11111111-2222-3333-4444-555555555555';
  const CUSTOMER_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

  function makeDb(propertyRow) {
    return (table) => ({
      where() {
        return {
          first: async () => (table === 'customer_properties' ? propertyRow : null),
        };
      },
    });
  }

  test('returns no keys when the body carries neither field', async () => {
    await expect(resolveEstimatePropertyLinkage(makeDb(null), {})).resolves.toEqual({});
  });

  test('explicit nulls clear both columns', async () => {
    await expect(
      resolveEstimatePropertyLinkage(makeDb(null), { propertyId: null, estimateGroupId: null }),
    ).resolves.toEqual({ property_id: null, estimate_group_id: null });
  });

  test('non-uuid propertyId is a 400', async () => {
    await expect(
      resolveEstimatePropertyLinkage(makeDb(null), { propertyId: 'not-a-uuid' }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  test('unknown or inactive property is a 404', async () => {
    await expect(
      resolveEstimatePropertyLinkage(makeDb(null), { propertyId: PROPERTY_ID }),
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      resolveEstimatePropertyLinkage(
        makeDb({ id: PROPERTY_ID, customer_id: CUSTOMER_ID, active: false }),
        { propertyId: PROPERTY_ID },
      ),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  test("another customer's property is a 400", async () => {
    await expect(
      resolveEstimatePropertyLinkage(
        makeDb({ id: PROPERTY_ID, customer_id: 'ffffffff-0000-0000-0000-000000000000', active: true }),
        { propertyId: PROPERTY_ID, customerId: CUSTOMER_ID },
      ),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  test('a property link without its customer identity is refused', async () => {
    await expect(resolveEstimatePropertyLinkage(
      makeDb({ id: PROPERTY_ID, customer_id: CUSTOMER_ID, active: true }),
      { propertyId: PROPERTY_ID, customerId: null },
    )).rejects.toMatchObject({ statusCode: 400 });
  });

  test('a valid owned property and group id pass through as write fields', async () => {
    const GROUP_ID = '99999999-8888-7777-6666-555555555555';
    await expect(
      resolveEstimatePropertyLinkage(
        makeDb({ id: PROPERTY_ID, customer_id: CUSTOMER_ID, active: true }),
        { propertyId: PROPERTY_ID, customerId: CUSTOMER_ID, estimateGroupId: GROUP_ID },
      ),
    ).resolves.toEqual({ property_id: PROPERTY_ID, estimate_group_id: GROUP_ID });
  });
});

describe('ensureEstimateGroupId', () => {
  const ANCHOR_ID = '11111111-2222-3333-4444-555555555555';
  const MINTED = '99999999-8888-7777-6666-555555555555';

  function makeTrx(anchorRow) {
    const updates = [];
    const trx = (table) => ({
      where(clause) {
        return {
          forUpdate() { return this; },
          first: async () => (table === 'estimates' && clause.id === anchorRow?.id ? anchorRow : null),
          update: async (patch) => {
            updates.push({ table, clause, patch });
            return 1;
          },
        };
      },
    });
    return { trx, updates };
  }

  const CUSTOMER_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const SAME_CUSTOMER_SIBLING = { customer_id: CUSTOMER_ID };

  test('mints and persists a group id for an ungrouped anchor', async () => {
    const { trx, updates } = makeTrx({ id: ANCHOR_ID, estimate_group_id: null, customer_id: CUSTOMER_ID });
    await expect(ensureEstimateGroupId(trx, ANCHOR_ID, SAME_CUSTOMER_SIBLING, () => MINTED)).resolves.toBe(MINTED);
    expect(updates).toEqual([
      { table: 'estimates', clause: { id: ANCHOR_ID }, patch: { estimate_group_id: MINTED } },
    ]);
  });

  test('returns the existing group id without writing', async () => {
    const existing = '12121212-3434-5656-7878-909090909090';
    const { trx, updates } = makeTrx({ id: ANCHOR_ID, estimate_group_id: existing, customer_id: CUSTOMER_ID });
    await expect(ensureEstimateGroupId(trx, ANCHOR_ID, SAME_CUSTOMER_SIBLING, () => MINTED)).resolves.toBe(existing);
    expect(updates).toEqual([]);
  });

  test('missing anchor is a 404, malformed anchor id a 400', async () => {
    const { trx } = makeTrx(null);
    await expect(ensureEstimateGroupId(trx, ANCHOR_ID)).rejects.toMatchObject({ statusCode: 404 });
    await expect(ensureEstimateGroupId(trx, 'nope')).rejects.toMatchObject({ statusCode: 400 });
  });

  // Same-customer guard (codex #3244 r1): the group publishes under one
  // bearer link, so grouping estimates from different customers would leak
  // sibling tokens/addresses and cross-accept accounts.
  test('rejects a sibling with a different customer_id (400)', async () => {
    const { trx, updates } = makeTrx({ id: ANCHOR_ID, estimate_group_id: null, customer_id: CUSTOMER_ID });
    await expect(
      ensureEstimateGroupId(trx, ANCHOR_ID, { customer_id: '99999999-0000-1111-2222-333333333333' }, () => MINTED),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(updates).toEqual([]);
  });

  test('lead-only estimates group on matching contact, reject on mismatch', async () => {
    const anchor = {
      id: ANCHOR_ID,
      estimate_group_id: null,
      customer_id: null,
      customer_phone: '(941) 555-0100',
      customer_email: 'lead@example.com',
    };
    const { trx } = makeTrx(anchor);
    await expect(
      ensureEstimateGroupId(trx, ANCHOR_ID, { customer_id: null, customer_phone: '9415550100' }, () => MINTED),
    ).resolves.toBe(MINTED);
    const { trx: trx2 } = makeTrx({ ...anchor });
    await expect(
      ensureEstimateGroupId(trx2, ANCHOR_ID, { customer_id: null, customer_phone: '9415559999', customer_email: 'other@example.com' }, () => MINTED),
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('round 7: multiHomeFlipPending (the flip the Intelligence Bar card lists and pins)', () => {
  const { multiHomeFlipPending } = require('../services/estimate-property-linkage');
  const fakeDb = ({ count, flag }) => (table) => {
    const q = {};
    q.where = () => q;
    q.count = async () => [{ count }];
    q.first = async () => (table === 'customers' ? { has_multi_home: flag } : null);
    return q;
  };
  afterEach(() => { delete process.env.GATE_CUSTOMER_PROPERTIES; });

  test('true only with the gate on, two active properties and the flag still off', async () => {
    process.env.GATE_CUSTOMER_PROPERTIES = 'true';
    expect(await multiHomeFlipPending(fakeDb({ count: '2', flag: false }), 'cust-1')).toBe(true);
    expect(await multiHomeFlipPending(fakeDb({ count: '1', flag: false }), 'cust-1')).toBe(false);
    expect(await multiHomeFlipPending(fakeDb({ count: '2', flag: true }), 'cust-1')).toBe(false);
  });

  test('false with the gate off (the accept does not refresh the flag then)', async () => {
    expect(await multiHomeFlipPending(fakeDb({ count: '2', flag: false }), 'cust-1')).toBe(false);
  });
});

describe('round 8: approvedServiceIds (the card path touches no visit linked after approval)', () => {
  const logger = require('../services/logger');
  const { linkAcceptedEstimateProperty } = require('../services/estimate-property-linkage');

  // Gate off, grouped estimate at an address that is not the primary: the path that stamps the
  // estimate's visits. The fake records every scheduled_services query.
  function fakeDb({ strays = [] } = {}) {
    const log = [];
    const database = (table) => {
      const q = { table, calls: [] };
      const rec = (name) => (...args) => { q.calls.push([name, ...args]); return q; };
      for (const m of ['where', 'whereNull', 'whereNotNull', 'whereNotIn', 'whereIn', 'orderBy']) q[m] = rec(m);
      q.modify = (fn) => { fn(q); return q; };
      q.select = rec('select');
      q.first = async () => {
        if (table === 'estimates') return { source: 'admin', estimate_group_id: 'group-1', address: '123 Main St, Bradenton, FL 34205', property_id: null };
        if (table === 'customers') return { address_line1: '9 Other Rd', city: 'Venice', zip: '34285' };
        return null;
      };
      q.update = async (patch) => { log.push({ table, op: 'update', patch, calls: q.calls }); return 1; };
      q.then = (resolve, reject) => {
        log.push({ table, op: 'read', calls: q.calls });
        return Promise.resolve(table === 'scheduled_services' ? strays : []).then(resolve, reject);
      };
      return q;
    };
    database.transaction = async (fn) => fn(database);
    return { database, log };
  }
  const idScopes = (log) => log.filter((e) => e.op === 'update').map((e) => e.calls.filter((c) => c[0] === 'whereIn' && c[1] === 'id').map((c) => c[2]));
  beforeEach(() => { logger.warn.mockClear(); });

  test('with an approved (empty) set every visit update is scoped to those ids, and a visit linked since is logged target_changed', async () => {
    const { database, log } = fakeDb({ strays: [{ id: 'late-visit' }] });
    await linkAcceptedEstimateProperty({ estimateId: 'est-1', customerId: 'cust-1', database, approvedServiceIds: [] });
    const scopes = idScopes(log);
    expect(scopes.length).toBeGreaterThan(0);
    expect(scopes.every((s) => s.length === 1 && Array.isArray(s[0]) && s[0].length === 0)).toBe(true);
    expect(logger.warn.mock.calls.some((c) => String(c[0]).includes('target_changed') && String(c[0]).includes('late-visit'))).toBe(true);
  });

  test('without the param nothing changes: no id scope and no stray check', async () => {
    const { database, log } = fakeDb({ strays: [{ id: 'late-visit' }] });
    await linkAcceptedEstimateProperty({ estimateId: 'est-1', customerId: 'cust-1', database });
    expect(idScopes(log).every((s) => s.length === 0)).toBe(true);
    expect(logger.warn.mock.calls.some((c) => String(c[0]).includes('target_changed'))).toBe(false);
  });
});

describe('comma-less full-address primary matching', () => {
  const {
    matchesStructuredAddressFlat,
    estimateQuotesCustomerAddress,
    linkAcceptedEstimateProperty,
  } = require('../services/estimate-property-linkage');

  const primary = {
    address_line1: '100 126th Terrace E',
    address_line2: null,
    city: 'Parrish',
    state: 'FL',
    zip: '34219',
  };

  test('matches comma-less primary, abbreviations, ZIP+4, multi-word cities, and enforces strict unit equality consistently', () => {
    expect(matchesStructuredAddressFlat('100 126th Terrace E Parrish FL 34219', primary)).toBe(true);
    expect(matchesStructuredAddressFlat('100 126th Ter E Parrish FL 34219-1234, USA', primary)).toBe(true);
    expect(matchesStructuredAddressFlat('100 126th Terrace E Parrish 34219', primary)).toBe(true);
    expect(matchesStructuredAddressFlat('200 Main St North Port FL 34287', {
      address_line1: '200 Main Street', city: 'North Port', state: 'FL', zip: '34287',
    })).toBe(true);
    // Strict unit equality and hyphen-boundary preservation protect secondary properties and multi-unit IDs.
    expect(matchesStructuredAddressFlat('100 126th Terrace E Parrish FL 34219', {
      ...primary, address_line2: 'Apt 4',
    })).toBe(false);
    expect(matchesStructuredAddressFlat('100 Main St #1-23 Parrish FL 34219', {
      address_line1: '100 Main Street', address_line2: 'Apt 12-3', city: 'Parrish', state: 'FL', zip: '34219',
    })).toBe(false);
    expect(matchesStructuredAddressFlat('100 Main St #1-23 Parrish FL 34219', {
      address_line1: '100 Main Street', address_line2: 'Apt 1-23', city: 'Parrish', state: 'FL', zip: '34219',
    })).toBe(true);
  });

  test('rejects different house, numbered-street boundary collisions, # unit mismatches, and preserves hyphenated/hash units', () => {
    expect(matchesStructuredAddressFlat('101 126th Terrace E Parrish FL 34219', primary)).toBe(false);
    // Token boundaries: house number 1001 on 26th must never collide with house 100 on 126th.
    expect(matchesStructuredAddressFlat('1001 26th Ter E Parrish FL 34219', primary)).toBe(false);
    expect(matchesStructuredAddressFlat('100 126th Terrace E Bradenton FL 34208', primary)).toBe(false);
    expect(matchesStructuredAddressFlat('100 126th Terrace E Apt 4 Parrish FL 34219', primary)).toBe(false);
    expect(matchesStructuredAddressFlat('100 126th Terrace E Apt 4 Parrish FL 34219', {
      ...primary, address_line2: 'Apt 3',
    })).toBe(false);
    expect(matchesStructuredAddressFlat('100 126th Terrace E Parrish FL 34219', {
      ...primary, city: null,
    })).toBe(false);
    // Explicit '#' unit must not collapse into street directional 'East', and must match 'Apt 4' / hyphenated units accurately.
    const mainEast = { address_line1: '100 Main Street East', address_line2: null, city: 'Parrish', state: 'FL', zip: '34219' };
    const mainApt4 = { address_line1: '100 Main Street', address_line2: 'Apt 4', city: 'Parrish', state: 'FL', zip: '34219' };
    const mainAptB = { address_line1: '100 Main Street', address_line2: 'Apt B', city: 'Parrish', state: 'FL', zip: '34219' };
    const mainApt4B = { address_line1: '100 Main Street', address_line2: 'Apt 4-B', city: 'Parrish', state: 'FL', zip: '34219' };
    expect(matchesStructuredAddressFlat('100 Main St #E Parrish FL 34219', mainEast)).toBe(false);
    expect(matchesStructuredAddressFlat('100 Main St #4 Parrish FL 34219', mainApt4)).toBe(true);
    expect(matchesStructuredAddressFlat('100 Main St#4 Parrish FL 34219', mainApt4)).toBe(true);
    expect(matchesStructuredAddressFlat('100 Main St #4-B Parrish FL 34219', mainAptB)).toBe(false);
    expect(matchesStructuredAddressFlat('100 Main St #4-B Parrish FL 34219', mainApt4B)).toBe(true);
    expect(matchesStructuredAddressFlat('100-A Main St Parrish FL 34219', {
      address_line1: '100 A Main Street', address_line2: null, city: 'Parrish', state: 'FL', zip: '34219',
    })).toBe(false);
  });

  test('makeEstimateScopeKeys preserves verified locality on flat matches and aligns with estimateQuotesCustomerAddress', () => {
    const { makeEstimateScopeKeys, sameScopeKey, scopeKeyLacksLocality, scopeKeysShareLocality } = require('../services/estimate-property-linkage');
    const flatAddr = '100 126th Terrace E Parrish FL 34219';
    const keys = makeEstimateScopeKeys(flatAddr);
    const primKey = keys.primaryKey(primary.address_line1, primary.address_line2, primary.city, primary.zip);
    const candKey = keys.candidateKey(primary.address_line1, primary.address_line2, primary.city, primary.zip);
    expect(sameScopeKey(keys.estimateKey, primKey)).toBe(true);
    expect(sameScopeKey(keys.estimateKey, candKey)).toBe(true);
    expect(scopeKeyLacksLocality(primKey)).toBe(false);
    expect(scopeKeysShareLocality(primKey, candKey)).toBe(true);
    expect(sameScopeKey(keys.estimateKey, keys.primaryKey('101 126th Terrace E', null, 'Parrish', '34219'))).toBe(false);
    expect(estimateQuotesCustomerAddress(flatAddr, primary)).toBe(true);
    expect(estimateQuotesCustomerAddress('101 126th Terrace E Parrish FL 34219', primary)).toBe(false);
    expect(estimateQuotesCustomerAddress(flatAddr, { ...primary, address_line2: 'Apt 4' })).toBe(false);
  });

  test('linkAcceptedEstimateProperty (gate off) leaves comma-less primary unstamped instead of clearing coordinates', async () => {
    const prevGate = process.env.GATE_CUSTOMER_PROPERTIES;
    delete process.env.GATE_CUSTOMER_PROPERTIES;
    const updates = [];
    const fakeDb = (table) => {
      const chain = {
        where: () => chain,
        whereNull: () => chain,
        whereNotIn: () => chain,
        modify: () => chain,
        first: async () => {
          if (table === 'estimates') return { source: 'admin', estimate_group_id: null, address: '100 126th Terrace E Parrish FL 34219', property_id: null };
          if (table === 'customers') return primary;
          return null;
        },
        update: async (patch) => { updates.push({ table, patch }); return 1; },
      };
      return chain;
    };
    try {
      await linkAcceptedEstimateProperty({ estimateId: 'est-1', customerId: 'cust-1', database: fakeDb });
      expect(updates).toEqual([]);
    } finally {
      if (prevGate === undefined) delete process.env.GATE_CUSTOMER_PROPERTIES;
      else process.env.GATE_CUSTOMER_PROPERTIES = prevGate;
    }
  });

  test('linkAcceptedEstimateProperty (gate on) leaves comma-less primary unstamped without error and does not adopt a secondary unit', async () => {
    const prevGate = process.env.GATE_CUSTOMER_PROPERTIES;
    process.env.GATE_CUSTOMER_PROPERTIES = 'true';
    const logger = require('../services/logger');
    logger.warn.mockClear();
    const updates = [];
    const queriedTables = [];
    const fakeDb = (table) => {
      queriedTables.push(table);
      const chain = {
        where: () => chain,
        whereNull: () => chain,
        whereNotIn: () => chain,
        modify: () => chain,
        forUpdate: () => chain,
        skipLocked: () => chain,
        first: async () => {
          if (table === 'estimates') return { source: 'admin', estimate_group_id: null, address: '100 126th Terrace E Parrish FL 34219', property_id: null };
          if (table === 'customers') return { id: 'cust-1', ...primary };
          if (table === 'customer_properties') return { id: 'prop-primary', is_primary: true, ...primary };
          return null;
        },
        then: (res) => Promise.resolve(table === 'customer_properties'
          ? [{ id: 'prop-sec', is_primary: false, ...primary, address_line2: 'Apt 5', active: true }]
          : []).then(res),
        update: async (patch) => { updates.push({ table, patch }); return 1; },
      };
      return chain;
    };
    fakeDb.isTransaction = true;
    try {
      await linkAcceptedEstimateProperty({ estimateId: 'est-1', customerId: 'cust-1', database: fakeDb });
      expect(logger.warn).not.toHaveBeenCalled();
      expect(queriedTables.filter((t) => t === 'customers').length).toBeGreaterThanOrEqual(2);
      expect(updates).toEqual([]);
    } finally {
      if (prevGate === undefined) delete process.env.GATE_CUSTOMER_PROPERTIES;
      else process.env.GATE_CUSTOMER_PROPERTIES = prevGate;
    }
  });
});
