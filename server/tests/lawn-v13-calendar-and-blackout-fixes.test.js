/**
 * PR 1 guard tests: v13 calendar & blackout bug fixes (owner 2026-12-07):
 *   1. Mid-May 44-0-0 OPTI120 bridge (1.0 lb N) for both 9x Round 4 and 12x May.
 *   2. Zero N in Nov & Dec (Nutra-TECH 6 fl oz hose); Feb 0.5 lb N (9x R3 0.75).
 *   3. Two Group 3 pre-emergents/yr only (drop Jan Stonewall 4FL & Jun Dimension 2EW).
 *   4. Summer Nutra-TECH at label 6 fl oz (max 9), drop K-Acetate, allow North Port summer micros.
 */
const v13 = require('../config/lawn-protocol-v13.json');
const engine = require('../services/waveguard-plan-engine');
const { visitForCadence, LAWN_V13_VERSION } = require('../services/lawn-program');
const { ROUND_STEPS, roundOf, LAWN_ROUNDS_9 } = require('../services/lawn-rounds');
const { visualSections } = require('../services/lawn-outline-visual');
const { V13_TROUBLE_PRODUCT_SWAPS } = require('../config/lawn-v13-trouble-product-swaps');
const migration = require('../models/migrations/20261208120000_lawn_v13_calendar_and_blackout_fixes');

const TRACKS = Object.keys(v13);
const { NT, STW4, DIM2, F24, POLY44, TET, K20, DEC1022, BLACKOUT } = migration.NAMES;

describe('v13 calendar & blackout fixes (owner 2026-12-07)', () => {
  test.each(TRACKS)('%s: annual N is 2.98 lb N/1k on 12x and 3.21 on 9x (round 2 at Dimension\'s label rate, owner 2026-12-28) with 0.0 lb N in Nov/Dec', (track) => {
    const visits = v13[track].visits;
    const byMonth = Object.fromEntries(visits.map((v) => [v.month, v]));
    const n12 = visits.reduce((sum, v) => sum + (engine.parseVisitNutrientTargets(visitForCadence(v, 12).visit.notes).targetNPer1000 || 0), 0);
    expect(Number(n12.toFixed(2))).toBe(2.98);
    expect(engine.parseVisitNutrientTargets(byMonth.Feb.notes).targetNPer1000).toBe(0.5);
    expect(engine.parseVisitNutrientTargets(byMonth.Apr.notes).targetNPer1000).toBe(0.75);
    expect(engine.parseVisitNutrientTargets(byMonth.May.notes).targetNPer1000).toBe(1.0);
    expect(engine.parseVisitNutrientTargets(byMonth.Oct.notes).targetNPer1000).toBe(0.73);
    for (const zero of ['Jan', 'Mar', 'Jun', 'Jul', 'Aug', 'Sep', 'Nov', 'Dec']) {
      expect(engine.parseVisitNutrientTargets(byMonth[zero].notes).targetNPer1000).toBe(0);
    }
    const MONTHS = [null, 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const n9 = Object.values(ROUND_STEPS).reduce((sum, step) => {
      const base = byMonth[MONTHS[step.month]];
      const resolved = step.variant === 'cadence9' ? base.cadenceVariants['9']
        : step.variant === 'rounds' ? base.roundVariants[LAWN_ROUNDS_9] : base;
      return sum + (engine.parseVisitNutrientTargets(resolved.notes).targetNPer1000 || 0);
    }, 0);
    expect(Number(n9.toFixed(2))).toBe(3.21);
  });

  test.each(TRACKS)('%s: exactly 2 Group 3 pre-emergents/yr (no Jan Stonewall 4FL, no Jun Dimension 2EW)', (track) => {
    const visits = v13[track].visits;
    const byMonth = Object.fromEntries(visits.map((v) => [v.month, v]));
    expect(byMonth.Jan.primary).toBe(`${NT} — 6 fl oz per 1,000 sq ft, hose`);
    expect(byMonth.Jan.primary).not.toMatch(/Stonewall/i);
    expect(byMonth.Jun.primary).toBe(`${NT} — 6 fl oz per 1,000 sq ft, hose`);
    expect(byMonth.Jun.primary).not.toMatch(/Dimension/i);
    expect(byMonth.Mar.primary).toContain(DIM2);
    expect(byMonth.Oct.primary).toContain('LESCO Stonewall 0.37% 18-0-10');
    expect(byMonth.Apr.cadenceVariants['9'].primary).toContain('LESCO Dimension 0.21% 18-0-10');
  });

  test.each(TRACKS)('%s: Nutra-TECH is 6 fl oz across Jan/Mar/Jun/Aug/Sep/Nov/Dec, K-Acetate and Dec potash are gone', (track) => {
    const visits = v13[track].visits;
    const byMonth = Object.fromEntries(visits.map((v) => [v.month, v]));
    for (const m of ['Jan', 'Jun', 'Aug', 'Sep', 'Nov', 'Dec']) {
      expect(byMonth[m].primary).toBe(`${NT} — 6 fl oz per 1,000 sq ft, hose`);
    }
    expect(byMonth.Mar.primary).toContain(`${NT} — 6 fl oz per 1,000 sq ft`);
    const blob = JSON.stringify(v13[track]);
    expect(blob).not.toContain(K20);
    expect(blob).not.toContain(DEC1022);
    expect(blob).not.toContain(BLACKOUT);
    expect(blob).not.toMatch(/12 fl oz per 1,000|16 fl oz per 1,000/);
    expect(V13_TROUBLE_PRODUCT_SWAPS).toEqual([]);
  });

  test('Round 4 blackout & North Port guards: exact reason, exact hold wording, never conflated', () => {
    const r4May = { round: 4, stepMonth: 5, realMonth: 5, roundStep: { round: 4 } };
    const r4Jun = { round: 4, stepMonth: 5, realMonth: 6, roundStep: { round: 4 } };
    const r3Apr = { round: 3, stepMonth: 2, realMonth: 4, roundStep: { round: 3 } };

    // Sarasota Round 4: May 31 allowed; June 1-2 held with summer blackout (NOT North Port wording!)
    expect(engine.roundsNitrogenHoldReason(r4May, 'Sarasota')).toBeNull();
    expect(engine.roundsNitrogenHold(r4May, 'Sarasota')).toBe(false);
    expect(engine.roundsNitrogenHoldReason(r4Jun, 'Sarasota')).toBe('summer_blackout_rounds_nitrogen');
    expect(engine.roundsNitrogenHold(r4Jun, 'Sarasota')).toBe(true);
    // Calendar confirms June 1-2 actually falls in Round 4!
    expect(roundOf('2027-06-01').round).toBe(4);
    expect(roundOf('2027-06-02').round).toBe(4);

    // North Port Round 3 (April) and Round 4 (May/June) both held with round-specific reason
    expect(engine.roundsNitrogenHoldReason(r3Apr, 'North Port')).toBe('north_port_rounds_nitrogen');
    expect(engine.roundsNitrogenHoldReason(r4May, 'North Port')).toBe('north_port_rounds_4_nitrogen');
    expect(engine.roundsNitrogenHoldReason(r4Jun, 'North Port')).toBe('north_port_rounds_4_nitrogen');

    const bag = { id: 'p44', name: POLY44, analysis_n: 44, analysis_p: 0, analysis_k: 0, formulation: 'granular', rate_unit: 'lb' };
    const rows = new Map([['p44', { productId: 'p44', productName: POLY44, applicationMode: 'broadcast', rateUnit: 'lb_n', gates: { targetN: '1.0 lb N/1000', northPortBlocked: true, blackoutSensitive: true } }]]);

    const baseItem = { role: 'base', product: bag };
    const junLine = engine.v13LineState(bag, rows, new Map(), { monthNumber: 5, municipality: 'Sarasota', holdRoundsNitrogen: 'summer_blackout_rounds_nitrogen' }, baseItem);
    expect(junLine).toMatchObject({ state: 'held', roundsNitrogen: 'summer_blackout_rounds_nitrogen' });
    const junItem = { product: bag, selectionReason: 'summer_blackout_rounds_nitrogen', ...engine.v13ItemFields(junLine, { municipality: 'Sarasota' }, bag) };
    expect(junItem.unavailable.reason).toMatch(/June 1 to September 30/);
    expect(junItem.unavailable.reason).not.toMatch(/North Port/i);
    const junWarnings = engine.v13HoldWarnings([junItem]);
    expect(junWarnings).toHaveLength(1);
    expect(junWarnings[0].code).toBe('lawn_rounds_summer_blackout_nitrogen');
    expect(junWarnings[0].message).toMatch(/June 1 to September 30/);
    expect(junWarnings[0].message).not.toMatch(/North Port/i);

    const np4Line = engine.v13LineState(bag, rows, new Map(), { monthNumber: 5, municipality: 'North Port', holdRoundsNitrogen: 'north_port_rounds_4_nitrogen' }, baseItem);
    expect(np4Line).toMatchObject({ state: 'held', roundsNitrogen: 'north_port_rounds_4_nitrogen' });
    const np4Item = { product: bag, selectionReason: 'north_port_rounds_4_nitrogen', ...engine.v13ItemFields(np4Line, { municipality: 'North Port' }, bag) };
    expect(np4Item.unavailable.reason).toMatch(/round-4/);
    expect(np4Item.unavailable.reason).not.toMatch(/round-3/);
    expect(engine.v13HoldWarnings([np4Item])[0].code).toBe('lawn_rounds_north_port_nitrogen');
  });

  test('May dry granular 44-0-0 + liquid Tetrino does NOT trigger applyAlone block; liquid Tetrino + Arena DOES block', () => {
    const f44 = { id: 'p44', name: POLY44, formulation: 'granular', rate_unit: 'lb' };
    const tet = { id: 'ptet', name: TET, formulation: 'liquid', rate_unit: 'fl oz' };
    const arena = { id: 'parena', name: 'Arena 50 WDG', formulation: 'WDG', rate_unit: 'oz' };
    const rowById = {
      p44: { productId: 'p44', productName: POLY44, applicationMode: 'broadcast', rateUnit: 'lb_n', gates: { targetN: '1.0 lb N/1000' } },
      ptet: { productId: 'ptet', productName: TET, applicationMode: 'broadcast', rateUnit: 'fl oz', gates: { applyAlone: true, minDistanceFromWaterFt: 25 } },
      parena: { productId: 'parena', productName: 'Arena 50 WDG', applicationMode: 'spot', rateUnit: 'oz', gates: {} },
    };
    const rowOf = (item) => rowById[item.product.id];

    const dryPlusLiquid = [
      { selected: true, product: f44, raw: `${POLY44} — 2.27 lb per 1,000 sq ft (1.0 lb N), spreader` },
      { selected: true, product: tet, raw: `${TET} — 0.367 fl oz per 1,000 sq ft` },
    ];
    expect(engine.v13SelectionBlocks(dryPlusLiquid, rowOf, { monthNumber: 5 })).toEqual([]);

    const liquidPlusSpray = [
      { selected: true, product: tet, raw: `${TET} — 0.367 fl oz per 1,000 sq ft` },
      { selected: true, product: arena, raw: 'Arena 50 WDG — 0.147 oz per 1,000 sq ft' },
    ];
    const blocks = engine.v13SelectionBlocks(liquidPlusSpray, rowOf, { monthNumber: 5 });
    expect(blocks).toHaveLength(1);
    expect(blocks[0].code).toBe('lawn_v13_apply_alone');
  });

  test('North Port visual outline omits 44-0-0 and holds Round 4 nitrogen, while Sarasota keeps 44-0-0', () => {
    const MONTHS = [null, 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const kit = {
      makeSection: (key, title, body, bullets, visual) => ({ key, title, body, bullets, visual }),
      protocolVisitForMonth: (trackKey, month) => v13[trackKey].visits.find((v) => v.month === MONTHS[month]),
      monthSteps: (visit) => ({ main: [visit.primary] }),
      protocolLines: (text) => String(text || '').split('\n').filter(Boolean),
      notProgramLine: /^$/,
      outlineCategory: () => null,
      stepLabels: {},
      wateringOrderTile: () => null,
      detailCopy: { wateringTitle: '', wateringBody: '', mowingTiles: [], mowingTitle: '', mowingBody: '', problemTiles: [], problemsTitle: '', problemsBody: '' },
      productsSection: (list) => ({ key: 'products', list }),
    };
    const productList = [
      { name: POLY44, category: 'fertilizer', role: 'Slow-release feeding', plain: 'Feeds slowly' },
      { name: F24, category: 'fertilizer', role: 'Spring feeding', plain: 'Feeds in spring' },
      { name: NT, category: 'micronutrient', role: 'Micronutrients', plain: 'Keeps color' },
    ];
    const parts = { typicalVisit: null, notIncluded: null, monthList: () => ({ visual: { months: [] } }) };
    const npSections = visualSections({ plan: 'rounds', trackKey: 'st_augustine', jurisdictionRule: { jurisdiction_id: 'north_port_fl', blackout_start_month: 4 }, productList, now: new Date('2027-05-01T12:00:00Z'), kit, parts });
    expect(JSON.stringify(npSections.find((s) => s.key === 'products'))).not.toContain('44-0-0');
    expect(npSections.find((s) => s.key === 'rounds').visual.rounds.find((r) => r.n === 4).why).toMatch(/North Port/i);

    const sarSections = visualSections({ plan: 'rounds', trackKey: 'st_augustine', jurisdictionRule: { jurisdiction_id: 'sarasota_county_fl', blackout_start_month: 6 }, productList, now: new Date('2027-05-01T12:00:00Z'), kit, parts });
    expect(JSON.stringify(sarSections.find((s) => s.key === 'products'))).toContain('44-0-0');
  });

  test('migration 20261208120000: synthetic up, idempotence, referenced rollback skip, and clean down preserving admin catalog edits', async () => {
    const state = {
      products_catalog: [
        { id: 'c-nt', name: NT, default_rate_per_1000: 12, max_label_rate_per_1000: 16 },
        { id: 'c-f24', name: F24 },
        { id: 'c-44', name: POLY44 },
      ],
      product_aliases: [],
      lawn_protocols: [{ id: 'p-1', protocol_key: 'swfl_st_augustine_10_10', version: LAWN_V13_VERSION }],
      lawn_protocol_windows: [
        { id: 'w-jan', lawn_protocol_id: 'p-1', window_key: 'jan_v13_pre_m_hose', goal: 'old', production_mode: 'main_reel_plus_spot_backpack', default_carrier_gal_per_1000: 1 },
        { id: 'w-feb', lawn_protocol_id: 'p-1', window_key: 'feb_v13_spreader_green_up', goal: 'feb', production_mode: 'spreader_plus_spot_backpack', default_carrier_gal_per_1000: null },
        { id: 'w-apr', lawn_protocol_id: 'p-1', window_key: 'apr_v13_spreader_feeding', goal: 'apr', production_mode: 'spreader_plus_spot_backpack', default_carrier_gal_per_1000: null },
        { id: 'w-may', lawn_protocol_id: 'p-1', window_key: 'may_v13_tetrino_hose', goal: 'old', production_mode: 'main_reel_plus_spot_backpack', default_carrier_gal_per_1000: 1 },
        { id: 'w-jun', lawn_protocol_id: 'p-1', window_key: 'jun_v13_hose_blackout', goal: 'old', production_mode: 'main_reel_plus_spot_backpack', default_carrier_gal_per_1000: 1 },
        { id: 'w-aug', lawn_protocol_id: 'p-1', window_key: 'aug_v13_hose_blackout', goal: 'old', production_mode: 'main_reel_plus_spot_backpack', default_carrier_gal_per_1000: 1 },
        { id: 'w-sep', lawn_protocol_id: 'p-1', window_key: 'sep_v13_hose_blackout', goal: 'old', production_mode: 'main_reel_plus_spot_backpack', default_carrier_gal_per_1000: 1 },
        { id: 'w-nov', lawn_protocol_id: 'p-1', window_key: 'nov_v13_spreader_feeding', goal: 'old', production_mode: 'spreader_plus_spot_backpack', default_carrier_gal_per_1000: null },
        { id: 'w-dec', lawn_protocol_id: 'p-1', window_key: 'dec_v13_spreader_feeding', goal: 'old', production_mode: 'spreader_plus_spot_backpack', default_carrier_gal_per_1000: null },
      ],
      lawn_protocol_products: [
        { id: 'r-jan-stw', lawn_protocol_window_id: 'w-jan', product_name: STW4, default_in_plan: true, gates: {} },
        { id: 'r-feb-24', lawn_protocol_window_id: 'w-feb', product_name: F24, default_in_plan: true, gates: { targetN: '0.75 lb N/1000', roundsTargetN: '1.0 lb N/1000' } },
        { id: 'r-apr-44', lawn_protocol_window_id: 'w-apr', product_id: 'c-44', product_name: POLY44, default_in_plan: true, gates: { targetN: '1.0 lb N/1000', planVisitsPerYear: 12 } },
        { id: 'r-may-tet', lawn_protocol_window_id: 'w-may', product_name: TET, default_in_plan: true, gates: { applyAlone: true } },
        { id: 'r-jun-nt', lawn_protocol_window_id: 'w-jun', product_name: NT, rate_per_1000: 12, default_in_plan: true, gates: { paleTurfRate: 16, northPortProductWindow: true } },
        { id: 'r-jun-dim', lawn_protocol_window_id: 'w-jun', product_name: DIM2, default_in_plan: true, gates: {} },
        { id: 'r-aug-nt', lawn_protocol_window_id: 'w-aug', product_name: NT, rate_per_1000: 12, default_in_plan: true, gates: { northPortProductWindow: true } },
        { id: 'r-aug-k', lawn_protocol_window_id: 'w-aug', product_name: K20, default_in_plan: true, gates: {} },
        { id: 'r-sep-nt', lawn_protocol_window_id: 'w-sep', product_name: NT, rate_per_1000: 12, default_in_plan: true, gates: { paleTurfRate: 16, northPortProductWindow: true } },
        { id: 'r-sep-k', lawn_protocol_window_id: 'w-sep', product_name: K20, default_in_plan: true, gates: {} },
        { id: 'r-nov-24', lawn_protocol_window_id: 'w-nov', product_name: F24, default_in_plan: true, gates: { targetN: '0.75 lb N/1000' } },
        { id: 'r-dec-10', lawn_protocol_window_id: 'w-dec', product_name: DEC1022, default_in_plan: true, gates: { targetN: '0.45 lb N/1000' } },
        { id: 'r-dec-bo', lawn_protocol_window_id: 'w-dec', product_name: BLACKOUT, default_in_plan: false, gates: { targetK: '0.99 lb K2O/1000' } },
      ],
      lawn_protocol_audit_log: [],
      scheduled_services: [],
      lawn_protocol_service_completions: [],
    };
    let seq = 1;
    const match = (row, cond) => Object.entries(cond).every(([k, v]) => row[k] === v);
    const makeQuery = (table) => {
      let groups = [[]];
      const rows = () => state[table].filter((r) => groups.some((g) => g.every((f) => match(r, f))));
      const q = {
        where: (cond) => { groups[groups.length - 1].push(cond); return q; },
        orWhere: (cond) => { groups.push([cond]); return q; },
        forUpdate: () => q,
        select: () => ({ forUpdate: () => Promise.resolve(rows().map((r) => ({ ...r }))), then: (res, rej) => Promise.resolve(rows().map((r) => ({ ...r }))).then(res, rej) }),
        first: () => Promise.resolve(rows()[0] ? { ...rows()[0] } : undefined),
        update: (patch) => {
          for (const r of rows()) {
            for (const [k, v] of Object.entries(patch)) {
              if (k === 'updated_at') continue;
              r[k] = typeof v === 'string' && (k === 'gates' || k.endsWith('_snapshot')) ? JSON.parse(v) : v;
            }
          }
          return Promise.resolve(rows().length);
        },
        insert: (rec) => {
          const item = { id: `ins-${seq++}`, ...rec };
          for (const k of ['gates', 'before_snapshot', 'after_snapshot', 'metadata', 'annual_counter', 'mixing', 'report_copy']) {
            if (typeof item[k] === 'string') item[k] = JSON.parse(item[k]);
          }
          state[table].push(item);
          return { returning: () => Promise.resolve([{ id: item.id }]), then: (res) => res([item.id]) };
        },
        del: () => {
          const toDrop = new Set(rows());
          state[table] = state[table].filter((r) => !toDrop.has(r));
          return Promise.resolve(toDrop.size);
        },
      };
      return q;
    };
    const knex = Object.assign((t) => makeQuery(t), {
      schema: { hasTable: (t) => Promise.resolve(t in state) },
      fn: { now: () => 'NOW' },
    });

    await migration.up(knex);
    expect(state.products_catalog[0]).toMatchObject({ default_rate_per_1000: 6, max_label_rate_per_1000: 9 });
    expect(state.lawn_protocol_products.find((r) => r.id === 'r-apr-44')).toMatchObject({ product_name: F24, product_id: 'c-f24', gates: { targetN: '0.75 lb N/1000', planVisitsPerYear: 12 } });
    expect(state.lawn_protocol_products.find((r) => r.id === 'r-feb-24').gates).toEqual({ targetN: '0.5 lb N/1000', roundsTargetN: '0.75 lb N/1000' });
    expect(state.lawn_protocol_products.find((r) => r.id === 'r-may-tet').default_in_plan).toBe(false);
    expect(state.lawn_protocol_products.find((r) => r.lawn_protocol_window_id === 'w-may' && r.product_name === POLY44)).toMatchObject({ product_id: 'c-44', default_in_plan: true, rate_unit: 'lb_n' });
    expect(state.lawn_protocol_products.find((r) => r.id === 'r-jun-nt')).toMatchObject({ rate_per_1000: 6, gates: {} });
    expect(state.lawn_protocol_products.filter((r) => r.gates.retired === true)).toHaveLength(7);
    expect(state.lawn_protocol_products.filter((r) => ['w-nov', 'w-dec'].includes(r.lawn_protocol_window_id) && r.product_name === NT)).toHaveLength(2);
    expect(state.lawn_protocol_audit_log).toHaveLength(2);

    // Second up is a no-op
    const snap = JSON.stringify(state);
    await migration.up(knex);
    expect(JSON.stringify(state)).toBe(snap);

    // Referenced v13 skips rollback cleanly (real anyV13ProtocolReferenced query)
    state.scheduled_services.push({ id: 'svc-1', lawn_protocol_key: 'swfl_st_augustine_10_10', lawn_protocol_version: LAWN_V13_VERSION });
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await migration.down(knex);
      expect(JSON.stringify(state.lawn_protocol_products)).toBe(JSON.stringify(JSON.parse(snap).lawn_protocol_products));
      expect(state.products_catalog[0]).toMatchObject({ default_rate_per_1000: 6, max_label_rate_per_1000: 9 });
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('rollback skipped'));
    } finally {
      state.scheduled_services.length = 0;
      logSpy.mockRestore();
    }

    // Unreferenced down restores protocol rows while preserving a post-migration admin edit on catalog max
    state.products_catalog[0].max_label_rate_per_1000 = 8;
    await migration.down(knex);
    expect(state.products_catalog[0]).toMatchObject({ default_rate_per_1000: 12, max_label_rate_per_1000: 8 });
    expect(state.lawn_protocol_products.find((r) => r.id === 'r-apr-44').product_name).toBe(POLY44);
    expect(state.lawn_protocol_products.find((r) => r.id === 'r-jun-nt')).toMatchObject({ rate_per_1000: 12, gates: { paleTurfRate: 16, northPortProductWindow: true } });
    expect(state.lawn_protocol_products.some((r) => r.lawn_protocol_window_id === 'w-may' && r.product_name === POLY44)).toBe(false);
    expect(state.lawn_protocol_audit_log).toEqual([]);
  });
});
