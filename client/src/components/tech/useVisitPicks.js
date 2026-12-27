import { useCallback, useEffect, useRef } from 'react';
import { keepVisitPick, visitPicks } from '../../lib/visit-rates';

/** Starts the finish screen with what Diagnose's Use picked for this visit, through the screen's own `add`. Returns the screen's
 *  own `remove`, which then forgets the pick too. */
export default function useVisitPicks(visitId, products, add, remove) {
  const done = useRef(false);
  useEffect(() => {
    if (done.current || !visitId || !products?.length) return;
    done.current = true;
    const picked = new Set(visitPicks(visitId));
    products.filter(({ id }) => picked.has(String(id).toLowerCase())).forEach((product) => add(product));
  }, [visitId, products, add]);
  return useCallback((productId) => { keepVisitPick(visitId, productId, false); remove(productId); }, [visitId, remove]);
}
