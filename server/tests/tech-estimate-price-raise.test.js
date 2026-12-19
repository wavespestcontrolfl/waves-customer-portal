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
  loadActiveCustomerServiceKeys,
  assertNoRaiseOnActiveServices,
  recheckActiveServicesUnderLock,
  buildRaisableLines,
  recordQuietRaiseActivity,
  ACTIVE_SERVICE_RAISE_BLOCKED_MESSAGE,
  COVERAGE_UNVERIFIED_MESSAGE,
  TECH_RAISE_FORBIDDEN_MESSAGE,
} = require('../services/tech-estimate-price-raises');
const sendTool = require('../services/tech-estimate-send');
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

      // Zero, negative, non-numeric, boolean, array, and object raiseAmounts are refused before numeric coercion.
      for (const bad of [0, -15, 'abc', NaN, true, false, [20], { valueOf: () => 20 }, null, '']) {
        expect(() => normalizeTechPriceRaises(
          { pest_control: { raiseAmount: bad, reason: 'Bad' } },
          { req: TECH_ALLOWED, keys: ['PEST'], PriceRefusal },
        )).toThrow(/only raise a price/i);
      }
      // Valid decimal string raiseAmount is accepted cleanly.
      expect(normalizeTechPriceRaises(
        { pest_control: { raiseAmount: '22.50', reason: 'Tall brush' } },
        { req: TECH_ALLOWED, keys: ['PEST'], PriceRefusal },
      )).toEqual({ pest_control: { raiseAmount: 22.5, reason: 'Tall brush' } });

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

    // Null active set (failed lookup) fails conservative on recurring/install raises with distinct unverified message/code.
    let unverifiedErr;
    try {
      assertNoRaiseOnActiveServices({ mosquito: { raiseAmount: 15, reason: 'Heavy yard' } }, null, PriceRefusal);
    } catch (e) { unverifiedErr = e; }
    expect(unverifiedErr).toBeInstanceOf(PriceRefusal);
    expect(unverifiedErr.status).toBe(400);
    expect(unverifiedErr.message).toBe(COVERAGE_UNVERIFIED_MESSAGE);
    expect(unverifiedErr.extra.code).toBe('active_plan_unverified');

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
    // WaveGuard multi-service discount: displayed perApp matches net annual / visitsPerYear, while raisableLines keeps list price.
    const rawPest = mapped.recurring.services.find((s) => s.service === 'pest_control');
    expect(pestLine.perApp).toBe(Math.round((rawPest.annualAfterDiscount / rawPest.visitsPerYear) * 100) / 100);
    expect(pestLine.perApp).toBeLessThan(rawPest.perTreatment);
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

    // Unknown coverage (null) distinguishes coverage_unavailable from confirmed active_plan.
    const unverifiedRaisable = buildRaisableLines(mapped, null, ['PEST']);
    expect(unverifiedRaisable[0]).toMatchObject({ service: 'pest_control', raisable: false, blockedReason: 'coverage_unavailable' });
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

  test('P0 + P1-1 + P1-2: active-plan check reuses full tech-addon-prompt coverage, fails closed on legacy monthly_rate without ledger, enforces requireSharedLocality, and skips one-time raises', async () => {
    const wg = require('../services/waveguard-existing-services');
    const ledger = require('../services/plan-rate-ledger');
    const coverage = require('../services/tech-addon-prompt');
    const catSpy = jest.spyOn(wg, 'loadCatalogFieldsByRowId').mockResolvedValue(new Map());
    const liveSpy = jest.spyOn(coverage, 'loadScopedLiveRows').mockResolvedValue([]);
    const offCalSpy = jest.spyOn(coverage, 'loadScopedOffCalendarRows').mockResolvedValue([]);
    const ongoingSpy = jest.spyOn(coverage, 'loadScopedOngoingRootRows').mockResolvedValue([]);
    const addonSpy = jest.spyOn(coverage, 'loadScopedVisitAddonKeys').mockResolvedValue(['mosquito']);
    const prepaySpy = jest.spyOn(coverage, 'loadActivePrepayCoveredFamilies').mockResolvedValue(['rodent_bait']);
    const holdSpy = jest.spyOn(coverage, 'loadActivePlanHoldFamilies').mockResolvedValue(['termite_bait']);
    const ledgerSpy = jest.spyOn(ledger, 'loadComponents').mockResolvedValue([
      { family_key: 'pest', monthly_rate: 45 },
    ]);
    let customerRow = { id: 'cust-1', active: true, monthly_rate: 45, address_line1: '100 Sample St', address_line2: null, city: 'Bradenton', zip: '34205' };
    const lockOrder = [];
    const fakeTrx = (table) => ({
      where: () => ({
        whereNull: () => ({ first: async () => customerRow }),
        forUpdate: () => ({ first: async () => { lockOrder.push(`forUpdate:${table}`); return { id: 'cust-1' }; } }),
        first: async () => customerRow,
      }),
    });
    fakeTrx.raw = async (sql) => { lockOrder.push(`raw:${sql.includes('advisory') ? 'advisory' : 'other'}`); };

    try {
      // Merges ledger (pest_control), visit add-on (mosquito), annual prepay (rodent_bait), and plan hold (termite_bait).
      const active = await loadActiveCustomerServiceKeys(
        fakeTrx,
        { customerId: 'cust-1', address: '100 Sample St, Bradenton, FL 34205' },
        { failClosed: true, PriceRefusal },
      );
      expect(liveSpy).toHaveBeenCalledWith(fakeTrx, 'cust-1', expect.objectContaining({
        streetScope: expect.objectContaining({ requireSharedLocality: true }),
      }));
      expect(ledgerSpy).toHaveBeenCalledWith(fakeTrx, 'cust-1', { strictProbe: true });
      expect([...active].sort()).toEqual(['mosquito', 'pest_control', 'rodent_bait', 'termite_bait']);

      // Under-lock recheck acquires customer-comms advisory lock BEFORE customers FOR UPDATE, and refuses with 409.
      await expect(recheckActiveServicesUnderLock(fakeTrx, {
        customerId: 'cust-1',
        address: '100 Sample St, Bradenton, FL 34205',
        raises: { pest_control: { raiseAmount: 20, reason: 'Heavy yard' } },
        PriceRefusal,
        blockedStatus: 409,
      })).rejects.toMatchObject({ status: 409, extra: { code: 'active_service_raise_blocked' } });
      expect(lockOrder).toEqual(['raw:advisory', 'forUpdate:customers']);

      // One-time raises skip mandatory ownership locking/checks altogether!
      lockOrder.length = 0;
      await expect(recheckActiveServicesUnderLock(fakeTrx, {
        customerId: 'cust-1',
        address: '100 Sample St', // even missing locality does NOT block a one-time raise
        raises: { one_time_pest: { raiseAmount: 50, reason: 'Heavy infestation' } },
        PriceRefusal,
        blockedStatus: 409,
      })).resolves.toBeUndefined();
      expect(lockOrder).toEqual([]);

      // Legacy positive customer.monthly_rate with NO ledger rows -> ambiguous billing -> returns null (fail-closed for recurring/install).
      ledgerSpy.mockResolvedValueOnce([]);
      customerRow = { ...customerRow, monthly_rate: 89 };
      const ambiguous = await loadActiveCustomerServiceKeys(
        fakeTrx,
        { customerId: 'cust-1', address: '100 Sample St, Bradenton, FL 34205' },
        { failClosed: true, PriceRefusal },
      );
      expect(ambiguous).toBeNull();
      expect(() => assertNoRaiseOnActiveServices({ pest_control: { raiseAmount: 10, reason: 'x' } }, ambiguous, PriceRefusal))
        .toThrow(COVERAGE_UNVERIFIED_MESSAGE);

      // Missing locality fails closed (503 when failClosed=true; conservative null on preview).
      await expect(loadActiveCustomerServiceKeys(
        fakeTrx,
        { customerId: 'cust-1', address: '100 Sample St' },
        { failClosed: true, PriceRefusal },
      )).rejects.toMatchObject({ status: 503 });
      expect(await loadActiveCustomerServiceKeys(
        fakeTrx,
        { customerId: 'cust-1', address: '100 Sample St' },
        { failClosed: false, PriceRefusal },
      )).toBeNull();
    } finally {
      catSpy.mockRestore();
      liveSpy.mockRestore();
      offCalSpy.mockRestore();
      ongoingSpy.mockRestore();
      addonSpy.mockRestore();
      prepaySpy.mockRestore();
      holdSpy.mockRestore();
      ledgerSpy.mockRestore();
    }
  });

  test('P1-3: buildRaisableLines filters out engine-only rows like rodent_bait_setup that the tech API rejects', () => {
    const v1 = generateEstimate(translateV2CallToV1Input(PROFILE, ['RODENT_BAIT'], {}));
    const mapped = mapV1ToLegacyShape(v1);
    const raisable = buildRaisableLines(mapped, new Set(), ['RODENT_BAIT']);
    expect(raisable.map((r) => r.service)).toEqual(['rodent_bait']);
    expect(raisable.some((r) => r.service === 'rodent_bait_setup')).toBe(false);
  });

  test('P0 + P1 send-time guard: unlinked prospect draft uses strict ZIP address lookup, refuses uncertain matches, and routes conflicts to office coverage review (not send-failed)', async () => {
    const knownCaller = require('../utils/known-caller-phone');
    const addrMatch = require('../services/customer-address-match');
    const raisesSvc = require('../services/tech-estimate-price-raises');
    const bell = require('../services/tech-estimate-office-bell');
    const v1 = generateEstimate(translateV2CallToV1Input(PROFILE, ['PEST'], {
      linePriceOverrides: { pest_control: { raiseAmount: 25, reason: 'Heavy yard' } },
    }));
    const prospectRow = {
      id: '00000000-0000-4000-8000-000000000077',
      customer_id: null,
      customer_phone: '(941) 555-0142',
      address: '100 Sample St, Bradenton, FL 34205',
      estimate_data: { engineResult: v1 },
    };

    const phoneSpy = jest.spyOn(knownCaller, 'knownCallerCustomers').mockResolvedValue([{ id: 'cust-b' }, { id: 'cust-a' }]);
    const addrSpy = jest.spyOn(addrMatch, 'findCustomersAtAddress').mockResolvedValue([{ id: 'cust-c', exactMatch: true }]);
    const verifySpy = jest.spyOn(raisesSvc, 'verifyActiveServicesForRaise').mockImplementation(async (_trx, { customerId }) => {
      if (customerId === 'cust-b') {
        throw new PriceRefusal(409, ACTIVE_SERVICE_RAISE_BLOCKED_MESSAGE, { code: 'active_service_raise_blocked' });
      }
    });

    try {
      // Uses strict address lookup with the property's 5-digit ZIP and collects/sorts exact matches.
      const candidates = await sendTool._private.resolveRaiseOwnerCandidates({}, prospectRow);
      expect(addrSpy).toHaveBeenCalledWith({}, prospectRow.address, { strict: true, zip: '34205' });
      expect(candidates).toEqual({ customerIds: ['cust-a', 'cust-b', 'cust-c'], uncertain: false });

      // Blocks send with generic office_first (no customer-plan leak) and flags ctx.raiseCoverageReview (NOT office_sends).
      const ctx = { row: prospectRow, raiseCoverageReview: false };
      await expect(sendTool._private.verifyLockedRowRaiseOwnership(
        {},
        prospectRow,
        new Set(['cust-a', 'cust-b', 'cust-c']),
        ctx,
      )).rejects.toMatchObject({ status: 409, extra: { code: 'office_first' } });
      expect(ctx.raiseCoverageReview).toBe(true);
      expect(verifySpy).toHaveBeenCalledWith({}, expect.objectContaining({ customerId: 'cust-a', blockedStatus: 409 }));
      expect(verifySpy).toHaveBeenCalledWith({}, expect.objectContaining({ customerId: 'cust-b', blockedStatus: 409 }));

      // Near/uncertain strict address match or ADDRESS_UNCHECKABLE fails closed to office coverage review.
      addrSpy.mockResolvedValueOnce([{ id: 'cust-near', exactMatch: false }]);
      const nearCtx = { row: prospectRow, raiseCoverageReview: false };
      await expect(sendTool._private.verifyLockedRowRaiseOwnership(
        {},
        prospectRow,
        new Set(['cust-a', 'cust-b']),
        nearCtx,
      )).rejects.toMatchObject({ status: 409, extra: { code: 'office_first' } });
      expect(nearCtx.raiseCoverageReview).toBe(true);

      addrSpy.mockRejectedValueOnce(Object.assign(new Error('cap filled'), { code: addrMatch.ADDRESS_UNCHECKABLE }));
      const uncheckableCtx = { row: prospectRow, raiseCoverageReview: false };
      await expect(sendTool._private.verifyLockedRowRaiseOwnership(
        {},
        prospectRow,
        new Set(['cust-a', 'cust-b']),
        uncheckableCtx,
      )).rejects.toMatchObject({ status: 409, extra: { code: 'office_first' } });
      expect(uncheckableCtx.raiseCoverageReview).toBe(true);

      // New customer appearing between peek lock and estimate lock triggers safe 409 retry.
      await expect(sendTool._private.verifyLockedRowRaiseOwnership(
        {},
        prospectRow,
        new Set(['cust-a']),
      )).rejects.toMatchObject({ status: 409, message: /Estimate changed while preparing send/i });

      // Linked route customer surfaces direct active_service_raise_blocked 409.
      const linkedRow = { ...prospectRow, customer_id: 'cust-b' };
      await expect(sendTool._private.verifyLockedRowRaiseOwnership(
        {},
        linkedRow,
        new Set(['cust-b']),
      )).rejects.toMatchObject({ status: 409, extra: { code: 'active_service_raise_blocked' } });

      // Dedicated office review bell helper exists and stays distinct from ringSendFailed.
      expect(typeof bell.ringRaiseCoverageReview).toBe('function');
    } finally {
      phoneSpy.mockRestore();
      addrSpy.mockRestore();
      verifySpy.mockRestore();
    }
  });
});

// Keep references used so lint stays clean.
expect(typeof priceQuote).toBe('function');
expect(typeof createQuote).toBe('function');
