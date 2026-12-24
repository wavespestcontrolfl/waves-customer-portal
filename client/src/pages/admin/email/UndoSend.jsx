// admin-ui-standard: v1
import { useEffect, useState } from "react";
import "../../../components/tech/tech-field.css";

function SecondsLeft({ until }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(tick);
  }, []);
  // Hidden from screen readers, which would read out every second.
  return <span aria-hidden className="u-nums">in {Math.max(1, Math.ceil((until - now) / 1000))}s</span>;
}

// The green strip Schedule shows for a finished stop. It stays under the top bar wherever the page
// is scrolled, and inside its screen, not on the body, so Tab reaches it from an open visit sheet too.
export default function UndoSend({ editor, nameFor }) {
  const { held, sendingNow, undoSend } = editor;
  if (!held && !sendingNow) return null;
  return <div className="tech-field fixed inset-x-4 z-[1001] mx-auto max-w-xl" style={{ top: "calc(env(safe-area-inset-top, 0px) + 56px)" }}>
    <div className="tf-open-row tf-hold-pill tf-hold-pill--finished">
      <strong role="status" className="min-w-0 truncate">{held ? `Sending to ${nameFor?.(held.slot) || held.to}` : "Sending…"}</strong>
      {held && <span className="flex shrink-0 items-center"><SecondsLeft key={held.until} until={held.until} />
        <button type="button" className="tf-hold-pill-undo" onClick={undoSend}>Undo</button></span>}
    </div>
  </div>;
}
