'use strict';

/**
 * The first floor's living area from the county appraiser's building drawing (owner 2027-01-01), in place of an even split of the
 * home over its floors. Garages, porches and cages are left out, as they are from the living area. The floors must add up to
 * the county's own living area, or the answer is null and the caller keeps the split. Pure code; no I/O.
 */

const LIVING_TOLERANCE = 0.02;
const FLOOR_COUNTS = [1, 2, 3];
const UNDER_ROOF = /GARAGE|PORCH|CARPORT|^UTIL\b/;

const sum = (rows) => rows.reduce((total, row) => total + row.area, 0);
const addsUp = (area, livingSqFt) => livingSqFt > 0 && Math.abs(area - livingSqFt) <= livingSqFt * LIVING_TOLERANCE;

/**
 * Manatee: the unnamed main section is drawn once and stands on every floor. Sections on one spot share a line (LLINE), listed
 * from the ground up, so a BASE section over a garage or porch is upstairs. `underRoofSqFt` is the county's own first floor
 * with its garage and porches: the sections read as ground must add up to it too (on a 2027-01-01 sample of 99 homes, 92 did;
 * the rest were misread).
 */
function manateeFirstFloor(rows, livingSqFt, underRoofSqFt) {
  const sections = rows.filter((row) => row.TYPE !== 'O').map((row) => ({
    name: String(row.DESCRIB || '').trim().toUpperCase(), area: Number(row.AREA), line: row.LLINE, order: Number(row.ID), card: row.CARD,
  }));
  const mains = sections.filter((s) => !s.name);
  if (mains.length !== 1 || sections.some((s) => s.card !== mains[0].card || /DETACHED/.test(s.name))) return null;
  const additions = sections.filter((s) => /^BASE\b/.test(s.name));
  if (!FLOOR_COUNTS.some((floors) => addsUp(mains[0].area * floors + sum(additions), livingSqFt))) return null;
  const onGround = sections.filter((s) => s.name && !sections.some((other) => other.name && other.line === s.line && other.order < s.order));
  const firstFloor = mains[0].area + sum(onGround.filter((s) => additions.includes(s)));
  const roofed = sum(onGround.filter((s) => UNDER_ROOF.test(s.name)));
  return addsUp(firstFloor + roofed, underRoofSqFt) ? Math.round(firstFloor) : null;
}

/** Sarasota: the county names each section's floor. A lower floor leaves it unclear which one is the first. */
function sarasotaFirstFloor(rows, livingSqFt) {
  const on = (floor) => sum(rows.filter((row) => new RegExp(`^${floor} LIVING`, 'i').test(row.name)));
  const main = on('MAIN');
  if (!main || on('LOWER') || !addsUp(main + on('UPPER'), livingSqFt)) return null;
  return Math.round(main);
}

module.exports = { manateeFirstFloor, sarasotaFirstFloor };
