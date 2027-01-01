/** procurement/cart-stop.js — a cart order that stopped before the click: why, in plain words, and the one alert about it. */
const WHY = {
  over_per_order_cap: 'Over the limit for one order', over_weekly_cap: 'Over the limit for this week', caps_unconfigured: 'No spending limit is set',
  on_order: 'Already on order', store_by_hand: 'The portal cannot order from this store', switched_off: 'Ordering was switched off', quote_changed: 'The cart changed', branch_unknown: 'Pick a branch',
  over_approved: 'The total went up', price_jump: 'The price went up', no_price: 'No price on file', no_pack_size: 'No size on file', ambiguous_unit: 'The size on file cannot be read', pack_unit_mismatch: 'The size on file cannot be read', no_sku: 'No item number on file',
  not_available: 'Not in stock', by_request: 'Available by request only', store_mismatch: 'Not at this branch', sku_not_found: 'Not found at the store', item_changed: 'The item number or size changed', cart_changed: 'The cart changed', approval_expired: 'Not ordered in time', vendor_gated: 'Ordering was switched off',
  dry_run: 'Test run, nothing was bought', switch_changed: 'A setting changed', buying_off: 'Buying on their own was turned off', not_for_techs: 'Not a product technicians order', came_in: 'An invoice already brought it in', mac_offline: 'The Mac is not running', cart_not_empty: 'Empty the store cart first', branch_not_changed: 'The branch did not change', run_died: 'The Mac stopped', duplicate_item: 'The same item is on it twice',
  store_canceled: 'The store canceled it',
  card_not_listed: 'The saved card is not on the store login', card_ambiguous: 'Two saved cards have the same name', payment_prompt: 'The store asked for card details', not_saved_card: 'The store did not take the saved card',
};
const whyWords = (why) => WHY[why] || 'The store page did not match';
// Nothing is wrong with the product or the store: the same Order works on the next tap, so the cart offers only that (owner 2026-12-26).
const ORDER_AGAIN = new Set(['switch_changed', 'dry_run', 'approval_expired', 'cart_changed', 'over_approved', 'store_canceled']);
const needsHand = ({ state, why }) => state === 'stopped' && !ORDER_AGAIN.has(why);

// Someone tapped and may be driving to the store: one alert says it was not bought, and which product was the reason.
async function tellStopped(trx, { orderId, rows, vendorId, stop }) {
  const vendor = await trx('vendors').where({ id: vendorId }).first('name');
  const about = rows.find((row) => row.id === stop.requestId);
  const product = about && await trx('products_catalog').where({ id: about.product_id }).first('name');
  const key = `cart-stopped:${orderId}`;
  const { raiseAdminAlert, cutAtWord, MAX_HEADLINE_CHARS } = require('../admin-alert-compose');
  const why = product ? `${whyWords(stop.why)} (${cutAtWord(product.name, 40)})` : whyWords(stop.why);
  await raiseAdminAlert('alert', {
    area: 'Inventory', action: cutAtWord(`${vendor?.name || 'Store'} order was not placed`, MAX_HEADLINE_CHARS - 'Inventory — '.length),
    why: `${why}, so ${rows.length === 1 ? 'the product is' : `the ${rows.length} products are`} back in the cart.`, severity: 'needs-you', who: 'person',
    subject: { type: 'check', id: key }, link: '/admin/schedule?cart=1', doneWhen: 'restock_request_closed',
  }, { bell: true, dedupeKey: key, trx, metadata: { dedupeKey: key, restockRequestIds: rows.map((row) => row.id) } });
}

/** A stopped order is dealt with once one of its lines is tapped again, bought by hand or taken off; what a technician bought (tech-auto-buy.js), once nothing of it is still to come. */
async function closeStoppedAlerts(trx, requestIds) {
  const about = await trx('notifications').where({ recipient_type: 'admin' })
    .whereRaw("(starts_with(metadata->>'dedupeKey', 'cart-stopped:') OR starts_with(metadata->>'dedupeKey', 'tech-bought:'))")
    .whereRaw("jsonb_exists_any(metadata->'restockRequestIds', ?::text[])", [requestIds]).orderBy('id').forUpdate().pluck('id');
  // Read once the alerts are held, so of two lines coming in at the same moment the second one sees the first.
  const ids = about.length ? await trx('notifications').whereIn('id', about)
    .whereRaw(`(starts_with(metadata->>'dedupeKey', 'cart-stopped:') OR NOT EXISTS (
      SELECT 1 FROM product_restock_requests prr WHERE jsonb_exists(notifications.metadata->'restockRequestIds', prr.id::text) AND prr.status IN ('open', 'ordered')))`).pluck('id') : [];
  if (ids.length) await require('../admin-alert-episodes').closeAdminAlertIds(trx, ids, 'restock_request_closed', { resolution: 'Handled in the cart' });
}

module.exports = { whyWords, needsHand, tellStopped, closeStoppedAlerts };
