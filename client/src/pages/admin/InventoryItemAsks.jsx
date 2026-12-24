// admin-ui-standard: v1
// "Not listed? Ask for it" (owner 2026-12-23): a technician asks for something that is not in Inventory or Equipment, and
// the office's side of that ask, as its own kind of line on the Order list. Nothing here buys or adds anything by itself.
import { useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Camera, Package, Wrench } from "lucide-react";
import { PhotoTray, StaffChatPhotos, useDraftPhotos } from "../../components/admin/StaffChat";
import { ActionFeedback, Button, Field, Input, Radio } from "../../components/ui";
import { formatETDate } from "../../lib/timezone";
import { adminFetch as adminFetchFile } from "../../utils/admin-fetch";
import { uuid } from "../../utils/ibSession";
import { CountStepper, adminFetch } from "./inventoryCompactHelpers";

const KINDS = [["product", "Product"], ["equipment", "Equipment"]];
const HOME = { product: "Inventory", equipment: "Equipment" };
const STATE = { open: "Asked", bought: "Bought", declined: "Not buying" };
const MAX_PHOTOS = 4;

function KindPicker({ value, onChange, disabled }) {
  return (
    <div role="radiogroup" aria-label="Product or equipment" className="flex gap-6">
      {KINDS.map(([kind, label]) => (
        <label key={kind} className="flex min-h-11 items-center gap-2">
          <Radio name="item-ask-kind" value={kind} checked={value === kind} disabled={disabled} onChange={() => onChange(kind)} />
          {label}
        </label>
      ))}
    </div>
  );
}

function AddPhotos({ draft, disabled }) {
  const input = useRef(null);
  const pick = (event) => {
    const files = [...event.target.files];
    event.target.value = "";
    if (files.length) draft.add(files);
  };
  return (
    <div>
      <input ref={input} type="file" accept="image/*" multiple aria-label="Photos" className="hidden" onChange={pick} />
      <Button variant="ghost" disabled={disabled || draft.preparing || draft.photos.length >= MAX_PHOTOS} onClick={() => input.current?.click()}>
        <Camera size={18} aria-hidden="true" /> {draft.preparing ? "Adding photo…" : "Add a photo"}
      </Button>
      <PhotoTray photos={draft.photos} disabled={disabled} onRemove={draft.remove} />
    </div>
  );
}

// A failed send keeps everything. Sent again unchanged it keeps its id, so the office never gets it twice.
function useSendAsk(onSent, setError) {
  const [sending, setSending] = useState(false);
  const attempt = useRef({});
  const send = async (fields, photos) => {
    const words = JSON.stringify(fields);
    if (attempt.current.words !== words || attempt.current.photos !== photos) attempt.current = { id: uuid(), words, photos };
    const form = new FormData();
    form.append("clientId", attempt.current.id);
    Object.entries(fields).forEach(([key, value]) => form.append(key, value));
    photos.forEach((photo) => form.append("photos", photo.file));
    setSending(true);
    setError("");
    try {
      await adminFetchFile("/admin/inventory/item-asks", { method: "POST", body: form });
      onSent();
    } catch (err) {
      setError(err?.status < 500 ? err.message : "Not sent. Check your signal and tap Ask again.");
      setSending(false);
    }
  };
  return { sending, send };
}

// typed: the words in the search box, so nobody types them twice.
export function AskForm({ typed, onCancel, onSent }) {
  const [name, setName] = useState(typed);
  const [kind, setKind] = useState(""); // no default: a tool sent as a product would open the wrong form for the office
  const [count, setCount] = useState("1");
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const draft = useDraftPhotos(setError);
  const { sending, send } = useSendAsk(onSent, setError);
  const ready = name.trim() && kind && Number(count) >= 1 && !draft.preparing;
  return (
    <form className="grid gap-3" aria-label="Ask for something not listed"
      onSubmit={(e) => { e.preventDefault(); if (ready && !sending) send({ name: name.trim(), kind, quantity: count, reason: reason.trim() }, draft.photos); }}>
      <Field label="What is it?"><Input value={name} maxLength={120} disabled={sending} onChange={(e) => setName(e.target.value)} /></Field>
      <KindPicker value={kind} onChange={setKind} disabled={sending} />
      <div className="flex items-center justify-between gap-3">
        <span>How many</span>
        <CountStepper value={count} onChange={setCount} disabled={sending} />
      </div>
      <Field label="Why (optional)"><Input value={reason} maxLength={500} disabled={sending} onChange={(e) => setReason(e.target.value)} /></Field>
      <AddPhotos draft={draft} disabled={sending} />
      {error && <ActionFeedback error>{error}</ActionFeedback>}
      <div className="grid grid-cols-2 gap-2">
        <Button variant="ghost" disabled={sending} onClick={onCancel}>Cancel</Button>
        <Button type="submit" variant="primary" disabled={sending || !ready}>{sending ? "Asking…" : "Ask"}</Button>
      </div>
    </form>
  );
}

const day = (value) => formatETDate(value, { month: "short", day: "numeric" });

function askSummary(ask, canAuthor) {
  const who = canAuthor && String(ask.askedBy || "A tech").trim().split(/\s+/)[0];
  return [`${ask.quantity}`, who, day(ask.createdAt), canAuthor && `${ask.added ? "now" : "not"} in ${HOME[ask.kind]}`].filter(Boolean).join(" \u00b7 ");
}

function onFileText({ onFile, kind }) {
  return `Similar in ${HOME[kind]}: ${onFile.name}.${onFile.hidden ? " Technicians cannot see it." : ""}`;
}

const addLink = (ask) => {
  const params = new URLSearchParams({ tab: ask.kind === "equipment" ? "assets" : "products", new: "1", name: ask.name, item_ask: ask.id });
  return `/admin/${ask.kind === "equipment" ? "equipment" : "inventory"}?${params}`;
};

// The new-product form opened from an ask: its name to start with, the field that ties the save to the ask, and the way back
// to the list, where the item still has to be bought. Without an ask in the address all three do nothing.
export const NO_ASK = { name: "", fields: {}, backToList: () => {} };
export function useAskToAdd({ canAuthor, setShowAddForm, onSelectTab }) {
  const [params] = useSearchParams();
  const itemAskId = canAuthor ? params.get("item_ask") : null;
  useEffect(() => { if (itemAskId) setShowAddForm(true); }, [itemAskId, setShowAddForm]);
  if (!itemAskId) return NO_ASK;
  return { name: params.get("name") || "", fields: { itemAskId }, backToList: () => onSelectTab("restock") };
}

// What the office can open under a line: why, the photos, what is on file, and the two rarer answers.
function OfficeDetail({ ask, busy, onAdd, onDecline }) {
  return (
    <div className="col-span-full grid gap-2 py-2 text-ink-secondary">
      {ask.reason && <div>{ask.reason}</div>}
      <StaffChatPhotos photos={ask.photos} />
      {ask.onFile && <div>{onFileText(ask)}</div>}
      {ask.status === "open" && (
        <div className="flex gap-2">
          {!ask.added && <Button variant="secondary" disabled={busy} onClick={onAdd}>Add to {HOME[ask.kind]}</Button>}
          <Button variant="secondary" disabled={busy} onClick={onDecline}>Not buying</Button>
        </div>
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

function ItemAskRow({ ask, canAuthor, busy, onAnswer, onAdd, onDecline }) {
  const [open, setOpen] = useState(false);
  const words = (
    <span className="flex min-w-0 items-center gap-3">
      <AskPicture ask={ask} />
      <span className="block min-w-0">
        <span className="block font-semibold line-clamp-2">{ask.name}</span>
        <span className="block font-normal text-ink-secondary u-nums">{askSummary(ask, canAuthor)}</span>
      </span>
    </span>
  );
  return (
    <li className="inv-line items-center" data-testid={`item-ask-${ask.id}`}>
      {canAuthor ? (
        <button type="button" className="inv-row-toggle u-focus-ring" aria-expanded={open} onClick={() => setOpen((was) => !was)}>{words}</button>
      ) : words}
      {canAuthor && ask.status === "open" ? (
        <Button variant="primary" disabled={busy} aria-label={`Bought ${ask.name}`} onClick={() => onAnswer(ask, "bought")}>Bought</Button>
      ) : (
        <span className="text-ink-secondary">{STATE[ask.status]}{ask.closedAt ? ` ${day(ask.closedAt)}` : ""}</span>
      )}
      {canAuthor && open && <OfficeDetail ask={ask} busy={busy} onAdd={() => onAdd(ask)} onDecline={() => onDecline(ask)} />}
    </li>
  );
}

export function ItemAskList({ asks, canAuthor, askFirst, onChanged, showToast }) {
  const [busyId, setBusyId] = useState("");
  const navigate = useNavigate();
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
        <ItemAskRow key={ask.id} ask={ask} canAuthor={canAuthor} busy={busyId === ask.id}
          onAnswer={answer} onDecline={decline} onAdd={() => navigate(addLink(ask))} />
      ))}
    </ul>
  );
}
