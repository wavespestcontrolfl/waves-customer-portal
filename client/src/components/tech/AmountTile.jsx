// client/src/components/tech/AmountTile.jsx
//
// A product's line on the pest and lawn sheets (owner 2026-12-26): a tap on the product takes it off or puts it back, a tap on its
// amount opens the box that changes it.
import React, { useEffect, useRef, useState } from 'react';
import { Button } from '../ui';
import { ProductTileButton } from './FastCompleteParts';

const AMOUNT_BOX = '.tech-product-amount-input, input[aria-label="Gallons sprayed"]';

/** `editing`: the amount was tapped. `groupRef` goes on the line, so the tap lands in its amount box. */
export function useAmountTap() {
  const groupRef = useRef(null);
  const [taps, setTaps] = useState(0);
  useEffect(() => {
    if (taps) groupRef.current?.querySelector(AMOUNT_BOX)?.focus();
  }, [taps]);
  return { groupRef, editing: taps > 0, tap: () => setTaps((n) => n + 1), shut: () => setTaps(0) };
}

/** `onAmount`: absent on a line whose amount is not entered here. */
export default function AmountTile({ onAmount, ...tile }) {
  return (
    <div className="tech-amount-tile">
      <ProductTileButton {...tile} />
      {onAmount && <Button type="button" variant="ghost" className="tech-visit-action tech-amount-tap" aria-label="Change amount" disabled={tile.disabled} onClick={onAmount} />}
    </div>
  );
}
