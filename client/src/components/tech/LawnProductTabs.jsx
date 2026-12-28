// client/src/components/tech/LawnProductTabs.jsx
//
// The lawn sheet's products (owner 2026-12-28): Herbicide, Fungicide, Insecticide, Fertilizer. A tap on a card saves the product and
// stays when the tab changes. Under the cards, the gallons each tank sprayed and the pounds of what was spread; then everything on the
// visit with its amount. Every rule and number is the sheet's (FastCompleteLawnSheet.jsx); this file draws them.
import React, { useId, useState } from 'react';
import { Button, Checkbox, Tab, TabList, TabPanel, Tabs, cn } from '../ui';
import { AmountEntry, ProductTileButton } from './FastCompleteParts';
import GallonsPicker from './GallonsPicker';
import { QuickOrderButton, QuickOrderNotice, useQuickOrders } from './QuickOrder';
import { fieldName } from '../../lib/field-names';
import { PRODUCT_TABS, productsForTab, stockState, tabOf, tankKeyOf, takesSurfactant } from '../../lib/lawn-product-tabs';

const STOCK = { low: 'Low stock', out: 'Out of stock' };

function ProductCard({ product, on, withSurfactant, surfactantOn, locked, quick, onTap, onSurfactant }) {
  const stock = stockState(product);
  const name = fieldName(product.name);
  return (
    <div className={cn('tech-product-card', on && 'tech-product-card--on', stock === 'out' && 'tech-product-card--out')}>
      <ProductTileButton row={{ productId: product.id, name }} detail={stock && <span className="tech-product-card-stock">{STOCK[stock]}</span>} added={on} disabled={locked} ariaProps={{ 'aria-pressed': on }} onClick={onTap} />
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

// The gallons of one tank: what its first product shows, and a pick lands on every product in it.
function TankGallons({ tank, named, locked, onGallons }) {
  const [first] = tank;
  return (
    <GallonsPicker
      row={{ sprayedGallons: first.gallons, gallonsOther: first.row.gallonsOther }}
      ask={named ? `Gallons sprayed: ${tank.map(({ row }) => fieldName(row.name)).join(', ')}` : 'Gallons sprayed'}
      most={first.most} locked={locked} onChange={(patch) => tank.forEach((entry) => onGallons(entry, patch))}
    />
  );
}

function HandAmount({ entry, locked, onAmount }) {
  const id = useId();
  const { row, shown, rate } = entry;
  return (
    <div role="group" aria-label={`Amount of ${row.name}`} className="tech-hand-amount">
      <p className="tech-product-editor-label">{fieldName(row.name)}</p>
      {rate && <p className="tech-visit-muted">{rate}</p>}
      <AmountEntry id={id} row={shown} locked={locked} oneUnit onChange={(patch) => onAmount(entry, patch)} />
    </div>
  );
}

/**
 * `entries`: the rows on the visit, `{ row, shown, rate, byGallons, gallons, most }`. `surfactant`: the product the boxes add, or null.
 * `onToggle(product)`, `onSurfactant(product)`, `onGallons(entry, patch)`, `onAmount(entry, patch)`.
 */
export default function LawnProductTabs({ request, catalog, monthIds, entries, surfactant, locked, onToggle, onSurfactant, onGallons, onAmount }) {
  const [tab, setTab] = useState(PRODUCT_TABS[0]);
  const onIds = entries.map(({ row }) => row.productId);
  const isOn = (id) => onIds.some((other) => String(other).toLowerCase() === String(id).toLowerCase());
  const products = productsForTab(tab, { catalog, monthIds, onIds });
  const quick = useQuickOrders(request, products.map((product) => product.id));
  const mine = entries.filter(({ row }) => tabOf(row.product || row) === tab);
  const sprayed = mine.filter((entry) => entry.byGallons);
  const tanks = [...new Set(sprayed.map(({ row }) => tankKeyOf(row)))].map((key) => [key, sprayed.filter(({ row }) => tankKeyOf(row) === key)]);
  return (
    <>
      <Tabs value={tab} onValueChange={setTab} className="tech-product-tabs">
        <TabList aria-label="Products">{PRODUCT_TABS.map((name) => <Tab key={name} value={name}>{name}</Tab>)}</TabList>
        <TabPanel key={tab} value={tab}>
          <div className="u-scroll-strip tech-product-cards">
            {products.map((product) => (
              <ProductCard
                key={product.id} product={product} on={isOn(product.id)} locked={locked} quick={quick} onTap={() => onToggle(product)}
                withSurfactant={!!surfactant && takesSurfactant(product)} surfactantOn={!!surfactant && isOn(surfactant.id)} onSurfactant={() => onSurfactant(product)}
              />
            ))}
          </div>
          {tanks.map(([key, tank]) => <TankGallons key={key} tank={tank} named={tanks.length > 1} locked={locked} onGallons={onGallons} />)}
          {mine.filter((entry) => !entry.byGallons).map((entry) => <HandAmount key={entry.row.productId} entry={entry} locked={locked} onAmount={onAmount} />)}
        </TabPanel>
      </Tabs>
      <QuickOrderNotice quick={quick} />
    </>
  );
}

/** Everything on the visit: its name and amount, what must stay in sight under it, and with a tap `details(row)`. */
export function VisitProducts({ entries, locked, notesOf, details, onRemove }) {
  const titleId = useId();
  const [openId, setOpenId] = useState(null);
  if (!entries.length) return null;
  return (
    <div role="group" aria-labelledby={titleId} className="tech-on-visit">
      <h4 id={titleId} className="tech-visit-section-title">On this visit</h4>
      {entries.map(({ row, detail }) => {
        const open = openId === row.productId;
        return (
          <div key={row.productId} role="group" aria-label={row.name} className="tech-on-visit-line">
            <Button type="button" variant="ghost" className="tech-visit-action tech-on-visit-button" aria-expanded={open} disabled={locked} onClick={() => setOpenId(open ? null : row.productId)}>
              <span>{fieldName(row.name)}</span><span className="tech-on-visit-amount">{detail}</span>
            </Button>
            {notesOf(row).map((note) => <p key={note} className="tech-visit-muted" role="status">{note}</p>)}
            {open && (
              <div className="tech-on-visit-details">
                {details(row)}
                <Button type="button" variant="ghost" className="tech-visit-action" disabled={locked} onClick={() => onRemove(row)}>Didn’t use</Button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
