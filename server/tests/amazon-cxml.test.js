// The messages of Amazon Punchout (services/procurement/amazon-cxml.js): what we send, and what we refuse to read.
const cxml = require('../services/procurement/amazon-cxml');

const SESSION = '135-4871846-5290837';
const item = ({ quantity = 2, price = '12.50', currency = 'USD', aux = `${SESSION},1`, asin = 'B000EXMPL1', name = 'Gloves &amp; bags' } = {}) => `<ItemIn quantity="${quantity}"><ItemID><SupplierPartID>${asin}</SupplierPartID><SupplierPartAuxiliaryID>${aux}</SupplierPartAuxiliaryID></ItemID><ItemDetail><UnitPrice><Money currency="${currency}">${price}</Money></UnitPrice><Description xml:lang="en">${name}</Description><UnitOfMeasure>EA</UnitOfMeasure><Classification domain="UNSPSC">46181504</Classification></ItemDetail></ItemIn>`;
const cart = (items, header = '', doctype = '<!DOCTYPE cXML SYSTEM "http://xml.cxml.org/schemas/cXML/1.2.024/cXML.dtd">') => `<?xml version="1.0"?>${doctype}<cXML payloadID="x" timestamp="y"><Message><PunchOutOrderMessage><BuyerCookie>cookie-1</BuyerCookie><PunchOutOrderMessageHeader operationAllowed="create"><Total><Money currency="USD">1.00</Money></Total>${header}</PunchOutOrderMessageHeader>${items}</PunchOutOrderMessage></Message></cXML>`;
const answer = (code, inside = '') => `<cXML><Response><Status code="${code}" text="t"/>${inside}</Response></cXML>`;

describe('reading a cart', () => {
  test('lines, and a total added up here, not the one the message claims', () => {
    const read = cxml.readCart(cart(item() + item({ quantity: 1, price: '3.99', aux: `${SESSION},2`, asin: 'B000EXMPL2' }), '<Shipping><Money currency="USD">5.00</Money></Shipping><Tax><Money currency="USD">2.03</Money></Tax>'));
    expect(read).toMatchObject({ buyerCookie: 'cookie-1', itemCents: 2899, shippingCents: 500, taxCents: 203, totalCents: 3602 });
    expect(read.lines[0]).toEqual({ itemId: 'B000EXMPL1', auxiliaryId: `${SESSION},1`, quantity: 2, unitCents: 1250, name: 'Gloves & bags', unit: 'EA', classification: '46181504' });
  });
  test('no tax and no shipping in it: said as unknown, not zero', () => expect(cxml.readCart(cart(item()))).toMatchObject({ shippingCents: null, taxCents: null, totalCents: 2500 }));
  test.each([
    ['its own entities', cart(item({ name: '&e;' }), '', '<!DOCTYPE cXML [<!ENTITY e "x">]>')],
    ['an entity it never declared', cart(item({ name: '&e;' }))],
    ['another currency', cart(item({ currency: 'CAD' }))],
    ['a negative price', cart(item({ price: '-1.00' }))],
    ['a part of a cent', cart(item({ price: '1.005' }))],
    ['a price in words', cart(item({ price: '1e3' }))],
    ['half a piece', cart(item({ quantity: 1.5 }))],
    ['no pieces', cart(item({ quantity: 0 }))],
    ['more money than the database can hold', cart(item({ quantity: 999, price: '30000.00' }))],
    ['1,000 pieces', cart(item({ quantity: 1000 }))],
    ['no cart number', cart(item({ aux: '' }))],
    ['two carts in one', cart(item() + item({ aux: '135-4871846-5290838,2' }))],
    ['the same line twice', cart(item() + item())],
    ['51 lines', cart(Array.from({ length: 51 }, (_, i) => item({ aux: `${SESSION},${i + 1}` })).join(''))],
    ['something else', answer(200)],
    ['no XML', 'hello'],
    ['nothing', ''],
  ])('refuses %s', (_, xml) => { expect(() => cxml.readCart(xml)).toThrow(expect.objectContaining({ badMessage: true })); });
});

describe('reading an answer', () => {
  test.each([[answer(200), 200], [answer(401), 401], ['<html>200</html>', null], ['', null], [answer('2OO'), null], ['<cXML><Response><Status code="401"/><Status code="200"/></Response></cXML>', null], ['<cXML><Response><Status code="401"/></Response><Response><Status code="200"/></Response></cXML>', null], ['<cXML><Response/></cXML>', null], ['<cXML><Response><Status code="400"/></Response><Response/></cXML>', null], [`${answer(400)}${answer(200)}`, null], [`${answer(400)}<html/>`, null], ['<cXML><Response><Status code="400" code="200"/></Response></cXML>', null], ['<cXML><Response><Status code="400" text=">" code="200"/></Response></cXML>', null], ['<cXML><Response><Status code="200" text="OK">Done</Status></Response></cXML>', 200], [answer(400).slice(0, -1), null]])('%s', (xml, code) => expect(cxml.readStatus(xml)).toBe(code));
  const page = (url, code = 200) => cxml.readSetup(answer(code, `<PunchOutSetupResponse><StartPage><URL>${url}</URL></StartPage></PunchOutSetupResponse>`));
  test('sends staff only to an https page on amazon.com', () => {
    expect(page('https://www.amazon.com/eprocurement/punchout?a=1&amp;b=2')).toBe('https://www.amazon.com/eprocurement/punchout?a=1&b=2');
    for (const url of ['http://www.amazon.com/x', 'https://amazon.com.example.com/x', 'https://evilamazon.com/x', 'javascript:alert(1)', '']) expect(page(url)).toBeNull();
    expect(page('https://www.amazon.com/x', 500)).toBeNull();
  });
});

describe('the order', () => {
  const header = { login: 'login-1', secret: 's<&1', live: false, payloadId: 'p-1@waves-portal', at: new Date('2026-12-28T04:00:00Z') };
  const { lines } = cxml.readCart(cart(item() + item({ quantity: 1, price: '3.99', aux: `${SESSION},2`, asin: 'B000EXMPL2' })));
  const build = (live, over) => cxml.orderRequest({ ...header, live }, { poNumber: 'WAVES-1', userEmail: 'buyer@example.com', lines, itemCents: 2899, shippingCents: null, taxCents: null, ...over });
  test('carries every line with the cart number Amazon gave it, and our address', () => {
    const xml = build(false);
    expect(xml).toContain('<ItemOut quantity="2" lineNumber="1"><ItemID><SupplierPartID>B000EXMPL1</SupplierPartID><SupplierPartAuxiliaryID>135-4871846-5290837,1</SupplierPartAuxiliaryID>');
    expect(xml).toContain('<ItemOut quantity="1" lineNumber="2">');
    expect(xml).toContain('<Description xml:lang="en">Gloves &amp; bags</Description>');
    expect(xml).toMatch(/type="new"><Total><Money currency="USD">28\.99<\/Money><\/Total><ShipTo>.*<Street>13649 Luxe Ave #110<\/Street><City>Bradenton<\/City><State>FL<\/State><PostalCode>34211<\/PostalCode>/);
    expect(xml).toContain('<SharedSecret>s&lt;&amp;1</SharedSecret>');
    expect(xml).not.toMatch(/<Tax>|<Shipping>/);
  });
  test('the total is the items alone, with shipping and tax next to it', () => {
    const xml = build(false, { shippingCents: 599, taxCents: 203 });
    expect(xml).toContain('<Total><Money currency="USD">28.99</Money></Total>');
    expect(xml).toContain('<Shipping><Money currency="USD">5.99</Money>');
    expect(xml).toContain('<Tax><Money currency="USD">2.03</Money>');
  });
  test('reads a price with zeros after the cents', () => expect(cxml.readCart(cart(item({ price: '12.5000' }))).itemCents).toBe(2500));
  test('says test unless it is told live', () => {
    expect(build(false)).toContain('<Request deploymentMode="test">');
    expect(build(true)).toContain('<Request deploymentMode="production">');
  });
});
