/**
 * Decision #2 — server is authoritative on the persisted/billed price.
 *
 * Covers: recompute corrects an inflated client preview, the embedded blob is
 * overwritten to agree with the columns, drift is recorded, the fail-open path
 * is loud (CLIENT_FALLBACK + logger.error), quote-required estimates are exempt,
 * and a real end-to-end recompute through the actual engine.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn(async () => ({})) }));

const {
  createOrReuseAdminEstimate,
  serverRecomputeFromEstimateData,
  resolveServerAuthoritativePricing,
  compareClientToServer,
} = require('../services/admin-estimate-persistence');
const logger = require('../services/logger');
const { clearAllEstimatePricingCache } = require('../services/estimate-pricing-cache');

// Minimal mock transaction that captures the inserted estimate row.
function makeDatabase() {
  const inserts = [];
  let stored = null;
  const trx = (table) => ({
    where() {
      return { forUpdate() { return this; }, first: async () => null };
    },
    insert(row) {
      inserts.push({ table, row });
      if (table === 'estimates') {
        stored = { id: 'estimate-new', status: 'draft', ...row };
        return { returning: async () => [stored] };
      }
      return Promise.resolve([row]);
    },
  });
  // The save's contact-pair advisory lock (#4667) is a raw statement.
  trx.raw = async () => undefined;
  return { database: { transaction: async (cb) => cb(trx) }, inserts, getInsert: () => inserts.find((i) => i.table === 'estimates') };
}

// Engine input shape accepted by generateEstimate (mirrors lawn-pricing-followup baseInput).
function baseInput(overrides = {}) {
  return {
    homeSqFt: 2000,
    stories: 1,
    lotSqFt: 10000,
    propertyType: 'single_family',
    features: { shrubs: 'moderate', trees: 'moderate', complexity: 'standard' },
    services: {},
    paymentMethod: 'card',
    ...overrides,
  };
}

const NOW = () => new Date('2026-05-28T08:00:00Z');

function baseBody(overrides = {}) {
  return {
    address: '123 Palm Ave',
    customerName: 'Van Lee',
    customerPhone: '(941) 555-0101',
    customerEmail: 'van@example.com',
    leadId: null,
    customerId: null,
    estimateData: {},
    monthlyTotal: 0,
    annualTotal: 0,
    onetimeTotal: 0,
    waveguardTier: 'Bronze',
    notes: '',
    satelliteUrl: null,
    showOneTimeOption: false,
    billByInvoice: false,
    ...overrides,
  };
}

// A server result in the legacy shape deriveTotalsFromEstimateData understands.
function serverResultMonthly(monthly, annual) {
  return {
    recurring: { grandTotal: monthly, monthlyTotal: monthly, annualTotal: annual, services: [{ service: 'lawn_care', name: 'Lawn Care', mo: monthly }] },
    oneTime: { total: 0 },
    totals: { year2: annual, year2mo: monthly },
  };
}

describe('compareClientToServer', () => {
  it('flags drift on a meaningful annual delta and ignores sub-cent monthly rounding', () => {
    const drift = compareClientToServer({ annualTotal: 1376, monthlyTotal: 114.67, onetimeTotal: 0 }, { annualTotal: 828, monthlyTotal: 69, onetimeTotal: 0 }, NOW);
    expect(drift.hasDrift).toBe(true);
    expect(drift.annualDelta).toBe(-548);
    expect(drift.pctAnnual).toBeCloseTo(-0.3983, 4);
    expect(drift.computedAt).toBe('2026-05-28T08:00:00.000Z');
  });
  it('reports no drift when totals match', () => {
    const drift = compareClientToServer({ annualTotal: 828, monthlyTotal: 69, onetimeTotal: 0 }, { annualTotal: 828, monthlyTotal: 69, onetimeTotal: 0 }, NOW);
    expect(drift.hasDrift).toBe(false);
    expect(drift.annualDelta).toBe(0);
  });
});

describe('serverRecomputeFromEstimateData', () => {
  it('returns NO_INPUTS when there is nothing replayable', async () => {
    expect(await serverRecomputeFromEstimateData({})).toEqual({ recomputed: false, reason: 'NO_INPUTS' });
    expect(await serverRecomputeFromEstimateData(null)).toEqual({ recomputed: false, reason: 'NO_INPUTS' });
  });

  it('replays engineRequest through the injected adapter + engine', async () => {
    const translateV2CallToV1Input = jest.fn(() => baseInput({ services: { lawn: { track: 'st_augustine', lawnFreq: 9 } } }));
    const generateEstimate = jest.fn(() => ({ lineItems: [{ service: 'lawn_care', monthly: 69, annual: 828 }] }));
    const mapV1ToLegacyShape = jest.fn(() => serverResultMonthly(69, 828));
    const res = await serverRecomputeFromEstimateData(
      { engineRequest: { profile: { lotSqFt: 10000 }, selectedServices: ['LAWN'], options: { grassType: 'st_augustine', lawnFreq: 9 } } },
      { translateV2CallToV1Input, generateEstimate, mapV1ToLegacyShape, needsSync: () => false },
    );
    expect(translateV2CallToV1Input).toHaveBeenCalled();
    expect(res.recomputed).toBe(true);
    expect(res.source).toBe('ENGINE_REQUEST');
    expect(res.serverTotals).toMatchObject({ monthlyTotal: 69, annualTotal: 828, onetimeTotal: 0 });
  });

  it('returns ENGINE_ERROR (not throw) when the engine throws', async () => {
    const res = await serverRecomputeFromEstimateData(
      { engineInputs: baseInput({ services: { lawn: { track: 'st_augustine', lawnFreq: 9 } } }) },
      { generateEstimate: () => { throw new Error('boom'); }, needsSync: () => false },
    );
    expect(res.recomputed).toBe(false);
    expect(res.reason).toBe('ENGINE_ERROR');
    expect(res.error.message).toBe('boom');
  });

  it('re-injects the stored operator price adjustment as the engine manualDiscount', async () => {
    const generateEstimate = jest.fn(() => ({ lineItems: [] }));
    const mapV1ToLegacyShape = jest.fn(() => serverResultMonthly(60, 720));
    const res = await serverRecomputeFromEstimateData(
      {
        engineInputs: baseInput({ services: { lawn: { track: 'st_augustine', lawnFreq: 9 } } }),
        operatorPriceAdjustment: {
          type: 'FIXED',
          value: 84,
          label: 'Neighbor match',
          internalReason: 'matching next door',
          floorBreachAcknowledged: true,
          waiveSetupFee: false,
        },
      },
      { generateEstimate, mapV1ToLegacyShape, needsSync: () => false },
    );
    expect(res.recomputed).toBe(true);
    const injected = generateEstimate.mock.calls[0][0].manualDiscount;
    expect(injected).toMatchObject({
      source: 'agent_operator',
      type: 'FIXED',
      value: 84,
      label: 'Neighbor match',
      eligibilityConfirmed: true,
      floorBreachAcknowledged: true,
    });
    // Audit-only text never enters the engine input — replayed summaries echo it.
    expect(injected.internalReason).toBeUndefined();
  });

  it('keeps a manualDiscount already stored in the inputs and skips waiver-only adjustments', async () => {
    const generateEstimate = jest.fn(() => ({ lineItems: [] }));
    const mapV1ToLegacyShape = jest.fn(() => serverResultMonthly(60, 720));
    await serverRecomputeFromEstimateData(
      {
        engineInputs: baseInput({
          manualDiscount: { type: 'PERCENT', value: 10, label: 'Admin editor' },
          services: { lawn: { track: 'st_augustine', lawnFreq: 9 } },
        }),
        operatorPriceAdjustment: { type: 'FIXED', value: 84, label: 'Operator' },
      },
      { generateEstimate, mapV1ToLegacyShape, needsSync: () => false },
    );
    expect(generateEstimate.mock.calls[0][0].manualDiscount)
      .toMatchObject({ type: 'PERCENT', value: 10, label: 'Admin editor' });

    await serverRecomputeFromEstimateData(
      {
        engineInputs: baseInput({ services: { lawn: { track: 'st_augustine', lawnFreq: 9 } } }),
        operatorPriceAdjustment: { waiveSetupFee: true, internalReason: 'fee comp' },
      },
      { generateEstimate, mapV1ToLegacyShape, needsSync: () => false },
    );
    expect(generateEstimate.mock.calls[1][0].manualDiscount).toBeUndefined();
  });

  it('zeroes the pest initialFee before mapping when the operator waived the setup fee', async () => {
    const generateEstimate = jest.fn(() => ({
      lineItems: [
        { service: 'pest_control', initialFee: 99, annual: 650 },
        { service: 'mosquito', annual: 500 },
      ],
    }));
    const mapV1ToLegacyShape = jest.fn(() => serverResultMonthly(60, 720));
    const res = await serverRecomputeFromEstimateData(
      {
        engineInputs: baseInput({ services: { pest: { frequency: 'quarterly' } } }),
        operatorPriceAdjustment: { waiveSetupFee: true },
      },
      { generateEstimate, mapV1ToLegacyShape, needsSync: () => false },
    );
    expect(res.recomputed).toBe(true);
    // The mapper counts pestLI.initialFee into oneTime.total/year1 — a
    // waived fee must not re-enter the stored totals on reprice.
    const mapped = mapV1ToLegacyShape.mock.calls[0][0];
    expect(mapped.lineItems.find((li) => li.service === 'pest_control').initialFee).toBe(0);

    // Without the waiver the fee passes through untouched.
    await serverRecomputeFromEstimateData(
      {
        engineInputs: baseInput({ services: { pest: { frequency: 'quarterly' } } }),
        operatorPriceAdjustment: { type: 'FIXED', value: 25, label: 'Discount only' },
      },
      { generateEstimate, mapV1ToLegacyShape, needsSync: () => false },
    );
    const mappedUnwaived = mapV1ToLegacyShape.mock.calls[1][0];
    expect(mappedUnwaived.lineItems.find((li) => li.service === 'pest_control').initialFee).toBe(99);
  });
});

describe('resolveServerAuthoritativePricing', () => {
  it('exempts quote-required estimates (authority null, recompute not called)', async () => {
    const recompute = jest.fn();
    const out = await resolveServerAuthoritativePricing({
      estimateData: {}, clientPreview: { monthlyTotal: 0, annualTotal: 0, onetimeTotal: 0 }, quoteRequired: true, now: NOW, recompute,
    });
    expect(recompute).not.toHaveBeenCalled();
    expect(out.audit.pricing_authority).toBeNull();
  });

  it('fails open LOUDLY on engine error', async () => {
    const errSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
    const estimateData = { result: { recurring: { grandTotal: 114.67 } } };
    const out = await resolveServerAuthoritativePricing({
      estimateData,
      clientPreview: { monthlyTotal: 114.67, annualTotal: 1376, onetimeTotal: 0 },
      quoteRequired: false,
      now: NOW,
      recompute: async () => ({ recomputed: false, reason: 'ENGINE_ERROR', error: new Error('engine down') }),
    });
    expect(out.audit.pricing_authority).toBe('CLIENT_FALLBACK');
    expect(out.totals).toEqual({ monthlyTotal: 114.67, annualTotal: 1376, onetimeTotal: 0 });
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('CLIENT_FALLBACK reason=ENGINE_ERROR'));
    // The failure is REPORTED, not belled, here (SEC-002 / pre-push codex
    // P1): the route rings after the save's transaction committed, never
    // from a dryRun preflight.
    expect(out.fallbackReason).toBe('ENGINE_ERROR');
    const { notifyAdmin } = require('../services/notification-service');
    expect(notifyAdmin).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it('reports NO_INPUTS as the fallback reason and null for a server reprice', async () => {
    const noInputs = await resolveServerAuthoritativePricing({
      estimateData: {},
      clientPreview: { monthlyTotal: 10, annualTotal: 120, onetimeTotal: 0 },
      quoteRequired: false,
      now: NOW,
      recompute: async () => ({ recomputed: false, reason: 'NO_INPUTS' }),
    });
    expect(noInputs.fallbackReason).toBe('NO_INPUTS');
    const server = await resolveServerAuthoritativePricing({
      estimateData: {},
      clientPreview: { monthlyTotal: 10, annualTotal: 120, onetimeTotal: 0 },
      quoteRequired: false,
      now: NOW,
      recompute: async () => ({ recomputed: true, serverResult: { recurring: {} }, serverTotals: { monthlyTotal: 10, annualTotal: 120, onetimeTotal: 0 } }),
    });
    expect(server.fallbackReason).toBeNull();
  });
});

describe('createOrReuseAdminEstimate — server authoritative on save', () => {
  beforeEach(() => clearAllEstimatePricingCache());

  it('persists the SERVER price over an inflated client preview, with drift + blob agreement', async () => {
    const { database, getInsert } = makeDatabase();
    const recompute = async () => ({
      recomputed: true,
      source: 'ENGINE_REQUEST',
      serverResult: serverResultMonthly(69, 828),
      serverTotals: { monthlyTotal: 69, annualTotal: 828, onetimeTotal: 0 },
    });
    await createOrReuseAdminEstimate({
      database,
      now: NOW,
      recompute,
      body: baseBody({
        // Client previewed the inflated market-table number.
        monthlyTotal: 114.67,
        annualTotal: 1376.04,
        estimateData: { inputs: {}, result: { recurring: { grandTotal: 114.67, monthlyTotal: 114.67, annualTotal: 1376, services: [{ service: 'lawn_care', mo: 114.67 }] }, oneTime: { total: 0 } }, engineRequest: { profile: {}, selectedServices: ['LAWN'], options: {} } },
      }),
    });
    const row = getInsert().row;
    expect(row.pricing_authority).toBe('SERVER');
    expect(row.monthly_total).toBe(69);
    expect(row.annual_total).toBe(828);
    expect(row.server_computed_price).toBe(828); // annual is the source of truth
    expect(row.client_preview_price).toBe(1376); // derived from the client's estimate_data, not body.annualTotal
    expect(row.pricing_drift).toMatchObject({ hasDrift: true, annualDelta: expect.any(Number) });
    // Blob/column agreement: the embedded result was overwritten to the server result.
    const persisted = JSON.parse(row.estimate_data);
    expect(persisted.result.recurring.grandTotal).toBe(69);
  });

  it('never persists a browser-supplied proposal — proposal.enabled would exempt the row from the send gate (pre-push P0 on #3750)', async () => {
    const { database, getInsert } = makeDatabase();
    const recompute = async () => ({
      recomputed: true,
      source: 'ENGINE_REQUEST',
      serverResult: serverResultMonthly(69, 828),
      serverTotals: { monthlyTotal: 69, annualTotal: 828, onetimeTotal: 0 },
    });
    await createOrReuseAdminEstimate({
      database,
      now: NOW,
      recompute,
      body: baseBody({
        monthlyTotal: 69,
        annualTotal: 828,
        estimateData: {
          inputs: {},
          result: { recurring: { grandTotal: 69, monthlyTotal: 69, annualTotal: 828, services: [{ service: 'lawn_care', mo: 69 }] }, oneTime: { total: 0 } },
          engineRequest: { profile: {}, selectedServices: ['LAWN'], options: {} },
          // Forged: only PUT /:id/proposal may author this.
          proposal: { enabled: true, buildings: [{ name: 'Forged', lineItems: [{ description: 'Browser-priced', amount: 1 }] }] },
        },
      }),
    });
    const row = getInsert().row;
    expect(row.pricing_authority).toBe('SERVER');
    const persisted = typeof row.estimate_data === 'string' ? JSON.parse(row.estimate_data) : row.estimate_data;
    expect(persisted.proposal).toBeUndefined();
  });

  it('a SERVER reprice persists the RAW engine result beside the mapped one (audit enrichment source)', async () => {
    const { database, getInsert } = makeDatabase();
    const rawEngineResult = { lineItems: [{ service: 'commercial_lawn', name: 'Commercial Turf Program', monthly: 69, annual: 828, costs: { total: 310 } }] };
    const recompute = async () => ({
      recomputed: true,
      source: 'ENGINE_REQUEST',
      serverResult: serverResultMonthly(69, 828),
      serverTotals: { monthlyTotal: 69, annualTotal: 828, onetimeTotal: 0 },
      rawEngineResult,
    });
    await createOrReuseAdminEstimate({
      database,
      now: NOW,
      recompute,
      body: baseBody({
        monthlyTotal: 114.67,
        annualTotal: 1376.04,
        estimateData: {
          inputs: {},
          result: { recurring: { grandTotal: 114.67, monthlyTotal: 114.67, annualTotal: 1376, services: [{ service: 'lawn_care', mo: 114.67 }] }, oneTime: { total: 0 } },
          // Stale client-supplied container — must NOT survive a server reprice.
          engineResult: { lineItems: [{ service: 'lawn_care', name: 'Lawn', monthly: 114.67, annual: 1376, costs: { total: 999 } }] },
          engineRequest: { profile: {}, selectedServices: ['LAWN'], options: {} },
        },
      }),
    });
    const row = getInsert().row;
    expect(row.pricing_authority).toBe('SERVER');
    const data = typeof row.estimate_data === 'string' ? JSON.parse(row.estimate_data) : row.estimate_data;
    expect(data.engineResult).toEqual(rawEngineResult);
  });

  it('fails open to CLIENT_FALLBACK and still saves when recompute errors', async () => {
    const errSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
    const { database, getInsert } = makeDatabase();
    await createOrReuseAdminEstimate({
      database,
      now: NOW,
      recompute: async () => ({ recomputed: false, reason: 'ENGINE_ERROR', error: new Error('boom') }),
      body: baseBody({
        monthlyTotal: 90,
        annualTotal: 1080,
        // A service no browser-save rule refuses (a lawn row is refused since 2026-11-26, the test below).
        estimateData: { inputs: {}, result: { recurring: { grandTotal: 90, monthlyTotal: 90, annualTotal: 1080, services: [{ service: 'rodent_bait', mo: 90 }] }, oneTime: { total: 0 } } },
      }),
    });
    const row = getInsert().row;
    expect(row.pricing_authority).toBe('CLIENT_FALLBACK');
    expect(row.monthly_total).toBe(90); // client preview retained
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it('a lawn row the server could not price is refused (409) and nothing is saved: only the server follows the live lawn tables', async () => {
    const errSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
    const plan = (services) => ({ grandTotal: 90, monthlyTotal: 90, annualTotal: 1080, services });
    for (const { result, monthlyTotal, annualTotal, onetimeTotal } of [
      { result: { recurring: plan([{ service: 'lawn_care', mo: 90 }]), oneTime: { total: 0 } }, monthlyTotal: 90, annualTotal: 1080, onetimeTotal: 0 },
      // A plan line item under a catalog name: the page keys it as lawn care and carries its price to acceptance.
      { result: { recurring: plan([]), lineItems: [{ service: 'lawn_fertilization', monthly: 90 }], oneTime: { total: 0 } }, monthlyTotal: 90, annualTotal: 1080, onetimeTotal: 0 },
      // A plan row priced only per application, and one whose name merely holds a turf word.
      { result: { recurring: plan([{ name: 'Lawn Care', pa: 68, visitsPerYear: 9 }]), oneTime: { total: 0 } }, monthlyTotal: 90, annualTotal: 1080, onetimeTotal: 0 },
      { result: { recurring: plan([{ name: 'Lawn Care (no plugging)', mo: 90 }]), oneTime: { total: 0 } }, monthlyTotal: 90, annualTotal: 1080, onetimeTotal: 0 },
      // A one-time lawn row with only its discounted price: the page's breakdown shows that as the charge.
      { result: { recurring: { grandTotal: 0, monthlyTotal: 0, annualTotal: 0, services: [] }, oneTime: { total: 137, items: [{ label: 'One-Time Lawn', priceAfterDiscount: 137 }] } }, monthlyTotal: 0, annualTotal: 0, onetimeTotal: 137 },
    ]) {
      const { database, getInsert } = makeDatabase();
      await expect(createOrReuseAdminEstimate({
        database,
        now: NOW,
        recompute: async () => ({ recomputed: false, reason: 'ENGINE_ERROR', error: new Error('boom') }),
        body: baseBody({ monthlyTotal, annualTotal, onetimeTotal, estimateData: { inputs: {}, result } }),
      })).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/lawn care or one-time lawn price/) });
      expect(getInsert()).toBeUndefined();
    }
    errSpy.mockRestore();
  });

  it('end-to-end through the REAL engine via engineInputs', async () => {
    const { database, getInsert } = makeDatabase();
    const engineInputs = baseInput({ measuredTurfSf: 4250, services: { lawn: { track: 'st_augustine', lawnFreq: 9 } } });
    // Inject needsSync:false so we exercise the real engine without a DB sync.
    const recompute = (ed) => serverRecomputeFromEstimateData(ed, { needsSync: () => false });
    const expected = await recompute({ engineInputs });
    expect(expected.recomputed).toBe(true);
    expect(expected.serverTotals.monthlyTotal).toBeGreaterThan(0);

    await createOrReuseAdminEstimate({
      database,
      now: NOW,
      recompute,
      body: baseBody({
        monthlyTotal: 999, // absurd client number; must be overridden by the engine
        annualTotal: 11988,
        estimateData: { inputs: {}, result: { recurring: { grandTotal: 999 } }, engineInputs },
      }),
    });
    const row = getInsert().row;
    expect(row.pricing_authority).toBe('SERVER');
    expect(row.monthly_total).toBe(expected.serverTotals.monthlyTotal);
    expect(row.monthly_total).not.toBe(999);
    expect(row.server_computed_price).toBe(expected.serverTotals.annualTotal);
  });
});

describe('audited pricing validation and palm replay', () => {
  // Multi-year fungal interval (24 months -> 0.5 apps/yr) yields fractional annual $127.50 on $255 per visit to exercise cents vs whole rounding replay.
  const services = {
    palm: {
      treatmentType: 'fungal',
      diagnosisConfirmed: true,
      selectedProduct: 'PHOSPHO-Jet',
      intervalMonths: 24,
      customPricePerPalm: 85,
      palmCount: 3,
    },
  };
  const engineInputs = { homeSqFt: 2000, lotSqFt: 10000, stories: 1, services };

  test('invalid specialty pricing cannot fall back to a client-supplied free preview', async () => {
    const estimateData = { engineInputs: { ...engineInputs, services: { plugging: { area: 'invalid', spacing: 12 } } } };
    await expect(resolveServerAuthoritativePricing({
      estimateData,
      clientPreview: { annualTotal: 0, monthlyTotal: 0, onetimeTotal: 0 },
      quoteRequired: false,
      now: new Date('2030-06-01T12:00:00Z'),
      recompute: data => serverRecomputeFromEstimateData(data, { needsSync: () => false }),
    })).rejects.toMatchObject({ code: 'PRICING_VALIDATION_ERROR', failClosed: true, statusCode: 400 });
  });

  test('fresh saves ignore client rounding claims; authoritative replay honors saved prices', async () => {
    const data = {
      engineInputs: { ...engineInputs, palmAnnualRounding: 'whole' },
      result: { results: { injection: { ann: 128, perVisit: 255 } } },
    };
    const fresh = await serverRecomputeFromEstimateData(data, { needsSync: () => false });
    expect(fresh.recomputed).toBe(true);
    expect(fresh.serverTotals.annualTotal).toBe(127.5);
    const old = await serverRecomputeFromEstimateData(data, { needsSync: () => false, replaySavedPricingKnobs: true });
    expect(old.recomputed).toBe(true);
    expect(old.serverTotals.annualTotal).toBe(128);
  });
});
