// GATE_LAWN_DEC_LARGE_PATCH_K & lawn-v13-trouble-product-swaps: the December 10-0-22 -> Black Out 0-0-24 swap is
// retired (owner 2026-12-07: December is 0.0 lb N Nutra-TECH 6 fl oz on all lawns), while swapOnlyRule continues
// hiding historical Black Out 0-0-24 rows when the gate is off and the gate reader stays intact.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const mockLoadActive = jest.fn();
jest.mock('../services/lawn-trouble-areas', () => ({
  propertyOf: jest.fn(async (knex, svc) => svc?.property_id || null),
  loadActive: (...args) => mockLoadActive(...args),
  loadActiveLargePatch: (...args) => mockLoadActive(...args),
}));

const featureGates = require('../config/feature-gates');
const { V13_TROUBLE_PRODUCT_SWAPS, PRODUCT_SWAP_NOTE_KEY, DEC_FROM, DEC_K_PRODUCT, SWAP_KEY, swapRecipeProblems, swapOnlyRule } = require('../config/lawn-v13-trouble-product-swaps');
const engine = require('../services/waveguard-plan-engine');
const v13 = require('../config/lawn-protocol-v13.json');
const { validateRule } = require('../services/service-report/lawn-watering-rule');
const { approvedReportProductFacts } = require('../services/service-report/report-data');
const migration = require('../models/migrations/20261023121000_lawn_v13_dec_large_patch_potassium_v2');

const GATES = ['GATE_LAWN_V13', 'GATE_LAWN_SPOT_RULES', 'GATE_LAWN_TREATMENT_GUIDE', 'GATE_LAWN_TROUBLE_AREAS', 'GATE_LAWN_SPOT_TARGET', 'GATE_LAWN_DEC_LARGE_PATCH_K'];
const saved = Object.fromEntries(GATES.map((name) => [name, process.env[name]]));
const allOn = () => { for (const name of GATES) process.env[name] = 'true'; };
beforeEach(() => { jest.clearAllMocks(); allOn(); mockLoadActive.mockResolvedValue([{ id: 'a', type: 'fungus' }]); });
afterEach(() => { for (const name of GATES) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; } });

const service = { id: 'svc-1', property_id: '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d' };
const TRACKS = Object.keys(v13);
const decOf = (track) => v13[track].visits.find((visit) => visit.month === 'Dec');

describe('lawnDecLargePatchKLive', () => {
  test.each([[undefined, false], ['', false], ['1', false], ['TRUE', false], ['false', false], ['true', true]])('the variable %j gives %s, read at call time', (value, expected) => {
    if (value === undefined) delete process.env.GATE_LAWN_DEC_LARGE_PATCH_K; else process.env.GATE_LAWN_DEC_LARGE_PATCH_K = value;
    expect(featureGates.lawnDecLargePatchKLive()).toBe(expected);
  });

  test.each(GATES.slice(0, -1))('is off when %s is off (fail closed: the rule reads the mapped areas)', (name) => {
    delete process.env[name];
    expect(featureGates.lawnDecLargePatchKLive()).toBe(false);
  });
});

describe('retired December swap rule and zero-N December recipe', () => {
  test('V13_TROUBLE_PRODUCT_SWAPS is empty and frozen; swapOnlyRule still identifies historical 0-0-24 rows', () => {
    expect(V13_TROUBLE_PRODUCT_SWAPS).toEqual([]);
    expect(Object.isFrozen(V13_TROUBLE_PRODUCT_SWAPS)).toBe(true);
    expect(PRODUCT_SWAP_NOTE_KEY).toBe('activeLargePatchPotassium');
    expect(migration.NEW_NAME).toBe(DEC_K_PRODUCT);
    expect(migration.FROM_NAME).toBe(DEC_FROM);
    expect(swapOnlyRule({ productName: DEC_K_PRODUCT, defaultInPlan: false })).toMatchObject({ gate: 'lawnDecLargePatchKLive', to: DEC_K_PRODUCT });
    expect(swapOnlyRule({ productName: DEC_K_PRODUCT, defaultInPlan: true })).toBeNull();
  });

  test('every track: December is zero-nitrogen Nutra-TECH 6 fl oz with no 10-0-22, no Black Out 0-0-24, and no swaps block', () => {
    for (const track of TRACKS) {
      const dec = decOf(track);
      expect(dec.primary).toBe('LESCO Nutra-TECH T&O Micronutrient Package — 6 fl oz per 1,000 sq ft, hose');
      expect(engine.parseVisitNutrientTargets(dec.notes)).toEqual({ targetNPer1000: 0, targetKPer1000: null });
      expect(dec.swaps).toBeUndefined();
      expect(JSON.stringify(dec)).not.toContain('Black Out');
      expect(JSON.stringify(dec)).not.toContain('10-0-22');
    }
    expect(swapRecipeProblems()).toEqual([]);
  });

  test('drift is caught if 10-0-22 or swaps.largePatchPotassium is reintroduced to December', () => {
    const withSwap = JSON.parse(JSON.stringify(v13));
    withSwap.bermuda.visits[11].swaps = { [SWAP_KEY]: { gate: 'GATE_LAWN_DEC_LARGE_PATCH_K' } };
    expect(swapRecipeProblems(withSwap).join('\n')).toMatch(/bermuda: December still carries superseded swaps/);

    const with1022 = JSON.parse(JSON.stringify(v13));
    with1022.zoysia.visits[11].primary = `${DEC_FROM} — 4.5 lb per 1,000 sq ft, spreader`;
    expect(swapRecipeProblems(with1022).join('\n')).toMatch(/zoysia: December primary still lists LESCO 10-0-22/);
  });

  test('visitNutrientTargets on December performs zero trouble-area reads and returns 0 lb N with no productSwap', async () => {
    for (const track of TRACKS) {
      const found = await engine.visitNutrientTargets({}, service, { visit: decOf(track), month: 'Dec', v13Active: true });
      expect(found).toEqual({ visit: decOf(track), targets: { targetNPer1000: 0, targetKPer1000: null }, nitrogenCut: null });
      expect(found.visit).toBe(decOf(track));
    }
    expect(mockLoadActive).not.toHaveBeenCalled();
  });

  test('historical Black Out 0-0-24 catalog/watering metadata stays valid for historical reports', () => {
    const checked = validateRule(migration.WATERING_RULE);
    expect(checked.errors).toEqual([]);
    expect(checked.rule).toMatchObject({ mode: 'water_in', water_in_inches: 0.25, water_in_by_hours: 24, source: 'owner' });
    const facts = approvedReportProductFacts({ ...migration.CATALOG, post_application_watering: migration.WATERING_RULE });
    expect(facts).toMatchObject({ productType: 'fertilizer', name: DEC_K_PRODUCT, epaRegNumber: null });
  });
});
