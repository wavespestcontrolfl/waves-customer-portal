// admin-ui-standard: v1
// Asks for something that is not in Inventory or Equipment (owner 2026-12-23), as their own kind of line on the Buy list:
// the technician's own, and the office's side of them. Nothing here buys or adds anything by itself.
import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { Package, Wrench } from "lucide-react";
import { swipeHold } from "../../components/admin/PageSwipe";
import { StaffChatPhotos } from "../../components/admin/StaffChat";
import { ActionFeedback, Button, Field, Input, buttonStyles } from "../../components/ui";
import ProductPhoto from "../../components/ProductPhoto";
import { useUnsavedLeaveGuard } from "../../hooks/useUnsavedLeaveGuard";
import { confirmLeaveIfGuarded } from "../../lib/navigation-guard";
import { addETDays, etDateString, formatETDate } from "../../lib/timezone";
import { CountStepper, OfficeFields } from "./InventoryOrderSection";
import { adminFetch, safeExternalHref } from "./inventoryCompactHelpers";

const HOME = { product: "Inventory", equipment: "Equipment" };
const PHOTO_RELOAD_MS = 50 * 60 * 1000; // photo links work for an hour (server/services/item-asks.js)
const STATE = { open: "Asked", bought: "Bought", declined: "Not buying" };

// "today", "yesterday", "Dec 21", and the year once it is another one. Never "Dec" on one line and "21" on the next.
function day(value) {
  const now = new Date();
  const date = etDateString(new Date(value));
  if (date === etDateString(now)) return "today";
  if (date === etDateString(addETDays(now, -1))) return "yesterday";
  const year = date.slice(0, 4) === etDateString(now).slice(0, 4) ? {} : { year: "numeric" };
  return formatETDate(value, { month: "short", day: "numeric", ...year }).replaceAll(" ", "\u00a0");
}

// Whether the office already has it. An answered ask was not looked up, so it says nothing.
function whereItIs(ask) {
  if (ask.added) return `now in ${HOME[ask.kind]}`;
  return ask.status === "open" && ask.onFile ? `similar in ${HOME[ask.kind]}` : "";
}

function askSummary(ask, canAuthor) {
  const price = ask.priceCents != null && `$${(ask.priceCents / 100).toLocaleString("en-US", { minimumFractionDigits: ask.priceCents % 100 ? 2 : 0 })}${ask.quantity > 1 ? " each" : ""}`;
  return [ask.quantity > 1 && `Qty ${ask.quantity}`, price, canAuthor && whereItIs(ask)].filter(Boolean).join(" \u00b7 ");
}

const addedOn = (ask, canAuthor) => `Added ${day(ask.createdAt)}${canAuthor ? ` by ${String(ask.askedBy || "a tech").trim().split(/\s+/)[0]}` : ""}`;

const addLink = (ask, fromEquipment) => {
  const params = new URLSearchParams({ tab: ask.kind === "equipment" ? "assets" : "products", new: "1", name: ask.name, item_ask: ask.id, ...(ask.priceCents != null && { price: wordsOf(ask).price }), ...(fromEquipment && { from: "equipment" }) });
  return `/admin/${ask.kind === "equipment" ? "equipment" : "inventory"}?${params}`;
};

// The new-product form opened from an ask: its name to start with, the field that ties the save to the ask, and the way back
// to the list, where the item still has to be bought. Without an ask in the address all three do nothing.
export const NO_ASK = { name: "", fields: {}, backToList: () => {} };
export function useAskToAdd({ canAuthor, setShowAddForm, onSelectTab }) {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const itemAskId = canAuthor ? params.get("item_ask") : null;
  useEffect(() => { if (itemAskId) setShowAddForm(true); }, [itemAskId, setShowAddForm]);
  if (!itemAskId) return NO_ASK;
  const backToList = () => (params.get("from") === "equipment" ? navigate("/admin/equipment?tab=buy", { replace: true }) : onSelectTab("restock"));
  return { name: params.get("name") || "", fields: { itemAskId }, backToList };
}

const wordsOf = (ask) => ({ name: ask.name, quantity: ask.quantity, reason: ask.reason || "", price: ask.priceCents == null ? "" : (ask.priceCents / 100).toFixed(2), storeUrl: ask.storeUrl || "", deciding: ask.deciding === true });
// Only what changed: a list loaded before someone else's edit never puts the old words back.
const saveAsk = (ask, changes) => adminFetch(`/admin/inventory/item-asks/${ask.id}`, { method: "PUT", body: JSON.stringify(changes) });

// Edit, in the line's own place.
function EditAsk({ ask, onDone }) {
  const [form, setForm] = useState(() => wordsOf(ask));
  const opened = useRef(form);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  useUnsavedLeaveGuard(form !== opened.current);
  const set = (key) => (value) => setForm((was) => ({ ...was, [key]: value }));
  const save = async (event) => {
    event.preventDefault();
    setSaving(true);
    try {
      await saveAsk(ask, Object.fromEntries(Object.entries(form).filter(([key, value]) => value !== opened.current[key])));
      onDone(true);
    } catch (err) {
      setError(err.message);
      setSaving(false);
    }
  };
  return (
    <form className="col-span-full grid gap-3 py-2" aria-label={`Edit ${ask.name}`} onSubmit={save}>
      <Field label="What is it?"><Input value={form.name} maxLength={120} disabled={saving} onChange={(e) => set("name")(e.target.value)} /></Field>
      <div className="flex items-center justify-between gap-3">
        <span>How many</span>
        <CountStepper value={form.quantity} onChange={set("quantity")} disabled={saving} />
      </div>
      <Field label="What for (optional)"><Input value={form.reason} maxLength={500} disabled={saving} onChange={(e) => set("reason")(e.target.value)} /></Field>
      <OfficeFields value={form} onChange={setForm} disabled={saving} />
      {error && <ActionFeedback error>{error}</ActionFeedback>}
      <div className="grid grid-cols-2 gap-2">
        <Button variant="ghost" disabled={saving} onClick={() => onDone(false)}>Cancel</Button>
        <Button type="submit" variant="primary" loading={saving} disabled={saving || !form.name.trim()}>Save</Button>
      </div>
    </form>
  );
}

// What the office can open under a line: why, the photos, what is on file, and the rarer answers.
function OfficeDetail({ ask, busy, onAdd, onDecline, onEdit }) {
  const store = safeExternalHref(ask.storeUrl);
  const isOpen = ask.status === "open";
  // A bought one stays here until it is added, so a form closed without saving can be opened again.
  const canAdd = !ask.added && ask.status !== "declined";
  return (
    <div className="col-span-full grid gap-2 py-2 text-ink-secondary">
      {ask.reason && <div>{ask.reason}</div>}
      <StaffChatPhotos photos={ask.photos} />
      <ProductPhoto url={ask.picture} size={160} enlarge={ask.name} />
      {ask.onFile && <div>Similar in {HOME[ask.kind]}: {ask.onFile.name}.{ask.onFile.hidden && " Technicians cannot see it."}</div>}
      {(isOpen || canAdd) && (
        <div {...swipeHold(true)} className="u-edge-fade flex gap-2 overflow-x-auto [&>*]:shrink-0">
          {isOpen && store && <a href={store} target="_blank" rel="noopener noreferrer" aria-label={`Open the store for ${ask.name}`} className={buttonStyles({ variant: "ghost", className: "no-underline" })}>Store</a>}
          {isOpen && <Button variant="ghost" disabled={busy} onClick={onEdit}>Edit</Button>}
          {canAdd && <Button variant="ghost" disabled={busy} onClick={onAdd}>Add to {HOME[ask.kind]}</Button>}
          {isOpen && <Button variant="ghost" disabled={busy} onClick={onDecline}>Not buying</Button>}
        </div>
      )}
    </div>
  );
}

// The same 44px square a product line has: the ask's own photo, the stock picture for its name, or a plain sign for what kind of thing it is.
function AskPicture({ ask }) {
  const [photo] = ask.photos;
  if (photo) return <img src={photo.url} alt="" className="h-11 w-11 shrink-0 rounded-md object-cover" />;
  if (ask.picture) return <ProductPhoto url={ask.picture} size={44} />;
  const Icon = ask.kind === "equipment" ? Wrench : Package;
  return <span className="flex h-11 w-11 shrink-0 items-center justify-center text-ink-secondary"><Icon size={22} aria-hidden="true" /></span>;
}

// The one yellow button on a line: it is bought, or the office has decided to buy it.
function OfficeAnswer({ ask, busy, onAnswer, onMove }) {
  if (ask.deciding) return <Button variant="primary" disabled={busy} aria-label={`Move ${ask.name} to To buy`} onClick={() => onMove(ask)}>To buy</Button>;
  return <Button variant="primary" disabled={busy} aria-label={`Bought ${ask.name}`} onClick={() => onAnswer(ask, "bought")}>Bought</Button>;
}

// named: an alert opened the list for this ask, so it is open and in view.
function ItemAskRow({ ask, canAuthor, named, busy, onAnswer, onAdd, onDecline, onMove, onChanged }) {
  const [open, setOpen] = useState(named);
  const [editing, setEditing] = useState(false);
  const line = useRef(null);
  useEffect(() => {
    if (!named) return;
    setOpen(true);
    line.current?.scrollIntoView?.({ block: "nearest" });
  }, [named]);
  const summary = askSummary(ask, canAuthor);
  const words = (
    <span className="flex min-w-0 items-center gap-3">
      <AskPicture ask={ask} />
      <span className="block min-w-0">
        <span className={`block font-semibold ${open ? "" : "line-clamp-2"}`}>{ask.name}</span>
        {summary && <span className="block font-normal text-ink-secondary u-nums">{summary}</span>}
        <span className="block font-normal text-ink-secondary u-nums">{addedOn(ask, canAuthor)}</span>
      </span>
    </span>
  );
  return (
    <li ref={line} className="inv-line items-center" data-testid={`item-ask-${ask.id}`}>
      {canAuthor ? (
        <button type="button" className="inv-row-toggle u-focus-ring" aria-expanded={open} onClick={() => setOpen((was) => !was)}>{words}</button>
      ) : words}
      {canAuthor && ask.status === "open" ? (
        <OfficeAnswer ask={ask} busy={busy || editing} onAnswer={onAnswer} onMove={onMove} />
      ) : (
        <span className="text-ink-secondary">{STATE[ask.status]}{ask.closedAt ? ` ${day(ask.closedAt)}` : ""}</span>
      )}
      {canAuthor && open && !editing && <OfficeDetail ask={ask} busy={busy} onAdd={() => onAdd(ask)} onDecline={() => onDecline(ask)} onEdit={() => setEditing(true)} />}
      {editing && <EditAsk ask={ask} onDone={(saved) => { setEditing(false); if (saved) onChanged(); }} />}
    </li>
  );
}

export function ItemAskList({ asks, askId, canAuthor, askFirst, onChanged, showToast }) {
  const [busyId, setBusyId] = useState("");
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const hasPhotos = Boolean(asks?.some((ask) => ask.photos.length));
  const reload = useRef(onChanged);
  useEffect(() => { reload.current = onChanged; });
  useEffect(() => {
    if (!hasPhotos) return undefined;
    const timer = setInterval(() => reload.current(), PHOTO_RELOAD_MS);
    return () => clearInterval(timer);
  }, [hasPhotos]);
  if (!asks?.length) return null;
  const change = async (ask, send, done) => {
    setBusyId(ask.id);
    try {
      await send();
      showToast(done);
      return true;
    } catch (err) {
      showToast(`Failed: ${err.message}`);
      return false;
    } finally {
      setBusyId("");
      onChanged();
    }
  };
  const toAdd = (ask) => { if (confirmLeaveIfGuarded()) navigate(addLink(ask, pathname === "/admin/equipment")); };
  const answer = async (ask, action) => {
    const saved = await change(ask, () => adminFetch(`/admin/inventory/item-asks/${ask.id}/action`, { method: "POST", body: JSON.stringify({ action }) }),
      action === "bought" ? "Marked as bought." : "Taken off the list.");
    // A tool that is ours now goes in Equipment: its form opens with the name filled in.
    if (saved && action === "bought" && ask.kind === "equipment" && !ask.added) toAdd(ask);
  };
  const move = (ask) => change(ask, () => saveAsk(ask, { deciding: false }), "Moved to To buy.");
  const decline = async (ask) => {
    if (await askFirst(`Take ${ask.name} off the list? It cannot be reopened.`, { confirmLabel: "Not buying" })) await answer(ask, "decline");
  };
  return (
    <ul className="m-0 list-none border-0 border-b border-solid border-zinc-200 p-0" aria-label={canAuthor ? "Asked for, not listed" : "My asks, not listed"}>
      {asks.map((ask) => (
        <ItemAskRow key={ask.id} ask={ask} canAuthor={canAuthor} named={ask.id === askId} busy={busyId === ask.id}
          onAnswer={answer} onDecline={decline} onAdd={toAdd} onMove={move} onChanged={onChanged} />
      ))}
    </ul>
  );
}
