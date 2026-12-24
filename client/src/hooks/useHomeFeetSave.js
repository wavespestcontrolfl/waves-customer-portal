import { useRef, useState } from 'react';

/**
 * Keeps the feet a technician taps for the home, so its next visits open on them (owner 2026-12-24). `save(feet)` sends one tap.
 * Taps go one at a time, in the order made, so the last one is the one that stays. `kept` is what to say about it, or null.
 */
export default function useHomeFeetSave(visitId, save) {
  const [result, setResult] = useState(null);
  const last = useRef(null);
  const keep = (feet) => {
    if (!save) return;
    const sent = Promise.resolve(last.current).then(() => save(feet))
      .then(() => 'Size saved for this home.', () => 'Size used for this visit. It was not saved for next time.');
    last.current = sent;
    sent.then((line) => { if (last.current === sent) setResult({ visitId, line }); });
  };
  return { kept: result?.visitId === visitId ? result.line : null, keep };
}
