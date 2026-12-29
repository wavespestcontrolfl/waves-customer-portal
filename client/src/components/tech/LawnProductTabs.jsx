// client/src/components/tech/LawnProductTabs.jsx
//
// The lawn sheet's products (owner 2026-12-28): Herbicide, Fungicide, Insecticide, Fertilizer. A tap on a card saves the product, a second
// takes it off, and it stays when the tab changes: its amount is on its card and its tab counts it. Under the cards, only what the tab's own
// products ask: the gallons each tank sprayed, the amount of what was spread, and how one the plan did not bring went down. Every rule and
// number is the sheet's (FastCompleteLawnSheet.jsx); this file draws them.
import React, { useId, useState } from 'react';
import { Checkbox, Tab, TabList, TabPanel, Tabs, cn } from '../ui';
import { AmountEntry, MethodSection, ProductTileButton } from './FastCompleteParts';
import GallonsPicker from './GallonsPicker';
import { QuickOrderButton, QuickOrderNotice, useQuickOrders } from './QuickOrder';
import { fieldName } from '../../lib/field-names';
import { hasAmount } from '../../lib/fast-complete-products';
import { PRODUCT_TABS, isByHand, isExact, productsForTab, stockState, tabOf, tankKeyOf, takesSurfactant } from '../../lib/lawn-product-tabs';

const STOCK = { low: 'Low stock', out: 'Out of stock' };
const sameId = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
// A note says which product it is about, once.
const noteText = ({ name }, note) => ([name, fieldName(name)].some((said) => note.toLowerCase().startsWith(said.toLowerCase())) ? note : `${fieldName(name)}: ${note}`);

function ProductCard({ product, entry, withSurfactant, surfactantOn, locked, quick, onTap, onSurfactant }) {
  const stock = stockState(product);
  const name = fieldName(product.name);
  const on = !!entry;
  return (
    <div className={cn('tech-product-card', on && 'tech-product-card--on', stock === 'out' && 'tech-product-card--out')}>
      <ProductTileButton
        row={{ productId: product.id, name }} added={on} disabled={locked} ariaProps={{ 'aria-pressed': on }} onClick={onTap}
        detail={<>{on && <span className="tech-product-card-amount">{entry.detail}</span>} {stock && <span className="tech-product-card-stock">{STOCK[stock]}</span>}</>}
      />
      {withSurfactant && (
        <label className="tech-product-card-box">
          <Checkbox checked={on && surfactantOn} disabled={locked} onChange={onSurfactant} aria-label={`Surfactant with ${name}`} />
          <span>Surfactant</span>
        </label>
      )}
      <QuickOrderButton productId={product.id} name={name} quick={quick} />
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
 * `onToggle(product)`, `onSurfactant(product)`, `onGallons(entry, patch)`, `onAmount(entry, patch)`, `onChange(entry, patch)`.
 */
export default function LawnProductTabs({ request, catalog, monthIds, entries, surfactant, notesOf, locked, onToggle, onSurfactant, onGallons, onAmount, onChange }) {
  const [tab, setTab] = useState(PRODUCT_TABS[0]);
  // The boxes' surfactant, while a product on the visit has its box. One that no box shows has a card, to take it off by.
  const boxed = entries.some(({ row }) => takesSurfactant(row)) && entries.find(({ row }) => sameId(row.productId, surfactant?.id));
  const own = entries.filter((entry) => entry !== boxed);
  const inTab = (list, name) => list.filter(({ row }) => tabOf(row.product || row) === name);
  const products = productsForTab(tab, { catalog, monthIds, onIds: own.map(({ row }) => row.productId) });
  const quick = useQuickOrders(request, products.map((product) => product.id));
  return (
    <>
      <Tabs value={tab} onValueChange={setTab} className="tech-product-tabs">
        <TabList aria-label="Products">
          {PRODUCT_TABS.map((name) => <Tab key={name} value={name}>{name}{inTab(own, name).length > 0 && <span className="u-nums tech-product-tab-count"> {inTab(own, name).length}</span>}</Tab>)}
        </TabList>
        <TabPanel key={tab} value={tab}>
          <div className="u-scroll-strip tech-product-cards">
            {products.map((product) => (
              <ProductCard
                key={product.id} product={product} entry={own.find(({ row }) => sameId(row.productId, product.id))} locked={locked} quick={quick} onTap={() => onToggle(product)}
                withSurfactant={!!surfactant && takesSurfactant(product)} surfactantOn={!!boxed} onSurfactant={() => onSurfactant(product)}
              />
            ))}
          </div>
          <TabAsks entries={inTab(entries, tab)} boxed={boxed} locked={locked} onGallons={onGallons} onAmount={onAmount} onChange={onChange} />
        </TabPanel>
      </Tabs>
      {entries.flatMap(({ row }) => notesOf(row).map((note) => <p key={`${row.productId}:${note}`} className="tech-visit-muted" role="status">{noteText(row, note)}</p>))}
      <QuickOrderNotice quick={quick} />
    </>
  );
}
