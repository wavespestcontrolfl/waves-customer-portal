import { useEffect, useRef } from 'react';
import { dropSavedFill, fillSavedFacts } from '../../lib/savedPropertyFacts';

/**
 * Keeps the estimate form's sizes on file in step with its property lookup: a lookup for a new estimate asks for them,
 * its answer fills them in, and another customer linked at the same address looks them up again (the lookup is cached).
 * A saved estimate never asks, so it keeps its own sizes.
 */
export default function useSavedSizes({ form, setForm, saved, lookingUp, lookup }) {
  const { customerId } = form;
  // The customer the sizes on the form belong to; null = no lookup of this address asked for them.
  const holder = useRef(null);
  useEffect(() => {
    if (holder.current === null || holder.current === customerId || lookingUp) return;
    holder.current = customerId;
    setForm(dropSavedFill);
    void lookup();
  }, [customerId, lookingUp]);
  return {
    request: saved.some(Boolean) ? {} : { savedSizes: true, customerId },
    forget: () => { holder.current = null; setForm(dropSavedFill); },
    // An answer without `savedFacts` did not ask for them: the form keeps what it has.
    clear: ({ savedFacts }) => { if (savedFacts !== undefined) setForm(dropSavedFill); },
    fill: ({ savedFacts }) => {
      if (savedFacts === undefined) return;
      holder.current = customerId;
      setForm((now) => fillSavedFacts(dropSavedFill(now), savedFacts));
    },
  };
}
