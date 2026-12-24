// Property-sized product auto-fill badge, 1-tap home size switcher, and
// TopChoice 1x/12-mo EPA limit warning for FastCompleteSheet (PR 3,
// GATE_PROPERTY_SIZED_PRODUCT_AUTOFILL). Extracted out of FastCompleteSheet.jsx
// to keep god-file growth minimal and avoid complexity bumps in legacy components.

import React, { useRef, useState } from 'react';
import { pestFeetInUse, pestGallonsPatches, pestTankPatches, pestTankRows, productSizingBadge, topchoiceLimitNote,
} from '../../lib/fast-complete-dosage';
import { gallonsText, pestHomeSize, pickedFeetByStop, pickerFeet } from '../../lib/pest-tanks';
import { amountText, hasAmount } from '../../lib/fast-complete-products';
import { gallonsOf } from '../../lib/lawn-weed-gallons';
import { gallonsPatch, needsLabel, perGallonOf } from '../../lib/spray-gallons';
import GallonsPicker from './GallonsPicker';
import SlideRow from './SlideRow';
import { Chip, isSendableRateUnit } from './FastCompleteParts';

/** What a product's line says: "1½ gal · 0.6 fl oz", or just the amount. */
export function rowAmountText(row) {
  if (!hasAmount(row)) return 'How much?';
  const amount = amountText(row.totalAmount, row.amountUnit);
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
  const gallons = gallonsOf(row);
  // What a full tank takes. The 1 gal sprayer's own line is the amount per gallon, so it is not said twice.
  const tanks = (row.sprayers || []).filter((sprayer) => sprayer.gallons > 1);
  const hint = [
    `1 gal: ${mixText(each.amount, each.unit)}`,
    ...tanks.map(({ label, gallons: size }) => `Full ${label}: ${mixText(round3(each.amount * size), each.unit)}`),
  ].map((line) => <span key={line} className="tech-mix-line">{line}</span>);
  return (
    <GallonsPicker row={row} hint={hint} planned={row.plannedGallons || null} locked={locked} onChange={(patch) => onChange(gallonsPatch(row, each, patch))}>
      {gallons && <p className="tech-visit-muted" role="status">{`${gallonsText(gallons)} = ${mixText(round3(each.amount * gallons), each.unit)}`}</p>}
    </GallonsPicker>
  );
}

const TANKS = [['taurus', 'Taurus tank: gallons sprayed?'], ['crosscheck', 'Crosscheck tank: gallons sprayed?']];

/** The gallons question for the pest house mix, one for each outside tank. Not answered, the visit still closes on the planned amounts. */
export function PestTankGallons({ rows, locked, onScale }) {
  return TANKS.map(([tank, ask]) => {
    const row = pestTankRows(rows, tank).find((item) => item.row.active)?.row;
    if (!row) return null;
    const gallons = gallonsOf(row);
    return (
      <section key={tank} className="tech-visit-choice-section">
        <GallonsPicker row={row} ask={ask} planned={row.plannedGallons} locked={locked} onChange={(change) => onScale(pestGallonsPatches(rows, tank, change))}>
          <p className="tech-visit-muted" role="status">{gallons ? rowAmountText(row) : `Planned ${gallonsText(row.plannedGallons)}. Tap what you sprayed.`}</p>
        </GallonsPicker>
      </section>
    );
  });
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

/** The feet buttons. A tap sizes this visit's sprays and, with `onSave`, is kept for the home (owner 2026-12-24). */
export function PestHomeSizeSwitcher({ rows, dosageHints, locked, onScale, onSave = null, visitId = null }) {
  const [kept, setKept] = useState(null); // null, 'saved' or 'failed'
  const lastSave = useRef(null);
  if (!Array.isArray(rows) || !rows.length) return null;
  const home = pestHomeSize(dosageHints);
  const band = dosageHints?.pestBand;
  const inUse = pestFeetInUse(rows, home.feet, band);
  const pick = (feet) => {
    onScale(pestTankPatches(rows, feet, band));
    // The next spray added on this visit is sized for the same home.
    if (visitId) pickedFeetByStop.set(visitId, feet);
    // This home's own size is already on file, or only a guess: it is saved when it puts back a size tapped just now.
    if (!onSave || (home.known && feet === home.feet && !lastSave.current)) return;
    // One at a time, in the order tapped, so the last tap is the one that stays.
    const save = Promise.resolve(lastSave.current).then(() => onSave(feet)).then(() => 'saved', () => 'failed');
    lastSave.current = save;
    save.then((result) => { if (lastSave.current === save) setKept(result); });
  };
  return (
    <>
      <SlideRow role="group" aria-label="Feet around the home">
      {pickerFeet(home.feet).map((feet) => (
        <Chip
          key={feet}
          disabled={locked}
          label={home.known && feet === home.feet ? `This home, ${feet} ft` : `${feet} ft`}
          pressed={inUse === feet}
          onClick={() => pick(feet)}
        />
      ))}
    </SlideRow>
    {kept && <p className="tech-visit-muted" role="status">{kept === 'saved' ? 'Size saved for this home.' : 'Size used for this visit. It was not saved for next time.'}</p>}
    </>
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

export function ProductSizingControls({ rows, dosageCtx, locked, onScale }) {
  const { badge, topchoiceNote } = sizingUiFor(dosageCtx, rows);
  return (
    <>
      <ProductSizingBadge badge={badge} />
      {(dosageCtx?.houseMix || takesFeet(rows)) && (
        <PestHomeSizeSwitcher rows={rows} dosageHints={dosageCtx.dosageHints} locked={locked} onScale={onScale} onSave={dosageCtx.saveHomeFeet} visitId={dosageCtx.visitId} />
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
    saveHomeFeet: ctx.saveHomeFeet || null,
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
