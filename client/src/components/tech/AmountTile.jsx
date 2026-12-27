// client/src/components/tech/AmountTile.jsx
//
// A product's line on the pest and lawn sheets (owner 2026-12-26): a tap on the product takes it off or puts it back, a tap on its
// amount opens the box that changes it. On a phone the products slide in one row (ProductSlides): the first tap opens one under the
// row, amount box and all, and a tap on the open one takes it off.
import React, { useEffect, useRef, useState } from 'react';
import { Button } from '../ui';
import { ProductTileButton } from './FastCompleteParts';
import { onlyPlanned, useSlide } from './ProductList';

const AMOUNT_BOX = '.tech-product-amount-input, input[aria-label="Gallons sprayed"]';

/**
 * `open`: the line shows its fields. `editing`: so does its amount box. `groupRef` goes on the line, so a tap on the amount lands in
 * that box.
 */
export function useAmountTap(productId) {
  const slide = useSlide(productId);
  const groupRef = useRef(null);
  const [taps, setTaps] = useState(0);
  useEffect(() => {
    if (taps) groupRef.current?.querySelector(AMOUNT_BOX)?.focus();
  }, [taps]);
  return { groupRef, open: !slide || slide.open, editing: slide ? slide.open : taps > 0, tap: () => setTaps((n) => n + 1), shut: () => setTaps(0) };
}

/** `onAmount`: absent on a line whose amount is not entered here. */
export default function AmountTile({ productId, onAmount, ...tile }) {
  const slide = useSlide(productId);
  const tileRef = useRef(null);
  const open = !!slide?.open;
  useEffect(() => { if (open) tileRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }); }, [open]);
  if (slide) {
    const press = () => {
      if (!tile.added || open) tile.onClick();
      slide.setOpen(!tile.added || !open);
    };
    return <ProductTileButton {...tile} tileRef={tileRef} added={false} editing={open} planned={tile.added && onlyPlanned(tile.row)} ariaProps={{ 'aria-expanded': open, 'aria-label': tile.ariaProps['aria-label'] }} onClick={press} />;
  }
  return (
    <div className="tech-amount-tile">
      <ProductTileButton {...tile} />
      {onAmount && <Button type="button" variant="ghost" className="tech-visit-action tech-amount-tap" aria-label="Change amount" disabled={tile.disabled} onClick={onAmount} />}
    </div>
  );
}
