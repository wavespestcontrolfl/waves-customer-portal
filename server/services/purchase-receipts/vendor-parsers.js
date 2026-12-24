/**
 * purchase-receipts/vendor-parsers.js — deterministic email parsers for 6
 * non-Amazon/non-SiteOne vendors (DoMyOwn, Gemplers, Home Depot, Sprayer Depot,
 * Sticker Mule, TIPCO). Pure module: caller (sweep.js) enforces hasAlignedAuth
 * on trigger and companion emails. EXTRA_VENDOR_CUTOFF prevents replaying
 * pre-launch orders (e.g. Nov 30 DoMyOwn Antapex already logged manually).
 *
 * Note on trigger events: Home Depot (package and store deliveries), Sticker Mule, and TIPCO send delivery
 * emails and trigger on delivery. DoMyOwn, Gemplers, and Sprayer Depot do not
 * send delivery emails (confirmed against prod Gmail), so they trigger on
 * shipment confirmation (paired with an authenticated order confirmation where
 * the order IDs match; Sprayer Depot's NetSuite shipment notice omits items and
 * uses a separate SO#, so it logs a no_items placeholder + office bell).
 */
const EXTRA_VENDOR_CUTOFF = new Date('2026-12-04T12:00:00Z');
const DOMYOWN_FROM = 'support@domyown.com';
const GEMPLERS_FROM = 'customerservice@gemplers.com';
const HOMEDEPOT_FROMS = ['homedepot@order.homedepot.com', 'homedepotpro@order.homedepot.com'];
const SPRAYERDEPOT_FROM = 'sales@sprayerdepot.com';
const STICKERMULE_FROM = 'help@stickermule.com';
const TIPCO_FROM = 'info@tipco.green';

const normFrom = (email) => String(email?.from_address || '').trim().toLowerCase();
const normSubject = (email) => String(email?.subject || '').trim();
const normalizeTitleKey = (title) => String(title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const escapeRe = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const fallbackShipmentKey = (email, primary, secondary) => primary || secondary || email?.gmail_id || email?.id || null;

function stripHtml(html) {
  if (!html) return '';
  return String(html)
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|td|th)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;|&#8199;|&#847;|&shy;/gi, ' ')
    .replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&times;|&#215;/gi, '×').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/[ \t]+/g, ' ')
    .split('\n').map((l) => l.trim()).filter(Boolean).join('\n');
}

function extractText(email) {
  const body = String(email?.body_text || '').replace(/\r\n/g, '\n').trim();
  return body || stripHtml(email?.body_html);
}

// --- DoMyOwn ---
// Only auto-applies confirmation quantities when the confirmation explicitly
// states "Shipment 1 of 1" so split shipments never double-claim order totals.
function parseDoMyOwnConfirmation(text) {
  const singleShipment = /\bShipment\s+1\s+of\s+1\b/i.test(text);
  const quantities = new Map();
  if (!singleShipment) return quantities;
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  for (let i = 1; i < lines.length; i++) {
    const qtyMatch = lines[i].match(/^\*?(\d+)\s*x\s+(.+?)\*?$/i);
    if (!qtyMatch) continue;
    const qty = Number(qtyMatch[1]);
    const title = lines[i - 1].replace(/^Shipment\s+\d+\s+of\s+\d+:\s*.*?\*\s*/i, '').trim();
    if (qty > 0 && title) quantities.set(normalizeTitleKey(title), qty);
  }
  return quantities;
}

function extractDoMyOwnShippedTitles(text) {
  const start = text.match(/\*?This shipment contains:\*?/i);
  if (!start) return [];
  let section = text.slice(start.index + start[0].length);
  const stop = section.match(/Other Items That May Interest You|Please reply to this email|Track My Order/i);
  if (stop) section = section.slice(0, stop.index);
  return section.split('\n')
    .map((l) => l.replace(/^\s*[-*•]\s*/, '').trim())
    .filter((l) => l && !/^<https?:/i.test(l));
}

function parseDoMyOwn(email, companions = []) {
  const text = extractText(email);
  const orderNumber = text.match(/\*?Order\s+ID:\*?\s*(\d+)/i)?.[1] || null;
  const shipmentId = text.match(/\*?Shipment\s+ID:\*?\s*(\d+)/i)?.[1] || null;
  const titles = extractDoMyOwnShippedTitles(text);

  let qtyMap = new Map();
  if (orderNumber) {
    const conf = companions.find((c) => {
      const cText = extractText(c);
      const m = cText.match(/\*?Order\s*#:\*?\s*(\d+)/i) || cText.match(/Order\s+Confirmation\s*#(\d+)/i);
      return m && m[1] === orderNumber;
    });
    if (conf) qtyMap = parseDoMyOwnConfirmation(extractText(conf));
  }

  const items = titles.map((title) => {
    const key = normalizeTitleKey(title);
    return { title, quantity: qtyMap.has(key) ? qtyMap.get(key) : null };
  });
  return { orderNumber, shipmentId, shipmentKey: fallbackShipmentKey(email, shipmentId, orderNumber), items };
}

// --- Gemplers ---
// Requires an exact word-boundary match on orderNumber (never guesses an
// unrelated confirmation) and parses trailing `× N` per line so dimensions
// like "4 x 5 inches" stay intact in the title.
function parseGemplersConfirmation(text) {
  const start = text.match(/Order\s+summary/i);
  if (!start) return [];
  let section = text.slice(start.index + start[0].length);
  const stop = section.match(/\b(?:Subtotal|Discount|Customer information)\b/i);
  if (stop) section = section.slice(0, stop.index);

  const items = [];
  for (const rawLine of section.split('\n')) {
    const line = rawLine.trim();
    const m = line.match(/^(.+?)\s*×\s*(\d+)\s*$/);
    if (!m) continue;
    const title = m[1].replace(/^Item\s*#.*?\$\d[\d.,]*\s*/i, '').trim();
    const quantity = Number(m[2]);
    if (title && quantity > 0 && !/^(?:Item\s*#|Availability)/i.test(title)) items.push({ title, quantity });
  }
  return items;
}

function parseGemplers(email, companions = []) {
  const text = extractText(email);
  const orderNumber = text.match(/Sales\s+Order\s*#\s*([A-Z0-9-]+)/i)?.[1] || text.match(/Order\s*#\s*([A-Z0-9-]+)/i)?.[1] || null;
  const partialOrBackorder = /\b(?:partial|backorder(?:ed)?|remaining items)\b/i.test(text);
  let paired = null;
  if (orderNumber && !partialOrBackorder) {
    const exactRe = new RegExp(`(?<![A-Z0-9-])${escapeRe(orderNumber)}(?![A-Z0-9-])`, 'i');
    const matches = companions.filter((c) => exactRe.test(normSubject(c)) || exactRe.test(extractText(c)));
    if (matches.length === 1) paired = matches[0];
  }
  const items = paired ? parseGemplersConfirmation(extractText(paired)) : [];
  return { orderNumber, shipmentId: orderNumber, shipmentKey: fallbackShipmentKey(email, orderNumber, null), items };
}

// --- Home Depot ---
// Verified single-shipment deliveries key by tracking number (fallback
// orderNumber). Missing or split-shipment deliveries hold as no_items under
// the delivery email's own id so a second package is never swallowed by an
// earlier package's key.
function extractHomeDepotTracking(email) {
  const flat = stripHtml(email?.body_html || email?.body_text).replace(/\s+/g, ' ');
  const fromText = flat.match(/Tracking\s*#:\s*([A-Z0-9]{8,})/i)?.[1];
  if (fromText) return fromText;
  const rawHtml = String(email?.body_html || '');
  return rawHtml.match(/track(?:ing)?(?:Nums?|Number|Id)?(?:=|%3D)([A-Z0-9]{8,})/i)?.[1] || null;
}

function parseHomeDepotShipped(email) {
  const flat = stripHtml(email?.body_html || email?.body_text).replace(/\n+/g, ' ').replace(/\s+/g, ' ');
  const shipmentId = extractHomeDepotTracking(email);
  const items = [];
  const itemRe = /([A-Za-z0-9$][^\n]{4,180}?)\s+SKU\s*#\s*\d+(?:\s+Internet\s*#\s*\d+)?\s+Qty:\s*(\d+)/gi;
  let m;
  while ((m = itemRe.exec(flat)) !== null) {
    const title = m[1].trim()
      .replace(/^.*(?:Tracking\s*#:\s*[A-Z0-9]+|Delivery\s+by:\s*[A-Za-z]+|Estimated\s+Delivery\s+[^$]{3,30})\s+/i, '')
      .replace(/^\$\d[\d.,]*\s*/, '')
      .trim();
    const quantity = Number(m[2]);
    if (title && quantity > 0) items.push({ title, quantity });
  }
  return { shipmentId, items };
}

function homeDepotOrderToken(email) {
  return normSubject(email).match(/\border\s*#\s*([A-Z0-9-]+)\s+delivered\b/i)?.[1] || null;
}

function parseHomeDepot(email, companions = []) {
  const orderNumber = homeDepotOrderToken(email);
  const deliveryTracking = extractHomeDepotTracking(email);
  let shipmentId = null;
  let items = [];
  if (orderNumber && deliveryTracking) {
    const orderRe = new RegExp(`order\\s*#\\s*${escapeRe(orderNumber)}\\s+shipped\\b`, 'i');
    const matched = companions
      .filter((c) => orderRe.test(normSubject(c)))
      .map(parseHomeDepotShipped)
      .filter((p) => p.shipmentId && p.shipmentId.toUpperCase() === deliveryTracking.toUpperCase());
    if (matched.length === 1) ({ shipmentId, items } = matched[0]);
  }
  const shipmentKey = items.length
    ? fallbackShipmentKey(email, shipmentId, orderNumber)
    : (email?.gmail_id || email?.id || orderNumber || null);
  return { orderNumber, shipmentId, shipmentKey, items };
}

// Store deliveries (first seen 2026-12-18): one "We delivered your order." email, no Shipped email, no tracking
// number, the order number and items in its own body. "We received your delivery order!" is only the confirmation.
// Each email keys by its own id, so the same email never counts twice and a second delivery is never swallowed.
// Nothing seen so far shows whether a second email on one order lists its own items or the whole order again, so
// only the order's first delivery is read into items; a later one, or a body that isn't exactly one Delivered
// group, is recorded as no_items and a person logs it.
const HOMEDEPOT_STORE_SUBJECT_RE = /^we delivered your order[.!]?$/i;
const HOMEDEPOT_PRICE_RE = /^\$\d[\d.,]*$/;
// A picture opens every item; then an optional brand line, the title, and the numbers.
const HOMEDEPOT_STORE_ITEM_RE = /^\[img\]\n(?:(.+)\n)?(.+)\nSKU #\s*\d+\n(?:Internet #\s*\d+\n)?Qty:\s*([1-9]\d*)$/gm;

const homeDepotStoreText = (email) => stripHtml(String(email?.body_html || email?.body_text || '')
  .replace(/<img\b[^>]*>/gi, '<br>[img]<br>').replace(/&nbsp;?/gi, ' '));
const homeDepotBodyOrder = (text) => text.match(/\bOrder\s*#\s*([A-Z0-9-]{6,})/i)?.[1] || null;

function homeDepotStoreItems(text) {
  const groups = text.split(/^You might also like$/im)[0].split(/^Delivered$/m);
  if (groups.length !== 2) return [];
  const items = [...groups[1].matchAll(HOMEDEPOT_STORE_ITEM_RE)];
  // Every SKU must be one of the items, and nothing but a price or picture may sit between them: another heading
  // there would be another group (still on its way, cancelled).
  if (!items.length || items.length !== (groups[1].match(/^SKU #/gm) || []).length) return [];
  const between = items.slice(1).map((item, i) => groups[1].slice(items[i].index + items[i][0].length, item.index));
  const clean = between.join('\n').split('\n').every((line) => !line || line === '[img]' || HOMEDEPOT_PRICE_RE.test(line));
  return clean ? items.map(([, brand, title, quantity]) => ({ title: [brand, title].filter(Boolean).join(' '), quantity: Number(quantity) })) : [];
}

function parseHomeDepotStoreDelivery(email, companions = []) {
  const text = homeDepotStoreText(email);
  const orderNumber = homeDepotBodyOrder(text);
  const deliveredBefore = companions.some((c) => c.id !== email.id
    && (homeDepotOrderToken(c) || (HOMEDEPOT_STORE_SUBJECT_RE.test(normSubject(c)) && homeDepotBodyOrder(homeDepotStoreText(c)))) === orderNumber
    && new Date(c.received_at) <= new Date(email.received_at));
  return {
    orderNumber, shipmentId: null, shipmentKey: email?.gmail_id || email?.id || null,
    items: deliveredBefore ? [] : homeDepotStoreItems(text),
  };
}

// --- Sticker Mule ---
function parseStickerMuleJsonLd(html) {
  const scriptRe = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = scriptRe.exec(String(html || ''))) !== null) {
    try {
      const data = JSON.parse(m[1]);
      if (data && data['@type'] === 'ParcelDelivery') return data;
    } catch {
      // Ignore malformed JSON-LD blocks.
    }
  }
  return null;
}

function parseStickerMule(email) {
  const ld = parseStickerMuleJsonLd(email?.body_html);
  const orderNumber = normSubject(email).match(/^your order\s+([A-Z0-9-]+)\s+arrived!?$/i)?.[1] || ld?.partOfOrder?.orderNumber || null;
  const shipmentId = ld?.trackingNumber || null;
  const rawItems = Array.isArray(ld?.itemShipped) ? ld.itemShipped : (ld?.itemShipped ? [ld.itemShipped] : []);
  // Sticker Mule ParcelDelivery JSON-LD omits pack quantity; use an explicit
  // positive integer when present, else null (held as unverified for review).
  const items = rawItems.map((e) => {
    const title = String(e?.name || '').trim();
    const rawQty = Number(e?.quantity);
    const quantity = Number.isInteger(rawQty) && rawQty > 0 ? rawQty : null;
    return title ? { title, quantity } : null;
  }).filter(Boolean);
  return { orderNumber, shipmentId, shipmentKey: fallbackShipmentKey(email, shipmentId, orderNumber), items };
}

// --- TIPCO (Shopify delivery format) ---
function parseTipco(email) {
  const orderNumber = normSubject(email).match(/^a shipment from order\s*#?([A-Z0-9-]+)\s+has been delivered$/i)?.[1] || null;
  const text = extractText(email);
  const shipmentId = text.match(/tracking number:\s*([A-Z0-9]+)/i)?.[1] || null;
  const items = [];
  const start = text.match(/Items in this shipment/i);
  if (start) {
    let section = text.slice(start.index + start[0].length);
    const stop = section.match(/If you have any questions|View your order/i);
    if (stop) section = section.slice(0, stop.index);
    for (const rawLine of section.split('\n')) {
      const line = rawLine.trim();
      if (!line || /^-+$/.test(line)) continue;
      const m = line.match(/^(.+?)\s*×\s*(\d+)\s*$/);
      if (m && Number(m[2]) > 0) items.push({ title: m[1].trim(), quantity: Number(m[2]) });
    }
  }
  return { orderNumber, shipmentId, shipmentKey: fallbackShipmentKey(email, shipmentId, orderNumber), items };
}

// --- Sprayer Depot (NetSuite shipment notice; itemless) ---
// Sprayer Depot sends no delivery email and its NetSuite shipment email omits
// line items (with an SO# that does not match the Shopify W# confirmation).
// Capturing the authenticated shipment notice logs a no_items placeholder +
// office bell so every web and phone order is accounted for.
const SPRAYERDEPOT_SUBJECT_RE = /^your order\s*#?\s*([A-Z0-9-]+)\s+has shipped!?$/i;

function parseSprayerDepot(email) {
  const text = extractText(email);
  const orderNumber = normSubject(email).match(SPRAYERDEPOT_SUBJECT_RE)?.[1]
    || text.match(/Your Order Number:[ \t]*([A-Z0-9-]+)/i)?.[1]
    || null;
  const shipmentId = text.match(/Shipment Tracking Number:[ \t]*([A-Z0-9]{8,})\b/i)?.[1] || null;
  // Key by tracking number when present so split shipments on one SO# get
  // distinct rows; fall back to the email's own id (not orderNumber) when
  // tracking is blank or "N/A" so a second untracked shipment is never swallowed.
  const shipmentKey = shipmentId || email?.gmail_id || email?.id || orderNumber || null;
  return { orderNumber, shipmentId, shipmentKey, items: [] };
}

const EXTRA_VENDORS = [
  {
    vendor: 'domyown', noun: 'DoMyOwn shipment', label: 'DoMyOwn shipment', triggerFroms: [DOMYOWN_FROM],
    isTrigger: (e) => normFrom(e) === DOMYOWN_FROM && /^your order has shipped!?$/i.test(normSubject(e)),
    companion: { froms: [DOMYOWN_FROM], subjectLike: '%Order Confirmation%', lookbackDays: 30 },
    parse: parseDoMyOwn,
  },
  {
    vendor: 'gemplers', noun: 'Gemplers shipment', label: 'Gemplers shipment', triggerFroms: [GEMPLERS_FROM],
    isTrigger: (e) => normFrom(e) === GEMPLERS_FROM && /^your gemplers order is on its way/i.test(normSubject(e)),
    companion: { froms: [GEMPLERS_FROM], subjectLike: 'Order #%confirmed%', lookbackDays: 14 },
    parse: parseGemplers,
  },
  {
    vendor: 'homedepot', noun: 'Home Depot delivery', label: 'Home Depot delivery', triggerFroms: HOMEDEPOT_FROMS,
    isTrigger: (e) => HOMEDEPOT_FROMS.includes(normFrom(e)) && /\border\s*#\s*[A-Z0-9-]+\s+delivered\b/i.test(normSubject(e)),
    companion: { froms: HOMEDEPOT_FROMS, subjectLike: '%Shipped%', lookbackDays: 30, extractOrderToken: homeDepotOrderToken },
    parse: parseHomeDepot,
  },
  {
    vendor: 'homedepot', noun: 'Home Depot delivery', label: 'Home Depot delivery', triggerFroms: HOMEDEPOT_FROMS,
    isTrigger: (e) => HOMEDEPOT_FROMS.includes(normFrom(e)) && HOMEDEPOT_STORE_SUBJECT_RE.test(normSubject(e)),
    companion: { froms: HOMEDEPOT_FROMS, subjectLike: '%delivered%', lookbackDays: 30 },
    parse: parseHomeDepotStoreDelivery,
  },
  {
    vendor: 'sprayerdepot', noun: 'Sprayer Depot shipment', label: 'Sprayer Depot shipment', triggerFroms: [SPRAYERDEPOT_FROM],
    isTrigger: (e) => normFrom(e) === SPRAYERDEPOT_FROM && SPRAYERDEPOT_SUBJECT_RE.test(normSubject(e)),
    companion: null, parse: parseSprayerDepot,
  },
  {
    vendor: 'stickermule', noun: 'Sticker Mule delivery', label: 'Sticker Mule delivery', triggerFroms: [STICKERMULE_FROM],
    isTrigger: (e) => normFrom(e) === STICKERMULE_FROM && /^your order\s+[A-Z0-9-]+\s+arrived!?$/i.test(normSubject(e)),
    companion: null, parse: parseStickerMule,
  },
  {
    vendor: 'tipco', noun: 'TIPCO delivery', label: 'TIPCO delivery', triggerFroms: [TIPCO_FROM],
    isTrigger: (e) => normFrom(e) === TIPCO_FROM && /^a shipment from order\s*#?[A-Z0-9-]+\s+has been delivered$/i.test(normSubject(e)),
    companion: null, parse: parseTipco,
  },
];

const EXTRA_VENDOR_FROMS = [...new Set(EXTRA_VENDORS.flatMap((v) => v.triggerFroms))];
const findExtraVendorSpec = (email) => EXTRA_VENDORS.find((spec) => spec.isTrigger(email)) || null;
const isExtraVendorReceiptEmail = (email) => Boolean(findExtraVendorSpec(email));
const parseExtraVendorEmail = (email, companions = []) => {
  const spec = findExtraVendorSpec(email);
  return spec ? { spec, parsed: spec.parse(email, companions) } : null;
};

module.exports = {
  EXTRA_VENDORS, EXTRA_VENDOR_FROMS, EXTRA_VENDOR_CUTOFF,
  findExtraVendorSpec, isExtraVendorReceiptEmail, parseExtraVendorEmail,
};
