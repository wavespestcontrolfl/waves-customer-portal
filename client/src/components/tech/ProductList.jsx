// client/src/components/tech/ProductList.jsx
//
// The pest sheet's products (owner 2026-12-24): one line each, already filled in from the home's size. A tap highlights
// the line and opens its gallons (or amount) under it; "Didn't use" takes it off the visit. A tap on one taken off puts it back.
import React, { useId, useState } from 'react';
import { Button } from '../ui';
import { ProductTileButton } from './FastCompleteParts';
import { TankGallons, plannedAmountText, tankOf } from './FastCompleteProductSizing';

function LineEditor({ id, row, rows, locked, onScale, onRemove, children }) {
  const tank = tankOf(rows, row);
  return (
    <div id={id} role="group" aria-label={row.name} className="tech-product-line-editor">
      {tank ? <TankGallons tank={tank} rows={rows} locked={locked} onScale={onScale} /> : children}
      <Button type="button" variant="ghost" className="tech-visit-action" disabled={locked} onClick={onRemove}>Didn’t use</Button>
    </div>
  );
}

/** `renderAmount(row)`: the amount fields of a product not mixed in a tank. `renderAdded(row, id)`: an added product's own editor. */
export default function ProductList({ rows, locked, addedId, onAdded, onScale, onActive, renderAmount, renderAdded }) {
  const editorId = useId();
  const [openId, setOpenId] = useState(null);
  const isOpen = (row) => (row.added ? row.productId === addedId : row.active && row.productId === openId);
  const tap = (row) => {
    if (row.added) { onAdded(isOpen(row) ? null : row.productId); return; }
    if (!row.active) onActive(row, true);
    setOpenId(isOpen(row) ? null : row.productId);
  };
  return (
    <div className="tech-visit-tile-grid tech-visit-tile-grid--1 tech-product-lines">
      {rows.map((row) => (
        <React.Fragment key={row.productId}>
          <ProductTileButton
            row={row} detail={plannedAmountText(row)} off={!row.active} added={row.added} editing={isOpen(row)} disabled={locked}
            ariaProps={{ 'aria-expanded': isOpen(row), 'aria-controls': isOpen(row) ? editorId : undefined }} onClick={() => tap(row)}
          />
          {isOpen(row) && (row.added ? renderAdded(row, editorId) : (
            <LineEditor id={editorId} row={row} rows={rows} locked={locked} onScale={onScale} onRemove={() => { onActive(row, false); setOpenId(null); }}>
              {renderAmount(row)}
            </LineEditor>
          ))}
        </React.Fragment>
      ))}
    </div>
  );
}
