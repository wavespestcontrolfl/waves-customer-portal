'use strict';

const {
  costLineFromUsage,
  parseMultipackItemCount,
  parsePackCount,
} = require('../services/product-costing');
const {
  pricePestControl,
  pricePestInitialRoach,
  priceGermanRoach,
} = require('../services/pricing-engine/service-pricing');
const { PEST } = require('../services/pricing-engine/constants');
const migration = require('../models/migrations/20261203054500_pest_taurus_spu_and_hide_gr_init');

describe('PR 2: General Pest & Cockroach $0 cleanups (2026-12-02 all rec)', () => {
  test('Advion 1-tube multipack costing prices 4 x 30 g @ $29.85 at $7.46/tube without breaking parsePackCount', () => {
    expect(parsePackCount('4 x 30g tubes')).toBeNull();
    expect(parseMultipackItemCount('4 x 30 g')).toEqual({ count: 4, unit: 'each' });
    expect(parseMultipackItemCount('4 x 30g tubes')).toEqual({ count: 4, unit: 'tube' });
    expect(parseMultipackItemCount('4 tubes / 30 g')).toEqual({ count: 4, unit: 'tube' });

    const advionEvo = costLineFromUsage({
      product_name: 'Advion Evolution Cockroach Gel Bait',
      usage_amount: 1,
      usage_unit: 'tube',
      best_price: 29.85,
      container_size: '4 x 30 g',
      unit_size_oz: 4.23,
      cost_per_unit: null,
      cost_unit: null,
    });
    expect(advionEvo.source).toBe('best_price_multipack_count');
    expect(Math.round(advionEvo.cost * 100) / 100).toBe(7.46);

    const advionStandard = costLineFromUsage({
      product_name: 'Advion Cockroach Gel Bait',
      usage_amount: 1,
      usage_unit: 'tube',
      best_price: 28.94,
      container_size: '4 x 30g tubes',
      unit_size_oz: 4.23,
      cost_per_unit: null,
      cost_unit: null,
    });
    expect(Math.round(advionStandard.cost * 100) / 100).toBe(7.24);

    // Mismatched item noun and container nouns are refused (cost stays 0 with warning)
    const mismatched = costLineFromUsage({
      product_name: 'Advion Cockroach Gel Bait',
      usage_amount: 1,
      usage_unit: 'station',
      best_price: 28.94,
      container_size: '4 x 30g tubes',
    });
    expect(mismatched.cost).toBe(0);
    expect(mismatched.warning).toBeTruthy();

    const containerUsage = costLineFromUsage({
      product_name: 'Advion Evolution Cockroach Gel Bait',
      usage_amount: 1,
      usage_unit: 'case',
      best_price: 29.85,
      container_size: '4 x 30 g',
    });
    expect(containerUsage.cost).toBe(0);
    expect(containerUsage.warning).toBeTruthy();

    // Unrecognized count units like "application" must NOT divide a multipack price
    const blankUsage = costLineFromUsage({
      product_name: 'Advion Evolution Cockroach Gel Bait',
      usage_amount: 1,
      usage_unit: '',
      best_price: 29.85,
      container_size: '4 x 30 g',
    });
    expect(blankUsage.cost).toBe(0);
    expect(blankUsage.warning).toBeTruthy();

    const unknownUsage = costLineFromUsage({
      product_name: 'Advion Evolution Cockroach Gel Bait',
      usage_amount: 1,
      usage_unit: 'application',
      best_price: 29.85,
      container_size: '4 x 30 g',
    });
    expect(unknownUsage.cost).toBe(0);
    expect(unknownUsage.warning).toBeTruthy();
  });

  test('pestVisitCostModel uses real $2.26 house mix (two-tank recipe, 2026-12-24) + 7.8% callback reserve + indoor time/chem while keeping customer prices & floor untouched', () => {
    expect(PEST.floor).toBe(89); // in-code default unchanged (prod DB pricing_config keeps $79 untouched)
    expect(PEST.enforceFloorPostDiscount).toBe(false);

    const ext = pricePestControl({ homeSqFt: 2500, lotSqFt: 9000 }, { frequency: 'quarterly' });
    expect([ext.perApp, ext.annual, ext.monthly]).toEqual([115, 460, 38.33]);
    expect(ext.costs.materialPerVisit).toBe(2.26);
    expect(ext.costs.callbackReservePerVisit).toBeGreaterThan(0);
    expect(ext.costs.fullyAllocatedCost).toBeCloseTo(
      ext.costs.directServiceCost + ext.costs.driveLaborCost + ext.costs.callbackReservePerVisit,
      1,
    );

    const withIndoor = pricePestControl(
      { homeSqFt: 2500, lotSqFt: 9000, features: { indoor: true } },
      { frequency: 'quarterly' },
    );
    expect(withIndoor.perApp).toBe(130);
    expect(withIndoor.costs.materialPerVisit).toBe(6.26); // $2.26 + $4.00 indoor
    expect(withIndoor.costs.onSiteLaborCost).toBeGreaterThan(ext.costs.onSiteLaborCost);
    expect(withIndoor.costs.callbackReservePerVisit).toBeGreaterThan(ext.costs.callbackReservePerVisit);

    // Monthly & Bi-Monthly visits omit Taurus SC ($0.32) per inventory recipes & 4x/yr Taurus cap
    const bimonthly = pricePestControl({ homeSqFt: 2500, lotSqFt: 9000 }, { frequency: 'bimonthly' });
    const monthly = pricePestControl({ homeSqFt: 2500, lotSqFt: 9000 }, { frequency: 'monthly' });
    expect(bimonthly.costs.materialPerVisit).toBe(1.94);
    expect(monthly.costs.materialPerVisit).toBe(1.94);
    expect(bimonthly.margin).toBeGreaterThan(0.5);
    expect(monthly.margin).toBeGreaterThan(0.5);

    // Interior-only unit-band plans include indoor material & labor in cost/margin
    const { pricePestControlUnitBand } = require('../services/pricing-engine/service-pricing');
    const unitInterior = pricePestControlUnitBand({}, {
      band: { recurringPrice: 85, includedScope: 'interior_unit_general_pest' },
      frequency: 'quarterly',
      bedroomCount: 1,
    });
    expect(unitInterior.costs.materialPerVisit).toBe(6.26);
    expect(unitInterior.costs.onSiteLaborCost).toBeGreaterThan(ext.costs.onSiteLaborCost);
    expect(unitInterior.margin).toBeGreaterThan(0);
    expect(unitInterior.margin).toBeLessThan(1);
  });

  test('pricePestInitialRoach standalone 2-visit costing includes full 2-visit labor, drive, and materials with zero price change', () => {
    const standalone = pricePestInitialRoach({ homeSqFt: 2000 }, { roachType: 'regular', standalone: true });
    const addOn = pricePestInitialRoach({ homeSqFt: 2000 }, { roachType: 'regular', standalone: false });
    expect(standalone.treatments).toBe(2);
    expect(standalone.price).toBe(239); // in-code default unchanged ($0 price change)
    expect(standalone.costs.driveLaborMin).toBeGreaterThan(0);
    expect(standalone.costs.extraLaborMin).toBe(75); // 45m visit 1 + 30m follow-up (owner 2026-12-08)
    expect(standalone.costs.totalCost).toBeGreaterThan(addOn.costs.incrementalCost);
    expect(standalone.margin).toBeGreaterThan(0);
    expect(standalone.margin).toBeLessThan(1);
  });

  test('priceGermanRoach emits multi-visit cleanout costs and margin without changing prices', () => {
    const { legacyTiers } = require('../services/pricing-engine/constants').SPECIALTY.germanRoach;
    const [light, mod, heavy] = ['light', 'moderate', 'heavy']
      .map((severity) => priceGermanRoach({ homeSqFt: 2000 }, { soldTerms: { ...legacyTiers[severity], severity } }));
    expect(priceGermanRoach({ homeSqFt: 2000 }).costs).toEqual(light.costs); // a new quote costs what the two-visit level did
    expect([light.price, mod.price, heavy.price]).toEqual([350, 450, 550]);
    expect([light.visits, mod.visits, heavy.visits]).toEqual([2, 3, 4]);
    for (const r of [light, mod, heavy]) {
      expect(r.costs.totalCost).toBeGreaterThan(0);
      expect(r.costs.materialCost).toBeGreaterThan(0);
      expect(r.costs.onSiteLaborCost).toBeGreaterThan(0);
      expect(r.costs.driveLaborCost).toBeGreaterThan(0);
      expect(r.margin).toBeGreaterThan(0);
      expect(r.margin).toBeLessThan(1);
      expect(typeof r.marginFloorOk).toBe('boolean');
    }
    expect(heavy.costs.totalCost).toBeGreaterThan(mod.costs.totalCost);
    expect(mod.costs.totalCost).toBeGreaterThan(light.costs.totalCost);
  });

  test('guarded migration updates canonical Quarterly Pest Control Taurus SC 4.0 -> 1.6 fl oz, preserves staff edits, fits varchar(96) audit actions, and rolls back losslessly', async () => {
    for (const action of [migration.ACTION, migration.ROLLBACK_ACTION, migration.SVC_ACTION, migration.SVC_ROLLBACK_ACTION]) {
      expect(action.length).toBeLessThanOrEqual(96);
    }

    const catalog = [
      { id: 'p-taurus', name: 'Taurus SC' },
      { id: 'p-cross', name: 'LESCO Crosscheck Plus' },
      { id: 'p-antapex', name: 'Atticus Antapex WSG' },
      { id: 'p-surf', name: 'LESCO 90/10 Nonionic Surfactant' },
    ];
    const makeDb = (taurusAmount = 4, taurusNotes = migration.OLD_RECIPE_NOTE) => {
      const state = {
        service_product_usage: [
          { id: 'spu-1', service_type: 'Quarterly Pest Control', product_id: 'p-taurus', usage_amount: taurusAmount, usage_unit: 'fl_oz', usage_per_1000sf: null, is_primary: true, notes: taurusNotes },
          { id: 'spu-2', service_type: 'Quarterly Pest Control', product_id: 'p-cross', usage_amount: 2.5, usage_unit: 'fl_oz', usage_per_1000sf: null, is_primary: true, notes: migration.OLD_RECIPE_NOTE },
          { id: 'spu-3', service_type: 'Quarterly Pest Control', product_id: 'p-antapex', usage_amount: 10, usage_unit: 'g', usage_per_1000sf: null, is_primary: true, notes: migration.OLD_RECIPE_NOTE },
          { id: 'spu-4', service_type: 'Quarterly Pest Control', product_id: 'p-surf', usage_amount: 0.25, usage_unit: 'fl_oz', usage_per_1000sf: null, is_primary: false, notes: migration.OLD_RECIPE_NOTE },
        ],
        products_catalog: catalog,
        services: [{ id: 'svc-gr', service_key: 'german_roach_initial', customer_visible: true }],
        audit_log: [],
      };
      const matches = (row, conds) => conds.every((fn) => fn(row));
      const knex = (table) => {
        const conds = [];
        const chain = {
          where: (w) => {
            conds.push((r) => Object.entries(w).every(([k, v]) => String(r[k]) === String(v)));
            return chain;
          },
          whereIn: (col, vals) => {
            const set = new Set(vals.map(String));
            conds.push((r) => set.has(String(r[col])));
            return chain;
          },
          forUpdate: () => chain,
          select: () => chain,
          first: async () => (state[table] || []).find((r) => matches(r, conds)) || null,
          then: (resolve, reject) => Promise.resolve((state[table] || []).filter((r) => matches(r, conds))).then(resolve, reject),
          update: async (patch) => {
            let n = 0;
            for (const row of state[table] || []) {
              if (matches(row, conds)) { Object.assign(row, patch); n += 1; }
            }
            return n;
          },
          insert: (row) => {
            const inserted = { id: `aud-${state[table].length + 1}`, ...row };
            state[table].push(inserted);
            const p = Promise.resolve([inserted]);
            p.returning = () => Promise.resolve([inserted]);
            return p;
          },
        };
        return chain;
      };
      knex.schema = { hasTable: async () => true };
      knex.raw = async () => {};
      return { knex, state };
    };

    // 1. Staff-edited Taurus row (e.g. 2.0 fl_oz) is preserved untouched
    const edited = makeDb(2.0);
    await migration.up(edited.knex);
    expect(edited.state.service_product_usage.find((r) => r.id === 'spu-1').usage_amount).toBe(2.0);
    expect(edited.state.audit_log.filter((a) => a.action === migration.ACTION)).toHaveLength(0);

    // 2. Canonical unedited recipe updates Taurus 4 -> 1.6 fl_oz (keeping Surfactant 0.25 fl_oz), hides german_roach_initial, and rolls back cleanly
    const canonical = makeDb(4);
    await migration.up(canonical.knex);
    expect(canonical.state.service_product_usage.find((r) => r.id === 'spu-1').usage_amount).toBe(1.6);
    expect(canonical.state.service_product_usage.find((r) => r.id === 'spu-4').usage_amount).toBe(0.25);
    expect(canonical.state.services[0].customer_visible).toBe(false);
    expect(canonical.state.audit_log.filter((a) => a.action === migration.ACTION)).toHaveLength(1);
    expect(canonical.state.audit_log.filter((a) => a.action === migration.SVC_ACTION)).toHaveLength(1);

    await migration.down(canonical.knex);
    expect(canonical.state.service_product_usage.find((r) => r.id === 'spu-1').usage_amount).toBe(4);
    expect(canonical.state.services[0].customer_visible).toBe(true);
  });
});
