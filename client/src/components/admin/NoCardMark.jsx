// admin-ui-standard: v1
import { Suspense, useEffect, useState } from "react";
import { adminFetch } from "../../utils/admin-fetch";
import { lazyPanel } from "../LazyPanel";
import { cn } from "../ui";
import { cardBrandLabel } from "../../lib/cardBrand";
import { bankLabel, bankLogo } from "../../lib/moneyBrands";
import { BrandLogo } from "./BrandLogo";
import { cardArt } from "./brandMarks";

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

const OUTLINES = {
  bank: <path d="M3 9l9-6 9 6zM5 9v9M10 9v9M14 9v9M19 9v9M3 21h18" />,
  card: <><rect x="2" y="5" width="20" height="14" rx="2" /><path d="M2 10h20" /></>,
};
const Outline = ({ kind, size }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0">{OUTLINES[kind]}</svg>
);
const outlineClass = (onFill) => cn("inline-flex min-w-0 max-w-full items-center justify-center gap-1 align-middle text-ink-secondary", onFill && "!rounded-[4px] bg-[var(--surface-primary)] px-0.5");

// A saved bank account, which pays by ACH: the bank's logo, or a bank outline with its name beside it ("ACH" when Stripe
// gave no name). The grids and the route list ask for a small mark and have no room for the words.
function BankMark({ bank, size, onFill }) {
  const name = bankLabel(bank);
  const label = name ? `${name}, bank account on file (ACH)` : "Bank account on file (ACH)";
  const logo = bankLogo(bank);
  if (logo) return <span role="img" aria-label={label} title={label} className="inline-flex shrink-0 align-middle"><BrandLogo name={name} logo={logo} size="sm" /></span>;
  return (
    <span role="img" aria-label={label} title={label} className={outlineClass(onFill)}>
      <Outline kind="bank" size={size} />
      {size >= 24 && <span className="truncate text-14 font-normal">{name || "ACH"}</span>}
    </span>
  );
}

// A saved card: its own logo, or a plain card outline when there is no logo for it.
function SavedCardMark({ method, size, onFill }) {
  const art = cardArt(method);
  const label = `${cardBrandLabel(method)} on file`;
  if (art) {
    return <img src={art} alt={label} title={label} width={Math.round(size * 7 / 6)} height={size * 3 / 4} className="inline-block shrink-0 align-middle" />;
  }
  return (
    <span role="img" aria-label={label} title={label} className={outlineClass(onFill)}><Outline kind="card" size={size} /></span>
  );
}

function SavedMethodMark({ service, size, onFill }) {
  if (service.savedMethod === "bank") return <BankMark bank={service.savedBank} size={size} onFill={onFill} />;
  return <SavedCardMark method={service.savedMethod} size={size} onFill={onFill} />;
}

// The red crossed-out card. Some rows are one big button, so it is a span with a button's role, and what happens on it
// stays on it.
function RedCardMark({ service, size, onFill }) {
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

// Is there a card on file (owner 2026-12-29)? The same mark on every schedule view: the saved card's logo, or one red
// crossed-out card when nothing is saved. A tap on the red one opens the card screen, which stays open if the schedule
// reloads behind it. `onFill` gives an outline a tile on a coloured visit block.
export default function NoCardMark({ service, size = 24, onFill = false }) {
  return (
    <>
      <RedCardMark service={service} size={size} onFill={onFill} />
      {service?.noCardOnFile !== true && service?.savedMethod && <SavedMethodMark service={service} size={size} onFill={onFill} />}
    </>
  );
}
