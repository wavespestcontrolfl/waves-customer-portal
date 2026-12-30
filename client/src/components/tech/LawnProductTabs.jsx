// client/src/components/tech/LawnProductTabs.jsx
//
// The lawn sheet's products (owner 2026-12-30): sections A to Z that slide, each a list with pictures and small photos of what a product
// treats. On a phone each heading's products are cards in a row that slides (the stylesheet alone does it). This month's come first, then what is in stock (weed killers by the kind of weed), then what is not, folded. A tap on a row saves
// the product, a second takes it off, and it stays when the section changes: its amount is on its row and its section counts it. Under the
// list, only what the section's own products ask: the square feet treated, the gallons each tank sprayed, the amount of what was spread, and
// how one the plan did not bring went down. Every rule and number is the sheet's (FastCompleteLawnSheet.jsx); this file draws them.
import React, { useId, useState } from 'react';
import { Checkbox, Tab, TabList, TabPanel, Tabs, cn } from '../ui';
import { AmountEntry, MethodSection, ProductTileButton } from './FastCompleteParts';
import GallonsPicker from './GallonsPicker';
import LawnTargetPhotos from './LawnTargetPhotos';
import { QuickOrderButton, QuickOrderNotice, useQuickOrders } from './QuickOrder';
import ValueRow from './ValueRow';
import { fieldName } from '../../lib/field-names';
import { hasAmount } from '../../lib/fast-complete-products';
import { PRODUCT_TABS, isByHand, isExact, notInStock, productSections, productsForTab, stockState, surfactantBoxNote, tabOf, takesSurfactant, tankKeyOf } from '../../lib/lawn-product-tabs';

const STOCK = { low: 'Low stock', out: 'Out of stock' };
const sameId = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
// A note says which product it is about, once.
const noteText = ({ name }, note) => ([name, fieldName(name)].some((said) => note.toLowerCase().startsWith(said.toLowerCase())) ? note : `${fieldName(name)}: ${note}`);

function ProductRow({ product, entry, underOut = false, surfactant, locked, quick, onTap, onSurfactant }) {
  const stock = stockState(product);
  const name = fieldName(product.name);
  const on = !!entry;
  const said = STOCK[underOut ? '' : stock];
  return (
    <div className={cn('tech-product-row', on && 'tech-product-row--on', notInStock(product) && 'tech-product-row--out')}>
      <ProductTileButton
        row={{ productId: product.id, name }} added={on} disabled={locked} ariaProps={{ 'aria-pressed': on }} onClick={onTap} pictureSize={56}
        detail={<>{on && <span className="tech-product-row-amount">{entry.detail}</span>} {said && <span className="tech-product-row-stock">{said}</span>}</>}
      />
      {stock === 'out' && <QuickOrderButton productId={product.id} name={name} quick={quick} />}
      <LawnTargetPhotos name={name} targets={product.treats} />
      {on && surfactant.id && takesSurfactant(product) && (
        <>
          <label className="tech-product-row-box tech-product-card-box">
            <Checkbox checked={surfactant.on} disabled={locked} onChange={onSurfactant} aria-label={`Surfactant with ${name}`} />
            <span>Surfactant</span>
          </label>
          {surfactantBoxNote(product) && <p className="tech-product-row-note">{surfactantBoxNote(product)}</p>}
        </>
      )}
    </div>
  );
}

function ProductRows({ title, products, draw }) {
  return (
    <section aria-label={title}>
      <h4 className="tech-product-list-title">{title}</h4>
      <div className="tech-product-list">{products.map((product) => draw(product))}</div>
    </section>
  );
}

// What is not in stock, folded to one line. One that is on the visit stays in sight.
function NotInStock({ products, isOn, draw }) {
  const [open, setOpen] = useState(false);
  if (!products.length) return null;
  const shown = open ? products : products.filter(isOn);
  return (
    <div className="tech-product-list tech-product-list--out">
      <button type="button" className="u-focus-ring tech-product-fold" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>Not in stock</span>
        <span className="u-nums">{products.length} <span aria-hidden="true" className="tech-product-fold-mark">›</span></span>
      </button>
      {shown.length > 0 && <div className="tech-product-list-rows">{shown.map((product) => draw(product, true))}</div>}
    </div>
  );
}

// More than the whole lawn is a typing slip, and every amount follows it.
function SqftTreated({ label = 'Sq ft treated', value, lawnSqft, locked, onChange }) {
  return (
    <>
      <ValueRow label={label} min="1" disabled={locked} value={value} onChange={(e) => onChange(e.target.value)} />
      {lawnSqft > 0 && Number(value) > lawnSqft && <p className="tech-visit-warning" role="status">The lawn is {lawnSqft.toLocaleString('en-US')} sq ft.</p>}
    </>
  );
}

// What one tank asks: the square feet it went on, unless the section goes by the whole lawn's (`byLawn`), and its gallons. It shows its first
// product's, and an answer lands on every product in it. `names`: said when there are more tanks.
function TankAsks({ tank, names, byLawn, lawnSqft, locked, onArea, onGallons }) {
  const first = tank.find(({ row }) => !isExact(row)) || tank[0];
  const ask = (words) => (names ? `${words}: ${names}` : words);
  return (
    <>
      {!byLawn && first.sqft !== null && <SqftTreated label={ask('Sq ft treated')} value={first.sqft} lawnSqft={lawnSqft} locked={locked} onChange={(text) => tank.forEach((entry) => onArea(entry, text))} />}
      <GallonsPicker
        row={{ sprayedGallons: first.gallons, gallonsOther: first.row.gallonsOther }}
        ask={ask('Gallons sprayed')} most={first.most} locked={locked} onChange={(patch) => tank.forEach((entry) => onGallons(entry, patch))}
      />
    </>
  );
}

// One product's exact amount at its rate, with the square feet when no tank asks them (`area`), and how it went down when that is asked (`how`: its choices).
function HandAmount({ entry, how, area, locked, onAmount, onChange }) {
  const id = useId();
  const { row, shown, rate } = entry;
  return (
    <div role="group" aria-label={`Amount of ${row.name}`} className="tech-hand-amount">
      <p className="tech-product-editor-label">{fieldName(row.name)}</p>
      {rate && <p className="tech-visit-muted">{rate}</p>}
      {area}
      <AmountEntry id={id} row={shown} locked={locked} oneUnit onChange={(patch) => onAmount(entry, patch)} />
      {how && <MethodSection row={row} methods={how} locked={locked} onChange={(patch) => onChange(entry, patch)} layout="select" />}
    </div>
  );
}

// What the products of the open section ask (`isHere`). A tank it shares with another section is one question, for every product in it.
// `boxed`, the surfactant the boxes add, goes by the gallons of its tank: one line, and it asks nothing.
function TabAsks({ entries: all, isHere, boxed, byLawn, lawnSqft, locked, onArea, onGallons, onAmount, onChange }) {
  const entries = all.filter(isHere);
  const keys = [...new Set(entries.filter((entry) => entry.byGallons).map(({ row }) => tankKeyOf(row)))];
  const tanks = keys.map((key) => all.filter((entry) => entry.byGallons && tankKeyOf(entry.row) === key));
  const namesOf = (tank) => (tank.length > 1 ? tank.filter((entry) => entry !== boxed) : tank).map(({ row }) => fieldName(row.name)).join(', ');
  const byHand = [...tanks.filter((tank) => tank.some(({ row }) => isByHand(row))).flat(), ...entries.filter((entry) => !entry.byGallons)];
  const howOf = (entry) => (entry === boxed ? null : entry.how);
  const inTank = entries.includes(boxed) && !byHand.includes(boxed) && hasAmount(boxed.shown);
  const areaOf = (entry) => (byLawn || entry.byGallons || entry.sqft === null ? null : <SqftTreated value={entry.sqft} lawnSqft={lawnSqft} locked={locked} onChange={(text) => onArea(entry, text)} />);
  return (
    <>
      {tanks.map((tank) => <TankAsks key={tankKeyOf(tank[0].row)} tank={tank} names={tanks.length > 1 && namesOf(tank)} byLawn={byLawn} lawnSqft={lawnSqft} locked={locked} onArea={onArea} onGallons={onGallons} />)}
      {inTank && <p className="tech-tank-surfactant">Surfactant <strong>{boxed.detail}</strong></p>}
      {byHand.map((entry) => <HandAmount key={entry.row.productId} entry={entry} how={howOf(entry)} area={areaOf(entry)} locked={locked} onAmount={onAmount} onChange={onChange} />)}
      {entries.filter((entry) => howOf(entry) && !byHand.includes(entry)).map((entry) => (
        <MethodSection key={entry.row.productId} label={fieldName(entry.row.name)} row={entry.row} methods={entry.how} locked={locked} onChange={(patch) => onChange(entry, patch)} layout="select" />
      ))}
    </>
  );
}

/**
 * `entries`: the rows on the visit, `{ row, shown, detail, rate, byGallons, gallons, most, sqft, how }`. `surfactant`: the product the boxes add, or null.
 * `heldIds`: what this lawn is held from, or for mapped take-all areas only. `lawnSize`: the lawn's own square feet, asked with the fertilizers only.
 * `notesOf(row)`: what must stay in sight while a product is on the visit, whichever tab is open.
 * `onToggle(product)`, `onSurfactant()`, `onArea(entry, text)`, `onGallons(entry, patch)`, `onAmount(entry, patch)`, `onChange(entry, patch)`.
 */
export default function LawnProductTabs({ request, catalog, monthIds, heldIds, entries, surfactant, lawnSqft, lawnSize, notesOf, locked, onToggle, onSurfactant, onArea, onGallons, onAmount, onChange }) {
  const [tab, setTab] = useState('Herbicide');
  // The boxes' surfactant, while a product on the visit has its box. One that no box shows has a row, to take it off by.
  const boxed = entries.some(({ row }) => takesSurfactant(row)) && entries.find(({ row }) => sameId(row.productId, surfactant?.id));
  const own = entries.filter((entry) => entry !== boxed);
  const inTab = (list, name) => list.filter(({ row }) => tabOf(row.product || row) === name);
  const products = productsForTab(tab, { catalog, monthIds, heldIds, onIds: own.map(({ row }) => row.productId) });
  const quick = useQuickOrders(request, products.filter((product) => stockState(product) === 'out').map((product) => product.id));
  const sections = productSections(tab, products, monthIds);
  const entryFor = (product) => own.find(({ row }) => sameId(row.productId, product.id));
  const draw = (product, underOut) => (
    <ProductRow
      key={product.id} product={product} entry={entryFor(product)} underOut={underOut} locked={locked} quick={quick} onTap={() => onToggle(product)}
      surfactant={{ id: surfactant?.id, on: !!boxed }} onSurfactant={onSurfactant}
    />
  );
  return (
    <>
      <Tabs value={tab} onValueChange={setTab} className="tech-product-tabs">
        <TabList aria-label="Products">
          {PRODUCT_TABS.map((name) => <Tab key={name} value={name}>{name}{inTab(own, name).length > 0 && <span className="u-nums tech-product-tab-count"> {inTab(own, name).length}</span>}</Tab>)}
        </TabList>
        <TabPanel key={tab} value={tab}>
          {tab === 'Fertilizer' && lawnSize}
          {sections.lists.map(([title, list]) => <ProductRows key={title} title={title} products={list} draw={draw} />)}
          <NotInStock products={sections.out} isOn={(product) => !!entryFor(product)} draw={draw} />
          <TabAsks entries={entries} isHere={({ row }) => tabOf(row.product || row) === tab} boxed={boxed} byLawn={tab === 'Fertilizer'} lawnSqft={lawnSqft} locked={locked} onArea={onArea} onGallons={onGallons} onAmount={onAmount} onChange={onChange} />
        </TabPanel>
      </Tabs>
      {entries.flatMap(({ row }) => notesOf(row).map((note) => <p key={`${row.productId}:${note}`} className="tech-visit-muted" role="status">{noteText(row, note)}</p>))}
      <QuickOrderNotice quick={quick} />
    </>
  );
}
