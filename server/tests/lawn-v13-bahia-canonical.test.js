// ONE canonical bahia predicate (isBahiaGrass) and ONE planning map (plannedLawnTrack): a lawn recorded as D, d_bahia, Argentine
// or Pensacola is bahia everywhere, keeps that identity, and runs the same v13 program as every other lawn (owner 2026-12-30).
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const {
  isBahiaGrass, plannedLawnTrack,
} = require('../services/lawn-program');
const { resolveTrackKey, normalizeGrassType, loadCustomerGrassContext, recordedGrassNamesBahia } = require('../services/lawn-grass-context');
const { getProtocol, normalizeLawnTrack } = require('../services/protocol-reader');
const engine = require('../services/waveguard-plan-engine');
const { estimateHasBahiaLawn } = require('../services/estimate-bahia-review');
const { estimatePricingCacheKey } = require('../services/estimate-pricing-cache');

const BAHIA = ['D', 'd', 'd_bahia', 'D_Bahia', 'd-bahia', 'bahia', 'BAHIA', 'Bahia', 'bahiagrass', 'Argentine Bahia', 'Pensacola', 'Pensacola bahia'];
const NOT_BAHIA = ['A', 'B', 'C1', 'C2', 'st_augustine', 'St. Augustine', 'bermuda', 'zoysia', 'mixed', 'unknown', 'centipede', '', null, undefined];

afterEach(() => { delete process.env.GATE_LAWN_V13; });

describe('the canonical predicate', () => {
  test.each(BAHIA)('isBahiaGrass(%j) is true', (value) => expect(isBahiaGrass(value)).toBe(true));
  test.each(NOT_BAHIA)('isBahiaGrass(%j) is false', (value) => expect(isBahiaGrass(value)).toBe(false));

  test('gate on, bahia plans from the shared program; every other value and gate off are unchanged', () => {
    for (const value of [...BAHIA, ...NOT_BAHIA]) expect(plannedLawnTrack(value)).toBe(value);
    process.env.GATE_LAWN_V13 = 'true';
    for (const value of BAHIA) expect(plannedLawnTrack(value)).toBe('st_augustine');
    for (const value of NOT_BAHIA) expect(plannedLawnTrack(value)).toBe(value);
  });
});

describe('grass context (C)', () => {
  test.each(BAHIA)('normalizeGrassType(%j) is bahia', (value) => expect(normalizeGrassType(value)).toBe('bahia'));

  // The lawn keeps its bahia identity (warnings, historical readers); only planning maps it.
  test.each(BAHIA)('gate on: %j recorded as the track key or the legacy lawn text is a bahia lawn', async (code) => {
    process.env.GATE_LAWN_V13 = 'true';
    expect(recordedGrassNamesBahia({ track_key: code }, null)).toBe(true);
    expect(recordedGrassNamesBahia(null, code)).toBe(true);
    const fakeKnex = (table) => {
      const row = table === 'customer_turf_profiles' ? null : { lawn_type: code };
      const b = { where: () => b, first: () => Promise.resolve(row), catch: () => b };
      b.then = (resolve) => Promise.resolve(row).then(resolve);
      return b;
    };
    const ctx = await loadCustomerGrassContext('cust-1', fakeKnex);
    expect(ctx).toMatchObject({ grassType: 'bahia', trackKey: 'bahia' });
    expect(ctx).not.toHaveProperty('noProgram');
    // a recorded profile outranks the legacy text
    expect(recordedGrassNamesBahia({ grass_type: 'zoysia' }, code)).toBe(false);
  });

  test.each(['D', 'D_Bahia', 'bahia'])('a profile that names Bahia only by its track (%s) beats older customer text', async (code) => {
    const rows = { customer_turf_profiles: { track_key: code, grass_type: null }, customers: { lawn_type: 'St. Augustine' } };
    const fakeKnex = (table) => ({ where() { return this; }, first: async () => rows[table] });
    expect(await loadCustomerGrassContext('cust-1', fakeKnex)).toMatchObject({ grassType: 'bahia', trackKey: 'bahia', grassTypeSource: null });
  });

  test('gate on: the track identity is unchanged by the gate', () => {
    process.env.GATE_LAWN_V13 = 'true';
    expect(resolveTrackKey('bahia', null)).toBe('bahia');
    expect(resolveTrackKey(null, 'bahia')).toBe('bahia');
    expect(resolveTrackKey('st_augustine', 'bahia')).toBe('st_augustine');
    expect(resolveTrackKey('D', null)).toBe('bahia');
    expect(resolveTrackKey('C2_Zoysia', null)).toBeNull();
  });

  test('gate off: a D legacy lawn text or track code resolves to the old bahia track', () => {
    expect(resolveTrackKey(null, normalizeGrassType('D'))).toBe('bahia');
    expect(resolveTrackKey('D', null)).toBe('bahia');
  });
});

describe('plan engine', () => {
  const date = new Date(Date.UTC(2026, 1, 15, 16));
  test.each(BAHIA)('gate on: %j in track_key or grass_type, or legacy text, plans the visit a St. Augustine lawn plans', (code) => {
    process.env.GATE_LAWN_V13 = 'true';
    const plain = engine.selectProtocolVisit({ grass_type: 'st_augustine' }, date, null);
    expect(plain).toMatchObject({ trackKey: 'st_augustine', visit: { month: 'Feb' } });
    for (const [profile, legacy] of [[{ track_key: code }, null], [{ grass_type: code, track_key: 'st_augustine' }, null], [{ grass_type: code }, null], [null, code]]) {
      expect(engine.selectProtocolVisit(profile, date, legacy)).toEqual(plain);
    }
  });
});

describe('protocol reader', () => {
  test.each(BAHIA)('gate on: %j answers with the one lawn program', (code) => {
    process.env.GATE_LAWN_V13 = 'true';
    expect(normalizeLawnTrack(code)).toBe('st_augustine');
    const { grass, product_warnings: warnings, ...program } = getProtocol({ service_type: 'lawn', lawn_track: code });
    expect(program).toEqual(getProtocol({ service_type: 'lawn', lawn_track: 'st_augustine' }));
    expect({ grass, celsius: warnings.some((line) => /Celsius WG: NOT labeled for Bahiagrass/.test(line)) }).toEqual({ grass: 'bahia', celsius: true });
  });
});

describe('the grass a stored estimate records', () => {
  test.each(BAHIA)('%j on a lawn line is a bahia lawn plan', (code) => {
    expect(estimateHasBahiaLawn({ engineInputs: { services: { lawn: { track: code } } } })).toBe(true);
    expect(estimateHasBahiaLawn({ inputs: { svcLawn: true, grassType: code } })).toBe(true);
  });
  test.each(NOT_BAHIA.filter(Boolean))('%j is not', (code) => {
    expect(estimateHasBahiaLawn({ engineInputs: { services: { lawn: { track: code } } } })).toBe(false);
  });
});

describe('pricing follows the same predicate', () => {
  const { priceLawnCare } = require('../services/pricing-engine/service-pricing');
  test.each(BAHIA)('gate on: track %s prices with no review', (track) => {
    process.env.GATE_LAWN_V13 = 'true';
    expect(priceLawnCare({ turfSf: 4500, turfConfidence: 'HIGH' }, { track, legacyBahiaLawnPrice: false })).toMatchObject({ track: 'bahia', requiresManualReview: false, manualReviewReasons: [] });
  });
});

describe('what naming Bahia does not change', () => {
  const { priceLawnCare } = require('../services/pricing-engine/service-pricing');
  const price = (track, options) => priceLawnCare({ turfSf: 4500, turfConfidence: 'HIGH' }, { track, legacyBahiaLawnPrice: false, ...options });
  test('a Bahia name costs what St. Augustine costs; a quote saved before keeps its review; another grass named too is still reviewed', () => {
    process.env.GATE_LAWN_V13 = 'true';
    expect(price('Pensacola').annual).toBe(price('st_augustine').annual);
    expect(price('Pensacola', { legacyBahiaLawnPrice: true })).toMatchObject({ track: 'st_augustine', requiresManualReview: true });
    for (const other of ['St. Augustine with Bahia patches', 'Bahia / Paspalum', 'Palmetto with Bahia patches', 'paspalum']) expect(price(other)).toMatchObject({ track: 'st_augustine', requiresManualReview: true });
  });

  // A saved one-time quote carries only the one-lane stamp, so its anchor must read the grass as it did when it was sold.
  test.each(['oneTimeLawn', 'lawnPestControl'])('a saved %s quote keeps its price whatever name for Bahia it holds', (service) => {
    const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
    const total = (track) => {
      const { lineItems } = generateEstimate({ homeSqFt: 2000, lotSqFt: 9000, measuredTurfSf: 4500, legacyLawnOneLane: true, legacyBahiaLawnPrice: true, services: { [service]: { track, treatmentType: 'weed' } } });
      return lineItems.map((line) => [line.service, line.price]);
    };
    expect(total('st_augustine')[0][1]).toBeGreaterThan(0);
    for (const name of ['D_Bahia', 'Pensacola', 'bahiagrass']) expect(total(name)).toEqual(total('paspalum'));
  });

  test('a St. Augustine lawn with Bahia patches is answered as St. Augustine: keep off the patches, no whole-lawn replacement', () => {
    process.env.GATE_LAWN_V13 = 'true';
    const { grass, product_warnings: warnings } = getProtocol({ service_type: 'lawn', lawn_track: 'St. Augustine with Bahia patches' });
    expect(grass).toBe('st_augustine');
    expect(warnings.join(' ')).toMatch(/Celsius WG: NOT labeled for Bahiagrass/);
    expect(warnings.join(' ')).not.toMatch(/Use Three-Way/);
  });
});

describe('the written instructions in the library', () => {
  const protocols = require('../config/protocols.json');
  const { resolveServiceProtocol } = require('../services/protocol-service-library');
  const sop = (grass) => resolveServiceProtocol({ id: 'x', service_key: 'lawn_care_monthly', name: 'Lawn Care', category: 'lawn_care' }, protocols, { month: '4', grass });
  test('asked for a Bahia lawn, they are headed Bahia, warn first, and their PDF link keeps the grass', () => {
    process.env.GATE_LAWN_V13 = 'true';
    const [bahia, plain] = [sop('bahia'), sop('st_augustine')];
    expect(bahia.program.name).toMatch(/\(Bahia\)$/);
    expect(bahia.program.safety_rules[0]).toMatch(/^Celsius WG and Blindside: Not on Bahia\./);
    expect(bahia.pdfUrl).toContain('grass=bahia');
    expect(bahia.step).toEqual(plain.step);
    expect(JSON.stringify(plain)).not.toMatch(/Not on Bahia|grass=/);
  });
});

describe('estimate pricing cache key (F)', () => {
  test('the gate state is part of the key, so unsetting it takes effect on the next read', () => {
    const estimate = { id: 'est-1', updated_at: '2026-10-06T12:00:00Z' };
    const off = estimatePricingCacheKey(estimate);
    process.env.GATE_LAWN_V13 = 'true';
    const on = estimatePricingCacheKey(estimate);
    expect(on).not.toBe(off);
    delete process.env.GATE_LAWN_V13;
    expect(estimatePricingCacheKey(estimate)).toBe(off);
    // a row with no version still keys on the gate, and clearing by id still reaches both
    expect(estimatePricingCacheKey({ id: 'est-2' })).toBe('est-2');
    process.env.GATE_LAWN_V13 = 'true';
    expect(estimatePricingCacheKey({ id: 'est-2' })).toBe('est-2:lawn-v13');
  });

  test('a cached bundle built with the gate on is not served once the gate is unset', () => {
    const { setEstimatePricingCache, getEstimatePricingCache, clearEstimatePricingCache } = require('../services/estimate-pricing-cache');
    const estimate = { id: 'est-3', updated_at: '2026-10-06T12:00:00Z' };
    process.env.GATE_LAWN_V13 = 'true';
    setEstimatePricingCache(estimate, { reviewed: true });
    expect(getEstimatePricingCache(estimate)).toEqual({ reviewed: true });
    delete process.env.GATE_LAWN_V13;
    expect(getEstimatePricingCache(estimate)).toBeNull();
    clearEstimatePricingCache('est-3');
    process.env.GATE_LAWN_V13 = 'true';
    expect(getEstimatePricingCache(estimate)).toBeNull();
  });
});
