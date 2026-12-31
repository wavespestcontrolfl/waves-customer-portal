/**
 * Client/server lawn-pricing parity.
 *
 * The customer-facing calculator and tech preview run the client engine
 * (client/src/lib/estimateEngine.js) entirely client-side, while the saved/
 * billed price is the server-authoritative recompute (Decision #2, PR #1328).
 * This test pins the client cost floor to the server's so the two never drift —
 * the divergences it guards (and that the parity fix closed) are:
 *   1. material size-scaling clamp [0.6,2.5]  (client used to clamp; server doesn't)
 *   2. complexity-minutes (heavy shrubs / moderate-complex landscape / large driveway)
 *   3. callback reserve (poor maintenance / high pest pressure)
 */
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');
const { priceLawnCare } = require('../services/pricing-engine');
// lawnComplexityMinutes is shared (@waves/lawn-cost-floor) — require it directly
// rather than extracting it from the client bundle.
const { lawnComplexityMinutes } = require('@waves/lawn-cost-floor');

const clientEstimatorPath = path.resolve(__dirname, '../../client/src/lib/estimateEngine.js');

// The client engine is ESM and imports @waves/lawn-cost-floor, so it can't be
// eval'd raw. Bundle it to CJS with esbuild (resolving the shared-module import),
// appending an export for the internal calcLawnFloorPrice the test exercises.
function loadClientEstimator(patch = (code) => code) {
  const base = fs.readFileSync(clientEstimatorPath, 'utf8');
  const out = esbuild.buildSync({
    stdin: {
      contents: `${base}\nexport { calcLawnFloorPrice };\n`,
      resolveDir: path.dirname(clientEstimatorPath),
      sourcefile: 'estimateEngine.js',
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'node',
    write: false,
    logLevel: 'silent',
  });
  const module = { exports: {} };
   
  new Function('module', 'exports', 'require', patch(out.outputFiles[0].text))(module, module.exports, require);
  return module.exports;
}

const client = loadClientEstimator();

function roundedFloorFromRaw(rawAnnual, visits) {
  const pa = Math.ceil(rawAnnual / visits);
  const ann = pa * visits;
  return { pa, ann, mo: Math.round(ann / 12 * 100) / 100 };
}

// Server's selected-tier price for a given turf/track/freq (+ optional
// property). Engine defaults apply — cost-floor selection is disarmed
// (owner ruling 2026-07-17), so both sides price off the market table and
// parity holds on the disarmed behavior. The floor-MATH parity block below
// still exercises calcLawnFloorPrice against the server's reporting floor.
function serverTier(sf, track, visits, { property = {} } = {}) {
  const result = priceLawnCare(
    { turfSf: sf, ...property },
    // includeHiddenTiers: parity covers the 6x column too — hidden for new
    // sales (owner directive 2026-09-24), still priced as the bracket anchor.
    { track, lawnFreq: visits, includeHiddenTiers: true },
  );
  const tier = result.tiers.find((t) => t.freq === visits);
  if (!tier) throw new Error(`no server tier for visits=${visits}`);
  return { pa: tier.perApp, ann: tier.annual, mo: tier.monthly };
}

// Server's raw cost-floor calculation for a tier. The client calcLawnFloorPrice()
// intentionally returns the floor-only value, while selected customer pricing may
// use the market table when market is above the 45% floor.
function serverFloor(sf, track, visits, { property = {} } = {}) {
  const result = priceLawnCare(
    { turfSf: sf, ...property },
    { track, lawnFreq: visits, useLawnCostFloor: true, includeHiddenTiers: true },
  );
  const tier = result.tiers.find((t) => t.freq === visits);
  if (!tier) throw new Error(`no server tier for visits=${visits}`);
  return roundedFloorFromRaw(tier.costFloorAnnual, visits);
}

const TRACKS = ['st_augustine', 'bermuda', 'zoysia', 'bahia'];
const SQFT = [2500, 3000, 4250, 6000, 8000, 12000, 18000, 22000]; // 2500/18000/22000 are outside the old clamp
const VISITS = [6, 9, 12];

describe('client/server lawn parity — base grid (clamp removal)', () => {
  const cases = [];
  for (const track of TRACKS) for (const sf of SQFT) for (const v of VISITS) cases.push([`${track}/${sf}/${v}`, track, sf, v]);

  it.each(cases)('%s', (_label, track, sf, v) => {
    const c = client.calcLawnFloorPrice(sf, track, v);
    const s = serverFloor(sf, track, v);
    expect({ pa: c.pa, ann: c.ann, mo: c.mo }).toEqual(s);
  });

  it('the removed clamp actually mattered: 2500 sqft no longer floors material at 0.6×', () => {
    // 2500/4500 = 0.556 — under the old 0.6 clamp, so client used to over-price here.
    const c = client.calcLawnFloorPrice(2500, 'st_augustine', 9);
    const s = serverFloor(2500, 'st_augustine', 9);
    expect(c.pa).toBe(s.pa);
  });
});

describe('client/server lawn parity — complexity minutes', () => {
  const combos = [
    { landscapeComplexity: 'MODERATE', shrubDensity: 'LIGHT', hasLargeDriveway: false },
    { landscapeComplexity: 'COMPLEX', shrubDensity: 'LIGHT', hasLargeDriveway: false },
    { landscapeComplexity: 'SIMPLE', shrubDensity: 'HEAVY', hasLargeDriveway: false },
    { landscapeComplexity: 'COMPLEX', shrubDensity: 'HEAVY', hasLargeDriveway: true },
  ];
  it.each(combos.map((c) => [JSON.stringify(c), c]))('%s', (_l, combo) => {
    const minutes = lawnComplexityMinutes(combo);
    const c = client.calcLawnFloorPrice(4250, 'st_augustine', 9, { complexityMinutes: minutes });
    const s = serverFloor(4250, 'st_augustine', 9, {
      property: {
        landscapeComplexity: combo.landscapeComplexity,
        shrubDensity: combo.shrubDensity,
        features: { largeDriveway: combo.hasLargeDriveway },
      },
    });
    expect({ pa: c.pa, ann: c.ann, mo: c.mo }).toEqual(s);
  });
});

describe('client/server lawn parity — callback reserve (maintenance / pressure)', () => {
  function reserveFor(maintenance, pressure) {
    return 2 +
      (['POOR', 'DEFERRED'].includes(maintenance) ? 5 : 0) +
      (['HIGH', 'SEVERE', 'VERY_HIGH'].includes(pressure) ? 5 : 0);
  }
  const combos = [
    { maintenanceCondition: 'POOR', overallPestPressure: 'NONE' },
    { maintenanceCondition: 'GOOD', overallPestPressure: 'HIGH' },
    { maintenanceCondition: 'DEFERRED', overallPestPressure: 'SEVERE' },
  ];
  it.each(combos.map((c) => [JSON.stringify(c), c]))('%s', (_l, combo) => {
    const reserve = reserveFor(combo.maintenanceCondition, combo.overallPestPressure);
    const c = client.calcLawnFloorPrice(4250, 'st_augustine', 9, { callbackReservePerVisit: reserve });
    const s = serverFloor(4250, 'st_augustine', 9, { property: combo });
    expect({ pa: c.pa, ann: c.ann, mo: c.mo }).toEqual(s);
  });
});

describe('client/server lawn parity — reported cost', () => {
  it.each([6, 9, 12].flatMap((visits) => [2500, 4250, 12000].map((sf) => [sf, visits])))('%i sqft at %i visits', (sf, visits) => {
    const { costs } = client.calcLawnFloorPrice(sf, 'st_augustine', visits, { callbackReservePerVisit: 12, complexityMinutes: 15 });
    const tier = priceLawnCare({ turfSf: sf }, { track: 'st_augustine', includeHiddenTiers: true }).tiers.find((t) => t.visits === visits);
    expect(costs.total).toBe(tier.costFloorDetails.reportedCost.annualCost);
  });
});

describe('client/server lawn parity — full calculateEstimate integration', () => {
  function clientLawnTier(inputs, visits) {
    const est = client.calculateEstimate(inputs);
    expect(est.error).toBeUndefined();
    const tier = est.results.lawn.find((t) => t.v === visits);
    expect(tier).toBeDefined();
    return { pa: tier.pa, ann: tier.ann, mo: tier.mo };
  }

  it('baseline (no complexity) 8000 sqft matches server', () => {
    const c = clientLawnTier({
      homeSqFt: 2000, stories: 1, lotSqFt: 12000, propertyType: 'single_family',
      measuredTurfSf: 8000, svcLawn: true, lawnFreq: 9, grassType: 'st_augustine',
      urgency: 'NONE', isAfterHours: false, isRecurringCustomer: false,
    }, 9);
    expect(c).toEqual(serverTier(8000, 'st_augustine', 9));
  });

  it('complexity flows end-to-end: HEAVY shrubs + COMPLEX + driveway at 2500 sqft matches server', () => {
    const c = clientLawnTier({
      homeSqFt: 2000, stories: 1, lotSqFt: 10000, propertyType: 'single_family',
      measuredTurfSf: 2500, svcLawn: true, lawnFreq: 9, grassType: 'st_augustine',
      shrubDensity: 'HEAVY', landscapeComplexity: 'COMPLEX', hasLargeDriveway: true,
      urgency: 'NONE', isAfterHours: false, isRecurringCustomer: false,
    }, 9);
    const s = serverTier(2500, 'st_augustine', 9, {
      property: { shrubDensity: 'HEAVY', landscapeComplexity: 'COMPLEX', features: { largeDriveway: true } },
    });
    expect(c).toEqual(s);
  });
});

describe('client/server lawn parity — $55 net minimum per visit after discount', () => {
  const { generateEstimate } = require('../services/pricing-engine');

  it('caps Platinum WaveGuard discount on a small lawn at $55/visit ($495/yr) matching the server', () => {
    const baseInputs = {
      homeSqFt: 2000, stories: 1, lotSqFt: 8000, propertyType: 'single_family',
      measuredTurfSf: 2500, grassType: 'st_augustine',
      svcPest: true, svcMosquito: true, svcTs: true,
      urgency: 'NONE', isAfterHours: false, isRecurringCustomer: false,
    };
    const withoutLawn = client.calculateEstimate(baseInputs);
    const withLawn = client.calculateEstimate({ ...baseInputs, svcLawn: true, lawnFreq: 9 });
    const server = generateEstimate({
      property: {
        homeSqFt: 2000, stories: 1, lotSqFt: 8000, propertyType: 'single_family',
        grassType: 'st_augustine',
      },
      measuredTurfSf: 2500,
      services: {
        lawn: { lawnFreq: 9, track: 'st_augustine' },
        pest: true,
        mosquito: true,
        treeShrub: true,
      },
    });
    const serverLawn = server.lineItems.find((li) => li.service === 'lawn_care');
    expect(serverLawn.annualAfterDiscount).toBe(495);
    const lawnList = withLawn.results.lawn.find((t) => t.v === 9).ann;
    expect(lawnList).toBe(504);
    expect(serverLawn.annualBeforeDiscount).toBe(lawnList);
    // Platinum unlocks 20% across 4 services, moving non-lawn from 15% (Gold) to 20% (Platinum);
    // lawn itself gives back the rest so it holds the $495 ($55/visit) net floor (saving $9 instead of $100.80).
    const extraNonLawnDiscount = Math.round(withoutLawn.recurring.annualBeforeDiscount * 0.05 * 100) / 100;
    const expectedTotalSavings = Math.round((withoutLawn.recurring.savings + extraNonLawnDiscount + (lawnList - 495)) * 100) / 100;
    expect(withLawn.recurring.savings).toBe(expectedTotalSavings);
  });

  it('syncs minimumPerVisitAfterDiscount via applyServerLawnPricingConfig and caps manual discount headroom', () => {
    client.applyServerLawnPricingConfig({ minimumPerVisitAfterDiscount: 75 });
    const lifted = client.calculateEstimate({
      homeSqFt: 2000, stories: 1, lotSqFt: 8000, propertyType: 'single_family',
      measuredTurfSf: 2500, svcLawn: true, lawnFreq: 9, grassType: 'st_augustine',
    });
    const tier9 = lifted.results.lawn.find((t) => t.v === 9);
    expect(tier9.ann).toBe(675);
    expect(tier9.minimumAfterDiscountApplied).toBe(true);

    client.applyServerLawnPricingConfig({});
    const discounted = client.calculateEstimate({
      homeSqFt: 2000, stories: 1, lotSqFt: 8000, propertyType: 'single_family',
      measuredTurfSf: 2500, svcLawn: true, lawnFreq: 9, grassType: 'st_augustine',
      manualDiscount: { type: 'FIXED', value: 200 },
    });
    expect(discounted.recurring.annualAfterDiscount).toBe(495);
    expect(discounted.manualDiscount.capped).toBe(true);
  });
});

describe('the reported cost never reaches a price on the client', () => {
  it.each(['9: 1, 12: 1', '9: 900, 12: 900'])('with the reported figures at %s every price is the same', (figures) => {
    const moved = loadClientEstimator((code) => {
      const patched = code.replace('9: 14.45, 12: 16.02', figures);
      expect(patched).not.toBe(code);
      return patched;
    });
    for (const armed of [false, true]) {
      for (const engine of [client, moved]) engine.applyServerLawnPricingConfig({ useLawnCostFloor: armed });
      for (const track of TRACKS) for (const measuredTurfSf of [1500, 8545, 22000]) for (const manualDiscount of [undefined, { type: 'PERCENT', value: 30 }]) {
        const quote = (engine) => engine.calculateEstimate({
          homeSqFt: 2000, stories: 1, lotSqFt: 30000, propertyType: 'single_family', measuredTurfSf, grassType: track, svcLawn: true, svcPest: true, lawnFreq: 9, manualDiscount,
        });
        const prices = (est) => ({
          tiers: est.results.lawn.map((t) => [t.v, t.pa, t.ann, t.mo, t.costFloorAnnual]),
          annual: est.recurring.annualAfterDiscount, before: est.recurring.annualBeforeDiscount, savings: est.recurring.savings,
        });
        const [now, other] = [quote(client), quote(moved)];
        expect(prices(other)).toEqual(prices(now));
        expect(JSON.stringify(other)).not.toBe(JSON.stringify(now)); // the reported cost did move
      }
    }
    client.applyServerLawnPricingConfig({});
  });
});
