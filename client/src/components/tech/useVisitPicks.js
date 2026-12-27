import { useEffect, useRef } from 'react';
import useCheckedPicks from './useCheckedPicks';
import { forgetVisitPick, settleVisitPicks, visitPicks } from '../../lib/visit-rates';

const rowOf = (rows, id) => rows.find((row) => String(row.productId).toLowerCase() === id);
const isOn = (row) => Boolean(row) && row.active !== false;

/** Starts the finish screen with what Diagnose's Use picked for this visit: `add` puts a product on, or switches on one that is there and
 *  off. One it added before and that was taken back in Diagnose comes off again. A pick the technician then takes off is forgotten. `line`: this screen's work. */
export default function useVisitPicks(visitId, line, products, rows, add, remove) {
  const seen = useRef(null);
  const ready = useCheckedPicks(visitId, line);
  useEffect(() => {
    if (!ready || !visitId || !products?.length) return;
    if (!seen.current) {
      seen.current = new Set();
      const { picked, takenBack } = settleVisitPicks(visitId, line, rows.map((row) => row.productId));
      takenBack.map((id) => rowOf(rows, id)).filter(Boolean).forEach((row) => remove(row.productId));
      products.filter(({ id }) => picked.includes(String(id).toLowerCase()) && !isOn(rowOf(rows, String(id).toLowerCase()))).forEach((product) => add(product));
    }
    for (const id of visitPicks(visitId, line)) {
      if (isOn(rowOf(rows, id))) seen.current.add(id);
      else if (seen.current.has(id)) forgetVisitPick(visitId, id);
    }
  }, [ready, visitId, line, products, rows, add, remove]);
}
