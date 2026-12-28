// The public address Amazon's cart comes back to (routes/amazon-cart-return.js): what it answers, and when it never reaches the cart code.
const express = require('express');

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/procurement/amazon-orders', () => ({ ...jest.requireActual('../services/procurement/amazon-orders'), receiveCart: jest.fn() }));
jest.mock('../models/db', () => jest.fn());
jest.mock('../routes/public-newsletter', () => ({ renderConfirmPage: (heading, body) => `<h1>${heading}</h1>${body}` }));
const { receiveCart } = require('../services/procurement/amazon-orders');

const SETTINGS = {
  GATE_AMAZON_PUNCHOUT: 'true', AMAZON_PUNCHOUT_LOGIN: 'login-1', AMAZON_PUNCHOUT_SECRET: 'secret-1', AMAZON_PUNCHOUT_USER_EMAIL: 'buyer@example.com',
  AMAZON_PUNCHOUT_ORDER_URL: 'https://orders.amazonsedi.com/po', AMAZON_PUNCHOUT_MODE: 'test', AMAZON_PUNCHOUT_MAX_EXTRA_CENTS: '0',
};
const TOKEN = 'ab'.repeat(32);
const PATH = `/api/public/amazon-cart/${TOKEN}`;
let server;
// A fresh router each time: its own limiter. `{ status, text, headers }` of one request, as Amazon's page would send it.
const listen = () => new Promise((resolve) => {
  const app = express();
  jest.isolateModules(() => app.use('/api/public/amazon-cart', require('../routes/amazon-cart-return')));
  server = app.listen(0, '127.0.0.1', resolve);
});
const send = async (path, options) => {
  const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, options);
  return { status: res.status, text: await res.text(), headers: Object.fromEntries(res.headers) };
};
const post = (body = { 'cXML-urlencoded': '<cXML/>' }, path = PATH) => send(path, { method: 'POST', headers: { Origin: 'https://www.amazon.com', 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString() });

describe('the address Amazon sends a cart back to', () => {
  beforeEach(async () => { Object.assign(process.env, SETTINGS); receiveCart.mockReset().mockResolvedValue({ empty: false }); await listen(); });
  afterEach(async () => { for (const key of Object.keys(SETTINGS)) delete process.env[key]; await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }); });

  test('saves the cart and says that nothing is ordered', async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.text).toContain('Nothing is ordered yet');
    expect(res.headers).toMatchObject({ 'referrer-policy': 'no-referrer', 'cache-control': expect.stringContaining('no-store') });
    expect(receiveCart).toHaveBeenCalledWith({ token: TOKEN, xml: '<cXML/>' });
  });
  test('reads the base64 form of the field too', async () => {
    await post({ 'cxml-base64': Buffer.from('<cXML>é</cXML>').toString('base64') });
    expect(receiveCart).toHaveBeenCalledWith({ token: TOKEN, xml: '<cXML>é</cXML>' });
  });
  test('switched off, or not one token: the plain 404 of any unknown address, with nothing read', async () => {
    expect((await post(undefined, '/api/public/amazon-cart/short')).status).toBe(404);
    expect((await send(PATH)).status).toBe(404);
    for (const off of [{ GATE_AMAZON_PUNCHOUT: 'yes' }, { AMAZON_PUNCHOUT_SECRET: '' }, { AMAZON_PUNCHOUT_MODE: 'Test' }]) {
      Object.assign(process.env, SETTINGS, off);
      const dark = await post();
      expect(dark.status).toBe(404);
      expect(dark.text).not.toContain('could not be saved');
      expect(dark.headers['ratelimit-limit']).toBeUndefined();
    }
    expect(receiveCart).not.toHaveBeenCalled();
  });
  test.each([['too large', { 'cXML-urlencoded': 'x'.repeat(300 * 1024) }], ['without a cart', { other: 'x' }], ['with the cart twice', 'cxml-urlencoded=a&cxml-urlencoded=b']])('a form %s is not read', async (_, body) => {
    const res = await post(body);
    expect(res.status).toBe(404);
    expect(res.text).toContain('could not be saved');
    expect(receiveCart).not.toHaveBeenCalled();
  });
  test('used and refused get one page that never says nothing was ordered, and failed says less', async () => {
    receiveCart.mockResolvedValueOnce(false);
    const used = await post();
    receiveCart.mockRejectedValueOnce(Object.assign(new Error('not a cart'), { badMessage: true }));
    const bad = await post();
    expect(used.status).toBe(404);
    expect(used.text).not.toContain('Nothing was ordered');
    expect([bad.status, bad.text]).toEqual([used.status, used.text]);
    receiveCart.mockRejectedValueOnce(new Error('database secret'));
    const down = await post();
    expect(down.status).toBe(503);
    expect(down.text).not.toContain('Nothing was ordered');
    expect(down.text).not.toContain('secret');
  });
  test('the eleventh in a minute waits', async () => {
    const codes = [];
    for (let i = 0; i < 11; i += 1) codes.push((await post()).status);
    expect(codes).toEqual([...Array(10).fill(200), 429]);
  });
});
