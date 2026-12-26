// client/src/lib/pest-sheet-rows.js
//
// The products on a general pest visit and a pest re-service (owner 2026-12-26): one fixed unit each (never teaspoons), the gallons in
// sight under each spray, and a re-service that starts blank, with no home size behind it.
import { houseMixKey, pestGallonsPatches, pestTankRows } from './fast-complete-dosage';
import { TSP_PER_FL_OZ } from './measure-units';
import { UNIT_CHOICES, hasAmount, rowAmount } from './fast-complete-products';
import { gallonsOf } from './lawn-weed-gallons';
import { flOzNumber } from './mix-amount';
import { PER_GALLON, gallonsText, pestHomeSize, pickedFeetByStop, shownFeetByStop } from './pest-tanks';
import { gallonsPatch, perGallonOf } from './spray-gallons';

export const PEST_GALLON_CHOICES = [[0.5, '½'], [0.75, '¾'], [1, '1'], [2, '2'], [4, '4'], [6, '6'], [8, '8']];

// The protocol's indoor spray where ants are active: 10 g per gallon.
const INSIDE_SPRAY = { match: /\bantapex\b/i, gramsPerGal: 10 };
// Crosscheck's label: 1 fl oz per 1,000 sq ft, on the 6 ft band.
const CROSSCHECK_MAX_FL_OZ_PER_FT = 6 / 1000;

/** A teaspoon row in fluid ounces; any other as it is. */
export const inOneUnit = (row) => (row.amountUnit === 'tsp'
  ? { ...row, amountUnit: 'fl_oz', totalAmount: hasAmount(row) ? String(Math.round((row.totalAmount / TSP_PER_FL_OZ) * 1000) / 1000) : row.totalAmount }
  : row);

/** The rows of a re-service: off and with no amount, until the technician taps the gallons (or enters the amount) of what was used. */
export const blankRows = (rows, band = null) => rows.map((row) => {
  const key = houseMixKey(row.name);
  const mixRate = row.mixRate ?? (key === 'crosscheck' && band?.crosscheckPerGal ? band.crosscheckPerGal : PER_GALLON[key]);
  return { ...inOneUnit(row), totalAmount: '', active: false, waiting: true, tapGallons: Boolean(key), ...(mixRate != null && { mixRate: String(mixRate) }) };
});

/** The indoor spray's row, off until it is tapped; none when the catalog has no such product. */
export function insideSprayRows(products, makeRow) {
  const product = products.find((item) => INSIDE_SPRAY.match.test(String(item?.name || '')));
  return product ? [{ ...makeRow(product), amountUnit: 'g', dimension: 'weight', methodInput: 'spot_treatment', mixRate: String(INSIDE_SPRAY.gramsPerGal), active: false, waiting: true }] : [];
}

/** What goes in each gallon, `{ amount, unit }`; null for a product not sprayed by the gallon. */
export function eachGallon(row, method) {
  const key = houseMixKey(row.name);
  if (row.plannedGallons && key || row.tapGallons) return { amount: Number(row.mixRate) || PER_GALLON[key], unit: 'fl_oz' };
  return perGallonOf(row, method);
}

export const unitName = (row, unit = row.amountUnit) => UNIT_CHOICES[row.dimension]?.find((choice) => choice.value === unit)?.label || '';
export const rateText = (row, each) => `${each.amount} ${unitName(row, each.unit)} per gallon`;

/** A line's right side: "¾ gal · 0.3 fl oz", "10 g", or "How much?". */
export function pestAmountText(row) {
  if (!hasAmount(row)) return 'How much?';
  const counted = row.dimension === 'block' || row.dimension === 'count';
  const amount = counted ? rowAmount(row) : `${flOzNumber(Number(row.totalAmount))} ${unitName(row)}`;
  const gallons = gallonsOf(row) || row.plannedGallons;
  return gallons ? `${gallonsText(gallons)} · ${amount}` : amount;
}

/** This visit's feet around the home: picked on it, shown on its Job tab, else the home's own. Null when none is known. */
export function visitFeet({ visitId, dosageHints }) {
  const home = pestHomeSize(dosageHints);
  return pickedFeetByStop.get(visitId) || shownFeetByStop.get(visitId) || (home.known ? home.feet : null);
}

// Crosscheck over a yard (`sprayedSqft`): the same label limit on the yard's own size. None is known at a nest.
function yardWarning(row) {
  const most = Math.floor(row.sprayedSqft / 10 + 1e-9) / 100;
  return row.sprayedSqft && Number(row.totalAmount) > most ? `Over the label limit for ${row.sprayedSqft.toLocaleString('en-US')} sq ft: ${most} fl oz.` : null;
}

/** The warning for more Crosscheck than its label allows on this home's band, else null. It never holds Complete (owner 2026-12-26). */
export function crosscheckWarning(rows, feet) {
  const row = rows.find((item) => item.active && houseMixKey(item.name) === 'crosscheck');
  if (row?.amountUnit !== 'fl_oz') return null;
  if (row.sprayedSqft !== undefined) return yardWarning(row);
  if (!feet) return null;
  const most = Math.floor(feet * CROSSCHECK_MAX_FL_OZ_PER_FT * 100 + 1e-9) / 100;
  return Number(row.totalAmount) > most ? `Over the label limit for ${feet} ft: ${most} fl oz.` : null;
}

/** The outside tank a row is sprayed from, or null. */
export const pestTankOf = (rows, row) => ['taurus', 'crosscheck'].find((tank) => pestTankRows(rows, tank).some((item) => item.row.productId === row.productId)) || null;

const ON = { active: true, waiting: false };
// The products of a roach visit's one tank that are on the visit, or still wait for its gallons.
const tankMates = (rows, row) => (row.sharedTank ? rows.filter((item) => item.sharedTank && (item.active || item.waiting)) : []);
const ownGallons = (row, patch) => gallonsPatch(row, eachGallon(row, row.methodInput), patch);

/** What tapped gallons change: this product, and everything mixed in the same tank. */
export function gallonsPatches(rows, row, each, patch) {
  const mates = tankMates(rows, row);
  if (mates.length) return Object.fromEntries(mates.map((item) => [item.productId, { ...ownGallons(item, patch), ...ON }]));
  const tank = pestTankOf(rows, row);
  if (!tank) return { [row.productId]: { ...gallonsPatch(row, each, patch), ...ON } };
  const patches = pestGallonsPatches(rows, tank, patch);
  // The first tap on a tank puts everything mixed in it on the visit.
  return row.active ? patches : Object.fromEntries(Object.entries(patches).map(([id, item]) => [id, { ...item, ...ON }]));
}

export const LEVEL_NAMES = ['Low', 'Moderate', 'High'];

// Another strength for a spray: its gallons stay and its amount follows, unless the technician typed the amount.
function strengthPatch(row, amount) {
  if (row.amountTyped) return { mixRate: String(amount) };
  return gallonsPatch(row, { amount, unit: eachGallon(row, row.methodInput).unit }, {});
}

/** What a tapped infestation level changes: this spray's strength, and everything's in the same tank, taken off or not. */
export function levelPatches(rows, row, level) {
  const mixed = row.sharedTank ? rows.filter((item) => item.sharedTank && item.levels) : [row];
  return Object.fromEntries(mixed.map((item) => [item.productId, strengthPatch(item, item.levels[level])]));
}

/** Whether another product on the visit asks this one's gallons: the surfactant goes in the Crosscheck tank. */
export function sharesGallons(rows, row) {
  const mates = tankMates(rows, row);
  if (mates.length) return mates[0] !== row;
  const [lead] = pestTankRows(rows, pestTankOf(rows, row));
  return Boolean(pestTankOf(rows, row) && lead.row !== row && (lead.row.active || lead.row.waiting));
}

/** Taking a product off or back on. The surfactant goes with Crosscheck: it is mixed in the same tank. */
export function tapPatches(rows, row) {
  const change = { active: !row.active, waiting: false };
  const mate = change.active && tankMates(rows, row).find((item) => item !== row && gallonsOf(item));
  if (mate) return { [row.productId]: { ...ownGallons(row, { sprayedGallons: mate.sprayedGallons, gallonsOther: mate.gallonsOther }), ...change } };
  const mates = houseMixKey(row.name) === 'crosscheck' ? pestTankRows(rows, 'crosscheck').map((item) => item.row) : [row];
  return Object.fromEntries([row, ...mates].map((item) => [item.productId, change]));
}
