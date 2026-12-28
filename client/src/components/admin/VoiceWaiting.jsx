// admin-ui-standard: v1
/**
 * "Waiting for you" in the Intelligence Bar: today's spoken requests, and the
 * changes Claude asked for, that nobody confirmed or cancelled (GET /waiting). A confirmation card ends after 10 minutes, so a tap asks the
 * server for a new one, made from the records as they are now, and it opens
 * right here. Nothing runs until Confirm on that card.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../ui/Button";
import { formatETDateTime } from "../../lib/timezone";
import PendingActionsCard from "./PendingActionsCard";

const FIRST_SHOWN = 3;
const said = (at) => formatETDateTime(at, { hour: "numeric", minute: "2-digit" });

export default function VoiceWaiting({ request, currentTask, onResolved }) {
  const [waiting, setWaiting] = useState([]);
  // The card each request opened here, by request row id. It stays after a
  // decision, so its result can be read.
  const [cards, setCards] = useState({});
  const [problems, setProblems] = useState({});
  const [busy, setBusy] = useState(null);
  const [all, setAll] = useState(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    request("/admin/intelligence-bar/waiting")
      .then((body) => {
        const receivedAt = Date.now();
        if (mounted.current) setWaiting((body?.waiting || []).map((item) => (item.card ? { ...item, card: { ...item.card, receivedAt } } : item)));
      })
      .catch(() => { /* switched off, or no connection: the bar works without the list */ });
    return () => { mounted.current = false; };
  }, [request]);

  const send = useCallback(async (item, path, done) => {
    setBusy(item.id);
    setProblems((previous) => ({ ...previous, [item.id]: null }));
    try {
      const body = await request(path, { method: "POST", body: JSON.stringify({ pending_action_id: item.id }) });
      if (mounted.current) done(body);
    } catch (err) {
      if (mounted.current) setProblems((previous) => ({ ...previous, [item.id]: err.message || "That did not work. Say it again." }));
    } finally {
      if (mounted.current) setBusy(null);
    }
  }, [request]);

  const show = (item, card) => setCards((previous) => ({ ...previous, [item.id]: card }));
  const open = (item) => {
    // Its first card has not ended yet: that one, not a new one.
    if (item.card && item.card.receivedAt + item.card.expiresInMs > Date.now()) return show(item, item.card);
    return send(item, "/admin/intelligence-bar/show-again", (body) => show(item, { ...body.pendingAction, receivedAt: Date.now() }));
  };
  const drop = (item) => send(item, "/admin/intelligence-bar/cancel-action",
    () => setWaiting((previous) => previous.filter((other) => other.id !== item.id)));

  // The request on screen already shows its own card.
  const rows = waiting.filter((item) => item.taskId !== currentTask?.taskId || cards[item.id]);
  if (!rows.length) return null;
  const shown = all ? rows : rows.slice(0, FIRST_SHOWN);

  return (
    <section aria-label="Waiting for you" className="mb-4">
      <div className="flex items-baseline justify-between gap-3 mb-2">
        <h2 className="text-16 font-medium text-zinc-900 m-0">Waiting for you</h2>
        <span className="text-14 text-zinc-500">{rows.some((item) => item.byClaude) ? "Not done yet" : "Not done yet. Clears at 9 PM"}</span>
      </div>
      <ul className="flex flex-col gap-2 list-none p-0 m-0">
        {shown.map((item) => (
          <li key={item.id} className="border border-zinc-300 rounded-xl px-3.5 py-3 bg-white">
            <p className="text-16 text-zinc-900 m-0">“{item.said}”</p>
            {cards[item.id]
              ? <div className="-mb-3"><PendingActionsCard waiting actions={[cards[item.id]]} onResolved={onResolved} /></div>
              : (
                <div className="flex flex-wrap items-center gap-2 mt-2">
                  <Button variant="primary" density="comfortable" type="button" disabled={busy === item.id} onClick={() => open(item)}>
                    {busy === item.id ? "One moment…" : "Review"}
                  </Button>
                  <span className="text-14 text-zinc-500">{item.byClaude ? "Claude" : "Said"} {said(item.saidAt)}</span>
                  {/* Far from Review, so a thumb does not drop a request by mistake. */}
                  <Button variant="ghost" density="comfortable" type="button" className="ml-auto" disabled={busy === item.id} onClick={() => drop(item)}>Drop it</Button>
                </div>
              )}
            {problems[item.id] && <p role="alert" className="text-14 text-alert-fg mt-2 mb-0">{problems[item.id]}</p>}
          </li>
        ))}
      </ul>
      {!all && rows.length > FIRST_SHOWN && (
        <Button variant="ghost" density="comfortable" type="button" className="mt-2" onClick={() => setAll(true)}>
          Show {rows.length - FIRST_SHOWN} more
        </Button>
      )}
    </section>
  );
}
