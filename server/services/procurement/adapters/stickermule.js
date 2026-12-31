/**
 * procurement/adapters/stickermule.js: reads the account's past Sticker Mule orders. It cannot place one: automatic
 * ordering was retired (owner 2026-12-30, "delete sticker mule"). Ask Waves and Claude use it (get_sticker_mule_orders).
 */
// The origin is fixed: the key is only ever sent here.
const BASE_URL = 'https://www.stickermule.com';
const TIMEOUT_MS = 30000;
const PAGE_MAX = 50; // the largest page the API serves

const apiKey = () => String(process.env.STICKERMULE_API_KEY || '').trim();
const configured = () => !!apiKey();

// The newest orders as the vendor lists them (at most one page, no item lines).
async function recentOrders() {
  const res = await fetch(`${BASE_URL}/api/orders?limit=${PAGE_MAX}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${apiKey()}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Sticker Mule orders: HTTP ${res.status}`);
  const body = JSON.parse(await res.text());
  const orders = Array.isArray(body) ? body : body?.orders;
  if (!Array.isArray(orders)) throw new Error('Sticker Mule orders: the answer holds no order list');
  return orders;
}

module.exports = { configured, recentOrders };
