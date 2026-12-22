// The website quote tool's text (owner 2026-12-21 "build quote text",
// GATE_WIZARD_PRICE_TEXT_SINCE): the number is the quote page's own, or there is
// no number. The wait and the stops: wizard-price-text-postgres.test.js.
// No network, no spend, no customer.
jest.mock('../models/db', () => {
  const chain = new Proxy(() => chain, {
    get: (_t, key) => (key === 'then' ? undefined : key === 'first' ? async () => null : key === 'select' ? async () => [] : () => chain),
  });
  const conn = jest.fn(() => chain);
  conn.raw = jest.fn(async () => ({ rows: [{ phone_digits: '9415550100' }] }));
  conn.fn = { now: () => new Date() };
  conn.schema = { hasColumn: async () => true, hasTable: async () => true };
  return conn;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: jest.fn() }));
jest.mock('../services/sms-template-renderer', () => ({ renderSmsTemplate: jest.fn() }));
jest.mock('../services/short-url', () => ({
  ...jest.requireActual('../services/short-url'),
  shortenOrPassthrough: jest.fn(async () => 'https://portal.wavespestcontrol.com/l/abcdefghij'),
}));

const db = require('../models/db');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const { renderSmsTemplate } = require('../services/sms-template-renderer');
const { countSegments } = require('../services/messaging/segment-counter');
const { wizardPriceTextSinceDate } = require('../config/feature-gates');
const { BODY } = require('../models/migrations/20261222040000_quote_wizard_price_text');
const { textPriceOf, priceWords, wizardPriceShown } = require('../services/wizard-price-text');

const READY = 'Hi {first_name}, your Waves quote for {service_label} is ready.\n\nPick a time: {booking_url}\n\nReply STOP to opt out.';
const fill = (body, vars) => body.replace(/\{(\w+)\}/g, (_m, key) => vars[key]);

// A page that sells one service by the visit, as the send snapshot freezes it.
const frequency = (over = {}) => ({
  key: 'quarterly', annual: 432, monthly: 36, perTreatment: 108, visitsPerYear: 4,
  perServiceTreatments: [{ service: 'pest_control', perTreatment: 108, displayPrice: 108, visitsPerYear: 4 }], ...over,
});
const page = (over = {}, frequencies = [frequency()]) => ({
  services: [{ key: 'pest_control', defaultFrequencyKey: 'quarterly', frequencies }],
  setupFee: { service: 'waveguard_setup', amount: 99 },
  firstVisitFees: [{ service: 'waveguard_setup', amount: 99 }],
  ...over,
});
const row = { annual_total: 432, monthly_total: 36, onetime_total: 0 };

describe('the number in the text is the one the quote page leads with', () => {
  test('one service by the visit: the page\'s price and its setup fee', () => {
    expect(textPriceOf(page(), row)).toEqual({ service: 'pest control', amount: 108, setupFee: 99 });
    expect(textPriceOf(page({ setupFee: null, firstVisitFees: [] }), row)).toEqual({ service: 'pest control', amount: 108, setupFee: 0 });
  });

  test('a real quote through the real page builder gives the page\'s own per-visit price', async () => {
    const { generateEstimate } = require('../services/pricing-engine');
    const { buildEstimateSendSnapshot } = require('../routes/admin-estimates');
    const input = {
      homeSqFt: 1800, lotSqFt: 8783, stories: 1, yearBuilt: 2005, propertyType: 'Single Family',
      services: { pest: { frequency: 'quarterly' } },
    };
    const engineResult = generateEstimate(input);
    const { recurringMonthlyAfterDiscount: monthly, recurringAnnualAfterDiscount: annual } = engineResult.summary;
    const quote = {
      id: '00000000-0000-4000-8000-000000000001', source: 'quote_wizard', status: 'draft', pricing_authority: 'SERVER',
      monthly_total: monthly, annual_total: annual, onetime_total: 0, estimate_data: { engineInputs: input, engineResult },
    };
    const { sendSnapshot } = await buildEstimateSendSnapshot(quote, () => new Date(), { delivered: false });
    const shown = sendSnapshot.pricingBundle.services[0].frequencies.find((f) => f.key === 'quarterly');

    const price = textPriceOf(sendSnapshot.pricingBundle, quote);
    expect(price.amount).toBe(shown.perTreatment);
    expect(price.amount * 4).toBeCloseTo(annual, 2);
    expect(price.setupFee).toBe(sendSnapshot.pricingBundle.setupFee.amount);
  });

  test.each([
    ['several services', page({ services: [...page().services, { key: 'lawn_care', frequencies: [] }] }), row],
    ['a service the text has no words for', page({ services: [{ key: 'termite_bait', frequencies: [frequency()] }] }), row],
    ['a one-time part', page(), { ...row, onetime_total: 150 }],
    ['a page that opens on the one-time price', page(), { ...row, estimate_data: { initialServiceMode: 'one_time' } }],
    ['the same, stored as text', page(), { ...row, estimate_data: '{"initialServiceMode":"one_time"}' }],
    ['a page that needs a staff quote', page({ quoteRequired: true }), row],
    ['a page that opens on another plan than the one quoted', page({}, [frequency({ annual: 1010.88 })]), row],
    ['a price range', page({}, [frequency({ lowConfidenceRangePct: 10 })]), row],
    ['no per-visit price on the page', page({}, [frequency({ perServiceTreatments: [], perTreatment: null })]), row],
    ['another first-visit fee', page({ firstVisitFees: [{ service: 'bond', amount: 50 }] }), row],
    ['a setup fee with no amount', page({ setupFee: { service: 'waveguard_setup' } }), row],
    ['no page data', null, row],
  ])('%s: no number', (_label, bundle, estimate) => {
    expect(textPriceOf(bundle, estimate)).toBeNull();
  });
});

describe('the text', () => {
  const RUN = {
    to: '+19415550100', firstName: 'Sam', serviceLabel: 'Pest Control', price: { service: 'pest control', amount: 108, setupFee: 99 },
    link: 'https://portal.wavespestcontrol.com/estimate/token?website=1', published: true,
    leadId: 'lead-1', estimateId: 'estimate-1',
  };
  const sentBody = () => sendCustomerMessage.mock.calls[0][0].body;

  const GATE = 'GATE_WIZARD_PRICE_TEXT_SINCE';
  const gateBefore = process.env[GATE];
  afterAll(() => { if (gateBefore === undefined) delete process.env[GATE]; else process.env[GATE] = gateBefore; });

  beforeEach(() => {
    jest.clearAllMocks();
    process.env[GATE] = '2026-12-01T00:00:00Z';
    sendCustomerMessage.mockResolvedValue({ sent: false, blocked: true, code: 'TEST' });
    db.raw.mockResolvedValue({ rows: [{ phone_digits: '9415550100' }] });
    renderSmsTemplate.mockImplementation(async (key, vars) => fill(key === 'quote_wizard_price_link' ? BODY : READY, vars));
  });

  test('two parts at most, in the plain phone alphabet, for a long name and the longest service', () => {
    const body = fill(BODY, {
      first_name: 'Maximiliana-Alexandrina', service: 'tree and shrub care',
      price: priceWords({ amount: 1065.33, setupFee: 199.5 }), quote_url: 'portal.wavespestcontrol.com/l/abcdefghij',
    });
    expect(countSegments(body)).toMatchObject({ encoding: 'GSM_7', segmentCount: 2 });
  });

  test('switch on: nothing goes when the price shows, only a waiting row', async () => {
    await wizardPriceShown(RUN);
    expect(db.raw).toHaveBeenCalledTimes(1);
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('switch off: the text people get today, at once, no number, no waiting row', async () => {
    delete process.env[GATE];
    await wizardPriceShown(RUN);
    expect(sentBody()).toBe(`Hi Sam, your Waves quote for Pest Control is ready.\n\nPick a time: ${RUN.link}\n\nReply STOP to opt out.`);
    expect(db.raw).not.toHaveBeenCalled();
    expect(sendCustomerMessage.mock.calls[0][0]).toMatchObject({ audience: 'lead', purpose: 'conversational', entryPoint: 'public_quote_booking_sms' });
    expect(sendCustomerMessage.mock.calls[0][0]).not.toHaveProperty('providerPreSendCheck');
  });

  test('switch off, no link to give: no text', async () => {
    delete process.env[GATE];
    await wizardPriceShown({ ...RUN, link: null });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('a text problem never fails the quote, on or off', async () => {
    db.raw.mockRejectedValue(new Error('down'));
    await expect(wizardPriceShown(RUN)).resolves.toBeUndefined();
    delete process.env[GATE];
    sendCustomerMessage.mockRejectedValue(new Error('timeout'));
    await expect(wizardPriceShown(RUN)).resolves.toBeUndefined();
  });
});

describe('the switch', () => {
  const now = new Date('2026-12-22T12:00:00Z');
  const since = (value) => wizardPriceTextSinceDate({ GATE_WIZARD_PRICE_TEXT_SINCE: value }, now);

  test('on from the time it names', () => {
    expect(since('2026-12-22T07:00:00-05:00')).toEqual(now);
  });
  test.each([[undefined], [''], ['true'], ['2026-12-22'], ['2026-12-22T07:00:00'], ['2026-12-22T07:00:01-05:00']])('%s = off', (value) => {
    expect(since(value)).toBeNull();
  });
});
