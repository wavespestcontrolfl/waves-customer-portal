// admin-ui-standard: v1
// Asks for something that is not in Inventory or Equipment (owner 2026-12-23), as their own kind of line on the Order list:
// the technician's own, and the office's side of them. Nothing here buys or adds anything by itself.
import { useEffect, useRef, useState } from "react";
import { Package, Wrench } from "lucide-react";
import { StaffChatPhotos } from "../../components/admin/StaffChat";
import { Button } from "../../components/ui";
import { formatETDate } from "../../lib/timezone";
import { adminFetch } from "./inventoryCompactHelpers";

const HOME = { product: "Inventory", equipment: "Equipment" };
const PHOTO_RELOAD_MS = 50 * 60 * 1000; // photo links work for an hour (server/services/item-asks.js)
const STATE = { open: "Asked", bought: "Bought", declined: "Not buying" };

const day = (value) => formatETDate(value, { month: "short", day: "numeric" });

// Whether the office already has it. An answered ask was not looked up, so it says nothing.
function whereItIs(ask) {
  if (ask.status !== "open") return "";
  return `${ask.onFile ? "similar" : "not found"} in ${HOME[ask.kind]}`;
}

function askSummary(ask, canAuthor) {
  const who = canAuthor && String(ask.askedBy || "A tech").trim().split(/\s+/)[0];
  return [`${ask.quantity}`, who, day(ask.createdAt), canAuthor && whereItIs(ask)].filter(Boolean).join(" \u00b7 ");
}

// What the office can open under a line: why, the photos, what is on file, and the rarer answer.
function OfficeDetail({ ask, busy, onDecline }) {
  return (
    <div className="col-span-full grid gap-2 py-2 text-ink-secondary">
      {ask.reason && <div>{ask.reason}</div>}
      <StaffChatPhotos photos={ask.photos} />
      {ask.onFile && <div>Similar in {HOME[ask.kind]}: {ask.onFile.name}.{ask.onFile.hidden && " Technicians cannot see it."}</div>}
      {ask.status === "open" && (
        <div><Button variant="secondary" disabled={busy} onClick={onDecline}>Not buying</Button></div>
      )}
    </div>
  );
}

// The same 44px square a product line has: the ask's own photo, or a plain sign for what kind of thing it is.
function AskPicture({ ask }) {
  const [photo] = ask.photos;
  if (photo) return <img src={photo.url} alt="" className="h-11 w-11 shrink-0 rounded-md object-cover" />;
  const Icon = ask.kind === "equipment" ? Wrench : Package;
  return <span className="flex h-11 w-11 shrink-0 items-center justify-center text-ink-secondary"><Icon size={22} aria-hidden="true" /></span>;
}

// named: an alert opened the list for this ask, so it is open and in view.
function ItemAskRow({ ask, canAuthor, named, busy, onAnswer, onDecline }) {
  const [open, setOpen] = useState(named);
  const line = useRef(null);
  useEffect(() => {
    if (!named) return;
    setOpen(true);
    line.current?.scrollIntoView?.({ block: "nearest" });
  }, [named]);
  const words = (
    <span className="flex min-w-0 items-center gap-3">
      <AskPicture ask={ask} />
      <span className="block min-w-0">
        <span className={`block font-semibold ${open ? "" : "line-clamp-2"}`}>{ask.name}</span>
        <span className="block font-normal text-ink-secondary u-nums">{askSummary(ask, canAuthor)}</span>
      </span>
    </span>
  );
  return (
    <li ref={line} className="inv-line items-center" data-testid={`item-ask-${ask.id}`}>
      {canAuthor ? (
        <button type="button" className="inv-row-toggle u-focus-ring" aria-expanded={open} onClick={() => setOpen((was) => !was)}>{words}</button>
      ) : words}
      {canAuthor && ask.status === "open" ? (
        <Button variant="primary" disabled={busy} aria-label={`Bought ${ask.name}`} onClick={() => onAnswer(ask, "bought")}>Bought</Button>
      ) : (
        <span className="text-ink-secondary">{STATE[ask.status]}{ask.closedAt ? ` ${day(ask.closedAt)}` : ""}</span>
      )}
      {canAuthor && open && <OfficeDetail ask={ask} busy={busy} onDecline={() => onDecline(ask)} />}
    </li>
  );
}

export function ItemAskList({ asks, askId, canAuthor, askFirst, onChanged, showToast }) {
  const [busyId, setBusyId] = useState("");
  const hasPhotos = Boolean(asks?.some((ask) => ask.photos.length));
  const reload = useRef(onChanged);
  useEffect(() => { reload.current = onChanged; });
  useEffect(() => {
    if (!hasPhotos) return undefined;
    const timer = setInterval(() => reload.current(), PHOTO_RELOAD_MS);
    return () => clearInterval(timer);
  }, [hasPhotos]);
  if (!asks?.length) return null;
  const answer = async (ask, action) => {
    setBusyId(ask.id);
    try {
      await adminFetch(`/admin/inventory/item-asks/${ask.id}/action`, { method: "POST", body: JSON.stringify({ action }) });
      showToast(action === "bought" ? "Marked as bought." : "Taken off the list.");
    } catch (err) {
      showToast(`Failed: ${err.message}`);
    } finally {
      setBusyId("");
      onChanged();
    }
  };
  const decline = async (ask) => {
    if (await askFirst(`Take ${ask.name} off the list? It cannot be reopened.`, { confirmLabel: "Not buying" })) await answer(ask, "decline");
  };
  return (
    <ul className="m-0 list-none border-0 border-b border-solid border-zinc-200 p-0" aria-label={canAuthor ? "Asked for, not listed" : "My asks, not listed"}>
      {asks.map((ask) => (
        <ItemAskRow key={ask.id} ask={ask} canAuthor={canAuthor} named={ask.id === askId} busy={busyId === ask.id}
          onAnswer={answer} onDecline={decline} />
      ))}
    </ul>
  );
}
