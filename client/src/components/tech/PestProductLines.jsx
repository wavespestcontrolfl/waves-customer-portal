// client/src/components/tech/PestProductLines.jsx
//
// The products on a general pest visit and a pest re-service (owner 2026-12-26): a tap on the product takes it off or puts it back, and
// each spray shows its rate and its gallons, with nothing to open.
import React, { useEffect, useId, useRef, useState } from 'react';
import { Input } from '../ui';
import { houseMixKey, pestGallonsPatches, pestTankPatches } from '../../lib/fast-complete-dosage';
import { hasAmount } from '../../lib/fast-complete-products';
import { isChemicalAreaAddOnKey } from '../../lib/areaAddOns';
import { typedPatch } from '../../lib/fast-complete-voice-plan';
import { gallonsOf } from '../../lib/lawn-weed-gallons';
import { pestHomeSize, pickedFeetByStop, shownFeetByStop } from '../../lib/pest-tanks';
import { PEST_GALLON_CHOICES, crosscheckWarning, eachGallon, pestAmountText, pestTankOf, rateText, sharesGallons, tapPatches, visitFeet } from '../../lib/pest-sheet-rows';
import { gallonsPatch, needsLabel } from '../../lib/spray-gallons';
import AmountTile, { useAmountTap } from './AmountTile';
import { AmountEntry } from './FastCompleteParts';
import GallonsPicker from './GallonsPicker';

const ON = { active: true, waiting: false };

/** The feet the planned gallons come from. A home with none on file is asked for them instead (HomeFeetChoice). */
function HomeFeetField({ rows, dosageCtx, locked, onScale }) {
  const id = useId();
  const { visitId, dosageHints } = dosageCtx;
  const [text, setText] = useState(() => String(visitFeet(dosageCtx) || ''));
  const change = (value) => {
    setText(value);
    const feet = Number(value);
    if (!(feet >= 20 && feet <= 2000)) return;
    pickedFeetByStop.set(visitId, feet);
    shownFeetByStop.set(visitId, feet);
    const patches = pestTankPatches(rows, feet, dosageHints?.pestBand);
    // Gallons already tapped or an amount typed are what was sprayed: only the plan moves.
    for (const row of rows) if (row.amountTyped) delete patches[row.productId];
    for (const row of rows) if (patches[row.productId] && gallonsOf(row)) patches[row.productId] = { plannedGallons: patches[row.productId].plannedGallons };
    onScale(patches);
  };
  return (
    <div className="tech-home-feet">
      <label htmlFor={id} className="tech-product-editor-label">Feet around home</label>
      <Input id={id} className="tech-visit-control" type="number" inputMode="numeric" min="20" max="2000" disabled={locked} value={text} onChange={(e) => change(e.target.value)} />
    </div>
  );
}

const showsHomeFeet = (ctx) => !ctx.blankStart && ctx.propertySizedAutofill && pestHomeSize(ctx.dosageHints).known;

// A product not sprayed by the gallon: its amount, in its one unit.
function OneAmount({ row, justAdded, ...rest }) {
  const id = useId();
  const inputRef = useRef(null);
  // Only as the line lands on the sheet: typing must not move focus.
  useEffect(() => {
    if (justAdded && !hasAmount(row)) inputRef.current?.focus();
  }, []);
  return <AmountEntry id={id} inputRef={inputRef} row={row} oneUnit {...rest} />;
}

// A spray: its rate and its gallons.
function SprayLine({ row, rows, each, editing, locked, onChange, onScale }) {
  const id = useId();
  const pick = (patch) => {
    const mates = rows.filter((item) => item.sharedTank && item.sharedTank === row.sharedTank);
    if (mates.length > 1) return onScale(Object.fromEntries(mates.map((item) => [item.productId, { ...gallonsPatch(item, eachGallon(item, 'spot_treatment'), patch), ...ON }])));
    const tank = pestTankOf(rows, row);
    if (!tank) return onChange(gallonsPatch(row, each, patch));
    const patches = pestGallonsPatches(rows, tank, patch);
    // The first tap on a tank puts everything mixed in it on the visit.
    return onScale(row.active ? patches : Object.fromEntries(Object.entries(patches).map(([id, item]) => [id, { ...item, ...ON }])));
  };
  return (
    <>
      <p className="tech-visit-muted">{rateText(row, each)}</p>
      {!sharesGallons(rows, row) && !(row.sharedTank && rows.find((item) => item.sharedTank) !== row) && <GallonsPicker quiet row={row} ask="Gallons sprayed" options={PEST_GALLON_CHOICES} planned={row.plannedGallons || null} showPlan locked={locked} onChange={pick} />}
      {(editing || row.amountTyped) && <AmountEntry id={id} row={row} locked={locked} oneUnit onChange={({ totalAmount }) => onChange(typedPatch(row, totalAmount))} />}
    </>
  );
}

function lineDetail(rows, row, shown) {
  if (!shown) return 'Not used';
  if (row.sharedTank && !hasAmount(row) && rows.find((item) => item.sharedTank) !== row) return 'Same tank';
  return !hasAmount(row) && sharesGallons(rows, row) ? 'With Crosscheck' : pestAmountText(row);
}

function PestProductLine({ row, rows, method, waits, locked, warning, how, onRow, onScale, ...amount }) {
  const each = eachGallon(row, method);
  const shown = row.active || waits;
  const change = (patch) => onRow(row.productId, { ...patch, ...ON });
  const { groupRef, editing, tap, shut } = useAmountTap();
  const measured = shown && !isChemicalAreaAddOnKey(row.lane);
  return (
    <div ref={groupRef} role="group" aria-label={row.name} className="tech-product-line">
      <AmountTile
        row={row} detail={lineDetail(rows, row, shown)} off={!shown} added={row.active} disabled={locked}
        ariaProps={{ 'aria-pressed': row.active, 'aria-label': shown ? undefined : `${row.name} — not used` }}
        onClick={() => { shut(); onScale(tapPatches(rows, row)); }}
        onAmount={measured ? tap : undefined}
      />
      {/* An area add-on's total follows its area and rate (AreaAddOnAmounts), so its line has no amount of its own. */}
      {measured && (
        <div className="tech-product-line-editor">
          {!each && row.rateNote && <p className="tech-visit-muted">{row.rateNote}</p>}
          {each ? <SprayLine row={row} rows={rows} each={each} editing={editing} locked={locked} onChange={change} onScale={onScale} /> : <OneAmount row={row} locked={locked} onChange={change} {...amount} />}
          {!each && needsLabel(row, method) && <p className="tech-visit-warning">Check the label for the amount.</p>}
          {warning && <p className="tech-visit-warning" role="status">{warning}</p>}
          {how}
        </div>
      )}
    </div>
  );
}

/** `methodOf(row)`: how it goes down. `how(row)`: the picker for that on a product the technician added. `doseOf(row)`: a suggested amount. */
export default function PestProductLines({ rows, dosageCtx, editingId, methodOf, how, doseOf, ...rest }) {
  const over = dosageCtx.blankStart ? null : crosscheckWarning(rows, visitFeet(dosageCtx));
  return (
    <>
      {showsHomeFeet(dosageCtx) && rows.some((row) => pestTankOf(rows, row)) && <HomeFeetField rows={rows} dosageCtx={dosageCtx} locked={rest.locked} onScale={rest.onScale} />}
      <div className="tech-visit-tile-grid tech-visit-tile-grid--1 tech-product-lines tech-pest-lines">
        {rows.map((row) => (
          <PestProductLine
            key={row.productId} row={row} rows={rows} method={methodOf(row)} justAdded={row.added && row.productId === editingId} waits={dosageCtx.blankStart && !!row.waiting && !row.active}
            suggestedDose={doseOf(row)} warning={houseMixKey(row.name) === 'crosscheck' ? over : null} how={row.added ? how(row) : null} {...rest}
          />
        ))}
      </div>
    </>
  );
}
