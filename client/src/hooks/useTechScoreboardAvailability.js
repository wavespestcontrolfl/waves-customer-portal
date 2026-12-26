import { useEffect, useState } from 'react';
import { adminFetch } from '../lib/adminFetch';
import useReadAgain from './useReadAgain';

// Whether the Scoreboard tab shows (GATE_TECH_REWARDS_SCOREBOARD): the one light request the Staff page makes on every load.
// It reads no figures; the board itself loads only when the tab opens (useTechScoreboard). status is
// 'loading' | 'off' | 'ready' | 'error'. Anything but 'ready' hides the tab, so it fails closed. No answer is asked again.
export default function useTechScoreboardAvailability(enabled = true) {
  const [state, setState] = useState({ status: 'loading' });
  const [round, failed] = useReadAgain();
  useEffect(() => {
    if (!enabled) return undefined;
    const controller = new AbortController();
    adminFetch('/tech/rewards-scoreboard/availability', { signal: controller.signal })
      .then(async response => {
        if (controller.signal.aborted) return;
        const payload = await response.json().catch(() => ({}));
        if (controller.signal.aborted) return;
        if (!response.ok) { setState({ status: 'error' }); failed(response); return; }
        setState({ status: payload.available === true ? 'ready' : 'off' });
      })
      .catch((err) => { if (!controller.signal.aborted) { setState({ status: 'error' }); failed(err); } });
    return () => controller.abort();
  }, [enabled, round, failed]);
  return state;
}
