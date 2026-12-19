'use strict';

/**
 * Guard & integration tests for PR 2: Technician Estimate Tool upward-only price raises
 * (owner rulings 2026-12-19: 1A estimates only, no office approval or dollar cap on tech
 * raises, 3A counts toward pay, 4B strict raise-only for all logins).
 */

const {
  PriceRefusal,
  setupFor,
  priceQuote,
  buildLines,
} = require('../services/tech-estimate-price');
const {
  createQuote,
  _private: { requestFingerprint },
} = require('../services/tech-estimate-save');
const {
  canRaiseTechEstimatePrices,
  normalizeTechPriceRaises,
  assertNoRaiseOnActiveServices,
  buildRaisableLines,
  recordQuietRaiseActivity,
  ACTIVE_SERVICE_RAISE_BLOCKED_MESSAGE,
  TECH_RAISE_FORBIDDEN_MESSAGE,
} = require('../services/tech-estimate-price-raises');
const {
  generateEstimate,
} = require('../services/pricing-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { translateV2CallToV1Input } = require('../routes/property-lookup-v2');

function withPriceRaiseGate(value, fn) {
  const prev = process.env.GATE_ESTIMATE_PRICE_RAISE;
  if (value === undefined) delete process.env.GATE_ESTIMATE_PRICE_RAISE;
  else process.env.GATE_ESTIMATE_PRICE_RAISE = value;
  const restore = () => {
    if (prev === undefined) delete process.env.GATE_ESTIMATE_PRICE_RAISE;
    else process.env.GATE_ESTIMATE_PRICE_RAISE = prev;
  };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') return out.finally(restore);
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

const TECH_ALLOWED = { technicianId: '00000000-0000-4000-8000-000000000011', techRole: 'technician', techCanRaiseEstimatePrices: true };
const TECH_DENIED = { technicianId: '00000000-0000-4000-8000-000000000012', techRole: 'technician', techCanRaiseEstimatePrices: false };
const ADMIN_REQ = { technicianId: '00000000-0000-4000-8000-000000000001', techRole: 'admin', techCanRaiseEstimatePrices: false };

describe('tech estimate price raises — permissions & strict upward-only validation', () => {
  test('requires BOTH GATE_ESTIMATE_PRICE_RAISE=true AND per-tech switch (or admin)', () => {
    withPriceRaiseGate(undefined, () => {
      expect(canRaiseTechEstimatePrices(TECH_ALLOWED)).toBe(false);
      expect(canRaiseTechEstimatePrices(ADMIN_REQ)).toBe(false);
    });
    withPriceRaiseGate('true', () => {
      expect(canRaiseTechEstimatePrices(TECH_DENIED)).toBe(false);
      expect(canRaiseTechEstimatePrices(TECH_ALLOWED)).toBe(true);
      expect(canRaiseTechEstimatePrices(ADMIN_REQ)).toBe(true);
    });
  });

  test('fails closed (403) when a non-permitted tech or dark gate submits priceRaises', () => {
    const body = { pest_control: { raiseAmount: 20, reason: 'Heavy yard' } };
    withPriceRaiseGate(undefined, () => {
      expect(() => normalizeTechPriceRaises(body, { req: TECH_ALLOWED, keys: ['PEST'], PriceRefusal }))
        .toThrow(TECH_RAISE_FORBIDDEN_MESSAGE);
    });
    withPriceRaiseGate('true', () => {
      let err;
      try { normalizeTechPriceRaises(body, { req: TECH_DENIED, keys: ['PEST'], PriceRefusal }); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(PriceRefusal);
      expect(err.status).toBe(403);
      expect(err.extra.code).toBe('price_raise_forbidden');
    });
  });

  test('enforces strict upward-only raises (4B), required reason, and allowed service mapping (no termite_bait monitoring)', () => {
    withPriceRaiseGate('true', () => {
      // Lowering or flat replacement `price` field is refused.
      expect(() => normalizeTechPriceRaises(
        { pest_control: { price: 99, reason: 'Lower' } },
        { req: TECH_ALLOWED, keys: ['PEST'], PriceRefusal },
      )).toThrow(/only raise a price/i);

      // Zero or negative raiseAmount is refused.
      for (const bad of [0, -15, 'abc', NaN]) {
        expect(() => normalizeTechPriceRaises(
          { pest_control: { raiseAmount: bad, reason: 'Bad' } },
          { req: TECH_ALLOWED, keys: ['PEST'], PriceRefusal },
        )).toThrow(/only raise a price/i);
      }

      // Missing internal reason is refused.
      expect(() => normalizeTechPriceRaises(
        { pest_control: { raiseAmount: 20, reason: '   ' } },
        { req: TECH_ALLOWED, keys: ['PEST'], PriceRefusal },
      )).toThrow(/internal reason/i);

      // Termite monitoring key is refused; termite_bait_installation is accepted.
      expect(() => normalizeTechPriceRaises(
        { termite_bait: { raiseAmount: 20, reason: 'Monitoring' } },
        { req: TECH_ALLOWED, keys: ['TERMITE_BAIT'], PriceRefusal },
      )).toThrow(/cannot be raised/i);

      // Unselected service key is refused.
      expect(() => normalizeTechPriceRaises(
        { mosquito: { raiseAmount: 15, reason: 'Not selected' } },
        { req: TECH_ALLOWED, keys: ['PEST'], PriceRefusal },
      )).toThrow(/cannot be raised/i);

      // Valid uncapped raises on selected lines succeed cleanly.
      const normalized = normalizeTechPriceRaises(
        {
          pest_control: { raiseAmount: 45.555, reason: '  Heavy overgrowth  ' },
          termite_bait_installation: { raiseAmount: 500, reason: 'Rocky soil around slab' },
        },
        { req: TECH_ALLOWED, keys: ['PEST', 'TERMITE_BAIT'], PriceRefusal },
      );
      expect(normalized).toEqual({
        pest_control: { raiseAmount: 45.56, reason: 'Heavy overgrowth' },
        termite_bait_installation: { raiseAmount: 500, reason: 'Rocky soil around slab' },
      });
    });
  });

  test('blocks raising any recurring or termite install service the customer already holds active', () => {
    const active = new Set(['pest_control', 'termite_bait']);

    // Raising active pest_control -> blocked 400.
    let err;
    try {
      assertNoRaiseOnActiveServices({ pest_control: { raiseAmount: 20, reason: 'Extra' } }, active, PriceRefusal);
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PriceRefusal);
    expect(err.status).toBe(400);
    expect(err.message).toBe(ACTIVE_SERVICE_RAISE_BLOCKED_MESSAGE);
    expect(err.extra.code).toBe('active_service_raise_blocked');

    // Raising termite_bait_installation while termite_bait is active -> blocked 400.
    expect(() => assertNoRaiseOnActiveServices(
      { termite_bait_installation: { raiseAmount: 200, reason: 'Extra stations' } },
      active,
      PriceRefusal,
    )).toThrow(ACTIVE_SERVICE_RAISE_BLOCKED_MESSAGE);

    // Null active set (failed lookup) fails conservative on recurring/install raises.
    expect(() => assertNoRaiseOnActiveServices(
      { mosquito: { raiseAmount: 15, reason: 'Heavy yard' } },
      null,
      PriceRefusal,
    )).toThrow(ACTIVE_SERVICE_RAISE_BLOCKED_MESSAGE);

    // Non-active recurring service and one-time service remain raisable.
    expect(() => assertNoRaiseOnActiveServices(
      { mosquito: { raiseAmount: 15, reason: 'Heavy yard' }, one_time_pest: { raiseAmount: 50, reason: 'Heavy ants' } },
      active,
      PriceRefusal,
    )).not.toThrow();
  });
});

describe('tech estimate price raises — lines, raisable preview, fingerprint & quiet activity log', () => {
  const PROFILE = { homeSqFt: 2000, stories: 1, lotSqFt: 9000, propertyType: 'single_family' };

  test('buildLines surfaces perApp on recurring lines and buildRaisableLines marks active plans non-raisable', () => {
    const v1 = generateEstimate(translateV2CallToV1Input(PROFILE, ['PEST', 'MOSQUITO', 'TERMITE_BAIT'], {
      linePriceOverrides: {
        mosquito: { raiseAmount: 20, reason: 'Wooded lot' },
        termite_bait_installation: { raiseAmount: 250, reason: 'Concrete trenching' },
      },
    }));
    const mapped = mapV1ToLegacyShape(v1);
    const lines = buildLines(mapped);
    const pestLine = lines.find((l) => /pest/i.test(l.label));
    const mosqLine = lines.find((l) => /mosquito/i.test(l.label));
    expect(pestLine.perApp).toBeGreaterThan(0);
    expect(mosqLine.perApp).toBeGreaterThan(0);
    expect(mosqLine.priceRaised).toBe(true);
    expect(mosqLine.priceRaiseAmount).toBe(20);

    const raisable = buildRaisableLines(mapped, new Set(['pest_control']));
    const pestRaisable = raisable.find((r) => r.service === 'pest_control');
    const mosqRaisable = raisable.find((r) => r.service === 'mosquito');
    const termiteInstall = raisable.find((r) => r.service === 'termite_bait_installation');
    expect(pestRaisable).toMatchObject({ service: 'pest_control', raisable: false, blockedReason: 'active_plan' });
    expect(mosqRaisable).toMatchObject({ service: 'mosquito', unit: 'per_application', raisable: true, raiseAmount: 20, reason: 'Wooded lot' });
    expect(termiteInstall).toMatchObject({ service: 'termite_bait_installation', unit: 'installation', raisable: true, raiseAmount: 250, reason: 'Concrete trenching' });
  });

  test('requestFingerprint changes when priceRaises change, and stays byte-identical when absent', () => {
    const digest = 'a'.repeat(64);
    const base = { visitId: '00000000-0000-4000-8000-000000000009', services: ['PEST'], facts: { homeSqFt: 2000 } };
    const fpBase = requestFingerprint(base, digest);
    expect(requestFingerprint({ ...base, priceRaises: {} }, digest)).toBe(fpBase);
    const fpRaised = requestFingerprint({
      ...base,
      priceRaises: { pest_control: { raiseAmount: 20, reason: 'Heavy yard' } },
    }, digest);
    const fpRaisedOther = requestFingerprint({
      ...base,
      priceRaises: { pest_control: { raiseAmount: 25, reason: 'Heavy yard' } },
    }, digest);
    expect(fpRaised).not.toBe(fpBase);
    expect(fpRaisedOther).not.toBe(fpRaised);
  });

  test('recordQuietRaiseActivity writes a non-PII activity_log row with estimate_id null so draft deletes stay safe', async () => {
    const v1 = generateEstimate(translateV2CallToV1Input(PROFILE, ['PEST'], {
      linePriceOverrides: { pest_control: { raiseAmount: 25, reason: 'Extra perimeter' } },
    }));
    const inserts = [];
    const fakeDb = (table) => ({
      insert: async (row) => { inserts.push({ table, row }); },
    });
    await recordQuietRaiseActivity(fakeDb, TECH_ALLOWED, {
      created: true,
      estimate: {
        id: '00000000-0000-4000-8000-000000000099',
        customer_id: '00000000-0000-4000-8000-000000000088',
        estimate_data: { engineResult: v1 },
      },
    });
    expect(inserts).toHaveLength(1);
    expect(inserts[0].table).toBe('activity_log');
    expect(inserts[0].row.estimate_id).toBeNull();
    expect(inserts[0].row.action).toBe('tech_estimate_price_raised');
    expect(inserts[0].row.description).toContain('+$25');
    expect(JSON.parse(inserts[0].row.metadata)).toMatchObject({
      estimate_id: '00000000-0000-4000-8000-000000000099',
      technician_id: TECH_ALLOWED.technicianId,
    });
  });

  test('end-to-end persistence allows permitted tech raise without office-first hold and blocks non-permitted tech', async () => {
    const { resolveServerAuthoritativePricing, serverRecomputeFromEstimateData } = require('../services/admin-estimate-persistence');
    const engineInputs = translateV2CallToV1Input(PROFILE, ['PEST'], {
      linePriceOverrides: { pest_control: { raiseAmount: 20, reason: 'Heavy yard' } },
    });
    await withPriceRaiseGate('true', async () => {
      // Non-permitted tech (priceRaiseAllowed: false) fails closed at persistence layer too.
      await expect(resolveServerAuthoritativePricing({
        estimateData: { engineInputs },
        clientPreview: { monthlyTotal: 55, annualTotal: 660, onetimeTotal: 0 },
        quoteRequired: false,
        now: () => new Date(),
        recompute: serverRecomputeFromEstimateData,
        priceRaiseAllowed: false,
        enforcePriceRaisePolicy: true,
      })).rejects.toMatchObject({ code: 'ESTIMATE_PRICE_RAISE_FORBIDDEN', statusCode: 403, failClosed: true });

      // Permitted tech (priceRaiseAllowed: true) succeeds with server-authoritative raised total.
      const res = await resolveServerAuthoritativePricing({
        estimateData: { engineInputs },
        clientPreview: { monthlyTotal: 55, annualTotal: 660, onetimeTotal: 0 },
        quoteRequired: false,
        now: () => new Date(),
        recompute: serverRecomputeFromEstimateData,
        priceRaiseAllowed: true,
        enforcePriceRaisePolicy: true,
      });
      expect(res.audit.pricing_authority).toBe('SERVER');
      expect(res.totals.annualTotal).toBeGreaterThan(0);
    });
  });

  test('setupFor exposes canRaisePrices ONLY when gate is on (and canRaiseTechEstimatePrices gates per tech)', async () => {
    await withPriceRaiseGate(undefined, async () => {
      const res = await setupFor(ADMIN_REQ);
      expect(res.canRaisePrices).toBeUndefined();
    });
    await withPriceRaiseGate('true', async () => {
      const res = await setupFor(ADMIN_REQ);
      expect(res.canRaisePrices).toBe(true);
      expect(canRaiseTechEstimatePrices(TECH_DENIED)).toBe(false);
      expect(canRaiseTechEstimatePrices(TECH_ALLOWED)).toBe(true);
    });
  });
});

// Keep references used so lint stays clean.
expect(typeof priceQuote).toBe('function');
expect(typeof createQuote).toBe('function');
