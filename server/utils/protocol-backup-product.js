/**
 * A card line may stand in for another product when that one is out (lineMeta.backupFor names the first choice). Owner
 * 2026-12-24, German roach jobs: Gentrol Complete EC3 first, Tekko Pro when there is no Gentrol, and the visit is good to go.
 *
 * A stock count of zero swaps them, when the backup is on hand: an uncounted product is not guessed. So does a first choice
 * that is not an active catalog product.
 */
const onHand = (product) => (product?.inventory_on_hand == null || product.inventory_on_hand === '' ? null : Number(product.inventory_on_hand));
const backupTakesOver = (first, backup) => (!first && Boolean(backup)) || (onHand(first) !== null && onHand(first) <= 0 && onHand(backup) > 0);

// [{ name, backupFor }] for the card's backup lines.
const cardBackups = (visit) => Object.values(visit?.lineMeta || {})
  .filter((meta) => meta?.backupFor)
  .map((meta) => ({ name: meta.catalogProductHints[0], backupFor: meta.backupFor }));

// The job card's lines ({ product, backupFor, selected, role }) with the product on hand planned and the other one "if needed".
function planOnHand(lines) {
  for (const backup of lines.filter((line) => line.backupFor)) {
    const first = lines.find((line) => line.product.name === backup.backupFor);
    // A backup on hand keeps the visit good to go: running short of the first choice is a reminder, never red.
    if (first) first.backedUp = onHand(backup.product) > 0;
    if (!backupTakesOver(first?.product, backup.product)) continue;
    if (first) Object.assign(first, { role: 'conditional', selected: false });
    Object.assign(backup, { role: 'base', selected: true });
  }
  return lines;
}

module.exports = { backupTakesOver, cardBackups, planOnHand };
