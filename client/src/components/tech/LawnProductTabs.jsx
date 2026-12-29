// client/src/components/tech/LawnProductTabs.jsx
//
// The lawn sheet's products (owner 2026-12-28): Herbicide, Fungicide, Insecticide, Fertilizer. Each tab is a list with pictures (owner
// 2026-12-29): this month's, what is in stock, then what is out, folded. A tap on a row saves the product, a second takes it off, and it
// stays when the tab changes: its amount is on its row and its tab counts it. Under the list, only what the tab's own
// products ask: the gallons each tank sprayed, the amount of what was spread, and how one the plan did not bring went down. Every rule and
// number is the sheet's (FastCompleteLawnSheet.jsx); this file draws them.
import React, { useId, useState } from 'react';
import { Checkbox, Tab, TabList, TabPanel, Tabs, cn } from '../ui';
import { AmountEntry, MethodSection, ProductTileButton } from './FastCompleteParts';
import GallonsPicker from './GallonsPicker';
import { QuickOrderButton, QuickOrderNotice, useQuickOrders } from './QuickOrder';
import { fieldName } from '../../lib/field-names';
import { hasAmount } from '../../lib/fast-complete-products';
import { PRODUCT_TABS, isByHand, isExact, productSections, productsForTab, stockState, surfactantBoxNote, tabOf, takesSurfactant, tankKeyOf } from '../../lib/lawn-product-tabs';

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
    <div className={cn('tech-product-row', on && 'tech-product-row--on', stock === 'out' && 'tech-product-row--out')}>
      <ProductTileButton
        row={{ productId: product.id, name }} added={on} disabled={locked} ariaProps={{ 'aria-pressed': on }} onClick={onTap} pictureSize={56}
        detail={<>{on && <span className="tech-product-row-amount">{entry.detail}</span>} {said && <span className="tech-product-row-stock">{said}</span>}</>}
      />
      <QuickOrderButton productId={product.id} name={name} quick={quick} />
      {on && surfactant.id && takesSurfactant(product) && (
        <label className="tech-product-row-box">
          <Checkbox checked={surfactant.on} disabled={locked} onChange={onSurfactant} aria-label={`Surfactant with ${name}`} />
          <span>Surfactant{surfactantBoxNote(product) && <small>{surfactantBoxNote(product)}</small>}</span>
        </label>
      )}
    </div>
  );
}

function ProductRows({ title, products, draw }) {
  if (!products.length) return null;
  return (
    <section aria-label={title}>
      <h4 className="tech-product-list-title">{title}</h4>
      <div className="tech-product-list">{products.map((product) => draw(product))}</div>
    </section>
  );
}

// What is out, folded to one line. One that is on the visit stays in sight.
function OutOfStock({ products, isOn, draw }) {
  const [open, setOpen] = useState(false);
  if (!products.length) return null;
  const shown = open ? products : products.filter(isOn);
  return (
    <div className="tech-product-list tech-product-list--out">
      <button type="button" className="u-focus-ring tech-product-fold" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>Out of stock</span>
        <span className="u-nums">{products.length} <span aria-hidden="true" className="tech-product-fold-mark">›</span></span>
      </button>
      {shown.map((product) => draw(product, true))}
    </div>
  );
}

// The gallons of one tank: what its first product shows, and a pick lands on every product in it. `names`: said when there are more tanks.
function TankGallons({ tank, names, locked, onGallons }) {
  const first = tank.find(({ row }) => !isExact(row)) || tank[0];
  return (
    <GallonsPicker
      row={{ sprayedGallons: first.gallons, gallonsOther: first.row.gallonsOther }}
      ask={names ? `Gallons sprayed: ${names}` : 'Gallons sprayed'}
      most={first.most} locked={locked} onChange={(patch) => tank.forEach((entry) => onGallons(entry, patch))}
    />
  );
}

// One product's exact amount at its rate, with how it went down when that is asked (`how`: its choices).
function HandAmount({ entry, how, locked, onAmount, onChange }) {
  const id = useId();
  const { row, shown, rate } = entry;
  return (
    <div role="group" aria-label={`Amount of ${row.name}`} className="tech-hand-amount">
      <p className="tech-product-editor-label">{fieldName(row.name)}</p>
      {rate && <p className="tech-visit-muted">{rate}</p>}
      <AmountEntry id={id} row={shown} locked={locked} oneUnit onChange={(patch) => onAmount(entry, patch)} />
      {how && <MethodSection row={row} methods={how} locked={locked} onChange={(patch) => onChange(entry, patch)} layout="select" />}
    </div>
  );
}

// What the products of the open tab ask. `boxed`, the surfactant the boxes add, goes by the gallons of its tank: one line, and it asks nothing.
function TabAsks({ entries, boxed, locked, onGallons, onAmount, onChange }) {
  const sprayed = entries.filter((entry) => entry.byGallons);
  const tanks = [...new Set(sprayed.map(({ row }) => tankKeyOf(row)))].map((key) => sprayed.filter(({ row }) => tankKeyOf(row) === key));
  const namesOf = (tank) => (tank.length > 1 ? tank.filter((entry) => entry !== boxed) : tank).map(({ row }) => fieldName(row.name)).join(', ');
  const byHand = [...tanks.filter((tank) => tank.some(({ row }) => isByHand(row))).flat(), ...entries.filter((entry) => !entry.byGallons)];
  const howOf = (entry) => (entry === boxed ? null : entry.how);
  const inTank = entries.includes(boxed) && !byHand.includes(boxed) && hasAmount(boxed.shown);
  return (
    <>
      {tanks.map((tank) => <TankGallons key={tankKeyOf(tank[0].row)} tank={tank} names={tanks.length > 1 && namesOf(tank)} locked={locked} onGallons={onGallons} />)}
      {inTank && <p className="tech-tank-surfactant">Surfactant <strong>{boxed.detail}</strong></p>}
      {byHand.map((entry) => <HandAmount key={entry.row.productId} entry={entry} how={howOf(entry)} locked={locked} onAmount={onAmount} onChange={onChange} />)}
      {entries.filter((entry) => howOf(entry) && !byHand.includes(entry)).map((entry) => (
        <MethodSection key={entry.row.productId} label={fieldName(entry.row.name)} row={entry.row} methods={entry.how} locked={locked} onChange={(patch) => onChange(entry, patch)} layout="select" />
      ))}
    </>
  );
}

/**
 * `entries`: the rows on the visit, `{ row, shown, detail, rate, byGallons, gallons, most, how }`. `surfactant`: the product the boxes add, or null.
 * `notesOf(row)`: what must stay in sight while a product is on the visit, whichever tab is open.
 * `onToggle(product)`, `onSurfactant()`, `onGallons(entry, patch)`, `onAmount(entry, patch)`, `onChange(entry, patch)`.
 */
export default function LawnProductTabs({ request, catalog, monthIds, entries, surfactant, notesOf, locked, onToggle, onSurfactant, onGallons, onAmount, onChange }) {
  const [tab, setTab] = useState(PRODUCT_TABS[0]);
  // The boxes' surfactant, while a product on the visit has its box. One that no box shows has a row, to take it off by.
  const boxed = entries.some(({ row }) => takesSurfactant(row)) && entries.find(({ row }) => sameId(row.productId, surfactant?.id));
  const own = entries.filter((entry) => entry !== boxed);
  const inTab = (list, name) => list.filter(({ row }) => tabOf(row.product || row) === name);
  const products = productsForTab(tab, { catalog, monthIds, onIds: own.map(({ row }) => row.productId) });
  const quick = useQuickOrders(request, products.map((product) => product.id));
  const sections = productSections(products, monthIds);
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
          <ProductRows title="This month" products={sections.month} draw={draw} />
          <ProductRows title="In stock" products={sections.inStock} draw={draw} />
          <ProductRows title="Not counted" products={sections.uncounted} draw={draw} />
          <OutOfStock products={sections.out} isOn={(product) => !!entryFor(product)} draw={draw} />
          <TabAsks entries={inTab(entries, tab)} boxed={boxed} locked={locked} onGallons={onGallons} onAmount={onAmount} onChange={onChange} />
        </TabPanel>
      </Tabs>
      {entries.flatMap(({ row }) => notesOf(row).map((note) => <p key={`${row.productId}:${note}`} className="tech-visit-muted" role="status">{noteText(row, note)}</p>))}
      <QuickOrderNotice quick={quick} />
    </>
  );
}
