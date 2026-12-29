// client/src/components/tech/PestProductLines.jsx
//
// The products on a general pest visit, a pest re-service and the visits of protocol-sheet-rows.js (owner 2026-12-26): a tap on the product takes it off or puts it back, and
// each spray shows its rate and its gallons, with nothing to open. On a phone they slide (ProductSlides).
import React, { useEffect, useId, useRef, useState } from 'react';
import { houseMixKey, pestTankPatches } from '../../lib/fast-complete-dosage';
import { hasAmount } from '../../lib/fast-complete-products';
import { isChemicalAreaAddOnKey } from '../../lib/areaAddOns';
import { typedPatch } from '../../lib/fast-complete-voice-plan';
import { gallonsOf } from '../../lib/lawn-weed-gallons';
import { feetEstimated, pestHomeSize, pickedFeetByStop, shownFeetByStop } from '../../lib/pest-tanks';
import { crosscheckWarning, eachGallon, gallonChoicesOf, gallonsPatches, levelPatches, pestAmountText, pestTankOf, rateText, sharesGallons, tapPatches, unitName, visitFeet } from '../../lib/pest-sheet-rows';
import { needsLabel } from '../../lib/spray-gallons';
import AmountTile, { useAmountTap } from './AmountTile';
import { ProductWarning } from '../ProductWarnings';
import { ProductNote, ProductSlides } from './ProductList';
import { AmountEntry, Chip } from './FastCompleteParts';
import GallonsPicker from './GallonsPicker';
import SlideRow from './SlideRow';
import ValueRow from './ValueRow';

const ON = { active: true, waiting: false };

/** The feet the planned gallons come from. A home with none on file is asked for them instead (HomeFeetChoice). */
function HomeFeetField({ rows, dosageCtx, locked, onScale }) {
  const { visitId, dosageHints } = dosageCtx;
  const [text, setText] = useState(() => String(visitFeet(dosageCtx) || ''));
  const estimated = feetEstimated(dosageHints) && Number(text) === pestHomeSize(dosageHints).feet && !pickedFeetByStop.has(visitId);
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
  return <ValueRow label={`Feet around home${estimated ? ' (estimate)' : ''}`} min="20" max="2000" disabled={locked} value={text} onChange={(e) => change(e.target.value)} />;
}

const showsHomeFeet = (ctx, rows) => (ctx.houseMix || rows.some((row) => row.homeSized)) && !ctx.blankStart && ctx.propertySizedAutofill && pestHomeSize(ctx.dosageHints).known;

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

// How strong the tank is mixed: each button says what goes in a gallon (owner 2026-12-28).
function LevelPicker({ row, rows, each, locked, onScale }) {
  const id = useId();
  return (
    <div role="group" aria-labelledby={id} className="tech-spot-area">
      <p id={id} className="tech-product-editor-label tech-weed-ask">Mix per gallon</p>
      <SlideRow>
        {row.levels.map((amount, level) => (
          <Chip key={amount} label={`${amount} ${unitName(row, each.unit)}`} pressed={each.amount === amount} disabled={locked} onClick={() => onScale(levelPatches(rows, row, level))} />
        ))}
      </SlideRow>
    </div>
  );
}

// A spray: its rate and its gallons.
function SprayLine({ row, rows, each, editing, locked, onChange, onScale }) {
  const id = useId();
  const pick = (patch) => onScale(gallonsPatches(rows, row, each, patch));
  const onButton = !sharesGallons(rows, row) && row.levels?.includes(each.amount);
  const line = [!onButton && rateText(row, each), !sharesGallons(rows, row) && row.sizeText].filter(Boolean).join(' · ');
  return (
    <>
      {line && <p className="tech-visit-muted">{line}</p>}
      {!sharesGallons(rows, row) && (
        <>
          {row.levels && <LevelPicker row={row} rows={rows} each={each} locked={locked} onScale={onScale} />}
          <GallonsPicker row={row} ask="Gallons sprayed" options={gallonChoicesOf(rows, row)} planned={row.plannedGallons || null} showPlan locked={locked} onChange={pick} />
        </>
      )}
      {(editing || row.amountTyped) && <AmountEntry id={id} row={row} locked={locked} oneUnit onChange={({ totalAmount }) => onChange(typedPatch(row, totalAmount))} />}
    </>
  );
}

// A suggested amount, until it is the one entered.
const doseLeft = (row, dose) => (dose && Number(row.totalAmount) === Number(dose.amount) && row.amountUnit === dose.unit ? null : dose);

const sharedLabel = (row) => (row.sharedTank ? 'Same tank' : 'With Crosscheck');

function lineDetail(rows, row, shown) {
  if (!shown) return 'Not used';
  return !hasAmount(row) && sharesGallons(rows, row) ? sharedLabel(row) : pestAmountText(row);
}

function PestProductLine({ row, rows, method, waits, locked, warning, how, onRow, onScale, ...amount }) {
  const each = eachGallon(row, method);
  const shown = row.active || waits;
  const change = (patch) => onRow(row.productId, { ...patch, ...ON });
  const { groupRef, open, editing, tap, shut } = useAmountTap(row.productId);
  const measured = shown && !isChemicalAreaAddOnKey(row.lane);
  return (
    <div ref={groupRef} role="group" aria-label={row.name} className="tech-product-line">
      <AmountTile
        productId={row.productId} row={row} detail={lineDetail(rows, row, shown)} off={!shown} added={row.active} disabled={locked}
        ariaProps={{ 'aria-pressed': row.active, 'aria-label': shown ? undefined : `${row.name} — not used` }}
        onClick={() => { shut(); onScale(tapPatches(rows, row)); }}
        onAmount={measured ? tap : undefined}
      />
      {/* An area add-on's total follows its area and rate (AreaAddOnAmounts), so its line has no amount of its own. */}
      {measured && open && (
        <div className="tech-product-line-editor">
          {!each && row.rateNote && <p className="tech-visit-muted">{row.rateNote}</p>}
          {each ? <SprayLine row={row} rows={rows} each={each} editing={editing} locked={locked} onChange={change} onScale={onScale} /> : <OneAmount row={row} locked={locked} onChange={change} {...amount} />}
          {how}
        </div>
      )}
      {measured && !each && needsLabel(row, method) && <ProductNote name={row.name} warning>Check the label for the amount.</ProductNote>}
      {measured && warning && <ProductWarning><ProductNote name={row.name} warning>{warning}</ProductNote></ProductWarning>}
    </div>
  );
}

/** `methodOf(row)`: how it goes down. `how(row)`: the picker for that on a product the technician added. `doseOf(row)`: a suggested amount.
 *  `materials`: what the visit counts that is no product on its report (VisitMaterials `tiles`), last in the same row. */
export default function PestProductLines({ rows, dosageCtx, editingId, methodOf, how, doseOf, materials = null, ...rest }) {
  const over = dosageCtx.blankStart ? null : crosscheckWarning(rows, visitFeet(dosageCtx));
  return (
    <>
      {showsHomeFeet(dosageCtx, rows) && <HomeFeetField rows={rows} dosageCtx={dosageCtx} locked={rest.locked} onScale={rest.onScale} />}
      <ProductSlides rows={materials ? [...rows, ...materials.rows] : rows}>
        {rows.map((row) => (
          <PestProductLine
            key={row.productId} row={row} rows={rows} method={methodOf(row)} justAdded={row.added && row.productId === editingId} waits={dosageCtx.blankStart && !!row.waiting && !row.active}
            suggestedDose={doseLeft(row, doseOf(row))} warning={houseMixKey(row.name) === 'crosscheck' ? over : null} how={row.added ? how(row) : null} {...rest}
          />
        ))}
        {materials?.lines(rest.locked)}
      </ProductSlides>
    </>
  );
}
