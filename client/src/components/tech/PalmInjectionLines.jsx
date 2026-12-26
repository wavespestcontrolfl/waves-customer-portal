// client/src/components/tech/PalmInjectionLines.jsx
//
// The products on a palm injection visit (owner 2026-12-26, as on the tree & shrub sheet): how many palms of each size, or the trunk's
// width where the label goes by it, and the amount follows. A tap on the product records it, a second takes it off.
import React, { useId } from 'react';
import { amountText, hasAmount } from '../../lib/fast-complete-products';
import { eachPalmOf, mixWaterTsp, PALM_SIZES, palmDoseOf, palmInjectionOf, palmsOf } from '../../lib/palm-injection';
import { Input } from '../ui';
import { AmountEntry, Chip } from './FastCompleteParts';
import LawnProductLine from './LawnProductLine';
import SlideRow from './SlideRow';

const PRESSURES = [['light', 'Light'], ['heavy', 'Heavy']];

function NumberField({ label, under, after, value, places, locked, onChange }) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="tech-product-editor-label">{label}{under && <span className="tech-visit-muted tech-palm-size">{under}</span>}</label>
      <Input id={id} className="tech-visit-control" type="text" inputMode="numeric" disabled={locked} value={value || ''} onChange={(e) => onChange(e.target.value.replace(/\D/g, '').slice(0, places))} />
      {after && <span className="tech-visit-muted tech-palm-size">{after}</span>}
    </div>
  );
}

function SizeCounts({ row, sizes, measure, locked, onPick }) {
  return (
    <>
      <p className="tech-product-editor-label">{measure}</p>
      <div role="group" aria-label="Palms injected" className="tech-soil-fields tech-palm-fields">
        {PALM_SIZES.map(([size, label]) => (
          <NumberField key={size} label={`${label} palms`} under={sizes[size].is} after={`${sizes[size].text} each`} value={row.palms?.[size]} places={3} locked={locked} onChange={(count) => onPick({ palms: { ...row.palms, [size]: count } })} />
        ))}
      </div>
    </>
  );
}

function TrunkCounts({ row, pressures, locked, onPick }) {
  const each = eachPalmOf(row);
  return (
    <>
      {pressures && (
        <SlideRow role="group" aria-label="Infestation">
          {PRESSURES.map(([value, label]) => <Chip key={value} label={label} pressed={(row.pressure || 'light') === value} disabled={locked} onClick={() => onPick({ pressure: value })} />)}
        </SlideRow>
      )}
      <div role="group" aria-label="Palms injected" className="tech-soil-fields">
        <NumberField label="Palms" value={row.palms?.all} places={3} locked={locked} onChange={(all) => onPick({ palms: { all } })} />
        <NumberField label="Trunk, inches across" value={row.trunkInches} places={2} locked={locked} onChange={(trunkInches) => onPick({ trunkInches })} />
      </div>
      {each && <p className="tech-visit-muted">{`${each} fl oz each`}</p>}
    </>
  );
}

function detailOf(row) {
  const shown = row.active && hasAmount(row) ? row : { ...row, ...palmDoseOf(row) };
  if (!hasAmount(shown)) return palmsOf(row) ? 'How wide is the trunk?' : 'How many palms?';
  const water = mixWaterTsp(shown);
  const palms = palmsOf(row);
  const amount = `${amountText(shown.totalAmount, shown.amountUnit)}${water ? ` in ${water} tsp water` : ''}`;
  return palms ? `${palms} ${palms === 1 ? 'palm' : 'palms'} · ${amount}` : amount;
}

function PalmInjectionLine({ row, locked, onRow }) {
  const id = useId();
  const injection = palmInjectionOf(row);
  const pick = (patch) => {
    const next = { ...row, ...patch };
    onRow(row.productId, { ...patch, amountTyped: false, ...(palmDoseOf(next) || { totalAmount: '' }) });
  };
  const tap = () => onRow(row.productId, row.active ? { active: false } : { active: true, ...(!row.amountTyped && palmDoseOf(row)) });
  const waiting = row.planned ? 'waiting' : 'off';
  const Counts = injection?.sizes ? SizeCounts : TrunkCounts;
  return (
    <LawnProductLine row={row} state={row.active ? 'on' : waiting} detail={detailOf(row)} locked={locked} onTap={tap}>
      {(editing) => (
        <>
          {injection && <Counts row={row} {...injection} locked={locked} onPick={pick} />}
          {row.active && editing && <AmountEntry id={id} row={row} locked={locked} oneUnit onChange={({ totalAmount }) => onRow(row.productId, { totalAmount, amountTyped: true })} />}
        </>
      )}
    </LawnProductLine>
  );
}

export default function PalmInjectionLines({ rows, soldPalms, locked, onRow, editorFor }) {
  return (
    <>
      {soldPalms > 0 && <p className="tech-visit-muted">{`${soldPalms} ${soldPalms === 1 ? 'palm' : 'palms'} on the estimate`}</p>}
      <div className="tech-visit-tile-grid tech-visit-tile-grid--1 tech-product-lines tech-pest-lines">
        {rows.map((row) => (row.added
          ? <React.Fragment key={row.productId}>{editorFor(row)}</React.Fragment>
          : <PalmInjectionLine key={row.productId} row={row} locked={locked} onRow={onRow} />))}
      </div>
    </>
  );
}
