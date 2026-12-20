/**
 * admin-pricing-config: write authorization + pre-commit validation +
 * margin-check honesty (estimator audit P1 #4 and the /margin-check P2).
 *
 * - Writes (lawn-brackets, discount-rules, PUT /:key) are ADMIN-only;
 *   pricing is owner-only end to end (2026-08-25 role lockdown): reads,
 *   calculators, and writes all require the admin role.
 * - Every write validates the FULL payload before any row commits —
 *   pricing_config is DB-authoritative (db-bridge syncs it over the in-code
 *   constants), so a bad commit poisons live pricing immediately.
 * - /margin-check honors the requested WaveGuard tier (bundle size drives
 *   the engine-derived discount) and includes the ADMIN_ANNUAL allocation
 *   in fully-allocated cost per docs/pricing/POLICY.md.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

const mockWrites = [];
let mockPricingConfigRow = null;
let mockDiscountRuleRow = null;
let mockLawnBracketRows = [];
let mockProposalRow = null;
let mockReadError = null;
let mockRuleRows = 1; // how many discount rules an update finds
const mockLimits = []; // every row limit a read asked the database for
const mockQualifyingEvidence = jest.fn();
const mockActivePlanCustomer = jest.fn();
jest.mock('../services/waveguard-existing-services', () => ({
  ...jest.requireActual('../services/waveguard-existing-services'),
  resolveCustomerQualifyingEvidence: (...args) => mockQualifyingEvidence(...args),
  isActivePlanCustomer: (...args) => mockActivePlanCustomer(...args),
}));

jest.mock('../models/db', () => {
  const makeBuilder = (table) => {
    const b = {
      where() { return b; },
      whereIn() { return b; },
      whereNull() { return b; },
      forUpdate() { return b; },
      join() { return b; },
      select() { return b; },
      orderBy() { return b; },
      limit(count) { mockLimits.push(count); return b; },
      async first() {
        if (table === 'pricing_config') return mockPricingConfigRow;
        if (table === 'service_discount_rules') return mockDiscountRuleRow;
        if (table === 'pricing_engine_proposals') return mockProposalRow;
        return null;
      },
      async update(payload) { mockWrites.push({ table, op: 'update', payload }); return table === 'service_discount_rules' ? mockRuleRows : 1; },
      async insert(payload) { mockWrites.push({ table, op: 'insert', payload }); return [1]; },
      then(resolve, reject) {
        if (mockReadError) return Promise.reject(mockReadError).then(resolve, reject);
        if (table === 'lawn_pricing_brackets') return Promise.resolve(mockLawnBracketRows).then(resolve, reject);
        return Promise.resolve([]).then(resolve, reject);
      },
      catch() { return b; },
    };
    return b;
  };
  const db = jest.fn((table) => makeBuilder(table));
  db.schema = { hasTable: jest.fn().mockResolvedValue(false) };
  db.raw = jest.fn();
  db.transaction = async (fn) => fn(db);
  return db;
});

// Role-driven middleware mirror: adminAuthenticate stamps techRole from a
// test header; requireAdmin/requireTechOrAdmin enforce it exactly like the
// real middleware, so these tests pin that the WRITE routes actually wire
// requireAdmin (the P1: every technician could write pricing config).
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { req.techRole = req.headers['x-test-role'] || 'technician'; next(); },
  requireTechOrAdmin: (req, res, next) => (
    ['admin', 'technician'].includes(req.techRole) ? next() : res.status(403).json({ error: 'Staff access required' })
  ),
  requireAdmin: (req, res, next) => (
    req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })
  ),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const express = require('express');
const { GLOBAL } = require('../services/pricing-engine/constants');
const pricingConfigRouter = require('../routes/admin-pricing-config');
const pricingProposalsRouter = require('../routes/admin-pricing-proposals');

function appServer() {
  const app = express();
  app.use(express.json());
  app.use('/admin/pricing-config', pricingConfigRouter);
  app.use('/admin/pricing-proposals', pricingProposalsRouter);
  app.use((err, _req, res, _next) => {
    res.status(err.status || 500).json({ error: err.message });
  });
  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return { server, baseUrl };
}

async function withServer(fn) {
  const { server, baseUrl } = appServer();
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

// A whole-setting save names the values its screen started from: the stored ones, unless a test says otherwise.
function withStartingValues(method, body) {
  if (method !== 'PUT' || body?.data === undefined || 'expected' in body) return body;
  const stored = mockPricingConfigRow?.data;
  return { ...body, expected: typeof stored === 'string' ? JSON.parse(stored) : stored };
}

async function call(baseUrl, method, path, { role = 'technician', body } = {}) {
  const res = await fetch(`${baseUrl}/admin/pricing-config${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'x-test-role': role },
    body: body === undefined ? undefined : JSON.stringify(withStartingValues(method, body)),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

beforeEach(() => {
  mockWrites.length = 0;
  mockLimits.length = 0;
  mockPricingConfigRow = null;
  mockDiscountRuleRow = null;
  mockLawnBracketRows = [];
  mockProposalRow = null;
  mockReadError = null;
  mockRuleRows = 1;
  mockQualifyingEvidence.mockReset().mockResolvedValue({ tierKeys: [], setupWaiverKeys: [] });
  mockActivePlanCustomer.mockReset().mockResolvedValue(false);
});

test('lawn_pricing_v2 carries the area add-on catalog beside the Bermuda flag, built from AREA_ADDONS, and no other key does', async () => {
  const { AREA_ADDONS } = require('../services/pricing-engine/constants');
  const prior = process.env.GATE_AREA_ADDONS;
  mockPricingConfigRow = { config_key: 'lawn_pricing_v2', data: {} };
  try {
    await withServer(async (baseUrl) => {
      for (const [gate, enabled] of [[undefined, false], ['false', false], ['1', true], ['true', true], ['on', true]]) {
        if (gate === undefined) delete process.env.GATE_AREA_ADDONS; else process.env.GATE_AREA_ADDONS = gate;
        const response = await call(baseUrl, 'GET', '/lawn_pricing_v2', { role: 'admin' });
        expect(response.status).toBe(200);
        expect(response.json.areaAddOns.enabled).toBe(enabled);
        expect(response.json.areaAddOns.visitContexts).toEqual(['standalone', 'sameTripAddOn']);
        expect(response.json.areaAddOns.items.map((item) => item.key)).toEqual(Object.keys(AREA_ADDONS.items));
        expect(response.json.subFeaturesAvailable).toHaveProperty('bermudaSuppression');
      }
      const { items } = (await call(baseUrl, 'GET', '/lawn_pricing_v2', { role: 'admin' })).json.areaAddOns;
      expect(items.find((item) => item.key === 'bed_pre_emergent')).toEqual({
        key: 'bed_pre_emergent', name: 'Bed Pre-Emergent Weed Control', category: 'lawn_care', areaLabel: 'bed', tiers: [1000, 2000, 3500], maxPerYear: 4, minDaysApart: 60, limitText: '4 in 12 months, at least 60 days apart', requiresGrassTrack: null,
      });
      expect(items.find((item) => item.key === 'lawn_insect_spot')).toMatchObject({ requiresGrassTrack: 'st_augustine', areaLabel: 'treated lawn' });
      expect(items.find((item) => item.key === 'web_sweep')).toMatchObject({ category: 'pest_control', areaLabel: null, tiers: null });
      // A copy: editing the payload never edits the pricing table.
      items[0].tiers.push(1);
      expect(AREA_ADDONS.items.bed_pre_emergent.tiers).toEqual([1000, 2000, 3500]);
      mockPricingConfigRow = { config_key: 'lawn_brackets_other', data: {} };
      expect((await call(baseUrl, 'GET', '/lawn_brackets_other', { role: 'admin' })).json).not.toHaveProperty('areaAddOns');
    });
  } finally {
    if (prior === undefined) delete process.env.GATE_AREA_ADDONS; else process.env.GATE_AREA_ADDONS = prior;
  }
});

// GATE_CAGE_TWO_SIZES (owner 2026-11-19): the estimator's startup read of this row also tells the
// Pool Cage Size box the gate, so the box needs no new fetch. Strict 'true', and no other key has it.
test('lawn_pricing_v2 carries poolCageTwoSizes only while GATE_CAGE_TWO_SIZES is exactly true, and no other key does', async () => {
  const prior = process.env.GATE_CAGE_TWO_SIZES;
  try {
    await withServer(async (baseUrl) => {
      for (const [gate, present] of [[undefined, false], ['false', false], ['1', false], ['TRUE', false], ['on', false], ['true', true]]) {
        if (gate === undefined) delete process.env.GATE_CAGE_TWO_SIZES; else process.env.GATE_CAGE_TWO_SIZES = gate;
        mockPricingConfigRow = { config_key: 'lawn_pricing_v2', data: {} };
        const lawn = await call(baseUrl, 'GET', '/lawn_pricing_v2', { role: 'admin' });
        expect(lawn.status).toBe(200);
        if (present) expect(lawn.json.poolCageTwoSizes).toBe(true);
        else expect(lawn.json).not.toHaveProperty('poolCageTwoSizes');
        mockPricingConfigRow = { config_key: 'lawn_brackets_other', data: {} };
        const other = await call(baseUrl, 'GET', '/lawn_brackets_other', { role: 'admin' });
        expect(other.status).toBe(200);
        expect(other.json).not.toHaveProperty('poolCageTwoSizes');
      }
    });
  } finally {
    if (prior === undefined) delete process.env.GATE_CAGE_TWO_SIZES; else process.env.GATE_CAGE_TWO_SIZES = prior;
  }
});

test('lawn_pricing_v2 offers bahia as a new lawn plan only while GATE_LAWN_V13 is off', async () => {
  const prior = process.env.GATE_LAWN_V13;
  mockPricingConfigRow = { config_key: 'lawn_pricing_v2', data: {} };
  try {
    await withServer(async (baseUrl) => {
      for (const [gate, offered] of [[undefined, true], ['false', true], ['1', true], ['true', false]]) {
        if (gate === undefined) delete process.env.GATE_LAWN_V13; else process.env.GATE_LAWN_V13 = gate;
        const response = await call(baseUrl, 'GET', '/lawn_pricing_v2', { role: 'admin' });
        expect(response.status).toBe(200);
        expect(response.json.subFeaturesAvailable.bahiaOffered).toBe(offered);
        expect(response.json.subFeaturesAvailable).toHaveProperty('bermudaSuppression');
      }
    });
  } finally {
    if (prior === undefined) delete process.env.GATE_LAWN_V13; else process.env.GATE_LAWN_V13 = prior;
  }
});

// The misting estimator section reads its gate, labels and limits from this row's GET (GATE_MOSQUITO_MISTING, request time).
test('misting availability follows the gate at request time and carries labels and limits but no price', async () => {
  const prior = process.env.GATE_MOSQUITO_MISTING;
  mockPricingConfigRow = { config_key: 'mosquito_misting_pricing', data: { plan: { monthly: 59 } } };
  try {
    await withServer(async (baseUrl) => {
      process.env.GATE_MOSQUITO_MISTING = 'false';
      const off = await call(baseUrl, 'GET', '/mosquito_misting_pricing', { role: 'admin' });
      expect(off.status).toBe(200);
      expect(off.json.featureAvailable).toBe(false);
      expect(off.json.misting.enabled).toBe(false);
      process.env.GATE_MOSQUITO_MISTING = 'true';
      const on = await call(baseUrl, 'GET', '/mosquito_misting_pricing', { role: 'admin' });
      expect(on.json.featureAvailable).toBe(true);
      expect(on.json.misting).toEqual({
        enabled: true,
        tiers: [{ key: 'essential', label: 'Compact system (10-gallon)' }, { key: 'smart', label: 'Standard system (55-gallon)' }],
        solutions: [
          { key: 'standard', label: expect.stringContaining('permethrin') },
          { key: 'natural', label: expect.stringContaining('botanical') },
          { key: 'premium', label: expect.stringContaining('pyrethrins') },
        ],
        limits: {
          minNozzles: 10, maxNozzles: 80, maxRisers: 80, maxRefillsPerYear: 24,
          defaultTier: 'smart', defaultSolution: 'standard', defaultRefillsPerYear: 4,
        },
      });
      // Labels and limits only: the descriptor never carries a price.
      expect(JSON.stringify(on.json.misting)).not.toMatch(/price|monthly|\$\d/i);
      // Another key never gets the block.
      mockPricingConfigRow = { config_key: 'termite_install', data: {} };
      const other = await call(baseUrl, 'GET', '/termite_install', { role: 'admin' });
      expect(other.json.misting).toBeUndefined();
      // A technician is refused, like every pricing read.
      expect((await call(baseUrl, 'GET', '/mosquito_misting_pricing', { role: 'technician' })).status).toBe(403);
    });
  } finally {
    if (prior === undefined) delete process.env.GATE_MOSQUITO_MISTING;
    else process.env.GATE_MOSQUITO_MISTING = prior;
  }
});

// GATE_MISTING_LAYOUT_DESIGNER (strict true, needs GATE_MOSQUITO_MISTING): the layoutDesigner key exists only when both are on.
test('misting layoutDesigner flag needs both gates, strict true, and is absent otherwise', async () => {
  const keys = ['GATE_MOSQUITO_MISTING', 'GATE_MISTING_LAYOUT_DESIGNER'];
  const prior = keys.map((key) => process.env[key]);
  mockPricingConfigRow = { config_key: 'mosquito_misting_pricing', data: { plan: { monthly: 59 } } };
  try {
    await withServer(async (baseUrl) => {
      const read = async (misting, designer) => {
        for (const [key, value] of [['GATE_MOSQUITO_MISTING', misting], ['GATE_MISTING_LAYOUT_DESIGNER', designer]]) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
        const res = await call(baseUrl, 'GET', '/mosquito_misting_pricing', { role: 'admin' });
        expect(res.status).toBe(200);
        return res.json.misting;
      };
      // Dark by default: the block has no layoutDesigner key at all.
      expect('layoutDesigner' in await read('true', undefined)).toBe(false);
      expect('layoutDesigner' in await read('true', 'false')).toBe(false);
      // Strict true: 1 and on do not turn it on.
      expect('layoutDesigner' in await read('true', '1')).toBe(false);
      expect('layoutDesigner' in await read('true', 'on')).toBe(false);
      // The designer needs the misting system itself.
      expect('layoutDesigner' in await read('false', 'true')).toBe(false);
      expect('layoutDesigner' in await read(undefined, 'true')).toBe(false);
      // Both on.
      const on = await read('true', 'true');
      expect(on.layoutDesigner).toBe(true);
      expect(on.enabled).toBe(true);
      // The rest of the block is the same with the designer on or off.
      const { layoutDesigner, ...rest } = on;
      expect(rest).toEqual(await read('true', undefined));
      // Another key never gets the block.
      mockPricingConfigRow = { config_key: 'termite_install', data: {} };
      const other = await call(baseUrl, 'GET', '/termite_install', { role: 'admin' });
      expect(other.json.misting).toBeUndefined();
    });
  } finally {
    keys.forEach((key, i) => {
      if (prior[i] === undefined) delete process.env[key]; else process.env[key] = prior[i];
    });
  }
});

test('annual availability follows both prerequisite gates at request time', async () => {
  const keys = ['GATE_TERMITE_ANNUAL_PLAN', 'GATE_CANCEL_FLOW_V2'];
  const prior = keys.map((key) => process.env[key]);
  mockPricingConfigRow = { config_key: 'termite_annual_plan', data: { annual_base: 249 } };
  try {
    await withServer(async (baseUrl) => {
      for (const [annual, cancel, available] of [
        ['false', 'false', false], ['true', 'false', false],
        ['false', 'true', false], ['true', 'true', true],
      ]) {
        process.env[keys[0]] = annual;
        process.env[keys[1]] = cancel;
        const response = await call(baseUrl, 'GET', '/termite_annual_plan', { role: 'admin' });
        expect(response.status).toBe(200);
        expect(response.json.featureAvailable).toBe(available);
      }
    });
  } finally {
    keys.forEach((key, index) => {
      if (prior[index] === undefined) delete process.env[key];
      else process.env[key] = prior[index];
    });
  }
});

describe.each(['/estimate', '/quick-quote'])('%s customer eligibility', (path) => {
  const input = { homeSqFt: 2000, lotSqFt: 8000, services: { oneTimePest: true } };
  test('verified active customers retain the one-time discount; posted identity and replay stamps are ignored', async () => {
    await withServer(async (baseUrl) => {
      const ordinary = await call(baseUrl, 'POST', path, { role: 'admin', body: input });
      const forged = await call(baseUrl, 'POST', path, { role: 'admin', body: {
        ...input, recurringCustomer: true, isRecurringCustomer: true, priorQualifyingServices: ['pest'],
        termitePricingKnobs: { plan: 'annual_protection' },
      } });
      expect(ordinary.status).toBe(200);
      const total = (res) => path === '/estimate' ? res.json.estimate.summary.year1Total : res.json.quote.year1;
      expect(forged.status).toBe(200);
      expect(total(forged)).toBe(total(ordinary));
      expect(mockQualifyingEvidence).not.toHaveBeenCalled();
      const nonmember = await call(baseUrl, 'POST', path, { role: 'admin', body: { ...input, existingCustomerId: 'customer-1', recurringCustomer: true } });
      expect(nonmember.status).toBe(200);
      expect(total(nonmember)).toBe(total(ordinary));
      mockActivePlanCustomer.mockResolvedValue(true);
      const member = await call(baseUrl, 'POST', path, { role: 'admin', body: { ...input, existingCustomerId: 'customer-1' } });
      expect(member.status).toBe(200);
      expect(total(member)).toBeLessThan(total(ordinary));
      expect(mockActivePlanCustomer).toHaveBeenCalledWith(expect.anything(), 'customer-1', { strict: true });
    });
  });

  test('uses property-scoped tier and account-wide setup evidence, and rejects lookup failures', async () => {
    const engine = require('../services/pricing-engine');
    const method = path === '/estimate' ? 'generateEstimate' : 'quickQuote';
    const spy = jest.spyOn(engine, method).mockReturnValue({});
    try {
      mockQualifyingEvidence.mockResolvedValue({ tierKeys: ['pest'], setupWaiverKeys: ['pest', 'lawn'] });
      await withServer(async (baseUrl) => {
        const body = { ...input, customerId: 'customer-1', address: '123 Test St', estimateGroupId: 'group-1', recurringCustomer: true,
          termitePricingKnobs: { plan: 'annual_protection' }, treeShrubPricingKnobs: { forged: true } };
        expect((await call(baseUrl, 'POST', path, { role: 'admin', body })).status).toBe(200);
        expect(mockQualifyingEvidence).toHaveBeenCalledWith(expect.anything(), {
          customerId: 'customer-1', address: '123 Test St', groupedEstimate: true,
        });
        expect(spy.mock.calls[0][0]).toMatchObject({ priorQualifyingServices: ['pest'], setupWaiverPriorQualifyingServices: ['pest', 'lawn'] });
        expect(spy.mock.calls[0][0].recurringCustomer).toBe(true);
        expect(spy.mock.calls[0][0].termitePricingKnobs).toBeUndefined();
        expect(spy.mock.calls[0][0].treeShrubPricingKnobs).toBeUndefined();
        mockQualifyingEvidence.mockRejectedValue(new Error('unavailable'));
        expect((await call(baseUrl, 'POST', path, { role: 'admin', body })).status).toBe(503);
        expect(spy).toHaveBeenCalledTimes(1);
        mockQualifyingEvidence.mockResolvedValue({ tierKeys: [], setupWaiverKeys: [] });
        mockActivePlanCustomer.mockRejectedValue(new Error('unavailable'));
        expect((await call(baseUrl, 'POST', path, { role: 'admin', body })).status).toBe(503);
        expect(spy).toHaveBeenCalledTimes(1);
      });
    } finally { spy.mockRestore(); }
  });
});

// The GATE_LAWN_V13 bahia review exemption (a stored estimate replayed as sold, minus the lines the
// replay adds) is server-declared: a posted copy never reaches the engine on either calculator.
describe.each(['/estimate', '/quick-quote'])('%s replay authority', (path) => {
  const body = {
    homeSqFt: 1800, lotSqFt: 8783, stories: 1, estimatedTurfSf: 4500,
    services: { lawn: { track: 'bahia', tier: 'enhanced' } },
    savedEstimateReplay: true, addedServiceKeys: ['mosquito'],
  };

  test('posted savedEstimateReplay and addedServiceKeys are stripped before the engine', async () => {
    const engine = require('../services/pricing-engine');
    const method = path === '/estimate' ? 'generateEstimate' : 'quickQuote';
    const spy = jest.spyOn(engine, method).mockReturnValue({});
    try {
      await withServer(async (baseUrl) => {
        expect((await call(baseUrl, 'POST', path, { role: 'admin', body })).status).toBe(200);
        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy.mock.calls[0][0]).not.toHaveProperty('savedEstimateReplay');
        expect(spy.mock.calls[0][0]).not.toHaveProperty('addedServiceKeys');
        expect(spy.mock.calls[0][0].services.lawn.track).toBe('bahia');
      });
    } finally { spy.mockRestore(); }
  });
});

describe('POST /estimate with a whole-home exclusion (GATE_EXCLUSION_WHOLE_HOME)', () => {
  const body = {
    homeSqFt: 2000, lotSqFt: 8000, stories: 1,
    services: { exclusion: { pricingVersion: 'v2', standardWireMeshPoints: 2, sealScope: 'whole_home' } },
  };
  const post = (extra = {}) => withServer((baseUrl) => call(baseUrl, 'POST', '/estimate', { role: 'admin', body: { ...body, ...extra } }));
  const withGate = async (value, fn) => {
    const prior = process.env.GATE_EXCLUSION_WHOLE_HOME;
    if (value === undefined) delete process.env.GATE_EXCLUSION_WHOLE_HOME; else process.env.GATE_EXCLUSION_WHOLE_HOME = value;
    try { return await fn(); } finally {
      if (prior === undefined) delete process.env.GATE_EXCLUSION_WHOLE_HOME; else process.env.GATE_EXCLUSION_WHOLE_HOME = prior;
    }
  };

  test('gate off: refused with a 400, even when the body claims a saved-estimate replay', async () => {
    await withGate(undefined, async () => {
      for (const extra of [{}, { savedEstimateReplay: true }]) {
        const res = await post(extra);
        expect(res.status).toBe(400);
        expect(res.json.error).toMatch(/Choose Spot seal/);
      }
    });
  });

  test('gate on: priced as a whole-home seal', async () => {
    await withGate('true', async () => {
      const res = await post();
      expect(res.status).toBe(200);
      const rows = res.json.estimate.lineItems.filter((li) => li.service === 'rodent_exclusion');
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((li) => li.includesReentryGuarantee === true)).toBe(true);
    });
  });
});

const BAHIA_REPLAY_CLAIM = {
  homeSqFt: 1800, lotSqFt: 8783, stories: 1, estimatedTurfSf: 4500,
  services: { lawn: { track: 'bahia', tier: 'enhanced' } },
  savedEstimateReplay: true, addedServiceKeys: ['mosquito'],
};
// quickQuote prices through the engine's own binding with no per-line review field, so the reviewed
// line is read off the full /estimate response.
test('GATE_LAWN_V13 on: a bahia lawn claiming to be a replay is still reviewed', async () => {
  process.env.GATE_LAWN_V13 = 'true';
  try {
    const engine = require('../services/pricing-engine');
    const spy = jest.spyOn(engine, 'generateEstimate');
    await withServer(async (baseUrl) => {
      expect((await call(baseUrl, 'POST', '/estimate', { role: 'admin', body: BAHIA_REPLAY_CLAIM })).status).toBe(200);
    });
    const result = spy.mock.results[0].value;
    const lawn = result.lineItems.find((line) => line.service === 'lawn_care');
    expect(lawn.manualReviewReasons).toContain('lawn_v13_bahia_no_program');
    expect(lawn.requiresCustomQuote).toBe(true);
    spy.mockRestore();
  } finally { delete process.env.GATE_LAWN_V13; }
});

test('admin trapping estimates read the catalog when this process still has a fresh stale price', async () => {
  const db = require('../models/db');
  const pricingEngine = require('../services/pricing-engine');
  const pricingBridge = require('../services/pricing-engine/db-bridge');
  const { RODENT } = pricingEngine.constants;
  const oldPrice = RODENT.trapping.additionalCheckPrice;
  RODENT.trapping.additionalCheckPrice = 95;
  const needsSync = jest.spyOn(pricingEngine, 'needsSync').mockReturnValue(false);
  const readCatalog = jest.spyOn(pricingBridge, 'readRodentAdditionalCheckPriceFromCatalog').mockResolvedValue(110.25);
  try {
    await withServer(async (baseUrl) => {
      const response = await call(baseUrl, 'POST', '/estimate', {
        role: 'admin',
        body: {
          homeSqFt: 2000,
          lotSqFt: 10000,
          stories: 1,
          propertyType: 'single_family',
          zone: 'A',
          features: { shrubs: 'moderate', trees: 'moderate', complexity: 'standard' },
          services: { rodentTrapping: { plan: 'standard' } },
        },
      });

      expect(response.status).toBe(200);
      const trapping = response.json.estimate.lineItems.find((line) => line.service === 'rodent_trapping');
      expect(trapping.additionalCheckPrice).toBe(110.25);
      expect(trapping.detail).toContain('$110.25');
      expect(needsSync).toHaveBeenCalled();
      expect(readCatalog).toHaveBeenCalledWith(db);
    });
  } finally {
    RODENT.trapping.additionalCheckPrice = oldPrice;
    needsSync.mockRestore();
    readCatalog.mockRestore();
  }
});

describe('write authorization — technician logins cannot change pricing', () => {
  test.each([
    ['PUT', '/lawn-brackets/st_augustine', { brackets: [{ sqft_bracket: 3000, tier: 'basic', monthly_price: 45 }] }],
    ['PUT', '/discount-rules/pest', { max_discount_pct: 0.15 }],
    ['PUT', '/global_labor_rate', { data: { value: 40 } }],
  ])('%s %s is 403 for a technician and persists nothing', async (method, path, body) => {
    await withServer(async (baseUrl) => {
      const res = await call(baseUrl, method, path, { role: 'technician', body });
      expect(res.status).toBe(403);
      expect(res.json.error).toBe('Admin access required');
      expect(mockWrites).toEqual([]);
    });
  });

  test('admin can still write (lawn bracket happy path)', async () => {
    mockLawnBracketRows = [{ sqft_bracket: 3000, tier: 'basic', monthly_price: '40', grass_track: 'st_augustine' }];
    await withServer(async (baseUrl) => {
      const res = await call(baseUrl, 'PUT', '/lawn-brackets/st_augustine', {
        role: 'admin',
        body: { brackets: [{ sqft_bracket: 3000, tier: 'basic', monthly_price: 45 }], reason: 'test' },
      });
      expect(res.status).toBe(200);
      expect(res.json.success).toBe(true);
      expect(mockWrites.some((w) => w.table === 'lawn_pricing_brackets' && w.op === 'update')).toBe(true);
    });
  });

  // 2026-08-25 role lockdown (first-hire prep): pricing is owner-only end
  // to end — the router base is requireAdmin now, calculators included.
  test('margin calculator is owner-only (403 for a technician, 200 for admin)', async () => {
    await withServer(async (baseUrl) => {
      const techRes = await call(baseUrl, 'POST', '/margin-check', { role: 'technician', body: { waveguardTier: 'gold' } });
      expect(techRes.status).toBe(403);
      const adminRes = await call(baseUrl, 'POST', '/margin-check', { role: 'admin', body: { waveguardTier: 'gold' } });
      expect(adminRes.status).toBe(200);
      expect(Array.isArray(adminRes.json.services)).toBe(true);
    });
  });
});

describe('pre-commit validation — nothing persists on a bad payload', () => {
  test.each(['setup_per_station', 'annual_base', 'annual_step', 'bracket_stations', 'bracket_floor'])('annual plan rejects explicit null %s before writing', async (key) => {
    const data = { setup_per_station: 30, annual_base: 249, annual_step: 50, bracket_stations: 5, bracket_floor: 10 };
    mockPricingConfigRow = { config_key: 'termite_annual_plan', category: 'termite', data };
    await withServer(async (baseUrl) => {
      const res = await call(baseUrl, 'PUT', '/termite_annual_plan', {
        role: 'admin', body: { data: { ...data, [key]: null } },
      });
      expect(res.status).toBe(400);
      expect(res.json.error).toContain(key);
      expect(mockWrites).toEqual([]);
    });
  });

  test('lawn bracket batch with one zero/negative cell rejects the WHOLE batch before any write', async () => {
    mockLawnBracketRows = [{ sqft_bracket: 3000, tier: 'basic', monthly_price: '40', grass_track: 'st_augustine' }];
    await withServer(async (baseUrl) => {
      const res = await call(baseUrl, 'PUT', '/lawn-brackets/st_augustine', {
        role: 'admin',
        body: {
          brackets: [
            { sqft_bracket: 3000, tier: 'basic', monthly_price: 45 },
            { sqft_bracket: 4000, tier: 'basic', monthly_price: 0 },
          ],
        },
      });
      expect(res.status).toBe(400);
      expect(res.json.error).toMatch(/positive number/);
      expect(mockWrites).toEqual([]);
    });
  });

  test('booleans never coerce to prices — Number(true) === 1 must not become $1/hr labor', async () => {
    mockPricingConfigRow = { config_key: 'global_labor_rate', category: 'global', data: { value: 35 } };
    mockLawnBracketRows = [{ sqft_bracket: 3000, tier: 'basic', monthly_price: '40', grass_track: 'st_augustine' }];
    await withServer(async (baseUrl) => {
      const labor = await call(baseUrl, 'PUT', '/global_labor_rate', { role: 'admin', body: { data: { value: true } } });
      expect(labor.status).toBe(400);

      const bracket = await call(baseUrl, 'PUT', '/lawn-brackets/st_augustine', {
        role: 'admin',
        body: { brackets: [{ sqft_bracket: 3000, tier: 'basic', monthly_price: true }] },
      });
      expect(bracket.status).toBe(400);

      const credit = await call(baseUrl, 'PUT', '/discount-rules/pest', { role: 'admin', body: { flat_credit: true } });
      expect(credit.status).toBe(400);
      expect(mockWrites).toEqual([]);
    });
  });

  test('lawn bracket identifiers validate: unknown cell and duplicate cell reject before write', async () => {
    mockLawnBracketRows = [{ sqft_bracket: 3000, tier: 'basic', monthly_price: '40', grass_track: 'st_augustine' }];
    await withServer(async (baseUrl) => {
      const unknown = await call(baseUrl, 'PUT', '/lawn-brackets/st_augustine', {
        role: 'admin',
        body: { brackets: [{ sqft_bracket: 9999, tier: 'basic', monthly_price: 45 }] },
      });
      expect(unknown.status).toBe(400);
      expect(unknown.json.error).toMatch(/unknown bracket cell/);

      const dupe = await call(baseUrl, 'PUT', '/lawn-brackets/st_augustine', {
        role: 'admin',
        body: {
          brackets: [
            { sqft_bracket: 3000, tier: 'basic', monthly_price: 45 },
            { sqft_bracket: 3000, tier: 'basic', monthly_price: 50 },
          ],
        },
      });
      expect(dupe.status).toBe(400);
      expect(dupe.json.error).toMatch(/duplicate bracket cell/);

      const badTier = await call(baseUrl, 'PUT', '/lawn-brackets/st_augustine', {
        role: 'admin',
        body: { brackets: [{ sqft_bracket: 3000, tier: '', monthly_price: 45 }] },
      });
      expect(badTier.status).toBe(400);
      expect(mockWrites).toEqual([]);
    });
  });

  test('discount rule ratio out of range rejects before write', async () => {
    mockDiscountRuleRow = { service_key: 'pest', max_discount_pct: '0.10' };
    await withServer(async (baseUrl) => {
      const res = await call(baseUrl, 'PUT', '/discount-rules/pest', { role: 'admin', body: { max_discount_pct: 1.5 } });
      expect(res.status).toBe(400);
      expect(res.json.error).toMatch(/ratio in \[0, 1\)/);
      expect(mockWrites).toEqual([]);
    });
  });

  test.each([
    ['global_labor_rate', { value: -5 }, /positive/],
    ['global_labor_rate', { value: null }, /positive/],
    ['global_margin_floor', { value: 35 }, /ratio in \(0, 1\)/],
    // Zero returns success today but syncConstantsFromDB applies these via
    // truthy checks — the runtime would silently ignore the stored 0.
    ['global_margin_floor', { value: 0 }, /ratio in \(0, 1\)/],
    ['global_drive_time', { value: 0 }, /positive number/],
    ['global_admin_annual', { value: null }, /positive number/],
  ])('PUT /%s with invalid value rejects before write', async (key, data, message) => {
    mockPricingConfigRow = { config_key: key, category: 'global', data: { value: 35 } };
    await withServer(async (baseUrl) => {
      const res = await call(baseUrl, 'PUT', `/${key}`, { role: 'admin', body: { data } });
      expect(res.status).toBe(400);
      expect(res.json.error).toMatch(message);
      expect(mockWrites).toEqual([]);
    });
  });

  test('pest_base validates the COMPLETE payload the sync consumes, not just base', async () => {
    mockPricingConfigRow = { config_key: 'pest_base', category: 'pest', data: { base: 117, floor: 89 } };
    await withServer(async (baseUrl) => {
      const badFloor = await call(baseUrl, 'PUT', '/pest_base', { role: 'admin', body: { data: { base: 117, floor: -1 } } });
      expect(badFloor.status).toBe(400);
      expect(badFloor.json.error).toMatch(/pest_base\.floor/);

      const badRoach = await call(baseUrl, 'PUT', '/pest_base', {
        role: 'admin',
        body: { data: { base: 117, floor: 89, initial_roach: { german: [{ sqft: 2000, price: 0 }] } } },
      });
      expect(badRoach.status).toBe(400);
      expect(badRoach.json.error).toMatch(/initial_roach\.german/);
      expect(mockWrites).toEqual([]);

      const good = await call(baseUrl, 'PUT', '/pest_base', {
        role: 'admin',
        body: { data: { base: 120, floor: 89, enforce_floor_post_discount: true, initial_roach: { german: [{ sqft: 2000, price: 275 }, { sqft: 'Infinity', price: 350 }] } } },
      });
      expect(good.status).toBe(200);
      expect(mockWrites.some((w) => w.table === 'pricing_config' && w.op === 'update')).toBe(true);
    });
  });

  test('roach brackets enforce the engine invariants the sync would reject AFTER persisting', async () => {
    mockPricingConfigRow = {
      config_key: 'pest_base',
      category: 'pest',
      data: { base: 117, floor: 89, initial_roach: { german: [{ sqft: 2000, price: 275 }, { sqft: 'Infinity', price: 350 }] } },
    };
    const body = (german) => ({ data: { base: 117, floor: 89, initial_roach: { german } } });
    await withServer(async (baseUrl) => {
      // Unsorted brackets.
      const unsorted = await call(baseUrl, 'PUT', '/pest_base', {
        role: 'admin',
        body: body([{ sqft: 3000, price: 300 }, { sqft: 2000, price: 275 }, { sqft: 'Infinity', price: 350 }]),
      });
      expect(unsorted.status).toBe(400);
      expect(unsorted.json.error).toMatch(/sorted ascending/);

      // Infinity before the final row.
      const midInfinity = await call(baseUrl, 'PUT', '/pest_base', {
        role: 'admin',
        body: body([{ sqft: 'Infinity', price: 350 }, { sqft: 2000, price: 275 }]),
      });
      expect(midInfinity.status).toBe(400);
      expect(midInfinity.json.error).toMatch(/only on the final bracket/);

      // No terminal Infinity at all.
      const noTerminal = await call(baseUrl, 'PUT', '/pest_base', {
        role: 'admin',
        body: body([{ sqft: 2000, price: 275 }, { sqft: 5000, price: 320 }]),
      });
      expect(noTerminal.status).toBe(400);
      expect(noTerminal.json.error).toMatch(/final bracket's sqft must be null or 'Infinity'/);
      expect(mockWrites).toEqual([]);
    });
  });

  test('lawn grid config with a non-positive price rejects before write', async () => {
    mockPricingConfigRow = {
      config_key: 'lawn_st_augustine',
      category: 'lawn',
      data: [[0, 35, 45], [3000, 35, 45]],
    };
    await withServer(async (baseUrl) => {
      const res = await call(baseUrl, 'PUT', '/lawn_st_augustine', {
        role: 'admin',
        body: { data: [[0, 35, 45], [3000, 0, 45]] },
      });
      expect(res.status).toBe(400);
      expect(res.json.error).toMatch(/positive number/);
      expect(mockWrites).toEqual([]);
    });
  });

  test('numeric STRINGS are rejected — the raw payload is what gets persisted and synced', async () => {
    // A stored "51" would concatenate in pricing arithmetic (100 + "51").
    mockPricingConfigRow = { config_key: 'global_admin_annual', category: 'global', data: { value: 51 } };
    await withServer(async (baseUrl) => {
      const res = await call(baseUrl, 'PUT', '/global_admin_annual', { role: 'admin', body: { data: { value: '51' } } });
      expect(res.status).toBe(400);
      expect(mockWrites).toEqual([]);
    });
  });

  test('whole-object PUT cannot silently DROP stored keys (raw-JSON editor path)', async () => {
    mockPricingConfigRow = {
      config_key: 'waveguard_tiers',
      category: 'waveguard',
      data: {
        bronze: { min_services: 1, discount: 0 },
        silver: { min_services: 2, discount: 0.10 },
        gold: { min_services: 3, discount: 0.15 },
        platinum: { min_services: 4, discount: 0.20 },
      },
    };
    await withServer(async (baseUrl) => {
      const emptied = await call(baseUrl, 'PUT', '/waveguard_tiers', { role: 'admin', body: { data: {} } });
      expect(emptied.status).toBe(400);
      expect(emptied.json.error).toMatch(/drops existing key/);
    });

    mockPricingConfigRow = {
      config_key: 'pest_base',
      category: 'pest',
      data: { base: 117, floor: 89, initial_roach: { german: [{ sqft: 2000, price: 275 }] } },
    };
    await withServer(async (baseUrl) => {
      const dropped = await call(baseUrl, 'PUT', '/pest_base', { role: 'admin', body: { data: { base: 117, floor: 89 } } });
      expect(dropped.status).toBe(400);
      expect(dropped.json.error).toMatch(/initial_roach/);
      expect(mockWrites).toEqual([]);
    });

    // Nested drop: initial_roach present but a stored species omitted.
    mockPricingConfigRow = {
      config_key: 'pest_base',
      category: 'pest',
      data: {
        base: 117,
        floor: 89,
        initial_roach: {
          regular: [{ sqft: null, price: 250 }],
          german: [{ sqft: 'Infinity', price: 350 }],
        },
      },
    };
    await withServer(async (baseUrl) => {
      const nested = await call(baseUrl, 'PUT', '/pest_base', {
        role: 'admin',
        body: { data: { base: 117, floor: 89, initial_roach: { german: [{ sqft: 'Infinity', price: 355 }] } } },
      });
      expect(nested.status).toBe(400);
      expect(nested.json.error).toMatch(/drops stored species regular/);
      expect(mockWrites).toEqual([]);
    });
  });

  test('shape mismatch (object replaced by string) rejects before write', async () => {
    mockPricingConfigRow = { config_key: 'pest_features', category: 'pest', data: { indoor: 15 } };
    await withServer(async (baseUrl) => {
      const res = await call(baseUrl, 'PUT', '/pest_features', { role: 'admin', body: { data: 'oops' } });
      expect(res.status).toBe(400);
      expect(res.json.error).toMatch(/shape mismatch/);
      expect(mockWrites).toEqual([]);
    });
  });

  test('a valid global write still lands and audits', async () => {
    mockPricingConfigRow = { config_key: 'global_labor_rate', category: 'global', data: { value: 35 } };
    await withServer(async (baseUrl) => {
      const res = await call(baseUrl, 'PUT', '/global_labor_rate', {
        role: 'admin',
        body: { data: { value: 38 }, reason: 'cost review' },
      });
      expect(res.status).toBe(200);
      expect(mockWrites.some((w) => w.table === 'pricing_config' && w.op === 'update')).toBe(true);
      expect(mockWrites.some((w) => w.table === 'pricing_config_audit' && w.op === 'insert')).toBe(true);
    });
  });
});

describe('a save names the value it started from', () => {
  const save = (baseUrl, data, expected) => call(baseUrl, 'PUT', '/global_labor_rate', { role: 'admin', body: { data, expected } });
  const configWrites = () => mockWrites.filter((w) => w.table === 'pricing_config');

  test.each([
    ['built on an older copy', { value: 35 }],
    ['from a page opened before saves named their starting value', undefined],
  ])('a save %s is refused: nothing is written and the stored value comes back', async (_from, expected) => {
    mockPricingConfigRow = { config_key: 'global_labor_rate', category: 'global', data: { value: 36 } };
    await withServer(async (baseUrl) => {
      const res = await save(baseUrl, { value: 38 }, expected);
      expect(res.status).toBe(409);
      expect(res.json).toEqual({ error: 'This setting changed after the screen read it. Nothing was saved.', data: { value: 36 } });
      expect(mockWrites).toEqual([]);
    });
  });

  test('two saves from the same copy cannot both land', async () => {
    const db = require('../models/db');
    const { transaction } = db;
    mockPricingConfigRow = { config_key: 'global_labor_rate', category: 'global', data: { value: 35 } };
    // Two transactions at the same moment. A write shows to others when its transaction ends,
    // and only `forUpdate()` makes a read wait for the one that holds the row.
    let begin;
    const both = new Promise((resolve) => { begin = resolve; });
    let running = 0;
    let rowFree = Promise.resolve();
    db.transaction = async (fn) => {
      let release = () => {};
      let written;
      const trx = (table) => {
        const builder = db(table);
        const { first, update } = builder;
        let wait;
        return Object.assign(builder, {
          forUpdate() { wait = rowFree; rowFree = new Promise((resolve) => { release = resolve; }); return builder; },
          async first() { await wait; return first(); },
          async update(payload) { if (table === 'pricing_config') written = payload; return update(payload); },
        });
      };
      running += 1;
      if (running === 2) begin();
      await both;
      try { return await fn(trx); } finally {
        if (written) mockPricingConfigRow = { ...mockPricingConfigRow, data: JSON.parse(written.data) };
        release();
      }
    };
    try {
      await withServer(async (baseUrl) => {
        const answers = await Promise.all([save(baseUrl, { value: 38 }, { value: 35 }), save(baseUrl, { value: 40 }, { value: 35 })]);
        expect(answers.map((res) => res.status).sort()).toEqual([200, 409]);
        expect(configWrites()).toHaveLength(1);
      });
    } finally { db.transaction = transaction; }
  });

  test('a save that starts from the stored value lands, in any key order, and returns what was stored', async () => {
    mockPricingConfigRow = { config_key: 'pest_features', category: 'pest', data: JSON.stringify({ indoor: 15, cage: 10 }) };
    await withServer(async (baseUrl) => {
      const res = await call(baseUrl, 'PUT', '/pest_features', { role: 'admin', body: { data: { indoor: 16, cage: 10 }, expected: { cage: 10, indoor: 15 } } });
      expect(res.status).toBe(200);
      expect(res.json).toEqual({ success: true, data: { indoor: 16, cage: 10 } });
      expect(JSON.parse(configWrites()[0].payload.data)).toEqual({ indoor: 16, cage: 10 });
    });
  });
});

// The Rodent WaveGuard policy lives in two tables. A save that names one field is completed from the stored row and written to both.
test.each([[1, ['update']], [0, ['update', 'insert']]])('a rodent policy save reaches both tables whole, with %i discount rule rows', async (rows, ops) => {
  const { schema } = require('../models/db');
  mockRuleRows = rows;
  mockPricingConfigRow = { config_key: 'rodent_waveguard', category: 'rodent', data: JSON.stringify({ tier_qualifier: false, exclude_from_pct_discount: false }) };
  schema.hasTable.mockImplementation(async (table) => table === 'service_discount_rules');
  try {
    await withServer(async (baseUrl) => {
      const res = await call(baseUrl, 'PUT', '/rodent_waveguard', { role: 'admin', body: { data: { exclude_from_pct_discount: true } } });
      expect(res.status).toBe(200);
    });
  } finally { schema.hasTable.mockResolvedValue(false); }
  const policy = { tier_qualifier: false, exclude_from_pct_discount: true };
  expect(JSON.parse(mockWrites.find((w) => w.table === 'pricing_config').payload.data)).toEqual(policy);
  const rules = mockWrites.filter((w) => w.table === 'service_discount_rules');
  expect(rules.map((w) => w.op)).toEqual(ops);
  rules.forEach((w) => expect(w.payload).toMatchObject(policy));
  if (rows === 0) expect(rules[1].payload.service_key).toBe('rodent_bait');
});

test.each(['/lawn-brackets', '/discount-rules', '/audit-log'])('a failed read of %s is an error, never an empty list', async (path) => {
  mockReadError = new Error('synthetic read failure');
  await withServer(async (baseUrl) => {
    const res = await call(baseUrl, 'GET', path, { role: 'admin' });
    expect(res.status).toBe(500);
    expect(res.json).toEqual({ error: 'synthetic read failure' });
  });
});

describe('/margin-check — honors the requested tier, costs are fully allocated', () => {
  test('bronze prices a single-service bundle; platinum prices four', async () => {
    await withServer(async (baseUrl) => {
      const bronze = await call(baseUrl, 'POST', '/margin-check', { role: 'admin', body: { waveguardTier: 'bronze' } });
      expect(bronze.json.waveguardTier).toBe('bronze');
      const bronzeServices = bronze.json.services.map((s) => s.service);
      expect(bronzeServices.some((s) => /lawn|mosquito|treeShrub|tree_shrub/i.test(s))).toBe(false);

      const platinum = await call(baseUrl, 'POST', '/margin-check', { role: 'admin', body: { waveguardTier: 'platinum' } });
      expect(platinum.json.waveguardTier).toBe('platinum');
      expect(platinum.json.services.length).toBeGreaterThan(bronze.json.services.length);
    });
  });

  test('an unknown tier falls back to gold instead of silently pricing platinum', async () => {
    await withServer(async (baseUrl) => {
      const res = await call(baseUrl, 'POST', '/margin-check', { role: 'admin', body: { waveguardTier: 'diamond' } });
      expect(res.json.waveguardTier).toBe('gold');
      expect(res.json.waveguardTierRequested).toBe('gold');
    });
  });

  test('the label is the ENGINE-derived tier, with requested/mismatch surfaced', async () => {
    await withServer(async (baseUrl) => {
      const res = await call(baseUrl, 'POST', '/margin-check', { role: 'admin', body: { waveguardTier: 'silver' } });
      // With default thresholds the two agree; the contract is that the
      // label always comes from the priced bundle, never just the request.
      expect(res.json.waveguardTierRequested).toBe('silver');
      expect(res.json.waveguardTier).toBe(String(res.json.waveGuard?.tier || 'silver').toLowerCase());
      expect(res.json.waveguardTierMismatch).toBe(res.json.waveguardTier !== 'silver');
    });
  });

  test('estimated cost includes the ADMIN_ANNUAL allocation (POLICY.md fully-allocated COGS)', async () => {
    await withServer(async (baseUrl) => {
      const res = await call(baseUrl, 'POST', '/margin-check', { role: 'admin', body: { waveguardTier: 'bronze' } });
      const pest = res.json.services.find((s) => /pest/i.test(s.service));
      expect(pest).toBeDefined();
      // Fallback COGS for quarterly pest: (labor 20min + material 6.34, the
      // engine's figure on the Crosscheck Plus bottle + drive 20min) × 4 visits,
      // PLUS the per-service-line admin allocation.
      const laborPerVisit = (GLOBAL.LABOR_RATE * 20) / 60;
      const drivePerVisit = (GLOBAL.LABOR_RATE * GLOBAL.DRIVE_TIME) / 60;
      const expected = Math.round((laborPerVisit + 6.34 + drivePerVisit) * 4 + GLOBAL.ADMIN_ANNUAL);
      expect(pest.estimatedCost).toBe(expected);
    });
  });
});

describe('price history reads', () => {
  it.each([
    ['/audit-log?limit=all', []], ['/audit-log?limit=30', [30]], ['/audit-log', [50]],
    ['/changelog?limit=all', []], ['/changelog?limit=900', [500]], ['/changelog', [100]],
  ])('GET %s asks the database for rows up to %j (none = every entry, for a search)', async (path, limits) => {
    const { status } = await withServer((baseUrl) => call(baseUrl, 'GET', path, { role: 'admin' }));
    expect(status).toBe(200);
    expect(mockLimits).toEqual(limits);
  });
});

describe('pricing-proposals mutations — same admin gate as direct pricing writes', () => {
  test('annual plan proposal aliases reject before approval or pricing writes', async () => {
    mockProposalRow = { id: 'p1', status: 'pending', config_key: 'termite_annual_plan.annualBase', current_value: 249, proposed_value: 279 };
    mockPricingConfigRow = { config_key: 'termite_annual_plan', category: 'termite', data: {
      setup_per_station: 30, annual_base: 249, annual_step: 50, bracket_stations: 5, bracket_floor: 10,
    } };
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/pricing-proposals/p1/approve`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-role': 'admin' }, body: '{}',
      });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/canonical snake_case/);
      expect(mockWrites).toEqual([]);
    });
  });

  test('technician cannot approve or reject a proposal (the queue is not a pricing-write side door)', async () => {
    await withServer(async (baseUrl) => {
      const approve = await fetch(`${baseUrl}/admin/pricing-proposals/p1/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-role': 'technician' },
        body: JSON.stringify({}),
      });
      expect(approve.status).toBe(403);

      const reject = await fetch(`${baseUrl}/admin/pricing-proposals/p1/reject`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-role': 'technician' },
        body: JSON.stringify({}),
      });
      expect(reject.status).toBe(403);
      expect(mockWrites).toEqual([]);
    });
  });

  test('approve runs the SAME key-specific range validation as PUT /:key on the prospective row', async () => {
    // Finite but wrong: margin floor of 35 (percent) instead of 0.35 (ratio).
    mockProposalRow = {
      id: 'p1',
      status: 'pending',
      config_key: 'global_margin_floor.value',
      current_value: 0.35,
      proposed_value: 35,
    };
    mockPricingConfigRow = { config_key: 'global_margin_floor', category: 'global', data: { value: 0.35 } };
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/pricing-proposals/p1/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-role': 'admin' },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toMatch(/fails pricing validation/);
      expect(mockWrites.filter((w) => w.table === 'pricing_config')).toEqual([]);
    });
  });

  test('approve refuses a non-numeric proposed_value before any write (jsonb null guard)', async () => {
    mockProposalRow = {
      id: 'p1',
      status: 'pending',
      config_key: 'pest_base.base',
      current_value: 117,
      proposed_value: 'abc',
    };
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/pricing-proposals/p1/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-role': 'admin' },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toMatch(/non-numeric proposed_value/);
      expect(mockWrites).toEqual([]);
    });
  });
});
