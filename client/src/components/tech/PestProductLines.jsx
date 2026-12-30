// client/src/components/tech/PestProductLines.jsx
//
// The products on a general pest visit, a pest re-service and the visits of protocol-sheet-rows.js (owner 2026-12-26): a tap on the product takes it off or puts it back, and
// each spray shows its rate and its gallons, with nothing to open. On a phone the products are cards that slide, and the pest sheet's stand
// in tabs with the rest of what is on the shelf (owner 2026-12-30).
import React, { useEffect, useId, useRef, useState } from 'react';
import { houseMixKey } from '../../lib/fast-complete-dosage';
import { hasAmount } from '../../lib/fast-complete-products';
import { isChemicalAreaAddOnKey } from '../../lib/areaAddOns';
import { typedPatch } from '../../lib/fast-complete-voice-plan';
import { fieldName } from '../../lib/field-names';
import { PEST_TABS, boxedSurfactant, isOut, openingTab, pestCards, rowTab, stockWords, surfactantText } from '../../lib/pest-product-tabs';
import { crosscheckWarning, eachGallon, gallonChoicesOf, gallonsPatches, levelPatches, pestAmountText, pestTankOf, rateText, sharesGallons, tapPatches, unitName, visitFeet } from '../../lib/pest-sheet-rows';
import { needsLabel } from '../../lib/spray-gallons';
import AmountTile, { useAmountTap } from './AmountTile';
import { ProductWarning } from '../ProductWarnings';
import { ProductNote, ProductSlides, SlideName, useSlides } from './ProductList';
import { QuickOrderButton, QuickOrderNotice, useQuickOrders } from './QuickOrder';
import useIsMobile from '../../hooks/useIsMobile';
import { Checkbox, Tab, TabList, TabPanel, Tabs } from '../ui';
import { AmountEntry, Chip } from './FastCompleteParts';
import GallonsPicker from './GallonsPicker';
import SlideRow from './SlideRow';

const ON = { active: true, waiting: false };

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

// The products whose gallons this line asks, by name.
const askedNames = (rows, row) => (row.sharedTank ? rows.filter((item) => item.sharedTank && (item.active || item.waiting)) : [row]).map((item) => fieldName(item.name)).join(', ');

// What the surfactant box put in the Crosscheck tank. Its amount can be corrected with the tank's (`open`).
function SurfactantAmount({ row, open, locked, onRow }) {
  const id = useId();
  const text = surfactantText(row);
  if (row.active && (open || row.amountTyped)) {
    return (
      <div role="group" aria-label={`Amount of ${row.name}`}>
        <p className="tech-product-editor-label">Surfactant</p>
        <AmountEntry id={id} row={row} locked={locked} oneUnit onChange={({ totalAmount }) => onRow(row.productId, { ...typedPatch(row, totalAmount), ...ON })} />
      </div>
    );
  }
  return text ? <p className="tech-tank-surfactant">Surfactant <strong>{text}</strong></p> : null;
}

// The exact amount of a spray, once it is asked for or was typed.
function SprayAmount({ row, open, locked, onChange }) {
  const id = useId();
  if (!open && !row.amountTyped) return null;
  return <AmountEntry id={id} row={row} locked={locked} oneUnit onChange={({ totalAmount }) => onChange(typedPatch(row, totalAmount))} />;
}

// A spray: its rate and its gallons. On a phone the question names the product, and Other opens its exact amount.
function SprayLine({ row, rows, each, editing, locked, onChange, onScale }) {
  const phone = useSlides();
  const amount = <SprayAmount row={row} open={phone ? row.gallonsOther : editing} locked={locked} onChange={onChange} />;
  if (sharesGallons(rows, row)) {
    return <><p className="tech-visit-muted">{phone && `${fieldName(row.name)}: `}{rateText(row, each)}</p>{amount}</>;
  }
  const line = [!row.levels?.includes(each.amount) && rateText(row, each), row.sizeText].filter(Boolean).join(' · ');
  const asked = phone ? { ask: `Gallons sprayed: ${askedNames(rows, row)}`, hint: line } : { ask: 'Gallons sprayed' };
  return (
    <>
      {!phone && line && <p className="tech-visit-muted">{line}</p>}
      {row.levels && <LevelPicker row={row} rows={rows} each={each} locked={locked} onScale={onScale} />}
      <GallonsPicker
        row={row} {...asked} options={gallonChoicesOf(rows, row)} planned={row.plannedGallons || null} showPlan locked={locked}
        onChange={(patch) => onScale(gallonsPatches(rows, row, each, patch))}
      />
      {amount}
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

const NOT_USED = { off: true, added: false };

// What must stay in sight of a product, whichever tab is open.
function LineWarnings({ row, method, each, warning }) {
  return (
    <>
      {!each && needsLabel(row, method) && <ProductNote name={row.name} warning>Check the label for the amount.</ProductNote>}
      {warning && <ProductWarning><ProductNote name={row.name} warning>{warning}</ProductNote></ProductWarning>}
    </>
  );
}

// `card`: what a phone's card has besides its amount, `{ said, extras, onTap, under }`. `under`: what the line asks after its own.
function PestProductLine({ row, rows, method, waits, locked, warning, how, card = {}, onRow, onScale, ...amount }) {
  const each = eachGallon(row, method);
  const shown = row.active || waits;
  const change = (patch) => onRow(row.productId, { ...patch, ...ON });
  const { groupRef, editing, tap, shut } = useAmountTap();
  const measured = shown && !isChemicalAreaAddOnKey(row.lane);
  return (
    <div ref={groupRef} role="group" aria-label={row.name} className="tech-product-line">
      <AmountTile
        productId={row.productId} row={row} detail={lineDetail(rows, row, shown)} {...(shown ? { added: row.active } : NOT_USED)} disabled={locked} said={card.said}
        ariaProps={{ 'aria-pressed': row.active, 'aria-label': shown ? undefined : `${row.name} — not used` }}
        onClick={card.onTap || (() => { shut(); onScale(tapPatches(rows, row)); })}
        onAmount={measured ? tap : undefined}
      >
        {card.extras}
      </AmountTile>
      {/* An area add-on's total follows its area and rate (AreaAddOnAmounts), so its line has no amount of its own. */}
      {measured && (
        <div className="tech-product-line-editor">
          {!each && <SlideName name={row.name} />}
          {!each && row.rateNote && <p className="tech-visit-muted">{row.rateNote}</p>}
          {each ? <SprayLine row={row} rows={rows} each={each} editing={editing} locked={locked} onChange={change} onScale={onScale} /> : <OneAmount row={row} locked={locked} onChange={change} {...amount} />}
          {card.under}
          {how}
        </div>
      )}
      {measured && <LineWarnings row={row} method={method} each={each} warning={warning} />}
    </div>
  );
}

// The phone's tabs of cards. A product the technician adds opens its own tab and comes into view.
function PestTabs({ rows, catalog, picks, request, editingId, materials, locked, onAdd, onRow, onScale, line, warningsOf }) {
  const [{ tab, showId }, show] = useState(() => ({ tab: openingTab(rows), showId: null }));
  useEffect(() => {
    const added = rows.find((row) => row.added && row.productId === editingId);
    if (added) show({ tab: rowTab(added), showId: added.productId });
  }, [editingId]);
  const boxed = boxedSurfactant(rows);
  const { planned, more } = pestCards({ rows, catalog, tab, picks });
  const quick = useQuickOrders(request, [...planned, ...more].filter(isOut).map((row) => row.productId));
  const counted = tab === PEST_TABS[0] ? materials : null;
  const pickedIn = (name) => rows.filter((row) => row.active && row !== boxed && rowTab(row) === name).length;
  const cardOf = (row) => {
    const mixed = boxed && row.active && houseMixKey(row.name) === 'crosscheck';
    return {
      said: stockWords(row),
      onTap: row.offered ? () => onAdd(row.product) : null,
      extras: (
        <>
          {isOut(row) && <QuickOrderButton productId={row.productId} name={fieldName(row.name)} quick={quick} />}
          {mixed && <label className="tech-product-card-box"><Checkbox checked={!!boxed.active} disabled={locked} onChange={() => onScale(tapPatches(rows, boxed))} /><span>Surfactant</span></label>}
        </>
      ),
      under: mixed ? <SurfactantAmount row={boxed} open={row.gallonsOther} locked={locked} onRow={onRow} /> : null,
    };
  };
  const draw = (row) => line(row, cardOf(row));
  return (
    <>
      <Tabs value={tab} onValueChange={(name) => show({ tab: name, showId: null })} className="tech-product-tabs">
        <TabList aria-label="Products">
          {PEST_TABS.map((name) => <Tab key={name} value={name}>{name}{pickedIn(name) > 0 && <span className="u-nums tech-product-tab-count"> {pickedIn(name)}</span>}</Tab>)}
        </TabList>
        <TabPanel key={tab} value={tab}>
          <ProductSlides rows={[...planned, ...(counted?.rows || []), ...more]} showId={showId}>
            {planned.map(draw)}
            {counted?.lines(locked)}
            {more.map(draw)}
          </ProductSlides>
        </TabPanel>
      </Tabs>
      {rows.filter((row) => row.active && row !== boxed && rowTab(row) !== tab).map(warningsOf)}
      <QuickOrderNotice quick={quick} />
    </>
  );
}

/** `methodOf(row)`: how it goes down. `how(row)`: the picker for that on a product the technician added. `doseOf(row)`: a suggested amount.
 *  `materials`: what the visit counts that is no product on its report (VisitMaterials `tiles`), last in the same row.
 *  `browse`: `{ catalog, picks, request, onAdd }`, the products a phone's tabs offer besides the visit's own (`picks` first); none on a sheet without tabs. */
export default function PestProductLines({ rows, dosageCtx, editingId, methodOf, how, doseOf, materials = null, browse = null, ...rest }) {
  const phone = useIsMobile();
  const over = dosageCtx.blankStart ? null : crosscheckWarning(rows, visitFeet(dosageCtx));
  const overOf = (row) => (houseMixKey(row.name) === 'crosscheck' ? over : null);
  const line = (row, card) => (
    <PestProductLine
      key={row.productId} row={row} rows={rows} method={methodOf(row)} justAdded={!phone && row.added && row.productId === editingId} waits={dosageCtx.blankStart && !!row.waiting && !row.active}
      suggestedDose={doseLeft(row, doseOf(row))} warning={overOf(row)} how={row.added ? how(row) : null} card={card} {...rest}
    />
  );
  if (phone && browse) {
    const warningsOf = (row) => <LineWarnings key={row.productId} row={row} method={methodOf(row)} each={eachGallon(row, methodOf(row))} warning={overOf(row)} />;
    return <PestTabs rows={rows} editingId={editingId} materials={materials} locked={rest.locked} onRow={rest.onRow} onScale={rest.onScale} line={line} warningsOf={warningsOf} {...browse} />;
  }
  return (
    <ProductSlides rows={materials ? [...rows, ...materials.rows] : rows}>
      {rows.map((row) => line(row))}
      {materials?.lines(rest.locked)}
    </ProductSlides>
  );
}
