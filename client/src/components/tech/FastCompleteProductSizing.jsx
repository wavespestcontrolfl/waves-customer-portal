// Property-sized product auto-fill badge, 1-tap home size switcher, and
// TopChoice 1x/12-mo EPA limit warning for FastCompleteSheet (PR 3,
// GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL). Extracted out of FastCompleteSheet.jsx
// to keep god-file growth minimal and avoid complexity bumps in legacy components.

import React from 'react';
import { pestFeetInUse, pestTankPatches, productSizingBadge, topchoiceLimitNote } from '../../lib/fast-complete-dosage';
import { pestHomeSize, pickerFeet } from '../../lib/pest-tanks';
import { Chip, isSendableRateUnit } from './FastCompleteParts';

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

export function PestHomeSizeSwitcher({ rows, dosageHints, locked, onScale }) {
  if (!Array.isArray(rows) || !rows.length) return null;
  const home = pestHomeSize(dosageHints);
  const inUse = pestFeetInUse(rows, home.feet);
  return (
    <div className="tech-speed-chips" role="group" aria-label="Feet around the home">
      {pickerFeet(home.feet).map((feet) => (
        <Chip
          key={feet}
          disabled={locked}
          label={home.known && feet === home.feet ? `This home, ${feet} ft` : `${feet} ft`}
          pressed={inUse === feet}
          onClick={() => onScale(pestTankPatches(rows, feet))}
        />
      ))}
    </div>
  );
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

export function ProductSizingControls({ rows, dosageCtx, locked, onScale }) {
  const { badge, topchoiceNote } = sizingUiFor(dosageCtx, rows);
  return (
    <>
      <ProductSizingBadge badge={badge} />
      {dosageCtx?.houseMix && (
        <PestHomeSizeSwitcher rows={rows} dosageHints={dosageCtx.dosageHints} locked={locked} onScale={onScale} />
      )}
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

export function mergeRowPatch(row, patch) {
  if (!patch) return row;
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
    return { ...patch, rateMethod: method, rateUnitOverride: row?.rateUnitOverride ?? null, rateAutoSized: false };
  }
  if (row?.rateAutoSized && ('totalAmount' in patch || 'amountUnit' in patch)) {
    return { ...patch, rateInput: null, rateMethod: null, rateUnitOverride: null, rateAutoSized: false };
  }
  return patch;
}
