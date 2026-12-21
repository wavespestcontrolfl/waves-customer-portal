import { useEffect, useState } from 'react';
import { adminFetch } from '../lib/adminFetch';

// Customer matches for a typed name, phone or email. An answer to older text never
// replaces a newer one, and a failed search says so instead of looking like no match.
export default function useCustomerSuggestions(query, enabled = true) {
  const [state, setState] = useState({ results: [], failed: false });
  const term = String(query || '').trim();

  useEffect(() => {
    if (!enabled || term.length < 2) {
      setState({ results: [], failed: false });
      return undefined;
    }
    let active = true;
    const timer = setTimeout(async () => {
      let next = { results: [], failed: true };
      try {
        const response = await adminFetch(`/admin/customers?search=${encodeURIComponent(term)}&limit=8&suggest=1`);
        const body = await response.json();
        if (response.ok) next = { results: (body.customers || []).slice(0, 8), failed: false };
      } catch { /* next already says it failed */ }
      if (active) setState(next);
    }, 250);
    return () => { active = false; clearTimeout(timer); };
  }, [term, enabled]);

  return state;
}
