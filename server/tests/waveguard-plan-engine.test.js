const {
  amountToPounds,
  buildPlanForService,
  selectProtocolVisit,
  buildMixOrder,
  calculateNutrientLedgerFromRows,
  calculateNutrients,
  calculateProductAmount,
  classifyProtocolLine,
  effectiveAreaFactor,
  findNutrientProductsMissingRates,
  findNutrientProductsMissingConversions,
  isConditionalSelected,
  isDateInWindow,
  matchCatalogProduct,
  parseVisitNutrientTargets,
  parseProtocolLines,
  resolveProtocolItems,
  selectedMayFertilizerBranch,
  summarizeCalibration,
  summarizeAnnualN,
  summarizeMaterialCost,
  summarizeOrdinanceStatus,
  summarizeTurfProfileCompleteness,
} = require('../services/waveguard-plan-engine');
const {
  calculateAppliedNutrients,
  nutrientTreatedSqft,
  toDateOnly,
} = require('../services/nutrient-ledger');

describe('waveguard-plan-engine helpers', () => {
  test('isDateInWindow handles normal blackout windows', () => {
    const rule = {
      restricted_start_month: 6,
      restricted_start_day: 1,
      restricted_end_month: 9,
      restricted_end_day: 30,
    };

    expect(isDateInWindow(new Date('2026-06-01T12:00:00'), rule)).toBe(true);
    expect(isDateInWindow(new Date('2026-09-30T12:00:00'), rule)).toBe(true);
    expect(isDateInWindow(new Date('2026-10-01T12:00:00'), rule)).toBe(false);
  });

  test('isDateInWindow evaluates month/day in Eastern Time', () => {
    const rule = {
      restricted_start_month: 6,
      restricted_start_day: 1,
      restricted_end_month: 9,
      restricted_end_day: 30,
    };

    expect(isDateInWindow(new Date('2026-06-01T02:00:00Z'), rule)).toBe(false);
    expect(isDateInWindow(new Date('2026-06-01T16:00:00Z'), rule)).toBe(true);
  });

  test('isDateInWindow handles wraparound windows', () => {
    const rule = {
      restricted_start_month: 11,
      restricted_start_day: 15,
      restricted_end_month: 2,
      restricted_end_day: 15,
    };

    expect(isDateInWindow(new Date('2026-12-10T12:00:00'), rule)).toBe(true);
    expect(isDateInWindow(new Date('2026-01-10T12:00:00'), rule)).toBe(true);
    expect(isDateInWindow(new Date('2026-03-01T12:00:00'), rule)).toBe(false);
  });

  test('summarizeOrdinanceStatus blocks N and P products during active restrictions', () => {
    const ordinance = {
      jurisdiction_name: 'North Port',
      jurisdiction_type: 'city',
      restricted_start_month: 4,
      restricted_start_day: 1,
      restricted_end_month: 9,
      restricted_end_day: 30,
      restricted_nitrogen: true,
      restricted_phosphorus: true,
      phosphorus_requires_soil_test: true,
      source_name: 'City of North Port Fertilizer Ordinance',
    };
    const candidateItems = [{
      product: {
        name: 'LESCO 24-0-11',
        analysis_n: 24,
        analysis_p: 0,
      },
    }, {
      product: {
        name: 'Starter Fert 10-2-10',
        analysis_n: 10,
        analysis_p: 2,
      },
    }];

    const result = summarizeOrdinanceStatus({
      date: new Date('2026-04-15T12:00:00'),
      ordinances: [ordinance],
      candidateItems,
    });

    expect(result.blocks.map((b) => b.code)).toEqual(
      expect.arrayContaining(['nitrogen_blackout', 'phosphorus_blackout'])
    );
    expect(result.warnings.map((w) => w.code)).toContain('phosphorus_soil_test');
  });

  test('summarizeOrdinanceStatus does not block potassium-only products in blackout', () => {
    const result = summarizeOrdinanceStatus({
      date: new Date('2026-06-15T12:00:00'),
      ordinances: [{
        jurisdiction_name: 'Sarasota County',
        restricted_start_month: 6,
        restricted_start_day: 1,
        restricted_end_month: 9,
        restricted_end_day: 30,
        restricted_nitrogen: true,
        restricted_phosphorus: true,
      }],
      candidateItems: [{
        product: {
          name: 'K-Flow 0-0-25',
          analysis_n: 0,
          analysis_p: 0,
          analysis_k: 25,
        },
      }],
    });

    expect(result.blocks).toEqual([]);
  });

  test('summarizeOrdinanceStatus treats unmatched N-P-K text as blackout risk', () => {
    const result = summarizeOrdinanceStatus({
      date: new Date('2026-06-15T12:00:00'),
      ordinances: [{
        jurisdiction_name: 'Sarasota County',
        restricted_start_month: 6,
        restricted_start_day: 1,
        restricted_end_month: 9,
        restricted_end_day: 30,
        restricted_nitrogen: true,
        restricted_phosphorus: true,
      }],
      candidateItems: [{
        raw: 'LESCO 24-0-11 fert',
        product: null,
      }],
    });

    expect(result.blocks.map((b) => b.code)).toContain('nitrogen_blackout');
  });

  test('no calibration is not a block — the plan falls back to the protocol carrier (owner ruling 2026-09-07)', () => {
    expect(summarizeCalibration({
      calibration: null,
      date: new Date('2026-05-01T12:00:00'),
    })).toEqual({ selected: null, inferred: false, unresolved: false, blocks: [], warnings: [] });
  });

  test('an assigned rig with no active calibration is unresolved — a warning, never a block (Codex #4124 r3 P1)', () => {
    const result = summarizeCalibration({ calibration: null, calibrations: [], assigned: true, date: new Date('2026-05-01T12:00:00') });
    expect(result).toMatchObject({ selected: null, inferred: false, unresolved: true, blocks: [] });
    expect(result.warnings.map((w) => w.code)).toEqual(['assigned_rig_unresolved']);
    expect(summarizeCalibration({ calibration: null, calibrations: [], assigned: false }).unresolved).toBe(false);

    const expired = summarizeCalibration({
      calibration: {
        system_name: '110-Gallon Spray Tank #1',
        carrier_gal_per_1000: 2,
        expires_at: '2026-04-01T12:00:00Z',
        tank_capacity_gal: 110,
      },
      date: new Date('2026-05-01T12:00:00'),
    });

    expect(expired.blocks).toEqual([]);
    expect(expired.selected.carrier_gal_per_1000).toBe(2);
  });

  test('several active rigs: the tank rig decides, a backpack never does, and disagreeing tanks select nothing — never a block', () => {
    const tank1 = { equipment_system_id: 'tank1', system_type: 'tank', system_name: '110-Gallon Spray Tank #1', carrier_gal_per_1000: 2, calibration_status: 'estimated_not_field_verified' };
    const tank2 = { equipment_system_id: 'tank2', system_type: 'tank', system_name: '110-gal tank #2', carrier_gal_per_1000: '2.000', calibration_status: 'field_verified' };
    const backpack = { equipment_system_id: 'backpack', system_type: 'backpack', system_name: 'FlowZone Typhoon 3.0 #1', carrier_gal_per_1000: 1.33 };
    const date = new Date('2026-05-01T12:00:00');
    expect(summarizeCalibration({ calibrations: [tank1, backpack], date })).toMatchObject({ selected: tank1, inferred: true });
    expect(summarizeCalibration({ calibration: tank1, calibrations: [tank1], date })).toMatchObject({ selected: tank1, inferred: false });
    // Two tanks on the same carrier resolve (the field-verified one is named).
    expect(summarizeCalibration({ calibrations: [tank1, tank2, backpack], date }).selected).toBe(tank2);
    const result = summarizeCalibration({ calibrations: [tank1, { ...tank2, carrier_gal_per_1000: 3 }, backpack], date });
    expect(result.selected).toBeNull();
    expect(result.blocks).toEqual([]);
    expect(result).not.toHaveProperty('options');
    expect(summarizeCalibration({ calibrations: [backpack, { ...backpack, equipment_system_id: 'backpack2' }], date }).selected).toBeNull();
  });

  test('isConditionalSelected includes base products and excludes unselected optional products', () => {
    const base = { role: 'base', conditional: false, raw: 'Acelepryn Xtra liquid preventive', product: { id: 'ace', name: 'Acelepryn Xtra' } };
    const optional = { role: 'conditional', conditional: true, raw: 'Primo Maxx PGR Premium only', product: { id: 'primo', name: 'Primo Maxx' } };
    const conditionalPrimary = { role: 'base', conditional: true, raw: 'IF P index <80: LESCO 24-2-11', product: { id: 'fert-p', name: 'LESCO 24-2-11' } };

    expect(isConditionalSelected(base)).toBe(true);
    expect(isConditionalSelected(optional)).toBe(false);
    expect(isConditionalSelected(conditionalPrimary)).toBe(false);
    expect(isConditionalSelected(conditionalPrimary, { selectedConditionalProductIds: 'fert-p' })).toBe(true);
    expect(isConditionalSelected(optional, { selectedConditionalProductIds: ['primo'] })).toBe(true);
    expect(isConditionalSelected(optional, { selectedConditionalProductNames: 'Primo Maxx' })).toBe(true);
  });


  test('parseProtocolLines and matchCatalogProduct turn protocol text into matched product candidates', () => {
    const lines = parseProtocolLines('Acelepryn Xtra preventive insect coverage\nK-Flow 0-0-25 support', 'base');
    const catalog = [
      { id: '1', name: 'K-Flow 0-0-25' },
      { id: '2', name: 'Acelepryn Xtra' },
    ];

    expect(lines).toHaveLength(2);
    expect(matchCatalogProduct(lines[0], catalog).name).toBe('Acelepryn Xtra');
    expect(matchCatalogProduct(lines[1], catalog).name).toBe('K-Flow 0-0-25');
  });

  describe('pest protocol de-branding (display strings + lineMeta hints)', () => {
    const protocols = require('../config/protocols.json');
    const BRANDS = /Demand CS|Talstar|Alpine WSG|Advion|Gentrol|Contrac/i;

    test('pest primary/secondary stay plain strings (UI/API consumers unaffected) and contain no product brands', () => {
      for (const visit of protocols.pest.visits) {
        for (const key of ['primary', 'secondary']) {
          if (visit[key] == null) continue;
          expect(typeof visit[key]).toBe('string'); // schema contract preserved
          expect(visit[key]).not.toMatch(BRANDS);
        }
      }
    });

    test('matchCatalogProduct resolves the product from lineMeta hints despite de-branded text', () => {
      // Owner 2026-11-19: the regular general-pest visit is LESCO Crosscheck Plus (both repellent perimeter lines); Demand CS and Atticus Antapex WSG are not on those lines.
      const catalog = [
        { id: '1', name: 'Demand CS', cost_per_unit: 5 },
        { id: '2', name: 'LESCO Crosscheck Plus', cost_per_unit: 4 },
        { id: '4', name: 'Taurus SC', cost_per_unit: 6 },
        { id: '5', name: 'Atticus Antapex WSG', cost_per_unit: 7 },
        { id: '3', name: 'Unrelated Product' },
      ];
      const lineMeta = protocols.pest.visits[0].lineMeta;
      const resolve = (raw) => matchCatalogProduct({ raw, catalogProductHints: lineMeta[raw].catalogProductHints }, catalog);
      expect(resolve('Treated exterior perimeter band').name).toBe('LESCO Crosscheck Plus');
      expect(resolve('Applied repellent solution with surfactant to perimeter').name).toBe('LESCO Crosscheck Plus');
      // The non-repellent line names no product: Taurus SC has a yearly label limit, so only the count-aware close-out
      // mix adds it (a hint would select it on the pre-visit Job Card at the catalog dilution with no limit).
      expect(resolve('Applied non-repellent to foundation (1 ft up + 1 ft out; 1-in pin stream at openings) + crack & crevice')?.name).not.toBe('Taurus SC');
      // Left on Atticus Antapex WSG on purpose: roach activity on a regular visit is an open owner question.
      expect(resolve('Treated interior cracks & crevices (activity present)').name).toBe('Atticus Antapex WSG');
      expect(lineMeta['Treated exterior perimeter band']).toMatchObject({ scope: 'exterior', treatmentApplied: true });
    });

    test('regular pest visit 1 names the house products and no retired or roach-only product on its perimeter lines', () => {
      const hints = (raw) => protocols.pest.visits[0].lineMeta[raw].catalogProductHints;
      expect(hints('Treated exterior perimeter band')).toEqual(['LESCO Crosscheck Plus']);
      expect(hints('Applied repellent solution with surfactant to perimeter')).toEqual(['LESCO Crosscheck Plus']);
      // The non-repellent line names no product (Taurus SC has a yearly label limit the close-out mix checks).
      expect(hints('Applied non-repellent to foundation (1 ft up + 1 ft out; 1-in pin stream at openings) + crack & crevice')).toBeUndefined();
      expect(hints('Treated interior cracks & crevices (activity present)')).toEqual(['Atticus Antapex WSG']);
      // Visits 3 (Trailing Ants) and 5 (Fire Ant) carry no Crosscheck hint (Tick v4 uses Crosscheck + Tekko Pro, 2026-12-03).
      for (const visit of protocols.pest.visits.filter((v) => v.visit === 3 || v.visit === 5)) {
        for (const meta of Object.values(visit.lineMeta || {})) {
          expect(meta.catalogProductHints || []).not.toContain('LESCO Crosscheck Plus');
        }
      }
    });

    test('every lineMeta key matches an actual de-branded line in its visit', () => {
      for (const visit of protocols.pest.visits) {
        if (!visit.lineMeta) continue;
        const lines = new Set(
          ['primary', 'secondary']
            .flatMap((k) => String(visit[k] || '').split('\n'))
            .map((l) => l.trim())
            .filter(Boolean),
        );
        for (const key of Object.keys(visit.lineMeta)) {
          expect(lines.has(key)).toBe(true);
        }
      }
    });

    test('a de-branded line with no hints does not falsely match a catalog product', () => {
      const catalog = [{ id: '1', name: 'Demand CS', cost_per_unit: 5 }];
      const line = { raw: 'Swept eaves, window frames, door frames, and lanai' };
      expect(matchCatalogProduct(line, catalog)).toBeNull();
    });

    test('catalogProductHints are specific brand families, never an ambiguous bare brand', () => {
      // Bare "Advion"/"Contrac" would match multiple distinct catalog rows
      // (WDG granular vs roach gel vs ant gel) since hints are the sole match text.
      const AMBIGUOUS = new Set(['Advion', 'Contrac', 'Gentrol']);
      for (const visit of protocols.pest.visits) {
        for (const meta of Object.values(visit.lineMeta || {})) {
          for (const hint of meta.catalogProductHints || []) {
            expect(AMBIGUOUS.has(hint)).toBe(false);
          }
        }
      }
    });
  });

  test('matchCatalogProduct handles protocol shorthand that omits catalog vendor prefix', () => {
    const product = matchCatalogProduct(
      { raw: 'K-Flow 0-0-25 liquid K ($2.18)' },
      [{ id: '1', name: 'LESCO K-Flow 0-0-25' }]
    );

    expect(product.name).toBe('LESCO K-Flow 0-0-25');
  });

  test('matchCatalogProduct strips protocol cost annotations and NPK prefixes', () => {
    const product = matchCatalogProduct(
      { raw: 'Chelated Iron Plus ($1.52)' },
      [{ id: '1', name: 'LESCO 12-0-0 Chelated Iron Plus' }]
    );

    expect(product.name).toBe('LESCO 12-0-0 Chelated Iron Plus');
  });

  test('matchCatalogProduct uses configured catalog aliases', () => {
    const product = matchCatalogProduct(
      { raw: 'LESCO 24-0-11 75% PolyPlus fert ($8.68)' },
      [{
        id: '1',
        name: 'LESCO 24-0-11',
        aliases: ['LESCO 24-0-11 75% PolyPlus OPTI'],
      }]
    );

    expect(product.name).toBe('LESCO 24-0-11');
  });

  test('matchCatalogProduct prefers priced canonical inventory rows over needs-price duplicates', () => {
    const product = matchCatalogProduct(
      { raw: 'LESCO 24-0-11 fert ($8.68)' },
      [
        { id: 'generic', name: 'LESCO 24-0-11', needs_pricing: true },
        { id: 'canonical', name: 'LESCO 24-0-11', best_price: 33.79, needs_pricing: false },
      ]
    );

    expect(product.id).toBe('canonical');
  });

  test('matchCatalogProduct keeps exact NPK match above priced sibling fertilizers', () => {
    const product = matchCatalogProduct(
      { raw: 'LESCO 24-0-11 fert ($8.68)' },
      [
        { id: 'phosphorus', name: 'LESCO 24-2-11', best_price: 40.48, needs_pricing: false },
        { id: 'zero-p', name: 'LESCO 24-0-11', needs_pricing: true },
      ]
    );

    expect(product.id).toBe('zero-p');
  });

  test('matchCatalogProduct uses protocol shorthand aliases for remaining WaveGuard materials', () => {
    const products = [
      {
        id: 'carbonpro',
        name: 'LESCO CarbonPro-L w/ MobilEX Biostimulant Liquid Soil Amendment',
        aliases: ['CarbonPro-L', 'CarbonPro-L biostimulant'],
      },
      {
        id: 'high-mn',
        name: 'LESCO High Manganese Combo AM 1% Mg 5.75% S 3% Fe 4% Mn Chelated Micronutrient Liquid Fertilizer',
        aliases: ['High Mn Combo', 'High Mn Combo micros'],
      },
      {
        id: 'dispatch',
        name: 'Dispatch Sprayable Wetting Agent',
        aliases: ['Dispatch', 'Dispatch wetting agent'],
      },
      {
        id: 'three-way',
        name: 'LESCO Three-Way Selective Herbicide',
        aliases: ['Three-Way', 'OR Three-Way'],
      },
      {
        id: 'dismiss',
        name: 'Dismiss NXT',
        aliases: ['Dismiss', 'Dismiss if sedge'],
      },
    ];

    expect(matchCatalogProduct({ raw: 'CarbonPro-L biostimulant ($14.24)' }, products).id).toBe('carbonpro');
    expect(matchCatalogProduct({ raw: 'High Mn Combo micros ($1.33)' }, products).id).toBe('high-mn');
    expect(matchCatalogProduct({ raw: 'Premium: Dispatch wetting agent ($11.76)' }, products).id).toBe('dispatch');
    expect(matchCatalogProduct({ raw: 'OR Three-Way ($3.00) if too warm' }, products).id).toBe('three-way');
    expect(matchCatalogProduct({ raw: 'Dismiss if sedge ($4.36)' }, products).id).toBe('dismiss');
  });

  test('calculateProductAmount prices seeded Topchoice and Three-Way aliases from rates', () => {
    const topchoice = calculateProductAmount({
      product: {
        name: 'Topchoice Granular Insecticide',
        default_rate_per_1000: 2,
        rate_unit: 'lb',
        cost_per_unit: 1.7916,
        cost_unit: 'lb',
      },
      lawnSqft: 10000,
      carrierGalPer1000: 0,
    });
    const threeWay = calculateProductAmount({
      product: {
        name: 'LESCO Three-Way Selective Herbicide',
        default_rate_per_1000: 0.916,
        rate_unit: 'fl_oz',
        cost_per_unit: 0.3276,
        cost_unit: 'fl_oz',
      },
      lawnSqft: 10000,
      carrierGalPer1000: 1,
    });

    expect(topchoice).toMatchObject({
      amount: 20,
      amountUnit: 'lb',
      materialCost: 35.83,
      materialCostSource: 'inventory_cost_per_unit',
    });
    expect(threeWay).toMatchObject({
      amount: 9.16,
      amountUnit: 'fl_oz',
      materialCost: 3,
      materialCostSource: 'inventory_cost_per_unit',
    });
  });

  test('calculateProductAmount prices seeded High Mn Combo protocol allowance', () => {
    const result = calculateProductAmount({
      product: {
        name: 'LESCO High Manganese Combo AM 1% Mg 5.75% S 3% Fe 4% Mn Chelated Micronutrient Liquid Fertilizer',
        default_rate_per_1000: 0.1975,
        rate_unit: 'fl_oz',
        cost_per_unit: 0.6734,
        cost_unit: 'fl_oz',
      },
      lawnSqft: 10000,
      carrierGalPer1000: 1,
    });

    expect(result).toMatchObject({
      amount: 1.975,
      amountUnit: 'fl_oz',
      materialCost: 1.33,
      materialCostSource: 'inventory_cost_per_unit',
    });
  });

  test('calculateProductAmount uses lawn area and carrier calibration', () => {
    const result = calculateProductAmount({
      product: {
        default_rate_per_1000: 0.46,
        rate_unit: 'fl_oz',
      },
      lawnSqft: 18750,
      carrierGalPer1000: 2,
    });

    expect(result.amount).toBe(8.625);
    expect(result.amountUnit).toBe('fl_oz');
    expect(result.carrierGallons).toBe(37.5);
  });

  test('calculateProductAmount applies protocol area factor for spot allowances', () => {
    const result = calculateProductAmount({
      product: {
        default_rate_per_1000: 0.113,
        rate_unit: 'oz',
      },
      lawnSqft: 10000,
      carrierGalPer1000: 1,
      areaFactor: 0.25,
    });

    expect(result.treatedSqft).toBe(2500);
    expect(result.amount).toBe(0.283);
    expect(result.carrierGallons).toBe(2.5);
  });

  test('calculateProductAmount prices seeded protocol rate products from inventory packages', () => {
    const prodiamine = calculateProductAmount({
      product: {
        name: 'Prodiamine 65 WDG',
        default_rate_per_1000: 0.37,
        rate_unit: 'oz',
        best_price: 68.43,
        container_size: '5 lb',
      },
      lawnSqft: 10000,
      carrierGalPer1000: 1,
    });
    const hydretain = calculateProductAmount({
      product: {
        name: 'Hydretain Liquid',
        default_rate_per_1000: 9,
        rate_unit: 'fl_oz',
        cost_per_unit: 0.5775,
        cost_unit: 'fl_oz',
        container_size: '2.5 gal',
      },
      lawnSqft: 10000,
      carrierGalPer1000: 1,
    });

    expect(prodiamine).toMatchObject({
      ratePer1000: 0.37,
      rateUnit: 'oz',
      amount: 3.7,
      materialCost: 3.16,
      materialCostSource: 'inventory_best_price_package_size',
    });
    expect(hydretain).toMatchObject({
      ratePer1000: 9,
      rateUnit: 'fl_oz',
      amount: 90,
      materialCost: 51.98,
      materialCostSource: 'inventory_cost_per_unit',
    });
  });

  test('parseVisitNutrientTargets reads protocol N rate notes', () => {
    expect(parseVisitNutrientTargets('LAST N before blackout. N app @ 0.75 lb N/1K.')).toMatchObject({
      targetNPer1000: 0.75,
      targetKPer1000: null,
    });
    expect(parseVisitNutrientTargets('Fall color. N app final @ 0.75 lb N/1K.')).toMatchObject({
      targetNPer1000: 0.75,
    });
    expect(parseVisitNutrientTargets('Fall color. N app 4 FINAL @ 0.75 lb N/1K.')).toMatchObject({
      targetNPer1000: 0.75,
    });
    expect(parseVisitNutrientTargets('Split timing. N app 1/2-3 @ 0.75 lb N/1K.')).toMatchObject({
      targetNPer1000: 0.75,
    });
    expect(parseVisitNutrientTargets('N rate: 0 lb N.')).toMatchObject({
      targetNPer1000: 0,
    });
  });

  test('calculateProductAmount derives granular fertilizer rate and cost from target N and inventory', () => {
    const zeroP = calculateProductAmount({
      product: {
        name: 'LESCO 24-0-11',
        analysis_n: 24,
        analysis_p: 0,
        analysis_k: 11,
        best_price: 33.79,
        cost_per_unit: 33.79 / 50,
        cost_unit: 'lb',
        container_size: '50 lb',
      },
      lawnSqft: 10000,
      carrierGalPer1000: 0,
      targetNPer1000: 0.75,
    });
    const lowP = calculateProductAmount({
      product: {
        name: 'LESCO 24-2-11',
        analysis_n: 24,
        analysis_p: 2,
        analysis_k: 11,
        best_price: 40.48,
        cost_per_unit: 40.48 / 50,
        cost_unit: 'lb',
        container_size: '50 lb',
      },
      lawnSqft: 10000,
      carrierGalPer1000: 0,
      targetNPer1000: 0.75,
    });

    expect(zeroP).toMatchObject({
      ratePer1000: 3.125,
      rateUnit: 'lb',
      rateSource: 'target_n_analysis',
      amount: 31.25,
      amountUnit: 'lb',
      materialCost: 21.12,
      materialCostSource: 'inventory_cost_per_unit',
    });
    expect(lowP.materialCost).toBe(25.3);
  });

  test('calculateProductAmount derives fertilizer analysis from imported NPK product names', () => {
    const result = calculateProductAmount({
      product: {
        name: 'LESCO 24-2-11 50% NOS Plus BIO 6% Fe',
        best_price: 40.48,
        cost_per_unit: 40.48 / 50,
        cost_unit: 'lb',
        container_size: '50 lb',
      },
      lawnSqft: 10000,
      carrierGalPer1000: 0,
      targetNPer1000: 0.75,
    });

    expect(result).toMatchObject({
      ratePer1000: 3.125,
      rateUnit: 'lb',
      rateSource: 'target_n_analysis',
      amount: 31.25,
      materialCost: 25.3,
    });
  });

  test('matched imported NPK fertilizers carry parsed analysis into compliance and nutrient projection', () => {
    const product = matchCatalogProduct(
      { raw: 'LESCO 24-2-11 fert' },
      [{
        id: 'imported-low-p',
        name: 'LESCO 24-2-11 50% NOS Plus BIO 6% Fe',
        best_price: 40.48,
        cost_per_unit: 40.48 / 50,
        cost_unit: 'lb',
        container_size: '50 lb',
      }]
    );
    const nutrients = calculateNutrients([{
      product,
      mix: { amount: 31.25, amountUnit: 'lb' },
    }], 10000);
    const ordinance = summarizeOrdinanceStatus({
      date: new Date('2026-06-15T12:00:00'),
      ordinances: [{
        jurisdiction_name: 'Sarasota County',
        restricted_start_month: 6,
        restricted_start_day: 1,
        restricted_end_month: 9,
        restricted_end_day: 30,
        restricted_nitrogen: true,
        restricted_phosphorus: true,
      }],
      candidateItems: [{ product }],
    });

    expect(product).toMatchObject({
      analysis_n: 24,
      analysis_p: 2,
      analysis_k: 11,
    });
    expect(nutrients).toEqual({
      nPer1000: 0.75,
      pPer1000: 0.063,
      kPer1000: 0.344,
    });
    expect(ordinance.blocks.map((block) => block.code)).toEqual(
      expect.arrayContaining(['nitrogen_blackout', 'phosphorus_blackout'])
    );
  });

  test('summarizeMaterialCost totals selected inventory-backed mix costs', () => {
    const summary = summarizeMaterialCost([{
      selected: true,
      product: { id: 'zero-p', name: 'LESCO 24-0-11' },
      mix: { materialCost: 21.12 },
    }, {
      selected: true,
      product: { id: 'carbon', name: 'CarbonPro-L' },
      mix: { materialCost: 14.24 },
    }, {
      selected: false,
      product: { id: 'dismiss', name: 'Dismiss' },
      mix: { materialCost: 4.36 },
    }, {
      selected: true,
      product: { id: 'unknown', name: 'Needs price product' },
      mix: { amount: 2, materialCost: null },
    }]);

    expect(summary).toEqual({
      total: 35.36,
      pricedLineCount: 2,
      selectedLineCount: 3,
      missingPriceCount: 1,
      source: 'inventory_mix_material_cost',
      missingPriceProducts: [{ productId: 'unknown', productName: 'Needs price product' }],
    });
  });

  test('classifyProtocolLine marks Celsius as spot allowance and May fertilizers as one-of branch', () => {
    const celsius = classifyProtocolLine('Celsius WG + NIS broadleaf ($3.84)', 'base');
    const branch = classifyProtocolLine('★ IF P index ≥80: LESCO 24-0-11 ($8.68)', 'base');
    const abbreviatedBranch = classifyProtocolLine('★ IF P ≥80: LESCO 24-0-11 ($8.68)', 'base');
    const skipOnly = classifyProtocolLine('★ NON-IRRIGATED: skip Moisture Manager', 'base');

    expect(celsius.scope).toBe('SPOT_ALLOWANCE');
    expect(celsius.areaFactorDefault).toBe(0.25);
    expect(effectiveAreaFactor(celsius, { weedPressure: 'CLEAN' })).toBe(0.125);
    expect(branch).toMatchObject({
      scope: 'BRANCH_ONE_OF',
      branchGroupId: 'MAY_P_INDEX_FERTILIZER',
      conditionFlag: 'soil_p_index',
    });
    expect(abbreviatedBranch.scope).toBe('BRANCH_ONE_OF');
    expect(skipOnly.scope).toBe('INSPECTION_ONLY');
    expect(effectiveAreaFactor(skipOnly, {})).toBe(0);
  });

  test('resolveProtocolItems selects only one May fertilizer branch and defaults missing soil test to 24-0-11', () => {
    const lines = parseProtocolLines(
      '★ IF P index <80: LESCO 24-2-11 ($7.43)\n★ IF P ≥80: LESCO 24-0-11 ($8.68)\nCarbonPro-L biostimulant ($14.24)\nChelated Iron Plus ($1.52)',
      'base'
    );
    const products = [
      { id: 'low-p', name: 'LESCO 24-2-11' },
      { id: 'zero-p', name: 'LESCO 24-0-11' },
      { id: 'carbon', name: 'CarbonPro-L' },
      { id: 'iron', name: 'LESCO 12-0-0 Chelated Iron Plus' },
    ];

    const defaultItems = resolveProtocolItems(lines, products);
    const lowPItems = resolveProtocolItems(lines, products, { soilPIndex: 62 });

    expect(selectedMayFertilizerBranch({ soilPIndex: null }).branchKey).toBe('LESCO_24_0_11');
    expect(defaultItems.filter((item) => item.selected).map((item) => item.product?.name)).toEqual([
      'LESCO 24-0-11',
      'CarbonPro-L',
      'LESCO 12-0-0 Chelated Iron Plus',
    ]);
    expect(lowPItems.filter((item) => item.selected).map((item) => item.product?.name)).toEqual([
      'LESCO 24-2-11',
      'CarbonPro-L',
      'LESCO 12-0-0 Chelated Iron Plus',
    ]);
  });

  test('resolveProtocolItems lets explicit selection override default May fertilizer branch', () => {
    const lines = parseProtocolLines(
      '★ IF P index <80: LESCO 24-2-11 ($7.43)\n★ IF P ≥80: LESCO 24-0-11 ($8.68)',
      'base'
    );
    const products = [
      { id: 'low-p', name: 'LESCO 24-2-11' },
      { id: 'zero-p', name: 'LESCO 24-0-11' },
    ];

    const items = resolveProtocolItems(lines, products, { selectedConditionalProductIds: 'low-p' });

    expect(items.map((item) => [item.product?.id, item.selected, item.selectionReason])).toEqual([
      ['low-p', true, 'explicit_branch_selection'],
      ['zero-p', false, 'mutually_exclusive_branch_not_selected'],
    ]);
  });

  test('effectiveAreaFactor accepts stored lowercase premium tier for premium-only lines', () => {
    const line = classifyProtocolLine('Premium: Hydretain ($10.59)', 'base');

    expect(line.scope).toBe('PREMIUM_ONLY');
    expect(effectiveAreaFactor(line, { plan: 'premium' })).toBe(1);
    expect(effectiveAreaFactor(line, { plan: 'Platinum' })).toBe(1);
    expect(effectiveAreaFactor(line, { plan: 'standard' })).toBe(0);
  });

  test('resolveProtocolItems preserves premium-only lines from service context tier', () => {
    const lines = parseProtocolLines('Premium: Hydretain ($10.59)', 'base');
    const products = [{ id: 'hydr', name: 'Hydretain' }];

    const premiumItems = resolveProtocolItems(lines, products, {}, { service: { waveguard_tier: 'Platinum' } });
    const standardItems = resolveProtocolItems(lines, products, {}, { service: { waveguard_tier: 'standard' } });

    expect(premiumItems[0].selected).toBe(true);
    expect(standardItems[0].selected).toBe(false);
  });

  test('resolveProtocolItems selects premium-only secondary lines for eligible tier', () => {
    const lines = parseProtocolLines('Hydretain drought prep Premium ($10.59)', 'conditional');
    const products = [{ id: 'hydr', name: 'Hydretain' }];

    const premiumItems = resolveProtocolItems(lines, products, {}, { service: { waveguard_tier: 'Platinum' } });
    const standardItems = resolveProtocolItems(lines, products, {}, { service: { waveguard_tier: 'Silver' } });

    expect(premiumItems[0]).toMatchObject({
      conditional: true,
      selected: true,
      selectionReason: 'premium_or_drought_prep_selected',
    });
    expect(standardItems[0].selected).toBe(false);
  });

  test('resolveProtocolItems selects drought-prep premium lines from normalized drought flags', () => {
    const lines = parseProtocolLines('Hydretain drought prep Premium ($10.59)', 'conditional');
    const products = [{ id: 'hydr', name: 'Hydretain' }];

    const conditionFlagItems = resolveProtocolItems(lines, products, { conditionFlags: 'drought_stress' }, { service: { waveguard_tier: 'Silver' } });
    const propertyFlagItems = resolveProtocolItems(lines, products, { propertyFlags: 'drought_prep' }, { service: { waveguard_tier: 'Silver' } });
    const mergedFlagItems = resolveProtocolItems(lines, products, {
      conditionFlags: 'heat_stress',
      propertyFlags: 'drought_prep',
    }, { service: { waveguard_tier: 'Silver' } });
    const storedStressItems = resolveProtocolItems(lines, products, {}, {
      service: { waveguard_tier: 'Silver' },
      stressFlags: { drought_stress: true, heat_stress: false },
    });

    expect(conditionFlagItems[0]).toMatchObject({
      selected: true,
      selectionReason: 'premium_or_drought_prep_selected',
    });
    expect(propertyFlagItems[0].selected).toBe(true);
    expect(mergedFlagItems[0].selected).toBe(true);
    expect(storedStressItems[0].selected).toBe(true);
    expect(effectiveAreaFactor(conditionFlagItems[0], { conditionFlags: 'drought_stress' })).toBe(1);
    expect(effectiveAreaFactor(propertyFlagItems[0], { propertyFlags: 'drought_prep' })).toBe(1);
    expect(effectiveAreaFactor(propertyFlagItems[0], { includePremiumOnly: true })).toBe(1);
    expect(effectiveAreaFactor(storedStressItems[0], { stressFlags: { drought_stress: true } })).toBe(1);
  });

  test('effectiveAreaFactor honors explicit conditional rescue selections without condition flags', () => {
    const [line] = parseProtocolLines('Talstar P curative if threshold met ($3.82)', 'conditional');

    expect(line.scope).toBe('CONDITIONAL_RESCUE');
    expect(effectiveAreaFactor({ ...line, selected: false }, {})).toBe(0);
    expect(effectiveAreaFactor({ ...line, selected: true }, {})).toBe(1);
  });

  test('calculateNutrientLedgerFromRows normalizes historical totals to per-1000 units', () => {
    const ledger = calculateNutrientLedgerFromRows(
      [{ product_name: 'LESCO 24-0-11', total_amount: 10, amount_unit: 'lb' }],
      [{ name: 'LESCO 24-0-11', analysis_n: 24, analysis_p: 0, analysis_k: 11 }],
      10000,
      2026,
    );

    expect(ledger.totalN).toBe(2.4);
    expect(ledger.nApplied).toBe(0.24);
  });

  test('summarizeAnnualN reports remaining budget and exceeded status', () => {
    const near = summarizeAnnualN({
      currentN: 3.4,
      projectedVisitN: 0.25,
      annualNLimit: 4,
    });
    expect(near.status).toBe('near_limit');
    expect(near.remainingAfterVisit).toBe(0.35);
    expect(near.percentUsedAfterVisit).toBe(91.3);

    const exceeded = summarizeAnnualN({
      currentN: 3.9,
      projectedVisitN: 0.25,
      annualNLimit: 4,
    });
    expect(exceeded.status).toBe('exceeded');
    expect(exceeded.remainingAfterVisit).toBe(0);
  });

  test('nutrient ledger helpers normalize pg DATE objects and completion amounts', () => {
    expect(toDateOnly(new Date('2026-05-03T00:00:00.000Z'))).toBe('2026-05-03');
    expect(toDateOnly(new Date('2026-05-03T04:00:00.000Z'))).toBe('2026-05-03');
    expect(toDateOnly(new Date('2026-05-03T02:30:00.000Z'))).toBe('2026-05-02');
    expect(toDateOnly('2026-05-03T02:30:00.000Z')).toBe('2026-05-02');
    expect(calculateAppliedNutrients({
      product: { analysis_n: 24, analysis_p: 0, analysis_k: 11 },
      amount: 10,
      amountUnit: 'lb',
      lawnSqft: 10000,
    })).toEqual({
      nAppliedPer1000: 0.24,
      pAppliedPer1000: 0,
      kAppliedPer1000: 0.11,
    });
  });

  test('calculateNutrients reads analysis fields from plan items', () => {
    const nutrients = calculateNutrients([{
      product: { analysis_n: 24, analysis_p: 0, analysis_k: 11 },
      mix: { amount: 10, amountUnit: 'lb' },
    }], 10000);

    expect(nutrients.nPer1000).toBe(0.24);
    expect(nutrients.kPer1000).toBe(0.11);
  });

  test.each([
    [1000, 'sqft', 1000], ['1000', 'sqft', 1000],
    [1000, 'linear_ft', 2500], [null, 'sqft', 2500],
    ['', 'sqft', 2500], [0, 'sqft', 2500], [-1, 'sqft', 2500],
    [false, 'sqft', 2500], [true, 'sqft', 2500], [Infinity, 'sqft', 2500],
  ])('nutrient actuals use measured product square footage, then visit area: %p %s', (areaValue, areaUnit, expected) => {
    const lawnSqft = nutrientTreatedSqft(areaValue, areaUnit, 2500);
    expect(lawnSqft).toBe(expected);
    const nutrients = calculateAppliedNutrients({ product: { analysis_n: 20 }, amount: 5, amountUnit: 'lb', lawnSqft });
    expect(nutrients.nAppliedPer1000).toBe(expected === 1000 ? 1 : 0.4);
    expect(summarizeAnnualN({ currentN: 3.5, projectedVisitN: nutrients.nAppliedPer1000, annualNLimit: 4 }).status)
      .toBe(expected === 1000 ? 'exceeded' : 'near_limit');
  });

  test.each([[1000.4, 1000], ['1000.5', 1001], [0.2, 1]])('fractional product area uses ledger-compatible square footage: %p', (area, expected) => {
    expect(nutrientTreatedSqft(area, 'sqft', 2500)).toBe(expected);
  });

  test('calculateNutrients converts ounces to pounds and refuses fluid ounces without density', () => {
    const dry = calculateNutrients([{
      product: { analysis_n: 24, analysis_p: 0, analysis_k: 0 },
      mix: { amount: 16, amountUnit: 'oz' },
    }], 1000);
    const liquid = calculateNutrients([{
      product: { analysis_n: 12, analysis_p: 0, analysis_k: 0 },
      mix: { amount: 3, amountUnit: 'fl_oz' },
    }], 1000);

    expect(dry.nPer1000).toBe(0.24);
    expect(liquid.nPer1000).toBe(0);
    expect(amountToPounds(3, 'fl_oz')).toBeNull();
  });

  test('findNutrientProductsMissingRates flags nutrient products without verified rates', () => {
    const missing = findNutrientProductsMissingRates([{
      product: {
        id: 'fert',
        name: 'LESCO 24-0-11',
        analysis_n: 24,
        analysis_p: 0,
        analysis_k: 11,
      },
      mix: { amount: null },
    }, {
      product: {
        id: 'herb',
        name: 'Celsius WG',
        analysis_n: 0,
        analysis_p: 0,
        analysis_k: 0,
      },
      mix: { amount: null },
    }]);

    expect(missing).toHaveLength(1);
    expect(missing[0].product.name).toBe('LESCO 24-0-11');
  });

  test('findNutrientProductsMissingConversions flags N/P volume rates without density', () => {
    const missing = findNutrientProductsMissingConversions([{
      product: {
        id: 'iron',
        name: 'LESCO 12-0-0 Chelated Iron Plus',
        analysis_n: 12,
        analysis_p: 0,
        analysis_k: 0,
        rate_unit: 'fl_oz',
      },
      mix: { amount: 3, amountUnit: 'fl_oz' },
    }, {
      product: {
        id: 'kflow',
        name: 'LESCO K-Flow 0-0-25',
        analysis_n: 0,
        analysis_p: 0,
        analysis_k: 25,
        rate_unit: 'fl_oz',
      },
      mix: { amount: 3, amountUnit: 'fl_oz' },
    }]);

    expect(missing).toHaveLength(1);
    expect(missing[0].product.name).toBe('LESCO 12-0-0 Chelated Iron Plus');
  });

  test('buildMixOrder preserves catalog mixing category and instructions', () => {
    const order = buildMixOrder([{
      raw: 'K-Flow 0-0-25 liquid K',
      product: {
        id: 'kflow',
        name: 'LESCO K-Flow 0-0-25',
        mixing_order_category: 'liquid_fertilizer',
        mixing_instructions: 'Add after flowables and before adjuvants.',
      },
    }]);

    expect(order[0]).toMatchObject({
      productName: 'LESCO K-Flow 0-0-25',
      category: 'liquid_fertilizer',
      instruction: 'Add after flowables and before adjuvants.',
    });
  });
});

describe('buildPlanForService strict mode (job-card hook P1)', () => {
  const { buildPlanForService } = require('../services/waveguard-plan-engine');
  const service = { id: 'svc1', customer_id: 'c1', scheduled_date: '2026-09-04', service_type: 'WaveGuard Lawn Care' };
  const knex = (table) => {
    const chain = {};
    for (const m of ['leftJoin', 'where', 'select', 'orderBy']) chain[m] = () => chain;
    chain.first = () => (table === 'scheduled_services as ss'
      ? Promise.resolve(service)
      : Promise.reject(new Error('db down')));
    return chain;
  };
  knex.schema = { hasTable: async () => false, hasColumn: async () => true };

  test('strict: a failed safety read (turf profile) throws instead of reading as "nothing on file"', async () => {
    await expect(buildPlanForService('svc1', { db: knex, strict: true })).rejects.toThrow('db down');
  });

  test('strict: a failed product_aliases read throws too — aliases are how de-branded lines find their product (hook P1)', async () => {
    const aliasesDown = (table) => {
      const chain = {};
      for (const m of ['leftJoin', 'where', 'whereIn', 'select', 'orderBy']) chain[m] = () => chain;
      chain.first = () => Promise.resolve(table === 'scheduled_services as ss' ? service : null);
      chain.then = (resolve, reject) => (table === 'product_aliases'
        ? Promise.reject(new Error('aliases down'))
        : Promise.resolve(table === 'products_catalog' ? [{ id: 'p', name: 'Celsius WG' }] : [])).then(resolve, reject);
      chain.catch = (reject) => chain.then(undefined, reject);
      return chain;
    };
    aliasesDown.schema = { hasTable: async () => false, hasColumn: async () => true };
    await expect(buildPlanForService('svc1', { db: aliasesDown, strict: true })).rejects.toThrow('aliases down');
  });
});

describe('missing grass protocol fallback', () => {
  const date = new Date('2026-09-05T16:00:00Z');
  test.each([null, {}, { grass_type: '', track_key: null }])('blank grass selects September St. Augustine: %j', (profile) => {
    expect(selectProtocolVisit(profile, date)).toMatchObject({ trackKey: 'st_augustine', month: 'Sep', visit: { month: 'Sep' } });
  });
  test.each(['bermuda', 'zoysia', 'bahia', 'st_augustine'])('preserves recorded %s', (grass) => {
    expect(selectProtocolVisit({ grass_type: grass }, date).trackKey).toBe(grass);
    expect(selectProtocolVisit(null, date, grass).trackKey).toBe(grass);
  });
  test('preserves the explicit track and recognizes legacy customer grass names', () => {
    expect(selectProtocolVisit({ track_key: 'zoysia', grass_type: 'st_augustine' }, date).trackKey).toBe('zoysia');
    expect(selectProtocolVisit({}, date, 'Empire Zoysia').trackKey).toBe('zoysia');
  });
  test.each(['mixed', 'unknown', 'unrecognized turf'])('does not replace a recorded %s selection with St. Augustine', (grass) => {
    expect(selectProtocolVisit({ grass_type: grass }, date).trackKey).toBeNull();
  });
});

describe('buildPlanForService selects customers.billing_mode only when the column exists (codex #4365 r3 P2)', () => {
  const { buildPlanForService } = require('../services/waveguard-plan-engine');
  const mockDb = (hasColumn) => {
    const selects = [];
    const knex = (table) => {
      const query = {};
      for (const method of ['leftJoin', 'where']) query[method] = () => query;
      query.select = (...columns) => { if (table === 'scheduled_services as ss') selects.push(columns); return query; };
      query.first = () => Promise.reject(new Error('stop after the visit select'));
      return query;
    };
    if (hasColumn) knex.schema = { hasTable: async () => false, hasColumn: hasColumn };
    return { knex, selects };
  };
  const columns = (selects) => selects[0].flat();

  test('a legacy schema (probe false) omits the column instead of failing the planner', async () => {
    const { knex, selects } = mockDb(async () => false);
    await expect(buildPlanForService('svc1', { db: knex })).rejects.toThrow('stop after the visit select');
    expect(columns(selects)).not.toContain('c.billing_mode');
  });

  test('a current schema (probe true) selects the lane column', async () => {
    const { knex, selects } = mockDb(async () => true);
    await expect(buildPlanForService('svc1', { db: knex })).rejects.toThrow('stop after the visit select');
    expect(columns(selects)).toContain('c.billing_mode');
  });

  test.each([
    ['no schema API', null, 'probe unavailable'],
    ['a failing probe', async () => { throw new Error('probe down'); }, 'probe failed: probe down'],
  ])('%s is unknown, not a legacy schema: the plan fails closed before the visit select (codex #4365 r4 P2)', async (_label, hasColumn, message) => {
    const { knex, selects } = mockDb(hasColumn);
    await expect(buildPlanForService('svc1', { db: knex })).rejects.toThrow(message);
    expect(selects).toHaveLength(0);
  });

  test('a caller that already probed (the closeout) passes its result and the planner does not probe again', async () => {
    const probe = jest.fn(async () => false);
    const { knex, selects } = mockDb(probe);
    await expect(buildPlanForService('svc1', { db: knex, billingModeColumnExists: true })).rejects.toThrow('stop after the visit select');
    expect(probe).not.toHaveBeenCalled();
    expect(columns(selects)).toContain('c.billing_mode');
  });
});

test('a failed profile lookup cannot become a St. Augustine plan', async () => {
  const db = (table) => {
    const query = {};
    for (const method of ['leftJoin', 'where', 'select']) query[method] = () => query;
    query.first = () => table === 'scheduled_services as ss'
      ? Promise.resolve({ id: 'test-service', customer_id: 'test-property', scheduled_date: '2026-09-05' })
      : Promise.reject(new Error('Turf profile lookup failed'));
    return query;
  };
  db.schema = { hasColumn: async () => true };
  await expect(buildPlanForService('test-service', { db })).rejects.toThrow('Turf profile lookup failed');
});

test.each(['unknown', 'mixed'])('explicit %s turf never falls back to legacy St. Augustine', (grass_type) => {
  const { selectProtocolVisit } = require('../services/waveguard-plan-engine');
  expect(selectProtocolVisit({ grass_type }, new Date('2026-09-05T12:00:00Z'), 'St. Augustine').trackKey).toBeNull();
});

describe('ordinance jurisdiction for a profile with no county', () => {
  const { getApplicableOrdinances, resolveOrdinanceJurisdiction } = require('../services/fertilizer-jurisdiction');
  const { actualProductBlackoutBlocks } = require('../services/complete-scheduled-service');
  const window = (name, extra) => ({
    jurisdiction_name: name, active: true, restricted_nitrogen: true, restricted_phosphorus: true,
    restricted_start_month: 6, restricted_start_day: 1, restricted_end_month: 9, restricted_end_day: 30, ...extra,
  });
  const ORDINANCE_ROWS = [
    window('Manatee County', { jurisdiction_type: 'county', county: 'Manatee', city: null }),
    window('Sarasota County', { jurisdiction_type: 'county', county: 'Sarasota', city: null }),
    window('Charlotte County', { jurisdiction_type: 'county', county: 'Charlotte', city: null }),
    window('North Port', { jurisdiction_type: 'city', county: 'Sarasota', city: 'North Port', restricted_start_month: 4 }),
  ];
  // Evaluates the knex where/orWhere/whereILike calls the resolvers issue
  // against in-memory rows.
  const rowMatcher = (calls) => (row) => calls.every(([kind, ...args]) => (
    kind === 'where' ? Object.entries(args[0]).every(([k, v]) => row[k] === v)
      : String(row[args[0]] || '').toLowerCase() === String(args[1]).toLowerCase()));
  const ordinanceQuery = () => {
    const groups = [];
    const query = {
      where(arg) {
        if (typeof arg !== 'function') return query;
        arg.call({
          orWhere(fn) {
            const calls = [];
            const sub = { where: (o) => { calls.push(['where', o]); return sub; }, whereILike: (c, v) => { calls.push(['ilike', c, v]); return sub; } };
            fn.call(sub);
            groups.push(rowMatcher(calls));
          },
        });
        return query;
      },
      then: (resolve, reject) => Promise.resolve(ORDINANCE_ROWS.filter((row) => row.active && groups.some((g) => g(row)))).then(resolve, reject),
    };
    return query;
  };
  const knex = () => ordinanceQuery();
  const ordinances = (profile, service) => getApplicableOrdinances(knex, resolveOrdinanceJurisdiction(service, profile));
  const names = async (profile, service) => (await ordinances(profile, service)).map((r) => r.jurisdiction_name).sort();
  const noCounty = { county: null, municipality: null };

  test('no profile county + Parrish ZIP resolves the Manatee window, which restricts N in July', async () => {
    const rows = await ordinances(noCounty, { city: 'Parrish', zip: '34219' });
    expect(rows.map((r) => r.jurisdiction_name)).toEqual(['Manatee County']);
    const july = summarizeOrdinanceStatus({
      date: new Date('2026-07-15T12:00:00'), ordinances: rows,
      candidateItems: [{ product: { name: 'LESCO Chelated Iron Plus', analysis_n: 12, analysis_p: 0 } }],
    });
    expect(july.activeWindows).toHaveLength(1);
    expect(july.blocks.map((b) => b.code)).toEqual(['nitrogen_blackout']);
  });

  test('North Port still resolves its own Apr 1 city row', async () => {
    const rows = await ordinances(noCounty, { city: 'North Port', zip: '34286' });
    const northPort = rows.find((r) => r.jurisdiction_name === 'North Port');
    expect(northPort.restricted_start_month).toBe(4);
    expect(summarizeOrdinanceStatus({
      date: new Date('2026-04-10T12:00:00'), ordinances: rows,
      candidateItems: [{ product: { name: 'N', analysis_n: 12, analysis_p: 0 } }],
    }).blocks.map((b) => b.code)).toEqual(['nitrogen_blackout']);
  });

  test('a profile county still wins over the address', async () => {
    expect(await names({ county: 'Charlotte', municipality: null }, { city: 'Parrish', zip: '34219' }))
      .toEqual(['Charlotte County']);
  });

  test('a stamped address in a different county uses the stamped county, not the profile or customer county', async () => {
    expect(await names(
      { county: 'Manatee', municipality: 'Parrish' },
      { service_address_city: 'Port Charlotte', service_address_zip: '33948', city: 'Parrish', zip: '34219' },
    )).toEqual(['Charlotte County']);
    expect(await names(
      noCounty,
      { service_address_city: 'Venice', service_address_zip: '34285', city: 'Parrish', zip: '34219' },
    )).toEqual(['Sarasota County']);
  });

  test('an unresolvable or straddling ZIP leaves no county window (unchanged)', async () => {
    expect(await names(noCounty, { city: 'Nowhere', zip: '99999' })).toEqual([]);
    expect(await names(noCounty, { city: '', zip: '34228' })).toEqual([]);
  });

  test('a saved county on a shared ZIP belongs only to the matching street', async () => {
    const profile = { county: 'Charlotte', municipality: 'Englewood' };
    const service = {
      city: 'Englewood', zip: '34223', address_line1: '10 Sample Street',
      service_address_city: 'Englewood', service_address_zip: '34223',
    };
    expect(await names(profile, { ...service, service_address_line1: '10 Sample St.' })).toEqual(['Charlotte County']);
    expect(await names(profile, { ...service, service_address_line1: '12 Sample St.' })).toEqual([]);
  });

  test('the completion path derives the same county for actual N/P products', async () => {
    const db = (table) => {
      const query = {};
      query.where = (arg) => { if (typeof arg === 'function') query.fn = arg; return query; };
      query.whereIn = () => query;
      query.select = () => Promise.resolve([{ id: 'p1', name: 'LESCO Chelated Iron Plus', analysis_n: 12, analysis_p: 0 }]);
      query.first = () => Promise.resolve({ customer_id: 'c1', county: null, municipality: null });
      if (table === 'municipality_ordinances') return ordinanceQuery();
      return query;
    };
    const svc = (extra) => ({ customer_id: 'c1', scheduled_date: '2026-07-15', city: 'Parrish', customer_zip: '34219', ...extra });
    const blocks = await actualProductBlackoutBlocks(svc(), [{ productId: 'p1' }], db);
    expect(blocks.map((b) => b.code)).toEqual(['actual_nitrogen_blackout']);
    expect(blocks[0].message).toMatch(/Manatee County/);
    expect(await actualProductBlackoutBlocks(svc({ city: 'Nowhere', customer_zip: '99999' }), [{ productId: 'p1' }], db)).toEqual([]);
  });
});

describe('turf profile completeness (owner 2026-10-31: soil tests run on triggers only)', () => {
  const fullProfile = {
    grass_type: 'st_augustine',
    cultivar: 'Floratam',
    county: 'Manatee',
    lawn_sqft: 5000,
    irrigation_type: 'in_ground',
  };

  test('a profile with no soil test date is complete', () => {
    const summary = summarizeTurfProfileCompleteness({ ...fullProfile, soil_test_date: null });
    expect(summary.status).toBe('complete');
    expect(summary.missing).toEqual([]);
    expect(summary.required.map((field) => field.key)).not.toContain('soil_test_date');
  });

  test('a missing required field is still reported', () => {
    const summary = summarizeTurfProfileCompleteness({ ...fullProfile, cultivar: '' });
    expect(summary.status).toBe('incomplete');
    expect(summary.missing.map((field) => field.key)).toEqual(['cultivar']);
  });
});

describe('loadServiceCalibrations technician scoping', () => {
  const { loadServiceCalibrations } = require('../services/waveguard-plan-engine');
  const stubKnex = (rows) => () => {
    const q = {
      join: () => q,
      where: () => q,
      select: () => q,
      orderBy: () => q,
      then: (res, rej) => Promise.resolve(rows).then(res, rej),
    };
    return q;
  };

  test('system-only assignments keep shared and assigned-technician calibrations, never another technician', async () => {
    const rows = [
      { id: 'cal-shared', equipment_system_id: 'sys-1', technician_id: null, carrier_gal_per_1000: 2 },
      { id: 'cal-a', equipment_system_id: 'sys-1', technician_id: 'tech-a', carrier_gal_per_1000: 1.5 },
      { id: 'cal-b', equipment_system_id: 'sys-1', technician_id: 'tech-b', carrier_gal_per_1000: 3 },
    ];
    const forTechA = await loadServiceCalibrations(
      stubKnex(rows),
      { assigned_equipment_system_id: 'sys-1', assigned_calibration_id: null, technician_id: 'tech-a' },
    );
    expect(forTechA.map((r) => r.id)).toEqual(['cal-shared', 'cal-a']);
    const otherOnly = await loadServiceCalibrations(
      stubKnex([rows[2]]),
      { assigned_equipment_system_id: 'sys-1', assigned_calibration_id: null, technician_id: 'tech-a' },
    );
    expect(otherOnly).toEqual([]);
    const unassignedOtherOnly = await loadServiceCalibrations(
      stubKnex([rows[2]]),
      { assigned_equipment_system_id: null, assigned_calibration_id: null, technician_id: 'tech-a' },
    );
    expect(unassignedOtherOnly).toEqual([]);
  });

  test('selecting a different rig clears the visit calibration pin instead of intersecting rig B with rig A calibration', async () => {
    const whereCalls = [];
    const knex = () => {
      const q = {
        join: () => q,
        where: (...args) => { whereCalls.push(args); return q; },
        select: () => q,
        orderBy: () => q,
        then: (res, rej) => Promise.resolve([{ id: 'cal-b', equipment_system_id: 'rig-b', technician_id: null, carrier_gal_per_1000: 2 }]).then(res, rej),
      };
      return q;
    };
    const out = await loadServiceCalibrations(
      knex,
      { assigned_equipment_system_id: 'rig-a', assigned_calibration_id: 'cal-a', technician_id: 'tech-a' },
      { equipmentSystemId: 'rig-b' },
    );
    expect(out.map((r) => r.id)).toEqual(['cal-b']);
    expect(whereCalls).toContainEqual(['ec.equipment_system_id', 'rig-b']);
    expect(whereCalls).not.toContainEqual(['ec.id', 'cal-a']);
  });

  test('selecting the pinned calibration own rig keeps the calibration pin even when assigned_equipment_system_id is null', async () => {
    const whereCalls = [];
    const knex = (table) => {
      const q = {
        join: () => q,
        where: (...args) => { if (table === 'equipment_calibrations as ec') whereCalls.push(args); return q; },
        select: () => q,
        orderBy: () => q,
        first: () => Promise.resolve({ equipment_system_id: 'rig-a' }),
        then: (res, rej) => Promise.resolve([{ id: 'cal-a', equipment_system_id: 'rig-a', technician_id: null, carrier_gal_per_1000: 1.8 }]).then(res, rej),
      };
      return q;
    };
    const out = await loadServiceCalibrations(
      knex,
      { assigned_equipment_system_id: null, assigned_calibration_id: 'cal-a', technician_id: 'tech-a' },
      { equipmentSystemId: 'rig-a' },
    );
    expect(out.map((r) => r.id)).toEqual(['cal-a']);
    expect(whereCalls).toContainEqual(['ec.id', 'cal-a']);
  });

  test('a caller-selected calibrationId owned by another technician is filtered out unless it matches the visit stored pin', async () => {
    const otherRow = { id: 'cal-other', equipment_system_id: 'rig-b', technician_id: 'tech-b', carrier_gal_per_1000: 2.5 };
    const rejected = await loadServiceCalibrations(
      stubKnex([otherRow]),
      { assigned_equipment_system_id: 'rig-a', assigned_calibration_id: 'cal-pin', technician_id: 'tech-a' },
      { calibrationId: 'cal-other', technicianId: 'tech-a' },
    );
    expect(rejected).toEqual([]);

    const storedPin = await loadServiceCalibrations(
      stubKnex([otherRow]),
      { assigned_equipment_system_id: 'rig-b', assigned_calibration_id: 'cal-other', technician_id: 'tech-a' },
      { calibrationId: 'cal-other', technicianId: 'tech-a' },
    );
    expect(storedPin.map((r) => r.id)).toEqual(['cal-other']);
  });
});
