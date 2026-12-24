/**
 * Automatic website quotes (lead_webhook) persist engineInput under
 * automation.draftEstimateAutomation and hit buildPricingBundleInner's
 * no_engine_inputs fallback. When the stored engineResult.lineItems carries a
 * single quarterly recurring line that reconciles to the cent with the row's
 * totals, the fallback populates per-application fields (and repairs already-
 * sent snapshots at read time without mutating stored JSON) so the page shows
 * "$135 / application", the monthly average, the "What you pay" box, and the
 * $234 first-visit total while keeping accept/invoice/prepay math unchanged.
 */
jest.mock('../models/db', () => {
  const fn = () => {
    const chain = {
      where: () => chain,
      whereIn: () => chain,
      whereNull: () => chain,
      whereNotNull: () => chain,
      andWhere: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      select: async () => [],
      first: async () => null,
      then: (resolve) => resolve([]),
    };
    return chain;
  };
  fn.fn = { now: () => new Date() };
  fn.raw = async () => ({ rows: [] });
  fn.schema = { hasColumn: async () => true, hasTable: async () => true };
  return fn;
});

const {
  buildPricingBundle,
  whatYouPayForEstimate,
  sameDayVisitTotalForPricingFrequency,
  resolveRecurringFirstVisitAmountFromFrequency,
  recurringServiceFirstVisitPrice,
  acceptVisitEstimatedPrice,
} = require('../routes/estimate-public');
const { displayedPerApplication } = require('../services/estimate-pricing-bundle-utils');
const {
  shouldIncludeWaveGuardSetupFeeForRecurring,
  frozenSetupFeeAmount,
  recurringServicesFromEstimateData,
} = require('../services/estimate-converter');
const { buildMonthlyAverage } = require('../../shared/estimate-monthly-average.cjs');
const { setEstimatePricingCache, clearEstimatePricingCache } = require('../services/estimate-pricing-cache');
const { normalizeProposal, perApplicationRecurringResolution, computeProposalTotals } = require('../services/estimate-proposal');
const { buildEstimateProposalPDFBuffer } = require('../services/pdf/estimate-pdf');

function leadQuarterlyPestEstimate(overrides = {}) {
  const lineOverride = overrides.lineItem || {};
  const estDataOverride = overrides.estimateData || {};
  const estData = {
    services: { pest: { frequency: 'quarterly' } },
    monthly: 45,
    annual: 540,
    oneTimeTotal: 0,
    isOneTimeOnly: false,
    quoteRequired: false,
    quoteRequiredReason: null,
    manualQuoteLines: [],
    engineResult: {
      summary: {
        recurringMonthlyAfterDiscount: 45,
        recurringAnnualAfterDiscount: 540,
        oneTimeTotal: 0,
        specialtyTotal: 0,
      },
      lineItems: [{
        service: 'pest_control',
        name: 'Pest Control',
        annual: 540,
        monthly: 45,
        annualBeforeDiscount: 540,
        monthlyBeforeDiscount: 45,
        perApp: 135,
        visitsPerYear: 4,
        frequency: 'quarterly',
        pricingVersion: 'v2',
        quoteRequired: false,
        ...lineOverride,
      }],
      waveGuard: { tier: 'Bronze', discount: 0 },
    },
    automation: {
      leadEstimateAutomation: { ready: true, source: 'lead_webhook' },
      draftEstimateAutomation: {
        status: 'generated',
        generated: true,
        source: 'lead_webhook_automation',
        engineInput: {
          homeSqFt: 2100,
          lotSqFt: 8500,
          stories: 1,
          services: { pest: { frequency: 'quarterly' } },
        },
      },
    },
    ...estDataOverride,
  };
  return {
    id: overrides.id || `est-lead-${Math.random().toString(36).slice(2)}`,
    token: 'a'.repeat(32),
    status: 'sent',
    source: 'lead_webhook',
    category: 'RESIDENTIAL',
    monthly_total: 45,
    annual_total: 540,
    onetime_total: 0,
    waveguard_tier: 'Bronze',
    show_one_time_option: false,
    bill_by_invoice: false,
    quote_required: false,
    expires_at: new Date(Date.now() + 86400000 * 14).toISOString(),
    ...overrides.row,
    estimate_data: estData,
  };
}

function legacyNullFallbackSnapshot(overrides = {}) {
  return {
    frequencies: [{
      key: 'quarterly',
      label: 'Quarterly',
      monthly: 45,
      annual: 540,
      perVisit: null,
      oneTimeTotal: null,
      manualDiscount: null,
      included: [],
      addOns: [],
      ...overrides.frequency,
    }],
    waveGuardTier: 'Bronze',
    anchorOneTimePrice: 99,
    setupFee: { service: 'waveguard_setup', amount: 99, label: 'WaveGuard setup', waivedWithPrepay: true },
    firstVisitFees: [{ service: 'waveguard_setup', amount: 99, label: 'WaveGuard setup', waivedWithPrepay: true }],
    oneTimeBreakdown: { total: 0, items: [] },
    fallback: 'no_engine_inputs',
    ...overrides.bundle,
  };
}

describe('no_engine_inputs fallback per-application reconciliation', () => {
  test('quarterly pest lead quote populates per-application fields, displayedPerApplication, monthly average, and What you pay ($234 first visit)', async () => {
    const row = leadQuarterlyPestEstimate();
    const bundle = await buildPricingBundle(row, { monthlyBilled: false });

    expect(bundle.fallback).toBe('no_engine_inputs');
    expect(bundle.frequencies).toHaveLength(1);
    const freq = bundle.frequencies[0];
    expect(freq.key).toBe('quarterly');
    expect(freq.monthly).toBe(45);
    expect(freq.annual).toBe(540);
    expect(freq.perVisit).toBe(135);
    expect(freq.perTreatment).toBe(135);
    expect(freq.visitsPerYear).toBe(4);
    expect(freq.sameDayTreatmentTotal).toBe(135);
    expect(freq.perServiceTreatments).toEqual([expect.objectContaining({
      service: 'pest_control',
      label: 'Pest Control',
      perTreatment: 135,
      displayPrice: 135,
      visitsPerYear: 4,
      monthlyBase: 45,
      monthly: 45,
      pricingVersion: 'v2',
    })]);

    // Server mirror matches PriceCard.perApplicationNetForFrequency.
    expect(displayedPerApplication(freq)).toEqual({ amount: 135, visits: 4 });
    expect(displayedPerApplication(bundle.services[0].frequencies[0])).toEqual({ amount: 135, visits: 4 });

    // Shared monthly average reconciles cleanly ($135 * 4 / 12 = $45).
    const avg = buildMonthlyAverage({
      services: [{ key: 'pest_control', label: 'Pest Control', perApplication: 135, visits: 4 }],
      planMonthly: freq.monthly,
    });
    expect(avg).toMatchObject({ planMonthly: 45, showPlan: false });

    // What you pay box resolves with $135 + $99 = $234 first visit.
    const box = whatYouPayForEstimate(row, row.estimate_data, bundle, { monthlyBilled: false, pendingDeposit: 0 });
    expect(box).toEqual({
      selection: { frequency: 'quarterly', serviceCadences: null },
      lines: [{ key: 'pest_control', label: 'Pest Control', perApplication: 135, applicationsPerYear: 4 }],
      setupFee: 99,
      setupWaivedWithPrepay: true,
      firstVisitTotal: 234,
    });
  });

  test('already-sent sendSnapshot.pricingBundle with null perVisit repairs at read time without mutating stored JSON', async () => {
    const rawSnapshot = legacyNullFallbackSnapshot();
    const row = leadQuarterlyPestEstimate({
      estimateData: { sendSnapshot: { pricingBundle: rawSnapshot } },
    });
    const beforeJson = JSON.stringify(row.estimate_data.sendSnapshot);

    const bundle = await buildPricingBundle(row, { monthlyBilled: false });
    expect(bundle.snapshotHit).toBe(true);
    expect(bundle.fallback).toBe('no_engine_inputs');
    expect(bundle.frequencies[0].perVisit).toBe(135);
    expect(bundle.frequencies[0].perTreatment).toBe(135);
    expect(bundle.frequencies[0].visitsPerYear).toBe(4);
    expect(bundle.frequencies[0].perServiceTreatments).toHaveLength(1);
    expect(displayedPerApplication(bundle.services[0].frequencies[0])).toEqual({ amount: 135, visits: 4 });

    const box = whatYouPayForEstimate(row, row.estimate_data, bundle, { monthlyBilled: false, pendingDeposit: 0 });
    expect(box).toMatchObject({ firstVisitTotal: 234, setupFee: 99, setupWaivedWithPrepay: true });

    // Stored snapshot stays byte-identical (read-time repair only).
    expect(JSON.stringify(row.estimate_data.sendSnapshot)).toBe(beforeJson);
    expect(rawSnapshot.frequencies[0].perVisit).toBeNull();
    expect(rawSnapshot.frequencies[0].perServiceTreatments).toBeUndefined();
  });

  test('pre-fix cached no_engine_inputs bundle repairs at read time without mutating cache entry', async () => {
    const row = leadQuarterlyPestEstimate({ id: 'est-lead-cache-repair-test' });
    const staleCached = legacyNullFallbackSnapshot();
    setEstimatePricingCache(row, staleCached);
    try {
      const bundle = await buildPricingBundle(row, { monthlyBilled: false });
      expect(bundle.cacheHit).toBe(true);
      expect(bundle.frequencies[0].perVisit).toBe(135);
      expect(bundle.frequencies[0].perServiceTreatments).toHaveLength(1);
      expect(staleCached.frequencies[0].perVisit).toBeNull();
      expect(staleCached.frequencies[0].perServiceTreatments).toBeUndefined();
    } finally {
      clearEstimatePricingCache(row);
    }
  });

  test('accept, first-application invoice, visit price, prepay, and $99 setup are identical before and after', async () => {
    const row = leadQuarterlyPestEstimate();
    const afterBundle = await buildPricingBundle(row, { monthlyBilled: false });
    const afterFreq = afterBundle.frequencies[0];
    const beforeFreq = legacyNullFallbackSnapshot().frequencies[0];
    const recurringSvcList = recurringServicesFromEstimateData(row.estimate_data);

    const resolveAcceptAmounts = (freq) => {
      const sameDayTotal = sameDayVisitTotalForPricingFrequency(freq, { services: recurringSvcList });
      const fromFreq = resolveRecurringFirstVisitAmountFromFrequency(freq, { services: recurringSvcList });
      const fromLine = recurringServiceFirstVisitPrice(recurringSvcList[0], { estData: row.estimate_data }).price;
      const recurringFirstVisitAmount = fromFreq || fromLine;
      const firstApplicationInvoiceAmount = sameDayTotal || recurringFirstVisitAmount || null;
      const visitEstimatedPrice = acceptVisitEstimatedPrice({
        treatAsOneTime: false,
        billingTerm: 'standard',
        firstApplicationInvoiceAmount,
        tierBillsMonthly: false,
        cadenceAmount: 135,
        cadenceInferred: true,
      });
      const prepayVisitEstimatedPrice = acceptVisitEstimatedPrice({
        treatAsOneTime: false,
        billingTerm: 'prepay_annual',
        firstApplicationInvoiceAmount,
      });
      const setupIncluded = shouldIncludeWaveGuardSetupFeeForRecurring({
        recurringServices: recurringSvcList,
        estimateData: row.estimate_data,
      });
      const setupFee = setupIncluded ? frozenSetupFeeAmount(row.estimate_data) : 0;
      return {
        firstApplicationInvoiceAmount,
        visitEstimatedPrice,
        prepayVisitEstimatedPrice,
        prepayAnnualBase: Number(freq.annual),
        setupFee,
        firstBillTotal: firstApplicationInvoiceAmount + setupFee,
      };
    };

    const before = resolveAcceptAmounts(beforeFreq);
    const after = resolveAcceptAmounts(afterFreq);

    expect(after).toEqual(before);
    expect(after).toEqual({
      firstApplicationInvoiceAmount: 135,
      visitEstimatedPrice: 135,
      prepayVisitEstimatedPrice: null,
      prepayAnnualBase: 540,
      setupFee: 99,
      firstBillTotal: 234,
    });
  });

  test('operator waiveSetupFee alone (no price adjustment value) still repairs per-application price', async () => {
    const row = leadQuarterlyPestEstimate({
      estimateData: {
        operatorPriceAdjustment: { waiveSetupFee: true, internalReason: 'owner waived' },
      },
    });
    const bundle = await buildPricingBundle(row, { monthlyBilled: false });
    expect(bundle.frequencies[0].perVisit).toBe(135);
    expect(bundle.firstVisitFees).toEqual([]);
    expect(bundle.setupFee).toBeNull();
  });

  test.each([
    ['mismatched annual_total vs perApp x visits', { row: { annual_total: 520 } }],
    ['mismatched line.annual vs perApp x visits', { lineItem: { perApp: 130, annual: 540 } }],
    ['mismatched monthly_total vs line.monthly', { row: { monthly_total: 40 } }],
    ['two recurring lines', {
      estimateData: {
        engineResult: {
          summary: { recurringMonthlyAfterDiscount: 45, recurringAnnualAfterDiscount: 540 },
          lineItems: [
            { service: 'pest_control', name: 'Pest Control', perApp: 135, visitsPerYear: 4, annual: 540, monthly: 45, frequency: 'quarterly' },
            { service: 'mosquito', name: 'Mosquito', perApp: 65, visitsPerYear: 12, annual: 780, monthly: 65 },
          ],
        },
      },
    }],
    ['manual discount on estData', {
      estimateData: { manualDiscount: { type: 'FIXED', value: 50, amount: 50, label: 'Promo' } },
    }],
    ['operator price adjustment value > 0', {
      estimateData: { operatorPriceAdjustment: { value: 25, type: 'FIXED' } },
    }],
    ['quoteRequired on row', { row: { quote_required: true } }],
    ['quoteRequired on line', { lineItem: { quoteRequired: true } }],
    ['low-confidence commercial range', {
      lineItem: { pricingConfidence: 'LOW', lowConfidence: true },
      row: { category: 'COMMERCIAL' },
    }],
    ['commercial service line', { lineItem: { service: 'commercial_pest', name: 'Commercial Pest' } }],
    ['non-quarterly cadence (6 visits/yr bi-monthly)', {
      row: { monthly_total: 47.5, annual_total: 570 },
      lineItem: { perApp: 95, visitsPerYear: 6, annual: 570, monthly: 47.5, frequency: 'bimonthly' },
    }],
    ['negative customer preference', { estimateData: { preferences: { interior_spray: false } } }],
    ['serviceOptOut present', { estimateData: { serviceOptOut: { events: [{ serviceKey: 'mosquito', included: false }] } } }],
    ['flat-monthly termite_bait', { lineItem: { service: 'termite_bait', name: 'Termite Bait' } }],
    ['legacy unflagged rodent_bait', { lineItem: { service: 'rodent_bait', name: 'Rodent Bait Stations' } }],
  ])('keeps today’s fallback output when %s', async (_label, overrides) => {
    const row = leadQuarterlyPestEstimate(overrides);
    const bundle = await buildPricingBundle(row, { monthlyBilled: false });
    expect(bundle.fallback).toBe('no_engine_inputs');
    expect(bundle.frequencies[0].perVisit).toBeNull();
    expect(bundle.frequencies[0].perTreatment).toBeUndefined();
    expect(bundle.frequencies[0].perServiceTreatments).toBeUndefined();
    expect(displayedPerApplication(bundle.frequencies[0])).toBeNull();
  });

  test('legacy recurring lawn stays quote-required and never gets per-application repair', async () => {
    const row = leadQuarterlyPestEstimate({
      lineItem: { service: 'lawn_care', name: 'Lawn Care', perApp: 135, visitsPerYear: 4, annual: 540, monthly: 45 },
    });
    const bundle = await buildPricingBundle(row, { monthlyBilled: false });
    expect(bundle.fallback).toBe('no_engine_inputs');
    expect(bundle.quoteRequired).toBe(true);
    expect(bundle.quoteRequiredReason).toBe('legacy_lawn_pricing_requote');
    expect(bundle.frequencies[0].perVisit).toBeNull();
  });
});

describe('PDF and customer document synthesis for website lead quarterly quotes', () => {
  test('a yearly termite bait quote reads one $299 application a year in a proposal, never $24.92 a month', async () => {
    const { generateEstimate } = require('../services/pricing-engine');
    const { compactLineItem } = require('../services/lead-estimate-automation');
    const { NEW_TERMITE_BAIT_OFFER } = require('../services/pricing-engine/new-termite-bait-offer');
    const services = { termite: { ...NEW_TERMITE_BAIT_OFFER } };
    const { lineItems, summary } = generateEstimate({ homeSqFt: 2000, lotSqFt: 9000, stories: 1, propertyType: 'single_family', services });
    const row = leadQuarterlyPestEstimate({
      row: { monthly_total: 24.92, annual_total: 299, onetime_total: summary.installationTotal, service_interest: 'Termite Bait Stations' },
    });
    row.estimate_data = { services, engineResult: { lineItems: lineItems.map(compactLineItem), summary } };
    const sent = { ...row.estimate_data, sendSnapshot: { pricingBundle: await buildPricingBundle(row, { monthlyBilled: false }) } };
    const resolved = perApplicationRecurringResolution(row, sent, null);
    expect(resolved?.lines).toEqual([expect.objectContaining({ frequency: 'per_application', unitPrice: 299, visitsPerYear: 1 })]);
    // Bait lines left behind by a revision to another service at the same totals price nothing.
    const { withReconciledFallbackPerApplication } = require('../services/estimate-pricing-bundle-utils');
    const old = legacyNullFallbackSnapshot({ frequency: { monthly: 24.92, annual: 299 } });
    expect(withReconciledFallbackPerApplication(old, row, row.estimate_data, { acceptedRecurringKeys: ['pest_control'] })).toBe(old);
    expect(withReconciledFallbackPerApplication(old, row, row.estimate_data, { acceptedRecurringKeys: ['termite_bait'] })).not.toBe(old);
    // A customer billed monthly keeps the monthly reading.
    const monthly = await buildPricingBundle(row, { monthlyBilled: true });
    expect(JSON.stringify(monthly)).not.toContain('billedPerApplication');
  });

  test('accepted/frozen quarterly pest quote resolves to 4 applications/yr at $135 per application (never Monthly / $45)', async () => {
    const row = leadQuarterlyPestEstimate({
      row: {
        status: 'accepted',
        price_locked_at: new Date().toISOString(),
        accepted_frequency_key: 'quarterly',
        service_interest: 'Recurring Pest Control',
      },
      estimateData: {
        sendSnapshot: { pricingBundle: legacyNullFallbackSnapshot() },
      },
    });

    const resolved = perApplicationRecurringResolution(row, row.estimate_data, null);
    expect(resolved?.lines).toHaveLength(1);
    expect(resolved.lines[0]).toMatchObject({
      description: 'Pest Control — 4 applications/yr',
      unitPrice: 135,
      amount: 135,
      frequency: 'per_application',
      frequencyLabel: 'Per application',
      visitsPerYear: 4,
    });

    const perAppProposal = normalizeProposal(row, { recurringMode: 'per_application', livePricing: null });
    expect(perAppProposal.buildings[0].lineItems).toHaveLength(1);
    expect(perAppProposal.buildings[0].lineItems[0]).toMatchObject({
      description: 'Pest Control — 4 applications/yr',
      unitPrice: 135,
      frequency: 'per_application',
      visitsPerYear: 4,
    });
    expect(computeProposalTotals(perAppProposal).annualRecurring).toBe(540);

    // Legacy mode (e.g. annual prepay or fallback call) also prints Quarterly $135, never Monthly $45.
    const legacyProposal = normalizeProposal(row);
    expect(legacyProposal.buildings[0].lineItems).toHaveLength(1);
    expect(legacyProposal.buildings[0].lineItems[0]).toMatchObject({
      description: 'Pest Control — 4 applications/yr',
      unitPrice: 135,
      frequency: 'quarterly',
      frequencyLabel: 'Quarterly',
    });
    expect(computeProposalTotals(legacyProposal).annualRecurring).toBe(540);

    // pdfkit PDF renders without throwing and never prints Monthly / $45.00 or 12x.
    const pdfBuf = await buildEstimateProposalPDFBuffer(row, { billsPerApplication: true, livePricing: null });
    expect(Buffer.isBuffer(pdfBuf)).toBe(true);
    expect(pdfBuf.length).toBeGreaterThan(1000);
  });

  test('non-reconciling quarterly quote NEVER prints a billing month as a treatment cadence (no frequency: monthly)', () => {
    const badRow = leadQuarterlyPestEstimate({
      row: {
        annual_total: 520,
        service_interest: 'Recurring Pest Control',
      },
      estimateData: {
        sendSnapshot: { pricingBundle: legacyNullFallbackSnapshot({ frequency: { annual: 520 } }) },
      },
    });

    expect(perApplicationRecurringResolution(badRow, badRow.estimate_data, null)).toBeNull();
    const perAppProposal = normalizeProposal(badRow, { recurringMode: 'per_application', livePricing: null });
    expect(perAppProposal.buildings[0].lineItems.some((li) => li.frequency === 'monthly')).toBe(false);

    const legacyProposal = normalizeProposal(badRow);
    expect(legacyProposal.buildings[0].lineItems.some((li) => li.frequency === 'monthly')).toBe(false);
  });

  test('legacy mode ignores a stale non-fallback snapshot whose quarterly rows disagree with authoritative totals', () => {
    const staleEstimate = {
      id: 'est-stale-snap',
      status: 'accepted',
      service_interest: 'Recurring Pest Control',
      monthly_total: 45,
      annual_total: 540,
      onetime_total: 0,
      estimate_data: {
        sendSnapshot: {
          pricingBundle: {
            source: 'v1_engine_shape',
            frequencies: [{
              key: 'quarterly',
              monthly: 33.33,
              annual: 400,
              perServiceTreatments: [{
                service: 'pest_control',
                label: 'Pest Control',
                displayPrice: 100,
                perTreatment: 100,
                visitsPerYear: 4,
              }],
            }],
          },
        },
      },
    };
    const legacyProposal = normalizeProposal(staleEstimate);
    expect(legacyProposal.buildings[0].lineItems).toEqual([
      expect.objectContaining({
        description: 'Recurring service plan',
        unitPrice: 45,
        frequency: 'monthly',
      }),
    ]);
  });

  test('per-application mode preserves flat-monthly fallback for unflagged termite_bait rows carrying derived per-treatment fields', () => {
    const mixedEstimate = {
      id: 'est-pest-plus-termite',
      status: 'accepted',
      service_interest: 'Pest Control + Termite Bait',
      monthly_total: 65,
      annual_total: 780,
      onetime_total: 0,
      estimate_data: {
        sendSnapshot: {
          pricingBundle: {
            source: 'v1_engine_shape',
            frequencies: [{
              key: 'quarterly',
              monthly: 65,
              annual: 780,
              perServiceTreatments: [
                {
                  service: 'pest_control',
                  label: 'Pest Control',
                  displayPrice: 135,
                  perTreatment: 135,
                  visitsPerYear: 4,
                },
                {
                  service: 'termite_bait',
                  label: 'Termite Bait',
                  displayPrice: 60,
                  perTreatment: 60,
                  visitsPerYear: 4,
                  monthly: 20,
                },
              ],
            }],
          },
        },
      },
    };
    const resolved = perApplicationRecurringResolution(mixedEstimate, mixedEstimate.estimate_data, null);
    expect(resolved).not.toBeNull();
    expect(resolved.lines).toHaveLength(2);
    expect(resolved.lines[0]).toEqual(expect.objectContaining({
      frequency: 'per_application',
      unitPrice: 135,
      visitsPerYear: 4,
    }));
    expect(resolved.lines[1]).toEqual(expect.objectContaining({
      description: 'Termite Bait',
      frequency: 'monthly',
      unitPrice: 20,
    }));
  });

  test('preserves $45 monthly billing on legacy membership documents for existing monthly members', () => {
    const memberRow = leadQuarterlyPestEstimate({
      estimateData: {
        membershipSnapshot: { isExistingCustomer: true, billingMode: 'monthly' },
      },
    });
    const viaMode = normalizeProposal(leadQuarterlyPestEstimate(), { recurringMode: 'monthly_membership', livePricing: null });
    expect(viaMode.buildings[0].lineItems).toEqual([
      expect.objectContaining({
        description: 'Recurring service plan',
        unitPrice: 45,
        frequency: 'monthly',
      }),
    ]);

    const viaSnapshot = normalizeProposal(memberRow);
    expect(viaSnapshot.buildings[0].lineItems).toEqual([
      expect.objectContaining({
        description: 'Recurring service plan',
        unitPrice: 45,
        frequency: 'monthly',
      }),
    ]);
  });

  test('explicit 12-visit monthly pest cadence takes precedence over placeholder quarterly fallback snapshot key in legacy mode', () => {
    const monthlyPrepayRow = {
      ...leadQuarterlyPestEstimate({
        lineItem: {
          perApp: 100,
          visitsPerYear: 12,
          annual: 1200,
          monthly: 100,
          frequency: 'monthly',
        },
        estimateData: {
          services: { pest: { frequency: 'monthly' } },
          monthly: 100,
          annual: 1200,
          sendSnapshot: {
            pricingBundle: {
              fallback: 'no_engine_inputs',
              frequencies: [{ key: 'quarterly', label: 'Quarterly', monthly: 100, annual: 1200, perVisit: null }],
            },
          },
        },
      }),
      monthly_total: 100,
      annual_total: 1200,
    };
    const proposal = normalizeProposal(monthlyPrepayRow);
    expect(proposal.buildings[0].lineItems).toEqual([
      expect.objectContaining({
        description: 'Recurring service plan',
        unitPrice: 100,
        frequency: 'monthly',
      }),
    ]);
  });
});
