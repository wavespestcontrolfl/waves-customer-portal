// client/src/lib/spray-gallons.js
//
// Gallons sprayed to the product that went in them (owner 2026-12-23): the technician says the gallons, the sheet works out the
// fluid ounces or grams from the strength this visit mixes the product at (mixRateFor), else the low end of its catalog rate. A product with no rate per gallon (a granule, a bait, a dust) is measured as before.
import { measureUnit } from './fast-complete-products';
import { isMlUnit } from './measure-units';
import { houseMixKey } from './fast-complete-dosage';
import { convertAmount, gallonsDose, gallonsOf } from './lawn-weed-gallons';
import { PER_GALLON } from './pest-tanks';
import { visitGallonRate } from './visit-rates';
import { testedBandRate } from './protocol-completion-defaults';
import { SPRAYERS } from './protocol-mix-amounts';
import { isPerBasisUnit, isPerGallonUnit, prefillRateCeiling, resolveRatePrefill } from './product-rate-prefill';

export const SPRAYED = new Set(['spot_treatment', 'perimeter_spray', 'broadcast_spray']);

export const bandOf = ({ cardDefaults, houseMix, dosageHints }) => cardDefaults?.pestBand || (houseMix && dosageHints?.pestBand) || null;

/** Why Crosscheck on these rows is mixed weaker, or that the sprayer test could not be read; else null. */
export function pestBandNote(rows, ctx) {
  const band = bandOf(ctx || {});
  const warns = band?.lowered || band?.status === 'unread';
  return warns && rows.some((row) => houseMixKey(row.name) === 'crosscheck') ? band.note : null;
}

/**
 * How strong this visit mixes a product it adds: the visit card's own rate (Taurus is 0.4 fl oz a gallon around a home, 0.8 for
 * carpenter bees), else the pest house mix, else undefined for the catalog's. '' when two booked cards mix it differently.
 */
export function mixRateFor(product, ctx) {
  const { cardDefaults, houseMix } = ctx;
  const card = testedBandRate(bandOf(ctx), product) || cardDefaults?.cardRates?.find((rate) => String(rate.id) === String(product.id));
  if (card) return card.cardStartRate;
  return houseMix || cardDefaults?.programKey === 'pest' ? PER_GALLON[houseMixKey(product.name)] : undefined;
}

/** The strength this visit mixes a product it adds at, and the tested sprayer its label's most per gallon is worked out for. */
export const mixFor = (product, ctx) => ({ mixRate: mixRateFor(product, ctx), sprayBand: ctx?.dosageHints?.pestBand || null, mixedAt: visitGallonRate(ctx?.visit?.id, product.id) });

/** Rows at the strength this visit's mix sheet was slid to (`mixedAt`), a rate that was already filled in and its amount included. */
export const atMixedRate = (rows, visitId) => rows.map((row) => {
  const mixedAt = visitGallonRate(visitId, row.productId);
  if (!mixedAt) return row;
  const own = Number(row.mixRate ?? row.rateInput);
  const total = Number(row.totalAmount) > 0 && own > 0 && !houseMixKey(row.name) ? String(Math.round((row.totalAmount * mixedAt.amount / own) * 1000) / 1000) : row.totalAmount;
  return { ...row, mixedAt, totalAmount: total, ...(row.rateInput != null && { rateInput: String(mixedAt.amount), rateMethod: null, rateUnitOverride: `${mixedAt.unit}/gal`, rateAutoSized: true }) };
});

// What a product this visit adds opens at around the home; null for any other way of spraying it, and on a lawn.
const aroundHome = (row, method) => (method === 'perimeter_spray' && !row.lane
  ? resolveRatePrefill(row.product, { serviceLine: 'pest', applicationMethod: method }) : null);

// A rate the technician typed for this way of spraying is the strength that went out.
const isTyped = (row, method) => !row.rateAutoSized && row.rateMethod === method && Number(row.rateInput) > 0;

/** What goes in each gallon, `{ amount, unit }`, or null when the product is not measured by the gallon or its strength is not known. */
export function perGallonOf(row, method) {
  if (!SPRAYED.has(method)) return null;
  // Around the home a spray outside the house mix is mixed at its label's own rule, or has no strength to offer.
  const around = aroundHome(row, method);
  const catalog = around && !around.usePestSprayDefault ? around : resolveRatePrefill(row.product, { serviceLine: 'pest' });
  const typed = isTyped(row, method);
  if (!typed && row.mixedAt) return row.mixedAt;
  const amount = Number(typed ? row.rateInput : row.mixRate ?? catalog.rate);
  const perGallon = isPerGallonUnit(catalog.rateUnit) && measureUnit(catalog.rateUnit, row.dimension);
  // The house mix's rates are fluid ounces whatever the catalog keeps them in.
  const unit = perGallon || (row.mixRate && houseMixKey(row.name) ? 'fl_oz' : null);
  return unit && amount > 0 ? { amount, unit } : null;
}

/** What a different mix says when its amount over its gallons is stronger than the product's label allows; else null. */
export function overLabelMix(row) {
  const gallons = row.ownMix && gallonsOf(row);
  if (!gallons) return null;
  const catalog = resolveRatePrefill(row.product, { serviceLine: 'pest' });
  const unit = isPerGallonUnit(catalog.rateUnit) && measureUnit(catalog.rateUnit, row.dimension);
  const max = unit && prefillRateCeiling(catalog, row.product);
  return max && convertAmount(Number(row.totalAmount), row.amountUnit, unit, row.dimension) / gallons > max + 1e-6 ? `> label max ${max}` : null;
}

const SQFT_PER_ACRE = 43560;

/** `{ rate, base }` per 1,000 sq ft of a program or catalog rate, or null for one kept another way (per gallon, per palm, mL). */
export function areaRateOf(source) {
  const rateUnit = String(source?.rateUnit || '').trim();
  const perAcre = /\/acre$/i.test(rateUnit);
  if (!rateUnit || (isPerBasisUnit(rateUnit) && !perAcre) || isMlUnit(rateUnit)) return null;
  // The base in the record's own spelling ("fl oz" and "fl_oz" are one unit;
  // shared/rate-units.json spells it fl_oz), so the figured rate is sendable.
  const base = rateUnit.split('/')[0].trim().toLowerCase().replace(/\s+/g, '_');
  const rate = perAcre ? Number(((source.rate * 1000) / SQFT_PER_ACRE).toFixed(4)) : Number(source.rate);
  return { rate, base };
}

/**
 * What goes in each gallon of a product kept by the gallon, `{ amount, unit, rate: null }`: the strength this visit mixed it at, else its
 * catalog rate; null for one kept by the area. No rate per 1,000 sq ft is known for it, so none is recorded.
 */
export function tankRateOf(product, { visitId, serviceLine, method, dimension }) {
  const catalog = resolveRatePrefill(product, { serviceLine, applicationMethod: method });
  const each = visitGallonRate(visitId, product.id) || { amount: Number(catalog.rate), unit: isPerGallonUnit(catalog.rateUnit) ? catalog.rateUnit : '' };
  const unit = measureUnit(each.unit, dimension);
  return unit && unit !== 'lb' && each.amount > 0 ? { amount: each.amount, unit, rate: null } : null;
}

/**
 * A row entered in gallons at its own strength (`gallonRate`): its amount follows the gallons picked. An amount said aloud, or kept
 * from last time, stands until then.
 */
export function atSprayedGallons(row) {
  const dose = row.gallonRate && !row.ownMix && row.totalAmount === '' ? gallonsDose(row) : null;
  return dose ? { ...row, totalAmount: dose.amount, amountUnit: dose.unit } : row;
}

/** What Complete waits for on such a row with no amount. */
export const sprayAsk = (row) => (row.gallonRate && !row.ownMix ? `Pick how many gallons of ${row.name} you sprayed.` : `Enter the amount for ${row.name}.`);

/** A spray around the home with no rule and no rate typed: the technician reads its label. */
export const needsLabel = (row, method) => !(Number(row.rateInput ?? row.mixRate) > 0) && !!aroundHome(row, method)?.checkLabel;

/**
 * The sprayers a product this visit adds goes out of, smallest first: the visit card's own for it, else every sprayer on the card,
 * else the backpack. Gentrol is for the B&G only (owner 2026-12-26).
 */
export function sprayersFor(product, { cardDefaults }) {
  if (/^gentrol\b/i.test(product.name || '')) return SPRAYERS.filter((sprayer) => sprayer.key === 'bg_1_gal');
  const card = cardDefaults?.cardSprayers || [];
  const own = card.filter((row) => String(row.id) === String(product.id));
  const keys = (own.length ? own : card).flatMap((row) => row.sprayers);
  return SPRAYERS.filter((sprayer) => (keys.length ? keys : ['flowzone_4_gal']).includes(sprayer.key));
}

/** The row's change for the gallons picked: the amount they come to and the rate they were mixed at, or a blank amount with no gallons. */
export function gallonsPatch(row, each, patch) {
  // Its strength is not known: its amount stays the technician's to enter.
  if (!each) return patch;
  const gallons = gallonsOf({ ...row, ...patch });
  const unit = row.amountUnit === 'tsp' ? 'tsp' : each.unit;
  const amount = gallons && Math.round(convertAmount(each.amount * gallons, each.unit, unit, row.dimension) * 1000) / 1000;
  return {
    gallonsOther: !!row.gallonsOther,
    ...patch,
    amountTyped: false,
    amountFilled: '',
    workedGallons: null,
    mixRate: String(each.amount),
    totalAmount: amount ? String(amount) : '',
    amountUnit: unit,
    rateInput: String(each.amount),
    rateMethod: null,
    rateUnitOverride: `${each.unit}/gal`,
    rateAutoSized: true,
  };
}
