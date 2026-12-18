// Quali-Pro Strobe Pro SC (EPA 53883-418) approved as Headway Fungicide's (EPA 100-1216) one-jug
// backpack generic substitute + AzProp Select (EPA 89442-41) quarantine (owner 2026-12-18).
const fs = require('fs');
const path = require('path');
const {
  HEADWAY_LIQUID_EPA,
  STROBE_PRO_SC_EPA,
  AZPROP_SELECT_EPA,
  TAKE_ALL_BACKPACK_LEGAL_EPAS,
  AZOXY_PROP_LIQUID_EPAS,
  isTakeAllAzoxyPropProduct,
  isHeadwayLiquidProduct,
  isStrobeProLiquidProduct,
} = require('../config/lawn-fungicide-equivalents');
const caps = require('../config/lawn-v13-count-caps');
const { LABEL_RAIN_RULES, labelRainRuleFor } = require('../config/label-rain-rules');
const { validateRule } = require('../services/service-report/lawn-watering-rule');
const { approvedReportProductFacts } = require('../services/service-report/report-data');
const { evaluateWaveGuardManagerApprovals } = require('../services/waveguard-approval-engine');
const { hasUnnegatedFungicideMention } = require('../services/lawn-prespray-brief');
const { recordLawnProtocolCompletion } = require('../services/lawn-protocol-completion');
const jobCard = require('../services/job-card');
const migration = require('../models/migrations/20261218061500_lawn_headway_strobe_pro_generic');

// Minimal query mock matching waveguard-approval-engine.test.js FakeQuery contract
class FakeQuery {
  constructor(table, data) {
    this.table = table;
    this.data = data;
    this.filters = [];
    this.groupFilters = [];
    this.limitCount = null;
    this.firstOnly = false;
  }

  join() { return this; }
  leftJoin() { return this; }
  orderBy() { return this; }
  select() { return this; }

  where(...args) {
    if (typeof args[0] === 'function') {
      const grouped = {
        where: (column, value) => { this.groupFilters.push({ column, value }); return grouped; },
        orWhere: (column, value) => { this.groupFilters.push({ column, value }); return grouped; },
        orWhereRaw: (_sql, [column, regex]) => { this.groupFilters.push({ column, regex }); return grouped; },
      };
      args[0].call(grouped);
      return this;
    }
    if (typeof args[0] === 'object') {
      Object.entries(args[0]).forEach(([column, value]) => this.filters.push({ column, op: '=', value }));
      return this;
    }
    const [column, opOrValue, maybeValue] = args;
    this.filters.push({ column, op: maybeValue === undefined ? '=' : opOrValue, value: maybeValue === undefined ? opOrValue : maybeValue });
    return this;
  }

  whereRaw(sql, bindings) {
    const op = /=\s*\?\s+OR\b/i.test(sql) ? 'equalOrNull' : (/IS NULL/i.test(sql) ? 'null' : '=');
    this.filters.push({ column: '__treated_property', op, value: Array.isArray(bindings) ? bindings[0] : undefined });
    return this;
  }

  whereNull(column) { this.filters.push({ column, op: 'null' }); return this; }
  whereIn(column, values) { this.filters.push({ column, op: 'in', value: values }); return this; }
  modify(fn) { fn(this); return this; }
  limit(n) { this.limitCount = n; return this; }
  first() { this.firstOnly = true; return this; }
  then(resolve, reject) { return Promise.resolve(this.materialize()).then(resolve, reject); }
  catch(reject) { return Promise.resolve(this.materialize()).catch(reject); }

  materialize() {
    let rows = [];
    if (this.table === 'products_catalog') rows = [...(this.data.productsCatalog || [])];
    else if (this.table.startsWith('service_products')) rows = [...(this.data.priorApplications || [])];
    else if (this.table.startsWith('lawn_protocol_product_actuals')) rows = [...(this.data.actuals || [])];

    const fieldOf = (row, column) => {
      const key = String(column).replace(/^[a-z_]+\./, '');
      if (key === '__treated_property') return row.frozen_property_id ?? row.property_id ?? null;
      return row[key];
    };

    rows = rows.filter((row) => this.filters.every((f) => {
      const v = fieldOf(row, f.column);
      if (f.op === 'null') return v == null;
      if (f.op === 'equalOrNull') return v == null || v === f.value;
      if (f.op === 'in') return Array.isArray(f.value) && f.value.includes(v);
      if (f.op === '<') return v < f.value;
      return v === f.value;
    }));

    if (this.groupFilters.length) {
      rows = rows.filter((row) => this.groupFilters.some((g) => {
        const v = fieldOf(row, g.column);
        if (g.regex) return v != null && new RegExp(g.regex, 'i').test(String(v));
        return v === g.value;
      }));
    }

    if (this.limitCount != null) rows = rows.slice(0, this.limitCount);
    return this.firstOnly ? (rows[0] || null) : rows;
  }
}

const fakeKnex = (data) => (table) => new FakeQuery(table, data);

describe('lawn-fungicide-equivalents: EPA-first liquid vs granular / handheld-blocked matching', () => {
  test('matches Headway Fungicide and Quali-Pro Strobe Pro SC while excluding Headway G, Strobe Pro G, and AzProp Select', () => {
    expect(TAKE_ALL_BACKPACK_LEGAL_EPAS).toEqual([HEADWAY_LIQUID_EPA, STROBE_PRO_SC_EPA]);
    expect(AZOXY_PROP_LIQUID_EPAS).toEqual([HEADWAY_LIQUID_EPA, STROBE_PRO_SC_EPA, AZPROP_SELECT_EPA]);

    const headway = { name: 'Headway Fungicide', epa_reg_number: '100-1216' };
    const strobe = { name: 'Quali-Pro Strobe Pro SC', epa_reg_number: '53883-418' };
    const headwayG = { name: 'Headway G', epa_reg_number: '100-1378' };
    const strobeG = { name: 'Strobe Pro G', epa_reg_number: '53883-440' };
    const azprop = { name: 'AzProp Select Fungicide', epa_reg_number: '89442-41' };

    expect(isTakeAllAzoxyPropProduct(headway)).toBe(true);
    expect(isTakeAllAzoxyPropProduct(strobe)).toBe(true);
    expect(isTakeAllAzoxyPropProduct(headwayG)).toBe(false);
    expect(isTakeAllAzoxyPropProduct(strobeG)).toBe(false);
    expect(isTakeAllAzoxyPropProduct(azprop)).toBe(false);

    expect(isHeadwayLiquidProduct(headway)).toBe(true);
    expect(isHeadwayLiquidProduct(strobe)).toBe(false);
    expect(isHeadwayLiquidProduct({ name: 'Headway G' })).toBe(false);
    expect(isStrobeProLiquidProduct(strobe)).toBe(true);
    expect(isStrobeProLiquidProduct(headway)).toBe(false);
    expect(isStrobeProLiquidProduct({ name: 'Strobe Pro G' })).toBe(false);
  });
});

describe('waveguard-approval-engine: cross-product Take-All rotation & Fast Complete evidence', () => {
  const savedGate = process.env.GATE_LAWN_V13;
  beforeEach(() => { process.env.GATE_LAWN_V13 = 'true'; });
  afterEach(() => { if (savedGate === undefined) delete process.env.GATE_LAWN_V13; else process.env.GATE_LAWN_V13 = savedGate; });

  const STROBE = { id: 'strobe-id', name: 'Quali-Pro Strobe Pro SC', category: 'fungicide', epa_reg_number: '53883-418', frac_group: '3 + 11' };
  const STROBE_G = { id: 'strobe-g-id', name: 'Strobe Pro G', category: 'fungicide', epa_reg_number: '53883-440', frac_group: '3 + 11' };
  const AZPROP = { id: 'azprop-id', name: 'AzProp Select Fungicide', category: 'fungicide', epa_reg_number: '89442-41', frac_group: '3 + 11' };
  const HEADWAY_ID = 'headway-id';
  const GROUPS = {
    'Artavia 2 SC (Azoxy)': '11',
    'Headway Fungicide': '3 + 11',
    'Quali-Pro Strobe Pro SC': '3 + 11',
  };
  const prior = (serviceDate, name = 'Artavia 2 SC (Azoxy)', targets = ['Take-all']) => ({
    customer_id: 'customer-1',
    status: 'completed',
    service_date: serviceDate,
    product_name: name,
    product_category: 'fungicide',
    catalog_group: GROUPS[name],
    frac_group: GROUPS[name],
    targets,
  });
  const repeats = (res) => res.blocks.filter((b) => /^repeat_|rotation_approval$/.test(b.code)).map((b) => b.code);
  const run = (product, priorApplications, input, plan = { protocol: { structured: { products: [] } } }) => evaluateWaveGuardManagerApprovals(
    fakeKnex({ productsCatalog: [product], priorApplications }),
    { customerId: 'customer-1', service: { service_type: 'Lawn Care' }, plan, serviceDate: input.serviceDate || '2026-06-10', products: [input] },
  );

  test('Artavia -> Quali-Pro Strobe Pro SC is exempt at 30 to 45 days with Take-All evidence, blocked at 28 or 29 days', async () => {
    const now = { productId: STROBE.id, serviceDate: '2026-06-10', targets: ['Take-all'] };
    expect(repeats(await run(STROBE, [prior('2026-05-11')], now))).toEqual([]); // 30 days
    expect(repeats(await run(STROBE, [prior('2026-04-26')], now))).toEqual([]); // 45 days
    expect(repeats(await run(STROBE, [prior('2026-05-13')], now))).toEqual(['fungicide_frac_rotation_approval']); // 28 days
    expect(repeats(await run(STROBE, [prior('2026-05-12')], now))).toEqual(['fungicide_frac_rotation_approval']); // 29 days
    expect(repeats(await run(STROBE, [prior('2026-04-25')], now))).toEqual(['fungicide_frac_rotation_approval']); // 46 days
  });

  test('Headway Fungicide -> Quali-Pro Strobe Pro SC (14d or 30d) triggers FRAC 3 and FRAC 11 repeat findings', async () => {
    const now = { productId: STROBE.id, serviceDate: '2026-06-10', targets: ['Take-all'] };
    expect(repeats(await run(STROBE, [prior('2026-05-27', 'Headway Fungicide')], now))).toEqual(['fungicide_frac_rotation_approval', 'fungicide_frac_rotation_approval']);
    expect(repeats(await run(STROBE, [prior('2026-05-11', 'Headway Fungicide')], now))).toEqual(['fungicide_frac_rotation_approval', 'fungicide_frac_rotation_approval']);
    // Third pass in the same 90-day season window (Artavia -> Headway -> Artavia -> Strobe Pro SC)
    // is blocked on BOTH FRAC 3 (Headway) and FRAC 11 (Artavia, no take-all exemption when Headway already ran)
    const multiSeason = [
      prior('2026-05-11', 'Artavia 2 SC (Azoxy)'),
      prior('2026-04-15', 'Headway Fungicide'),
    ];
    expect(repeats(await run(STROBE, multiSeason, now))).toEqual(['fungicide_frac_rotation_approval', 'fungicide_frac_rotation_approval']);

    // Strobe Pro SC -> Artavia -> Artavia is a 3rd seasonal Take-All pass and MUST NOT get the 2-app Artavia exemption
    const ARTAVIA = { id: 'artavia-id', name: 'Artavia 2 SC (Azoxy)', category: 'fungicide', frac_group: '11' };
    const strobeThenArtavia = [
      prior('2026-05-11', 'Artavia 2 SC (Azoxy)'),
      prior('2026-04-15', 'Quali-Pro Strobe Pro SC'),
    ];
    expect(repeats(await run(ARTAVIA, strobeThenArtavia, { productId: ARTAVIA.id, serviceDate: '2026-06-10', targets: ['Take-all'] }))).toEqual(['fungicide_frac_rotation_approval']);

    // Renamed Strobe Pro SC catalog row matched by EPA 53883-418 still blocks 3rd Take-All pass
    const renamedStrobeThenArtavia = [
      prior('2026-05-11', 'Artavia 2 SC (Azoxy)'),
      { ...prior('2026-04-15', 'Quali-Pro Strobe Pro SC'), product_name: 'Strobe Pro SC 1 gal', epa_reg_number: '53883-418' },
    ];
    expect(repeats(await run(ARTAVIA, renamedStrobeThenArtavia, { productId: ARTAVIA.id, serviceDate: '2026-06-10', targets: ['Take-all'] }))).toEqual(['fungicide_frac_rotation_approval']);
  });

  test('Fast Complete empty targets accept staged Headway Take-All row (real operating-layer productName/protocolProductName shape) as evidence for Strobe Pro SC, rejecting compound/non-take-all rows', async () => {
    const takeAllPlan = {
      protocol: {
        structured: {
          products: [{ productId: HEADWAY_ID, productName: 'Headway Fungicide', protocolProductName: 'Headway Fungicide', role: 'fungicide_spot', gates: { trigger: 'mapped_take_all_spring_2' } }],
        },
      },
    };
    const compoundPlan = {
      protocol: {
        structured: {
          products: [{ productId: HEADWAY_ID, productName: 'Headway Fungicide', protocolProductName: 'Headway Fungicide', role: 'fungicide_spot', gates: { trigger: 'mapped_take_all_fall_1_large_patch' } }],
        },
      },
    };
    const noTargets = { productId: STROBE.id, serviceDate: '2026-06-10', targets: [] };
    expect(repeats(await run(STROBE, [prior('2026-05-11')], noTargets, takeAllPlan))).toEqual([]);
    expect(repeats(await run(STROBE, [prior('2026-05-11')], noTargets, compoundPlan))).toEqual(['fungicide_frac_rotation_approval']);
  });

  test('Strobe Pro SC inherits Headway protocol membership (planned or conditional) instead of off_protocol_product, and still flags off_protocol_product when Headway is not on the month card', async () => {
    const plannedHeadway = {
      protocol: {
        base: [{ product: { id: HEADWAY_ID, name: 'Headway Fungicide', epa_reg_number: '100-1216' } }],
        conditional: [],
        structured: { products: [] },
      },
      mixCalculator: { items: [{ product: { id: HEADWAY_ID, name: 'Headway Fungicide', epa_reg_number: '100-1216' } }] },
    };
    const conditionalHeadway = {
      protocol: {
        base: [{ product: { id: 'other-base', name: 'Nutra-TECH' } }],
        conditional: [{ product: { id: HEADWAY_ID, name: 'Headway Fungicide', epa_reg_number: '100-1216' } }],
        structured: { products: [] },
      },
      mixCalculator: { items: [] },
    };
    const noHeadwayPlan = {
      protocol: {
        base: [{ product: { id: 'other-base', name: 'Nutra-TECH' } }],
        conditional: [],
        structured: { products: [] },
      },
      mixCalculator: { items: [] },
    };
    const input = { productId: STROBE.id, serviceDate: '2026-04-14' };
    expect((await run(STROBE, [], input, plannedHeadway)).blocks.map((b) => b.code)).toEqual([]);
    expect((await run(STROBE, [], input, conditionalHeadway)).blocks.map((b) => b.code)).toEqual(['conditional_protocol_product_review']);
    expect((await run(STROBE, [], input, noHeadwayPlan)).blocks.map((b) => b.code)).toEqual(['off_protocol_product']);
  });

  test('Strobe Pro G and handheld-blocked AzProp Select are never Take-All pair exempt', async () => {
    expect(repeats(await run(STROBE_G, [prior('2026-05-11')], { productId: STROBE_G.id, serviceDate: '2026-06-10', targets: ['Take-all'] }))).toEqual(['fungicide_frac_rotation_approval']);
    expect(repeats(await run(AZPROP, [prior('2026-05-11')], { productId: AZPROP.id, serviceDate: '2026-06-10', targets: ['Take-all'] }))).toEqual(['fungicide_frac_rotation_approval']);
  });
});

describe('job-card spray check, watering rule, report facts, and v13 cap config for Strobe Pro SC', () => {
  test('EPA 53883-418 enforces 15 mph label wind caution AND keeps Waves 4-hour lawn spray rain check', () => {
    const strobe = { id: 'strobe-1', name: 'Quali-Pro Strobe Pro SC', category: 'fungicide', formulation: 'liquid', epa_reg_number: '53883-418' };
    expect(labelRainRuleFor(strobe)).toBe(LABEL_RAIN_RULES['53883-418']);
    const NOW = new Date('2026-09-04T18:00:00Z');
    const makeHours = (pops, windMph = 5) => pops.map((rainChance, i) => ({
      startTime: new Date(NOW.getTime() + i * 3600000).toISOString(), temperatureF: 85, windMph, rainChance,
    }));
    const rules = jobCard._test.rainRulesFor([strobe], () => ['Lawn Care Service']);

    // High wind (> 15 mph) triggers label wind caution
    const windy = jobCard.buildSprayCheck({ products: [strobe], hourly: makeHours([0, 0, 0, 0], 18), now: NOW, rainRules: rules }).verdicts[0];
    expect(windy.verdict).toBe('caution');
    expect(windy.reason).toMatch(/18 mph|15 mph/i);

    // Rain within 4 hours triggers Waves lawn spray rain check (because waterIn is intentionally omitted)
    const rainy = jobCard.buildSprayCheck({ products: [strobe], hourly: makeHours([10, 10, 75, 10], 5), now: NOW, rainRules: rules }).verdicts[0];
    expect(rainy.verdict).toBe('caution');
    expect(rainy.source).toBe('Waves rule');
    expect(rainy.reason).toMatch(/75%.*4 h/i);
  });

  test('migration STROBE_PRO_SPEC produces valid watering rule, $0-spend inventory defaults, and approved service-report facts', () => {
    expect(validateRule(migration.STROBE_PRO_WATERING)).toMatchObject({ valid: true, rule: { mode: 'hold', hold_until: 'dry', source: 'owner' } });
    expect(migration.STROBE_PRO_SPEC).toMatchObject({
      epa_reg_number: '53883-418',
      moa_group: 'Group 11 + 3',
      frac_group: '3 + 11',
      auto_reorder_enabled: false,
      inventory_on_hand: null,
      tech_selectable: true,
      approved_for_service_report: true,
      max_annual_per_1000: 23.75,
    });
    const facts = approvedReportProductFacts(migration.STROBE_PRO_SPEC);
    expect(facts).toMatchObject({
      productType: 'pesticide',
      epaRegNumber: '53883-418',
      moaGroup: 'Group 11 + 3',
      irrigationRequired: false,
      wateringRule: expect.objectContaining({ mode: 'hold', hold_until: 'dry' }),
    });
  });

  test('v13 shared annual cap covers Headway, Strobe Pro SC, and AzProp Select at 23.75 fl oz/1k/yr', () => {
    const headwayCap = caps.v13CountCapFor('Headway Fungicide');
    expect(headwayCap).toBe(caps.v13CountCapFor('Quali-Pro Strobe Pro SC'));
    expect(headwayCap.annualAmount).toMatchObject({
      cap: 23.75,
      unit: 'fl oz/1000sf/year',
      fallbackRate: 3.0,
      sharedEpaRegNumbers: AZOXY_PROP_LIQUID_EPAS,
    });
    const synth = caps.syntheticAmountLimit(headwayCap, 'p-strobe');
    expect(synth).toMatchObject({
      match_type: caps.V13_AMOUNT,
      limit_type: 'annual_max_rate',
      limit_value: 23.75,
      severity: 'hard_block',
      history_epa_reg_numbers: AZOXY_PROP_LIQUID_EPAS,
    });
  });
});

describe('lawn-fast-complete: Take-All trouble-area governance includes Quali-Pro Strobe Pro SC beside Headway', () => {
  const P_HEAD = '11111111-1111-4111-8111-111111111111';
  const P_STROBE = '22222222-2222-4222-8222-222222222222';
  const P_AZPROP = '33333333-3333-4333-8333-333333333333';
  const P_STROBE_INACTIVE = '44444444-4444-4444-8444-444444444444';

  afterEach(() => {
    jest.restoreAllMocks();
    jest.resetModules();
  });

  test('troubleTypeIdsFor expands staged Headway Take-All rows to active tech_selectable Strobe Pro SC only', async () => {
    jest.resetModules();
    const planEngine = require('../services/waveguard-plan-engine');
    const featureGates = require('../config/feature-gates');
    const completionDefaults = require('../services/lawn-completion-defaults');
    const recapMod = require('../services/pest-recap');
    jest.spyOn(recapMod, 'resolveEligibility').mockResolvedValue({
      ok: true,
      svc: { id: '55555555-5555-4555-8555-555555555555', customer_id: 'cust-1', status: 'scheduled', scheduled_date: '2026-04-14', service_type: 'Lawn Care' },
      profile: { category: 'lawn_care', serviceKey: 'lawn_care_monthly', billingType: 'recurring', synthesized: false },
    });
    jest.spyOn(completionDefaults, 'lawnCompletionDefaultsEnabled').mockReturnValue(true);
    jest.spyOn(featureGates, 'lawnFastCompleteLive').mockReturnValue(true);
    jest.spyOn(featureGates, 'lawnTreatmentGuideLive').mockReturnValue(true);
    jest.spyOn(featureGates, 'lawnV13Live').mockReturnValue(true);
    jest.spyOn(planEngine, 'buildPlanForService').mockResolvedValue({
      protocol: { structured: { products: [] } },
      completionDefaults: {
        eligible: true,
        items: [],
        addOns: [
          {
            product: { id: P_HEAD, name: 'Headway Fungicide', epa_reg_number: '100-1216', category: 'fungicide' },
            raw: 'Headway Fungicide — mapped take-all areas, second spring application',
            ratePer1000: 3,
            rateUnit: 'fl oz',
          },
        ],
      },
    });
    jest.spyOn(planEngine, 'v13ProtocolRows').mockReturnValue(new Map([
      [P_HEAD, { productId: P_HEAD, productName: 'Headway Fungicide', role: 'fungicide_spot', gates: { trigger: 'mapped_take_all_spring_2' } }],
    ]));

    const catalogRows = [
      { id: P_HEAD, name: 'Headway Fungicide', epa_reg_number: '100-1216', active: true, tech_selectable: true },
      { id: P_STROBE, name: 'Quali-Pro Strobe Pro SC', epa_reg_number: '53883-418', active: true, tech_selectable: true },
      { id: P_STROBE_INACTIVE, name: 'Old Strobe Pro SC', epa_reg_number: '53883-418', active: true, tech_selectable: false },
      { id: P_AZPROP, name: 'AzProp Select Fungicide', epa_reg_number: '89442-41', active: true, tech_selectable: false },
    ];
    const mockKnex = (table) => ({
      where: () => ({ select: async () => (table === 'products_catalog' ? catalogRows : []) }),
      whereIn: () => ({ select: async () => (table === 'products_catalog' ? catalogRows : []) }),
    });

    const { troubleTypeIdsFor, buildLawnTreatmentGuide } = require('../services/lawn-fast-complete');
    const sets = await troubleTypeIdsFor({ id: 'svc-1', customer_id: 'cust-1', scheduled_date: '2026-04-14' }, mockKnex);
    expect([...sets.takeAll].sort()).toEqual([P_HEAD, P_STROBE].sort());
    expect(sets.takeAll.has(P_AZPROP)).toBe(false);
    expect(sets.takeAll.has(P_STROBE_INACTIVE)).toBe(false);

    // Propagates Headway's shared-cap limitWarned / unreadable / placeBlocked onto Strobe Pro SC in buildLawnTreatmentGuide
    const guideMod = require('../services/lawn-treatment-guide');
    const approvalMod = require('../services/waveguard-approval-engine');
    const runsMod = require('../services/lawn-visit-runs');
    const programLine = require('../services/service-report/lawn-program-line');
    jest.spyOn(featureGates, 'lawnTroubleAreasLive').mockReturnValue(true);
    jest.spyOn(programLine, 'isRecurringLawnPlanKey').mockReturnValue(true);
    jest.spyOn(approvalMod, 'successiveLimitsReached').mockResolvedValue({ reached: [], rowsByCategory: new Map(), propertyId: null });
    jest.spyOn(runsMod, 'loadRun').mockResolvedValue(null);
    jest.spyOn(guideMod, 'addOnOffers').mockResolvedValue({
      fungus: null, caterpillars: null, dry_spots: null, blocked: [],
      limitWarned: { [P_HEAD]: 'Headway Fungicide / Quali-Pro Strobe Pro SC: annual limit reached' },
      unreadable: [],
      placeBlocked: { [P_HEAD]: { front: 'Front at 23.75 fl oz/1k/yr cap' } },
      placeTypes: { [P_HEAD]: { front: 'annual_max_rate' } },
    });
    jest.spyOn(guideMod, 'resolveChinch').mockResolvedValue(null);

    const SVC_ID = '55555555-5555-4555-8555-555555555555';
    const AS_ID = '66666666-6666-4666-8666-666666666666';
    const guideKnex = Object.assign((table) => {
      const base = String(table).split(' as ')[0];
      const rows = base === 'products_catalog' ? catalogRows : (base === 'lawn_photos' ? [{ id: 'ph-1', quality_gate_passed: true }] : []);
      const firstRow = () => {
        if (base === 'scheduled_services') return { id: SVC_ID, service_id: 'cat-1', customer_id: 'cust-1', status: 'scheduled', scheduled_date: '2026-04-14', service_type: 'Lawn Care', billing_mode: 'membership' };
        if (base === 'lawn_assessments') return { id: AS_ID, service_id: SVC_ID, customer_id: 'cust-1', confirmed_by_tech: true, composite_scores: {} };
        if (base === 'customers') return { id: 'cust-1', billing_mode: 'membership' };
        if (base === 'services') return { id: 'cat-1', category: 'lawn_care', service_key: 'waveguard_lawn_care', billing_type: 'recurring', is_recurring: true };
        return rows[0] || null;
      };
      const chain = {
        where: () => chain,
        whereRaw: () => chain,
        whereIn: () => chain,
        whereNull: () => chain,
        leftJoin: () => chain,
        join: () => chain,
        orderBy: () => chain,
        limit: () => chain,
        select: () => chain,
        first: async () => firstRow(),
        then: (res, rej) => Promise.resolve(rows).then(res, rej),
        catch: (fn) => Promise.resolve(rows).catch(fn),
      };
      return chain;
    }, { schema: { hasTable: async () => false, hasColumn: async () => false }, raw: (s) => s });
    const guideRes = await buildLawnTreatmentGuide({ serviceId: SVC_ID, assessmentId: AS_ID, knex: guideKnex });
    expect(guideRes).toMatchObject({ ok: true });
    expect(guideRes.takeAllProductIds).toEqual(expect.arrayContaining([P_HEAD, P_STROBE]));
    expect(guideRes.limitWarned[P_STROBE]).toBe(guideRes.limitWarned[P_HEAD]);
    expect(guideRes.placeBlocked[P_STROBE]).toEqual({ front: 'Front at 23.75 fl oz/1k/yr cap' });
  });
});

describe('Codex pre-push P0/P1 guards: tank handheld cap, AzProp quarantine in search/mix, protocol completion substitution, and negated Strobe notes', () => {
  test('job-card mixForProduct caps Strobe Pro SC at 2.4 fl oz in a 4-gal FlowZone (0.60 <= 0.62 fl oz/gal) even on a 2 gal/1k rig, and rejects tech_selectable=false AzProp Select', async () => {
    const strobe = {
      id: 'strobe-id', name: 'Quali-Pro Strobe Pro SC', epa_reg_number: '53883-418', category: 'fungicide',
      formulation: 'liquid', default_rate_per_1000: 3, rate_unit: 'fl oz', tech_selectable: true, active: true,
    };
    const azprop = {
      id: 'azprop-id', name: 'AzProp Select Fungicide', epa_reg_number: '89442-41', category: 'fungicide',
      formulation: 'liquid', default_rate_per_1000: 3, rate_unit: 'fl oz', tech_selectable: false, active: true,
    };
    const visit = {
      customer_id: 'c1', scheduled_date: '2026-04-14', service_type: 'WaveGuard Lawn Care',
      service_category: 'lawn_care', service_key: 'waveguard_lawn_care',
      assigned_equipment_system_id: null, assigned_calibration_id: null,
    };
    const rig2gal = { carrier_gal_per_1000: 2, expires_at: '2026-10-01T00:00:00Z', calibration_status: 'field_verified', tank_capacity_gal: 4, system_name: 'FlowZone' };
    const makeDb = (catalog, rig = rig2gal) => Object.assign((table) => {
      const base = String(table).split(' as ')[0];
      let rows = base === 'products_catalog' ? [...catalog] : (base === 'scheduled_services' ? [visit] : (base === 'equipment_calibrations' ? [rig] : []));
      const chain = {
        join: () => chain,
        leftJoin: () => chain,
        whereIn: () => chain,
        whereNotNull: () => chain,
        select: () => chain,
        orderByRaw: () => chain,
        orderBy: () => chain,
        modify: (fn) => { fn(chain); return chain; },
        where: (...args) => {
          if (typeof args[0] === 'function') {
            const sub = {
              conds: [],
              where(a, b) { sub.conds.push(typeof a === 'object' ? a : { [a]: b }); return sub; },
              orWhereNull(col) { sub.conds.push({ [col]: null }); return sub; },
            };
            args[0].call(sub);
            rows = rows.filter((r) => sub.conds.some((c) => Object.entries(c).every(([k, v]) => (v === null ? r[k] == null : r[k] === v))));
          } else if (typeof args[0] === 'object') {
            rows = rows.filter((r) => Object.entries(args[0]).every(([k, v]) => r[k] === v));
          }
          return chain;
        },
        first: async () => rows[0] ?? null,
        catch: (fn) => Promise.resolve(rows).catch(fn),
        then: (res, rej) => Promise.resolve(rows).then(res, rej),
      };
      return chain;
    }, { raw: (sql) => sql });

    const deps = {
      buildPlan: jest.fn().mockResolvedValue({
        protocol: { base: [], conditional: [], structured: { products: [] } },
        mixCalculator: {
          items: [],
          conditionalOptions: [{
            product: { id: 'headway-id', name: 'Headway Fungicide', epa_reg_number: '100-1216' },
            spot: { ratePer1000: 3, rateUnit: 'fl oz', carrierGalPer1000: 5 },
          }],
        },
      }),
      evaluateApprovals: jest.fn().mockResolvedValue({ blocks: [], warnings: [] }),
      getHourly: jest.fn().mockResolvedValue([]),
    };
    const now = new Date('2026-04-14T14:00:00Z');
    const onPlan = await jobCard.mixForProduct(strobe.id, 4, { serviceId: 'svc-1', dbh: makeDb([strobe, azprop]), deps, now });
    expect(onPlan).toMatchObject({ amount: 2.4, unit: 'fl oz', gallons: 4, coversSqft: 800 });
    expect(onPlan.amount / onPlan.gallons).toBeLessThanOrEqual(0.62);

    // Off-plan search on a 2 gal/1k rig STILL enforces 5 gal/1k minimum carrier -> 2.4 fl oz in 4 gal (never 6.0 fl oz)
    const offPlanDeps = { ...deps, buildPlan: jest.fn().mockResolvedValue({ protocol: { base: [], conditional: [], structured: { products: [] } }, mixCalculator: { items: [], conditionalOptions: [] } }) };
    const offPlan = await jobCard.mixForProduct(strobe.id, 4, { serviceId: 'svc-1', dbh: makeDb([strobe, azprop]), deps: offPlanDeps, now });
    expect(offPlan).toMatchObject({ amount: 2.4, unit: 'fl oz', gallons: 4, coversSqft: 800 });

    // Even if a staged/planned spot row carries a 2 gal/1k carrier, Strobe Pro SC enforces >= 5 gal/1k (never 6.0 fl oz / 1.5 fl oz/gal)
    const lowCarrierPlanDeps = {
      ...deps,
      buildPlan: jest.fn().mockResolvedValue({
        protocol: { base: [], conditional: [], structured: { products: [] } },
        mixCalculator: {
          items: [],
          conditionalOptions: [{
            product: { id: 'headway-id', name: 'Headway Fungicide', epa_reg_number: '100-1216' },
            spot: { ratePer1000: 3, rateUnit: 'fl oz', carrierGalPer1000: 2 },
          }],
        },
      }),
    };
    const lowCarrier = await jobCard.mixForProduct(strobe.id, 4, { serviceId: 'svc-1', dbh: makeDb([strobe, azprop]), deps: lowCarrierPlanDeps, now });
    expect(lowCarrier).toMatchObject({ amount: 2.4, unit: 'fl oz', gallons: 4, coversSqft: 800 });
    expect(lowCarrier.amount / lowCarrier.gallons).toBeLessThanOrEqual(0.62);

    // Higher-volume rig (6 gal/1k calibrated) keeps its 6 gal/1k carrier (3.0 fl oz in 6 gal = 1,000 sq ft, never 3.6 fl oz)
    const rig6gal = { carrier_gal_per_1000: 6, expires_at: '2026-10-01T00:00:00Z', calibration_status: 'field_verified', tank_capacity_gal: 6, system_name: 'HighVol' };
    const highVol = await jobCard.mixForProduct(strobe.id, 6, { serviceId: 'svc-1', dbh: makeDb([strobe], rig6gal), deps: offPlanDeps, now });
    expect(highVol).toMatchObject({ amount: 3, unit: 'fl oz', gallons: 6, coversSqft: 1000 });
    expect(highVol.amount / highVol.gallons).toBeLessThanOrEqual(0.62);

    // Quarantined AzProp Select (tech_selectable=false) is rejected by mixForProduct
    const blockedAz = await jobCard.mixForProduct(azprop.id, 4, { serviceId: 'svc-1', dbh: makeDb([strobe, azprop]), deps, now });
    expect(blockedAz).toBeNull();
  });

  test('server/data/pricing.csv includes Quali-Pro Strobe Pro SC SiteOne 1 gal member quote ($265.75)', () => {
    const csv = fs.readFileSync(path.join(__dirname, '../data/pricing.csv'), 'utf8');
    expect(csv).toMatch(/^Quali-Pro Strobe Pro SC,Azoxystrobin \+ Propiconazole,Lawn Care,Fungicide,.*,SiteOne,1 gal,.*,\$265\.75,/m);
  });

  test('lawn-protocol-completion maps applied Strobe Pro SC onto staged Headway row while retaining Strobe Pro SC product_id', async () => {
    const insertedActuals = [];
    const trx = (table) => {
      const chain = {
        where: () => chain,
        whereRaw: () => chain,
        whereIn: () => chain,
        leftJoin: () => chain,
        orderBy: () => chain,
        select: async () => (table.startsWith('lawn_protocol_products')
          ? [{ id: 'lpp-headway', product_id: 'headway-id', product_name: 'Headway Fungicide', catalog_product_name: 'Headway Fungicide', role: 'fungicide_spot', default_in_plan: false, rate_per_1000: 3, rate_unit: 'fl oz' }]
          : []),
        first: async () => (table === 'lawn_protocols' ? { id: 'lp-1' } : (table === 'lawn_protocol_windows' ? { id: 'lpw-1' } : null)),
        del: async () => 1,
        insert: (row) => {
          if (table === 'lawn_protocol_product_actuals') {
            insertedActuals.push(row);
            return Promise.resolve([row]);
          }
          return {
            onConflict: () => ({ merge: () => ({ returning: async () => [{ id: 'comp-1', ...row }] }) }),
          };
        },
      };
      return chain;
    };
    const plan = {
      protocol: {
        structured: {
          protocolKey: 'st_augustine_swfl_v13',
          version: 'v13',
          window: { key: 'apr_v13_spreader_feeding', title: 'April', requiredTasks: [] },
          products: [{ productId: 'headway-id', productName: 'Headway Fungicide', defaultInPlan: false }],
        },
      },
      mixCalculator: { items: [] },
    };
    await recordLawnProtocolCompletion(trx, {
      service: { id: 'svc-1', customer_id: 'cust-1', property_id: 'prop-1' },
      serviceRecord: { id: 'sr-1', customer_id: 'cust-1', scheduled_service_id: 'svc-1' },
      plan,
      serviceProducts: [{ id: 'sp-1', product_id: 'strobe-id', product_name: 'Quali-Pro Strobe Pro SC', application_rate: 3, rate_unit: 'fl oz' }],
      serviceDate: '2026-04-14',
    });
    expect(insertedActuals).toHaveLength(1);
    expect(insertedActuals[0]).toMatchObject({
      service_product_id: 'sp-1',
      protocol_product_id: 'lpp-headway',
      product_id: 'strobe-id',
      status: 'substituted_applied',
    });
  });

  test('lawn-prespray-brief ignores negated Strobe Pro SC notes while still catching positive unlogged mentions', () => {
    expect(hasUnnegatedFungicideMention('Skipped Strobe Pro SC today')).toBe(false);
    expect(hasUnnegatedFungicideMention('Strobe Pro SC not applied, turf clean')).toBe(false);
    expect(hasUnnegatedFungicideMention('Held Strobe Pro SC due to wind')).toBe(false);
    expect(hasUnnegatedFungicideMention('Applied Strobe Pro SC to front take-all spot')).toBe(true);
  });
});
