/**
 * A card line may stand in for another product when that one is out (lineMeta.backupFor names the first choice). Owner
 * 2026-12-24, German roach jobs: Gentrol first (the regular one since 2026-12-27), Tekko Pro when there is no Gentrol, and the visit is good to go.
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

// How much of the first choice's need the backup on hand stands in for, both mixed at their card's rate. Null when it cannot
// be told (an uncounted backup, no rate, another unit).
function backupCovers(first, backup) {
  const rates = [first, backup].map((line) => Number(line.declaredRate?.lo));
  if (onHand(backup.product) === null || !rates.every((rate) => rate > 0)) return null;
  if (first.product.inventory_unit !== backup.product.inventory_unit) return null;
  return onHand(backup.product) * (rates[0] / rates[1]);
}

// A visit short of its first choice is good to go when the backup covers the whole job: a reminder, never red.
const coveredByBackup = (line, need) => line.backedUpTo != null && need <= line.backedUpTo;

// The job card's lines ({ product, backupFor, selected, role }) with the product on hand planned and the other one "if needed".
function planOnHand(lines) {
  for (const backup of lines.filter((line) => line.backupFor)) {
    const first = lines.find((line) => line.product.name === backup.backupFor);
    if (first) first.backedUpTo = backupCovers(first, backup);
    if (!backupTakesOver(first?.product, backup.product)) continue;
    if (first) Object.assign(first, { role: 'conditional', selected: false });
    Object.assign(backup, { role: 'base', selected: true });
  }
  return lines;
}

module.exports = { backupTakesOver, cardBackups, coveredByBackup, planOnHand };
