// admin-ui-standard: v1
// Diagnose (owner 2026-12-27): photos of one problem become a short list to check by hand, and each name opens what to do about it.
// Names, signs and amounts are the approved library's and the approved answers' own, never the model's. A read is paid, so it starts
// only with Diagnose. Staff only; for now only the owner's login has it.
import React, { useEffect, useRef, useState } from "react";
import { useSendAsk } from "../../hooks/useSendAsk";
import { adminFetch } from "../../lib/adminFetch";
import { dropWaiting, keepPhotos, photoOwner, waitingPhotos } from "../../lib/diagnose-waiting";
import { keepVisitPick, visitPicks } from "../../lib/visit-rates";
import { uuid } from "../../utils/ibSession";
import { OrderControl } from "../schedule/StockOrderRow";
import { useStockOrders } from "../schedule/StockOrders";
import YearUse from "../admin/YearUse";
import { PestPhotoThumb } from "../tech/PestPhotos";
import { ActionFeedback, Button } from "../ui";
import DiagnoseAnswer from "./DiagnoseAnswer";
import { PhotoTile, Photos, useDiagnosis } from "./DiagnoseSheet";
import { Found, GRASSES, LabelJob } from "./IdentifySheet";
import SheetRows, { InfoSheet, OpenRow, RowCard } from "./SheetRows";

const MAX = 5;
const NOT_SURE = "not-sure";
const RED = { color: "var(--waves-ring-alert)" };

async function readPhotos(photos, ask) {
  // A label already read is checked again by its words, never by a second paid read.
  const body = ask.label ? ask : { ...ask, images: photos.map(({ data, mediaType }) => ({ data, mediaType })) };
  const res = await adminFetch("/tech/snap-id/read", { method: "POST", body }).catch(() => { throw Object.assign(new Error("Check your connection and try again."), { noSignal: true }); });
  const answer = await res.json().catch(() => ({}));
  if (!res.ok || !answer.result) throw Object.assign(new Error(answer.error || "Could not read the photos. Try again."), { signedOut: res.status === 401 });
  return { ...answer, shownAt: Date.now() };
}

// The photos of a read with no signal wait on this phone. They are read once the signal is back, or when Diagnose is next opened here.
// Diagnose was already tapped for them, and each try is one read.
function useWaiting(ask, { photos, busy, diagnose }) {
  const place = { visitId: ask.visitId, line: ask.line };
  const now = useRef({});
  now.current = { photos, busy, diagnose, ask };
  useEffect(() => {
    let here = true;
    const readWaiting = async () => {
      const waiting = await waitingPhotos(place).catch(() => []);
      const { photos: shown, busy: working, diagnose: read, ask: current } = now.current;
      // Photos added since wait for their own tap on Diagnose.
      const same = !shown.length || shown.map(({ id }) => id).join() === waiting.map(({ id }) => id).join();
      if (here && waiting.length && same && !working) read(current, waiting);
    };
    readWaiting();
    window.addEventListener("online", readWaiting);
    return () => { here = false; window.removeEventListener("online", readWaiting); };
  }, [place.visitId, place.line]);
}

// Once the server has answered, even with a no, another try is another tap: it can be another paid read. Only a sign-in that ran out keeps
// them waiting, since nothing was read.
async function readOrKeep(photos, ask) {
  if (ask.label) return readPhotos(photos, ask);
  const owner = photoOwner();
  try {
    const answer = await readPhotos(photos, ask);
    await dropWaiting(ask);
    return answer;
  } catch (err) {
    if (!err.noSignal && !err.signedOut) await dropWaiting(ask);
    if (err.noSignal && await keepPhotos(ask, photos, owner)) throw new Error("No signal. The photos wait on this phone. Open Diagnose here again to read them.", { cause: err });
    throw err;
  }
}

// Kept beside the read: what was tapped, how fast, and what was used. A note that does not land never stops the work.
// One at a time, so the last tap is what stays.
let lastNote = Promise.resolve();
const noteRead = ({ id }, body) => {
  lastNote = lastNote.then(() => (id ? adminFetch(`/tech/snap-id/read/${id}`, { method: "PATCH", body }).then((res) => res.ok, () => false) : false));
  return lastNote;
};

// Use: the products start on the visit's finish screen, which works out its own amount from the sprayer and the area; the technician
// sets what really went down. The strength here is never carried over: it can pass the label's limit on that visit.
function UseButton({ visitId, line, slug, use, onUse }) {
  const ids = use.products.map(({ id }) => id);
  const [used, setUsed] = useState(() => ids.every((id) => visitPicks(visitId, line).includes(String(id).toLowerCase())));
  const tap = () => {
    ids.forEach((id) => keepVisitPick(visitId, line, id, !used, slug));
    onUse(!used);
    setUsed(!used);
  };
  return <Button className="min-h-11 flex-1" variant={used ? "row" : "primary"} onClick={tap}>{used ? "Added" : "Use"}</Button>;
}

const NO_PHOTOS = [];
// Equipment we do not have, or a product with no stock unit: one goes on the Order list by its name. `tries`: by name, what was sent
// since the read, so a closed row opens with it still said and a second try is the same ask.
function AskButton({ item: { kind, name, asked }, tries, isAdmin, className }) {
  if (!tries.has(name)) tries.set(name, { current: {}, sent: false });
  const tried = tries.get(name);
  const [error, setError] = useState("");
  const [now, setNow] = useState(tried.sent);
  const { sending, send } = useSendAsk(() => { tried.sent = true; setNow(true); }, setError, tried);
  if (asked || now) return <span role="status" className="text-14 text-ink-secondary">{asked || (isAdmin ? "On the list" : "Asked")}</span>;
  const verb = isAdmin ? "Order" : "Ask";
  return <div className={className}>
    {error && <div role="alert" className="mb-2 text-14" style={RED}>{error}</div>}
    <Button variant="row" className="min-h-11 w-full" loading={sending} disabled={sending} aria-label={`${verb} ${name}`} onClick={() => send({ name, kind, quantity: 1, reason: "From Diagnose" }, NO_PHOTOS)}>{verb}</Button>
  </div>;
}

function OrderButton({ product, ordersReadAt, named, ask }) {
  const stockOrders = useStockOrders();
  if (product.order?.byName) return ask({ kind: "product", name: product.name, asked: product.order.onList }, "flex-1");
  if (!stockOrders || !product.order) return null;
  const item = { productId: product.id, name: product.name, order: product.order, ordersReadAt };
  const state = stockOrders.stateOf(item);
  const said = state.error || (!state.order?.request && state.order?.onList);
  return (
    <div className="flex flex-1 items-center justify-center gap-2">
      {named && <span className="min-w-0 flex-1">{product.name}</span>}
      {said && <span role={state.error ? "alert" : undefined} style={state.error ? RED : undefined}>{said}</span>}
      <OrderControl item={item} state={state} stockOrders={stockOrders} variant="row" className={named ? undefined : "w-full flex-1"} />
    </div>
  );
}

function Actions({ part, better, visitId, line, slug, readAt, onUse, ask }) {
  const single = part.products.length === 1;
  return <>
    {part.products.map(({ id, yearUse }) => <YearUse key={id} yearUse={yearUse} red="var(--waves-ring-alert)" muted="inherit" />)}
    <div className={single ? "mt-3 flex items-center gap-2" : "mt-3 space-y-2"}>
      {!better && visitId && <UseButton visitId={visitId} line={line} slug={slug} use={part} onUse={onUse} />}
      {part.products.map((product) => <OrderButton key={product.id} product={product} ordersReadAt={readAt} named={!single} ask={ask} />)}
    </div>
  </>;
}

// A technician's question goes to Message office with the photos and the names. The owner's own is only kept.
function AskAdam({ read, photos, about, stopKey, isAdmin }) {
  const [state, setState] = useState("");
  const clientId = useRef(uuid());
  const send = async () => {
    const form = new FormData();
    form.append("clientId", clientId.current);
    form.append("body", `Diagnose: ${about}`);
    if (stopKey) form.append("stopKey", stopKey);
    photos.slice(0, 4).forEach(({ file }) => form.append("photos", file));
    return adminFetch("/tech/office-chat", { method: "POST", body: form }).then((res) => res.ok, () => false);
  };
  const ask = async () => {
    setState("busy");
    setState(await (isAdmin ? noteRead(read, { ownerSlug: read.tapped }) : send()) ? "done" : "failed");
  };
  if (isAdmin && !read.id) return <div role="alert" className="mt-3" style={RED}>This read was not saved.</div>;
  if (state === "done") return <div role="status" className="mt-3 font-medium">{isAdmin ? "Saved" : "Sent to Adam"}</div>;
  return <>
    {state === "failed" && <div role="alert" className="mt-3" style={RED}>{isAdmin ? "Not saved. Try again." : "Not sent. Try again."}</div>}
    <Button className="mt-3 min-h-11 w-full" loading={state === "busy"} disabled={state === "busy"} onClick={ask}>{isAdmin ? "Save" : "Ask Adam"}</Button>
  </>;
}

function Rows({ read, photos, visitId, line, isAdmin }) {
  const { result: { rows, open: opened }, readAt, shownAt } = read;
  const [open, setOpen] = useState(opened);
  const timed = useRef(false);
  const used = useRef(new Set());
  const tries = useRef(new Map());
  const use = (slug, on) => {
    used.current[on ? "add" : "delete"](slug);
    // Two names can share a product: one taken back is off both.
    const picked = visitPicks(visitId, line);
    const still = rows.filter((row) => used.current.has(row.slug) && row.answer.use.products.every(({ id }) => picked.includes(String(id).toLowerCase())));
    used.current = new Set(still.map((row) => row.slug));
    noteRead(read, { used: [...used.current] });
  };
  const tap = (slug) => {
    setOpen(open === slug ? null : slug);
    if (open === slug) return;
    noteRead(read, { tapped: slug, ...(!timed.current && { seconds: (Date.now() - shownAt) / 1000 }) });
    timed.current = true;
  };
  const names = rows.map(({ name }) => name).join(", ") || "nothing on the list fits";
  const order = (item, className) => <AskButton item={item} tries={tries.current} isAdmin={isAdmin} className={className} />;
  const ask = (slug, about) => <AskAdam read={{ ...read, tapped: slug }} photos={photos} about={about} stopKey={visitId && `row:${visitId}`} isAdmin={isAdmin} />;
  return (
    <RowCard>
      {rows.map(({ slug, name, note, photo, caution, answer }) => (
        <OpenRow key={slug} picture={photo && <PestPhotoThumb photo={photo} size="large" />} name={name} note={note} expanded={open === slug} onOpen={() => tap(slug)}>
          <div className="px-4 pb-4">
            {caution && <div className="mb-3">{caution}</div>}
            <DiagnoseAnswer answer={answer} order={order} actions={(part, better) => <Actions part={part} better={better} visitId={visitId} line={line} slug={slug} readAt={readAt} onUse={(on) => use(slug, on)} ask={order} />} />
            {(isAdmin || answer.answer === "adam") && ask(slug, name)}
          </div>
        </OpenRow>
      ))}
      <OpenRow name="Not sure" expanded={open === NOT_SURE} onOpen={() => tap(NOT_SURE)}><div className="px-4 pb-4">{ask(NOT_SURE, `not sure. ${names}`)}</div></OpenRow>
    </RowCard>
  );
}

const SEEN_GRASSES = { ...GRASSES, mixed: "more than one kind" };
// What the photos show, under the photo and the one thing to check by hand. `lawnGrass`: the one the lawn answers are for.
function Answer({ read, photos, visitId, line, isAdmin }) {
  const { shows, rows, text, grass: seen, lawnGrass } = read.result;
  if (text) return <Found result={{ ...text, summary: null }} />;
  const safety = rows.filter((row) => row.safety);
  return <>
    {shows === "unreadable" && <ActionFeedback error>Could not see enough. Take closer photos.</ActionFeedback>}
    {shows === "nothing_wrong" && <ActionFeedback>Nothing wrong in these photos.</ActionFeedback>}
    {safety.length > 0 && <div role="alert" className="space-y-2 text-14" style={RED}>{safety.map((row) => <div key={row.slug}><strong>{row.name}:</strong> {row.safety}</div>)}</div>}
    {lawnGrass && SEEN_GRASSES[seen] && seen !== lawnGrass && <ActionFeedback error>{`Check the grass. It looks like ${SEEN_GRASSES[seen]}.`}</ActionFeedback>}
    <Rows read={read} photos={photos} visitId={visitId} line={line} isAdmin={isAdmin} />
  </>;
}

const headingOf = ({ check, rows }) => check || (rows.length ? "Compare the pictures" : "Nothing on the list fits");

// Before a read: the photos and its two buttons. After one: the photo beside what to check by hand.
function PhotoPicker({ photos, busy, read, onAdd, onRemove, onRead }) {
  const input = useRef(null);
  const onFiles = (event) => {
    const files = [...event.target.files];
    event.target.value = "";
    if (files.length) onAdd(files);
  };
  const beside = read?.result.shows === "problem";
  const add = photos.length < MAX && <Button variant={beside ? "row" : "primary"} className="min-h-11 w-full" loading={busy === "add"} disabled={Boolean(busy)} onClick={() => input.current.click()}>Add photo</Button>;
  return <>
    {/* No capture on the input, so a phone offers its camera and its photos. */}
    <input ref={input} type="file" accept="image/*" multiple aria-label="Photos to diagnose" hidden onChange={onFiles} />
    {beside ? <div className="grid grid-cols-3 gap-3">
      <PhotoTile photo={photos[0]} number={1} onRemove={photos.length === 1 && !busy && onRemove} />
      <div className="col-span-2 flex flex-col justify-between gap-2"><h3 className="m-0 text-18 font-medium">{headingOf(read.result)}</h3>{add}</div>
      {photos.length > 1 && <div className="col-span-3"><Photos photos={photos} onRemove={!busy && onRemove} /></div>}
    </div> : <>{add}{photos.length > 0 && <Photos photos={photos} onRemove={!busy && onRemove} />}</>}
    {photos.length > 0 && !read && <Button className="w-full" loading={busy === "read"} disabled={Boolean(busy)} onClick={onRead}>{busy === "read" ? "Reading" : "Diagnose"}</Button>}
  </>;
}

/** `line`: the service line it was opened from. `visitId` and `grass`: the stop's own; off a stop there is no Use. */
export default function PhotoDiagnosis({ line = "", grass = "st_augustine", visitId = null, isAdmin = false, other, layer, onClose }) {
  const lawnGrass = (line === "lawn" && grass) || "";
  const diagnosis = useDiagnosis(readOrKeep);
  const { photos, busy, error, answer: read, add, remove, diagnose } = diagnosis;
  const [job, setJob] = useState({ serviceType: line, grassType: visitId ? "" : lawnGrass });
  const ask = { line, grassType: lawnGrass, ...(visitId && { visitId }) };
  useWaiting(ask, diagnosis);
  const answers = useRef(null);
  useEffect(() => { if (read) answers.current?.focus({ preventScroll: true }); }, [read]);
  return (
    <InfoSheet title="Diagnose" layer={layer} onClose={onClose}>
      <PhotoPicker photos={photos} busy={busy} read={read} onAdd={add} onRemove={(id) => { dropWaiting(ask); remove(id); }} onRead={() => diagnose(ask)} />
      {error && <ActionFeedback error>{error}</ActionFeedback>}
      <div ref={answers} tabIndex={-1} aria-live="polite" className="space-y-5 outline-none empty:hidden">{read && <Answer key={read.shownAt} read={read} photos={photos} visitId={visitId} line={line} isAdmin={isAdmin} />}</div>
      {/* On a visit the read already checked the label for that visit, unless its service or its grass is not known. */}
      {read?.result.pickJob && <SheetRows title="Check for" lines={[<LabelJob key="job" job={job} known={read.result.pickJob} onJob={setJob} onCheck={() => diagnose({ ...ask, label: { name: read.result.text.name, text: read.result.text.extractedText }, labelJob: { line: job.serviceType, grassType: job.grassType } })} />]} />}
      {read && other}
    </InfoSheet>
  );
}
