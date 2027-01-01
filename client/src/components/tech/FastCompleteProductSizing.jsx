// Property-sized product auto-fill badge and
// TopChoice 1x/12-mo EPA limit warning for FastCompleteSheet (PR 3,
// GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL). Extracted out of FastCompleteSheet.jsx
// to keep god-file growth minimal and avoid complexity bumps in legacy components.

import React from 'react';
import { pestGallonsPatches, pestTankRows, productSizingBadge, topchoiceLimitNote,
} from '../../lib/fast-complete-dosage';
import { gallonsText, pestHomeSize } from '../../lib/pest-tanks';
import { amountText, hasAmount } from '../../lib/fast-complete-products';
import { gallonsOf } from '../../lib/lawn-weed-gallons';
import { gallonsPatch, needsLabel, overLabelMix, perGallonOf } from '../../lib/spray-gallons';
import { rowAmount } from '../../lib/fast-complete-products';
import { gallonsShown, ownMixPatches, pickerRow } from '../../lib/amount-gallons';
import { onPestLines } from '../../lib/protocol-sheet-rows';
import GallonsPicker from './GallonsPicker';
import { OwnMix } from './LawnProductTabs';
import { ProductWarning } from '../ProductWarnings';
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
  if (!each) return needsLabel(row, method) ? <p className="tech-visit-muted">Check the label for the amount.</p> : null;
  const gallons = gallonsShown(row, each);
  const comesTo = gallonsOf(row) ? mixText(round3(each.amount * gallons), each.unit) : mixText(Number(row.totalAmount), row.amountUnit);
  // What a full tank takes. The 1 gal sprayer's own line is the amount per gallon, so it is not said twice.
  const tanks = (row.sprayers || []).filter((sprayer) => sprayer.gallons > 1);
  const hint = [
    `1 gal: ${mixText(each.amount, each.unit)}`,
    ...tanks.map(({ label, gallons: size }) => `Full ${label}: ${mixText(round3(each.amount * size), each.unit)}`),
  ].map((line) => <span key={line} className="tech-mix-line">{line}</span>);
  return (
    <GallonsPicker row={pickerRow(row, each)} hint={hint} planned={row.plannedGallons || null} locked={locked} onChange={(patch) => onChange(row.ownMix ? patch : gallonsPatch(row, each, patch))}>
      {gallons && !row.ownMix && <p className="tech-visit-muted" role="status">{`${gallonsText(gallons)} = ${comesTo}`}</p>}
    </GallonsPicker>
  );
}

/** Lets such a product's amount and gallons be entered apart. */
export function SprayOwnMix({ row, method, locked, onChange }) {
  if (!perGallonOf(row, method)) return null;
  const over = overLabelMix(row);
  return (
    <>
      <OwnMix label="Different mix" name={`Different mix: ${row.name}`} checked={!!row.ownMix} locked={locked} onChange={() => onChange(ownMixPatches([row], row, method)[row.productId])} />
      {over && <ProductWarning><p className="tech-visit-warning" role="status">{over}</p></ProductWarning>}
    </>
  );
}

/** A line's amount with the gallons it is mixed in: the technician's own, else the ones worked out from the home. */
export function plannedAmountText(row) {
  const gallons = gallonsOf(row) || row.plannedGallons;
  return hasAmount(row) && gallons ? `${gallonsText(gallons)} · ${amountText(row.totalAmount, row.amountUnit)}` : rowAmountText(row);
}

/** The gallons buttons for one outside tank. Not answered, the visit still closes on the planned amounts. */
export function TankGallons({ tank, rows, locked, onScale }) {
  const { row } = pestTankRows(rows, tank)[0];
  return (
    <GallonsPicker row={row} ask="Gallons sprayed" planned={row.plannedGallons} locked={locked} onChange={(change) => onScale(pestGallonsPatches(rows, tank, change))} />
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
    <ProductWarning of={note}>
      <p className="tech-visit-muted tech-visit-status--warn" role="status" data-testid="topchoice-limit-notice">
        {note}
      </p>
    </ProductWarning>
  );
}

const takesFeet = (rows) => (rows || []).some((row) => row?.takesFeet && row.active);

export function sizingUiFor(ctx, rows) {
  if (!ctx?.propertySizedAutofill) return { badge: null, topchoiceNote: null };
  return {
    badge: productSizingBadge({
      houseMix: ctx.houseMix === true || takesFeet(rows),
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
  // With no size on file the sheet asks nothing: the outside tanks open on a typical home's amounts, and their gallons can be tapped (owner 2026-12-29).
  const feetUnknown = !dosageCtx?.blankStart && (dosageCtx?.houseMix || takesFeet(rows) || rows.some((row) => row.homeSized)) && !pestHomeSize(dosageCtx.dosageHints).known;
  return (
    <>
      {!feetUnknown && !dosageCtx?.houseMix && !onPestLines(dosageCtx) && <ProductSizingBadge badge={badge} />}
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

export function dosageCtxFor(ctx, stationBaits) {
  return {
    programKey: ctx.programKey,
    visitReason: ctx.visitReason,
    dosageHints: ctx.dosageHints,
    pickerProducts: ctx.pickerProducts,
    ratedProductIds: ctx.cardDefaults?.ratedProductIds,
    stationBaits,
    houseMix: ctx.houseMix === true,
    blankStart: ctx.blankStart === true,
    propertySizedAutofill: ctx.propertySizedAutofill === true,
    topchoiceYearly: ctx.topchoiceYearly,
    visitId: ctx.visit?.id || null,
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
  const isAmount = 'totalAmount' in change || 'amountUnit' in change;
  // An amount typed over the worked-out one no longer belongs to those gallons.
  const patch = isAmount ? { ...(!row?.ownMix && { sprayedGallons: '', gallonsOther: false }), workedGallons: null, ...change } : change;
  if ('rateInput' in patch) {
    const autoSized = patch.rateAutoSized === true;
    const nextUnit = 'rateUnitOverride' in patch ? patch.rateUnitOverride : (autoSized ? null : (row?.rateUnitOverride ?? null));
    return { ...row, ...patch, rateAutoSized: autoSized, rateUnitOverride: nextUnit };
  }
  if (row?.rateAutoSized && isAmount && patch.rateAutoSized !== true) {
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
