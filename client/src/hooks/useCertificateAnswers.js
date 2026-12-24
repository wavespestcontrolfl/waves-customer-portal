import { useEffect, useRef } from 'react';
import { etDateString, etDatetimeLocalValue } from '../lib/timezone';
import { followingAnswers, has, trenchAnswers } from '../lib/certificateAnswers';
import { warrantyRenewalDate } from '../lib/pretreatWarrantyValues';

const blankFill = (findings, values) => {
  const fresh = Object.entries(values).filter(([key, value]) => has(value) && !has(findings[key]));
  return fresh.length ? { ...findings, ...Object.fromEntries(fresh) } : findings;
};

/**
 * Fills the slab certificate's time, builder and renewal date. Only a blank box, or the renewal date it wrote itself.
 * `active` is false for any other form and while a draft is being restored.
 * Returns `following(key, value)`, what changes along with an answer, and `answerTrench(findings, answer)`.
 */
export default function useCertificateAnswers({ active, resumed, customer, projectDate, warrantyType, setFindings }) {
  const renewalRef = useRef('');
  // True while the feet around the slab are the form's own guess. A number somebody picked, typed or saved stays.
  const feetGuessedRef = useRef(false);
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

  useEffect(() => {
    if (!active) feetGuessedRef.current = false;
  }, [active]);

  return {
    following(key, value) {
      if (key === 'linear_feet') feetGuessedRef.current = false;
      return followingAnswers(key, value, feetGuessedRef.current);
    },
    answerTrench(findings, answer) {
      feetGuessedRef.current = answer === 'Yes' && !has(findings.linear_feet);
      setFindings((prev) => ({ ...prev, ...trenchAnswers(prev, answer) }));
    },
  };
}
