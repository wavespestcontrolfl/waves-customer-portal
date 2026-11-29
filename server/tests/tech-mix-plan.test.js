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

  test('termite has safety_rules (FDACS-13692) and 110-gal rig reference on visit 3 mixRates', () => {
    expect(Array.isArray(protocols.termite.safety_rules)).toBe(true);
    expect(protocols.termite.safety_rules.length).toBeGreaterThanOrEqual(4);
    expect(protocols.termite.safety_rules.join(' ')).toContain('FDACS-13692');
    const v3 = protocols.termite.visits.find((v) => v.visit === 3);
    expect(v3.mixRates).toHaveLength(2);
    for (const row of v3.mixRates) {
      expect(row.sprayVolume).toContain('100 gal tank: 78 fl oz (label table)');
      expect(row.sprayVolume).toContain('110 gal rig: 85.8 fl oz');
    }
  });
});

describe('tech-mix-plan pure calculators', () => {
  test('active rigs list only real chemical sprayers (never 65-gal fresh-water tank or retired Pro-Trade)', () => {
    const names = mixPlan.ACTIVE_CHEMICAL_RIGS.map((r) => r.name.toLowerCase()).join(' ');
    expect(names).toContain('110-gal');
    expect(names).toContain('flowzone');
    expect(names).toContain('b&g');
    expect(names).not.toContain('65-gal');
    expect(names).not.toContain('pro-trade');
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
    expect(res.productToAdd).toBe(37.5);
    expect(res.oldMixHotter).toBe(false);
    expect(res.warnings.some((w) => w.includes('10-gal'))).toBe(true);
  });

  test('calculatePartialTopOff refuses adding product when existing mix is hotter than target', () => {
    const res = mixPlan.calculatePartialTopOff({
      currentGal: 40,
      targetGal: 60,
      ratePer1000: 1.0,
      carrierGalPer1000: 2.0,
      oldConcentrationFactor: 2.0,
    });
    expect(res.oldMixHotter).toBe(true);
    expect(res.productToAdd).toBe(0);
    expect(res.warnings.some((w) => w.includes('hotter'))).toBe(true);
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

  test('calculatePalmCanopy uses width^2 / 105 lb of 8-0-12', () => {
    const res = mixPlan.calculatePalmCanopy({ canopyWidthFt: 15 });
    expect(res.amountLb).toBe(2.14);
    expect(res.product).toContain('8-0-12');
  });

  test('calculateBedGranular computes 13-0-13, 8-0-12 cap, and Snapshot 2.5 TG range', () => {
    expect(mixPlan.calculateBedGranular({ bedSqft: 400, productKey: '13-0-13' }).amountLb).toBe(3);
    expect(mixPlan.calculateBedGranular({ bedSqft: 400, productKey: '8-0-12' }).amountLb).toBe(5);
    const snap = mixPlan.calculateBedGranular({ bedSqft: 2000, productKey: 'snapshot_2_5tg' });
    expect(snap.amountLb).toBe(4.6);
    expect(snap.amountLbMax).toBe(9.2);
  });

  test('calculateSoilDrench computes Merit 2F DBH band and Sequestar bed rate', () => {
    const merit = mixPlan.calculateSoilDrench({ productKey: 'merit_2f', treeDbhIn: 10 });
    expect(merit.amount).toBe(1);
    expect(merit.amountMax).toBe(4);
    const seq = mixPlan.calculateSoilDrench({ productKey: 'sequestar', bedSqft: 250 });
    expect(seq.amount).toBe(5);
  });
});

describe('/api/tech/mix-plan routes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('GET /api/tech/mix-plan aggregates route stops and runs warning-only mix safety when productIds passed', async () => {
    const chain = {
      leftJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      whereNotNull: jest.fn().mockReturnThis(),
      whereNotIn: jest.fn().mockReturnThis(),
      whereRaw: jest.fn().mockReturnThis(),
      orderByRaw: jest.fn().mockReturnThis(),
      select: jest.fn().mockResolvedValue([
        { id: 'v1', service_type: 'Every-6-Weeks Lawn Care', status: 'scheduled', lawn_sqft: 8000, city: 'North Port' },
        { id: 'v2', service_type: 'Quarterly Pest', status: 'scheduled', lawn_sqft: 0, city: 'Venice' },
      ]),
    };
    db.mockReturnValue(chain);
    mixRules.checkMix.mockResolvedValue({ overall: 'caution', pairs: [{ verdict: 'caution' }] });

    const res = await reqJson(buildApp(), 'GET', '/api/tech/mix-plan?date=2026-11-28&productIds=p1,p2');
    expect(res.status).toBe(200);
    expect(res.body.stopCount).toBe(2);
    expect(res.body.totalLawnSqft).toBe(8000);
    expect(res.body.estimatedRigLoads.tank_110_1.gallons).toBe(16);
    expect(res.body.routeWarnings[0]).toContain('North Port');
    expect(res.body.mixSafety.overall).toBe('caution');
  });

  test('GET /api/tech/mix-plan rejects invalid date format', async () => {
    const res = await reqJson(buildApp(), 'GET', '/api/tech/mix-plan?date=not-a-date');
    expect(res.status).toBe(400);
  });

  test('GET /api/tech/mix-plan/sds-index returns active chemicals and 65-gal eye flush emergency contacts', async () => {
    const chain = {
      where: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      select: jest.fn().mockResolvedValue([
        { id: 'p1', name: 'CrossCheck Plus', category: 'insecticide', active_ingredient: 'Bifenthrin', epa_reg_number: '279-3206', signal_word: 'CAUTION', sds_url: '/labels/crosscheck-sds.pdf', label_url: null },
      ]),
    };
    db.mockReturnValue(chain);

    const res = await reqJson(buildApp(), 'GET', '/api/tech/mix-plan/sds-index');
    expect(res.status).toBe(200);
    expect(res.body.count).toBe(1);
    expect(res.body.products[0].hasLocalSds).toBe(true);
    expect(res.body.emergency.poisonControl).toBe('1-800-222-1222');
    expect(res.body.emergency.eyeFlushSource).toContain('65-gal');
  });

  test('POST /api/tech/mix-plan/calculate validates kind and returns calculator result', async () => {
    const bad = await reqJson(buildApp(), 'POST', '/api/tech/mix-plan/calculate', { kind: 'nope' });
    expect(bad.status).toBe(400);

    const ok = await reqJson(buildApp(), 'POST', '/api/tech/mix-plan/calculate', { kind: 'palm_canopy', canopyWidthFt: 12 });
    expect(ok.status).toBe(200);
    expect(ok.body.result.amountLb).toBe(1.37);
  });
});
