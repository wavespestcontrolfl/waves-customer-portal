// client/src/components/tech/LawnProductTabs.jsx
//
// The lawn sheet's products (owner 2026-12-30): sections A to Z that slide, each a list with pictures and small photos of what a product
// treats. On a phone each heading's products are cards in a row that slides (the stylesheet alone does it). This month's come first, then what is in stock (weed killers by the kind of weed), then what is not, folded. A tap on a row saves
// the product, a second takes it off, and it stays when the section changes: its amount is on its row and its section counts it. Under the
// list, only what the section's own products ask: the square feet treated, the gallons each tank sprayed and each product's amount (any one
// works out the others), and how one the plan did not bring went down. Every rule and number is the sheet's (FastCompleteLawnSheet.jsx); this file draws them.
import React, { useId, useState } from 'react';
import { FieldSwitch } from './FieldSwitch';
import { Tab, TabList, TabPanel, Tabs, cn } from '../ui';
import { AmountEntry, MethodSection, ProductTileButton } from './FastCompleteParts';
import GallonsPicker from './GallonsPicker';
import LawnTargetPhotos from './LawnTargetPhotos';
import { QuickOrderButton, QuickOrderNotice, useQuickOrders } from './QuickOrder';
import ValueRow from './ValueRow';
import { fieldName } from '../../lib/field-names';
import { hasAmount } from '../../lib/fast-complete-products';
import { PRODUCT_TABS, notInStock, productSections, productsForTab, stockState, surfactantBoxNote, tabOf, takesMounds, takesSurfactant, tankKeyOf } from '../../lib/lawn-product-tabs';

const STOCK = { low: 'Low stock', out: 'Out of stock' };
const sameId = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
// A note says which product it is about, once.
const noteText = ({ name }, note) => ([name, fieldName(name)].some((said) => note.toLowerCase().startsWith(said.toLowerCase())) ? note : `${fieldName(name)}: ${note}`);

// `stop`: why the product stays off this lawn, once it is on the visit. A warning: the tap still works.
function ProductRow({ product, entry, stop, underOut = false, surfactant, locked, quick, onTap, onSurfactant }) {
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
          <div className="tech-product-row-box tech-product-card-box">
            <FieldSwitch checked={surfactant.on} disabled={locked} onChange={() => onSurfactant()} aria-label={`Surfactant with ${name}`} />
            <span>Surfactant</span>
          </div>
          {surfactantBoxNote(product) && <p className="tech-product-row-note">{surfactantBoxNote(product)}</p>}
        </>
      )}
      {on && stop && <p className="tech-product-row-note tech-product-row-stop" role="status">{stop}</p>}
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

// More than the whole lawn is a slip somewhere, and every amount follows it. Worked-out feet stand in the empty box, to type over.
export function SqftTreated({ label = 'Sq ft treated', place = 'lawn is', sqft: { value, about, over }, lawnSqft, locked, onChange }) {
  return (
    <>
      <ValueRow label={label} min="1" disabled={locked} value={value} placeholder={about} onChange={(e) => onChange(e.target.value)} />
      {over && <p className="tech-visit-warning" role="status">The {place} {lawnSqft.toLocaleString('en-US')} sq ft.</p>}
    </>
  );
}

// It went down at another strength than its rate: what was put down and the size are entered apart, and neither works out the other.
export const OwnMix = ({ label, name = label, checked, locked, onChange }) => (
  <div className="field-switch-row tech-tank-mix"><span className="field-switch-words">{label}</span><FieldSwitch aria-label={name} checked={checked} disabled={locked} onChange={onChange} /></div>
);

// One product's amount on one line. One that shares no tank has its rate and its own square feet too. The rate also shows when the amount is
// more than the whole lawn takes: it is then what the lawn got.
export function Amount({ entry, label, lawnSqft, locked, onArea, onAmount, onOwnMix }) {
  const id = useId();
  const { row, rate, byGallons, sqft } = entry;
  // Worked-out grams read as they do on the card; the record keeps the whole number.
  const shown = entry.shown.amountUnit === 'g' && !row.typedAmount && hasAmount(entry.shown) ? { ...entry.shown, totalAmount: Number(Number(entry.shown.totalAmount).toPrecision(3)) } : entry.shown;
  return (
    <div role="group" aria-label={`Amount of ${row.name}`} className="tech-hand-amount">
      <AmountEntry id={id} label={label || fieldName(row.name)} row={shown} locked={locked} oneUnit onChange={(patch) => onAmount(entry, patch)} />
      {(!byGallons || sqft?.over) && rate && <p className="tech-visit-muted">{rate}</p>}
      {!byGallons && sqft && <SqftTreated sqft={sqft} lawnSqft={lawnSqft} locked={locked} onChange={(text) => onArea(entry, text)} />}
      {!tankKeyOf(row) && sqft && entry.strong && <OwnMix label="Different rate" name={`Different rate: ${fieldName(row.name)}`} checked={row.tankEntry === 'mix'} locked={locked} onChange={() => onOwnMix(entry, !row.ownMix)} />}
    </div>
  );
}

// What one tank asks: the square feet, the gallons or an amount, whichever the technician knows. An answer is every product's in it.
// `names`: said when there are more tanks. `boxed`, the surfactant the boxes add, goes by the gallons: one line, unless the mix is its own.
function TankAsks({ tank, names, boxed, lawnSqft, locked, onArea, onGallons, onAmount, onOwnMix }) {
  const [first] = tank;
  const ownMix = first.row.tankEntry === 'mix';
  const quiet = tank.includes(boxed) && !ownMix && tank.length > 1;
  const ask = (words) => (names ? `${words}: ${names}` : words);
  return (
    <>
      {first.sqft && <SqftTreated label={ask('Sq ft treated')} sqft={first.sqft} lawnSqft={lawnSqft} locked={locked} onChange={(text) => tank.forEach((entry) => onArea(entry, text))} />}
      <GallonsPicker
        row={{ sprayedGallons: first.gallons, gallonsOther: first.row.gallonsOther }}
        ask={ask('Gallons sprayed')} most={first.most} locked={locked} onChange={(patch) => tank.forEach((entry) => onGallons(entry, patch))}
      />
      {tank.filter((entry) => !quiet || entry !== boxed).map((entry) => <Amount key={entry.row.productId} entry={entry} locked={locked} onAmount={onAmount} />)}
      {quiet && hasAmount(boxed.shown) && <p className="tech-tank-surfactant">Surfactant <strong>{boxed.detail}</strong></p>}
      <OwnMix label="Different mix" name={ask('Different mix')} checked={ownMix} locked={locked} onChange={() => onOwnMix(first, !ownMix)} />
    </>
  );
}

// What the products of the open section ask (`isHere`): first the fire ant mounds one drenched, or whether one went on grubs: both work out its amount. A tank it shares with another section is one question, for every product in it.
function TabAsks({ entries: all, isHere, boxed, onChange, onMounds, onGrubs, ...asks }) {
  const entries = all.filter(isHere);
  const keys = [...new Set(entries.filter((entry) => entry.byGallons).map(({ row }) => tankKeyOf(row)))];
  const tanks = keys.map((key) => all.filter((entry) => entry.byGallons && tankKeyOf(entry.row) === key));
  const namesOf = (tank) => (tank.length > 1 ? tank.filter((entry) => entry !== boxed) : tank).map(({ row }) => fieldName(row.name)).join(', ');
  return (
    <>
      {entries.filter(({ row }) => takesMounds(row)).map((entry) => (
        <ValueRow key={entry.row.productId} label="Fire ant mounds" min="1" disabled={asks.locked} value={entry.row.mounds ?? ''} onChange={(e) => onMounds(entry, e.target.value)} />
      ))}
      {entries.filter(({ row }) => row.plannedGrubRatePer1000).map((entry) => (
        <OwnMix key={entry.row.productId} label={`${fieldName(entry.row.name)} on grubs`} checked={!!entry.row.forGrubs} locked={asks.locked} onChange={() => onGrubs(entry)} />
      ))}
      {tanks.map((tank) => <TankAsks key={tankKeyOf(tank[0].row)} tank={tank} names={tanks.length > 1 && namesOf(tank)} boxed={boxed} {...asks} />)}
      {entries.filter((entry) => !entry.byGallons).map((entry) => <Amount key={entry.row.productId} entry={entry} {...asks} />)}
      {entries.filter((entry) => entry !== boxed && entry.how).map((entry) => (
        <MethodSection key={entry.row.productId} label={fieldName(entry.row.name)} row={entry.row} methods={entry.how} locked={asks.locked} onChange={(patch) => onChange(entry, patch)} layout="select" />
      ))}
    </>
  );
}

/**
 * `entries`: the rows on the visit, `{ row, shown, detail, rate, byGallons, gallons, most, sqft, how }` (`sqft`: sqftBox's answer, or null). `surfactant`: the product the boxes add, or null.
 * `heldIds`: what this lawn is held from, or for mapped take-all areas only. `lawnSize`: the lawn's own square feet, asked with the fertilizers only.
 * `notesOf(row)`: what must stay in sight while a product is on the visit, whichever tab is open.
 * `stopOf(product)`: why a product stays off this lawn, said on its own card (`ProductRow`).
 * `onOwnMix(entry, on)`, `onToggle(product)`, `onSurfactant()`, `onArea(entry, text)`, `onGallons(entry, patch)`, `onAmount(entry, patch)`, `onMounds(entry, text)`, `onGrubs(entry)`, `onChange(entry, patch)`.
 */
export default function LawnProductTabs({ request, catalog, monthIds, heldIds, entries, surfactant, lawnSqft, lawnSize, notesOf, stopOf, locked, onToggle, onSurfactant, onArea, onGallons, onAmount, onMounds, onGrubs, onOwnMix, onChange }) {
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
      key={product.id} product={product} entry={entryFor(product)} stop={stopOf(product)} underOut={underOut} locked={locked} quick={quick} onTap={() => onToggle(product)}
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
          <TabAsks entries={entries} isHere={({ row }) => tabOf(row.product || row) === tab} boxed={boxed} lawnSqft={lawnSqft} locked={locked} onArea={onArea} onGallons={onGallons} onAmount={onAmount} onMounds={onMounds} onGrubs={onGrubs} onOwnMix={onOwnMix} onChange={onChange} />
        </TabPanel>
      </Tabs>
      {entries.flatMap(({ row }) => notesOf(row).map((note) => <p key={`${row.productId}:${note}`} className="tech-visit-muted" role="status">{noteText(row, note)}</p>))}
      <QuickOrderNotice quick={quick} />
    </>
  );
}
