/**
 * The mix calculator's rates for one product, for the Intelligence Bar (get_product_info).
 * server/services/intelligence-bar/product-rate-card.js
 *
 * The same uses, steps and arithmetic as the calculator on the Protocols screen, so the bar reads amounts and never works
 * one out itself. Owner 2026-12-26: asked for Arena in half a gallon, the bar answered for two other products.
 */
const { calculatorUses, notUsed, STEP_WORDS } = require('../../config/label-rate-steps');
const { resolveProductUseSites, calculateProductMix } = require('../product-use-rates');
const { v13CountCapFor, capOf } = require('../../config/lawn-v13-count-caps');
const { lawnV13Live } = require('../../config/feature-gates');
const { tokenize, wordSimilarity, phoneticKey } = require('./name-match');

const BASIS = {
  per_1000: 'per 1,000 sq ft', per_gallon: 'per gallon of water', pct_tank_volume: 'of the tank volume', per_100_bed: 'per 100 sq ft of bed',
  per_dbh_in: 'per inch of trunk diameter', per_shrub_ft: 'per foot of shrub height', direct: '',
};
const CLOSE_NAME = 0.7;
const MAX_CLOSE_NAMES = 3;

const BACKPACK_GAL = 4;
const NO_WATER = 'Our water for this one depends on the job. Give the rate, no tank amount, and send them to the visit\'s mix sheet.';

// Water per 1,000 sq ft: a backpack's own where the label asks for more (Strobe Pro). The calculator starts a program product
// that has no water on file at 2 gal for the person to change; nobody can change it here, so it is left out.
function waterOf(use, gallons) {
  if (use.site === 'lawn_program' && use.carrierGalPer1000 === 2) return null;
  return (gallons > 0 && gallons <= BACKPACK_GAL && use.spotGalPer1000) || use.carrierGalPer1000 || null;
}

// The amount for the water or area asked about, or nothing when this use cannot be sized from it.
function amountFor(product, use, rate, { water, ...asked }) {
  const sprayed = use.basis === 'per_1000' && !/^lbs?$/i.test(use.unit);
  if (!(asked.gallons > 0 || asked.sqft > 0) || (sprayed && !water && asked.gallons > 0)) return {};
  const mix = calculateProductMix({ product: { ...product, use_site_rates: [use] }, siteKey: use.site, customRate: rate, carrierGalPer1000: water, ...asked });
  if (mix.error || mix.direct || !mix.formattedAmount) return {};
  return { amount: mix.formattedAmount, water_gal: sprayed && !water ? undefined : mix.tankGallons, covers_sqft: mix.coverageSqft ?? mix.areaSqft };
}

function useCard(product, use, asked) {
  if (use.warn && !(use.defaultRate > 0)) return { use: use.siteLabel, warning: use.warn };
  const water = waterOf(use, asked.gallons);
  const steps = use.steps || [{ rate: use.defaultRate }];
  const unit = use.basis === 'pct_tank_volume' ? '%' : use.unit;
  return {
    use: use.siteLabel,
    water: water ? `${water} gal per 1,000 sq ft` : undefined,
    water_note: use.carrierGalPer1000 && !water ? NO_WATER : undefined,
    warning: use.warn,
    rates: steps.map(({ label, rate, note }) => ({
      step: label,
      start_here: steps.length > 1 && rate === use.defaultRate ? true : undefined,
      rate: `${rate} ${unit} ${BASIS[use.basis]}`.trim(),
      ...amountFor(product, use, rate, { ...asked, water }),
      note,
    })),
    note: use.note || undefined,
  };
}

function yearlyLimit(name) {
  const entry = lawnV13Live?.() === true ? v13CountCapFor(name) : null;
  if (!entry) return undefined;
  const count = capOf(entry);
  if (count) return `${count} application${count === 1 ? '' : 's'} per lawn per year`;
  const { cap, unit } = entry.annualAmount;
  return `No more than ${cap} ${unit.split('/')[0]} per 1,000 sq ft per year on a lawn`;
}

/**
 * `gallons` / `sqft`: the water or area asked about. A technician gets a rate only for a checked label on a product they may
 * use, as get_product_info has always had it. No mL (owner rule).
 */
function productRateCard(product, { gallons, sqft, forTech = false } = {}) {
  if (notUsed(product.name)) return { not_used: 'We no longer use this product. Give no rate.' };
  if (forTech && (!product.label_verified_at || product.tech_selectable === false)) return {};
  const asked = { gallons: Number(gallons) || 0, sqft: Number(sqft) || 0 };
  // The catalog's bare per-1,000 figure is a planning rate on some products, whatever its stamp, so it is never given.
  const onFile = resolveProductUseSites(product).sites.filter((site) => site.site !== 'catalog_default' || site.basis !== 'per_1000');
  const uses = calculatorUses(product.name, onFile).filter((use) => use.basis in BASIS && (use.defaultRate > 0 || use.warn) && !/ml/i.test(use.unit));
  if (!uses.length) return {};
  return {
    rate_note: undefined, // the catalog's own rate may be blank; these are the rates
    uses: uses.map((use) => useCard(product, use, asked)),
    yearly_limit: yearlyLimit(product.name),
    conditions: STEP_WORDS[product.name]?.conditions,
    label_warning: product.label_verified_at ? undefined : 'This label has not been checked. Check the container before mixing.',
  };
}

/** Active product names that sound or look like a name nothing matched ("Artena" -> Arena), best first. */
function closeProductNames(asked, names) {
  const [word] = tokenize(asked);
  if (!word) return [];
  return names
    .map((name) => ({ name, score: Math.max(0, ...tokenize(name).slice(0, 2).map((part) => wordSimilarity(word, part, phoneticKey))) }))
    .filter(({ score }) => score >= CLOSE_NAME)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, MAX_CLOSE_NAMES).map(({ name }) => name);
}

module.exports = { productRateCard, closeProductNames };
