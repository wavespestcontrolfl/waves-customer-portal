/**
 * A technician may give a discount from the Discounts list and nothing else
 * (GATE_TECH_ESTIMATE_DISCOUNTS, owner 2026-12-24). Real pricing engine, fake discounts table.
 */
const ORIG_ENV = { ...process.env };

let mockRows = [];
const mockDb = jest.fn((table) => {
  if (table !== 'discounts') throw new Error(`unexpected table ${table}`);
  let rows = mockRows;
  const chain = {
    where: (w) => { rows = rows.filter((r) => Object.entries(w).every(([k, v]) => r[k] === v)); return chain; },
    first: async () => rows[0],
    orderBy: async () => rows,
  };
  return chain;
});
jest.mock('../models/db', () => mockDb);
jest.mock('../services/area-addon-limits', () => ({ ...jest.requireActual('../services/area-addon-limits'), attachQuoteAreaAddOnHistory: async (_db, v1Input) => v1Input }));
jest.mock('../services/pricing-engine/trusted-catalog-pricing', () => ({ withTrustedCatalogPricing: async (v1Input) => v1Input }));
jest.mock('../services/pricing-engine', () => ({ ...jest.requireActual('../services/pricing-engine'), needsSync: () => false }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { listTechDiscounts, resolveCatalogDiscount, isApprovedCatalogDiscount } = require('../services/pricing-engine/tech-catalog-discount');
const { assertNoOperatorPriceAdjustments, bindGenerateEstimateAdjustments } = require('../services/pricing-engine/operator-price-adjustments');
const { generateEstimate } = require('../services/pricing-engine');
const { serverRecomputeFromEstimateData } = require('../services/admin-estimate-persistence');
const walkup = require('../services/tech-walkup-estimates');

const row = (over) => ({ id: over.discount_key, is_active: true, show_in_estimates: true, sort_order: 1, ...over });
const SENIOR = row({ discount_key: 'senior', name: 'Senior Discount', discount_type: 'percentage', amount: '5.00', requires_senior: true });
const CATALOG = [
  SENIOR,
  row({ discount_key: 'custom_percent', name: 'Custom Percentage Discount', discount_type: 'variable_percentage', amount: '0' }),
  row({ discount_key: 'typed', name: 'Typed at the time', discount_type: 'variable_amount', amount: '50' }),
  row({ discount_key: 'gone', name: 'Old one', discount_type: 'percentage', amount: '20', is_active: false }),
  row({ discount_key: 'hidden', name: 'Office only', discount_type: 'percentage', amount: '30', show_in_estimates: false }),
  row({ discount_key: 'free', name: 'Everything free', discount_type: 'percentage', amount: '100' }),
];
const INTAKE = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', submitted_first_name: 'Sample', submitted_last_name: 'Person',
  submitted_email: 'sample@example.com', submitted_address: '1 Example Way', consent_phone_normalized: '+19415550100',
};
const REQUEST = {
  profile: { homeSqFt: 2200, lotSqFt: 8000, stories: 1, propertyType: 'SINGLE_FAMILY' },
  selectedServices: ['PEST'],
  options: { pestFreq: 4 },
};
const saveAsTech = (estimateData) => {
  const body = walkup.buildScopedEstimateBody(INTAKE, { estimateData }, { isAdmin: false });
  return serverRecomputeFromEstimateData(body.estimateData, {
    operatorAdjustmentsAllowed: false, needsSync: () => false, withTrustedCatalogPricing: async (x) => x,
  }).then((result) => ({ result, estimateData: body.estimateData }));
};

beforeEach(() => { mockRows = CATALOG; process.env.GATE_TECH_ESTIMATE_DISCOUNTS = 'true'; });
afterAll(() => { process.env = ORIG_ENV; });

test('the list holds set prices only', async () => {
  expect((await listTechDiscounts(mockDb)).map((r) => r.discount_key)).toEqual(['senior']);
});

test('a save prices the discount from the list row and reopens with it', async () => {
  const plain = await saveAsTech({ inputs: {}, engineRequest: REQUEST });
  const { result, estimateData } = await saveAsTech({ inputs: {}, engineRequest: REQUEST, catalogDiscountKey: 'senior' });
  expect(plain.result.serverResult.manualDiscount?.amount || 0).toBe(0);
  expect(result.serverResult.manualDiscount).toMatchObject({ type: 'PERCENT', value: 5, presetKey: 'senior' });
  expect(result.serverResult.recurring.grandTotal).toBeCloseTo(plain.result.serverResult.recurring.grandTotal * 0.95, 1);
  expect(estimateData.catalogDiscountKey).toBeUndefined();
  expect(estimateData.inputs).toMatchObject({ manualDiscountPreset: 'senior', manualDiscountType: 'PERCENT', manualDiscountValue: '5' });
});

test('an amount sent by the browser is still refused, also next to a real key', () => {
  for (const options of [{ manualDiscount: { type: 'PERCENT', value: 50 } }, { manualDiscount: { source: 'catalog_preset', presetKey: 'senior', type: 'PERCENT', value: 5 } }]) {
    expect(() => assertNoOperatorPriceAdjustments({ options })).toThrow(/cannot include discounts/);
    expect(() => walkup.buildScopedEstimateBody(INTAKE, { estimateData: { engineRequest: { ...REQUEST, options }, catalogDiscountKey: 'senior' } }, { isAdmin: false })).toThrow(/cannot include discounts/);
  }
});

test('the engine ignores a copy of an approved discount: only the object made here counts', async () => {
  const real = await resolveCatalogDiscount(mockDb, 'senior');
  const input = { homeSqFt: 2200, lotSqFt: 8000, stories: 1, services: { pest: { frequency: 'quarterly' } } };
  const price = bindGenerateEstimateAdjustments(generateEstimate, false);
  const amountOf = (md) => Number(price({ ...input, manualDiscount: md }).summary.manualDiscount?.amount || 0);
  expect(isApprovedCatalogDiscount(real)).toBe(true);
  expect(amountOf(real)).toBeGreaterThan(0);
  expect(amountOf(JSON.parse(JSON.stringify(real)))).toBe(0);
});

test.each(['custom_percent', 'typed', 'gone', 'hidden', 'free', 'no_such_key'])('%s is refused on save', async (key) => {
  await expect(saveAsTech({ inputs: {}, engineRequest: REQUEST, catalogDiscountKey: key })).rejects.toMatchObject({ code: 'CATALOG_DISCOUNT_UNAVAILABLE', failClosed: true });
});

test('with the switch off a technician save with a discount is refused, not repriced', async () => {
  delete process.env.GATE_TECH_ESTIMATE_DISCOUNTS;
  await expect(saveAsTech({ inputs: {}, engineRequest: REQUEST, catalogDiscountKey: 'senior' })).rejects.toMatchObject({ statusCode: 403, code: 'TECH_DISCOUNTS_OFF' });
});

test('a technician note to the customer is saved, trimmed to 1,000 characters', () => {
  const body = walkup.buildScopedEstimateBody(INTAKE, { notes: `  ${'a'.repeat(1200)}`, estimateData: { inputs: { notes: ' Gate code works. ', clientNoteShown: true } } }, { isAdmin: false });
  expect(body.notes).toHaveLength(1000);
  expect(body.estimateData.inputs).toMatchObject({ notes: 'Gate code works.', clientNoteShown: true });
});

test('the price on screen carries the discount too, through the same handler technicians use', async () => {
  const router = require('../routes/property-lookup-v2');
  const layer = router.stack.find((l) => l.route?.path === '/calculate-estimate' && l.route.methods.post);
  const handler = layer.route.stack[layer.route.stack.length - 1].handle;
  const withDiscount = (body, manualDiscount) => (manualDiscount ? { ...body, options: { ...body.options, manualDiscount } } : body);
  const preview = (extra) => new Promise((resolve) => {
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(payload) { resolve({ status: this.statusCode, payload }); } };
    handler({ body: withDiscount(JSON.parse(JSON.stringify({ ...REQUEST, options: { ...REQUEST.options, ...extra?.options } })), extra?.discount), techRole: 'technician', _operatorAdjustmentsAllowed: false }, res);
  });
  const discount = await resolveCatalogDiscount(mockDb, 'senior');
  // The walk-up route hands the engine the server's own object; a copy of it would be refused.
  const scoped = require('../routes/tech-walkup-estimates').scopeCalculateEstimateBody({ submitted_address: INTAKE.submitted_address }, { options: { catalogDiscountKey: 'senior' } }, { serverOptions: { manualDiscount: discount } });
  expect(scoped.options.catalogDiscountKey).toBeUndefined();
  const withIt = await preview({ discount: scoped.options.manualDiscount });
  expect(withIt).toMatchObject({ status: 200, payload: { manualDiscount: { presetKey: 'senior', value: 5 } } });
  expect(withIt.payload.manualDiscount.amount).toBeGreaterThan(0);
  const forged = await preview({ options: { manualDiscount: { type: 'PERCENT', value: 50 } } });
  expect(forged.payload.manualDiscount?.amount || 0).toBe(0);
});

test('an office save that does not reprice keeps the discount a technician gave', async () => {
  const { resolveEstimateWritePayload } = require('../services/admin-estimate-persistence');
  const write = (body, isAdmin) => resolveEstimateWritePayload({
    database: mockDb, body, technicianId: 't1', technician: { id: 't1' }, now: () => new Date('2026-12-24T18:00:00Z'), requireServerPricing: true, disallowPriceAdjustments: !isAdmin,
    recompute: (ed, deps) => serverRecomputeFromEstimateData(ed, { ...deps, needsSync: () => false, withTrustedCatalogPricing: async (x) => x }),
  });
  const plain = await write(walkup.buildScopedEstimateBody(INTAKE, { estimateData: { inputs: {}, engineRequest: REQUEST } }, { isAdmin: false }), false);
  const given = await write(walkup.buildScopedEstimateBody(INTAKE, { estimateData: { inputs: {}, engineRequest: REQUEST, catalogDiscountKey: 'senior' } }, { isAdmin: false }), false);
  expect(given.annual_total).toBeLessThan(plain.annual_total);
  const stored = JSON.parse(given.estimate_data);
  const again = await write({ address: INTAKE.submitted_address, estimateData: { inputs: stored.inputs, engineRequest: stored.engineRequest, result: stored.result, summary: { manualDiscount: stored.result.manualDiscount } } }, true);
  expect(again.annual_total).toBe(given.annual_total);
});
