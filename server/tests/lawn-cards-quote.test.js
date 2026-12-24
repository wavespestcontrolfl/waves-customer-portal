// The live quote on a card report: the quote page's own price, for this customer's own home, only while it can be accepted.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const mockPage = { isEstimateAcceptActive: jest.fn(), reconcileFrozenMembershipSnapshot: jest.fn(), buildPricingBundle: jest.fn(), estimatePublicBlockingState: jest.fn(), resolveEstimateQuoteRequirement: jest.fn() };
jest.mock('../routes/estimate-public', () => mockPage);
const mockIsFor = jest.fn();
jest.mock('../services/estimate-photo-assessment', () => ({ assessmentIsForEstimate: (...args) => mockIsFor(...args) }));
const { liveLawnQuote } = require('../services/lawn-cards/quote');

const bundleAt = (price) => ({ services: [{ key: 'lawn_care', defaultFrequencyKey: 'nine', frequencies: [{ key: 'nine', perServiceTreatments: [{ displayPrice: price, visitsPerYear: 9 }] }] }] });
const asked = [];
const knexWith = (rows) => () => {
  const query = { limit: async () => rows };
  ['where', 'whereIn', 'whereNull', 'orderBy'].forEach((name) => { query[name] = (...args) => { asked.push([name, ...args]); return query; }; });
  return query;
};
// Prices on the row itself are decoys: only the quote page's own number may be shown.
const ESTIMATE = { id: 'e1', token: 'tok', monthly_total: 41.25, annual_total: 495, estimate_data: '{"price":12}' };
const quoteFor = (row = { customer_id: 'c1', staff_edits: { first_released_to: 'c1' }, report_contract: { cards: { price: 19 } } }, rows = [ESTIMATE]) => liveLawnQuote(row, { knex: knexWith(rows) });

beforeEach(() => {
  asked.length = 0;
  mockPage.isEstimateAcceptActive.mockReturnValue(true);
  mockPage.reconcileFrozenMembershipSnapshot.mockResolvedValue(undefined);
  mockPage.buildPricingBundle.mockResolvedValue(bundleAt(55));
  mockPage.estimatePublicBlockingState.mockResolvedValue(null);
  mockIsFor.mockResolvedValue(true);
});

test('the price and visits are the quote page’s own', async () => {
  expect(await quoteFor()).toEqual({ url: '/estimate/tok', per_visit: 55, visits: 9 });
  expect(asked).toEqual(expect.arrayContaining([['where', { customer_id: 'c1' }], ['whereIn', 'status', ['sent', 'viewed']], ['whereNull', 'archived_at']]));
});

test.each([
  ['a quote that can no longer be accepted', () => mockPage.isEstimateAcceptActive.mockReturnValue(false)],
  ['a quote its own page blocks', () => mockPage.estimatePublicBlockingState.mockResolvedValue({ code: 'quote_required' })],
  ['a member discount that could not be checked', () => mockPage.reconcileFrozenMembershipSnapshot.mockResolvedValue({ ok: false })],
  ['another home or customer', () => mockIsFor.mockResolvedValue(false)],
  ['a quote with no lawn price', () => mockPage.buildPricingBundle.mockResolvedValue({ services: [] })],
  ['a pricing error', () => mockPage.buildPricingBundle.mockRejectedValue(new Error('no'))],
])('%s shows no quote', async (_name, breakIt) => {
  breakIt();
  expect(await quoteFor()).toBeNull();
});

test('the lapsed member is priced again before the price is read', async () => {
  mockPage.reconcileFrozenMembershipSnapshot.mockImplementation(async (estimate) => { estimate.repriced = true; return { ok: true }; });
  mockPage.buildPricingBundle.mockImplementation(async (estimate) => bundleAt(estimate.repriced ? 60 : 55));
  expect((await quoteFor()).per_visit).toBe(60);
});

test('a technician’s preview carries no quote link; the office’s does', async () => {
  const { assessmentDetailFor } = require('../services/tech-photo-assessments');
  const detail = { assessment: { can_release: false }, customer_preview: { cards: {}, quote: { url: '/estimate/tok' } } };
  const seen = await assessmentDetailFor({ techRole: 'technician', technicianId: 't1' }, { customer_id: null }, detail);
  expect(seen.customer_preview).toEqual({ cards: {} });
  expect(JSON.stringify(seen)).not.toContain('/estimate/');
  expect((await assessmentDetailFor({ techRole: 'admin' }, {}, detail)).customer_preview.quote).toBeDefined();
});

test('a link first released to no one, or to someone else, looks nothing up', async () => {
  expect(await quoteFor({ customer_id: null })).toBeNull();
  expect(await quoteFor({ customer_id: 'c1' })).toBeNull();
  expect(await quoteFor({ customer_id: 'c1', staff_edits: { first_released_to: null } })).toBeNull();
  expect(await quoteFor({ customer_id: 'c1', staff_edits: { first_released_to: 'c0' } })).toBeNull();
  expect(asked).toEqual([]);
});
