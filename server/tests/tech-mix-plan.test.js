const http = require('http');
const express = require('express');
const protocols = require('../config/protocols.json');
const mixPlan = require('../services/tech-mix-plan');

jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    req.technicianId = req.headers['x-test-tech-id'] || 'tech-uuid-1';
    req.adminUser = { id: req.technicianId, role: 'technician' };
    next();
  },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (_req, res) => res.status(403).json({ error: 'Admin only' }),
}));

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/product-mix-rules', () => ({
  checkMix: jest.fn(),
}));

const db = require('../models/db');
const mixRules = require('../services/product-mix-rules');
const techMixPlanRouter = require('../routes/tech-mix-plan');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/tech/mix-plan', techMixPlanRouter);
  return app;
}

async function reqJson(app, method, urlPath, body) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('PR 1: protocols.json specialty gaps', () => {
  test('palm_injection visit 4 has Arbor-OTC mixRates with EPA 74578-7 and <77°F storage limit', () => {
    const v4 = protocols.palm_injection.visits.find((v) => v.visit === 4);
    expect(Array.isArray(v4.mixRates)).toBe(true);
    expect(v4.mixRates[0]).toMatchObject({
      product: 'Arborjet Arbor OTC Fungicide 5 oz',
      epa: '74578-7',
    });
    expect(v4.mixRates[0].dose).toContain('3¼ tsp');
    expect(v4.mixRates[0].limit).toContain('77°F');
  });

  test('termite has pre-work FDACS-13692 safety_rules and consistent 110-gal 0.8 fl oz/gal rate on visit 3 mixRates', () => {
    expect(Array.isArray(protocols.termite.safety_rules)).toBe(true);
    expect(protocols.termite.safety_rules.length).toBeGreaterThanOrEqual(4);
    expect(protocols.termite.safety_rules[0]).toContain('FDACS-13692');
    expect(protocols.termite.safety_rules[0]).toContain('before work begins');
    const v3 = protocols.termite.visits.find((v) => v.visit === 3);
    expect(v3.mixRates).toHaveLength(2);
    for (const row of v3.mixRates) {
      expect(row.sprayVolume).toContain('100 gal tank: 78 fl oz (label table)');
      expect(row.sprayVolume).toContain('110 gal rig at 0.8 fl oz/gal: 88 fl oz');
    }
  });
});

describe('tech-mix-plan pure calculators', () => {
  test('active rigs list only real chemical sprayers and mixing order puts solubles before oils', () => {
    const names = mixPlan.ACTIVE_CHEMICAL_RIGS.map((r) => r.name.toLowerCase()).join(' ');
    expect(names).toContain('110-gal');
    expect(names).toContain('flowzone');
    expect(names).toContain('b&g');
    for (const size of ['50-gal', '65-gal']) expect(names).not.toContain(size);
    expect(names).not.toContain('pro-trade');

    const solIdx = mixPlan.WALES_MIX_STEPS.findIndex((s) => s.code === 'S');
    const oilIdx = mixPlan.WALES_MIX_STEPS.findIndex((s) => s.code === 'E');
    expect(solIdx).toBeLessThan(oilIdx);
    expect(mixPlan.TREE_SHRUB_MIXING_ORDER.length).toBeGreaterThan(0);
  });

  test('calculatePartialTopOff doses only fresh water added and warns on 110-gal <10 gal floor', () => {
    const res = mixPlan.calculatePartialTopOff({
      currentGal: 8,
      targetGal: 58,
      ratePer1000: 1.5,
      carrierGalPer1000: 2.0,
      rateUnit: 'fl oz',
      tankCapacityGal: 110,
    });
    expect(res.waterToAddGal).toBe(50);
    expect(res.deficitGal).toBe(50);
    expect(res.productToAdd).toBe(37.5);
    expect(res.oldMixHotter).toBe(false);
    expect(res.warnings.some((w) => w.includes('10-gal'))).toBe(true);
  });

  test('calculatePartialTopOff adds 0 product when 40 gal at 1.5x already holds full 60-gal target dose', () => {
    const res = mixPlan.calculatePartialTopOff({
      currentGal: 40,
      targetGal: 60,
      ratePer1000: 1.0,
      carrierGalPer1000: 2.0,
      oldConcentrationFactor: 1.5,
    });
    expect(res.deficitGal).toBe(0);
    expect(res.productToAdd).toBe(0);
    expect(res.oldMixHotter).toBe(true);
    expect(res.warnings.some((w) => w.includes('0 product'))).toBe(true);
  });

  test('calculateLawnSpreader computes whole 50-lb bags and returns LESCO #12 tested for 10-0-22', () => {
    const res = mixPlan.calculateLawnSpreader({
      totalSqft: 30000,
      productName: 'LESCO 10-0-22',
      rateLbPer1000: 4.5,
    });
    expect(res.totalLb).toBe(135);
    expect(res.wholeBags).toBe(3);
    expect(res.spreader.setting).toBe(12);
    expect(res.spreader.basis).toBe('tested');
  });

  test('calculatePalmCanopy rounds down to one decimal and supports summer 0-0-16', () => {
    const c12 = mixPlan.calculatePalmCanopy({ canopyWidthFt: 12 });
    expect(c12.amountLb).toBe(1.3);
    expect(c12.product).toBeNull();

    const summer = mixPlan.calculatePalmCanopy({ canopyWidthFt: 15, season: 'summer' });
    expect(summer.amountLb).toBe(2.1);
    expect(summer.product).toContain('0-0-16');
  });

  test('calculateBedGranular computes 13-0-13, 8-0-12 cap, and Snapshot 2.5 TG range', () => {
    expect(mixPlan.calculateBedGranular({ bedSqft: 400, productKey: '13-0-13' }).amountLb).toBe(3);
    expect(mixPlan.calculateBedGranular({ bedSqft: 400, productKey: '8-0-12' }).amountLb).toBe(5);
    const snap = mixPlan.calculateBedGranular({ bedSqft: 2000, productKey: 'snapshot_2_5tg' });
    expect(snap.amountLb).toBe(4.6);
    expect(snap.amountLbMax).toBe(9.2);
  });

  test('calculateSoilDrench enforces Merit 2F 0.1-0.2 cap and Zylam height-only rule', () => {
    const merit = mixPlan.calculateSoilDrench({ productKey: 'merit_2f', treeDbhIn: 10 });
    expect(merit.amount).toBe(1);
    expect(merit.amountMax).toBe(2);

    const meritBig = mixPlan.calculateSoilDrench({ productKey: 'merit_2f', treeDbhIn: 16 });
    expect(meritBig.warnings[0]).toContain('15 in DBH');

    const zylamDbh = mixPlan.calculateSoilDrench({ productKey: 'zylam', treeDbhIn: 8 });
    expect(zylamDbh.error).toContain('never by trunk diameter');

    const zylamHeight = mixPlan.calculateSoilDrench({ productKey: 'zylam', shrubHeightFt: 5 });
    expect(zylamHeight.amount).toBe(0.9);
    expect(zylamHeight.amountMax).toBe(2);

    const seq = mixPlan.calculateSoilDrench({ productKey: 'sequestar', bedSqft: 250 });
    expect(seq.amount).toBe(5);
  });

  test.each([
    ['a 4 ft shrub', { shrubHeightFt: 4 }, 12, 24, [5, 10]],
    ['a 10 in palm', { treeDbhIn: 10 }, 30, 120, [12.5, 50]],
    ['a 23 in trunk', { treeDbhIn: 23 }, 69, 276, [28.8, 115]],
    ['a 24 in trunk', { treeDbhIn: 24 }, 144, 288, [60, 120]],
  ])('Safari is grams, with level teaspoons: %s', (_, plant, amount, amountMax, teaspoons) => {
    expect(mixPlan.calculateSoilDrench({ productKey: 'safari', ...plant })).toMatchObject({ amount, amountMax, unit: 'g', teaspoons });
  });

  test('Safari says when the lowest dose is over the yearly limit for the beds', () => {
    const warnings = (bedSqft) => mixPlan.calculateSoilDrench({ productKey: 'safari', treeDbhIn: 10, bedSqft }).warnings.join(' ');
    expect(warnings(1000)).toMatch(/^Do not apply: .* allows 28\.1 g a year on these beds/);
    expect(warnings(2000)).toMatch(/^The label allows 56\.2 g a year/);
    expect(warnings(0)).toMatch(/^Check the bed area/);
    expect(mixPlan.calculateSoilDrench({ productKey: 'safari' }).error).toMatch(/trunk diameter/);
  });
});

describe('/api/tech/mix-plan routes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('GET /api/tech/mix-plan uses customer_turf_profiles.lawn_sqft, flags unmeasured lawns, and separates Tank #2', async () => {
    const chain = {
      leftJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      whereNotNull: jest.fn().mockReturnThis(),
      whereNotIn: jest.fn().mockReturnThis(),
      whereRaw: jest.fn().mockReturnThis(),
      orderByRaw: jest.fn().mockReturnThis(),
      select: jest.fn().mockResolvedValue([
        { id: 'v1', service_type: 'Every-6-Weeks Lawn Care', status: 'scheduled', turf_lawn_sqft: 8000, city: 'North Port' },
        { id: 'v2', service_type: 'Every-6-Weeks Lawn Care', status: 'scheduled', turf_lawn_sqft: null, city: 'Venice' },
        { id: 'v3', service_type: 'Quarterly Pest', status: 'scheduled', turf_lawn_sqft: null, city: 'Venice' },
      ]),
    };
    db.mockReturnValue(chain);
    mixRules.checkMix.mockResolvedValue({ overall: 'caution', pairs: [{ verdict: 'caution' }] });

    const res = await reqJson(buildApp(), 'GET', '/api/tech/mix-plan?date=2026-11-28&productIds=p1,p2');
    expect(res.status).toBe(200);
    expect(res.body.stopCount).toBe(3);
    expect(res.body.totalLawnSqft).toBe(8000);
    expect(res.body.missingLawnSqftStops).toBe(1);
    expect(res.body.estimatedRigLoads.tank_110_1.gallons).toBe(16);
    expect(res.body.estimatedRigLoads.tank_110_2.gallons).toBeNull();
    expect(res.body.routeWarnings.some((w) => w.includes('North Port'))).toBe(true);
    expect(res.body.routeWarnings.some((w) => w.includes('no recorded turf sq ft'))).toBe(true);
    expect(res.body.mixSafety.overall).toBe('caution');
  });

  test('GET /api/tech/mix-plan rejects impossible calendar dates like 2026-02-30', async () => {
    const res1 = await reqJson(buildApp(), 'GET', '/api/tech/mix-plan?date=not-a-date');
    expect(res1.status).toBe(400);
    const res2 = await reqJson(buildApp(), 'GET', '/api/tech/mix-plan?date=2026-02-30');
    expect(res2.status).toBe(400);
  });

  test('GET /api/tech/mix-plan/sds-index returns active chemicals incl. supplies/fuel, missingSdsCount, and two-vehicle eye-flush wording', async () => {
    const chain = {
      where: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      select: jest.fn().mockResolvedValue([
        { id: 'p1', name: 'CrossCheck Plus', category: 'insecticide', active_ingredient: 'Bifenthrin', epa_reg_number: '279-3206', signal_word: 'CAUTION', sds_url: '/labels/crosscheck-sds.pdf', label_url: null },
        { id: 'p2', name: 'TruFuel 50:1 Pre-Mixed Fuel + Oil (2-cycle)', category: 'supplies', active_ingredient: null, epa_reg_number: null, signal_word: 'DANGER', sds_url: null, label_url: null },
      ]),
    };
    db.mockReturnValue(chain);

    const res = await reqJson(buildApp(), 'GET', '/api/tech/mix-plan/sds-index');
    expect(res.status).toBe(200);
    expect(res.body.count).toBe(2);
    expect(res.body.missingSdsCount).toBe(1);
    expect(res.body.products[0].hasLocalSds).toBe(true);
    expect(res.body.products[1]).toMatchObject({ name: 'TruFuel 50:1 Pre-Mixed Fuel + Oil (2-cycle)', category: 'supplies', sdsUrl: null });
    expect(res.body.emergency.poisonControl).toBe('1-800-222-1222');
    expect(res.body.emergency.nationalResponseCenter).toBe('1-800-424-8802');
    expect(res.body.emergency.wavesOffice).toBe('(941) 297-5749');
    expect(res.body.emergency.eyeFlushSource).toMatch(/fresh-water tank or nearest hose spigot/i);
    expect(res.body.emergency.eyeFlushSource).not.toMatch(/eyewash|(?:50|65)-gal/i);
  });

  test('the safety index leaves out a hidden product nobody has, and keeps one with a safety sheet or stock', async () => {
    const hidden = { category: 'insecticide', tech_selectable: false, sds_url: null, inventory_on_hand: null };
    const rows = [{ ...hidden, id: 'none', name: 'Never bought' }, { ...hidden, id: 'sheet', name: 'Has a sheet', sds_url: '/labels/a.pdf' }, { ...hidden, id: 'stock', name: 'In the shop', inventory_on_hand: '2.0' }];
    db.mockReturnValue({ where: jest.fn().mockReturnThis(), orderBy: jest.fn().mockReturnThis(), select: jest.fn().mockResolvedValue(rows) });
    const res = await reqJson(buildApp(), 'GET', '/api/tech/mix-plan/sds-index');
    expect(res.body.products.map(({ id }) => id)).toEqual(['sheet', 'stock']);
  });

  test('GET /api/tech/mix-plan/sds-index resolves Adam emergency cell strictly from server env', async () => {
    const prevAdam = process.env.ADAM_PHONE;
    const prevOwner = process.env.OWNER_PHONE;
    const chain = {
      where: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      select: jest.fn().mockResolvedValue([]),
    };
    db.mockReturnValue(chain);
    try {
      delete process.env.ADAM_PHONE;
      delete process.env.OWNER_PHONE;
      const unsetRes = await reqJson(buildApp(), 'GET', '/api/tech/mix-plan/sds-index');
      expect(unsetRes.status).toBe(200);
      expect(unsetRes.body.emergency.fieldLeadPhone).toBeNull();
      expect(unsetRes.body.emergency.fieldLeadTel).toBeNull();

      process.env.ADAM_PHONE = '+19415550199';
      const setRes = await reqJson(buildApp(), 'GET', '/api/tech/mix-plan/sds-index');
      expect(setRes.status).toBe(200);
      expect(setRes.body.emergency.fieldLeadName).toBe('Adam');
      expect(setRes.body.emergency.fieldLeadPhone).toBe('(941) 555-0199');
      expect(setRes.body.emergency.fieldLeadTel).toBe('tel:+19415550199');
    } finally {
      if (prevAdam === undefined) delete process.env.ADAM_PHONE; else process.env.ADAM_PHONE = prevAdam;
      if (prevOwner === undefined) delete process.env.OWNER_PHONE; else process.env.OWNER_PHONE = prevOwner;
    }
  });

  test('calculatePartialTopOff withholds coverage when target is unreachable and validates oldConcentrationFactor', () => {
    const unreachable = mixPlan.calculatePartialTopOff({
      currentGal: 40,
      targetGal: 60,
      ratePer1000: 1.0,
      carrierGalPer1000: 2.0,
      oldConcentrationFactor: 2.0,
    });
    expect(unreachable.targetUnreachable).toBe(true);
    expect(unreachable.coverageSqft).toBeNull();
    expect(unreachable.productToAdd).toBe(0);

    expect(mixPlan.calculatePartialTopOff({ currentGal: 10, targetGal: 50, ratePer1000: 1, oldConcentrationFactor: '' }).error).toBeDefined();
    expect(mixPlan.calculatePartialTopOff({ currentGal: 10, targetGal: 50, ratePer1000: 1, oldConcentrationFactor: null }).error).toBeDefined();
    const cleanWater = mixPlan.calculatePartialTopOff({ currentGal: 10, targetGal: 50, ratePer1000: 1, carrierGalPer1000: 2, oldConcentrationFactor: 0 });
    expect(cleanWater.deficitGal).toBe(50);
    expect(cleanWater.productToAdd).toBe(25);
  });

  test('calculateBedGranular and calculateSoilDrench reject prototype keys', () => {
    expect(mixPlan.calculateBedGranular({ bedSqft: 200, productKey: 'toString' }).error).toBeDefined();
    expect(mixPlan.calculateSoilDrench({ productKey: 'constructor', treeDbhIn: 5 }).error).toBeDefined();
  });

  test('POST /api/tech/mix-plan/calculate validates kind, rejects prototype keys, and returns rounded-down palm canopy dose', async () => {
    const bad = await reqJson(buildApp(), 'POST', '/api/tech/mix-plan/calculate', { kind: 'toString' });
    expect(bad.status).toBe(400);

    const ok = await reqJson(buildApp(), 'POST', '/api/tech/mix-plan/calculate', { kind: 'palm_canopy', canopyWidthFt: 12 });
    expect(ok.status).toBe(200);
    expect(ok.body.result.amountLb).toBe(1.3);
  });

  test('GET /api/tech/mix-plan rejects >10 productIds and excludes assessment stops from pest load', async () => {
    const chain = {
      leftJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      whereNotNull: jest.fn().mockReturnThis(),
      whereNotIn: jest.fn().mockReturnThis(),
      whereRaw: jest.fn().mockReturnThis(),
      orderByRaw: jest.fn().mockReturnThis(),
      select: jest.fn().mockResolvedValue([
        { id: 'v1', service_type: 'Waves Assessment', status: 'scheduled', turf_lawn_sqft: null, city: 'North Port' },
        { id: 'v2', service_type: 'Every-6-Weeks Lawn Care', status: 'scheduled', turf_lawn_sqft: 5000, city: 'Venice' },
      ]),
    };
    db.mockReturnValue(chain);

    const tooMany = await reqJson(buildApp(), 'GET', '/api/tech/mix-plan?date=2026-11-28&productIds=1,2,3,4,5,6,7,8,9,10,11');
    expect(tooMany.status).toBe(400);

    const ok = await reqJson(buildApp(), 'GET', '/api/tech/mix-plan?date=2026-11-28');
    expect(ok.status).toBe(200);
    expect(ok.body.counts.other).toBe(1);
    expect(ok.body.counts.pest).toBe(0);
    expect(ok.body.estimatedRigLoads.flowzone_4_gal.gallons).toBe(0);
    expect(ok.body.routeWarnings.some((w) => w.includes('North Port'))).toBe(false);
  });

  test('GET /api/tech/mix-plan classifies Palm Fertilization as tree_shrub and ignores primary turf area on secondary property', async () => {
    const chain = {
      leftJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      whereNotNull: jest.fn().mockReturnThis(),
      whereNotIn: jest.fn().mockReturnThis(),
      whereRaw: jest.fn().mockReturnThis(),
      orderByRaw: jest.fn().mockReturnThis(),
      select: jest.fn().mockResolvedValue([
        { id: 'v1', service_type: 'Palm Fertilization', status: 'scheduled', turf_lawn_sqft: 9000, service_address_line1: '100 Main St', customer_address_line1: '100 Main St', city: 'Venice' },
        { id: 'v2', service_type: 'Every-6-Weeks Lawn Care', status: 'scheduled', turf_lawn_sqft: 9000, service_address_line1: '200 Second Home Dr', customer_address_line1: '100 Main St', city: 'Venice' },
      ]),
    };
    db.mockReturnValue(chain);

    const res = await reqJson(buildApp(), 'GET', '/api/tech/mix-plan?date=2026-11-28');
    expect(res.status).toBe(200);
    expect(res.body.counts.tree_shrub).toBe(1);
    expect(res.body.counts.lawn).toBe(1);
    expect(res.body.totalLawnSqft).toBe(0);
    expect(res.body.missingLawnSqftStops).toBe(1);
  });
});
