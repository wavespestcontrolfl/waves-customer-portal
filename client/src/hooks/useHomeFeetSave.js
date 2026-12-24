import { useState } from 'react';

// By visit, so a panel closed and opened again still waits for the save it sent before.
const lastByVisit = new Map();

/**
 * Keeps the feet a technician taps for the home, so its next visits open on them (owner 2026-12-24). `save(feet)` sends one tap.
 * Taps go one at a time, in the order made, so the last one is the one that stays. `kept` is what to say about it, or null.
 * `hasSaved()`: a size was already sent for this visit.
 */
export default function useHomeFeetSave(visitId, save) {
  const [result, setResult] = useState(null);
  const keep = (feet) => {
    if (!save) return;
    const sent = Promise.resolve(lastByVisit.get(visitId)).then(() => save(feet))
      .then(() => 'Size saved for this home.', () => 'Size used for this visit. It was not saved for next time.');
    lastByVisit.set(visitId, sent);
    sent.then((line) => { if (lastByVisit.get(visitId) === sent) setResult({ visitId, line }); });
  };
  return { kept: result?.visitId === visitId ? result.line : null, keep, hasSaved: () => lastByVisit.has(visitId) };
}
