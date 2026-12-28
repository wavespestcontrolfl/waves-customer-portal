import { createContext, useContext, useEffect, useRef, useState } from "react";
import { keepVisitRates, visitRate, watchVisitRates } from "../../lib/visit-rates";

/** The visit whose mix is on screen. With none (the calculator opened on its own) nothing is kept. */
export const VisitRatesContext = createContext(null);

/**
 * A slider's step, kept for the visit's finish screen. `ratesAt(step)` gives each product's rate there; it opens at the one kept for
 * `leadId`, else at `start`. The same mix open twice (the visit and Diagnose over it) moves together, so the visit never shows another
 * strength than the finish records. `shown`: the opening step counts too, for a mix that is made as the sheet opens;
 * `chosen`: that step stands over one already kept, for a mix the technician just moved to another tank.
 */
export default function useVisitRate({ leadId, steps, start, ratesAt, shown = false, chosen = false }) {
  const visitId = useContext(VisitRatesContext);
  const [step, setStep] = useState(() => {
    const kept = visitRate(visitId, leadId)?.label;
    const at = kept ? (steps || []).findIndex(({ label }) => label === kept) : -1;
    return at < 0 ? start : at;
  });
  useEffect(() => {
    if (shown && steps?.[step]) keepVisitRates(visitId, ratesAt(step), chosen);
  }, [visitId, leadId]);
  const latest = useRef(null);
  latest.current = { steps, ratesAt };
  useEffect(() => watchVisitRates(() => {
    const kept = visitRate(visitId, leadId);
    const { steps: now, ratesAt: at } = latest.current;
    const same = kept ? (now || []).findIndex((_, i) => at(i)[leadId]?.amount === kept.amount) : -1;
    if (same >= 0) setStep(same);
  }), [visitId, leadId]);
  return [step, (to) => { setStep(to); keepVisitRates(visitId, ratesAt(to), true); }];
}
