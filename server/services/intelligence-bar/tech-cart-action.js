/**
 * Intelligence Bar: a technician's own cart, as Cart on Schedule has it (client TechCart, services/procurement/tech-cart.js).
 * server/services/intelligence-bar/tech-cart-action.js
 *
 * Two taps, as on their screen: a product goes in the cart, then the cart goes to the store or to the office. Which products
 * they may order, the sizes, the store, the weekly limit and who buys alone are all decided by the app's own routes, called
 * with the technician's sign-in. No price is ever here: the app sends a technician none.
 */
const { refusal, callApp } = require('./tech-app-call');
const { TECH_RESTOCK_MAX_PACKS } = require('../inventory-order-sizes');

const CART = '/api/admin/inventory/tech-cart';

const tools = [{
  name: 'change_my_cart',
  description: `Put one product in the technician's own cart, change how many, or take it out (count 0), as the plus and minus on Schedule do. It returns a PREVIEW first and changes nothing.
Nothing is ordered and the office is not told: order_my_cart does that. One product at a time; for several, prepare the next one after they tap.
Ask how many when they did not say. Never guess a product or a number. count is the whole number of containers they want in the cart, not how many to add.
Use for: "put two bottles of Termidor in my cart", "make it three", "take the Taurus out".`,
  input_schema: {
    type: 'object',
    properties: {
      product: { type: 'string', minLength: 1, description: 'The product, as they said it' },
      count: { type: 'integer', minimum: 0, maximum: TECH_RESTOCK_MAX_PACKS, description: 'How many containers the cart should hold. 0 takes it out' },
    },
    required: ['product', 'count'],
  },
}, {
  name: 'order_my_cart',
  description: `Send the technician's cart for one store, as the Order or Ask button in their cart does. It returns a PREVIEW first and sends nothing.
The app decides which it is: for a technician the owner lets buy alone it is ordered inside the company's weekly limit, else the office is asked to buy it. The card says which. Never promise that it is ordered before the card says so.
It holds no prices: for a cost or what is left of the limit, say the office has that.
Use for: "order my cart", "send my SiteOne order to the Bradenton branch", "ask the office to buy it".`,
  input_schema: {
    type: 'object',
    properties: {
      store: { type: 'string', description: 'The store, when the cart holds more than one' },
      branch: { type: 'string', description: 'The branch to pick it up at, when they named one' },
    },
  },
}];

const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

/** The one row they mean by name, or a refusal that names the ones it could be. */
function named(rows, said, { none, many }) {
  const exact = rows.filter((row) => same(row.name, said));
  const found = exact.length ? exact : rows;
  if (found.length === 1) return { row: found[0] };
  if (!found.length) return { failed: refusal(none, 'not_found') };
  return { failed: { ...refusal(many, 'which_one'), choices: found.map(({ name }) => name) } };
}
const holding = (rows, said) => rows.filter((row) => String(row.name).toLowerCase().includes(String(said).trim().toLowerCase()));

async function readCart(signIn) {
  const { answer, ...failed } = await callApp('GET', CART, signIn);
  return answer ? { cart: answer } : { failed };
}

async function productNamed(said, signIn) {
  const { answer, ...failed } = await callApp('GET', `/api/admin/inventory/order-catalog?${new URLSearchParams({ search: said })}`, signIn);
  if (!answer) return { failed };
  const { row, failed: unclear } = named(answer.products, said, { none: `No product they can order fits "${said}". Ask for the name on the label, or offer to message the office.`, many: 'More than one product fits. Ask which one.' });
  if (unclear) return { failed: unclear };
  return row.orderSize ? { product: row } : { failed: refusal('This product has no size on file, so it cannot be ordered here. Offer to message the office.', 'no_size') };
}

const NOT_IN_CART = { id: null, quantity: null, count: 0 };
/** What the cart holds of this product now, or a refusal when the app would not let them change it from here. */
function heldNow(cart, product) {
  const line = cart.lines.find((one) => one.productId === product.id && !one.state);
  if (line) return line.order?.request ? { held: line.order.request } : { failed: refusal('The amount of this one can only be changed in the cart on Schedule.', 'odd_amount') };
  if (product.onList) return { failed: refusal(`${product.name} is already on the order list (${product.onList}). Nothing more to do.`, 'on_the_list') };
  return { held: NOT_IN_CART };
}

async function previewChange({ product: said, count }, signIn) {
  const { product, failed } = await productNamed(said, signIn);
  if (failed) return failed;
  const { cart, failed: unread } = await readCart(signIn);
  if (unread) return unread;
  const { held, failed: fixed } = heldNow(cart, product);
  if (fixed) return fixed;
  if (count === held.count) return refusal(count ? `The cart already holds ${count}.` : `${product.name} is not in the cart.`, 'no_change');
  return {
    preview: true, tool: 'change_my_cart', product: product.name, size: product.orderSize.label, count, was: held.count,
    // What the card approves: the app changes this line only while it still holds what it held.
    _version: { productId: product.id, sizeKey: product.orderSize.key, requestId: held.id, quantity: held.quantity },
    note: 'PREVIEW ONLY: the cart did not change.',
  };
}

const OUTDATED = refusal('This card is out of date. Ask again for a new one.', 'preview_changed');

async function changeCart(input, _who, signIn) {
  if (input.confirmed !== true) return previewChange(input, signIn);
  const line = input._verified_cart_line;
  if (!line?.productId) return OUTDATED;
  const { answer, ...failed } = line.requestId
    ? await callApp('POST', `${CART}/${line.requestId}/count`, signIn, { count: input.count, sizeKey: line.sizeKey, expectedQuantity: line.quantity })
    : await callApp('POST', `${CART}/lines`, signIn, { productId: line.productId, count: input.count, sizeKey: line.sizeKey });
  if (!answer) return failed;
  // The app answers yes to a product that got on the list since the card, and adds nothing.
  if (answer.existing) return refusal('It got on the order list since this card. Nothing was added.', 'on_the_list');
  return { success: true, in_cart: input.count };
}

const byStore = (lines) => [...new Set(lines.map((line) => line.store?.id || ''))]
  .map((id) => lines.filter((line) => (line.store?.id || '') === id))
  .map((group) => ({ name: group[0].store?.name || 'No store set', id: group[0].store?.id || null, lines: group }));

function branchNamed(pickup, store, said) {
  if (pickup?.storeId !== store.id) return { branch: null };
  if (!said) return { branch: pickup.branches.find(({ id }) => id === pickup.usual) };
  const { row, failed } = named(holding(pickup.branches, said), said, { none: `No branch is called "${said}". Ask which: ${pickup.branches.map(({ name }) => name).join(', ')}.`, many: 'More than one branch fits. Ask which one.' });
  return { branch: row, failed };
}

const amountsOf = (lines) => Object.fromEntries(lines.map((line) => [line.requestId, line.order?.request?.quantity]));

async function previewOrder(input, signIn) {
  const { cart, failed } = await readCart(signIn);
  if (failed) return failed;
  const stores = byStore(cart.lines.filter((line) => !line.state));
  if (!stores.length) return refusal('There is nothing in the cart to order.', 'empty_cart');
  const { row: store, failed: whichStore } = named(input.store ? holding(stores, input.store) : stores, input.store, { none: `Nothing in the cart is from "${input.store}".`, many: 'The cart is for more than one store. Ask which one goes first.' });
  if (whichStore) return whichStore;
  const { branch, failed: whichBranch } = branchNamed(cart.pickup, store, input.branch);
  if (whichBranch) return whichBranch;
  const [{ why }] = store.lines;
  const amounts = amountsOf(store.lines);
  // The same test as the button in their cart: Order, or Ask.
  const buys = cart.buys === true && !why && Object.values(amounts).every((quantity) => quantity > 0);
  return {
    preview: true, tool: 'order_my_cart', store: store.name, branch: branch?.name || null, buys, why: WHY[why] || null,
    products: store.lines.map((line) => `${line.amountText || 'Some'} of ${line.name}`),
    _version: { requestIds: store.lines.map((line) => line.requestId), branchId: branch?.id || null, buy: buys ? { storeId: store.id, quantities: amounts } : null },
    note: 'PREVIEW ONLY: nothing was sent.',
  };
}
// Said on their own screen too. A store bought by hand or a missing price is the office's to sort out.
const WHY = { over_limit: 'It is over the weekly limit', on_order: 'Someone already asked for one of these' };

async function orderCart(input, _who, signIn) {
  if (input.confirmed !== true) return previewOrder(input, signIn);
  const approved = input._verified_cart;
  if (!approved?.requestIds?.length) return OUTDATED;
  const { answer, ...failed } = await callApp('POST', `${CART}/order`, signIn, {
    requestIds: approved.requestIds, ...(approved.branchId ? { branchId: approved.branchId } : {}), ...(approved.buy ? { buy: approved.buy } : {}),
  });
  if (!answer) return failed;
  return { success: true, sent_to: approved.buy && !answer.why ? 'store' : 'office', follow_up: 'get_my_cart shows where each product stands.' };
}

const STATES = { asked: 'the office was asked to buy it', check: 'check with the store', approved: 'being ordered', ordered: 'ordered', ready: 'ready to pick up', picked_up: 'picked up' };

/** get_my_cart (tech-tools.js): what the cart on their Schedule shows. */
async function readMyCart(techId) {
  const { techCartOrdersLive, readTechCart } = require('../procurement/tech-cart');
  if (!techCartOrdersLive()) return refusal('The cart is switched off right now.', 'switched_off');
  const { lines } = await readTechCart({ techId });
  return { products: lines.map((line) => ({ product: line.name, amount: line.amountText, store: line.store?.name || null, branch: line.branch || null, status: STATES[line.state] || 'in the cart, not sent yet' })) };
}

const changeWords = ({ product, size, count, was }) => {
  if (!count) return `Takes ${product} out of your cart`;
  return was ? `Changes ${product} in your cart from ${was} to ${count} \u00d7 ${size}` : `Puts ${count} \u00d7 ${size} of ${product} in your cart`;
};
const whoBuys = (card) => (card.buys ? 'It is ordered without the office, inside the weekly limit' : `The office is asked to buy it${card.why ? `. ${card.why}` : ''}`);

const lines = {
  change_my_cart: (card) => [changeWords(card), 'Nothing is ordered yet'],
  order_my_cart: (card) => [
    `${card.buys ? 'Orders' : 'Asks for'} ${card.products.length === 1 ? 'one product' : `${card.products.length} products`} from ${card.store}`,
    ...card.products.map((product) => `Product: ${product}`),
    card.branch && `Pick up at ${card.branch}`,
    whoBuys(card),
  ],
};

module.exports = { cartActions: { tools, handlers: { change_my_cart: changeCart, order_my_cart: orderCart }, lines, changeWords, whoBuys }, readMyCart };
