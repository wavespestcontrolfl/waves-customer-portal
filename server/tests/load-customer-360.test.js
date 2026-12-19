const {
  createConcurrencyLimiter,
  loadCustomer360Sources,
} = require('../services/customers/load-customer-360');

function makeChain(result) {
  const chain = {
    where: () => chain,
    whereNull: () => chain,
    whereNotNull: () => chain,
    whereNotIn: () => chain,
    whereRaw: () => chain,
    leftJoin: () => chain,
    join: () => chain,
    select: () => chain,
    orderBy: () => chain,
    limit: () => chain,
    modify: (fn) => { fn(chain); return chain; },
    first: () => Promise.resolve(typeof result === 'function' ? result() : result),
    pluck: () => Promise.resolve(typeof result === 'function' ? result() : result),
    then: (resolve, reject) => Promise.resolve().then(() => (typeof result === 'function' ? result() : result)).then(resolve, reject),
  };
  return chain;
}

function makeFakeDb(tableHandlers = {}, { hasTableResult = true } = {}) {
  const hits = [];
  let hasTableCalls = 0;
  const db = (table) => {
    const base = String(table).split(/\s+/)[0];
    hits.push(base);
    if (Object.prototype.hasOwnProperty.call(tableHandlers, table)) {
      return makeChain(tableHandlers[table]);
    }
    if (Object.prototype.hasOwnProperty.call(tableHandlers, base)) {
      return makeChain(tableHandlers[base]);
    }
    return makeChain([]);
  };
  db.raw = (sql) => sql;
  db.schema = {
    hasTable: jest.fn(async () => {
      hasTableCalls += 1;
      if (typeof hasTableResult === 'function') return hasTableResult();
      return hasTableResult;
    }),
  };
  return { db, hits, getHasTableCalls: () => hasTableCalls };
}

function makeDeps(overrides = {}) {
  return {
    etDateString: () => '2026-12-18',
    customerScheduledHistory: jest.fn(async () => [{ id: 's1' }]),
    summarizeLedgerRows: jest.fn((rows, year, opts) => ({
      year,
      nApplied: rows.reduce((sum, r) => sum + Number(r.n_applied_per_1000 || 0), 0),
      pApplied: 0,
      kApplied: 0,
      entries: rows.length,
      lawnSqft: opts?.lawnSqft ?? null,
    })),
    PhotoService: { getViewUrl: jest.fn(async (key) => `https://signed.example/${key}`) },
    whereEstimateOnCustomerRecord: jest.fn((qb) => qb),
    lifetimeRevenueFor: jest.fn(async () => 450),
    excludeUnresolvedSendReservations: jest.fn((qb) => qb),
    latestHealthScoreForCustomer: jest.fn(async () => ({ score: 88 })),
    accountPropertySummary: jest.fn(async () => [{ id: 'prop-2' }]),
    annualPrepayTermSetupFeeFallback: jest.fn((row) => row),
    listCustomerPrepaidPlans: jest.fn(async () => []),
    findCustomersAtAddress: jest.fn(async () => []),
    openBalanceSummary: jest.fn(async () => ({ complete: true, total: 100, overdueTotal: 0, overdueCount: 0, asOf: '2026-12-18' })),
    servedLastContactDate: jest.fn(async () => '2026-12-17T15:00:00Z'),
    buildAnnualPrepayEstimateSuggestion: jest.fn(async (estimates, { excludeEstimateIds }) => ({
      count: estimates.length,
      excluded: excludeEstimateIds,
    })),
    cadenceFromEstimateLine: jest.fn(),
    logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn() },
    ...overrides,
  };
}

describe('load-customer-360', () => {
  test('createConcurrencyLimiter caps active concurrent thunks and resolves all tasks', async () => {
    const limit = createConcurrencyLimiter(3);
    let active = 0;
    let peak = 0;
    const tasks = Array.from({ length: 12 }, (_, idx) => limit(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active -= 1;
      return idx * 2;
    }));
    const results = await Promise.all(tasks);
    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThanOrEqual(2);
    expect(results).toEqual(Array.from({ length: 12 }, (_, idx) => idx * 2));
  });

  test('technician role skips all admin-only queries and helpers', async () => {
    const { db, hits, getHasTableCalls } = makeFakeDb({
      property_preferences: { customer_id: 'c1' },
      service_photos: [{ id: 'ph1', s3_key: 'photos/a.jpg' }],
      property_nutrient_ledger: [{ id: 'nl1', n_applied_per_1000: 0.75 }],
      customer_turf_profiles: { lawn_sqft: 5000 },
      service_records: [],
    });
    const deps = makeDeps();
    const out = await loadCustomer360Sources({
      db,
      c: { id: 'c1', account_id: 'acct-1', address_line1: '100 Main', city: 'Sarasota', zip: '34236' },
      req: { techRole: 'technician', technicianId: 'tech-1' },
      isTechnician: true,
      currentYear: 2026,
      focusServiceId: null,
      deps,
    });

    expect(getHasTableCalls()).toBe(0);
    expect(hits.filter((t) => t === 'property_nutrient_ledger')).toHaveLength(1);
    for (const forbidden of [
      'customer_tags', 'customer_interactions', 'estimates', 'payments', 'sms_log',
      'invoices', 'payment_methods', 'payment_method_consents', 'customer_contracts',
      'notification_prefs', 'referral_promoters', 'customer_discounts', 'annual_prepay_terms',
    ]) {
      expect(hits).not.toContain(forbidden);
    }
    expect(deps.whereEstimateOnCustomerRecord).not.toHaveBeenCalled();
    expect(deps.lifetimeRevenueFor).not.toHaveBeenCalled();
    expect(deps.latestHealthScoreForCustomer).not.toHaveBeenCalled();
    expect(deps.accountPropertySummary).not.toHaveBeenCalled();
    expect(deps.listCustomerPrepaidPlans).not.toHaveBeenCalled();
    expect(deps.findCustomersAtAddress).not.toHaveBeenCalled();
    expect(deps.openBalanceSummary).not.toHaveBeenCalled();
    expect(deps.servedLastContactDate).not.toHaveBeenCalled();
    expect(deps.buildAnnualPrepayEstimateSuggestion).not.toHaveBeenCalled();
    expect(out.signedPhotos).toEqual([{ id: 'ph1', s3_key: 'photos/a.jpg', url: 'https://signed.example/photos/a.jpg', s3_url: null }]);
    expect(out.nutrientLedgerSummary).toMatchObject({ nApplied: 0.75, entries: 1, lawnSqft: 5000 });
  });

  test('admin role shares one hasTable check and queries property_nutrient_ledger once', async () => {
    const ledgerRows = Array.from({ length: 30 }, (_, i) => ({ id: `nl-${i}`, n_applied_per_1000: 0.1 }));
    const { db, hits, getHasTableCalls } = makeFakeDb({
      property_nutrient_ledger: ledgerRows,
      customer_turf_profiles: { lawn_sqft: 4000 },
      estimates: [{ id: 'est-1' }, { id: 'est-2' }],
      annual_prepay_terms: ['est-1'],
      'annual_prepay_terms as apt': [{ id: 'term-1', prepay_invoice_line_items: [] }],
    });
    const deps = makeDeps();

    const out = await loadCustomer360Sources({
      db,
      c: { id: 'c1', account_id: 'acct-1', address_line1: '100 Main', city: 'Sarasota', zip: '34236' },
      req: { techRole: 'admin' },
      isTechnician: false,
      currentYear: 2026,
      focusServiceId: null,
      deps,
    });

    expect(getHasTableCalls()).toBe(1);
    expect(hits.filter((t) => t === 'property_nutrient_ledger')).toHaveLength(1);
    expect(out.nutrientLedgerRows).toHaveLength(25);
    // Full 30-row set feeds compliance summary even though display rows cap at 25.
    expect(out.nutrientLedgerSummary.entries).toBe(30);
    expect(out.annualPrepayEstimateSuggestion).toEqual({ count: 2, excluded: ['est-1'] });
    expect(out.lastContactDate).toBe('2026-12-17T15:00:00Z');
  });

  test('compliance failure isolation: failed ledger read keeps summary null (never 0 applied), and failed turf read preserves rows', async () => {
    const depsLedgerFail = makeDeps();
    const ledgerFail = makeFakeDb({
      property_nutrient_ledger: () => { throw new Error('ledger offline'); },
      customer_turf_profiles: { lawn_sqft: 5000 },
    });
    const outLedgerFail = await loadCustomer360Sources({
      db: ledgerFail.db,
      c: { id: 'c1' },
      req: { techRole: 'technician', technicianId: 't1' },
      isTechnician: true,
      currentYear: 2026,
      focusServiceId: null,
      deps: depsLedgerFail,
    });
    expect(outLedgerFail.nutrientLedgerRows).toEqual([]);
    expect(outLedgerFail.nutrientLedgerSummary).toBeNull();
    expect(depsLedgerFail.summarizeLedgerRows).not.toHaveBeenCalled();

    const depsTurfFail = makeDeps();
    const turfFail = makeFakeDb({
      property_nutrient_ledger: [{ id: 'nl1', n_applied_per_1000: 0.5 }],
      customer_turf_profiles: () => { throw new Error('turf offline'); },
    });
    const outTurfFail = await loadCustomer360Sources({
      db: turfFail.db,
      c: { id: 'c1' },
      req: { techRole: 'technician', technicianId: 't1' },
      isTechnician: true,
      currentYear: 2026,
      focusServiceId: null,
      deps: depsTurfFail,
    });
    expect(outTurfFail.nutrientLedgerRows).toEqual([{ id: 'nl1', n_applied_per_1000: 0.5 }]);
    expect(outTurfFail.nutrientLedgerSummary).toBeNull();
  });

  test('hasTable failure poisons consumedEstimateIds so annualPrepayEstimateSuggestion skips cleanly', async () => {
    const { db } = makeFakeDb(
      { estimates: [{ id: 'est-1' }] },
      { hasTableResult: () => { throw new Error('schema offline'); } },
    );
    const deps = makeDeps();
    const out = await loadCustomer360Sources({
      db,
      c: { id: 'c1' },
      req: { techRole: 'admin' },
      isTechnician: false,
      currentYear: 2026,
      focusServiceId: null,
      deps,
    });
    expect(out.annualPrepayTerms).toEqual([]);
    expect(out.annualPrepayEstimateSuggestion).toBeNull();
    expect(deps.buildAnnualPrepayEstimateSuggestion).not.toHaveBeenCalled();
  });
});
