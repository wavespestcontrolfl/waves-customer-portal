/**
 * Intelligence Bar — order the office's cart from a store
 * server/services/intelligence-bar/store-order-tools.js
 *
 * Owner ruling 2026-12-24 (bar access to vendor orders, owner login only). The two taps of the office's cart on Schedule,
 * through the same functions (procurement/tech-cart.js):
 *   price_store_order   Order: asks the store for its own total on every priced line of that store. Buys nothing.
 *   buy_store_order     Buy: approves exactly that total. Spends money.
 *
 * Each is its own confirm card, owner login only, never owner-direct, platform path only, dark behind GATE_IB_STORE_ORDERS;
 * the cart's own switch (GATE_OFFICE_CART_ORDERS) must be on too. A technician's own cart is answered on Schedule.
 *
 *   unconfirmed -> a PREVIEW: nothing is changed. `_version` pins the store, the branch, every line and the total.
 *   confirmed   -> re-derives the preview and refuses with preview_changed on any drift, then runs the tap once. The tap
 *                  checks the lines, their amounts and the total again under its own locks.
 */
const logger = require('../logger');

const STORE = { store: { type: 'string', maxLength: 100, description: 'The store, as the operator said it. Leave out when they named none.' } };
const STORE_ORDER_TOOLS = [
  {
    name: 'price_store_order',
    description: `Ask a store for its own total on the office's cart: the first of two steps to order supplies. It buys nothing. The order Mac reads the total at the store's checkout, which takes a few minutes; buy_store_order is the second step. It covers every priced product of that store in the cart. The first call changes nothing; the owner approves on the confirmation card. Owner login only.
If it answers with a list of stores or branches, ask which one; never pick.
To add a product to the cart use create_restock_request. Use for: "order the SiteOne cart", "what does SiteOne want for the cart".`,
    input_schema: { type: 'object', properties: { ...STORE, branch: { type: 'string', maxLength: 100, description: 'The pickup branch, as the operator said it' } } },
    _sideEffects: true,
  },
  {
    name: 'buy_store_order',
    description: `Buy the office's cart from a store at the total the store gave: the second step, after price_store_order. SPENDS MONEY. Also use it to see whether the store has answered: without a ready total it says where things stand and buys nothing. The owner approves on the confirmation card. Owner login only.
Use for: "buy the SiteOne order", "did SiteOne answer yet".`,
    input_schema: { type: 'object', properties: { ...STORE } },
    _sideEffects: true,
  },
];

const refusal = (error, code, extra = {}) => ({ error, code, ...extra });
const cart = () => require('../procurement/tech-cart');
const usd = (cents) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const products = (n) => `${n} product${n === 1 ? '' : 's'}`;
const squash = (text) => String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
// The one entry the words name, or null: a full name first, else words inside one name only.
function named(entries, said) {
  const words = squash(said);
  const full = entries.filter((entry) => squash(entry.name) === words);
  const found = full.length ? full : entries.filter((entry) => words && ` ${squash(entry.name)} `.includes(` ${words} `));
  return found.length === 1 ? found[0] : null;
}

// The office's cart as its screen reads it, for one store the portal can order from.
async function readStoreCart(input) {
  if (!cart().officeCartOrdersLive()) return refusal('Ordering from the cart is switched off. Buy it at the store.', 'cart_orders_off');
  const { lines } = await require('../procurement/order-cart').buildOrderCart();
  const { orderStores, quotes, pickup, mac } = await cart().readOfficeOrders({ lines });
  const stores = [...new Map(lines.filter((line) => line.store).map((line) => [line.store.id, line.store])).values()];
  if (!stores.length) return refusal('The office’s cart has nothing with a store to buy it from.', 'cart_empty');
  const orderable = stores.filter(({ id }) => orderStores.includes(id));
  const store = input.store ? named(stores, input.store) : orderable.length === 1 && orderable[0];
  if (!store) return refusal('Ask which store.', 'choose_store', { stores: stores.map(({ id, name }) => ({ name, portal_can_order: orderStores.includes(id) })) });
  if (!orderStores.includes(store.id)) return refusal(`The portal can’t order from ${store.name}. Buy it at the store, then mark it bought on Schedule.`, 'store_by_hand');
  const own = lines.filter((line) => line.store?.id === store.id);
  const priced = own.filter((line) => line.costCents > 0 && !line.plusShipping);
  if (!priced.length) return refusal(`Nothing from ${store.name} in the cart has a price. Buy it at the store.`, 'no_price');
  return { store, priced, left: own.filter((line) => !priced.includes(line)), quote: quotes[store.id] || null, pickup: pickup?.storeId === store.id ? pickup : null, mac };
}

const pin = (lines) => lines.map((line) => ({ id: line.requestId, quantity: line.quantity, cents: line.costCents }));
const listLines = (lines) => lines.map((line) => `${line.name}, ${line.amountText}`);
const leftLine = (left) => (left.length ? `Not included, no full price: ${left.map((line) => line.name).join(', ')}` : null);
const MAC = { offline: 'The order Mac is not running, so this waits until it is', failing: 'The order Mac’s last run failed. Check Chrome on it' };
const DECIDED = { asked: 'price_pending', ready: 'already_priced', blocked: 'over_limit' };

// ── price_store_order ──────────────────────────────────────────
// Where the store already answered for this branch, the next step is Buy, as on the screen.
function quoteStands(quote, branchId, store) {
  if (!DECIDED[quote?.state] || (branchId && quote.branchId && quote.branchId !== branchId)) return null;
  const words = {
    asked: `${store.name} was already asked and has not answered yet.`,
    ready: `${store.name} already answered: ${usd(quote.totalCents)}. Use buy_store_order.`,
    blocked: `${store.name} answered ${usd(quote.totalCents)}, but: ${quote.why}. Buy it at the store.`,
  };
  return refusal(words[quote.state], DECIDED[quote.state]);
}

async function buildPricePlan(input) {
  const read = await readStoreCart(input);
  if (read.error) return read;
  const { store, priced, left, quote, pickup, mac } = read;
  const branch = pickup ? named(pickup.branches, input.branch) : null;
  if (pickup && !branch) return refusal('Ask which branch to pick it up at.', 'choose_branch', { branches: pickup.branches.map(({ name }) => name) });
  if (!pickup && input.branch) return refusal(`There is no choice of branch at ${store.name} here. Ask whether to go on without one.`, 'no_branch_choice');
  const stands = quoteStands(quote, branch?.id, store);
  if (stands) return stands;
  const shownCents = priced.reduce((sum, line) => sum + line.costCents, 0);
  return {
    preview: true,
    tool: 'price_store_order',
    store: store.name,
    branch: branch?.name || null,
    amount: usd(shownCents),
    lines: [
      `Ask ${store.name}${branch ? ` ${branch.name}` : ''} for its total on ${products(priced.length)}. This buys nothing`,
      ...listLines(priced),
      `About ${usd(shownCents)} on our prices, before the store’s tax and fees`,
      leftLine(left),
      MAC[mac],
    ].filter(Boolean),
    _version: { store: store.id, branch: branch?.id || null, cents: shownCents, lines: pin(priced) },
    note: 'PREVIEW ONLY: the store was not asked.',
  };
}

async function commitPrice(version) {
  await cart().orderOfficeCart({ requestIds: version.lines.map((line) => line.id), shownCents: version.cents, branchId: version.branch });
  return { success: true, note: 'The store is being asked for its total. Nothing was bought. When it answers, buy_store_order shows the total to approve.' };
}

// ── buy_store_order ────────────────────────────────────────────
const NOT_READY = {
  asked: (store) => refusal(`${store.name} has not answered yet. Nothing was bought.`, 'price_pending'),
  blocked: (store, quote) => refusal(`${store.name} wants ${usd(quote.totalCents)}, but: ${quote.why}. Buy it at the store.`, 'over_limit'),
  stopped: (store, quote) => refusal(`The last try with ${store.name} stopped: ${quote.why}${quote.name ? ` (${quote.name})` : ''}. Nothing was bought. Use price_store_order to ask again.`, 'price_stopped'),
};

async function buildBuyPlan(input) {
  const read = await readStoreCart(input);
  if (read.error) return read;
  const { store, priced, left, quote, mac } = read;
  if (!quote) return refusal(`There is no total from ${store.name} for the cart as it is now. Use price_store_order first.`, 'not_priced');
  if (quote.state !== 'ready') return NOT_READY[quote.state](store, quote);
  const at = require('../procurement/siteone-branches').branchName(quote.branchId);
  return {
    preview: true,
    tool: 'buy_store_order',
    store: store.name,
    branch: at,
    amount: usd(quote.totalCents),
    lines: [
      `Buy ${products(priced.length)} from ${store.name}${at ? ` ${at}` : ''} for ${usd(quote.totalCents)}`,
      ...listLines(priced),
      quote.payCard && `Charged online to the card saved at the store, ${quote.payCard}`,
      quote.short.length > 0 && `The store does not show enough of: ${quote.short.join(', ')}. It is still ordered`,
      'If the store asks for more than this at checkout, or it is not ordered within 2 hours, nothing is bought and it goes back to the cart',
      leftLine(left),
      MAC[mac],
    ].filter(Boolean),
    _version: { store: store.id, quote: quote.id, cents: quote.totalCents, payCard: quote.payCard, lines: pin(priced), short: quote.short },
    note: 'PREVIEW ONLY: nothing was bought.',
  };
}

async function commitBuy(version, context) {
  await cart().buyQuote({ quoteId: version.quote, totalCents: version.cents, payCard: version.payCard, adminId: context.technicianId });
  return { success: true, amount: usd(version.cents), note: 'Approved and sent to be ordered. The store has not confirmed it yet: the cart on Schedule shows when it is ordered, or why it was not.' };
}

const TOOLS = {
  price_store_order: { build: buildPricePlan, commit: commitPrice },
  buy_store_order: { build: buildBuyPlan, commit: commitBuy },
};

const cardLines = (preview) => (preview?.preview === true
  ? preview.lines.map((text) => ({ kind: preview.tool === 'buy_store_order' ? 'billing' : 'operational', text })) : []);

async function commit(tool, input, context) {
  const pinned = input._verified_store_order_version;
  if (!pinned) return refusal('Use the confirmation card to approve this.', 'approval_required');
  if (!context.technicianId) return refusal('Sign in again to order from a store.', 'permission_denied');
  const plan = await tool.build(input);
  if (plan.error) return refusal(`Nothing was done: ${plan.error}`, plan.code, { preview_changed: true });
  if (JSON.stringify(plan._version) !== JSON.stringify(pinned)) {
    return refusal('The cart changed after the card was shown, so nothing was done. Ask again for a fresh card.', 'preview_changed', { preview_changed: true });
  }
  try {
    return await tool.commit(pinned, context);
  } catch (err) {
    // The tap's own refusal: its transaction was rolled back.
    if (err.statusCode) return { failed: true, code: err.code || 'refused', error: `Nothing was done: ${err.message}` };
    logger.error(`[intelligence-bar:store-order] outcome unknown (${err.code || err.name || 'error'})`);
    return { outcome_unknown: true, code: 'execution_interrupted', error: 'This may or may not have gone through. Look at the cart on Schedule before trying again.' };
  }
}

async function executeStoreOrderTool(toolName, input = {}, actionContext = {}) {
  const tool = TOOLS[toolName];
  if (!tool) return { error: `Unknown tool: ${toolName}` };
  if (actionContext.fullAccess !== true) return refusal('Ordering from a store in the bar is limited to the owner account.', 'permission_denied');
  if (!require('../../config/feature-gates').ibStoreOrdersLive()) return refusal('Ordering from a store in the bar is switched off.', 'gate_off');
  try {
    // Only /confirm-action sets confirmed (route-derived, never a model param).
    return input.confirmed === true ? await commit(tool, input, actionContext) : await tool.build(input);
  } catch (err) {
    logger.error(`[intelligence-bar:store-order] failed (${err.code || err.name || 'error'})`);
    return input.confirmed === true
      ? { failed: true, code: 'not_done', error: 'The cart could not be checked, so nothing was done.' }
      : { error: 'Could not read the cart. Try again.' };
  }
}

module.exports = { STORE_ORDER_TOOLS, executeStoreOrderTool, cardLines };
