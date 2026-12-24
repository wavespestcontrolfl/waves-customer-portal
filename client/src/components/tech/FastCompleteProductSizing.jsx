// Property-sized product auto-fill badge, 1-tap home size switcher, and
// TopChoice 1x/12-mo EPA limit warning for FastCompleteSheet (PR 3,
// GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL). Extracted out of FastCompleteSheet.jsx
// to keep god-file growth minimal and avoid complexity bumps in legacy components.

import React from 'react';
import { pestGallonsPatches, pestTankRows, productSizingBadge, topchoiceLimitNote } from '../../lib/fast-complete-dosage';
import { gallonsText, pestHomeSize } from '../../lib/pest-tanks';
import { amountText, hasAmount } from '../../lib/fast-complete-products';
import { gallonsOf } from '../../lib/lawn-weed-gallons';
import { gallonsPatch, perGallonOf } from '../../lib/spray-gallons';
import { rowAmount } from '../../lib/fast-complete-products';
import GallonsPicker from './GallonsPicker';
import { isSendableRateUnit } from './FastCompleteParts';

/** What a product's line says: "1½ gal · 0.6 fl oz", or just the amount. */
export function rowAmountText(row) {
  if (!hasAmount(row)) return 'How much?';
  const amount = rowAmount(row);
  return gallonsOf(row) ? `${gallonsText(gallonsOf(row))} · ${amount}` : amount;
}

const round3 = (amount) => Math.round(amount * 1000) / 1000;

// "0.6 fl oz (3½ tsp)": the unit the box below is in, and the spoons a small amount is measured with.
function mixText(amount, unit) {
  const spoons = amountText(amount, unit);
  const plain = `${amount} ${unit.replace('_', ' ')}`;
  return spoons.includes('tsp') ? `${plain} (${spoons})` : spoons;
}

/** The gallons question for a sprayed product; its answer fills "How much?" below. Nothing for a product not mixed by the gallon. */
export function SprayGallons({ row, method, locked, onChange }) {
  const each = perGallonOf(row, method);
  if (!each) return null;
  const gallons = gallonsOf(row);
  // What a full tank takes. The 1 gal sprayer's own line is the amount per gallon, so it is not said twice.
  const tanks = (row.sprayers || []).filter((sprayer) => sprayer.gallons > 1);
  const hint = [
    `1 gal: ${mixText(each.amount, each.unit)}`,
    ...tanks.map(({ label, gallons: size }) => `Full ${label}: ${mixText(round3(each.amount * size), each.unit)}`),
  ].map((line) => <span key={line} className="tech-mix-line">{line}</span>);
  return (
    <GallonsPicker row={row} hint={hint} locked={locked} onChange={(patch) => onChange(gallonsPatch(row, each, patch))}>
      {gallons && <p className="tech-visit-muted" role="status">{`${gallonsText(gallons)} = ${mixText(round3(each.amount * gallons), each.unit)}`}</p>}
    </GallonsPicker>
  );
}

/** A line's amount with the gallons it is mixed in: the technician's own, else the ones worked out from the home. */
export function plannedAmountText(row) {
  const gallons = gallonsOf(row) || row.plannedGallons;
  return hasAmount(row) && gallons ? `${gallonsText(gallons)} · ${amountText(row.totalAmount, row.amountUnit)}` : rowAmountText(row);
}

/** The outside tank a house-mix product is sprayed from, or null. */
export const tankOf = (rows, row) => ['taurus', 'crosscheck'].find((tank) => pestTankRows(rows, tank).some((item) => item.row.productId === row.productId)) || null;

/** The gallons buttons for one outside tank. Not answered, the visit still closes on the planned amounts. */
export function TankGallons({ tank, rows, locked, onScale }) {
  const { row } = pestTankRows(rows, tank)[0];
  return (
    <GallonsPicker quiet row={row} ask="Gallons sprayed" planned={row.plannedGallons} locked={locked} onChange={(change) => onScale(pestGallonsPatches(rows, tank, change))} />
  );
}

export function ProductSizingBadge({ badge }) {
  if (!badge?.text) return null;
  return (
    <p
      className={badge.unknown ? 'tech-visit-muted tech-visit-status--warn' : 'tech-visit-muted'}
      data-testid="product-sizing-badge"
    >
      {badge.text}
    </p>
  );
}

export function TopchoiceLimitNotice({ note }) {
  if (!note) return null;
  return (
    <p className="tech-visit-muted tech-visit-status--warn" role="status" data-testid="topchoice-limit-notice">
      {note}
    </p>
  );
}

// The amounts come from the home's size, so nothing is said when it is known. With none on file they are a typical home's.
function HomeSizeMissing({ dosageHints }) {
  if (pestHomeSize(dosageHints).known) return null;
  return <p className="tech-visit-muted" role="status">No home size on file. These amounts are for a typical home.</p>;
}

export function sizingUiFor(ctx, rows) {
  if (!ctx?.propertySizedAutofill) return { badge: null, topchoiceNote: null };
  return {
    badge: productSizingBadge({
      houseMix: ctx.houseMix === true,
      rows,
      dosageHints: ctx.dosageHints,
      programKey: ctx.programKey,
      visitReason: ctx.visitReason,
      topchoiceYearly: ctx.topchoiceYearly,
    }),
    topchoiceNote: topchoiceLimitNote(ctx.topchoiceYearly, rows, {
      programKey: ctx.programKey,
      visitReason: ctx.visitReason,
    }),
  };
}

export function ProductSizingControls({ rows, dosageCtx }) {
  const { badge, topchoiceNote } = sizingUiFor(dosageCtx, rows);
  return (
    <>
      {dosageCtx?.houseMix ? <HomeSizeMissing dosageHints={dosageCtx.dosageHints} /> : <ProductSizingBadge badge={badge} />}
      <TopchoiceLimitNotice note={topchoiceNote} />
    </>
  );
}

export function autofillContextFrom(data) {
  return {
    propertySizedAutofill: data?.propertySizedAutofill === true,
    topchoiceYearly: data?.topchoiceYearly || null,
    dosageHints: data?.dosageHints || null,
  };
}

export function dosageCtxFor(ctx, stationServicedCount = 0) {
  return {
    programKey: ctx.programKey,
    visitReason: ctx.visitReason,
    dosageHints: ctx.dosageHints,
    pickerProducts: ctx.pickerProducts,
    stationServicedCount,
    houseMix: ctx.houseMix === true,
    propertySizedAutofill: ctx.propertySizedAutofill === true,
    topchoiceYearly: ctx.topchoiceYearly,
  };
}

export function autoSizedRateUnit(row, typed, fallbackUnit) {
  if (typed && row?.rateUnitOverride && isSendableRateUnit(row.rateUnitOverride)) {
    return row.rateUnitOverride;
  }
  return fallbackUnit;
}

export function mergeRowPatch(row, change) {
  if (!change) return row;
  // An amount typed over the worked-out one no longer belongs to those gallons.
  const patch = 'totalAmount' in change || 'amountUnit' in change ? { sprayedGallons: '', gallonsOther: false, ...change } : change;
  if ('rateInput' in patch) {
    const autoSized = patch.rateAutoSized === true;
    const nextUnit = 'rateUnitOverride' in patch ? patch.rateUnitOverride : (autoSized ? null : (row?.rateUnitOverride ?? null));
    return { ...row, ...patch, rateAutoSized: autoSized, rateUnitOverride: nextUnit };
  }
  if (row?.rateAutoSized && ('totalAmount' in patch || 'amountUnit' in patch) && patch.rateAutoSized !== true) {
    return { ...row, ...patch, rateInput: null, rateMethod: null, rateUnitOverride: null, rateAutoSized: false };
  }
  return { ...row, ...patch };
}

export function normalizeRowAmountPatch(row, patch, method) {
  if ('rateInput' in patch) {
    // Preserve the displayed rate unit (e.g. fl_oz/gal) when the tech edits the rate box;
    // clear only the automatic sizing flag so manual edits are never silently converted to bare oz.
    const typed = { ...patch, rateMethod: method, rateUnitOverride: row?.rateUnitOverride ?? null, rateAutoSized: false };
    // A new strength for gallons already picked changes the amount that went in them.
    const each = gallonsOf(row) && perGallonOf({ ...row, ...typed }, method);
    return each ? { ...typed, sprayedGallons: row.sprayedGallons, gallonsOther: !!row.gallonsOther, totalAmount: gallonsPatch(row, each, {}).totalAmount } : typed;
  }
  if (row?.rateAutoSized && ('totalAmount' in patch || 'amountUnit' in patch)) {
    return { ...patch, rateInput: null, rateMethod: null, rateUnitOverride: null, rateAutoSized: false };
  }
  return patch;
}
