// client/src/lib/spray-gallons.js
//
// Gallons sprayed to the product that went in them (owner 2026-12-23): the technician says the gallons, the sheet works out the
// fluid ounces or grams from the strength this visit mixes the product at (mixRateFor), else the low end of its catalog rate. A product with no rate per gallon (a granule, a bait, a dust) is measured as before.
import { measureUnit } from './fast-complete-products';
import { houseMixKey } from './fast-complete-dosage';
import { convertAmount, gallonsOf } from './lawn-weed-gallons';
import { PER_GALLON } from './pest-tanks';
import { testedBandRate } from './protocol-completion-defaults';
import { SPRAYERS } from './protocol-mix-amounts';
import { isPerGallonUnit, resolveRatePrefill } from './product-rate-prefill';

const SPRAYED = new Set(['spot_treatment', 'perimeter_spray', 'broadcast_spray']);

/**
 * How strong this visit mixes a product it adds: the visit card's own rate (Taurus is 0.4 fl oz a gallon around a home, 0.8 for
 * carpenter bees), else the pest house mix, else undefined for the catalog's. '' when two booked cards mix it differently.
 */
export function mixRateFor(product, { cardDefaults, houseMix, dosageHints }) {
  const band = cardDefaults?.pestBand || (houseMix && dosageHints?.pestBand);
  const card = testedBandRate(band, product) || cardDefaults?.cardRates?.find((rate) => String(rate.id) === String(product.id));
  if (card) return card.cardStartRate;
  return houseMix || cardDefaults?.programKey === 'pest' ? PER_GALLON[houseMixKey(product.name)] : undefined;
}

/** What goes in each gallon, `{ amount, unit }`, or null when the product is not measured by the gallon or its strength is not known. */
export function perGallonOf(row, method) {
  if (!SPRAYED.has(method)) return null;
  const catalog = resolveRatePrefill(row.product, { serviceLine: 'pest' });
  // A rate the technician typed for this way of spraying is the strength that went out.
  const typed = !row.rateAutoSized && row.rateMethod === method && Number(row.rateInput) > 0;
  const amount = Number(typed ? row.rateInput : row.mixRate ?? catalog.rate);
  const perGallon = isPerGallonUnit(catalog.rateUnit) && measureUnit(catalog.rateUnit, row.dimension);
  // The house mix's rates are fluid ounces whatever the catalog keeps them in.
  const unit = perGallon || (row.mixRate && houseMixKey(row.name) ? 'fl_oz' : null);
  return unit && amount > 0 ? { amount, unit } : null;
}

/**
 * The sprayers a product this visit adds goes out of, smallest first: the visit card's own for it, else every sprayer on the card,
 * else the backpack.
 */
export function sprayersFor(product, { cardDefaults }) {
  const card = cardDefaults?.cardSprayers || [];
  const own = card.filter((row) => String(row.id) === String(product.id));
  const keys = (own.length ? own : card).flatMap((row) => row.sprayers);
  return SPRAYERS.filter((sprayer) => (keys.length ? keys : ['flowzone_4_gal']).includes(sprayer.key));
}

/** The row's change for the gallons picked: the amount they come to and the rate they were mixed at, or a blank amount with no gallons. */
export function gallonsPatch(row, each, patch) {
  const gallons = gallonsOf({ ...row, ...patch });
  const unit = row.amountUnit === 'tsp' ? 'tsp' : each.unit;
  const amount = gallons && Math.round(convertAmount(each.amount * gallons, each.unit, unit, row.dimension) * 1000) / 1000;
  return {
    gallonsOther: !!row.gallonsOther,
    ...patch,
    mixRate: String(each.amount),
    totalAmount: amount ? String(amount) : '',
    amountUnit: unit,
    rateInput: String(each.amount),
    rateMethod: null,
    rateUnitOverride: `${each.unit}/gal`,
    rateAutoSized: true,
  };
}
