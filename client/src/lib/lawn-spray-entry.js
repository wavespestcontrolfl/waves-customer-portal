// client/src/lib/lawn-spray-entry.js
//
// A lawn product by any one of three numbers (owner 2026-12-30): the amount, the gallons or the square feet. The last one entered goes
// for every product in its tank, and the other two are worked out from it at each product's own rate. Only what was entered is kept;
// what is worked out is never rounded or fed back in, so the numbers do not drift from box to box. An amount typed is
// never changed by the sheet: with gallons, or an amount typed for another product of the tank, each stands (`ownMix`, owner 2027-01-01). Drawn by LawnProductTabs.jsx.
import { MAX_SQFT, MOST_LAWN_GALLONS, treatedSqftOf } from './lawn-sheet-rows';
import { gallonsOf } from './lawn-weed-gallons';
import { isSurfactant, tankKeyOf } from './lawn-product-tabs';

const NO_AMOUNT = { totalAmount: '', amountPicked: false, amountEntered: false, fromPlan: false };
const NO_SIZE = { treatedSqft: '', sprayedGallons: '', gallonsOther: false };
// Amounts said for several products of one tank agree on its size within this, or they are a mix of their own.
const SAME_SIZE = 1.1;
// Gallons are offered to the nearest quarter, so the whole lawn's can come out a little over it: nothing to say about that.
const OVER_LAWN = 1.05;

const rounded = (value, parts) => Math.round(value * parts) / parts;
const has = (value) => value !== '' && value != null;
const saidGallons = (row) => has(row.sprayedGallons) || !!row.gallonsOther;
const sameProduct = (rows, row) => rows.find((other) => other.productId === row.productId);
const tankOrOwn = (row) => tankKeyOf(row) || `row:${row.productId}`;

/** What was entered on a row last: 'amount', 'gallons', 'sqft', or '' while the plan's numbers stand. */
export function entryKind(row) {
  if (row.entered) return row.entered;
  // A draft from before this was kept.
  if (has(row.treatedSqft)) return 'sqft';
  if (saidGallons(row)) return 'gallons';
  return row.amountEntered ? 'amount' : '';
}

function changeOf(was, row) {
  if (!!row.ownMix !== !!was.ownMix) return row.entered || '';
  if (row.entering) return row.entering;
  if (String(row.treatedSqft ?? '') !== String(was.treatedSqft ?? '')) return 'sqft';
  if (String(row.sprayedGallons ?? '') !== String(was.sprayedGallons ?? '') || !!row.gallonsOther !== !!was.gallonsOther) return 'gallons';
  return row.amountPicked && String(row.totalAmount ?? '') !== String(was.totalAmount ?? '') ? 'amount' : '';
}

const numbersOf = ({ entered, enteredSeq, treatedSqft, sprayedGallons, gallonsOther, ownMix }) => ({ entered, enteredSeq, treatedSqft, sprayedGallons, gallonsOther, ownMix });
const sizeEntered = (row) => ['gallons', 'sqft'].includes(entryKind(row));
const latest = (rows) => rows.reduce((last, row) => (!last || (row.enteredSeq || 0) > (last.enteredSeq || 0) ? row : last), null);

// The gallons and the square feet of a mix of its own, for those that stay when one of its products leaves.
const mixSizeLeft = (tank, hasLeft) => {
  if (!tank.some(hasLeft)) return {};
  const [{ sprayedGallons = '', gallonsOther = false, treatedSqft = '' }] = ownMix(tank);
  return { sprayedGallons, gallonsOther, treatedSqft };
};

// A product with an entry in its new tank. Pounds spread have no gallons, and an amount or square feet entered for the product still stand,
// as does a mix of its own that no other product is in.
function arriving(row, dropped, alone) {
  const noGallons = !tankKeyOf(row) && entryKind(row) === 'gallons';
  return { ...row, ...((dropped || noGallons) && { ...NO_AMOUNT, ...NO_SIZE, entered: '' }), ownMix: !!row.ownMix && alone && !dropped && !noGallons };
}

/**
 * The rows after a change, each one that was entered marked with what (`entered`) and when (`enteredSeq`). Gallons or square feet entered
 * for a tank stay with it when the product they were entered on leaves; a product that moves to a tank with its own takes those, and
 * leaves behind a number that something entered later had replaced.
 * `entering`: what a box is setting, so the number it already held counts as entered again.
 */
export function stampEntries(before, after) {
  const next = 1 + Math.max(0, ...before.map((row) => row.enteredSeq || 0));
  const rows = after.map(({ entering, ...row }) => {
    const was = sameProduct(before, row) || {};
    const kind = changeOf(was, { ...row, entering });
    return kind ? { ...row, entered: kind, enteredSeq: next } : row;
  });
  const movedFrom = (row) => { const now = sameProduct(rows, row); return !now || tankKeyOf(now) !== tankKeyOf(row); };
  const gone = before.filter((row) => tankKeyOf(row) && sizeEntered(row) && movedFrom(row));
  const arrived = (row) => { const was = sameProduct(before, row); return !!was && tankKeyOf(was) !== tankKeyOf(row); };
  // One tap on a tank's gallons is entered on each of its products in turn: the same number is not a later one.
  const isSameSize = (one, other) => sizeEntered(one) && entryKind(one) === entryKind(other)
    && String(entryKind(one) === 'sqft' ? one.treatedSqft : one.sprayedGallons) === String(entryKind(one) === 'sqft' ? other.treatedSqft : other.sprayedGallons);
  const replaced = (row) => !row.ownMix && before.some((other) => other.productId !== row.productId && tankKeyOf(other) === tankKeyOf(sameProduct(before, row))
    && (other.enteredSeq || 0) > (row.enteredSeq || 0) && !isSameSize(row, other));
  return rows.map((row) => {
    const key = tankKeyOf(row);
    const mates = rows.filter((other) => other !== row && key && tankKeyOf(other) === key);
    if (arrived(row) && entryKind(row)) return arriving(row, mates.some(entryKind) || replaced(row), !mates.length);
    // A product that joins a mix of its own is in it, whoever leaves later.
    if (mates.some((other) => other.ownMix) && !row.ownMix && (!sameProduct(before, row) || arrived(row))) return { ...row, ownMix: true };
    if (row.ownMix) return { ...row, ...mixSizeLeft(before.filter((other) => key && other.ownMix && tankKeyOf(other) === key), movedFrom) };
    const left = latest(gone.filter((other) => key && tankKeyOf(other) === key));
    return left && (!entryKind(row) || (left.enteredSeq || 0) > (row.enteredSeq || 0)) ? { ...row, ...numbersOf(left) } : row;
  });
}

// What an amount comes to: the square feet at the product's rate, and the gallons at its strength. Null when that is not on file.
function sizeOf(row, strength) {
  if (row.tankSize) return row.tankSize;
  const amount = Number(row.totalAmount);
  if (!(amount > 0) || !strength) return null;
  if (strength.per1000 > 0) return { sqft: (amount / strength.per1000) * 1000 };
  const gallons = amount / strength.perGallon;
  return row.waterKnown ? { sqft: (gallons / row.plannedCarrierGalPer1000) * 1000 } : { gallons };
}

const isSame = (sizes) => {
  const numbers = sizes.map((size) => size.sqft || size.gallons);
  return Math.max(...numbers) <= Math.min(...numbers) * SAME_SIZE;
};

// What gallons entered since come to for an amount nobody typed, and for square feet nobody did.
function fromGallons(row, strength, picked) {
  const sqft = picked && row.waterKnown && (picked / row.plannedCarrierGalPer1000) * 1000;
  const amount = strength && (strength.per1000 > 0 ? sqft && (strength.per1000 * sqft) / 1000 : picked * strength.perGallon);
  return {
    ...(amount && row.amountCarried && !has(row.totalAmount) && { totalAmount: String(Number(amount.toPrecision(6))) }),
    ...(sqft && row.areaCarried && !has(row.treatedSqft) && { treatedSqft: sqft, areaWorked: true }),
  };
}

// Each keeps its own amount; the gallons and the square feet are the tank's.
function ownMix(tank, strengths = new Map()) {
  const gallons = latest(tank.filter(saidGallons)) || NO_SIZE;
  const area = latest(tank.filter((row) => has(row.treatedSqft))) || NO_SIZE;
  const picked = gallonsOf(gallons, MOST_LAWN_GALLONS);
  return tank.map((row) => ({
    ...row, ownMix: true, tankEntry: 'mix', typedAmount: !!row.amountEntered && !row.amountCarried,
    sprayedGallons: gallons.sprayedGallons, gallonsOther: gallons.gallonsOther, treatedSqft: area.treatedSqft, ...fromGallons(row, strengths.get(row), picked),
  }));
}

function amountSize(leads, strengths) {
  const sizes = leads.map((row) => sizeOf(row, strengths.get(row)));
  if (sizes.some((size) => !size)) return {};
  if (!isSame(sizes)) return { mix: true };
  const [{ sqft, gallons }] = sizes;
  return sqft ? { treatedSqft: sqft, areaWorked: true } : { sprayedGallons: gallons };
}

function settleTank(tank, strengths) {
  if (tank.some((row) => row.ownMix)) return ownMix(tank, strengths);
  // An amount with no rate on file says nothing of the others: it stands by itself.
  const leads = tank.filter((row) => entryKind(row) && (entryKind(row) !== 'amount' || row.tankSize || strengths.get(row)));
  if (!leads.length) return tank.map((row) => (entryKind(row) ? { ...row, tankEntry: 'amount', typedAmount: true } : row));
  const last = latest(leads);
  const newest = leads.filter((row) => (row.enteredSeq || 0) === (last.enteredSeq || 0));
  const lead = newest.find(sizeEntered) || last;
  const kind = entryKind(lead);
  const own = kind === 'amount' ? newest.filter((row) => !row.tankSize) : [];
  const { mix, ...size } = {
    amount: () => amountSize(newest, strengths),
    gallons: () => ({ sprayedGallons: lead.sprayedGallons, gallonsOther: !!lead.gallonsOther }),
    sqft: () => ({ treatedSqft: lead.treatedSqft }),
  }[kind]();
  const known = kind === 'gallons' || treatedSqftOf(size) || size.sprayedGallons;
  return tank.map((row) => {
    const strength = strengths.get(row);
    // The plan gave it an amount and no rate: nothing entered for the others changes it, except the square feet.
    if (!strength && row.fromPlan && kind !== 'sqft') return row;
    const typedAmount = own.includes(row) || (!strength && !!row.amountEntered);
    const clear = !typedAmount && (!known || !row.fromPlan);
    return { ...row, ...(clear && NO_AMOUNT), ...NO_SIZE, ...size, tankEntry: mix ? 'mix' : kind, typedAmount };
  });
}

/**
 * The rows with each tank (a granule is its own) at what was entered for it last. `strengthOf(row)`: `{ per1000 }` or `{ perGallon }` in the
 * row's unit, or null with no rate on file. `tankEntry` is what was entered, `typedAmount` whether this row's amount was, and
 * `areaWorked` marks square feet nobody typed.
 */
export function withEntries(rows, strengthOf) {
  const strengths = new Map(rows.map((row) => [row, strengthOf(row)]));
  const keys = [...new Set(rows.map(tankOrOwn))];
  const settled = new Map(keys.flatMap((key) => settleTank(rows.filter((row) => tankOrOwn(row) === key), strengths)).map((row) => [row.productId, row]));
  return rows.map((row) => settled.get(row.productId));
}

/** The rows with the square feet the gallons entered went on, only at a water rate that is on file. */
export const withGallonsArea = (rows) => rows.map((row) => {
  const gallons = row.tankEntry === 'gallons' && row.waterKnown && gallonsOf(row, MOST_LAWN_GALLONS);
  return gallons ? { ...row, treatedSqft: (gallons / row.plannedCarrierGalPer1000) * 1000, areaWorked: true } : row;
});

// Null when no water rate says how many gallons an amount or the square feet took.
export function gallonsTook(row, asEntered) {
  if (!['amount', 'sqft'].includes(row.tankEntry)) return asEntered;
  if (!treatedSqftOf(row)) return gallonsOf(row, MOST_LAWN_GALLONS);
  return row.waterKnown ? (treatedSqftOf(row) * row.plannedCarrierGalPer1000) / 1000 : null;
}

/** The gallons shown for a tank, to a hundredth. */
export function tankGallons(row, asEntered) {
  const gallons = gallonsTook(row, asEntered);
  return gallons && gallons !== asEntered ? rounded(gallons, 100) : gallons;
}

/** How many times over the lawn a product's worked-out square feet come to (its own amount's, when it was typed), or 0 inside it. */
export function pastLawn(row, strength, lawnSqft) {
  if (!row.areaWorked || !(lawnSqft > 0)) return 0;
  const feet = (row.typedAmount && sizeOf(row, strength)?.sqft) || treatedSqftOf(row);
  return feet > lawnSqft * 1.0001 ? feet / lawnSqft : 0;
}

/** Whether the square feet are enough over the lawn's to say so. */
const isOverLawn = (row, lawnSqft) => lawnSqft > 0 && treatedSqftOf(row) > lawnSqft * (row.areaWorked ? OVER_LAWN : 1);

/**
 * The square feet that go on the record for what was put down. Worked-out feet always come to exactly the normal rate, so any past the
 * lawn's own are recorded as the lawn's (the sheet says so): the rate then reads as high as it was, and its warnings show.
 */
export const recordedSqft = (row, area, lawnSqft) => (row.areaWorked && area ? Math.max(1, Math.round(lawnSqft > 0 ? Math.min(area, lawnSqft) : area)) : area);

const stepOf = (sqft) => (sqft < 100 ? 5 : (sqft < 1000 ? 10 : 50));
const about = (sqft) => { const step = stepOf(sqft); return `about ${Math.max(step, Math.round(sqft / step) * step).toLocaleString('en-US')}`; };

/** What the square feet box shows: `{ value, about }`, one of them. `usual`: the size it goes by while nothing was entered. */
export function sqftBox(row, usual, lawnSqft) {
  const over = isOverLawn(row, lawnSqft);
  if (row.areaWorked) return { value: '', about: about(row.treatedSqft), over };
  if (row.tankEntry || has(row.treatedSqft)) return { value: row.treatedSqft ?? '', about: '', over };
  return { value: String(usual || ''), about: '', over };
}

/** Whether the sheet asks the square feet: only where nothing else gives them (`needed`: the method records them), or they were said. */
export const asksSqft = (row, { value }, needed) => !row.areaWorked && ((has(row.treatedSqft) && !row.areaCarried) || (needed && !(Number(value) > 0)));

/** What goes on the record beside the product: what was typed for it, and the gallons and square feet that were worked out. Null when nothing was entered. */
export function entryRecord(row) {
  if (!row.tankEntry) return null;
  const gallons = gallonsTook(row, gallonsOf(row, MOST_LAWN_GALLONS));
  const typed = [row.typedAmount && 'amount', (row.tankEntry === 'gallons' || (row.tankEntry === 'mix' && gallons)) && 'gallons', has(row.treatedSqft) && !row.areaWorked && !row.areaCarried && 'sqft'].filter(Boolean);
  return {
    entered: row.tankEntry, typed,
    ...(gallons ? { gallons: rounded(gallons, 1000) } : {}),
    ...(row.areaWorked ? { estimatedSqft: Math.min(MAX_SQFT, Math.max(1, Math.round(row.treatedSqft))) } : {}),
  };
}

const isTyped = ({ row }) => !!row.typedAmount && has(row.totalAmount);

/** Whether an amount typed now goes over one the sheet filled in from the tank's gallons or square feet, or from an amount typed for another product in it. */
export const isTypedOver = (entry, patch, tank = [entry]) => 'totalAmount' in patch && !entry.row.ownMix
  && ((['gallons', 'sqft'].includes(entry.row.tankEntry) && !!(has(entry.row.treatedSqft) || gallonsOf(entry.row, MOST_LAWN_GALLONS))) || (entry.row.tankEntry === 'amount' && !entry.row.typedAmount && tank.some(isTyped)));

/**
 * The change that keeps a tank's amounts and its size as they stand. The amounts start at what their boxes show, still as worked out
 * (`amountCarried`). `area`: the square feet it is recorded on, carried along unless they were typed (`areaCarried`).
 */
export function mixOn({ row, shown, area = '' }) {
  const typed = row.tankEntry === 'sqft';
  // What an amount came to was entered by nobody.
  const byAmount = row.tankEntry === 'amount';
  return {
    ownMix: true, totalAmount: shown.totalAmount, amountUnit: shown.amountUnit, amountPicked: true, amountCarried: !row.typedAmount,
    ...NO_SIZE, ...(!typed && !byAmount && { sprayedGallons: row.sprayedGallons ?? '', gallonsOther: !!row.gallonsOther }),
    treatedSqft: typed ? row.treatedSqft : (!byAmount && area) || '', areaCarried: !typed,
  };
}

/** What gallons entered change for one product of a tank: an amount typed stays and the rest fill in. With none typed, all of it does. */
export function gallonsEntry(entry, tank, patch) {
  const { row, strong } = entry;
  const entered = { gallonsOther: !!row.gallonsOther, ...patch, amountPicked: true, entering: 'gallons' };
  if (!tank.some(isTyped)) return { ...(row.tankEntry === 'mix' && { ownMix: false, entered: 'gallons', ...NO_SIZE, areaCarried: false, ...(strong && NO_AMOUNT) }), ...entered };
  const area = row.tankEntry === 'sqft' || (row.ownMix && !row.areaCarried && has(row.treatedSqft)) ? {} : { treatedSqft: '', areaCarried: true };
  return { ...(!row.ownMix && mixOn(entry)), ...(strong && !isTyped(entry) && { totalAmount: '', amountCarried: true }), ...area, ...entered };
}

// Gallons picked for the whole lawn were kept with the amount they came to: nobody typed that one.
const isPickedOnly = (row) => !/spot/.test(row.method || '') && !row.gallonsOther && !has(row.treatedSqft);

/** A row of a draft from before the last entry won: an amount and a size it was given apart stay as they were. */
export const fromDraft = (row) => (!row.entered && row.amountEntered && (has(row.treatedSqft) || saidGallons(row)) && !isPickedOnly(row) ? { ...row, ownMix: true } : row);

/** The product that keeps a tank's size when the one its amount was entered on (`gone`) leaves it, or null. A surfactant only when it is alone. */
export function heirOf(rows, gone) {
  if (gone?.tankEntry !== 'amount' || !(gone.typedAmount || gone.tankSize) || !(gone.areaWorked || gone.sprayedGallons > 0) || !tankKeyOf(gone)) return null;
  const mates = rows.filter((row) => row !== gone && tankKeyOf(row) === tankKeyOf(gone) && has(row.totalAmount));
  return mates.some((row) => row.typedAmount) ? null : mates.find((row) => !isSurfactant(row.product)) || mates[0] || null;
}

/** What an amount came to, for the product that keeps the tank's size (`heirOf`): never rounded, and not an amount of its own. */
export const sizeKept = (gone) => ({ tankSize: gone.areaWorked ? { sqft: gone.treatedSqft } : { gallons: gone.sprayedGallons }, entering: 'amount' });
