import { useEffect, useRef } from 'react';
import useCheckedPicks from './useCheckedPicks';
import { forgetVisitPick, settleVisitPicks, visitPicks } from '../../lib/visit-rates';

const rowOf = (rows, id) => rows.find((row) => String(row.productId).toLowerCase() === id);
const isOn = (row) => Boolean(row) && row.active !== false;

/** Starts the finish screen with what Diagnose's Use picked for this visit: `add` puts a product on, or switches on one that is there and
 *  off. One it added before and that was taken back in Diagnose comes off again, unless an amount was recorded for it. A pick the
 *  technician then takes off is forgotten, also before the picks were checked. `line`: this screen's work. */
export default function useVisitPicks(visitId, line, products, rows, add, remove) {
  const seen = useRef(new Set());
  const settled = useRef(false);
  const ready = useCheckedPicks(visitId, line);
  useEffect(() => {
    if (!visitId || !products?.length) return;
    for (const id of visitPicks(visitId, line)) {
      if (isOn(rowOf(rows, id))) seen.current.add(id);
      else if (seen.current.has(id)) forgetVisitPick(visitId, id);
    }
    if (!ready || settled.current) return;
    settled.current = true;
    const { picked, takenBack } = settleVisitPicks(visitId, line, rows.map((row) => row.productId));
    takenBack.map((id) => rowOf(rows, id)).filter((row) => row && !row.amountEntered).forEach((row) => remove(row.productId));
    products.filter(({ id }) => picked.includes(String(id).toLowerCase()) && !isOn(rowOf(rows, String(id).toLowerCase()))).forEach((product) => add(product));
  }, [ready, visitId, line, products, rows, add, remove]);
}
