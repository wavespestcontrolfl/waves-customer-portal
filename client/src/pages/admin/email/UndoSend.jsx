// admin-ui-standard: v1
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "../../../components/ui/Button";
import { useUiDensity } from "../../../components/ui/UiSurface";

function SecondsLeft({ until }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(tick);
  }, []);
  // Hidden from screen readers, which would read out every second.
  return <span aria-hidden className="u-nums"> in {Math.max(1, Math.ceil((until - now) / 1000))}s</span>;
}

// Over the page, so Undo is in reach wherever it is scrolled. On a phone it sits above the
// Reply button and the strip at the bottom of the screen that takes no taps.
export default function UndoSend({ editor }) {
  const { held, sendingNow, undoSend } = editor;
  const density = useUiDensity();
  if (!held && !sendingNow) return null;
  return createPortal(<div data-ui-density={density} onClick={(event) => event.stopPropagation()}
    className="ui-dialog fixed inset-x-4 bottom-[200px] z-[1001] mx-auto flex min-h-11 max-w-sm items-center justify-between gap-3 rounded-md border-hairline border-zinc-300 bg-white p-3 text-ui-body text-ink-primary md:bottom-6">
    <span role="status">{held ? <>Sending<SecondsLeft key={held.until} until={held.until} /></> : "Sending…"}</span>
    {held && <Button onClick={undoSend}>Undo</Button>}
  </div>, document.body);
}
