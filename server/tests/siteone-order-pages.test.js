'use strict';
// The look-only reader of our SiteOne orders, on page text shaped as the live pages are. Every number and name here is made up.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const fs = require('fs');
const { parseOrderList, parseOrder, readOrderPages } = require('../services/procurement/siteone-order-pages');

const ACCOUNT = '1234567';
const LIST = `HOME  MY ACCOUNT  ORDERS
My Orders (4  results)
 Ship-to : ${ACCOUNT} Synthetic Company
ORDER NUMBER 
BRANCH
M900000004
January 8, 2027
$1,044.59
Processing
Future pickup
9
M900000003
Thanks
900000003-001
January 7, 2027
$248.45
Closed
Pickup
238
M900000002
January 6, 2027
$0.00
Canceled
Future pickup
9
`;
const detail = (number, { po = 'NA', items = '', day = '01/09/2027' } = {}) => `Order # ${number}
PICK-UP INFORMATION
Date & Time:
${day}
Any Time
P.O. NUMBER
${po}
PLACED BY
Sam Sample
STATUS
Processing
Order Summary
PRODUCT INFORMATION
UNIT PRICE
QUANTITY
TOTAL
BUY AGAIN
${items}
Payment Method
Payment Details
Subtotal
$9.00`;
const TWO = `D00001204
Synthetic Herbicide 10 oz....
In Stock at Sampletown FL #1.
$133.200 / EA
2
$266.40
Buy Again
22028000
Synthetic Gasket
 Available by Request 
i
$8.528 / EA
0
$0.00
Request a Quote`;

test('the list: a PO line, no invoice and an unknown status are all read', () => {
  expect(parseOrderList(LIST, ACCOUNT)).toEqual([
    { number: 'M900000004', placedOn: '2027-01-08', totalCents: 104459, status: 'Processing', branchStoreId: '9' },
    { number: 'M900000003', placedOn: '2027-01-07', totalCents: 24845, status: 'Closed', branchStoreId: '238' },
    { number: 'M900000002', placedOn: '2027-01-06', totalCents: 0, status: 'Canceled', branchStoreId: '9' },
  ]);
});

test('a row it cannot read is left out and told; another account, or no row at all, stops the read', () => {
  const skipped = jest.fn(() => ({ a: 'logger, which Winston answers with' }));
  expect(parseOrderList(LIST.replace('January 8, 2027', 'Soon'), ACCOUNT, skipped).map(({ number }) => number)).toEqual(['M900000003', 'M900000002']);
  expect(skipped).toHaveBeenCalledTimes(1);
  expect(() => parseOrderList(LIST, '7654321')).toThrow('not our account');
  expect(() => parseOrderList(` Ship-to : ${ACCOUNT} Synthetic Company\nNo orders`, ACCOUNT)).toThrow('could not be read');
});

test('an order: its products, amounts, PO and pick-up day, and no price', () => {
  expect(parseOrder(detail('M900000004', { po: 'WAVES-1A2B3C4D', items: TWO }), 'M900000004')).toEqual({
    poNumber: 'WAVES-1A2B3C4D', pickupOn: '2027-01-09',
    items: [{ sku: 'D00001204', title: 'Synthetic Herbicide 10 oz', quantity: 2 }, { sku: '22028000', title: 'Synthetic Gasket', quantity: 0 }],
  });
  expect(parseOrder(detail('M900000004', { items: TWO, day: 'Later' }), 'M900000004')).toMatchObject({ poNumber: null, pickupOn: null });
});

test.each([
  ['another order', () => parseOrder(detail('M900000005', { items: TWO }), 'M900000004')],
  ['no products', () => parseOrder(detail('M900000004'), 'M900000004')],
  ['a product with no amount', () => parseOrder(detail('M900000004', { items: TWO.replace('\n2\n', '\nsome\n') }), 'M900000004')],
  ['a line left over', () => parseOrder(detail('M900000004', { items: `${TWO}\nSomething new` }), 'M900000004')],
])('%s is not read as that order', (_what, read) => { expect(read).toThrow('could not be read'); });

// A Chrome that answers pages by path. Anything else the reader would do to a page is not there, so it would throw.
function chrome(pages, { links = [], signIn = false } = {}) {
  const opened = [];
  let at = null;
  const page = {
    setDefaultTimeout() {}, waitForTimeout: async () => {}, close: jest.fn(async () => {}),
    url: () => (signIn ? 'https://www.siteone.com/en/login' : `https://www.siteone.com${at}`),
    goto: async (url) => { at = url.replace('https://www.siteone.com', ''); opened.push(at); return { status: () => (pages[at] === undefined ? 403 : 200) }; },
    locator: (selector) => ({ count: async () => 0, innerText: async () => pages[at], evaluateAll: async () => (selector === 'a[href]' ? links : []) }),
  };
  const browser = { contexts: () => [{ newPage: async () => page }], close: jest.fn(async () => {}) };
  return { opened, page, browser, connect: async () => browser };
}
const env = { SITEONE_CDP_URL: 'http://127.0.0.1:9224', SITEONE_APPROVED_ACCOUNT: ACCOUNT };
const LIST_PATH = `/en/my-account/orders/${ACCOUNT}_US`;
const path = (number) => `/en/my-account/order/${ACCOUNT}_US/${number}-001?branchNo=9&shipmentCount=1`;

test('it opens the list and the pages asked for, by the list\'s own links, and closes only its own tab', async () => {
  const links = [path('900000004'), 'https://elsewhere.example/en/my-account/order/1234567_US/900000002-001', '/en/cart'];
  const { opened, page, connect } = chrome({ [LIST_PATH]: LIST, [path('900000004')]: detail('M900000004', { items: TWO }) }, { links });
  const onSkipped = jest.fn();
  const orders = await readOrderPages({ env, connect, tryMs: 0, wants: async () => ['M900000004', 'M900000002'], onSkipped });
  expect(orders.map(({ number, details }) => [number, details?.items.length || null])).toEqual([['M900000004', 2], ['M900000003', null], ['M900000002', null]]);
  expect(onSkipped).toHaveBeenCalledTimes(1);
  expect(opened).toEqual([LIST_PATH, path('900000004')]);
  expect(page.close).toHaveBeenCalledTimes(1);
});

test.each([
  ['signed out', chrome({ [LIST_PATH]: LIST }, { signIn: true }), 'signed Chrome out'],
  ['refused by SiteOne', chrome({}), 'answered 403'],
  ['a page that asks for something', chrome({ [LIST_PATH]: 'Are you a person?' }), 'could not be read'],
])('%s stops the whole read, and the tab is closed', async (_what, { connect, page, opened }, message) => {
  await expect(readOrderPages({ env, connect, tryMs: 0, wants: async () => [] })).rejects.toThrow(message);
  expect(opened).toHaveLength(1);
  expect(page.close).toHaveBeenCalledTimes(1);
});

test('with no stand-in, it connects to the Chrome at that address itself', async () => {
  await expect(readOrderPages({ env: { ...env, SITEONE_CDP_URL: 'http://127.0.0.1:9' }, wants: async () => [] })).rejects.toThrow(/Chrome is not reachable on http:\/\/127\.0\.0\.1:9: .*ECONNREFUSED/s);
});

test('nothing in it can click, type or reach the cart', () => {
  const code = fs.readFileSync(require.resolve('../services/procurement/siteone-order-pages'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  expect(code).not.toMatch(/\.(click|fill|press|type|check|tap|dispatchEvent|submit)\(|\/cart|checkout/);
});
