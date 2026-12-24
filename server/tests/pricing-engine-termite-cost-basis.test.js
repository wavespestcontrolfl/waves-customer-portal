/**
 * Termite station cost basis + inventory catalog link (plan 2026-09-03 §A1).
 *
 *  - priceTermiteBait emits a REPORT-ONLY costs block (service labor,
 *    cartridge replacement, follow-up reserve) and materialCostSource, and
 *    the install price follows the $24.00 station cost.
 *  - syncConstantsFromDB links the Trelona station and cartridge cost to the
 *    catalog ONLY through an approved, active vendor price inside the sanity
 *    band, stamps the source, self-heals when the link is off, and re-applies
 *    the config value each sync.
 */
const constants = require('../services/pricing-engine/constants');
const { syncConstantsFromDB } = require('../services/pricing-engine/db-bridge');
const { priceTermiteBait } = require('../services/pricing-engine/service-pricing');
const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { validatePricingConfigData } = require('../routes/admin-pricing-config');
const replay = require('../services/estimate-tree-shrub-knob-replay');

const snapshot = JSON.parse(JSON.stringify(constants.TERMITE));
function restoreTermite() {
  for (const key of Object.keys(constants.TERMITE)) delete constants.TERMITE[key];
  Object.assign(constants.TERMITE, JSON.parse(JSON.stringify(snapshot)));
}

const vendorQueries = [];
function linkDb({ termiteInstall = {}, catalogRows = [], approvedVendorPricingRows = [] } = {}) {
  const db = (table) => {
    if (table === 'products_catalog') {
      const q = { whereIn: jest.fn(() => q), where: jest.fn(() => q), select: jest.fn(async () => catalogRows) };
      return q;
    }
    if (table === 'vendor_pricing') {
      const q = { whereIn: jest.fn(() => q), where: jest.fn(() => q), whereRaw: jest.fn(() => q), select: jest.fn(async () => approvedVendorPricingRows) };
      vendorQueries.push(q);
      return q;
    }
    const query = {
      select: jest.fn(async () => (table === 'pricing_config'
        ? [{ config_key: 'termite_install', data: { multiplier: 1.45, trelona_bait: 24.0, advance_bait: 13.16, labor_per_station: 5.25, misc_per_station: 0.75, ...termiteInstall } }]
        : [])),
      orderBy: jest.fn(() => query),
      then: (resolve) => resolve([]),
    };
    return query;
  };
  db.schema = { hasTable: jest.fn(async () => true) };
  return db;
}

const STATION_ROW = { name: 'Trelona ATBS Bait Station', best_price: '384.00', container_size: '16 stations', best_vendor_pricing_id: 'vp-station' };
const CARTRIDGE_ROW = { name: 'Trelona Compressed Termite Bait Cartridges', best_price: '170.75', container_size: '25 cartridges', best_vendor_pricing_id: 'vp-cartridge' };

describe('termite station cost basis (plan §A1)', () => {
  afterEach(restoreTermite);

  test('2,000 sf Trelona install prices off $24.00/station and reports the cost model', () => {
    const li = priceTermiteBait({ footprint: 2000, features: { complexity: 'standard' } }, { system: 'trelona' });
    expect(li.stations).toBe(12);
    // (224 ft + 12) / 20 = 12 stations × ($24.00 + $5.25 + $0.75) × 1.45 = $522
    expect(li.installation.price).toBe(522);
    expect(li.materialCostSource).toEqual({ station: 'config', cartridge: 'config' });
    expect(li.costs).toMatchObject({
      stationCost: 24,
      cartridgeCost: 6.83,
      cartridgesPerStation: 2,
      cartridgeReplacementRate: 0.33,
      followUpVisitReserve: 0.25,
      serviceMinutesPerVisit: 40.8, // 12 × 2.4 + 12 reporting drive
      serviceVisitsPerYear: 4,
      installMaterial: 360,
    });
    // 24 cartridges × 33% × $6.83 = $54.09; 40.8 min at $35/hr = $23.80/visit
    expect(li.costs.cartridgeReplacementAnnual).toBe(54.09);
    expect(li.costs.serviceLaborPerVisit).toBe(23.8);
    expect(li.costs.followUpReserveAnnual).toBe(5.95);
    expect(li.costs.annualTotal).toBeCloseTo(li.costs.serviceLaborAnnual + li.costs.cartridgeReplacementAnnual + li.costs.followUpReserveAnnual, 1);
    // The cost model never touches the price: monitoring stays on the bracket.
    expect(li.monitoring.annual).toBe(288);
  });

  test('costs block tolerates missing cartridge inputs (fresh-env / older config)', () => {
    delete constants.TERMITE.cartridges;
    const li = priceTermiteBait({ footprint: 2000, features: { complexity: 'standard' } }, { system: 'trelona' });
    expect(li.installation.price).toBe(522);
    expect(li.costs.cartridgeReplacementAnnual).toBe(0);
    expect(li.costs.followUpReserveAnnual).toBe(0);
    expect(li.costs.cartridgeModel).toBe('none');
    expect(li.materialCostSource).toEqual({ station: 'config', cartridge: 'none' });
  });
});

describe('termite catalog link (db-bridge)', () => {
  afterEach(restoreTermite);

  test('approved catalog prices override station and cartridge cost per unit and stamp the source', async () => {
    const db = linkDb({
      termiteInstall: { trelona_bait: 22.05 },
      catalogRows: [STATION_ROW, CARTRIDGE_ROW],
      approvedVendorPricingRows: [{ id: 'vp-station' }, { id: 'vp-cartridge' }],
    });
    await expect(syncConstantsFromDB(db)).resolves.toBe(true);
    expect(constants.TERMITE.systems.trelona.stationCost).toBe(24);
    expect(constants.TERMITE.systems.trelona.stationCostSource).toBe('catalog');
    expect(constants.TERMITE.cartridges.cartridgeCost).toBe(6.83);
    expect(constants.TERMITE.cartridges.cartridgeCostSource).toBe('catalog');
    const li = priceTermiteBait({ footprint: 2000, features: { complexity: 'standard' } }, { system: 'trelona' });
    expect(li.installation.price).toBe(522);
    expect(li.materialCostSource).toEqual({ station: 'catalog', cartridge: 'catalog' });
  });

  test('a catalog price without an approved active vendor price is ignored', async () => {
    const db = linkDb({ catalogRows: [STATION_ROW], approvedVendorPricingRows: [] });
    await expect(syncConstantsFromDB(db)).resolves.toBe(true);
    expect(constants.TERMITE.systems.trelona.stationCost).toBe(24);
    expect(constants.TERMITE.systems.trelona.stationCostSource).toBe('config');
  });

  test('a catalog price outside the [0.5x, 2x] sanity band keeps the config value', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const db = linkDb({
        catalogRows: [{ ...STATION_ROW, best_price: '1200.00' }],
        approvedVendorPricingRows: [{ id: 'vp-station' }],
      });
      await expect(syncConstantsFromDB(db)).resolves.toBe(true);
      expect(constants.TERMITE.systems.trelona.stationCost).toBe(24);
      expect(constants.TERMITE.systems.trelona.stationCostSource).toBe('config');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('outside sanity band'));
    } finally {
      warn.mockRestore();
    }
  });

  test('link kill switch: catalog is not queried and the config value reasserts on the next sync', async () => {
    const linked = linkDb({ catalogRows: [STATION_ROW], approvedVendorPricingRows: [{ id: 'vp-station' }] });
    await expect(syncConstantsFromDB(linked)).resolves.toBe(true);
    expect(constants.TERMITE.systems.trelona.stationCostSource).toBe('catalog');

    const killDb = (table) => {
      if (table === 'products_catalog') throw new Error('products_catalog must not be queried when the termite link is off');
      const query = {
        select: jest.fn(async () => (table === 'pricing_config'
          ? [{ config_key: 'termite_install', data: { trelona_bait: 23.5, link_station_costs_to_catalog: false } }]
          : [])),
        orderBy: jest.fn(() => query),
        then: (resolve) => resolve([]),
      };
      return query;
    };
    killDb.schema = { hasTable: jest.fn(async () => true) };
    await expect(syncConstantsFromDB(killDb)).resolves.toBe(true);
    expect(constants.TERMITE.linkStationCostsToCatalog).toBe(false);
    expect(constants.TERMITE.systems.trelona.stationCost).toBe(23.5);
    expect(constants.TERMITE.systems.trelona.stationCostSource).toBe('config');
  });

  test('cartridge cost inputs sync from pricing_config.termite_install', async () => {
    const db = linkDb({ termiteInstall: { cartridge_cost: 10.7, cartridges_per_station: 2, cartridge_replacement_rate: 0.5, follow_up_visit_reserve: 0 } });
    await expect(syncConstantsFromDB(db)).resolves.toBe(true);
    expect(constants.TERMITE.cartridges).toMatchObject({ cartridgeCost: 10.7, cartridgesPerStation: 2, replacementRate: 0.5, followUpVisitReserve: 0, cartridgeCostSource: 'config' });
    const li = priceTermiteBait({ footprint: 2000, features: { complexity: 'standard' } }, { system: 'trelona' });
    expect(li.costs.cartridgeReplacementAnnual).toBe(Math.round(12 * 2 * 0.5 * 10.7 * 100) / 100);
    expect(li.costs.followUpReserveAnnual).toBe(0);
  });
});

describe('termite_install admin validation', () => {
  const base = { multiplier: 1.45, trelona_bait: 24, advance_bait: 13.16, labor_per_station: 5.25, misc_per_station: 0.75 };
  test('accepts the shipped shape and the new cost inputs', () => {
    expect(validatePricingConfigData('termite_install', { ...base, link_station_costs_to_catalog: true, cartridge_cost: 6.83, cartridges_per_station: 2, cartridge_replacement_rate: 0.33, follow_up_visit_reserve: 0.25 }, null)).toEqual({ ok: true });
    expect(validatePricingConfigData('termite_install', base, null)).toEqual({ ok: true });
  });
  test.each([
    [{ trelona_bait: -1 }, 'trelona_bait'],
    [{ multiplier: 0 }, 'multiplier'],
    [{ cartridge_cost: 'free' }, 'cartridge_cost'],
    [{ cartridge_cost: 0 }, 'cartridge_cost'],
    [{ cartridge_cost: 6830 }, 'cartridge_cost'],
    [{ follow_up_visit_reserve: 25 }, 'follow_up_visit_reserve'],
    [{ cartridges_per_station: 2.5 }, 'cartridges_per_station'],
    [{ cartridge_replacement_rate: 1.5 }, 'cartridge_replacement_rate'],
    [{ follow_up_visit_reserve: -0.25 }, 'follow_up_visit_reserve'],
    [{ link_station_costs_to_catalog: 'yes' }, 'link_station_costs_to_catalog'],
  ])('rejects %j', (patch, key) => {
    const verdict = validatePricingConfigData('termite_install', { ...base, ...patch }, null);
    expect(verdict.ok).toBe(false);
    expect(verdict.error).toContain(`termite_install.${key}`);
  });
});

describe('termite station cost replay (plan §A1 replay rule)', () => {
  const HOME = { footprint: 2000, features: { complexity: 'standard' } };
  afterEach(restoreTermite);

  test('every quote stamps the station cost it priced under', () => {
    const li = priceTermiteBait(HOME, { system: 'trelona' });
    expect(li.pricingKnobs).toMatchObject({ system: 'trelona', stationCost: 24, stationCostSource: 'config' });
    constants.TERMITE.systems.trelona.stationCost = 25.5;
    constants.TERMITE.systems.trelona.stationCostSource = 'catalog';
    expect(priceTermiteBait(HOME, { system: 'trelona' }).pricingKnobs).toMatchObject({ system: 'trelona', stationCost: 25.5, stationCostSource: 'catalog' });
  });

  test('a replayed snapshot beats a later cost move — the sent install survives, the rental uplift with it', () => {
    constants.TERMITE.systems.trelona.stationCost = 22.05; // the pre-A1 world
    const sent = priceTermiteBait(HOME, { system: 'trelona' });
    expect(sent.installation.price).toBe(488);
    constants.TERMITE.systems.trelona.stationCost = 24; // A1 ships (or the catalog moves)
    expect(priceTermiteBait(HOME, { system: 'trelona' }).installation.price).toBe(522);
    const replayed = priceTermiteBait(HOME, { system: 'trelona', knobs: sent.pricingKnobs });
    expect(replayed.installation.price).toBe(488);
    expect(replayed.installation.retailValue).toBe(488);
    expect(replayed.materialCostSource.station).toBe('replay');
    expect(replayed.pricingKnobs).toMatchObject({ system: 'trelona', stationCost: 22.05, stationCostSource: 'replay' });
    // A stamp for another system never lends its hardware cost.
    const advance = priceTermiteBait(HOME, { system: 'advance', knobs: sent.pricingKnobs });
    expect(advance.installation.price).toBe(639);
    expect(advance.materialCostSource).toEqual({ station: 'config', cartridge: 'none' });
    // Advance has no consumable model — Trelona's cartridges never leak in.
    expect(advance.costs.cartridgeReplacementAnnual).toBe(0);
    expect(advance.costs.cartridgeModel).toBe('none');
  });

  test('the engine injects termitePricingKnobs server-side; a service-line knobs value is ignored', () => {
    const input = { homeSqFt: 2000, lotSqFt: 8000, propertyType: 'single_family', services: { termite: { system: 'trelona' } } };
    expect(generateEstimate(input).lineItems.find((l) => l.service === 'termite_bait').installation.price).toBe(522);
    const replayed = generateEstimate({ ...input, termitePricingKnobs: { system: 'trelona', stationCost: 22.05 } });
    expect(replayed.lineItems.find((l) => l.service === 'termite_bait').installation.price).toBe(610);
    const forged = generateEstimate({ ...input, services: { termite: { system: 'trelona', knobs: { stationCost: 1 } } } });
    expect(forged.lineItems.find((l) => l.service === 'termite_bait').installation.price).toBe(522);
  });

  test('the replay signal: stamped replays verbatim, unstamped termite replays the pre-stamp constant, no termite injects nothing', () => {
    expect(replay.termiteKnobSignalForReplay({ result: { lineItems: [{ service: 'termite_bait', system: 'trelona', pricingKnobs: { system: 'trelona', stationCost: 25.5 } }] } }))
      .toEqual({ system: 'trelona', stationCost: 25.5, laborMaterial: 5.25, misc: 0.75, installMultiplier: 1.45, minStations: 8 });
    expect(replay.termiteKnobSignalForReplay({ result: { lineItems: [{ service: 'termite_bait', selectedSystem: 'trelona', installation: { price: 610 } }] } }))
      .toEqual({ system: 'trelona', stationCost: 22.05, laborMaterial: 5.25, misc: 0.75, installMultiplier: 1.45, minStations: 8 });
    expect(replay.termiteKnobSignalForReplay({ result: { lineItems: [{ service: 'termite_bait', system: 'advance' }] } }))
      .toEqual({ system: 'advance', stationCost: 13.16, laborMaterial: 5.25, misc: 0.75, installMultiplier: 1.45, minStations: 8 });
    expect(replay.termiteKnobSignalForReplay({ result: { lineItems: [{ service: 'pest_control' }] } })).toBeNull();
    expect(replay.termiteKnobSignalForReplay({})).toBeNull();
    // The no-stamp default is the module's own constant, never the live one.
    constants.TERMITE.systems.trelona.stationCost = 99;
    expect(replay.termiteKnobSignalForReplay({ result: { lineItems: [{ service: 'termite_bait' }] } })).toEqual({ system: 'trelona', stationCost: 22.05, laborMaterial: 5.25, misc: 0.75, installMultiplier: 1.45, minStations: 8 });
  });

  test('the mapped admin envelope carries the stamp and the signal prefers it over a stale raw engineResult', () => {
    const estimate = generateEstimate({ homeSqFt: 2000, lotSqFt: 8000, propertyType: 'single_family', services: { termite: { system: 'trelona' } } });
    const mapped = mapV1ToLegacyShape(estimate);
    expect(mapped.results.tmBait.pricingKnobs).toMatchObject({ system: 'trelona', plan: 'quarterly', stationCost: 24, stationCostSource: 'config' });
    expect(mapped.results.tmBait.materialCostSource).toEqual({ station: 'config', cartridge: 'config' });
    expect(replay.termiteKnobSignalForReplay({ result: mapped })).toEqual({ system: 'trelona', plan: 'quarterly', stationCost: 24, laborMaterial: 5.25, misc: 0.75, installMultiplier: 1.45, minStations: 8, spacingFt: 20, lineAllowanceFt: 12 });
    // Mapped envelope with no stamp (saved before A1) → pre-stamp constant.
    expect(replay.termiteKnobSignalForReplay({ result: { results: { tmBait: { selectedSystem: 'trelona', ti: 610 } } } })).toEqual({ system: 'trelona', stationCost: 22.05, laborMaterial: 5.25, misc: 0.75, installMultiplier: 1.45, minStations: 8 });
    // Mapped stamp wins over an older raw line.
    expect(replay.termiteKnobSignalForReplay({
      result: { results: { tmBait: { selectedSystem: 'trelona', pricingKnobs: { system: 'trelona', stationCost: 24 } } } },
      engineResult: { lineItems: [{ service: 'termite_bait', pricingKnobs: { system: 'trelona', stationCost: 22.05 } }] },
    })).toEqual({ system: 'trelona', stationCost: 24, laborMaterial: 5.25, misc: 0.75, installMultiplier: 1.45, minStations: 8 });
  });

  test('the replay signal has ONE home shared by both authoritative paths', () => {
    const { estimateTermiteKnobSignal } = require('../routes/estimate-public');
    expect(estimateTermiteKnobSignal).toBe(replay.termiteKnobSignalForReplay);
    const persistence = require('fs').readFileSync(require.resolve('../services/admin-estimate-persistence'), 'utf8');
    expect(persistence).toMatch(/termiteKnobSignalForReplay\(estimateData\)/);
    expect(persistence).toMatch(/require\('\.\/estimate-client-identity-fields'\)/);
    const { CLIENT_IDENTITY_FIELDS, sanitizeClientIdentityFields } = require('../services/estimate-client-identity-fields');
    expect(CLIENT_IDENTITY_FIELDS).toContain('termitePricingKnobs');
    expect(sanitizeClientIdentityFields({ termitePricingKnobs: { plan: 'annual_protection' }, homeSqFt: 1 })).toEqual({ homeSqFt: 1 });
  });
});

describe('termite catalog link — self-heal and refusals', () => {
  afterEach(restoreTermite);

  test('a config row without a station cost still re-applies the in-code default after a catalog value (no stale carry-over)', async () => {
    const linked = linkDb({ termiteInstall: { trelona_bait: 22.05 }, catalogRows: [{ ...STATION_ROW, best_price: '352.00' }], approvedVendorPricingRows: [{ id: 'vp-station' }] });
    await expect(syncConstantsFromDB(linked)).resolves.toBe(true);
    expect(constants.TERMITE.systems.trelona.stationCost).toBe(22);
    expect(constants.TERMITE.systems.trelona.stationCostSource).toBe('catalog');
    // Next sync: the row lost its station cost AND the link is off — the
    // default ($24.00) must reassert, not the last catalog value.
    const bare = (table) => {
      if (table === 'products_catalog') throw new Error('link is off');
      const query = {
        select: jest.fn(async () => (table === 'pricing_config' ? [{ config_key: 'termite_install', data: { link_station_costs_to_catalog: false } }] : [])),
        orderBy: jest.fn(() => query),
        then: (resolve) => resolve([]),
      };
      return query;
    };
    bare.schema = { hasTable: jest.fn(async () => true) };
    await expect(syncConstantsFromDB(bare)).resolves.toBe(true);
    expect(constants.TERMITE.systems.trelona.stationCost).toBe(24);
    expect(constants.TERMITE.systems.trelona.stationCostSource).toBe('config');
    expect(constants.TERMITE.linkStationCostsToCatalog).toBe(false);
  });

  test('an unparseable container_size is refused (never divided by 1) and the refusal is logged once', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const db = linkDb({ catalogRows: [{ ...CARTRIDGE_ROW, best_price: '384.00', container_size: '16 cartridges/box' }], approvedVendorPricingRows: [{ id: 'vp-cartridge' }] });
      await expect(syncConstantsFromDB(db)).resolves.toBe(true);
      await expect(syncConstantsFromDB(db)).resolves.toBe(true);
      expect(constants.TERMITE.cartridges.cartridgeCost).toBe(6.83);
      expect(constants.TERMITE.cartridges.cartridgeCostSource).toBe('config');
      const refusals = warn.mock.calls.filter(([m]) => String(m).includes('not a count of cartridges'));
      expect(refusals).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  test('the sanity band anchors on the CONFIG value, so a walk through the band cannot ratchet', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const first = linkDb({ catalogRows: [{ ...STATION_ROW, best_price: '720.00' }], approvedVendorPricingRows: [{ id: 'vp-station' }] }); // $45 — inside 2x of $24
      await expect(syncConstantsFromDB(first)).resolves.toBe(true);
      expect(constants.TERMITE.systems.trelona.stationCost).toBe(45);
      const second = linkDb({ catalogRows: [{ ...STATION_ROW, best_price: '1360.00' }], approvedVendorPricingRows: [{ id: 'vp-station' }] }); // $85 — inside 2x of $45, outside 2x of $24
      await expect(syncConstantsFromDB(second)).resolves.toBe(true);
      expect(constants.TERMITE.systems.trelona.stationCost).toBe(24);
      expect(constants.TERMITE.systems.trelona.stationCostSource).toBe('config');
    } finally {
      warn.mockRestore();
    }
  });
});

describe('termite_install admin validation — aliases', () => {
  test.each([
    [{ install_multiplier: 0 }, 'install_multiplier'],
    [{ multiplier: 145 }, 'multiplier'],
    [{ trelona_bait: 2400 }, 'trelona_bait'],
    [{ labor_per_station: 500 }, 'labor_per_station'],
    [{ trelona_bait: 0 }, 'trelona_bait'],
    [{ trelona_station_cost: -1 }, 'trelona_station_cost'],
    [{ cartridgeCost: -9 }, 'cartridgeCost'],
    [{ cartridgeReplacementRate: 2 }, 'cartridgeReplacementRate'],
    [{ linkStationCostsToCatalog: 'true' }, 'linkStationCostsToCatalog'],
    [{ min_stations: 0 }, 'min_stations'],
  ])('rejects %j through the alias the bridge reads', (patch, key) => {
    const verdict = validatePricingConfigData('termite_install', { multiplier: 1.45, trelona_bait: 24, ...patch }, null);
    expect(verdict.ok).toBe(false);
    expect(verdict.error).toContain(`termite_install.${key}`);
  });
});

describe('termite catalog link — codex round 1', () => {
  afterEach(() => { restoreTermite(); vendorQueries.length = 0; });

  test('vendor prices are qualified through the canonical eligibility predicate (unexpired, positive)', async () => {
    const db = linkDb({ catalogRows: [STATION_ROW], approvedVendorPricingRows: [{ id: 'vp-station' }] });
    await expect(syncConstantsFromDB(db)).resolves.toBe(true);
    const q = vendorQueries.find((x) => x.whereRaw.mock.calls.length);
    expect(q).toBeTruthy();
    expect(q.whereRaw).toHaveBeenCalledWith(expect.stringContaining('COALESCE(vendor_pricing.price_amount, vendor_pricing.price) > 0'));
    // the unexpired clause is the function-form where(...)
    expect(q.where.mock.calls.some(([arg]) => typeof arg === 'function')).toBe(true);
    expect(q.whereIn).toHaveBeenCalledWith('vendor_pricing.approval_status', ['approved', 'auto_approved']);
  });

  test('a container noun ("1 box") is refused even inside the sanity band', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const db = linkDb({ catalogRows: [{ ...STATION_ROW, best_price: '40.00', container_size: '1 box' }], approvedVendorPricingRows: [{ id: 'vp-station' }] });
      await expect(syncConstantsFromDB(db)).resolves.toBe(true);
      expect(constants.TERMITE.systems.trelona.stationCost).toBe(24);
      expect(constants.TERMITE.systems.trelona.stationCostSource).toBe('config');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('not a count of stations'));
    } finally {
      warn.mockRestore();
    }
  });

  test('every cartridge input falls back to its default when the key leaves the row (rollback shape)', async () => {
    await expect(syncConstantsFromDB(linkDb({ termiteInstall: { cartridges_per_station: 3, cartridge_replacement_rate: 0.5, follow_up_visit_reserve: 1, cartridge_cost: 9 } }))).resolves.toBe(true);
    expect(constants.TERMITE.cartridges).toMatchObject({ cartridgesPerStation: 3, replacementRate: 0.5, followUpVisitReserve: 1, cartridgeCost: 9 });
    await expect(syncConstantsFromDB(linkDb({ termiteInstall: { trelona_bait: 24 } }))).resolves.toBe(true);
    expect(constants.TERMITE.cartridges).toMatchObject({ cartridgesPerStation: 2, replacementRate: 0.33, followUpVisitReserve: 0.25, cartridgeCost: 6.83 });
  });

  test('the stamp keeps a sub-cent station cost exactly, so the replay reproduces the install to the dollar', () => {
    constants.TERMITE.systems.trelona.stationCost = 20.045;
    const sent = priceTermiteBait({ footprint: 2000, features: { complexity: 'standard' } }, { system: 'trelona' });
    expect(sent.pricingKnobs.stationCost).toBe(20.045);
    constants.TERMITE.systems.trelona.stationCost = 24;
    const replayed = priceTermiteBait({ footprint: 2000, features: { complexity: 'standard' } }, { system: 'trelona', knobs: sent.pricingKnobs });
    expect(replayed.installation.price).toBe(sent.installation.price);
  });

  test('an unstamped result is read against the stored install: a post-A1 client-fallback save replays at $24, a pre-A1 row at $22.05', () => {
    // Post-A1 client fallback (Admin V1 without a stamp): 15 stations at $24 → $653.
    expect(replay.termiteKnobSignalForReplay({ result: { results: { tmBait: { selectedSystem: 'trelona', sta: 15, ti: 653 } } } })).toEqual({ system: 'trelona', stationCost: 24, laborMaterial: 5.25, misc: 0.75, installMultiplier: 1.45, minStations: 8 });
    // Pre-A1 row: 15 stations at $22.05 → $610.
    expect(replay.termiteKnobSignalForReplay({ result: { results: { tmBait: { selectedSystem: 'trelona', sta: 15, ti: 610 } } } })).toEqual({ system: 'trelona', stationCost: 22.05, laborMaterial: 5.25, misc: 0.75, installMultiplier: 1.45, minStations: 8 });
    // Raw line shape.
    expect(replay.termiteKnobSignalForReplay({ result: { lineItems: [{ service: 'termite_bait', system: 'trelona', stations: 15, installation: { price: 0, retailValue: 653 } }] } })).toEqual({ system: 'trelona', stationCost: 24, laborMaterial: 5.25, misc: 0.75, installMultiplier: 1.45, minStations: 8 });
    // Modifiers in play (neither reproduces) → the pre-stamp default.
    expect(replay.termiteKnobSignalForReplay({ result: { results: { tmBait: { selectedSystem: 'trelona', sta: 15, ti: 700 } } } })).toEqual({ system: 'trelona', stationCost: 22.05, laborMaterial: 5.25, misc: 0.75, installMultiplier: 1.45, minStations: 8 });
  });

  test('an unstamped raw line from an admin-tuned pre-stamp environment replays at the cost its materialCost pins', () => {
    // 15 stations at an admin-tuned $23.50: material 15 × 29.50 = 442.5 → 443 (rounded by the pricer), install 15 × 29.50 × 1.45 = 641.6 → 642.
    const line = { service: 'termite_bait', system: 'trelona', stations: 15, installation: { price: 642, retailValue: 642, materialCost: 443 } };
    expect(replay.termiteKnobSignalForReplay({ result: { lineItems: [line] } })).toEqual({ system: 'trelona', stationCost: 23.53, laborMaterial: 5.25, misc: 0.75, installMultiplier: 1.45, minStations: 8 });
    // …and that replays to the stored install to the dollar.
    constants.TERMITE.systems.trelona.stationCost = 24;
    const replayed = priceTermiteBait({ footprint: 2000, features: { complexity: 'standard' } }, { system: 'trelona', knobs: { system: 'trelona', stationCost: 23.53 } });
    expect(replayed.installation.price).toBe(642);
    // A mapped envelope has no materialCost: with NEUTRAL stored modifiers the
    // install formula inverts exactly and the tuned cost is recovered…
    const mapped = { engineRequest: { profile: { homeSqFt: 2000 } }, result: { results: { tmBait: { selectedSystem: 'trelona', sta: 15, ti: 642 } } } };
    const recovered = replay.termiteKnobSignalForReplay(mapped);
    expect(recovered.system).toBe('trelona');
    expect(recovered.stationCost).toBeCloseTo(23.5172, 3);
    expect(priceTermiteBait({ footprint: 2000, features: { complexity: 'standard' } }, { system: 'trelona', knobs: recovered }).installation.price).toBe(642);
    // …and with a modifier in the stored profile the inversion uses it: 15 stations at $23.50 + $150 crawlspace = $792.
    const crawl = { engineRequest: { profile: { homeSqFt: 2000, foundationType: 'CRAWLSPACE' } }, result: { results: { tmBait: { selectedSystem: 'trelona', sta: 15, ti: 792 } } } };
    const crawlSignal = replay.termiteKnobSignalForReplay(crawl);
    expect(crawlSignal.stationCost).toBeCloseTo(23.5172, 3);
    expect(priceTermiteBait({ footprint: 2000, features: { complexity: 'standard' }, foundationType: 'CRAWLSPACE' }, { system: 'trelona', knobs: crawlSignal, modifiers: { termiteFoundationAdj: 150, termiteConstructionMult: 1 } }).installation.price).toBe(792);
    // Disagreeing stored shapes → no evidence → the default.
    expect(replay.termiteKnobSignalForReplay({ ...mapped, inputs: { constructionMaterial: 'WOOD_FRAME' } }).stationCost).toBe(22.05);
    // An implausible derivation (a line whose materialCost is garbage) never wins.
    expect(replay.termiteKnobSignalForReplay({ result: { lineItems: [{ ...line, installation: { ...line.installation, materialCost: 9000 } }] } })).toEqual({ system: 'trelona', stationCost: 22.05, laborMaterial: 5.25, misc: 0.75, installMultiplier: 1.45, minStations: 8 });
  });
});

describe('termite install knobs — every price-driving knob replays (codex r5)', () => {
  const HOME = { footprint: 2000, features: { complexity: 'standard' } };
  afterEach(restoreTermite);

  test('a later multiplier / buildup / floor edit does not move a sent install; the stamp carries them all', () => {
    const sent = priceTermiteBait(HOME, { system: 'trelona' });
    expect(sent.pricingKnobs).toEqual({ system: 'trelona', plan: 'quarterly', stationCost: 24, stationCostSource: 'config', laborMaterial: 5.25, misc: 0.75, installMultiplier: 1.45, minStations: 8, spacingFt: 20, lineAllowanceFt: 12 });
    expect(sent.installation.price).toBe(522);
    constants.TERMITE.installMultiplier = 1.5;
    constants.TERMITE.systems.trelona.laborMaterial = 6;
    constants.TERMITE.minStations = 20;
    const live = priceTermiteBait(HOME, { system: 'trelona' });
    expect(live.installation.price).not.toBe(522);
    expect(live.stations).toBe(20);
    const replayed = priceTermiteBait(HOME, { system: 'trelona', knobs: sent.pricingKnobs });
    expect(replayed.stations).toBe(12);
    expect(replayed.installation.price).toBe(522);
  });

  test('the engine input replays the full knob set and an unstamped row gets the pre-stamp knobs', () => {
    const signal = replay.termiteKnobSignalForReplay({ result: { results: { tmBait: { selectedSystem: 'trelona', sta: 15, ti: 610, pricingKnobs: { system: 'trelona', stationCost: 22.05, installMultiplier: 1.4 } } } } });
    expect(signal).toEqual({ system: 'trelona', stationCost: 22.05, laborMaterial: 5.25, misc: 0.75, installMultiplier: 1.4, minStations: 8 });
    const input = { homeSqFt: 2000, lotSqFt: 8000, propertyType: 'single_family', services: { termite: { system: 'trelona' } }, termitePricingKnobs: signal };
    expect(generateEstimate(input).lineItems.find((l) => l.service === 'termite_bait').installation.price).toBe(Math.round(15 * 28.05 * 1.4));
  });
});

describe('unstamped Advance quotes recover their era (codex r7)', () => {
  afterEach(restoreTermite);
  test('a pre-April-2026 Advance row ($14 × 1.75) replays at its own basis, not today\'s constants', () => {
    // 23 stations at $14 + $6 buildup × 1.75 = 805.
    const signal = replay.termiteKnobSignalForReplay({ result: { results: { tmBait: { selectedSystem: 'advance', sta: 23, ai: 805 } } } });
    expect(signal).toMatchObject({ system: 'advance', stationCost: 14, installMultiplier: 1.75 });
    const replayed = priceTermiteBait({ footprint: 2000, features: { complexity: 'standard' } }, { system: 'advance', knobs: signal });
    expect(replayed.stations).toBe(23);
    expect(replayed.installation.price).toBe(805);
    // The Admin V1 envelope carries BOTH installs — an Advance quote reads ai, never ti (codex r9 P0).
    expect(replay.termiteKnobSignalForReplay({ result: { results: { tmBait: { selectedSystem: 'advance', sta: 23, ai: 639, ti: 610 } } } })).toMatchObject({ system: 'advance', stationCost: 13.16, installMultiplier: 1.45 });
    expect(replay.termiteKnobSignalForReplay({ result: { results: { tmBait: { selectedSystem: 'trelona', sta: 15, ai: 639, ti: 610 } } } })).toMatchObject({ system: 'trelona', stationCost: 22.05 });
    // A post-April Advance row (13.16 × 1.45 → 639) still resolves to that era.
    expect(replay.termiteKnobSignalForReplay({ result: { results: { tmBait: { selectedSystem: 'advance', sta: 23, ai: 639 } } } })).toMatchObject({ stationCost: 13.16, installMultiplier: 1.45 });
    // A tuned Advance row with neutral stored modifiers inverts under the era multipliers (1.45 first).
    const tuned = replay.termiteKnobSignalForReplay({ engineRequest: { profile: { homeSqFt: 2000 } }, result: { results: { tmBait: { selectedSystem: 'advance', sta: 23, ai: 700 } } } });
    expect(priceTermiteBait({ footprint: 2000, features: { complexity: 'standard' } }, { system: 'advance', knobs: tuned }).installation.price).toBe(700);
  });
});

describe('reporting drive time never moves customer-facing prices (owner 2026-12-02)', () => {
  const {
    priceBedBugTreatment, priceAreaAddOn, pricePreSlabTermiticide, pricePestControl, priceMosquito, priceRodentBait, priceDeadAnimalRemoval,
  } = require('../services/pricing-engine/service-pricing');
  const savedReporting = constants.GLOBAL.REPORTING_DRIVE_MINUTES;
  const savedAreaGate = process.env.GATE_AREA_ADDONS;
  const savedDeadGate = process.env.GATE_DEAD_ANIMAL_REMOVAL;
  beforeEach(() => {
    process.env.GATE_AREA_ADDONS = 'true';
    process.env.GATE_DEAD_ANIMAL_REMOVAL = 'true';
  });
  afterEach(() => {
    constants.GLOBAL.REPORTING_DRIVE_MINUTES = savedReporting;
    if (savedAreaGate === undefined) delete process.env.GATE_AREA_ADDONS;
    else process.env.GATE_AREA_ADDONS = savedAreaGate;
    if (savedDeadGate === undefined) delete process.env.GATE_DEAD_ANIMAL_REMOVAL;
    else process.env.GATE_DEAD_ANIMAL_REMOVAL = savedDeadGate;
  });

  test('changing REPORTING_DRIVE_MINUTES updates report-only costs without changing any customer price', () => {
    expect(constants.GLOBAL.DRIVE_TIME).toBe(20);
    expect(constants.GLOBAL.REPORTING_DRIVE_MINUTES).toBe(12);
    const snapshotPrices = () => ({
      bedBug: priceBedBugTreatment({ footprint: 1800, stories: 1 }, { method: 'CHEMICAL', rooms: 1, severity: 'light', prepStatus: 'ready', occupancyType: 'singleFamily' }).price,
      areaAddon: priceAreaAddOn('web_sweep', { lawnSqFt: 2000 }).price,
      preSlab: pricePreSlabTermiticide({ slabSqFt: 2500 }, { labelConfirmed: true }).price,
      pest: pricePestControl({ footprint: 2000 }, { frequency: 'quarterly' }).perApp,
      mosquito: priceMosquito({ lotSqFt: 10000 }).perVisit,
      termite: priceTermiteBait({ footprint: 2000, features: { complexity: 'standard' } }, { system: 'trelona' }).monitoring.annual,
      rodent: priceRodentBait({ footprint: 2000 }).perApp,
      deadAnimal: priceDeadAnimalRemoval({ tier: 'reachable' }).price,
    });
    const at12 = snapshotPrices();
    constants.GLOBAL.REPORTING_DRIVE_MINUTES = 5;
    expect(snapshotPrices()).toEqual(at12);
    constants.GLOBAL.REPORTING_DRIVE_MINUTES = 30;
    expect(snapshotPrices()).toEqual(at12);
  });
});

describe('lightweight annual_monitoring plan (owner 2026-12-02)', () => {
  const prevPlanGate = process.env.GATE_TERMITE_ANNUAL_PLAN;
  const prevCancelGate = process.env.GATE_CANCEL_FLOW_V2;
  const prevRentalGate = process.env.GATE_TERMITE_STATION_RENTAL;
  beforeEach(() => {
    delete process.env.GATE_TERMITE_ANNUAL_PLAN;
    delete process.env.GATE_CANCEL_FLOW_V2;
    process.env.GATE_TERMITE_STATION_RENTAL = 'true';
  });
  afterEach(() => {
    restoreTermite();
    if (prevPlanGate === undefined) delete process.env.GATE_TERMITE_ANNUAL_PLAN;
    else process.env.GATE_TERMITE_ANNUAL_PLAN = prevPlanGate;
    if (prevCancelGate === undefined) delete process.env.GATE_CANCEL_FLOW_V2;
    else process.env.GATE_CANCEL_FLOW_V2 = prevCancelGate;
    if (prevRentalGate === undefined) delete process.env.GATE_TERMITE_STATION_RENTAL;
    else process.env.GATE_TERMITE_STATION_RENTAL = prevRentalGate;
  });

  test.each([
    [900, 9, 270, 249],
    [2000, 12, 360, 299],
    [3500, 16, 480, 349],
  ])('prices %s sf (%s stations) at $%s setup + $%s/yr with GATE_TERMITE_ANNUAL_PLAN off and ignores rental', (homeSqFt, stations, setup, annual) => {
    const est = generateEstimate({
      homeSqFt,
      stories: 1,
      lotSqFt: 8000,
      propertyType: 'single_family',
      services: { termite: { system: 'trelona', plan: 'annual_monitoring', ownership: 'rent' } },
    });
    const tb = est.lineItems.find((l) => l.service === 'termite_bait');
    expect(tb).toMatchObject({
      plan: 'annual_monitoring',
      stations,
      visitsPerYear: 1,
      perApp: annual,
      ownership: 'own',
      stationsOwnedBy: 'waves',
    });
    expect(tb.installation).toMatchObject({ kind: 'setup', price: setup });
    expect(est.lineItems.some((l) => l.service === 'termite_station_rental')).toBe(false);
    expect(est.summary.recurringAnnualAfterDiscount).toBe(annual);
    const mapped = mapV1ToLegacyShape(est);
    expect(mapped.results.tmBait).toMatchObject({
      plan: 'annual_monitoring',
      sta: stations,
      setupFee: setup,
      annualFee: annual,
      visitsPerYear: 1,
    });
    expect(mapped.recurring.services.find((s) => s.service === 'termite_bait')).toMatchObject({
      plan: 'annual_monitoring',
      visitsPerYear: 1,
      perTreatment: annual,
    });
  });

  test('replays a stored annual_monitoring snapshot verbatim even when constants change, while omitted plan stays quarterly', () => {
    const est = generateEstimate({
      homeSqFt: 2000,
      stories: 1,
      lotSqFt: 8000,
      propertyType: 'single_family',
      services: { termite: { system: 'trelona', plan: 'annual_monitoring' } },
    });
    const mapped = mapV1ToLegacyShape(est);
    const signal = replay.termiteKnobSignalForReplay({ result: mapped });
    expect(signal).toMatchObject({ plan: 'annual_monitoring', setupPerStation: 30, annualBase: 249, annualStep: 50 });

    constants.TERMITE.annualPlan.setupPerStation = 50;
    constants.TERMITE.annualPlan.annualBase = 399;
    const replayed = generateEstimate({
      homeSqFt: 2000,
      stories: 1,
      lotSqFt: 8000,
      propertyType: 'single_family',
      termitePricingKnobs: signal,
      services: { termite: { system: 'trelona', plan: 'annual_monitoring' } },
    });
    const tb = replayed.lineItems.find((l) => l.service === 'termite_bait');
    expect(tb.installation.price).toBe(360);
    expect(tb.monitoring.annual).toBe(299);

    const omittedPlan = generateEstimate({
      homeSqFt: 2000,
      stories: 1,
      lotSqFt: 8000,
      propertyType: 'single_family',
      services: { termite: { system: 'trelona' } },
    }).lineItems.find((l) => l.service === 'termite_bait');
    expect(omittedPlan.plan).toBe('quarterly');
    expect(omittedPlan.visitsPerYear).toBe(4);
    expect(omittedPlan.monitoring.annual).toBe(288);
  });

  test('guardTermiteAnnualMonitoringOnClientFallbackSave refuses annual_monitoring on CLIENT_FALLBACK while allowing quarterly and non-termite saves', () => {
    const { guardTermiteAnnualMonitoringOnClientFallbackSave } = require('../services/admin-estimate-persistence');
    const annualEst = generateEstimate({
      homeSqFt: 2000,
      stories: 1,
      lotSqFt: 8000,
      propertyType: 'single_family',
      services: { termite: { system: 'trelona', plan: 'annual_monitoring' } },
    });
    const annualPayload = { result: mapV1ToLegacyShape(annualEst) };

    for (const candidate of [
      annualPayload,
      { engineResult: annualEst },
      { result: { recurring: { services: [{ service: 'termite_bait', plan: 'annual_monitoring', annual: 299 }] } } },
    ]) {
      let status = null;
      try { guardTermiteAnnualMonitoringOnClientFallbackSave(candidate); } catch (err) { status = err.statusCode || err.status; }
      expect(status).toBe(409);
    }

    const quarterlyEst = generateEstimate({
      homeSqFt: 2000,
      stories: 1,
      lotSqFt: 8000,
      propertyType: 'single_family',
      services: { termite: { system: 'trelona', plan: 'quarterly' } },
    });
    expect(() => guardTermiteAnnualMonitoringOnClientFallbackSave({ result: mapV1ToLegacyShape(quarterlyEst) })).not.toThrow();
    expect(() => guardTermiteAnnualMonitoringOnClientFallbackSave({
      inputs: { termitePlan: 'annual_monitoring', svcPest: true },
      result: { recurring: { services: [{ service: 'pest_control', mo: 45 }] } },
    })).not.toThrow();
  });
});
