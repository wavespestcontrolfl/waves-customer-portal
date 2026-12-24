/** What one SiteOne order may hold, checked before the browser opens (siteone-cdp.js). */
const PO_PATTERN = /^[A-Z0-9-]{1,20}$/;
const MAX_LINES = 20; // about 20 seconds a line: a longer walk would hold the one cart too long

class RefusedError extends Error {
  // cents: the vendor total a cap refusal was decided on — the dispatcher
  // parks the ledger row with THIS amount.
  constructor(reason, message, evidence, cents = null) {
    super(message || reason);
    this.refuse = reason;
    if (evidence) this.evidence = evidence;
    if (cents != null) this.cents = cents;
  }
}

function validateLine({ vendorSku, quantity }) {
  const sku = String(vendorSku || '').trim();
  if (!sku) throw new RefusedError('no_sku', 'product has no SiteOne SKU');
  const qty = Number(quantity);
  if (!Number.isInteger(qty) || qty <= 0) throw new RefusedError('bad_quantity', `quantity ${quantity} is not a positive whole package count`);
  return { sku, qty, entry: null, added: false };
}
function validateArgs({ lines = null, vendorSku, quantity, poNumber }) {
  const checked = (lines || [{ vendorSku, quantity }]).map(validateLine);
  if (!checked.length || checked.length > MAX_LINES) throw new RefusedError('too_many_items', `an order is 1 to ${MAX_LINES} products, not ${checked.length}`);
  // SiteOne merges a repeated item into one cart line, which this run could not tell apart.
  const repeated = checked.find((line, i) => checked.findIndex(({ sku }) => sku === line.sku) !== i);
  if (repeated) throw Object.assign(new RefusedError('duplicate_item', `item ${repeated.sku} is on the order twice`), { vendorSku: repeated.sku });
  if (poNumber != null && poNumber !== '' && !PO_PATTERN.test(String(poNumber))) throw new RefusedError('bad_po_number', 'PO number must be 1-20 characters of A-Z, 0-9 and "-"');
  return { lines: checked, po: poNumber ? String(poNumber) : null };
}

module.exports = { RefusedError, validateArgs, MAX_LINES };
