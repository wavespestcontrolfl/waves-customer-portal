// What one counted item is called, read from its size first ("1 tube"), then its name. The first match wins.
// A size of "1 box" says how it is bought, and the count can be the pieces inside, so a box, bag or ream needs the name to say so.
const ITEM_WORDS = [
  [/^1 (pair|tube|roll|can|station|pad|bottle|head|cartridge|trap|suit)$/, null],
  [/\bsachets?\b/, "sachet"],
  [/\bbox\)/, "box"],
  [/\(ream\)/, "ream"],
  [/\bsteel wool, grade\b/, "bag"],
  [/cartridges$/, "cartridge"],
  [/\b(silicone|caulk|sealant|adhesive)\b/, "tube"],
  [/\bpatch\b/, "patch"],
  [/\bshirt\b/, "shirt"],
  [/\bbelt\b/, "belt"],
  [/\bsticker\b/, "sticker"],
  [/\bstake\b/, "stake"],
  [/\bsign\b/, "sign"],
  [/\bgauge\b/, "gauge"],
  [/\bdunk\b/, "dunk"],
  [/\btrap\b/, "trap"],
  [/\bglue board\b/, "board"],
  [/\btexture\b/, "can"],
  [/\bmotor oil\b/, "bottle"],
];
const MANY = { box: "boxes", patch: "patches" };
const BAG_POUNDS = 20; // a dry product in packs this heavy comes in bags

export function countedItem({ name, containerSize }) {
  const size = String(containerSize || "").toLowerCase();
  const text = String(name || "").toLowerCase();
  const sized = size.match(ITEM_WORDS[0][0]);
  if (sized) return sized[1];
  return ITEM_WORDS.slice(1).find(([words]) => words.test(size) || words.test(text))?.[1] || null;
}

const counted = (amount, word) => `${amount} ${amount === 1 ? word : MANY[word] || `${word}s`}`;

/** "2 tubes" for a product counted one by one; null when it is measured, or nobody can tell what one is. */
export function itemCountText(product, amount) {
  const word = product.inventoryUnit === "each" && countedItem(product);
  return word ? counted(amount, word) : null;
}

/** "2 bags" beside the pounds of a bagged dry product; null for anything else, or with none left. */
export function bagCountText({ inventoryUnit, inventoryOnHand, containerSize }) {
  const pack = String(containerSize || "").match(/^(\d+(?:\.\d+)?) ?lb$/i);
  const pounds = Number(pack?.[1]);
  if (inventoryUnit !== "lb" || !(inventoryOnHand > 0) || !(pounds >= BAG_POUNDS)) return null;
  return counted(Math.round((inventoryOnHand / pounds) * 10) / 10, "bag");
}
