// client/src/components/tech/LawnProductLine.jsx
//
// One product on a lawn visit or a lawn re-service (owner 2026-12-26): a tap takes it off or puts it back, and what goes with it stands
// under it with nothing to open.
import React, { useId } from 'react';
import { Input } from '../ui';
import AmountTile, { useAmountTap } from './AmountTile';
import { ProductNote } from './ProductList';
import { ProductWarning } from '../ProductWarnings';

/**
 * `state`: 'on', 'off' (taken off, crossed out) or 'waiting' (offered, not used yet). `children` may be a function of whether the amount
 * was tapped; `onAmountTap`: what that tap does besides. `notes` and `warning` (a label limit): what must stay in sight, open or not.
 */
export default function LawnProductLine({ row, state, detail, locked, onTap, onAmountTap, notes = [], warning = null, children }) {
  const off = state === 'off';
  const { groupRef, open, editing, tap, shut } = useAmountTap(row.productId);
  return (
    <div ref={groupRef} role="group" aria-label={row.name} className="tech-product-line">
      <AmountTile
        productId={row.productId} row={row} detail={off ? 'Not used' : detail} off={off} added={state === 'on'} disabled={locked}
        ariaProps={{ 'aria-pressed': state === 'on', 'aria-label': state === 'on' ? undefined : `${row.name} — not used` }}
        onClick={() => { shut(); onTap?.(); }}
        onAmount={state === 'on' ? () => { onAmountTap?.(); tap(); } : undefined}
      />
      {!off && open && children && <div className="tech-product-line-editor">{typeof children === 'function' ? children(editing) : children}</div>}
      {!off && notes.map((note) => <ProductNote key={note} name={row.name}>{note}</ProductNote>)}
      {warning && <ProductWarning><ProductNote name={row.name} warning>{warning}</ProductNote></ProductWarning>}
    </div>
  );
}

/** The square feet every whole-lawn amount comes from: the property's (`wholeLawn`, `estimated` when no one measured it) until one is typed. A change is for this visit only. */
export function LawnSizeField({ value, wholeLawn, estimated, locked, onChange }) {
  const id = useId();
  return (
    <div className="tech-home-feet">
      <label htmlFor={id} className="tech-product-editor-label">{estimated && !value ? 'Lawn sq ft (estimate)' : 'Lawn (sq ft)'}</label>
      <Input id={id} className="tech-visit-control" type="number" inputMode="numeric" min="100" disabled={locked} value={value || String(wholeLawn || '')} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}
