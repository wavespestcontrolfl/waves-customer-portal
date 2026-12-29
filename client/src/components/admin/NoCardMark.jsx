// admin-ui-standard: v1
import { Suspense, useEffect, useState } from "react";
import { adminFetch } from "../../utils/admin-fetch";
import { lazyPanel } from "../LazyPanel";
import { cn } from "../ui";

const InPersonCardSheet = lazyPanel(() => import("../schedule/InPersonCardSheet"), { dialog: "Card for Auto Pay" });

// Is the card screen on (GATE_IN_PERSON_CARD)? Asked once for the whole schedule, and again after a failed ask.
let asked = null;
const cardScreenOn = () => {
  asked ??= Promise.resolve().then(() => adminFetch("/admin/schedule/card-request-availability"))
    .then((answer) => answer?.inPerson === true)
    .catch(() => { asked = null; return false; });
  return asked;
};
export const forgetCardScreen = () => { asked = null; };

const stop = (event) => event.stopPropagation();

// No card on file (owner 2026-12-29): one red crossed-out card, the same on every schedule view. It shows only when
// nothing is saved, so a customer with a card has no mark. A tap opens the card screen. `onFill` gives it a tile on a
// coloured visit block. Some rows are one big button, so the mark is a span with a button's role, and what happens on
// it stays on it.
export default function NoCardMark({ service, size = 24, onFill = false }) {
  const show = service?.noCardOnFile === true;
  const [on, setOn] = useState(false);
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    if (!show) return undefined;
    let live = true;
    cardScreenOn().then((answer) => { if (live) setOn(answer); });
    return () => { live = false; };
  }, [show]);
  if (!open && (!show || saved)) return null;

  const tap = (event) => { event.stopPropagation(); event.preventDefault(); setOpen(true); };
  const button = on ? {
    role: "button", tabIndex: 0, onClick: tap, onPointerDown: stop,
    onKeyDown: (event) => { if (event.key === "Enter" || event.key === " ") tap(event); },
  } : { role: "img" };
  return (
    <>
      <span {...button} aria-label="No card on file" title="No card on file"
        className={cn("inline-flex shrink-0 items-center justify-center align-middle text-[color:var(--waves-ring-alert)]", onFill && "!rounded-[4px] bg-[var(--surface-primary)] px-0.5",
          on && "relative cursor-pointer u-focus-ring after:absolute after:content-['']", on && (onFill ? "after:-inset-y-2 after:inset-x-0" : "after:-inset-2.5"))}>
        <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2" y="5" width="20" height="14" rx="2" />
          <path d="M2 10h20" />
          <path d="M3 3l18 18" />
        </svg>
      </span>
      {open && (
        <span onPointerDown={stop} onKeyDown={stop} onPointerUp={stop}>
          <Suspense fallback={null}>
            <InPersonCardSheet visitId={service.id} firstName={String(service.customerName || "").trim().split(/\s+/)[0]} adminFetch={adminFetch}
              onClose={(result) => { setOpen(false); if (result?.saved) setSaved(true); }} />
          </Suspense>
        </span>
      )}
    </>
  );
}
