// client/src/components/tech/AmountTile.jsx
//
// A product's line on the pest and lawn sheets (owner 2026-12-26): a tap on the product takes it off or puts it back, a tap on its
// amount opens the box that changes it. On a phone it is a card in a row that slides (ProductSlides), with its amount under the row.
import React, { useEffect, useRef, useState } from 'react';
import { Button } from '../ui';
import { ProductTileButton } from './FastCompleteParts';
import { cardLook, useSlides } from './ProductList';

const AMOUNT_BOX = '.tech-product-amount-input, input[aria-label="Gallons sprayed"]';

/**
 * `editing`: the line shows its amount box, which on a phone is always in sight. `groupRef` goes on the line, so a tap on the amount lands
 * in that box.
 */
export function useAmountTap() {
  const phone = useSlides();
  const groupRef = useRef(null);
  const [taps, setTaps] = useState(0);
  useEffect(() => {
    if (taps) groupRef.current?.querySelector(AMOUNT_BOX)?.focus();
  }, [taps]);
  return { groupRef, editing: phone || taps > 0, tap: () => setTaps((n) => n + 1), shut: () => setTaps(0) };
}

// A card is white with no words once its product is off, never crossed out. `said`: its stock, in words.
function ProductCard({ productId, detail, off, said, children, ...tile }) {
  return (
    <div className="tech-product-card" data-product={productId}>
      <ProductTileButton {...tile} {...cardLook(tile.row)} detail={<>{!off && <span>{detail}</span>} {said && <span className="tech-product-row-stock">{said}</span>}</>} />
      {children}
    </div>
  );
}

/** `onAmount`: absent on a line whose amount is not entered here. `said` and `children` (Order, a box) are the phone card's own. */
export default function AmountTile({ productId, onAmount, said = null, children = null, ...tile }) {
  if (useSlides()) return <ProductCard productId={productId} said={said} {...tile}>{children}</ProductCard>;
  return (
    <div className="tech-amount-tile">
      <ProductTileButton {...tile} />
      {onAmount && <Button type="button" variant="ghost" className="tech-visit-action tech-amount-tap" aria-label="Change amount" disabled={tile.disabled} onClick={onAmount} />}
    </div>
  );
}
