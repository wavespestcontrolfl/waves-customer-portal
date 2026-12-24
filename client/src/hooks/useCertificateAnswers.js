import { useEffect, useRef } from 'react';
import { etDateString, etDatetimeLocalValue } from '../lib/timezone';
import { has } from '../lib/certificateAnswers';
import { warrantyRenewalDate } from '../lib/pretreatWarrantyValues';

const blankFill = (findings, values) => {
  const fresh = Object.entries(values).filter(([key, value]) => has(value) && !has(findings[key]));
  return fresh.length ? { ...findings, ...Object.fromEntries(fresh) } : findings;
};

/**
 * Fills the slab certificate's time, builder and renewal date. Only a blank box, or the renewal date it wrote itself.
 * `active` is false for any other form and while a draft is being restored.
 */
export default function useCertificateAnswers({ active, resumed, customer, projectDate, warrantyType, setFindings }) {
  const renewalRef = useRef('');
  const builder = customer?.companyName || customer?.company_name || '';

  useEffect(() => {
    if (!active || resumed) return;
    const now = new Date();
    // The time now is the treatment's only on the day of the treatment.
    const time = projectDate === etDateString(now) ? etDatetimeLocalValue(now).slice(11, 16) : '';
    setFindings((prev) => blankFill(prev, { treatment_time: time, builder_contractor: builder }));
  }, [active, resumed, projectDate, builder, setFindings]);

  // A builder's lot warranty can run from the final exterior treatment, a later visit: that date is the office's.
  const renewal = active && customer && !builder ? warrantyRenewalDate(projectDate, warrantyType) : '';
  useEffect(() => {
    if (!active) return;
    const written = renewalRef.current;
    renewalRef.current = renewal;
    setFindings((prev) => {
      const current = String(prev.renewal_due || '');
      if (current && current !== written) return prev;
      return current === renewal ? prev : { ...prev, renewal_due: renewal };
    });
  }, [active, renewal, setFindings]);
}
