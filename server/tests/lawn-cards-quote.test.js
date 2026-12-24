// The live quote on a card report: the quote page's own price, for this customer's own home, only while it can be accepted.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const mockPage = { isEstimateAcceptActive: jest.fn(), buildPricingBundle: jest.fn(), estimatePublicBlockingState: jest.fn(), resolveEstimateQuoteRequirement: jest.fn() };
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
const quoteFor = (row = { customer_id: 'c1', report_contract: { cards: { price: 19 } } }, rows = [ESTIMATE]) => liveLawnQuote(row, { knex: knexWith(rows) });

beforeEach(() => {
  asked.length = 0;
  mockPage.isEstimateAcceptActive.mockReturnValue(true);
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
  ['another home or customer', () => mockIsFor.mockResolvedValue(false)],
  ['a quote with no lawn price', () => mockPage.buildPricingBundle.mockResolvedValue({ services: [] })],
  ['a pricing error', () => mockPage.buildPricingBundle.mockRejectedValue(new Error('no'))],
])('%s shows no quote', async (_name, breakIt) => {
  breakIt();
  expect(await quoteFor()).toBeNull();
});

test('an assessment with no customer looks nothing up', async () => {
  expect(await quoteFor({ customer_id: null })).toBeNull();
  expect(asked).toEqual([]);
});
