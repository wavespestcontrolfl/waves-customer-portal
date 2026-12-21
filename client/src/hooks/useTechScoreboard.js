import { useEffect, useState } from 'react';
import { adminFetch } from '../lib/adminFetch';

// The caller's own Monthly Scorecard v2 (GATE_TECH_REWARDS_SCOREBOARD). One request when the tab opens
// (or when a different month is picked): a 404 means the gate is off. status is 'loading' | 'off' | 'ready' | 'error'.
export default function useTechScoreboard(month = '', refreshKey = 0) {
  const [focusTick, setFocusTick] = useState(0);
  useEffect(() => {
    const bump = () => { if (document.visibilityState !== 'hidden') setFocusTick((n) => n + 1); };
    window.addEventListener('focus', bump);
    window.addEventListener('waves:time-clock-changed', bump);
    document.addEventListener('visibilitychange', bump);
    return () => { window.removeEventListener('focus', bump); window.removeEventListener('waves:time-clock-changed', bump); document.removeEventListener('visibilitychange', bump); };
  }, []);
  const [state, setState] = useState({ status: 'loading', scoreboard: null, error: '' });
  useEffect(() => {
    const controller = new AbortController();
    const query = month ? `?month=${encodeURIComponent(month)}` : '';
    setState(prev => ({ ...prev, status: 'loading', error: '' }));
    adminFetch(`/tech/rewards-scoreboard${query}`, { signal: controller.signal })
      .then(async response => {
        if (controller.signal.aborted) return;
        if (response.status === 404) { setState({ status: 'off', scoreboard: null, error: '' }); return; }
        const payload = await response.json().catch(() => ({}));
        if (controller.signal.aborted) return;
        if (!response.ok || !payload.scoreboard) {
          setState({ status: 'error', scoreboard: null, error: payload.error || `Unable to load the scoreboard (${response.status}).` });
          return;
        }
        setState({ status: 'ready', scoreboard: payload.scoreboard, error: '' });
      })
      .catch(() => { if (!controller.signal.aborted) setState({ status: 'error', scoreboard: null, error: 'Unable to load the scoreboard.' }); });
    return () => controller.abort();
  }, [month, refreshKey, focusTick]);
  return state;
}
