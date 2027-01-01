// client/src/lib/amount-gallons.js
//
// A spray by its amount or its gallons, on the pest, mosquito and tree & shrub sheets (owner 2026-12-30): the last one entered wins, and
// the other is worked out at the strength the line shows, for everything in the same tank. Worked-out gallons (`workedGallons` on a tank's
// other products) are never recorded as sprayed. "Usual strength" off (`ownMix`): the two stand apart, and no strength is recorded for them.
import { typedPatch } from './fast-complete-voice-plan';
import { houseMixKey, pestTankRows } from './fast-complete-dosage';
import { hasAmount } from './fast-complete-products';
import { GALLON_CHOICES, MAX_GALLONS, convertAmount, gallonsOf } from './lawn-weed-gallons';
import { eachGallon, gallonsPatches, isEnteredAmount, isOverHouseTank, levelPatches, pestTankOf, tankMates, tapPatches } from './pest-sheet-rows';

const ON = { active: true, waiting: false };
const NO_STRENGTH = { rateInput: '', rateMethod: null, rateUnitOverride: null, rateAutoSized: false };
/** A planned tank's amount never reads over its plan. */
export const floor2 = (value) => Math.floor(value * 100 + 1e-9) / 100;
// An amount entered in the box of a product the technician added.
const isTypedByHand = (row) => !!row.amountByHand && !row.rateAutoSized && !gallonsOf(row) && hasAmount(row);
const isEntered = (row) => isEnteredAmount(row) || (!!row.amountByHand && !row.rateAutoSized);

/** The gallons an entered amount came to at `each`; null when it was not entered, its strength is not known, or gallons were. */
export function workedGallons(row, each) {
  if (!each || row.ownMix || row.gallonsOther || gallonsOf(row) || !hasAmount(row)) return null;
  if (row.workedGallons) return row.workedGallons;
  // More Taurus than the house tank takes may be a stronger mix: it says nothing of the gallons.
  if (!isEntered(row) || isOverHouseTank(row)) return null;
  const gallons = convertAmount(Number(row.totalAmount), row.amountUnit, each.unit, row.dimension) / each.amount;
  return gallons > 0 && gallons <= MAX_GALLONS ? gallons : null;
}

/** The gallons a row shows: the ones entered, else the ones worked out, at the button they are nearest to. */
export function gallonsShown(row, each, options = GALLON_CHOICES) {
  const worked = workedGallons(row, each);
  if (!worked) return gallonsOf(row);
  const [listed] = options.find(([value]) => Math.abs(value - worked) <= value * 0.01) || [];
  return listed || Math.round(worked * 100) / 100 || null;
}

/** The row as GallonsPicker reads it. */
export const pickerRow = (row, each, options) => (workedGallons(row, each) ? { ...row, sprayedGallons: gallonsShown(row, each, options) } : row);

// Everything on the visit in a row's tank, and the row itself; for a row not on the visit yet, all that is mixed in its tank.
function inTank(rows, row, first = !row.active) {
  const mates = tankMates(rows, row);
  if (mates.length) return mates;
  const tank = pestTankOf(rows, row);
  return tank ? pestTankRows(rows, tank).map((item) => item.row).filter((item) => first || item.active || item.waiting || item.productId === row.productId) : [row];
}

const forEach = (rows, patchOf) => Object.fromEntries(rows.map((row) => [row.productId, patchOf(row)]));

// What the rest of the tank changes to when `row`'s amount says its gallons, or no longer does. The first amount puts it all on the visit.
function matesPatches(rows, row, method, first = false) {
  const each = eachGallon(row, method);
  const gallons = workedGallons({ ...row, workedGallons: null }, each);
  const mates = inTank(rows, row, first).filter((item) => item.productId !== row.productId);
  if (!gallons) return forEach(mates.filter((item) => first || item.workedGallons), (item) => ({ ...(item.workedGallons && { workedGallons: null, totalAmount: '' }), ...(first && ON) }));
  const patches = gallonsPatches(rows, row, each, { sprayedGallons: gallons, gallonsOther: false });
  return forEach(mates.filter((item) => patches[item.productId]), (item) => ({ ...patches[item.productId], sprayedGallons: '', workedGallons: 'totalAmount' in patches[item.productId] ? gallons : null, amountPicked: false, ...(first && ON) }));
}

// A planned house mix line, or one opened blank: read at the house strength (eachGallon). One added goes by its catalog strength, before and after.
const tapsGallons = (row) => !!row.tapGallons || !!(row.plannedGallons && houseMixKey(row.name));
const typed = (row, totalAmount) => ({ ...typedPatch(row, totalAmount), typedLast: true, tapGallons: tapsGallons(row), amountFilled: '', amountByHand: true, ...ON });

/** What an amount typed on a spray changes: its own, and everything mixed in the same tank. */
export function amountPatches(rows, row, method, totalAmount) {
  const patch = typed(row, totalAmount);
  if (row.ownMix) {
    const { sprayedGallons = '', gallonsOther = false, plannedGallons = null } = row;
    return { ...forEach(inTank(rows, row), () => ({ typedLast: false })), [row.productId]: { ...patch, sprayedGallons, gallonsOther, plannedGallons } };
  }
  const next = { ...row, ...patch };
  return { ...matesPatches(rows.map((item) => (item.productId === row.productId ? next : item)), next, method, !row.active), [row.productId]: patch };
}

const isSettled = (row) => isEnteredAmount(row) || !!gallonsOf(row) || !!row.ownMix;

/** The rows once a note gave some of them amounts (`before` it did): the rest of each one's tank follows, but for what was entered itself. */
export function afterSaid(before, rows) {
  const was = new Map(before.map((row) => [row.productId, row]));
  const isSaid = (row) => row.active && !row.ownMix && row.amountFilled && row.amountFilled !== was.get(row.productId)?.amountFilled;
  // A strength left blank on purpose works nothing out.
  return rows.filter(isSaid).reduce((all, { productId }) => {
    const next = all.map((row) => (row.productId === productId ? { ...row, tapGallons: row.mixRate !== '' && tapsGallons(was.get(productId) || row) } : row));
    const lead = next.find((row) => row.productId === productId);
    const patches = matesPatches(next, lead, lead.methodInput);
    return next.map((row) => (patches[row.productId] && !isSettled(row) ? { ...row, ...patches[row.productId] } : row));
  }, rows);
}

/** What gallons entered on a spray change. */
export function tankGallonsPatches(rows, row, each, patch) {
  return row.ownMix ? forEach(inTank(rows, row), () => ({ ...patch, workedGallons: null, ...ON })) : gallonsPatches(rows, row, each, patch);
}

/** A tapped strength: the gallons entered stay and the amounts follow, or an amount entered stays and the gallons follow. */
export function strengthPatches(rows, row, level, method) {
  // With no amount typed in it any more, the tank keeps the gallons it was worked out to.
  const patches = levelPatches(rows.map((item) => (item.workedGallons ? { ...item, sprayedGallons: item.workedGallons } : item)), row, level);
  const next = rows.map((item) => ({ ...item, ...patches[item.productId] }));
  const lead = inTank(next, next.find((item) => item.productId === row.productId)).find(isEnteredAmount);
  const mates = lead ? matesPatches(next, lead, method) : {};
  if (lead) return Object.fromEntries(Object.keys({ ...patches, ...mates }).map((id) => [id, { ...patches[id], ...mates[id] }]));
  return Object.fromEntries(Object.entries(patches).map(([id, patch]) => [id, { ...patch, workedGallons: rows.find((item) => item.productId === id).workedGallons || null }]));
}

// The plan's own amount: none of its gallons were sprayed yet, as far as anyone said.
const asPlanned = (row, patch) => ({ ...patch, ...(row.kind === 'tank' && { totalAmount: String(floor2(patch.totalAmount)) }), sprayedGallons: '', amountPicked: false });

// The gallons of a tank by one product in it: worked out from an amount, else entered, else planned.
function tankSays(row, method) {
  const worked = workedGallons(row, eachGallon(row, method));
  const entered = gallonsOf(row);
  const planned = !worked && !entered && !isEntered(row) && !!row.plannedGallons;
  return { worked, planned, gallons: worked || entered || (planned && row.plannedGallons) };
}

/** Taking a product off or back on: one that goes back in a tank takes its gallons, and is in its mix or out of it with the others. */
export function onOffPatches(rows, row, method) {
  const patches = tapPatches(rows, row);
  const mate = !row.active && inTank(rows, row).find((item) => item.productId !== row.productId && item.active);
  // What comes back with it goes in its tank as that is now.
  if (!mate) {
    const next = rows.map((item) => (item.productId === row.productId ? { ...item, ...ON } : item));
    const others = row.active ? [] : next.filter((item) => item.productId !== row.productId && patches[item.productId]);
    return Object.assign({}, patches, ...others.map((item) => onOffPatches(next, item, method)));
  }
  if (mate.ownMix) return { [row.productId]: { ...ON, ownMix: true, ...NO_STRENGTH, workedGallons: null, sprayedGallons: mate.sprayedGallons, gallonsOther: mate.gallonsOther } };
  const outOfMix = row.ownMix ? { ownMix: false, rateInput: null } : {};
  const { gallons, worked, planned } = tankSays(mate, method);
  // The amount the tank was worked out from, unchanged since.
  if (worked && row.amountTyped && workedGallons(row, eachGallon(row, method)) === worked) return patches;
  if (!gallons) return { ...patches, [row.productId]: { ...outOfMix, ...patches[row.productId] } };
  const { [row.productId]: own } = gallonsPatches([row], { ...row, sharedTank: false }, eachGallon(row, method), { sprayedGallons: gallons, gallonsOther: !!mate.gallonsOther });
  return { [row.productId]: { ...outOfMix, ...(planned ? asPlanned(row, own) : own), ...(worked && { sprayedGallons: '', workedGallons: worked }) } };
}

/** "Usual strength" off or on, for the whole tank. On again, it goes back to the gallons entered, else the amount typed, else the plan's gallons. */
export function ownMixPatches(rows, row, method) {
  const tank = inTank(rows, row);
  if (!row.ownMix) return forEach(tank, (item) => ({ ownMix: true, tapGallons: tapsGallons(item), ...(isTypedByHand(item) && { amountTyped: true }), ...NO_STRENGTH }));
  const off = forEach(tank, () => ({ ownMix: false, rateInput: null }));
  const next = rows.map((item) => ({ ...item, ...off[item.productId] }));
  const lead = next.find((item) => item.productId === row.productId);
  const each = eachGallon(lead, method);
  const withAll = (patches) => forEach(tank, (item) => ({ ...off[item.productId], ...patches[item.productId] }));
  if (gallonsOf(lead)) return withAll(gallonsPatches(next, lead, each, { sprayedGallons: lead.sprayedGallons, gallonsOther: !!lead.gallonsOther }));
  const said = inTank(next, lead).filter(isEnteredAmount).sort((a, b) => !!b.typedLast - !!a.typedLast)[0];
  if (said) return withAll(amountPatches(next, said, method, said.totalAmount));
  const { workedGallons: worked } = tank.find((item) => item.workedGallons) || {};
  if (worked) {
    const patches = gallonsPatches(next, lead, each, { sprayedGallons: worked, gallonsOther: false });
    return withAll(forEach(tank.filter((item) => patches[item.productId]), (item) => ({ ...patches[item.productId], sprayedGallons: '', workedGallons: worked })));
  }
  if (!lead.plannedGallons) return off;
  const planned = gallonsPatches(next, lead, each, { sprayedGallons: lead.plannedGallons, gallonsOther: false });
  return withAll(forEach(tank.filter((item) => planned[item.productId]), (item) => asPlanned(item, planned[item.productId])));
}

/** What a spray's gallons add to its record: the ones entered as sprayed, the ones worked out only as that. */
export function gallonsRecord(row, each) {
  const entered = gallonsOf(row);
  const sprayed = entered ? { sprayedGallons: entered } : {};
  if (row.ownMix) return { ...sprayed, sprayEntry: { entered: 'mix', typed: [isEnteredAmount(row) && 'amount', entered && 'gallons'].filter(Boolean) } };
  const worked = workedGallons(row, each);
  return worked ? { sprayEntry: { entered: 'amount', typed: row.workedGallons ? [] : ['amount'], gallons: Math.round(worked * 1000) / 1000 } } : sprayed;
}
