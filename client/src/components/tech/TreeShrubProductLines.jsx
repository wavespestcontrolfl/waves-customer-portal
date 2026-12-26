// client/src/components/tech/TreeShrubProductLines.jsx
//
// The products on a tree & shrub visit (owner 2026-12-26, as on the pest and lawn sheets): the granules' pounds come from the beds and
// the palms, a spray's fluid ounces from the gallons, each with its rate. A tap on the product records it, a second takes it off.
import React, { useId } from 'react';
import { amountText, hasAmount } from '../../lib/fast-complete-products';
import { isGranularPalmFertilizer, suggestedTreeShrubDose } from '../../lib/fast-complete-dosage';
import { gallonsOf } from '../../lib/lawn-weed-gallons';
import { PEST_GALLON_CHOICES } from '../../lib/pest-sheet-rows';
import { gallonsText } from '../../lib/pest-tanks';
import palmFeedSizes from '../../../../shared/palm-feed-sizes.json';
import { Input } from '../ui';
import { AmountEntry, Chip } from './FastCompleteParts';
import GallonsPicker from './GallonsPicker';
import LawnProductLine from './LawnProductLine';
import SlideRow from './SlideRow';

const isBedRow = (row) => /\b(snapshot|13-0-13)\b/i.test(row.name);
const BED_RATES = [[/\bsnapshot\b/i, '3.45 lb per 1,000 sq ft'], [/\b13-0-13\b/, '0.75 lb per 100 sq ft']];
const PALM_RATE = palmFeedSizes.map((size) => `${{ 0.5: '½' }[size.lb] || size.lb} lb ${size.key}`).join(' · ');
const digits = (value, places) => value.replace(/\D/g, '').slice(0, places);

const strengthsOf = ({ product }) => {
  const { amount, amountMax } = product.sprayRate || {};
  return amountMax > amount ? [['Low', amount], ['High', amountMax]] : [];
};
const perGallonOf = (row) => row.mixRate || row.product.sprayRate?.amount || null;
const sprayed = (row) => perGallonOf(row) && row.method === 'foliar_spray';

/** What a granule on this property takes, or a spray in its gallons: `{ totalAmount, amountUnit }`, else null. */
function doseOf(row, sizes) {
  if (sprayed(row)) {
    const gallons = gallonsOf(row);
    return gallons ? { totalAmount: String(Math.round(gallons * perGallonOf(row) * 1000) / 1000), amountUnit: 'fl_oz' } : null;
  }
  const dose = suggestedTreeShrubDose({ ...row, areaValue: sizes.bedSqft }, sizes);
  return dose && { totalAmount: dose.amount, amountUnit: dose.unit };
}

const rateOf = (row) => {
  if (sprayed(row)) return `${perGallonOf(row)} fl oz per gallon`;
  if (isGranularPalmFertilizer(row)) return PALM_RATE;
  return BED_RATES.find(([name]) => name.test(row.name))?.[1] || '';
};

function detailOf(row, dose) {
  const shown = row.active && hasAmount(row) ? row : { ...row, ...dose };
  if (!hasAmount(shown)) return 'How much?';
  const amount = amountText(shown.totalAmount, shown.amountUnit);
  return sprayed(row) && gallonsOf(row) ? `${gallonsText(gallonsOf(row))} · ${amount}` : amount;
}

// The beds and the palms the granules go on: the property's until the technician types others.
function SizeFields({ rows, sizes, bedEstimated, locked, onSizes }) {
  const id = useId();
  return (
    <>
      {rows.some(isBedRow) && (
        <div className="tech-home-feet">
          <label htmlFor={id} className="tech-product-editor-label">{bedEstimated ? 'Beds, sq ft (estimate)' : 'Beds, sq ft'}</label>
          <Input id={id} className="tech-visit-control" type="text" inputMode="numeric" disabled={locked} value={sizes.bedSqft || ''} onChange={(e) => onSizes({ bedSqft: digits(e.target.value, 6) })} />
        </div>
      )}
      {rows.some(isGranularPalmFertilizer) && (
        <div role="group" aria-label="Palms" className="tech-soil-fields tech-palm-fields">
          {palmFeedSizes.map((size) => (
            <div key={size.key}>
              <label htmlFor={`${id}-${size.key}`} className="tech-product-editor-label">{`${size.label} palms`}</label>
              <Input id={`${id}-${size.key}`} className="tech-visit-control" type="text" inputMode="numeric" disabled={locked} value={sizes.palmSizes?.[size.key] ?? ''} onChange={(e) => onSizes({ palmSizes: { ...sizes.palmSizes, [size.key]: digits(e.target.value, 3) } })} />
            </div>
          ))}
        </div>
      )}
    </>
  );
}

function SprayFields({ row, locked, onPick }) {
  const strengths = strengthsOf(row);
  return (
    <>
      {strengths.length > 0 && (
        <SlideRow role="group" aria-label="Strength">
          {strengths.map(([label, rate]) => <Chip key={label} label={label} pressed={perGallonOf(row) === rate} disabled={locked} onClick={() => onPick({ mixRate: rate })} />)}
        </SlideRow>
      )}
      <GallonsPicker quiet row={row} ask="Gallons sprayed" options={PEST_GALLON_CHOICES} locked={locked} onChange={onPick} />
    </>
  );
}

function TreeShrubLine({ row, sizes, locked, notice, how, onRow }) {
  const id = useId();
  const dose = doseOf(row, sizes);
  const area = row.needsArea ? { areaValue: String(sizes.bedSqft || '') } : {};
  // Gallons picked are gallons sprayed, so they put the spray on the visit; a strength alone does not.
  const pick = (patch) => {
    const next = { ...row, ...patch };
    onRow(row.productId, { ...patch, active: row.active || !!gallonsOf(next), amountTyped: false, ...(doseOf(next, sizes) || { totalAmount: '' }) });
  };
  const tap = () => onRow(row.productId, row.active ? { active: false } : { active: true, ...area, ...(!row.amountTyped && dose) });
  return (
    <LawnProductLine row={row} state={row.active ? 'on' : 'waiting'} detail={detailOf(row, dose)} locked={locked} onTap={tap}>
      {(editing) => (
        <>
          {rateOf(row) && <p className="tech-visit-muted">{rateOf(row)}</p>}
          {sprayed(row) && <SprayFields row={row} locked={locked} onPick={pick} />}
          {row.active && (editing || !(dose || sprayed(row))) && <AmountEntry id={id} row={row} locked={locked} oneUnit onChange={({ totalAmount }) => onRow(row.productId, { totalAmount, amountTyped: true })} />}
          {row.active && notice}
          {row.added && how}
        </>
      )}
    </LawnProductLine>
  );
}

/** `sizes`: `{ bedSqft, palmSizes }`. A new size moves every amount that came from the old one, never one the technician typed. */
export default function TreeShrubProductLines({ rows, sizes, bedEstimated, locked, notice, how, onRow, onSizes }) {
  const resize = (patch) => {
    const next = { ...sizes, ...patch };
    onSizes(patch);
    for (const row of rows) {
      if (row.active && !row.amountTyped && !sprayed(row)) {
        onRow(row.productId, { ...(doseOf(row, next) || {}), ...(row.needsArea ? { areaValue: String(next.bedSqft || '') } : {}) });
      }
    }
  };
  return (
    <>
      <SizeFields rows={rows} sizes={sizes} bedEstimated={bedEstimated} locked={locked} onSizes={resize} />
      <div className="tech-visit-tile-grid tech-visit-tile-grid--1 tech-product-lines tech-pest-lines">
        {rows.map((row) => <TreeShrubLine key={row.productId} row={row} sizes={sizes} locked={locked} notice={notice(row)} how={how(row)} onRow={onRow} />)}
      </div>
    </>
  );
}
