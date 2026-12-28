/**
 * procurement/amazon-cxml.js — the four cXML messages of Amazon Business Punchout, and nothing else: no database, no network.
 *   setupRequest   ours -> Amazon: open a shopping session for one staff member
 *   readSetup      Amazon's answer: the page to send that person to
 *   readCart       Amazon -> ours, through the browser: the cart they filled. Untrusted: anyone can post to the return address
 *   orderRequest   ours -> Amazon: buy exactly that cart
 *   readStatus     Amazon's answer to it
 * Guide: Amazon Business Punchout, October 2025. A line is bought by the id Amazon gave it (SupplierPartAuxiliaryID,
 * "session,line"), so a cart is never edited, merged or used twice.
 */
const xml2js = require('xml2js');
const { WAVES_ADDRESS_LINE } = require('../../constants/business');

const MAX_LINES = 50; // Amazon refuses an order over either
const MAX_QUANTITY = 999;
const MAX_TOTAL_CENTS = 10000000; // far over any limit, and well inside what the columns hold
const AUXILIARY_ID = /^(\d{3}-\d{7}-\d{7}),(\d{1,3})$/;
const ITEM_ID = /^[A-Z0-9]{10}$/;
const MONEY = /^\d{1,7}(\.\d{1,2}0{0,2})?$/; // whole cents: a part of a cent, times a quantity, would not add up to what Amazon charges

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
// Control characters are not allowed in XML at all, even escaped.
const esc = (value) => String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/[&<>"']/g, (c) => ESCAPES[c]);  
const dollars = (cents) => (cents / 100).toFixed(2);
const money = (cents) => `<Money currency="USD">${dollars(cents)}</Money>`;

function message({ login, secret, live, payloadId, at }, request) {
  const credential = (identity, more = '') => `<Credential domain="NetworkId"><Identity>${esc(identity)}</Identity>${more}</Credential>`;
  return '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE cXML SYSTEM "http://xml.cxml.org/schemas/cXML/1.2.024/cXML.dtd">'
    + `<cXML payloadID="${esc(payloadId)}" timestamp="${at.toISOString()}"><Header><From>${credential(login)}</From><To>${credential('Amazon')}</To>`
    + `<Sender>${credential(login, `<SharedSecret>${esc(secret)}</SharedSecret>`)}<UserAgent>Waves Portal</UserAgent></Sender></Header>`
    + `<Request deploymentMode="${live ? 'production' : 'test'}">${request}</Request></cXML>`;
}

const setupRequest = (header, { buyerCookie, userEmail, returnUrl }) => message(header, '<PunchOutSetupRequest operation="create">'
  + `<BuyerCookie>${esc(buyerCookie)}</BuyerCookie><Extrinsic name="UserEmail">${esc(userEmail)}</Extrinsic>`
  + `<BrowserFormPost><URL>${esc(returnUrl)}</URL></BrowserFormPost></PunchOutSetupRequest>`);

// "13649 Luxe Ave #110, Bradenton, FL 34211"
function shipTo() {
  const [street, city, stateZip] = WAVES_ADDRESS_LINE.split(',').map((part) => part.trim());
  const [state, zip] = stateZip.split(' ');
  return { street, city, state, zip };
}

/** The order. cXML's Total is the items alone: shipping and tax are said next to it, never in it. */
function orderRequest(header, { poNumber, userEmail, lines, itemCents, shippingCents, taxCents }) {
  const to = shipTo();
  const address = '<Address isoCountryCode="US" addressID="waves"><Name xml:lang="en">Waves Pest Control</Name><PostalAddress name="default"><DeliverTo>Waves Pest Control</DeliverTo>'
    + `<Street>${esc(to.street)}</Street><City>${esc(to.city)}</City><State>${esc(to.state)}</State><PostalCode>${esc(to.zip)}</PostalCode><Country isoCountryCode="US">United States</Country></PostalAddress>`
    + `<Email name="default">${esc(userEmail)}</Email></Address>`;
  const items = lines.map((line, i) => `<ItemOut quantity="${line.quantity}" lineNumber="${i + 1}"><ItemID><SupplierPartID>${esc(line.itemId)}</SupplierPartID><SupplierPartAuxiliaryID>${esc(line.auxiliaryId)}</SupplierPartAuxiliaryID></ItemID>`
    + `<ItemDetail><UnitPrice>${money(line.unitCents)}</UnitPrice><Description xml:lang="en">${esc(line.name)}</Description><UnitOfMeasure>${esc(line.unit)}</UnitOfMeasure>`
    + `<Classification domain="UNSPSC">${esc(line.classification)}</Classification></ItemDetail></ItemOut>`).join('');
  const extra = (tag, cents) => (cents == null ? '' : `<${tag}>${money(cents)}<Description xml:lang="en">${tag}</Description></${tag}>`);
  return message(header, `<OrderRequest><OrderRequestHeader orderID="${esc(poNumber)}" orderDate="${header.at.toISOString()}" type="new"><Total>${money(itemCents)}</Total>`
    + `<ShipTo>${address}</ShipTo><BillTo>${address}</BillTo>${extra('Shipping', shippingCents)}${extra('Tax', taxCents)}<Extrinsic name="UserEmail">${esc(userEmail)}</Extrinsic></OrderRequestHeader>${items}</OrderRequest>`);
}

const bad = (why) => Object.assign(new Error(why), { badMessage: true });
const text = (node) => String((node && typeof node === 'object' ? node._ : node) ?? '').trim();
const first = (node, ...path) => path.reduce((at, key) => at?.[key]?.[0], node);

/** The parsed <cXML>. sax never fetches the DTD and refuses entities it does not know; a document that declares its own is refused before that. */
function parse(xml) {
  if (/<!ENTITY|<!DOCTYPE[^>]*\[/i.test(xml)) throw bad('declares entities');
  // The parser stops at the end of the first document and says nothing about what follows it.
  if (String(xml).split(/<\/cXML\s*>/).length !== 2 || !/<\/cXML\s*>\s*$/.test(xml)) throw bad('not one whole document');
  let root;
  xml2js.parseString(xml, { async: false }, (err, result) => { root = err ? null : result?.cXML; });
  if (!root || typeof root !== 'object') throw bad('not cXML');
  return root;
}

function cents(node, what) {
  const amount = first(node, 'Money');
  const value = text(amount);
  if (!MONEY.test(value)) throw bad(`${what} is not an amount`);
  if (amount.$?.currency !== 'USD') throw bad(`${what} is not in US dollars`);
  return Math.round(Number(value) * 100);
}
const maybeCents = (node, what) => (node == null ? null : cents(node, what));

function readLine(item) {
  const quantity = Number(item.$?.quantity);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) throw bad('a quantity is not a whole number from 1 to 999');
  const itemId = text(first(item, 'ItemID', 'SupplierPartID'));
  const auxiliaryId = text(first(item, 'ItemID', 'SupplierPartAuxiliaryID'));
  if (!ITEM_ID.test(itemId) || !AUXILIARY_ID.test(auxiliaryId)) throw bad('a line has no Amazon item or cart number');
  const detail = first(item, 'ItemDetail');
  return {
    itemId, auxiliaryId, quantity, unitCents: cents(first(detail, 'UnitPrice'), 'a price'),
    name: text(first(detail, 'Description')).replace(/\s+/g, ' ').slice(0, 300) || itemId,
    unit: text(first(detail, 'UnitOfMeasure')).slice(0, 10) || 'EA', classification: text(first(detail, 'Classification')).slice(0, 40),
  };
}

/** Amazon's own number of the cart a line came in. */
const amazonCartOf = (line) => AUXILIARY_ID.exec(line.auxiliaryId)[1];

/** The cart Amazon posted: `{ buyerCookie, lines, itemCents, shippingCents, taxCents, totalCents }`. Throws `badMessage` for anything it cannot vouch for. */
function readCart(xml) {
  const order = first(parse(xml), 'Message', 'PunchOutOrderMessage');
  if (!order) throw bad('not a cart');
  const lines = (order.ItemIn || []).map(readLine);
  if (lines.length > MAX_LINES) throw bad('more than 50 lines');
  if (new Set(lines.map(amazonCartOf)).size > 1) throw bad('lines from more than one cart');
  if (new Set(lines.map((line) => line.auxiliaryId)).size !== lines.length) throw bad('the same line twice');
  const header = first(order, 'PunchOutOrderMessageHeader');
  const shippingCents = maybeCents(first(header, 'Shipping'), 'shipping');
  const taxCents = maybeCents(first(header, 'Tax'), 'tax');
  // Our own sum, never the message's: its Total may leave shipping and tax out.
  const itemCents = lines.reduce((sum, line) => sum + line.unitCents * line.quantity, 0);
  const totalCents = itemCents + (shippingCents || 0) + (taxCents || 0);
  if (totalCents > MAX_TOTAL_CENTS) throw bad('more than any order of ours');
  return { buyerCookie: text(first(order, 'BuyerCookie')), lines, itemCents, shippingCents, taxCents, totalCents };
}

const STATUS_TAG = /<Status\b(?:[^>"']|"[^"]*"|'[^']*')*>/g;

/** cXML status code of an answer, or null when it does not say exactly one. The parser drops a doubled `code` silently. */
function readStatus(xml) {
  try {
    const answers = [parse(xml).Response || []].flatMap((all) => (all.length === 1 ? all[0].Status || [] : []));
    const said = (xml.match(STATUS_TAG) || []).join().match(/\scode\s*=/g) || [];
    const code = answers.length === 1 && said.length === 1 ? answers[0].$?.code : null;
    return /^\d{3}$/.test(code) ? Number(code) : null;
  } catch { return null; }
}

/** Amazon's shopping page for a session, or null: only an https address on amazon.com. */
function readSetup(xml) {
  if (readStatus(xml) !== 200) return null;
  try {
    const url = new URL(text(first(parse(xml), 'Response', 'PunchOutSetupResponse', 'StartPage', 'URL')));
    return url.protocol === 'https:' && /(^|\.)amazon\.com$/.test(url.hostname) ? url.href : null;
  } catch { return null; }
}

module.exports = { setupRequest, orderRequest, readCart, readStatus, readSetup, amazonCartOf };
