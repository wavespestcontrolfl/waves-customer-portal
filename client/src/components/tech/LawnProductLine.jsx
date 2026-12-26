// client/src/components/tech/LawnProductLine.jsx
//
// One product on a lawn visit or a lawn re-service (owner 2026-12-26): a tap takes it off or puts it back, and what goes with it stands
// under it with nothing to open.
import React, { useId } from 'react';
import { Input } from '../ui';
import AmountTile, { useAmountTap } from './AmountTile';

/**
 * `state`: 'on', 'off' (taken off, crossed out) or 'waiting' (offered, not used yet). `children` may be a function of whether the amount
 * was tapped; `onAmountTap`: what that tap does besides.
 */
export default function LawnProductLine({ row, state, detail, locked, onTap, onAmountTap, children }) {
  const off = state === 'off';
  const { groupRef, editing, tap, shut } = useAmountTap();
  return (
    <div ref={groupRef} role="group" aria-label={row.name} className="tech-product-line">
      <AmountTile
        row={row} detail={off ? 'Not used' : detail} off={off} added={state === 'on'} disabled={locked}
        ariaProps={{ 'aria-pressed': state === 'on', 'aria-label': state === 'on' ? undefined : `${row.name} — not used` }}
        onClick={() => { shut(); onTap?.(); }}
        onAmount={state === 'on' ? () => { onAmountTap?.(); tap(); } : undefined}
      />
      {!off && children && <div className="tech-product-line-editor">{typeof children === 'function' ? children(editing) : children}</div>}
    </div>
  );
}

/** The square feet every whole-lawn amount comes from: the property's (`wholeLawn`) until one is typed. A change is for this visit only. */
export function LawnSizeField({ value, wholeLawn, locked, onChange }) {
  const id = useId();
  return (
    <div className="tech-home-feet">
      <label htmlFor={id} className="tech-product-editor-label">Lawn (sq ft)</label>
      <Input id={id} className="tech-visit-control" type="number" inputMode="numeric" min="100" disabled={locked} value={value || String(wholeLawn || '')} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}
