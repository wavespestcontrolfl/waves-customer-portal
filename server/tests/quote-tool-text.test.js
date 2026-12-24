// The website quote tool's text (owner 2026-12-21 "build quote text",
// GATE_QUOTE_TOOL_TEXT_SINCE): the switch and the hand-over from the quote run.
// The wait and the stops: quote-tool-text-postgres.test.js.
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
const { quoteToolTextSinceDate } = require('../config/feature-gates');
const { wizardPriceShown } = require('../services/quote-tool-text');

const READY = 'Hi {first_name}, your Waves quote for {service_label} is ready.\n\nPick a time: {booking_url}\n\nReply STOP to opt out.';
const fill = (body, vars) => body.replace(/\{(\w+)\}/g, (_m, key) => vars[key]);

describe('the text', () => {
  const RUN = {
    to: '+19415550100', firstName: 'Sam', serviceLabel: 'Pest Control',
    link: 'https://portal.wavespestcontrol.com/estimate/token?website=1', published: true,
    leadId: 'lead-1', estimateId: 'estimate-1',
  };
  const sentBody = () => sendCustomerMessage.mock.calls[0][0].body;

  const GATE = 'GATE_QUOTE_TOOL_TEXT_SINCE';
  const gateBefore = process.env[GATE];
  afterAll(() => { if (gateBefore === undefined) delete process.env[GATE]; else process.env[GATE] = gateBefore; });

  beforeEach(() => {
    jest.clearAllMocks();
    process.env[GATE] = '2026-12-01T00:00:00Z';
    sendCustomerMessage.mockResolvedValue({ sent: false, blocked: true, code: 'TEST' });
    db.raw.mockResolvedValue({ rows: [{ phone_digits: '9415550100' }] });
    renderSmsTemplate.mockImplementation(async (_key, vars) => fill(READY, vars));
  });

  test('switch on: nothing goes when the price shows, only a waiting row', async () => {
    await wizardPriceShown(RUN);
    expect(db.raw).toHaveBeenCalledTimes(1);
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('switch off: the text people get today, at once, no waiting row', async () => {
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
  const since = (value) => quoteToolTextSinceDate({ GATE_QUOTE_TOOL_TEXT_SINCE: value }, now);

  test('on from the time it names', () => {
    expect(since('2026-12-22T07:00:00-05:00')).toEqual(now);
  });
  test.each([[undefined], [''], ['true'], ['2026-12-22'], ['2026-12-22T07:00:00'], ['2026-12-22T07:00:01-05:00'], ['2026-02-30T00:00:00Z']])('%s = off', (value) => {
    expect(since(value)).toBeNull();
  });
});
