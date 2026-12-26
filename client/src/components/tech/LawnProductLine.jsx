// client/src/components/tech/LawnProductLine.jsx
//
// One product on a lawn visit or a lawn re-service (owner 2026-12-26): a tap takes it off or puts it back, and what goes with it stands
// under it with nothing to open.
import React, { useId } from 'react';
import { Input } from '../ui';
import { ProductTileButton } from './FastCompleteParts';

/** `state`: 'on', 'off' (taken off, crossed out) or 'waiting' (offered, not used yet). */
export default function LawnProductLine({ row, state, detail, locked, onTap, children }) {
  const off = state === 'off';
  return (
    <div role="group" aria-label={row.name} className="tech-product-line">
      <ProductTileButton
        row={row} detail={off ? 'Not used' : detail} off={off} added={state === 'on'} disabled={locked}
        ariaProps={{ 'aria-pressed': state === 'on', 'aria-label': state === 'on' ? undefined : `${row.name} — not used` }}
        onClick={onTap}
      />
      {!off && children && <div className="tech-product-line-editor">{children}</div>}
    </div>
  );
}

/** The square feet every whole-lawn amount comes from. A change is for this visit only. */
export function LawnSizeField({ value, locked, onChange }) {
  const id = useId();
  return (
    <div className="tech-home-feet">
      <label htmlFor={id} className="tech-product-editor-label">Lawn (sq ft)</label>
      <Input id={id} className="tech-visit-control" type="number" inputMode="numeric" min="100" disabled={locked} value={value} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}
