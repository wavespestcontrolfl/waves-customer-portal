'use strict';

// How a product was applied, as one stored key: the client forms, /complete,
// the reports and voice fill all read a method through this function.
const APPLICATION_METHODS = Object.freeze([
  'perimeter_spray', 'broadcast_spray', 'spot_treatment', 'granular_broadcast', 'soil_drench',
  'bait_placement', 'station_check', 'fog_ulv', 'foliar_spray', 'trunk_injection', 'pin_stream',
  // Bora-Care (borate wood treatment).
  'wood_spray', 'brush_roller', 'wood_injection', 'foam',
]);

// Words in free text ("Bait gel", "perimeter band"), first match wins. A known key never gets
// here, so Bora-Care's wood_injection is not read as a palm trunk_injection.
const METHOD_WORDS = [
  [/trunk|inject/, 'trunk_injection'],
  [/foliar/, 'foliar_spray'],
  [/pin/, 'pin_stream'],
  [/granular/, 'granular_broadcast'],
  [/bait|gel|glue/, 'bait_placement'],
  [/station/, 'station_check'],
  [/fog|ulv/, 'fog_ulv'],
  [/spot/, 'spot_treatment'],
  [/broadcast/, 'broadcast_spray'],
  [/perimeter|band/, 'perimeter_spray'],
];

/** The method's key; '' for nothing; unrecognized text keeps its own snake_case key. */
function normalizeApplicationMethod(value) {
  const key = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (APPLICATION_METHODS.includes(key)) return key;
  const match = METHOD_WORDS.find(([words]) => words.test(key));
  return match ? match[1] : key;
}

// Which ways fit a product, from what the catalog says it is (owner 2026-12-23): Taurus is a spot
// treatment or a perimeter spray, Celsius a spot treatment or a broadcast spray, a granule is only
// granular. The Complete service sheets, the full form and voice fill all ask here.
const formText = (product) => ['name', 'category', 'product_category', 'subcategory', 'formulation']
  .map((key) => String(product?.[key] || '')).join(' ').replace(/_/g, ' ');
// Mixed in water although dry ("Celsius WG", "Advion WDG Granular"): a spray, not a granule.
const MIXED_IN_WATER = /water[- ]?(?:dispersible|soluble)|\b(?:wdg|wg|wsg|wp|sp|df|sg|dry soluble)\b|\bsoluble gran/i;
const GRANULE = /granul/i;
// The label's own G marks ("Arena 0.25G", "Headway G"), case-sensitive so grams ("16.6 g") are not one.
const GRANULE_MARK = /\b\d+(?:\.\d+)?\s?G\b|(?:^|\s)G(?=$|\s)|\(G\)|\bGR\b/;
const PLACED = /\b(?:baits?|blox|blocks?|stations?|gels?|glue)\b/i;
// Forms none of the usual ways describes: these keep every way the screen has.
const OWN_WAY = /\b(?:dust|foam|aerosol|fogger|cartridges?|briquets?|dunks?|bits|tablets?|traps?|inject\w*|\w*jet|dbh|implants?|bora-?care|borate|wood)\b/i;
const FERTILIZER = /\bfert|micronutrient/i;
const LIQUID = /\b(?:liquid|flo|flow|foliar|chelated|fl oz|gal|gallon)\b/i;
const SPRAYED_KIND = /insecticide|termiticide|herbicide|fungicide|adjuvant|surfactant|\bigr\b|\bpgr\b|growth regulator/i;
const SPRAYED_FORM = /\b(?:sc|ec|ew|cs|me|se|sl|liquid|flowable|concentrate|emulsion|suspension)\b/i;
const WEED_OR_DISEASE = /herbicide|fungicide/i;
const YARD_LINES = new Set(['lawn', 'tree_shrub', 'palm']);
// What a line's own work adds for a spray.
const LINE_SPRAYS = {
  tree_shrub: ['foliar_spray', 'soil_drench'],
  palm: ['foliar_spray', 'soil_drench'],
  mosquito: ['fog_ulv', 'foliar_spray'],
  // Termite, tick, fire ant and other specialty visits: a mound or trench drench, a yard broadcast.
  specialty: ['broadcast_spray', 'soil_drench'],
};

function productForm(product) {
  const text = formText(product);
  const units = `${product?.default_unit || product?.defaultUnit || ''} ${product?.rate_unit || product?.rateUnit || ''}`.replace(/_/g, ' ');
  if (OWN_WAY.test(`${text} ${units}`)) return null;
  // The catalog's own "granular bait" outranks letters in the name ("Advion WDG Granular" goes down dry).
  const mixedText = GRANULE.test(product?.formulation) ? product.formulation : text;
  if (!MIXED_IN_WATER.test(mixedText) && (GRANULE.test(text) || GRANULE_MARK.test(`${product?.name || ''} ${product?.formulation || ''}`))) {
    return PLACED.test(text) ? 'granular_bait' : 'granular';
  }
  if (PLACED.test(text)) return 'placed';
  if (FERTILIZER.test(text)) return [LIQUID, SPRAYED_FORM, MIXED_IN_WATER].some((words) => words.test(`${text} ${units}`)) ? 'liquid_feed' : 'feed';
  if (MIXED_IN_WATER.test(text) || SPRAYED_KIND.test(text) || SPRAYED_FORM.test(text)) return 'spray';
  return null;
}

const FORM_METHODS = {
  granular: ['granular_broadcast'],
  granular_bait: ['bait_placement', 'granular_broadcast'],
  placed: ['bait_placement', 'station_check'],
  // A fertilizer the catalog does not call granular or liquid: usually a granule, so that comes first.
  feed: ['granular_broadcast', 'broadcast_spray'],
  liquid_feed: ['broadcast_spray'],
};

/**
 * The ways this product can go down on this line of work, its usual one first, or null when the
 * catalog does not say what the product is (the screen then keeps every way it has). A method set on
 * the product in the catalog is always one of them.
 */
function methodsForProduct(product, line = 'pest') {
  const form = productForm(product);
  if (!form) return null;
  const own = normalizeApplicationMethod(product?.application_method || product?.method);
  const yard = YARD_LINES.has(line) || WEED_OR_DISEASE.test(formText(product));
  const ways = FORM_METHODS[form] || ['spot_treatment', yard ? 'broadcast_spray' : 'perimeter_spray'];
  const lineWays = ways.includes('broadcast_spray') || form === 'spray' ? LINE_SPRAYS[line] || [] : [];
  return [...new Set([...ways, ...lineWays, own].filter(Boolean))];
}

module.exports = { APPLICATION_METHODS, normalizeApplicationMethod, methodsForProduct };
