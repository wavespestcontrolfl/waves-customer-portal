import { useEffect } from 'react';

// Keeps the phone's Back button from leaving a screen the customer is holding.
export default function useBlockBackNavigation(active) {
  useEffect(() => {
    if (!active || typeof window === 'undefined' || !window.history?.pushState) return undefined;
    try {
      window.history.replaceState({ ...(window.history.state || {}), walkupLocked: true }, '');
      window.history.pushState({ walkupLocked: true }, '');
    } catch { return undefined; }
    const onPopState = () => {
      try { window.history.pushState({ walkupLocked: true }, ''); } catch { /* ignore */ }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [active]);
}
