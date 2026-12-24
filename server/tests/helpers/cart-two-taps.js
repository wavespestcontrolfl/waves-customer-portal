// The two taps of a cart order, for the PostgreSQL suites: the store answers with `totalCents`, then the office taps Buy.
const { runQuotes } = require('../../services/procurement/cart-quote');

const storeSays = (totalCents) => ({ packagedQuantity: true, quoteOrder: jest.fn(async ({ beforeSubmit }) => { await beforeSubmit(totalCents, 'order'); return { totalCents }; }) });

/** Every waiting price check answered with `totalCents`, at the branch `env` buys from. */
const answerQuotes = (conn, totalCents, { env = {}, adapter = storeSays(totalCents) } = {}) => runQuotes({ conn, adapter, env });

/** Prices what was asked for `requestId` and buys it at that total. */
async function priceAndBuy(conn, { requestId, totalCents, adminId, env }) {
  await answerQuotes(conn, totalCents, { env });
  const { metadata } = await conn('product_restock_requests').where({ id: requestId }).first('metadata');
  return require('../../services/procurement/tech-cart').buyQuote({ quoteId: metadata.quote.id, totalCents, adminId });
}

module.exports = { storeSays, answerQuotes, priceAndBuy };
