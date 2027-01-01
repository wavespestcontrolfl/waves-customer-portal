'use strict';

/**
 * Warn-only yearly chemical sum checks (C7-C9, owner ruling 2026-11-26: safety
 * alerts NEVER block or hide products):
 *   1. Turf bifenthrin 7.9% (LESCO Crosscheck Plus 10404-120 + Atticus Talak 7.9 F 91234-145)
 *      cap 1.0 fl oz / 1,000 sq ft / calendar year, excluding structural pest / non-turf sprays.
 *   2. Combined sulfentrazone (Blindside + Dismiss + Dismiss NXT)
 *      cap 0.375 lb ai/acre/yr shared across formulations over a rolling 365 days.
 *   3. Snapshot 2.5TG (EPA 62719-175)
 *      cap 13.774 lb / 1,000 sq ft (600 lb/acre) over a rolling 365-day window across
 *      scheduled T&S, manual T&S, and area_addon_bed_pre_emergent applications.
 */

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const db = require('../models/db');
const applicationLimits = require('../services/application-limits');
const {
  extractYearlySumAdvisoryLines,
  matchChemicalSumFamily,
  isNonTurfApplicationRow,
  isNonTurfCheckContext,
} = require('../services/yearly-chemical-sum-warnings');

function chain({ rows = [], first: firstVal } = {}) {
  const calls = [];
  const q = { calls };
  for (const m of [
    'where', 'whereIn', 'whereRaw', 'whereNull', 'whereNotNull', 'whereNot',
    'orWhereNull', 'orWhereNotIn', 'orWhereRaw', 'andWhere', 'orWhere',
    'select', 'orderBy', 'limit', 'leftJoin', 'join', 'from', 'count', 'whereNotExists',
  ]) {
    q[m] = jest.fn((...args) => {
      calls.push([m, ...args]);
      if (typeof args[0] === 'function') args[0].call(q);
      return q;
    });
  }
  q.first = jest.fn(async () => firstVal);
  q.then = (resolve, reject) => Promise.resolve(rows).then(resolve, reject);
  return q;
}

function mockCheckDb({ product, ownHistory = [], familyHistory = [], limits = [] }) {
  const queries = [];
  db.mockImplementation((table) => {
    queries.push(table);
    if (table === 'products_catalog') return chain({ first: product });
    if (table === 'customers') return chain({ first: { id: 'cust-1', city: 'Sarasota' } });
    if (table === 'property_application_history') return chain({ rows: ownHistory });
    if (table === 'property_application_history as pah') return chain({ rows: familyHistory });
    if (table === 'product_limits') return chain({ rows: limits });
    if (table === 'service_records') return chain({ rows: [] });
    throw new Error(`unexpected table ${table}`);
  });
  return queries;
}

describe('yearly-chemical-sum-warnings (strictly warn-only, never blocking)', () => {
  beforeEach(() => {
    db.mockReset();
    db.raw = jest.fn((sql) => ({ sql }));
  });

  test('unrelated product triggers zero extra chemical-sum history queries', async () => {
    const product = { id: 'p-dim', name: 'Dimension 2EW', epa_reg_number: '62719-542', category: 'herbicide', moa_group: null };
    const queries = mockCheckDb({ product });
    const res = await applicationLimits.checkLimits('cust-1', product.id, new Date('2026-08-15T16:00:00Z'), db);
    expect(res).toEqual({ allowed: true, warnings: [], blocks: [], uses: [] });
    expect(queries).not.toContain('property_application_history as pah');
  });

  describe('turf bifenthrin 7.9% (1.0 fl oz / 1,000 sq ft / calendar year)', () => {
    const crosscheck = { id: 'p-cc', name: 'LESCO Crosscheck Plus', epa_reg_number: '10404-120', category: 'insecticide', moa_group: null };

    test('sums Crosscheck Plus + Talak 7.9 F turf apps and warns (never blocks) when at or over 1.0 fl oz/1,000', async () => {
      mockCheckDb({
        product: crosscheck,
        familyHistory: [
          {
            id: 'h1', property_id: 'prop-1', application_date: '2026-06-10',
            application_rate: '0.5', rate_unit: 'fl_oz/1000sf',
            name: 'LESCO Crosscheck Plus', epa_reg_number: '10404-120',
            application_method: 'broadcast_spray', ss_service_type: 'Every 6 Weeks Lawn Care Service',
          },
          {
            id: 'h2', property_id: 'prop-1', application_date: '2026-07-20',
            application_rate: '0.5', rate_unit: 'oz/1000sf',
            name: 'Atticus Talak 7.9 F', epa_reg_number: '91234-145',
            application_method: 'broadcast_spray', ss_service_type: 'Lawn Insect Control',
          },
        ],
      });

      const res = await applicationLimits.checkLimits('cust-1', crosscheck.id, new Date('2026-08-15T16:00:00Z'), db, { propertyId: 'prop-1' });
      expect(res.allowed).toBe(true);
      expect(res.blocks).toEqual([]);
      expect(res.warnings).toHaveLength(1);
      expect(res.warnings[0]).toMatchObject({
        type: 'yearly_chemical_sum',
        matchType: 'chemical_family',
        matchValue: 'turf_bifenthrin',
        severity: 'warning',
        current: 100,
        max: 100,
      });
      expect(res.warnings[0].message).toContain('LIMIT REACHED');
      expect(res.warnings[0].message).toContain('warning only');
    });

    test('excludes structural pest perimeter sprays and mosquito sprays from turf bifenthrin sum', async () => {
      mockCheckDb({
        product: crosscheck,
        familyHistory: [
          {
            id: 'p1', property_id: 'prop-1', application_date: '2026-03-01',
            application_rate: '0.64', rate_unit: 'fl_oz/gal', quantity_applied: '2.5', quantity_unit: 'fl_oz', area_treated_sqft: 2000,
            name: 'LESCO Crosscheck Plus', epa_reg_number: '10404-120',
            application_method: 'perimeter_spray', ss_service_type: 'General Pest Control (Quarterly)', service_category_snapshot: 'pest_control',
          },
          {
            id: 'p2', property_id: 'prop-1', application_date: '2026-05-01',
            quantity_applied: '4.0', quantity_unit: 'fl_oz', area_treated_sqft: 3000,
            name: 'LESCO Crosscheck Plus', epa_reg_number: '10404-120',
            application_method: 'mist', ss_service_type: 'Mosquito Barrier Treatment', service_category_snapshot: 'mosquito',
          },
          {
            id: 'l1', property_id: 'prop-1', application_date: '2026-06-15',
            application_rate: '0.5', rate_unit: 'fl_oz/1000sf',
            name: 'LESCO Crosscheck Plus', epa_reg_number: '10404-120',
            application_method: 'broadcast_spray', ss_service_type: 'Every 6 Weeks Lawn Care Service',
          },
        ],
      });

      const res = await applicationLimits.checkLimits('cust-1', crosscheck.id, new Date('2026-08-15T16:00:00Z'), db, { propertyId: 'prop-1' });
      expect(res.allowed).toBe(true);
      expect(res.blocks).toEqual([]);
      expect(res.warnings).toEqual([]); // Only 50% turf used; pest + mosquito excluded
    });

    test('skips turf bifenthrin check entirely when caller context is non-turf (e.g. quarterly pest closeout)', async () => {
      const queries = mockCheckDb({ product: crosscheck });
      const res = await applicationLimits.checkLimits('cust-1', crosscheck.id, new Date('2026-08-15T16:00:00Z'), db, {
        propertyId: 'prop-1',
        serviceType: 'General Pest Control (Quarterly)',
        serviceCategory: 'pest_control',
      });
      expect(res).toEqual({ allowed: true, warnings: [], blocks: [], uses: [] });
      expect(queries).not.toContain('property_application_history as pah');
      expect(isNonTurfCheckContext({ serviceType: 'Monthly Lawn Care' })).toBe(false);
      expect(isNonTurfCheckContext({ serviceKey: 'lawn_care_6wk' })).toBe(false);
      expect(isNonTurfCheckContext({ serviceType: 'General Pest Control (Quarterly)' })).toBe(true);
      expect(isNonTurfCheckContext({ serviceKey: 'pest_general_quarterly' })).toBe(true);
      expect(isNonTurfApplicationRow({ application_method: 'perimeter_spray', ss_service_type: 'Lawn & Pest Combo' })).toBe(true);
      expect(isNonTurfApplicationRow({ sp_application_method: 'trench_rod', ss_service_type: 'Termite Liquid' })).toBe(true);
      expect(isNonTurfApplicationRow({ application_method: 'broadcast_spray', service_key_snapshot: 'lawn_care_6wk' })).toBe(false);
      // A spot recorded by the gallon went on the lawn when the visit is a lawn visit.
      expect(isNonTurfApplicationRow({ application_method: 'spot_treatment', rate_unit: 'g/gal', service_key_snapshot: 'lawn_care_6wk' })).toBe(false);
      expect(isNonTurfApplicationRow({ application_method: 'spot_treatment', rate_unit: 'g/gal' })).toBe(true);
    });
  });

  describe('combined sulfentrazone (Blindside + Dismiss + Dismiss NXT = 0.375 lb ai/A/yr)', () => {
    const dismissNxt = { id: 'p-dnxt', name: 'Dismiss NXT', epa_reg_number: '101563-315', category: 'herbicide', moa_group: null };

    test('sums Blindside (oz/1,000) + Dismiss NXT (fl oz/1,000) + Dismiss (fl oz/1,000) as combined shares and warns without blocking', async () => {
      // Blindside 0.115 oz/1,000 = 50% of 0.23
      // Dismiss 0.13775 fl oz/1,000 = 50% of 0.2755
      // Proposed Dismiss NXT 0.175 fl oz/1,000 = 50% of 0.35 -> total 150%
      mockCheckDb({
        product: dismissNxt,
        familyHistory: [
          {
            id: 's1', property_id: 'prop-1', application_date: '2026-04-10',
            application_rate: '0.115', rate_unit: 'oz/1000sf',
            name: 'Blindside Herbicide', epa_reg_number: '101563-327',
          },
          {
            id: 's2', property_id: 'prop-1', application_date: '2026-06-12',
            application_rate: '0.13775', rate_unit: 'fl_oz/1000sf',
            name: 'Dismiss 64 oz', epa_reg_number: '101563-284',
          },
        ],
      });

      const res = await applicationLimits.checkLimits('cust-1', dismissNxt.id, new Date('2026-08-15T16:00:00Z'), db, {
        propertyId: 'prop-1',
        proposed: { ratePer1000: 0.175, unit: 'fl_oz' },
      });
      expect(res.allowed).toBe(true);
      expect(res.blocks).toEqual([]);
      expect(res.warnings).toHaveLength(1);
      expect(res.warnings[0]).toMatchObject({
        type: 'yearly_chemical_sum',
        matchType: 'chemical_family',
        matchValue: 'sulfentrazone',
        severity: 'warning',
        current: 100,
        max: 100,
      });
      expect(res.warnings[0].message).toContain('combined sulfentrazone');
      expect(res.warnings[0].message).toContain('150%');
      expect(res.warnings[0].message).toContain('warning only');
    });

    test('emits info approaching warning when projected sulfentrazone reaches >=75% without exceeding 100%', async () => {
      mockCheckDb({
        product: dismissNxt,
        familyHistory: [
          {
            id: 's1', property_id: 'prop-1', application_date: '2026-04-10',
            application_rate: '0.115', rate_unit: 'oz/1000sf',
            name: 'Blindside Herbicide', epa_reg_number: '101563-327',
          },
        ],
      });

      // 50% recorded + 30% proposed (0.105 / 0.35) = 80% -> info warning
      const res = await applicationLimits.checkLimits('cust-1', dismissNxt.id, new Date('2026-08-15T16:00:00Z'), db, {
        propertyId: 'prop-1',
        proposed: { ratePer1000: 0.105, unit: 'fl_oz' },
      });
      expect(res.allowed).toBe(true);
      expect(res.blocks).toEqual([]);
      expect(res.warnings).toHaveLength(1);
      expect(res.warnings[0]).toMatchObject({
        type: 'yearly_chemical_sum',
        matchValue: 'sulfentrazone',
        severity: 'info',
        current: 50,
      });
      expect(res.warnings[0].message).toContain('80%');
    });
  });

  describe('Snapshot 2.5TG rolling 365-day mass (13.774 lb / 1,000 sq ft)', () => {
    const snapshot = { id: 'p-snap', name: 'Snapshot 2.5TG', epa_reg_number: '62719-175', category: 'herbicide', moa_group: null };

    test('sums rolling 365-day mass across manual T&S and area_addon_bed_pre_emergent rows, warning without blocking', async () => {
      const pahQuery = chain({
        rows: [
          {
            id: 'sn1', property_id: 'prop-1', application_date: '2025-11-15',
            application_rate: '4.6', rate_unit: 'lb/1000sf',
            name: 'Snapshot 2.5TG', epa_reg_number: '62719-175',
          },
          {
            id: 'sn2', property_id: 'prop-1', application_date: '2026-03-10',
            // Quantity over area (manual Fast Complete / add-on path): 9.2 lb / 2,000 sq ft = 4.6 lb/1,000
            quantity_applied: '9.2', quantity_unit: 'lb', area_treated_sqft: 2000,
            name: 'Snapshot 2.5TG', epa_reg_number: '62719-175',
          },
          {
            id: 'sn3', property_id: 'prop-1', application_date: '2026-07-05',
            // Weight logged with no bed area -> conservative 4.6 lb/1,000 fallback (matches tree-shrub-completion-defaults)
            quantity_applied: '10', quantity_unit: 'lb', area_treated_sqft: null,
            name: 'Snapshot 2.5TG', epa_reg_number: '62719-175',
          },
        ],
      });
      db.mockImplementation((table) => {
        if (table === 'products_catalog') return chain({ first: snapshot });
        if (table === 'customers') return chain({ first: { id: 'cust-1', city: 'Sarasota' } });
        if (table === 'property_application_history') return chain({ rows: [] });
        if (table === 'property_application_history as pah') return pahQuery;
        if (table === 'product_limits') return chain({ rows: [] });
        if (table === 'service_records') return chain({ rows: [] });
        throw new Error(`unexpected table ${table}`);
      });

      // 4.6 * 3 = 13.8 lb/1,000 > 13.774 lb/1,000 (100.2%)
      const res = await applicationLimits.checkLimits('cust-1', snapshot.id, new Date('2026-09-01T16:00:00Z'), db, { propertyId: 'prop-1' });
      expect(res.allowed).toBe(true);
      expect(res.blocks).toEqual([]);
      expect(res.warnings).toHaveLength(1);
      expect(res.warnings[0]).toMatchObject({
        type: 'yearly_chemical_sum',
        matchType: 'chemical_family',
        matchValue: 'snapshot_2_5tg',
        severity: 'warning',
      });
      expect(res.warnings[0].current).toBeGreaterThan(100);
      expect(res.warnings[0].message).toContain('in the last 365 days');
      expect(res.warnings[0].message).toContain('warning only');
      // Verify rolling 365-day start boundary (2026-09-01 minus 364 days = 2025-09-02)
      expect(pahQuery.calls).toContainEqual(['where', 'pah.application_date', '>=', '2025-09-02']);
      expect(pahQuery.calls).toContainEqual(['where', 'pah.application_date', '<=', '2026-09-01']);
    });

    test('counts Snapshot and its generic, Quali-Pro T/I, toward one 365-day total', async () => {
      const generic = { id: 'p-ti', name: 'Quali-Pro T/I 2.5 G', epa_reg_number: '53883-435', category: 'herbicide', moa_group: null };
      mockCheckDb({
        product: generic,
        familyHistory: [
          { id: 'sn1', property_id: 'prop-1', application_date: '2026-01-15', application_rate: '4.6', rate_unit: 'lb', name: 'Snapshot 2.5TG', epa_reg_number: '62719-175' },
          { id: 'sn2', property_id: 'prop-1', application_date: '2026-04-15', application_rate: '4.6', rate_unit: 'lb', name: generic.name, epa_reg_number: generic.epa_reg_number },
        ],
      });
      // 9.2 lb recorded across both + 4.6 lb proposed = 13.8 lb (100.2%)
      const res = await applicationLimits.checkLimits('cust-1', generic.id, new Date('2026-10-15T16:00:00Z'), db, { propertyId: 'prop-1', proposed: { ratePer1000: 4.6, unit: 'lb' } });
      expect(res.blocks).toEqual([]);
      expect(res.warnings).toEqual([expect.objectContaining({ severity: 'warning', matchValue: 'snapshot_2_5tg' })]);
      expect(res.warnings[0].message).toContain('THIS APPLICATION WOULD EXCEED IT');
    });

    test('warns when a proposed bed pre-emergent add-on dose would push Snapshot over 13.774 lb/1,000 in 365 days', async () => {
      mockCheckDb({
        product: snapshot,
        familyHistory: [
          { id: 'sn1', property_id: 'prop-1', application_date: '2026-01-15', application_rate: '4.6', rate_unit: 'lb', name: 'Snapshot 2.5TG', epa_reg_number: '62719-175' },
          { id: 'sn2', property_id: 'prop-1', application_date: '2026-04-15', application_rate: '4.6', rate_unit: 'lb', name: 'Snapshot 2.5TG', epa_reg_number: '62719-175' },
          { id: 'sn3', property_id: 'prop-1', application_date: '2026-07-15', application_rate: '3.45', rate_unit: 'lb', name: 'Snapshot 2.5TG', epa_reg_number: '62719-175' },
        ],
      });

      // 12.65 lb recorded (91.8%) + 3.45 lb proposed = 16.1 lb (116.9%)
      const res = await applicationLimits.checkLimits('cust-1', snapshot.id, new Date('2026-10-15T16:00:00Z'), db, {
        propertyId: 'prop-1',
        proposed: { ratePer1000: 3.45, unit: 'lb' },
      });
      expect(res.allowed).toBe(true);
      expect(res.blocks).toEqual([]);
      expect(res.warnings).toHaveLength(1);
      expect(res.warnings[0]).toMatchObject({ severity: 'warning', matchValue: 'snapshot_2_5tg' });
      expect(res.warnings[0].message).toContain('THIS APPLICATION WOULD EXCEED IT');
    });
  });

  describe('weed-spot products: the ounces recorded on the lawn in 365 days against the label maximum for its size', () => {
    const celsius = { id: 'p-cel', name: 'Celsius WG', epa_reg_number: '101563-141', category: 'herbicide', moa_group: null };
    const entry = (day, amount, unit = 'oz', extra = {}) => ({ application_date: day, name: 'Celsius WG', epa_reg_number: '101563-141', sp_total_amount: amount, sp_amount_unit: unit, ...extra });
    // 10,000 sq ft: the label allows 1.7 oz of Celsius (48.2 g) and 0.573 oz of sulfosulfuron a year.
    const check = async (familyHistory, { product = celsius, property = { id: 'prop-1', is_primary: true }, lawnSqft = 10000, opts = { propertyId: 'prop-1' } } = {}) => {
      mockCheckDb({ product, familyHistory });
      const base = db.getMockImplementation();
      db.mockImplementation((table) => {
        if (table === 'customer_properties') return chain({ first: property });
        if (table === 'customer_turf_profiles') return chain({ first: lawnSqft == null ? undefined : { lawn_sqft: lawnSqft } });
        return base(table);
      });
      const res = await applicationLimits.checkLimits('cust-1', product.id, new Date('2026-12-22T16:00:00Z'), db, opts);
      expect(res).toMatchObject({ allowed: true, blocks: [] });
      return res.warnings.filter((w) => w.type === 'yearly_chemical_sum');
    };

    test('quiet below three quarters, a note from there to the maximum, a warning just over it', async () => {
      expect(await check([entry('2026-06-01', 0.6), entry('2026-09-01', 0.6)])).toEqual([]);
      expect(await check([entry('2026-06-01', 0.85), entry('2026-09-01', 0.85)])).toEqual([expect.objectContaining({ severity: 'info', current: 100 })]);
      const [over] = await check([entry('2026-06-01', 0.85), entry('2026-09-01', 0.87)]);
      expect(over).toMatchObject({ severity: 'warning', matchValue: 'celsius_lawn_amount', current: 101.2 });
      expect(over.message).toBe('Celsius WG: 48.8 g recorded on this lawn in the last 365 days. The label allows 48.2 g a year on 10,000 sq ft, so it is over the yearly limit. Warning only.');
    });

    test('an entry that alone passes the year counts, and is named with its date', async () => {
      const [one] = await check([entry('2026-09-04', 4), entry('2026-11-27', 5, 'g')]);
      expect(one.message).toContain("Check 4 oz on Sep 4, 2026: more than a full year's amount in one entry.");
      const [two] = await check([entry('2026-09-22', '4.000'), entry('2026-12-02', '4.000')]);
      expect(two.message).toContain("Check 4 oz on Sep 22, 2026 and 4 oz on Dec 2, 2026: each is more than a full year's amount in one entry.");
    });

    test('reads the corrected amount on the visit before the ledger copy, and names entries with no amount', async () => {
      // A real slip: the ledger kept 6,500 (the square feet) and the visit was corrected to 0.55 oz.
      expect(await check([entry('2026-08-31', 0.55, 'oz', { quantity_applied: '6500.000', quantity_unit: 'oz' })])).toEqual([]);
      const [warning] = await check([entry('2026-06-01', null, null, { quantity_applied: 2, quantity_unit: 'oz' }), entry('2026-07-01', null, null)]);
      expect(warning.message).toContain('1 with no amount recorded is not counted.');
    });

    test('Certainty and Sertay share one maximum', async () => {
      const certainty = { id: 'p-cer', name: 'Certainty Turf Herbicide', epa_reg_number: '59639-226', category: 'herbicide', moa_group: null };
      const sertay = entry('2026-06-01', 0.3, 'oz', { name: 'Atticus Sertay', epa_reg_number: '91234-120' });
      const [warning] = await check([sertay, entry('2026-09-01', 8.5, 'g', { name: certainty.name, epa_reg_number: '59639-226' })], { product: certainty });
      expect(warning).toMatchObject({ severity: 'warning', matchValue: 'sulfosulfuron_lawn_amount' });
    });

    test('says nothing without a size for the treated lawn', async () => {
      const rows = [entry('2026-09-04', 4)];
      expect(await check(rows, { lawnSqft: null })).toEqual([]);
      expect(await check(rows, { property: { id: 'prop-2', is_primary: false }, opts: { propertyId: 'prop-2' } })).toEqual([]);
      expect(await check(rows, { property: null })).toEqual([]);
      expect(await check(rows, { opts: {} })).toHaveLength(1); // no property named: the primary lawn
    });
  });

  describe('the lawn size is read for a family spread over the lawn, when a row needs it, and once for a visit', () => {
    const SIZE = ['customer_properties', 'customer_turf_profiles'];
    const reads = async (product, familyHistory, times = 1) => {
      mockCheckDb({ product, familyHistory });
      const base = db.getMockImplementation();
      const seen = [];
      db.mockImplementation((table) => {
        seen.push(table);
        if (table === SIZE[0]) return chain({ first: { id: 'prop-1', is_primary: true } });
        return table === SIZE[1] ? chain({ first: { lawn_sqft: 5000 } }) : base(table);
      });
      const opts = { propertyId: 'prop-1', lawnReads: new Map() };
      for (let n = 0; n < times; n += 1) await applicationLimits.checkLimits('cust-1', product.id, new Date('2026-10-15T16:00:00Z'), db, opts);
      return seen.filter((table) => SIZE.includes(table));
    };
    const crosscheck = { id: 'p-cc', name: 'LESCO Crosscheck Plus', epa_reg_number: '10404-120', category: 'insecticide', moa_group: null };
    const row = (extra) => ({ application_date: '2026-06-01', property_id: 'prop-1', name: crosscheck.name, epa_reg_number: crosscheck.epa_reg_number, ...extra });
    const mound = row({ sp_total_amount: 1, sp_amount_unit: 'fl_oz' });

    test('a mound in ounces reads it once for three products of the visit', async () => {
      expect(await reads(crosscheck, [mound], 3)).toEqual(SIZE);
    });

    test('a spot with its own rate, an empty year, and a family that is not spread read nothing', async () => {
      expect(await reads(crosscheck, [row({ application_rate: '0.5', rate_unit: 'fl_oz' })])).toEqual([]);
      expect(await reads(crosscheck, [])).toEqual([]);
      const acelepryn = { id: 'p-ace', name: 'Acelepryn Insecticide', epa_reg_number: '100-1489', category: 'insecticide', moa_group: null };
      expect(await reads(acelepryn, [{ ...mound, name: acelepryn.name, epa_reg_number: acelepryn.epa_reg_number }])).toEqual([]);
    });
  });

  test.each([
    ['Tenacity Herbicide', '100-1267', 'Torocity Herbicide', '91234-75', 0.184, 'fl_oz'],
    ['Heritage WDG', '100-1093', 'Azoxy 50WDG Select', '89442-35', 1.9, 'oz'],
    ['Heritage WDG', '100-1093', 'Strobe 50WG', '53883-343', 1.9, 'oz'],
    ['Sedgehammer Halosulfuron-methyl 75% Post Emergent Soluble Herbicide', '81880-1-10163', 'Empero Herbicide', '91234-31', 1.8, 'g'],
    ['Medallion SC', '100-1448', 'Fludioxonil SC Fungicide', '42750-255', 3.1, 'fl_oz'],
    ['Sedgehammer Halosulfuron-methyl 75% Post Emergent Soluble Herbicide', '81880-1-10163', 'Halo 75WDG Select', '89442-34', 1.8, 'g'],
    ['Acelepryn Insecticide', '100-1489', 'Asenra Insecticide', '91234-365', 0.46, 'fl_oz'],
    ['Acelepryn Insecticide', '100-1489', 'Acelepryn Xtra', '100-1680', 0.46, 'fl_oz', 0.92],
    ['Gravex 20 EW', '91234-283', 'Quali-Pro Myclobutanil 20EW T&O', '53883-431', 7, 'fl_oz'],
    ['Eagle 20EW Fungicide', '62719-463', 'Quali-Pro Myclobutanil 20EW T&O', '53883-431', 7, 'fl_oz'],
    ['Fusilade II Post Emergent Liquid Herbicide', '100-1084', 'Vendra II Herbicide', '91234-309', 0.9, 'fl_oz'],
    ['Dismiss 64 oz', '101563-284', 'Sulfentrazone 4SC Select', '89442-36', 0.18, 'fl_oz'],
    ['Merit 2F', '101563-60', 'LESCO Bandit 2F', '432-1312', 0.42, 'fl_oz'],
    ['Floramite Miticide 1 qt', '70506-537', 'Bifenamite 2SC', '42750-320', 0.4, 'fl_oz'],
    ['LESCO Bandit 2F', '432-1312', 'Merit 2F', '101563-60', 0.42, 'fl_oz'],
    ['Merit 2F', '101563-60', 'Quali-Pro Imidacloprid 2F T&O', '53883-514', 0.42, 'fl_oz'],
    ['Primo Maxx Plant Growth Regulator for Turf', '100-937', 'Quali-Pro T-Nex Plant Growth Regulator', '53883-353', 3.6, 'fl_oz'],
    ['Headway G', '100-1378', 'AzProp G Select', '89442-53', 9.7, 'lb'],
    ['Hexygon IQ Miticide', '10163-365', 'Hexamite 1AQ Select', '89442-59', 0.28, 'fl_oz'],
    ['Shortstop 2SC Plant Growth Regulator for Trees & Shrubs', '62097-34', 'Tide Paclo 2SC', '80697-4', 1.5, 'fl_oz'],
  ])('%s and its generic share one yearly total', async (brand, brandEpa, generic, genericEpa, rate, unit, genericRate = rate) => {
    const product = { id: 'p-gen', name: generic, epa_reg_number: genericEpa, category: 'herbicide', moa_group: null };
    const brandDose = { id: 'b1', property_id: 'prop-1', application_date: '2026-03-15', application_rate: String(rate), rate_unit: unit, name: brand, epa_reg_number: brandEpa };
    const run = async (familyHistory) => {
      mockCheckDb({ product, familyHistory });
      return applicationLimits.checkLimits('cust-1', product.id, new Date('2026-10-15T16:00:00Z'), db, { propertyId: 'prop-1', proposed: { ratePer1000: genericRate, unit } });
    };
    // One dose is about half the cap; the brand's dose takes it over. A warning, never a block.
    expect((await run([])).warnings).toEqual([]);
    const over = await run([brandDose]);
    expect(over).toMatchObject({ allowed: true, blocks: [], warnings: [{ type: 'yearly_chemical_sum', severity: 'warning' }] });
    expect(over.warnings[0].message).toContain('THIS APPLICATION WOULD EXCEED IT');
    // The names alone find the same pair; a neighbour with another label does not.
    expect(matchChemicalSumFamily({ name: brand })?.family.key).toBe(matchChemicalSumFamily({ name: generic })?.family.key);
    for (const name of ['Heritage G', 'Quali-Pro Strobe Pro SC', 'Empero Q-Pak', 'Artavia 2 SC (Azoxy)', 'Sedgehammer Plus Halosulfuron-Methyl 5% Post Emergent Soluble Herbicide']) expect(matchChemicalSumFamily({ name })).toBeNull();
  });

  test('a December sulfentrazone spray still counts in January, and a Merit 2F shrub drench never counts against the lawn', async () => {
    const select = { id: 'p-gen', name: 'Sulfentrazone 4SC Select', epa_reg_number: '89442-36', category: 'herbicide', moa_group: null };
    mockCheckDb({ product: select, familyHistory: [{ id: 's1', property_id: 'prop-1', application_date: '2026-12-10', application_rate: '0.2', rate_unit: 'oz/1000sf', name: 'Blindside Herbicide', epa_reg_number: '101563-327' }] });
    const january = await applicationLimits.checkLimits('cust-1', select.id, new Date('2027-01-15T16:00:00Z'), db, { propertyId: 'prop-1', proposed: { ratePer1000: 0.18, unit: 'fl_oz' } });
    expect(january).toMatchObject({ allowed: true, blocks: [] });
    expect(january.warnings[0].message).toMatch(/in the last 365 days.*WOULD EXCEED/s);

    const bandit = { id: 'p-gen', name: 'LESCO Bandit 2F', epa_reg_number: '432-1312', category: 'insecticide', moa_group: null };
    mockCheckDb({ product: bandit, familyHistory: [{ id: 'd1', property_id: 'prop-1', application_date: '2026-03-15', application_rate: '0.42', rate_unit: 'fl_oz', name: 'Merit 2F', epa_reg_number: '101563-60', ss_service_type: 'Tree & Shrub Care' }] });
    const lawn = await applicationLimits.checkLimits('cust-1', bandit.id, new Date('2026-10-15T16:00:00Z'), db, { propertyId: 'prop-1', proposed: { ratePer1000: 0.42, unit: 'fl_oz' } });
    expect(lawn.warnings).toEqual([]);
  });

  describe('outside pest sprays: the amounts on one home in a calendar year against a yearly maximum by area', () => {
    const demand = { id: 'p-dem', name: 'Demand CS', epa_reg_number: '100-1066', category: 'insecticide', moa_group: null };
    // 200 ft around is a 1,200 sq ft band: Demand's 1.2 fl oz per 1,000 a year is 1.44 fl oz.
    const spray = (flOz, extra = {}) => ({
      property_id: 'home-1', name: 'Demand CS', epa_reg_number: '100-1066', application_date: '2026-06-01', application_method: 'perimeter_spray',
      sp_total_amount: flOz, sp_amount_unit: 'fl_oz', sp_area_value: 200, sp_area_unit: 'linear_ft', ...extra,
    });
    const check = async (familyHistory, { product = demand, homes = [], opts = { propertyId: 'home-1', serviceType: 'Quarterly Pest Control' } } = {}) => {
      mockCheckDb({ product, familyHistory });
      const base = db.getMockImplementation();
      db.mockImplementation((table) => (table === 'customer_properties' ? chain({ rows: homes }) : base(table)));
      const res = await applicationLimits.checkLimits('cust-1', product.id, new Date('2026-12-22T16:00:00Z'), db, opts);
      expect(res).toMatchObject({ allowed: true, blocks: [] });
      return res.warnings.filter((w) => w.type === 'yearly_chemical_sum');
    };

    test('four visits at the starting rate are not over; a fifth is, and says so without blocking', async () => {
      const four = [0.35, 0.35, 0.35, 0.35].map((flOz) => spray(flOz));
      expect(await check(four)).toEqual([expect.objectContaining({ severity: 'info', current: 97.2 })]);
      expect(await check([...four, spray(0.35)])).toEqual([expect.objectContaining({ severity: 'warning', matchValue: 'lambda_cyhalothrin_band', message: expect.stringContaining('yearly maximum (1.2 fl oz/1,000 sq ft a year)') })]);
      expect(await check([spray(0.35), spray(0.35)])).toEqual([]);
    });

    test('Cyzmic counts with Demand, and a tsp amount is read as one', async () => {
      const cyzmic = { name: 'Cyzmic CS', epa_reg_number: '53883-389' };
      expect(await check([spray(0.8), spray(4.2, { ...cyzmic, sp_amount_unit: 'tsp' })])).toEqual([expect.objectContaining({ severity: 'warning', current: 104.2 })]);
    });

    test.each([['Scion Insecticide', '101563-363', 1.05], ['Temprid FX', '101563-165', 0.73]])('%s has its own maximum', async (name, epa, cap) => {
      const product = { ...demand, name, epa_reg_number: epa };
      const at = (share) => [spray(share * cap * 1.2, { name, epa_reg_number: epa })];
      expect(await check(at(1.05), { product })).toEqual([expect.objectContaining({ severity: 'warning', current: 105 })]);
      expect(await check(at(0.7), { product })).toEqual([]);
    });

    test('spot work is spread over the size saved for the home; with no size it is not counted, and indoor work never is', async () => {
      const spot = spray(1.6, { application_method: 'spot_treatment', sp_area_value: null, sp_area_unit: null });
      expect(await check([spot], { homes: [{ id: 'home-1', linear_ft_perimeter: 200 }] })).toEqual([expect.objectContaining({ severity: 'warning' })]);
      expect(await check([spot])).toEqual([]);
      expect(await check([spray(5, { application_method: 'crack_crevice' })])).toEqual([]);
    });

    test('spot work recorded only in indoor areas is not counted; one outdoor area, or a perimeter spray, still is', async () => {
      const homes = [{ id: 'home-1', linear_ft_perimeter: 200 }];
      const at = (area, extra = {}) => check([spray(1.6, { application_method: 'spot_treatment', sp_area_value: null, sp_area_unit: null, sp_application_area: area, ...extra })], { homes });
      expect(await at('Interior entry points')).toEqual([]);
      expect(await at('Kitchen, Interior entry points')).toEqual([]);
      expect(await at('Kitchen, Back yard')).toEqual([expect.objectContaining({ severity: 'warning' })]);
      expect(await at('Garage', { application_method: 'perimeter_spray' })).toEqual([expect.objectContaining({ severity: 'warning' })]);
    });

    test('two homes of one customer are never added together', async () => {
      const rows = [spray(0.8), spray(0.8, { property_id: 'home-2' })];
      expect(await check(rows, { opts: { serviceType: 'Quarterly Pest Control' } })).toEqual([]);
    });
  });

  // Owner 2026-12-26: Arena 0.25G and Arena 50 WDG on one lawn passed the label's 0.4 lb of clothianidin a year and nothing said so.
  describe('clothianidin: Arena 50 WDG, Arena 0.25G and Aloft LC G on one lawn in 365 days', () => {
    const arena50 = { id: 'p-a50', name: 'Arena 50 WDG', epa_reg_number: '59639-152', category: 'insecticide', moa_group: null };
    const lawn = { property_id: 'prop-1', application_method: 'broadcast_spray', ss_service_type: 'Every 6 Weeks Lawn Care Service' };
    const granular = (extra = {}) => ({ ...lawn, service_record_id: 'rec-nov', application_date: '2026-11-19', application_rate: '1.84', rate_unit: 'lb/1000sf', name: 'Nufarm Arena 0.25G Clothianidin 0.25 Systemic Granular Insecticide', epa_reg_number: '59639-157', ...extra });
    const spray = (extra = {}) => ({ ...lawn, service_record_id: 'rec-dec', application_date: '2026-12-26', application_rate: '0.22', rate_unit: 'oz/1000sf', name: 'Arena 50 WDG', epa_reg_number: '59639-152', ...extra });
    const closeout = { recordId: 'rec-dec', day: '2026-12-26' };
    const sum = async (familyHistory, opts = { propertyId: 'prop-1', closeout }) => {
      mockCheckDb({ product: arena50, familyHistory });
      const res = await applicationLimits.checkLimits('cust-1', arena50.id, new Date('2026-12-26T16:00:00Z'), db, opts);
      expect(res).toMatchObject({ allowed: true, blocks: [] });
      return res.warnings.filter((w) => w.type === 'yearly_chemical_sum');
    };

    test('the granules in November and the spray in December are about 125% of the year; either alone is under it', async () => {
      const [warning] = await sum([granular(), spray()]);
      expect(warning).toMatchObject({ severity: 'warning', matchValue: 'clothianidin', current: 124.9 });
      expect(extractYearlySumAdvisoryLines([warning])[0]).toMatchObject({ over: true, productName: 'Arena 50 WDG' });
      expect((await sum([granular()], { propertyId: 'prop-1', closeout: { recordId: 'rec-nov', day: '2026-11-19' } })).filter((w) => w.severity === 'warning')).toEqual([]);
      expect((await sum([spray()])).filter((w) => w.severity === 'warning')).toEqual([]);
    });

    test('a full label year in one pass is at the maximum, not over it', async () => {
      const [warning] = await sum([{ ...spray(), application_rate: '3.6', rate_unit: 'lb/1000sf', name: 'ALOFT LC G INSECTICIDE', epa_reg_number: '59639-215' }]);
      expect(warning.current).toBe(100);
      expect(extractYearlySumAdvisoryLines([warning])[0].over).toBe(false);
    });

    test('two different places are not added together; a row with no place counts at both', async () => {
      expect((await sum([granular({ treated_places: ['front'] }), spray({ treated_places: ['back'] })])).filter((w) => w.severity === 'warning')).toEqual([]);
      expect(await sum([granular({ treated_places: ['front', 'back'] }), spray({ treated_place: 'back' })])).toMatchObject([{ current: 124.9 }]);
      expect(await sum([granular({ treated_places: ['front'] }), spray()])).toMatchObject([{ current: 124.9 }]);
    });

    test('only the part of the lawn this visit treated is judged, and only when it treated the lawn', async () => {
      const front = [granular({ application_date: '2026-10-01', treated_places: ['front'] }), granular({ treated_places: ['front'], application_rate: '3.0' })];
      const over = async (rows, opts) => (await sum(rows, opts)).filter((w) => w.severity === 'warning');
      expect(await over([...front, spray({ treated_places: ['back'] })])).toEqual([]);
      expect(await over([...front, spray({ treated_places: ['front'] })])).toHaveLength(1);
      expect(await over([...front, spray({ ss_service_type: 'Tree & Shrub Care' })])).toEqual([]);
    });

    test('an overdue visit is judged on the day it was recorded, and another visit that day is not taken for it', async () => {
      const overdue = { propertyId: 'prop-1', closeout: { recordId: 'rec-dec', day: '2026-12-29' } };
      expect(await sum([granular(), spray({ application_date: '2026-12-29' })], overdue)).toMatchObject([{ current: 124.9 }]);
      const other = [granular({ treated_places: ['front'] }), spray({ service_record_id: 'rec-other', treated_places: ['front'] })];
      expect((await sum([...other, spray({ application_rate: '0.01', treated_places: ['back'] })])).filter((w) => w.severity === 'warning')).toEqual([]);
    });

    test('with no property on the visit, another home of the customer is not counted', async () => {
      const opts = { closeout };
      const rows = (home) => [granular({ property_id: home, application_rate: '3.6' }), spray()];
      expect((await sum(rows('prop-2'), opts)).filter((w) => w.severity === 'warning')).toEqual([]);
      expect((await sum(rows('prop-1'), opts)).filter((w) => w.severity === 'warning')).toHaveLength(1);
    });

    test('an earlier Arena 50 with no readable amount counts as its old full-year rate', async () => {
      const unreadable = spray({ service_record_id: 'rec-old', application_date: '2026-08-01', application_rate: null, rate_unit: null });
      expect(await sum([unreadable, granular({ service_record_id: 'rec-dec', application_date: '2026-12-26' })])).toMatchObject([{ severity: 'warning', current: 148.7 }]);
    });

    test('a lawn add-on on a pest visit counts as the lawn', async () => {
      const addOn = spray({ ss_service_type: 'Quarterly Pest Control', area_addon_key: 'area_addon_lawn_insect_spot' });
      const opts = { propertyId: 'prop-1', closeout, serviceType: 'Quarterly Pest Control' };
      expect(await sum([granular(), addOn], opts)).toMatchObject([{ severity: 'warning', current: 124.9 }]);
      expect(await sum([granular(), { ...addOn, area_addon_key: null }], opts)).toEqual([]);
    });

    test('a full year of Arena 50 at its own maximum is not over', async () => {
      const [warning] = await sum([spray({ application_rate: '0.294' })]);
      expect(extractYearlySumAdvisoryLines([warning])[0].over).toBe(false);
    });

    test('a visit entered late is judged with the sprays after it, and never with ones over 365 days apart', async () => {
      const over = async (rows, day) => (await sum(rows, { propertyId: 'prop-1', closeout: { recordId: 'rec-nov', day } })).filter((w) => w.current > 100);
      expect(await over([granular(), spray()], '2026-11-19')).toMatchObject([{ current: 124.9 }]);
      const mid = granular({ application_date: '2026-06-01', application_rate: '0.5' });
      expect(await over([granular({ service_record_id: 'rec-old', application_date: '2025-12-01' }), mid, spray()], '2026-06-01')).toEqual([]);
    });

    test('a shrub drench is not counted, and the screens before spraying are unchanged', async () => {
      expect((await sum([granular(), spray({ ss_service_type: 'Tree & Shrub Care' })])).filter((w) => w.severity === 'warning')).toEqual([]);
      expect(await sum([granular(), spray()], { propertyId: 'prop-1' })).toEqual([]);
    });

    test('every catalog name and EPA number reads as its own product, and the indoor Crossfire as none', () => {
      const member = (product) => matchChemicalSumFamily(product)?.member.key;
      expect(['Arena 50 WDG', 'Arena S.E. 50 WDG', 'Arena 50%'].map((name) => member({ name }))).toEqual(['arena_50_wdg', 'arena_50_wdg', 'arena_50_wdg']);
      expect(member({ name: 'Nufarm Arena 0.25G Clothianidin 0.25 Systemic Granular Insecticide' })).toBe('arena_025_g');
      expect(member({ epa_reg_number: '66330-70-59639' })).toBe('arena_025_g');
      expect(member({ name: 'ALOFT LC G INSECTICIDE' })).toBe('aloft_lc_g');
      expect(matchChemicalSumFamily({ name: 'MGK Crossfire Bed Bug Concentrate' })).toBeNull();
    });
  });

  test('matches EPA numbers even if product display name changed, and dedupes completion advisories', () => {
    expect(matchChemicalSumFamily({ name: 'Renamed Bifen', epa_reg_number: '10404-120' })?.family.key).toBe('turf_bifenthrin');
    expect(matchChemicalSumFamily({ name: 'Renamed Sulf', epa_reg_number: '101563-315' })?.member.key).toBe('dismiss_nxt');
    expect(matchChemicalSumFamily({ name: 'Renamed Pre-Em', epa_reg_number: '62719-175' })?.family.key).toBe('snapshot_2_5tg');
    expect(matchChemicalSumFamily({ name: 'Quali-Pro T/I 2.5 G' })?.family.key).toBe('snapshot_2_5tg');

    const seen = new Set();
    const first = extractYearlySumAdvisoryLines([
      { type: 'yearly_chemical_sum', severity: 'info', matchValue: 'sulfentrazone', message: 'approaching' },
      { type: 'yearly_chemical_sum', severity: 'warning', matchValue: 'snapshot_2_5tg', message: 'over cap', productName: 'Snapshot 2.5TG', current: 104 },
      { type: 'yearly_chemical_sum', severity: 'warning', matchValue: 'snapshot_2_5tg', message: 'duplicate' },
    ], seen);
    expect(first).toEqual([{ code: 'application_limit_yearly_chemical_sum', message: 'over cap', family: 'snapshot_2_5tg', productName: 'Snapshot 2.5TG', over: true }]);
    expect(extractYearlySumAdvisoryLines([
      { type: 'yearly_chemical_sum', severity: 'warning', matchValue: 'snapshot_2_5tg', message: 'repeat' },
    ], seen)).toEqual([]);
  });
});
