// client/src/lib/sprayer-tanks.js
//
// A product that goes out of the 1 gallon and the 4 gallon sprayer on one visit (owner 2026-12-26): each sprayer has its own
// gallons. The visit still records the product once: all the gallons, and all that went in them.
import { gallonsOf } from './lawn-weed-gallons';

export const SPRAYER_TANKS = [
  { key: 'bg_1_gal', label: '1 gallon', gallons: [[0.5, '½'], [0.75, '¾'], [1, '1'], [2, '2'], [3, '3']] },
  { key: 'flowzone_4_gal', label: '4 gallon', gallons: [[1, '1'], [2, '2'], [4, '4'], [6, '6'], [8, '8']] },
];
const round = (value) => Math.round(value * 1000) / 1000;

/** What one sprayer put down, in the row's unit; null until its gallons are known. */
export function tankAmount(row, tank) {
  const gallons = gallonsOf(tank);
  return gallons ? round(gallons * Number(row.mixRate)) : null;
}

/** Whether the row shows a section for each sprayer: an amount said or typed for the whole visit has no sprayer to go under. */
export const showsTanks = (row) => Boolean(row.sprayerTanks) && (!row.active || SPRAYER_TANKS.some(({ key }) => row.tanks?.[key]?.on));

/** What a change to one sprayer changes on the row. The amount waits until every sprayer in use has its gallons. */
export function tankPatch(row, key, change) {
  const tanks = { ...row.tanks, [key]: { ...row.tanks?.[key], ...change } };
  const used = SPRAYER_TANKS.map((tank) => tanks[tank.key]).filter((tank) => tank?.on);
  const known = used.length > 0 && used.every((tank) => gallonsOf(tank));
  const gallons = known ? round(used.reduce((sum, tank) => sum + gallonsOf(tank), 0)) : '';
  return {
    tanks, active: used.length > 0, amountTyped: false, sprayedGallons: gallons, totalAmount: known ? String(round(gallons * Number(row.mixRate))) : '',
    rateInput: row.mixRate, rateMethod: null, rateUnitOverride: `${row.amountUnit}/gal`, rateAutoSized: true,
  };
}
