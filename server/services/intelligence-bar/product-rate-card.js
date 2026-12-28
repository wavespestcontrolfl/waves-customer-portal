/**
 * The mix calculator's rates for one product, for the Intelligence Bar (get_product_info).
 * server/services/intelligence-bar/product-rate-card.js
 *
 * The same uses, steps and arithmetic as the calculator on the Protocols screen, so the bar reads amounts and never works
 * one out itself. Owner 2026-12-26: asked for Arena in half a gallon, the bar answered for two other products.
 */
const { calculatorUses, notUsed, STEP_WORDS } = require('../../config/label-rate-steps');
const { resolveProductUseSites, calculateProductMix, collectWarnings } = require('../product-use-rates');
const { v13CountCapFor, capOf } = require('../../config/lawn-v13-count-caps');
const { lawnV13Live } = require('../../config/feature-gates');
const { technicianText } = require('../knowledge/technician-categories');
const { tokenize, wordSimilarity, phoneticKey } = require('./name-match');

const BASIS = {
  per_1000: 'per 1,000 sq ft', per_gallon: 'per gallon of water', pct_tank_volume: 'of the tank volume', per_100_bed: 'per 100 sq ft of bed',
  per_dbh_in: 'per inch of trunk diameter', per_shrub_ft: 'per foot of shrub height', direct: '',
};
const CLOSE_NAME = 0.7;
const MAX_CLOSE_NAMES = 3;

const BACKPACK_GAL = 4;

// Water per 1,000 sq ft: a backpack's own where the label asks for more (Strobe Pro).
function waterOf(use, gallons) {
  return (gallons > 0 && gallons <= BACKPACK_GAL && use.spotGalPer1000) || use.carrierGalPer1000 || null;
}

// The amount for the water or area asked about, or nothing when this use cannot be sized from it.
function amountFor(product, use, rate, { water, ...asked }) {
  const sprayed = use.basis === 'per_1000' && !/^lbs?$/i.test(use.unit);
  if (!(asked.gallons > 0 || asked.sqft > 0) || (sprayed && !water && asked.gallons > 0)) return {};
  const mix = calculateProductMix({ product: { ...product, use_site_rates: [use] }, siteKey: use.site, customRate: rate, carrierGalPer1000: water, ...asked });
  if (mix.error || mix.direct || !mix.formattedAmount) return {};
  // Bora-Care's rate is its share of the finished mix, not an amount to add to that much water.
  if (use.basis === 'per_gallon' && use.rateText) return { amount: `${mix.formattedAmount} in ${mix.tankGallons} gal of finished mix` };
  return { amount: mix.formattedAmount, water_gal: sprayed && !water ? undefined : mix.tankGallons, covers_sqft: mix.coverageSqft ?? mix.areaSqft };
}

// The label's own words where it has them ("1 part to 1 of water", "1.5 lb an acre"), as the calculator shows.
function rateOf(use, rate) {
  const said = `${rate} ${use.basis === 'pct_tank_volume' ? '%' : use.unit} ${BASIS[use.basis]}`.trim();
  if (!use.rateText) return said;
  return use.basis === 'direct' ? `${said} (${use.rateText})` : use.rateText;
}

// A rate kept in mL per 1,000 sq ft (Acelepryn Xtra) is given in fluid ounces; mL is never read out.
const ML_PER_FL_OZ = 29.5735;
const flOz = (ml) => ml && Number((ml / ML_PER_FL_OZ).toFixed(3));
function inFluidOunces(use) {
  if (use.unit !== 'mL' || use.basis !== 'per_1000') return use;
  return { ...use, unit: 'fl oz', rateMin: flOz(use.rateMin), defaultRate: flOz(use.defaultRate), rateMax: flOz(use.rateMax), ...(use.steps && { steps: use.steps.map((step) => ({ ...step, rate: flOz(step.rate) })) }) };
}

function useCard(product, use, asked) {
  if (use.warn && !(use.defaultRate > 0)) return { use: use.siteLabel, warning: use.warn };
  const water = waterOf(use, asked.gallons);
  const steps = use.steps || [{ rate: use.defaultRate }];
  return {
    use: use.siteLabel,
    water: water ? `${water} gal per 1,000 sq ft` : undefined,
    warning: use.warn,
    sprayer: use.sprayer ? `Mix it only in the ${use.sprayer} gal sprayer.` : undefined,
    rates: steps.map(({ label, rate, note, gal }) => ({
      step: label,
      start_here: steps.length > 1 && rate === use.defaultRate ? true : undefined,
      rate: rateOf(use, rate),
      water: gal && gal !== water ? `${gal} gal per 1,000 sq ft` : undefined, // this step's own
      ...amountFor(product, use, rate, { ...asked, water: gal || water }),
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
  const said = collectWarnings(product, null, {}).map(technicianText);
  const warnings = said.length ? said : undefined;
  if (forTech && (!product.label_verified_at || product.tech_selectable === false)) return { warnings };
  const asked = { gallons: Number(gallons) || 0, sqft: Number(sqft) || 0 };
  // The catalog's bare per-1,000 figure is a planning rate on some products, whatever its stamp, so it is never given.
  const onFile = resolveProductUseSites(product).sites.filter((site) => site.site !== 'catalog_default' || site.basis !== 'per_1000');
  const uses = calculatorUses(product.name, onFile).map(inFluidOunces).filter((use) => use.basis in BASIS && (use.defaultRate > 0 || use.warn) && !/ml/i.test(use.unit));
  if (!uses.length) return { warnings };
  return {
    rate_note: undefined, // the catalog's own rate may be blank; these are the rates
    uses: uses.map((use) => useCard(product, use, asked)),
    yearly_limit: yearlyLimit(product.name),
    conditions: STEP_WORDS[product.name]?.conditions,
    warnings,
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
