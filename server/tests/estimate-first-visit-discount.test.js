jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../models/db', () => jest.fn(() => ({
  where: jest.fn().mockReturnThis(),
  whereNull: jest.fn().mockReturnThis(),
  first: jest.fn(async () => null),
})));
jest.mock('../services/pricing-engine', () => ({
  ...jest.requireActual('../services/pricing-engine'),
  needsSync: () => false,
}));
jest.mock('../services/area-addon-limits', () => ({
  attachQuoteAreaAddOnHistory: async (_db, v1Input) => v1Input,
}));
jest.mock('../services/pricing-engine/trusted-catalog-pricing', () => ({
  withTrustedCatalogPricing: async (v1Input) => v1Input,
}));
jest.mock('../services/waveguard-existing-services', () => ({
  ...jest.requireActual('../services/waveguard-existing-services'),
  resolveCustomerQualifyingEvidence: jest.fn(async () => ({
    tierKeys: [], setupWaiverKeys: [], groupedEstimate: true, perPropertyStreetScope: null,
  })),
}));
jest.mock('../services/returning-setup-fee-waiver', () => ({
  ...jest.requireActual('../services/returning-setup-fee-waiver'),
  loadReturningVisitHistory: jest.fn(async () => null),
}));

const Fvd = require('../services/estimate-first-visit-discount');
const { estimateHasStaffDiscount } = require('../services/estimate-promo-code');
const { buildEstimatePersistenceFields } = require('../services/admin-estimate-persistence');
const { _internals: adminEstInternals } = require('../routes/admin-estimates');
const { whatYouPayForData } = require('../routes/estimate-public');
const propertyLookupRouter = require('../routes/property-lookup-v2');
const migration = require('../models/migrations/20261129220000_estimate_first_visit_discount_claims');

describe('estimate-first-visit-discount core service', () => {
  test('normalizeFirstVisitDiscount validates positive amounts, trims label, and enforces optional requireReason', () => {
    expect(Fvd.normalizeFirstVisitDiscount(null)).toBeNull();
    expect(Fvd.normalizeFirstVisitDiscount({ amount: 0 })).toBeNull();
    expect(Fvd.normalizeFirstVisitDiscount({ amount: -25 })).toBeNull();
    expect(Fvd.normalizeFirstVisitDiscount({ amount: 'abc' })).toBeNull();
    expect(Fvd.normalizeFirstVisitDiscount({ amount: 50, internalReason: '  ' }, { requireReason: true })).toBeNull();

    expect(Fvd.normalizeFirstVisitDiscount({ amount: 50 })).toEqual({
      amount: 50,
      label: Fvd.DEFAULT_FIRST_VISIT_DISCOUNT_LABEL,
    });

    expect(Fvd.normalizeFirstVisitDiscount({
      amount: '49.996',
      label: '  $50 off setup  ',
      internalReason: '  Matched competitor intro offer  ',
    }, { requireReason: true })).toEqual({
      amount: 50,
      label: '$50 off setup',
      internalReason: 'Matched competitor intro offer',
    });
  });

  test('publicFirstVisitDiscountView strips internalReason and returns null when absent', () => {
    expect(Fvd.publicFirstVisitDiscountView({
      firstVisitDiscount: {
        amount: 50,
        label: '$50 off first visit',
        internalReason: 'Secret retention reason',
      },
    })).toEqual({
      amount: 50,
      label: '$50 off first visit',
    });

    expect(Fvd.publicFirstVisitDiscountView({})).toBeNull();
  });

  test('applyFirstVisitDiscountToMappedResult reduces only Year 1, caps at first-bill basis, and keeps recurring / Year 2 untouched', () => {
    const mapped = {
      recurring: {
        grandTotal: 45,
        services: [{ service: 'pest_control', name: 'Quarterly Pest', annual: 540, visitsPerYear: 4, perTreatment: 135 }],
      },
      oneTime: { membershipFee: 99, total: 99 },
      totals: { year1: 639, year2: 540, year2mo: 45 },
    };

    const returned = Fvd.applyFirstVisitDiscountToMappedResult(mapped, {
      amount: 50,
      label: '$50 off first visit',
      internalReason: 'Owner match',
    });

    expect(returned).toBe(mapped);
    expect(mapped.recurring.grandTotal).toBe(45);
    expect(mapped.recurring.services[0].annual).toBe(540);
    expect(mapped.totals.year2).toBe(540);
    expect(mapped.totals.year2mo).toBe(45);
    expect(mapped.totals.year1).toBe(589);
    expect(mapped.firstVisitDiscount).toEqual({
      amount: 50,
      requestedAmount: 50,
      label: '$50 off first visit',
      capped: false,
      firstBillCap: 234,
    });

    // When requested amount exceeds the first bill (e.g. setup-waived $100/visit plan, $150 requested),
    // Year 1 reduction caps to $100 so preview matches pay-per-application settlement.
    const cappedMapped = {
      recurring: {
        grandTotal: 33.33,
        services: [{ service: 'pest_control', name: 'Quarterly Pest', annual: 400, visitsPerYear: 4, perTreatment: 100 }],
      },
      oneTime: { membershipFee: 0, total: 0 },
      totals: { year1: 400, year2: 400, year2mo: 33.33 },
    };
    Fvd.applyFirstVisitDiscountToMappedResult(cappedMapped, {
      amount: 150,
      label: '$150 intro offer',
    });
    expect(cappedMapped.totals.year1).toBe(300);
    expect(cappedMapped.totals.year2).toBe(400);
    expect(cappedMapped.firstVisitDiscount).toEqual({
      amount: 100,
      requestedAmount: 150,
      label: '$150 intro offer',
      capped: true,
      firstBillCap: 100,
    });
  });

  test('buildEstimatePersistenceFields preserves discounted Year 1 total while keeping ongoing columns full price', () => {
    const persisted = buildEstimatePersistenceFields({
      address: '40 Sample Road, Venice, FL 34285',
      monthlyTotal: 45,
      annualTotal: 540,
      onetimeTotal: 99,
      estimateData: {
        firstVisitDiscount: { amount: 50, label: '$50 off first visit', internalReason: 'Owner match' },
        result: {
          recurring: {
            grandTotal: 45,
            services: [{ service: 'pest_control', name: 'Quarterly Pest', annual: 540, visitsPerYear: 4, perTreatment: 135 }],
          },
          oneTime: { membershipFee: 99, total: 99 },
          totals: { year1: 589, year2: 540, year2mo: 45 },
        },
      },
    });
    expect(persisted.monthly_total).toBe(45);
    expect(persisted.annual_total).toBe(540);
    expect(persisted.onetime_total).toBe(99);
    const savedData = JSON.parse(persisted.estimate_data);
    expect(savedData.result.totals.year1).toBe(589);
    expect(savedData.result.totals.year2).toBe(540);
    expect(savedData.result.firstVisitDiscount).toMatchObject({ amount: 50, capped: false });
  });

  test('applyFirstVisitDiscountToMappedResult skips one-time-only quotes', () => {
    const mapped = {
      recurring: { grandTotal: 0, services: [] },
      oneTime: { total: 350 },
      totals: { year1: 350, year2: 0 },
    };
    Fvd.applyFirstVisitDiscountToMappedResult(mapped, {
      amount: 50,
      label: '$50 off first visit',
    });
    expect(mapped.totals.year1).toBe(350);
    expect(mapped.firstVisitDiscount).toBeUndefined();
  });

  test('sanitizeClientFirstVisitDiscount allows admin with reason, strips technician or blank reason, and preserves unchanged stored discount', () => {
    const techData = { firstVisitDiscount: { amount: 50, label: '$50 off', internalReason: 'Match' } };
    Fvd.sanitizeClientFirstVisitDiscount(techData, { technician: { id: 'tech-1', role: 'technician' } });
    expect(techData.firstVisitDiscount).toBeUndefined();

    const noReasonData = { firstVisitDiscount: { amount: 50, label: '$50 off', internalReason: '   ' } };
    Fvd.sanitizeClientFirstVisitDiscount(noReasonData, { technician: { id: 'admin-1', role: 'admin' } });
    expect(noReasonData.firstVisitDiscount).toBeUndefined();

    const adminData = { firstVisitDiscount: { amount: 50, label: '$50 off first visit', internalReason: 'Price match' } };
    Fvd.sanitizeClientFirstVisitDiscount(adminData, { technician: { id: 'admin-1', role: 'admin' } });
    expect(adminData.firstVisitDiscount).toEqual({
      amount: 50,
      label: '$50 off first visit',
      internalReason: 'Price match',
    });

    // Non-admin revise preserving an already-stored admin discount keeps stored reason intact.
    const preservedData = { firstVisitDiscount: { amount: 50, label: '$50 off first visit' } };
    Fvd.sanitizeClientFirstVisitDiscount(preservedData, {
      technician: { id: 'tech-1', role: 'technician' },
      storedEstimateData: { firstVisitDiscount: { amount: 50, label: '$50 off first visit', internalReason: 'Owner approved' } },
    });
    expect(preservedData.firstVisitDiscount).toEqual({
      amount: 50,
      label: '$50 off first visit',
      internalReason: 'Owner approved',
    });
  });

  test('firstVisitDiscountLine caps discount to net subtotal and tags category', () => {
    const line = Fvd.firstVisitDiscountLine(
      { amount: 150, label: '$150 intro credit' },
      99,
      'est-123',
    );
    expect(line).toEqual({
      _kind: 'discount',
      category: Fvd.FIRST_VISIT_DISCOUNT_CATEGORY,
      description: '$150 intro credit',
      quantity: 1,
      unit_price: -99,
      amount: -99,
      estimate_id: 'est-123',
    });

    expect(Fvd.firstVisitDiscountLine({ amount: 50, label: 'Test' }, 0, 'est-123')).toBeNull();
    expect(Fvd.lineItemsNetSubtotal([
      { quantity: 1, unit_price: 99 },
      { quantity: 1, unit_price: 120 },
      { _kind: 'discount', quantity: 1, unit_price: -20 },
    ])).toBe(199);
  });

  test('pendingFirstVisitDiscount makes zero claim-table queries when estimate has no firstVisitDiscount', async () => {
    const dbMock = jest.fn();
    const res = await Fvd.pendingFirstVisitDiscount('est-1', dbMock, {
      estimateData: { recurring: { grandTotal: 45 } },
    });
    expect(res).toBeNull();
    expect(dbMock).not.toHaveBeenCalled();
  });

  test('pendingFirstVisitDiscount returns null when already claimed and discount when unclaimed', async () => {
    const makeDb = (existingClaim) => jest.fn((table) => {
      if (table === 'estimate_first_visit_discount_claims') {
        return {
          where: () => ({
            first: async () => existingClaim,
          }),
        };
      }
      throw new Error(`Unexpected table ${table}`);
    });

    const estimateData = { firstVisitDiscount: { amount: 50, label: '$50 off first visit' } };
    expect(await Fvd.pendingFirstVisitDiscount('est-1', makeDb(null), { estimateData })).toEqual({
      estimateId: 'est-1',
      amount: 50,
      label: '$50 off first visit',
    });
    expect(await Fvd.pendingFirstVisitDiscount('est-1', makeDb({ estimate_id: 'est-1' }), { estimateData })).toBeNull();
  });

  test('claimFirstVisitDiscount throws 409 FIRST_VISIT_DISCOUNT_ALREADY_CLAIMED on conflict', async () => {
    const makeTrx = (returningRows) => jest.fn(() => ({
      insert: () => ({
        onConflict: () => ({
          ignore: () => ({
            returning: async () => returningRows,
          }),
        }),
      }),
    }));

    const ok = await Fvd.claimFirstVisitDiscount({
      estimateId: 'est-1',
      invoiceId: 'inv-1',
      amount: 50,
      label: '$50 off first visit',
      trx: makeTrx([{ estimate_id: 'est-1' }]),
    });
    expect(ok).toBe(true);

    await expect(Fvd.claimFirstVisitDiscount({
      estimateId: 'est-1',
      invoiceId: 'inv-2',
      amount: 50,
      label: '$50 off first visit',
      trx: makeTrx([]),
    })).rejects.toMatchObject({ status: 409, code: 'FIRST_VISIT_DISCOUNT_ALREADY_CLAIMED' });
  });

  test('releaseFirstVisitDiscountForVoidedInvoice skips unrelated/paid invoices and releases unpaid claims', async () => {
    const delSpy = jest.fn(async () => 1);
    const trx = jest.fn((table) => {
      expect(table).toBe('estimate_first_visit_discount_claims');
      return { where: () => ({ del: delSpy }) };
    });

    // No FVD line -> zero DB queries.
    expect(await Fvd.releaseFirstVisitDiscountForVoidedInvoice({
      invoice: { id: 'inv-1', paid_at: null, line_items: [{ description: 'Pest', unit_price: 99 }] },
      trx,
    })).toBe(false);
    expect(trx).not.toHaveBeenCalled();

    // Paid invoice -> never releases claim.
    expect(await Fvd.releaseFirstVisitDiscountForVoidedInvoice({
      invoice: {
        id: 'inv-2',
        paid_at: '2026-11-29T12:00:00Z',
        line_items: [{ _kind: 'discount', category: Fvd.FIRST_VISIT_DISCOUNT_CATEGORY, unit_price: -50 }],
      },
      trx,
    })).toBe(false);
    expect(trx).not.toHaveBeenCalled();

    // Unpaid voided invoice with FVD line -> releases claim.
    expect(await Fvd.releaseFirstVisitDiscountForVoidedInvoice({
      invoice: {
        id: 'inv-3',
        paid_at: null,
        line_items: [{ _kind: 'discount', category: Fvd.FIRST_VISIT_DISCOUNT_CATEGORY, unit_price: -50 }],
      },
      trx,
    })).toBe(true);
    expect(delSpy).toHaveBeenCalledTimes(1);
  });

  test('estimateHasStaffDiscount blocks promo-code stacking when firstVisitDiscount is set', () => {
    expect(estimateHasStaffDiscount({
      estimate_data: { firstVisitDiscount: { amount: 50, label: '$50 off first visit' } },
    })).toBe(true);
    expect(estimateHasStaffDiscount({
      estimate_data: JSON.stringify({ firstVisitDiscount: { amount: 50, label: '$50 off first visit' } }),
    })).toBe(true);
    expect(estimateHasStaffDiscount({
      estimate_data: { recurring: { grandTotal: 45 } },
    })).toBe(false);
  });

  test('operatorFirstVisitDiscountForEditSource returns data only for admins', () => {
    const estData = {
      firstVisitDiscount: {
        amount: 50,
        label: '$50 off first visit',
        internalReason: 'Owner approved',
      },
    };
    expect(adminEstInternals.operatorFirstVisitDiscountForEditSource(estData, 'admin')).toEqual({
      amount: 50,
      label: '$50 off first visit',
      internalReason: 'Owner approved',
    });
    expect(adminEstInternals.operatorFirstVisitDiscountForEditSource(estData, 'technician')).toBeNull();
    expect(adminEstInternals.operatorFirstVisitDiscountForEditSource({}, 'admin')).toBeNull();
  });

  test('whatYouPayForData returns null when firstVisitDiscount is present so summary never quotes an undiscounted first bill', () => {
    const baseInput = {
      estimate: { id: 1, token: 'a'.repeat(24), status: 'sent', show_one_time_option: false, expires_at: new Date(Date.now() + 86400000) },
      monthlyBilled: false,
      pendingDeposit: 0,
      estData: { result: { recurring: { services: [{ service: 'pest_control', name: 'Pest Control', label: 'Pest Control' }] } } },
      pricingBundle: {
        services: [{ key: 'pest_control', label: 'Pest Control', isRecurring: true, defaultFrequencyKey: 'quarterly', frequencies: [{ key: 'quarterly' }] }],
        frequencies: [{
          key: 'quarterly',
          monthly: 33,
          annual: 396,
          visitsPerYear: 4,
          perServiceTreatments: [{ service: 'pest_control', label: 'Pest Control', displayPrice: 99, perTreatment: 99, visitsPerYear: 4, monthly: 33 }],
        }],
        oneTimeBreakdown: { total: 99, items: [{ service: 'waveguard_setup', amount: 99 }] },
        firstVisitFees: [{ service: 'waveguard_setup', amount: 99, waivedWithPrepay: true }],
      },
    };
    expect(whatYouPayForData(baseInput)).not.toBeNull();
    expect(whatYouPayForData({
      ...baseInput,
      estData: {
        ...baseInput.estData,
        firstVisitDiscount: { amount: 50, label: '$50 off first visit', internalReason: 'Match' },
      },
    })).toBeNull();
  });

  test('migration creates and drops estimate_first_visit_discount_claims cleanly', async () => {
    const createdTables = [];
    const droppedTables = [];
    const cols = [];
    const indexes = [];
    const tableBuilder = {
      uuid: (name) => ({
        primary: () => ({ references: () => ({ inTable: () => ({ onDelete: () => cols.push(`${name}:pk`) }) }) }),
        notNullable: () => ({ references: () => ({ inTable: () => ({ onDelete: () => cols.push(`${name}:fk`) }) }) }),
      }),
      decimal: (name) => ({ notNullable: () => cols.push(`${name}:decimal`) }),
      string: (name) => ({ notNullable: () => cols.push(`${name}:string`) }),
      timestamp: (name) => ({ notNullable: () => ({ defaultTo: () => cols.push(`${name}:ts`) }) }),
      index: (fields, idxName) => indexes.push({ fields, idxName }),
    };
    const fakeKnex = {
      fn: { now: () => 'NOW()' },
      schema: {
        hasTable: async () => false,
        createTable: async (name, cb) => { createdTables.push(name); cb(tableBuilder); },
        dropTableIfExists: async (name) => { droppedTables.push(name); },
      },
    };
    await migration.up(fakeKnex);
    expect(createdTables).toEqual(['estimate_first_visit_discount_claims']);
    expect(cols).toEqual([
      'estimate_id:pk',
      'invoice_id:fk',
      'amount:decimal',
      'label:string',
      'created_at:ts',
    ]);
    expect(indexes).toEqual([{ fields: ['invoice_id'], idxName: 'idx_est_fvd_claims_invoice_id' }]);

    await migration.down(fakeKnex);
    expect(droppedTables).toEqual(['estimate_first_visit_discount_claims']);
  });
});

describe('POST /api/admin/estimator/calculate-estimate operatorFirstVisitDiscount', () => {
  function invoke(body, techRole = 'admin') {
    const layer = propertyLookupRouter.stack.find((l) => l.route?.path === '/calculate-estimate' && l.route.methods.post);
    const handler = layer.route.stack[layer.route.stack.length - 1].handle;
    return new Promise((resolve) => {
      const res = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(payload) { resolve({ status: this.statusCode, payload }); },
      };
      handler({ body, techRole }, res);
    });
  }

  const baseBody = {
    profile: { homeSqFt: 2000, lotSqFt: 8000, stories: 1, propertyType: 'Single Family' },
    selectedServices: ['PEST'],
    options: { address: '40 Sample Road, Venice, FL 34285', pestFreq: 4 },
  };

  test('admin previews reduced year1 while recurring.grandTotal and totals.year2 stay unchanged', async () => {
    const baseline = await invoke(baseBody, 'admin');
    expect(baseline.status).toBe(200);

    const discounted = await invoke({
      ...baseBody,
      operatorFirstVisitDiscount: {
        amount: 50,
        label: '$50 off first visit',
        internalReason: 'Matched intro offer',
      },
    }, 'admin');
    expect(discounted.status).toBe(200);
    expect(discounted.payload.firstVisitDiscount).toMatchObject({
      amount: 50,
      requestedAmount: 50,
      label: '$50 off first visit',
      capped: false,
    });
    expect(discounted.payload.firstVisitDiscount.firstBillCap).toBeGreaterThanOrEqual(50);
    expect(discounted.payload.recurring.grandTotal).toBe(baseline.payload.recurring.grandTotal);
    expect(discounted.payload.totals.year2).toBe(baseline.payload.totals.year2);
    expect(discounted.payload.totals.year1).toBe(
      Math.round((baseline.payload.totals.year1 - 50) * 100) / 100,
    );
  });

  test('rejects technician with 403 and blank internalReason / bad amount with 400', async () => {
    const techRes = await invoke({
      ...baseBody,
      operatorFirstVisitDiscount: {
        amount: 50,
        label: '$50 off first visit',
        internalReason: 'Trying anyway',
      },
    }, 'technician');
    expect(techRes.status).toBe(403);

    const noReasonRes = await invoke({
      ...baseBody,
      operatorFirstVisitDiscount: {
        amount: 50,
        label: '$50 off first visit',
        internalReason: '   ',
      },
    }, 'admin');
    expect(noReasonRes.status).toBe(400);

    const badAmountRes = await invoke({
      ...baseBody,
      operatorFirstVisitDiscount: {
        amount: -10,
        label: 'Negative',
        internalReason: 'Invalid',
      },
    }, 'admin');
    expect(badAmountRes.status).toBe(400);
  });
});
