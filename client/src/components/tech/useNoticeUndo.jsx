import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

const SHOWN_MS = 15_000;
const isText = (n) => n.type === 'tech_line_sms';
const nameOn = (n) => n.visits?.[0]?.customerName || n.payload?.customer_full_name || n.payload?.customer_name;

/**
 * "Cleared: Lee R. · Undo" for a technician (owner 2026-12-24): a card they closed with the X, or a customer's text that
 * left because somebody answered it. `dismiss` closes a card. A close the network lost brings the card back by itself:
 * the server still lists it, so the next poll does once its id is forgotten.
 */
export default function useNoticeUndo({ active, setActive, seenIds, post, refresh }) {
  const [cleared, setCleared] = useState(null); // { id, text }
  const [failed, setFailed] = useState(false);
  const before = useRef([]);
  const closed = useRef(new Set());

  const show = useCallback((n, how = '') => {
    setFailed(false);
    setCleared({ id: n.id, text: `Cleared${nameOn(n) ? `: ${nameOn(n)}` : ''}${how}` });
  }, []);

  // Before paint: a tap can come as soon as the card is drawn.
  useLayoutEffect(() => {
    const known = new Set(before.current.map((n) => n.id));
    const here = new Set(active.map((n) => n.id));
    const answered = before.current.find((n) => isText(n) && !here.has(n.id) && !closed.current.has(n.id));
    // A customer's next text takes the older card into its own: nothing was answered.
    const replaced = active.some((n) => isText(n) && !known.has(n.id));
    before.current = active;
    if (answered && !replaced) show(answered, ', answered');
  }, [active, show]);

  useEffect(() => {
    if (!cleared) return undefined;
    const timer = setTimeout(() => setCleared(null), SHOWN_MS);
    return () => clearTimeout(timer);
  }, [cleared]);

  const dismiss = useCallback((id) => {
    const card = before.current.find((n) => n.id === id);
    closed.current.add(id);
    if (card) show(card);
    setActive((prev) => prev.filter((n) => n.id !== id));
    post(`/api/tech/notifications/${id}/dismiss`).catch(() => { seenIds.current.delete(id); setCleared(null); });
  }, [show, setActive, seenIds, post]);

  const undo = async () => {
    try {
      await post(`/api/tech/notifications/${cleared.id}/restore`);
      closed.current.delete(cleared.id);
      seenIds.current.delete(cleared.id);
      setCleared(null);
      refresh();
    } catch {
      setFailed(true);
    }
  };

  const undoBar = cleared && (
    <div role="status" className="tf-notice-undo">
      <span>{failed ? 'Couldn\u2019t undo that. Try again.' : cleared.text}</span>
      <button type="button" onClick={undo}>Undo</button>
    </div>
  );
  return { dismiss, undoBar };
}
