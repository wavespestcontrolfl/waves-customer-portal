'use strict';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
const { priceFoamDrill, priceRecurringFoam, priceTrenching, BIFENTHRIN_LABEL_BOTTLE } = require('../services/pricing-engine/service-pricing');
const { calculatePerimeter } = require('../services/pricing-engine/property-calculator');
const { computePublicPricingRanges } = require('../services/pricing-engine/public-ranges');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { serviceExcludedFromPercentDiscount } = require('../services/pricing-engine/discount-engine');
const { WAVEGUARD, SPECIALTY } = require('../services/pricing-engine/constants');
const {
  foamKnobSignalForReplay,
  foamRecurringKnobSignalForReplay,
  termiticideReplayOverrides,
  applyUnchangedRevisionPricingKnobs,
} = require('../services/estimate-tree-shrub-knob-replay');
const { CLIENT_IDENTITY_FIELDS } = require('../services/estimate-client-identity-fields');
const TaxCalculator = require('../services/tax-calculator');
const { deriveProposalDraft } = require('../services/estimate-proposal-generate');
const { MANATEE_ZIPS } = require('../config/county-zips');
const migration = require('../models/migrations/20261202210000_termite_wdo_tax_and_copy');

const BASE = {
  homeSqFt: 2000,
  stories: 1,
  lotSqFt: 10000,
  propertyType: 'single_family',
  zone: 'A',
  features: { shrubs: 'moderate', trees: 'moderate', complexity: 'standard' },
};

describe('Termite & WDO PR A: Foam guard, replay, bond exclusion, trench clamp, ranges, FL tax & migration', () => {
  test('Foam drill & recurring foam guard invalid points inside generateEstimate without breaking direct throws', () => {
    expect(() => priceFoamDrill(0)).toThrow(/positive whole number/);
    expect(() => priceFoamDrill(21)).toThrow(/exceeds the configured 20-point maximum/);
    expect(() => priceRecurringFoam('abc')).toThrow(/positive whole number/);

    for (const badPoints of [0, -2, 1.5, 21, 'abc']) {
      const estOneTime = generateEstimate({ ...BASE, services: { foam: { points: badPoints } } });
      const foamLine = estOneTime.lineItems.find((i) => i.service === 'foam_drill');
      expect(foamLine.quoteRequired).toBe(true);
      expect(foamLine.requiresManualReview).toBe(true);
      expect(foamLine.manualReviewReasons).toContain('foam_points_out_of_range');
      expect(foamLine.price).toBeNull();
      expect(estOneTime.pricingMetadata.manualReviewReasons).toContain('foam_points_out_of_range');

      const estRec = generateEstimate({ ...BASE, services: { foamRecurring: { points: badPoints, cadence: 'quarterly' } } });
      const recLine = estRec.lineItems.find((i) => i.service === 'foam_recurring');
      expect(recLine.quoteRequired).toBe(true);
      expect(recLine.requiresManualReview).toBe(true);
      expect(recLine.manualReviewReasons).toContain('foam_points_out_of_range');
      expect(recLine.annual).toBeNull();
      expect(Number.isFinite(estRec.summary.recurringAnnualAfterDiscount)).toBe(true);

      const mapped = mapV1ToLegacyShape(estRec);
      const mappedRec = mapped.recurring.services.find((s) => s.service === 'foam_recurring');
      expect(mappedRec.quoteRequired).toBe(true);
      expect(mappedRec.annual).toBeNull();
    }

    // Omitted / empty string continues using default 5 points
    const omitted = generateEstimate({ ...BASE, services: { foam: {} } });
    expect(omitted.lineItems.find((i) => i.service === 'foam_drill').price).toBe(priceFoamDrill(5).price);
  });

  test('Foam drill & recurring foam stamp and replay quote-time pricingKnobs cleanly', () => {
    const est = generateEstimate({
      ...BASE,
      services: {
        foam: { points: 10 },
        foamRecurring: { points: 10, cadence: 'quarterly' },
      },
    });
    const foamLine = est.lineItems.find((i) => i.service === 'foam_drill');
    const recLine = est.lineItems.find((i) => i.service === 'foam_recurring');
    expect(foamLine.pricingKnobs).toMatchObject({ canCost: 39.08, bitsCost: 8, floor: 0, marginDivisor: 0.45, laborRate: 35 });
    expect(recLine.pricingKnobs).toMatchObject({ canCost: 39.08, cadence: 'quarterly', cadenceMultiplier: 0.9, visits: 4 });

    const mapped = mapV1ToLegacyShape(est);
    const storedData = { engineInputs: { ...BASE, services: { foam: { points: 10 }, foamRecurring: { points: 10, cadence: 'quarterly' } } }, result: mapped };
    expect(foamKnobSignalForReplay(storedData)).toMatchObject({ canCost: 39.08 });
    expect(foamRecurringKnobSignalForReplay(storedData)).toMatchObject({ cadence: 'quarterly', visits: 4 });

    const origCanCost = SPECIALTY.foamDrill.canCost;
    try {
      SPECIALTY.foamDrill.canCost = 75.00;
      const overrides = termiticideReplayOverrides(storedData);
      const replayed = generateEstimate({ ...storedData.engineInputs, ...overrides });
      expect(replayed.lineItems.find((i) => i.service === 'foam_drill').price).toBe(foamLine.price);
      expect(replayed.lineItems.find((i) => i.service === 'foam_recurring').annual).toBe(recLine.annual);

      // Cadence change in revision keeps frozen unit rates but applies new cadence multiplier & visit count
      const changedCadence = generateEstimate({
        ...BASE,
        ...overrides,
        services: { foamRecurring: { points: 10, cadence: 'monthly' } },
      });
      const monthlyLine = changedCadence.lineItems.find((i) => i.service === 'foam_recurring');
      expect(monthlyLine.visitsPerYear).toBe(12);
      expect(monthlyLine.pricingKnobs.canCost).toBe(39.08);
      expect(monthlyLine.pricingKnobs.cadenceMultiplier).toBe(0.8);
    } finally {
      SPECIALTY.foamDrill.canCost = origCanCost;
    }
  });

  test('termite_bond_1yr / 5yr / 10yr are excluded from WaveGuard % discounts', () => {
    for (const key of ['termite_bond', 'termite_bond_1yr', 'termite_bond_5yr', 'termite_bond_10yr']) {
      expect(WAVEGUARD.excludedFromPercentDiscount[key]).toBe(true);
      expect(serviceExcludedFromPercentDiscount(key)).toBe(true);
    }
  });

  test('Trenching manual concrete >60% clamps to 60% with explicit staff warning', () => {
    const res = priceTrenching({ perimeter: 200 }, { concretePct: 80, labelConfirmed: true });
    expect(res.concretePct).toBe(0.6);
    expect(res.requiresManualReview).toBe(true);
    expect(res.manualReviewReasons).toContain('concrete_pct_clamped');
    expect(res.warnings.some((w) => /clamped to 60%/i.test(w))).toBe(true);
  });

  test('public-ranges removes WaveGuard % claim on termite bait, uses 0.5 ft trench depth, and sweeps 20 foam points', () => {
    const ranges = computePublicPricingRanges({ refresh: true });
    const bait = ranges.services.find((s) => s.key === 'termite_bait_monitoring');
    const trench = ranges.services.find((s) => s.key === 'termite_trenching');
    const foam = ranges.services.find((s) => s.key === 'foam_drill');

    expect(bait.notes).not.toMatch(/discount up to/i);
    expect(bait.notes).toMatch(/Counts toward your WaveGuard multi-service tier/i);
    expect(foam.high).toBe(priceFoamDrill(20, {}).price);

    // 0.5 ft baseline trench price on smallest typical profile matches calculatePerimeter(1085, 'simple')
    const minTrenchAtHalfFt = Math.min(...Object.keys(SPECIALTY.trenching.products).map((productKey) => priceTrenching({ footprint: 1085 }, {
      perimeterLF: calculatePerimeter(1085, 'simple'),
      productKey,
      applicationRate: 'standard',
      trenchDepthFt: 0.5,
      warrantyTier: 'none',
      concretePct: 0.2,
      labelConfirmed: true,
      labelBottle: BIFENTHRIN_LABEL_BOTTLE,
    }).price));
    expect(trench.low).toBe(Math.floor(minTrenchAtHalfFt));
    expect(trench.low).toBeLessThan(2000);
  });

  test('FL Rule 12A-1.009: commercial WDO & termite inspections are taxable, residential exempt', async () => {
    const store = {
      service_taxability: [
        {
          service_key: 'wdo_inspection',
          service_label: 'WDO Inspection (Real Estate)',
          is_taxable: false,
          residential_taxable: true,
          fl_statute_ref: 'FL §212.08(6)',
          notes: 'Old note',
        },
        {
          service_key: 'termite_inspection',
          service_label: 'Termite Inspection (Standalone)',
          is_taxable: false,
          residential_taxable: true,
          fl_statute_ref: 'FL §212.08(6)',
          notes: 'Old note',
        },
      ],
      services: [
        { id: 'svc-wdo', service_key: 'wdo_inspection', tax_service_key: null },
      ],
      service_discount_rules: [
        { service_key: 'termite_bait', tier_qualifier: true, exclude_from_pct_discount: true },
      ],
      pricing_config: [
        {
          config_key: 'onetime_trenching',
          data: {
            products: {
              bifen_it: { warnings: ['Do not attach long repair-and-retreat warranty without admin approval.'] },
              talstar_p: { warnings: ['Do not attach long repair-and-retreat warranty without admin approval.'] },
            },
          },
        },
      ],
      pricing_config_audit: [],
    };

    const makeKnex = () => {
      const knexFn = (table) => {
        let whereObj = {};
        let whereInCol = null;
        let whereInVals = null;
        const applyFilter = (rows) => rows.filter((r) => {
          for (const [k, v] of Object.entries(whereObj)) {
            if (r[k] !== v) return false;
          }
          if (whereInCol && !whereInVals.includes(r[whereInCol])) return false;
          return true;
        });
        const builder = {
          where(arg) {
            if (typeof arg === 'function') return builder;
            if (arg && typeof arg === 'object') Object.assign(whereObj, arg);
            return builder;
          },
          orWhere() { return builder; },
          andWhere() { return builder; },
          whereNull() { return builder; },
          orWhereNotNull() { return builder; },
          whereIn(col, vals) { whereInCol = col; whereInVals = vals; return builder; },
          orderBy() { return builder; },
          async first() {
            const rows = applyFilter(store[table] || []);
            return rows[0] ? { ...rows[0] } : undefined;
          },
          async update(patch) {
            for (const row of applyFilter(store[table] || [])) {
              Object.assign(row, patch);
            }
            return 1;
          },
          insert(payload) {
            const list = Array.isArray(payload) ? payload : [payload];
            const exec = () => {
              for (const item of list) {
                store[table].push({ id: store[table].length + 1, ...item });
              }
            };
            return {
              onConflict() { return { ignore: async () => exec() }; },
              then(res, rej) { exec(); return Promise.resolve([1]).then(res, rej); },
            };
          },
          async del() {
            const matches = new Set(applyFilter(store[table] || []));
            store[table] = (store[table] || []).filter((r) => !matches.has(r));
          },
        };
        return builder;
      };
      knexFn.schema = {
        hasTable: async (t) => Object.prototype.hasOwnProperty.call(store, t),
        hasColumn: async () => true,
      };
      knexFn.fn = { now: () => '2026-12-02T00:00:00Z' };
      return knexFn;
    };

    const knex = makeKnex();
    await migration.up(knex);
    // Idempotent re-run adds nothing twice
    await migration.up(knex);

    expect(store.service_taxability.every((r) => r.is_taxable === true && r.residential_taxable === false)).toBe(true);
    expect(store.services[0].tax_service_key).toBe('wdo_inspection');
    expect(store.service_discount_rules.filter((r) => r.service_key.startsWith('termite_bond_') && r.exclude_from_pct_discount === true)).toHaveLength(3);
    const trenchData = store.pricing_config[0].data;
    expect(JSON.parse(trenchData).products.bifen_it.warnings[0]).toContain('retreatment-only');
    expect(JSON.parse(trenchData).products.talstar_p.warnings[0]).toContain('retreatment-only');

    // Verify TaxCalculator with updated rows
    const calcDb = (custType) => {
      const conn = (table) => {
        let keyLookup = null;
        return {
          where(arg, op) {
            if (typeof arg === 'function') arg.call(this, this);
            else if (arg === 'service_key' && op) keyLookup = op;
            return this;
          },
          orWhere() { return this; },
          andWhere() { return this; },
          whereNull() { return this; },
          orWhereNotNull() { return this; },
          orderBy() { return this; },
          async first() {
            if (table === 'customers') return { id: 'c1', property_type: custType, zip: MANATEE_ZIPS[0] };
            if (table === 'tax_exemptions') return null;
            if (table === 'service_taxability') return store.service_taxability.find((r) => r.service_key === keyLookup) || null;
            if (table === 'tax_rates') return { county: 'Manatee', combined_rate: '0.07', state_rate: '0.06', county_surtax: '0.01' };
            return null;
          },
        };
      };
      return conn;
    };

    const commWdoTax = await TaxCalculator.calculateTax('c1', 'wdo_inspection', 250, { database: calcDb('commercial') });
    expect(commWdoTax.taxable).toBe(true);
    expect(commWdoTax.amount).toBe(17.5);

    const resWdoTax = await TaxCalculator.calculateTax('c1', 'wdo_inspection', 250, { database: calcDb('residential') });
    expect(resWdoTax.taxable).toBe(false);
    expect(resWdoTax.amount).toBe(0);

    // Commercial proposal generator follows FL Rule 12A-1.009
    const propDraft = await deriveProposalDraft({
      category: 'COMMERCIAL',
      estimate_data: { result: { oneTime: { items: [{ service: 'wdo_inspection', name: 'WDO Inspection', price: 250 }] } } },
    });
    expect(propDraft.correctiveWork[0].taxable).toBe(true);

    // Migration down() restores prior state cleanly
    await migration.down(knex);
    expect(store.service_taxability.every((r) => r.is_taxable === false && r.residential_taxable === true)).toBe(true);
    expect(store.services[0].tax_service_key).toBeNull();
    expect(store.service_discount_rules.filter((r) => r.service_key.startsWith('termite_bond_'))).toHaveLength(0);
    expect(JSON.parse(store.pricing_config[0].data).products.bifen_it.warnings[0]).toContain('repair-and-retreat');
  });

  test('migration down() preserves post-migration trenching price edits and manual warning edits', async () => {
    const store = {
      service_taxability: [],
      services: [],
      service_discount_rules: [],
      pricing_config: [
        {
          config_key: 'onetime_trenching',
          data: {
            dirt_rate: 10,
            products: {
              bifen_it: { warnings: ['Do not attach long repair-and-retreat warranty without admin approval.'] },
              talstar_p: { warnings: ['Do not attach long repair-and-retreat warranty without admin approval.'] },
            },
          },
        },
      ],
      pricing_config_audit: [],
    };
    const makeKnex = () => {
      const fn = (table) => {
        let whereObj = {};
        const builder = {
          where(arg) { if (arg && typeof arg === 'object') Object.assign(whereObj, arg); return builder; },
          whereIn() { return builder; },
          whereNull() { return builder; },
          orderBy() { return builder; },
          async first() {
            const rows = (store[table] || []).filter((r) => Object.entries(whereObj).every(([k, v]) => r[k] === v));
            return rows[0] ? { ...rows[0] } : undefined;
          },
          async update(patch) {
            for (const r of (store[table] || []).filter((row) => Object.entries(whereObj).every(([k, v]) => row[k] === v))) {
              Object.assign(r, patch);
            }
            return 1;
          },
          insert(payload) {
            const item = Array.isArray(payload) ? payload[0] : payload;
            const exec = () => store[table].push({ id: store[table].length + 1, ...item });
            return {
              onConflict() { return { ignore: async () => exec() }; },
              then(res, rej) { exec(); return Promise.resolve([1]).then(res, rej); },
            };
          },
          async del() {},
        };
        return builder;
      };
      fn.schema = { hasTable: async (t) => Object.prototype.hasOwnProperty.call(store, t), hasColumn: async () => true };
      fn.fn = { now: () => '2026-12-02T00:00:00Z' };
      return fn;
    };

    const knex = makeKnex();
    await migration.up(knex);
    const liveData = JSON.parse(store.pricing_config[0].data);
    liveData.dirt_rate = 12;
    liveData.products.talstar_p.warnings[0] = 'Custom staff warning edit';
    store.pricing_config[0].data = JSON.stringify(liveData);

    await migration.down(knex);
    const rolledBack = JSON.parse(store.pricing_config[0].data);
    expect(rolledBack.dirt_rate).toBe(12);
    expect(rolledBack.products.bifen_it.warnings[0]).toContain('repair-and-retreat');
    expect(rolledBack.products.talstar_p.warnings[0]).toBe('Custom staff warning edit');
  });

  test('replay & revision scrub untrusted foamPricingKnobs and foamRecurringPricingKnobs', () => {
    expect(CLIENT_IDENTITY_FIELDS).toContain('foamPricingKnobs');
    expect(CLIENT_IDENTITY_FIELDS).toContain('foamRecurringPricingKnobs');

    const emptyOverrides = termiticideReplayOverrides({});
    expect(Object.prototype.hasOwnProperty.call(emptyOverrides, 'foamPricingKnobs')).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(emptyOverrides, 'foamRecurringPricingKnobs')).toBe(true);
    expect(emptyOverrides.foamPricingKnobs).toBeUndefined();
    expect(emptyOverrides.foamRecurringPricingKnobs).toBeUndefined();

    const spoofedRev = {
      foamPricingKnobs: { canCost: 1, bitsCost: 0, marginDivisor: 0.9, laborRate: 1 },
      foamRecurringPricingKnobs: { canCost: 1, bitsCost: 0, marginDivisor: 0.9, laborRate: 1 },
      services: { foam: { points: 5 }, foamRecurring: { points: 5, cadence: 'quarterly' } },
    };
    applyUnchangedRevisionPricingKnobs(spoofedRev, { oneTime: { items: [] }, recurring: { services: [] } }, { pricing_authority: 'SERVER' });
    expect(spoofedRev.foamPricingKnobs).toBeUndefined();
    expect(spoofedRev.foamRecurringPricingKnobs).toBeUndefined();

    const untrustedDraftRev = {
      foamPricingKnobs: { canCost: 1, bitsCost: 0, marginDivisor: 0.9, laborRate: 1 },
      foamRecurringPricingKnobs: { canCost: 1, bitsCost: 0, marginDivisor: 0.9, laborRate: 1 },
      services: { foam: { points: 5 } },
    };
    applyUnchangedRevisionPricingKnobs(untrustedDraftRev, { oneTime: { items: [] } }, { status: 'draft', pricing_authority: 'CLIENT_FALLBACK' });
    expect(untrustedDraftRev.foamPricingKnobs).toBeUndefined();
    expect(untrustedDraftRev.foamRecurringPricingKnobs).toBeUndefined();
  });

  test('explicit blank or null foam point counts route to manual review instead of 5-point default', () => {
    const omittedOneTime = generateEstimate({ homeSqFt: 2000, services: { foam: {} } });
    const omittedLine = omittedOneTime.lineItems.find((i) => i.service === 'foam_drill');
    expect(omittedLine.points).toBe(5);
    expect(omittedLine.quoteRequired).toBeFalsy();

    for (const blankVal of ['', '   ', null]) {
      const ot = generateEstimate({ homeSqFt: 2000, services: { foam: { points: blankVal } } });
      const line = ot.lineItems.find((i) => i.service === 'foam_drill');
      expect(line.quoteRequired).toBe(true);
      expect(line.requiresManualReview).toBe(true);
      expect(line.manualReviewReasons).toContain('foam_points_out_of_range');

      const rec = generateEstimate({ homeSqFt: 2000, services: { foamRecurring: { points: blankVal, cadence: 'quarterly' } } });
      const recLine = rec.lineItems.find((i) => i.service === 'foam_recurring');
      expect(recLine.quoteRequired).toBe(true);
      expect(recLine.requiresManualReview).toBe(true);
      expect(recLine.manualReviewReasons).toContain('foam_points_out_of_range');
    }

    const omittedRec = generateEstimate({ homeSqFt: 2000, services: { foamRecurring: { cadence: 'quarterly' } } });
    const omittedRecLine = omittedRec.lineItems.find((i) => i.service === 'foam_recurring');
    expect(omittedRecLine.points).toBe(5);
    expect(omittedRecLine.quoteRequired).toBeFalsy();

    // Mapped legacy shape for invalid recurring foam leaves mo/monthly/annual as null (never 0)
    const invalidRec = generateEstimate({ homeSqFt: 2000, services: { foamRecurring: { points: 0, cadence: 'quarterly' } } });
    const invalidMapped = mapV1ToLegacyShape(invalidRec, 2000);
    const invalidMappedSvc = invalidMapped.recurring.services.find((s) => s.service === 'foam_recurring');
    expect(invalidMappedSvc.quoteRequired).toBe(true);
    expect(invalidMappedSvc.mo).toBeNull();
    expect(invalidMappedSvc.monthly).toBeNull();
    expect(invalidMappedSvc.annual).toBeNull();
  });

  test('revision does not reuse foam stamp when submitted point count or cadence changed', () => {
    const original = generateEstimate({
      homeSqFt: 2000,
      services: { foam: { points: 5 }, foamRecurring: { points: 5, cadence: 'quarterly' } },
      foamPricingKnobs: { canCost: 30, bitsCost: 5, marginDivisor: 0.5, laborRate: 30 },
      foamRecurringPricingKnobs: { canCost: 30, bitsCost: 5, marginDivisor: 0.5, laborRate: 30, cadence: 'quarterly', cadenceMultiplier: 0.9, visits: 4 },
    });
    const storedData = { result: mapV1ToLegacyShape(original, 2000) };

    const unchangedRev = { services: { foam: { points: 5 }, foamRecurring: { points: 5, cadence: 'quarterly' } } };
    applyUnchangedRevisionPricingKnobs(unchangedRev, storedData, { pricing_authority: 'SERVER' });
    expect(unchangedRev.foamPricingKnobs).toBeTruthy();
    expect(unchangedRev.foamRecurringPricingKnobs).toBeTruthy();

    const expandedRev = { services: { foam: { points: 20 }, foamRecurring: { points: 12, cadence: 'quarterly' } } };
    applyUnchangedRevisionPricingKnobs(expandedRev, storedData, { pricing_authority: 'SERVER' });
    expect(expandedRev.foamPricingKnobs).toBeUndefined();
    expect(expandedRev.foamRecurringPricingKnobs).toBeUndefined();

    const recadencedRev = { services: { foamRecurring: { points: 5, cadence: 'monthly' } } };
    applyUnchangedRevisionPricingKnobs(recadencedRev, storedData, { pricing_authority: 'SERVER' });
    expect(recadencedRev.foamRecurringPricingKnobs).toBeUndefined();
  });

  test('migration down() preserves later inspection taxability and wdo tax_service_key edits', async () => {
    const store = {
      service_taxability: [
        { service_key: 'wdo_inspection', is_taxable: false, residential_taxable: true, fl_statute_ref: 'FL §212.08(6)', notes: 'Old note' },
        { service_key: 'termite_inspection', is_taxable: false, residential_taxable: true, fl_statute_ref: 'FL §212.08(6)', notes: 'Old note' },
      ],
      services: [{ id: 'svc-wdo', service_key: 'wdo_inspection', tax_service_key: null }],
      service_discount_rules: [],
      pricing_config: [],
      pricing_config_audit: [],
    };
    const makeKnex = () => {
      const fn = (table) => {
        let whereObj = {};
        let whereInCol = null;
        let whereInVals = null;
        const nullCols = [];
        const apply = (rows) => rows.filter((row) => Object.entries(whereObj).every(([k, v]) => row[k] === v)
          && (!whereInCol || whereInVals.includes(row[whereInCol]))
          && nullCols.every((c) => row[c] == null));
        const builder = {
          where(arg) { if (arg && typeof arg === 'object') Object.assign(whereObj, arg); return builder; },
          whereIn(col, vals) { whereInCol = col; whereInVals = vals; return builder; },
          whereNull(col) { nullCols.push(col); return builder; },
          orderBy() { return builder; },
          async first() {
            const rows = apply(store[table] || []);
            return rows[0] ? { ...rows[0] } : undefined;
          },
          async update(patch) {
            for (const r of apply(store[table] || [])) {
              Object.assign(r, patch);
            }
            return 1;
          },
          insert(payload) {
            const item = Array.isArray(payload) ? payload[0] : payload;
            const exec = () => store[table].push({ id: store[table].length + 1, ...item });
            return {
              onConflict() { return { ignore: async () => exec() }; },
              then(res, rej) { exec(); return Promise.resolve([1]).then(res, rej); },
            };
          },
          async del() {
            const matches = new Set(apply(store[table] || []));
            store[table] = (store[table] || []).filter((r) => !matches.has(r));
          },
        };
        return builder;
      };
      fn.schema = { hasTable: async (t) => Object.prototype.hasOwnProperty.call(store, t), hasColumn: async () => true };
      fn.fn = { now: () => '2026-12-02T00:00:00Z' };
      return fn;
    };

    const knex = makeKnex();
    await migration.up(knex);
    // Admin updates WDO taxability note, service tax_service_key, and 1yr bond rule tier_qualifier after deploy
    store.service_taxability[0].notes = 'Admin manual override note';
    store.services[0].tax_service_key = 'custom_wdo_tax_key';
    const bond1 = store.service_discount_rules.find((r) => r.service_key === 'termite_bond_1yr');
    bond1.tier_qualifier = true;

    await migration.down(knex);
    // Custom edits survive rollback, while untouched migrated fields still revert
    expect(store.service_taxability[0].is_taxable).toBe(false);
    expect(store.service_taxability[0].notes).toBe('Admin manual override note');
    expect(store.service_taxability[1].is_taxable).toBe(false);
    expect(store.services[0].tax_service_key).toBe('custom_wdo_tax_key');
    expect(store.service_discount_rules.map((r) => r.service_key)).toEqual(['termite_bond_1yr']);
  });

  test('safeFoamEstimateLine rethrows unexpected non-point pricing errors instead of masking them', () => {
    const prevCanCost = SPECIALTY.foamDrill.canCost;
    SPECIALTY.foamDrill.canCost = Number.NaN;
    try {
      // Valid 5 points, broken config should not be masked if tiers missing
      const prevTiers = SPECIALTY.foamDrill.tiers;
      SPECIALTY.foamDrill.tiers = null;
      try {
        expect(() => generateEstimate({ homeSqFt: 2000, services: { foam: { points: 5 } } })).toThrow();
      } finally {
        SPECIALTY.foamDrill.tiers = prevTiers;
      }
    } finally {
      SPECIALTY.foamDrill.canCost = prevCanCost;
    }
  });
});
