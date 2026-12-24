import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

const SHOWN_MS = 15_000;
const isText = (n) => n.type === 'tech_line_sms';
// The conversation a text's card stands for, as the server joins them (tech-text-card.js writeTextCard).
const conversation = ({ payload = {} }) => JSON.stringify([payload.from, payload.headline, payload.customer_id, payload.customer_name]);
const nameOn = (n) => n.visits?.[0]?.customerName || n.payload?.customer_full_name || n.payload?.customer_name;

/**
 * "Cleared: Lee R. · Undo" for a technician (owner 2026-12-24): a card they closed with the X, or a customer's text that
 * left because somebody answered it. `dismiss` closes a card. A close the network lost brings the card back by itself:
 * the server still lists it, so the next poll does once its id is forgotten.
 */
export default function useNoticeUndo({ active, setActive, seenIds, post, refresh }) {
  const [cleared, setCleared] = useState(null); // { id, text }
  const before = useRef([]);
  const closed = useRef(new Set());
  const closing = useRef(null); // the last X still on its way: Undo waits for it, or the close would land after it

  const show = useCallback((n, how = '') => {
    setCleared({ id: n.id, text: `Cleared${nameOn(n) ? `: ${nameOn(n)}` : ''}${how}` });
  }, []);

  // Before paint: a tap can come as soon as the card is drawn.
  useLayoutEffect(() => {
    const known = new Set(before.current.map((n) => n.id));
    const here = new Set(active.map((n) => n.id));
    // A customer's next text takes their older card into its own: nothing was answered.
    const joined = new Set(active.filter((n) => isText(n) && !known.has(n.id)).map(conversation));
    const answered = before.current.find((n) => isText(n) && !here.has(n.id) && !closed.current.has(n.id) && !joined.has(conversation(n)));
    before.current = active;
    if (answered) show(answered, ', answered');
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
    closing.current = post(`/api/tech/notifications/${id}/dismiss`)
      .catch(() => { seenIds.current.delete(id); setCleared((now) => (now?.id === id ? null : now)); });
  }, [show, setActive, seenIds, post]);

  const undo = async () => {
    const { id } = cleared;
    // Another card may have closed meanwhile: its line stays.
    const settle = (line) => setCleared((now) => (now?.id === id ? line : now));
    try {
      await closing.current;
      await post(`/api/tech/notifications/${id}/restore`);
      closed.current.delete(id);
      seenIds.current.delete(id);
      settle(null);
      refresh();
    } catch {
      settle({ id, text: 'Couldn\u2019t undo that. Try again.' });
    }
  };

  const undoBar = cleared && (
    <div role="status" className="tf-notice-undo">
      <span>{cleared.text}</span>
      <button type="button" onClick={undo}>Undo</button>
    </div>
  );
  return { dismiss, undoBar };
}
