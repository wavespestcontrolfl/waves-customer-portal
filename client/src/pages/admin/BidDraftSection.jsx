// admin-ui-standard: v1
import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  ActionFeedback, Badge, Button, CloseButton, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input, Tab, TabList, TabPanel, Tabs, Textarea,
} from "../../components/ui";
import { buttonStyles } from "../../components/ui/Button";
import PdfViewer from "../../components/PdfViewer";
import { adminFetch } from "../../lib/adminFetch";
import { dueText } from "./bidWords";

// An open bid's draft: Draft reads the bid's emails and files (one paid read per tap), then Missing, Answers and Rules show what the
// agency asks for, each with its page. The server fills answers from signed-off kit items only. Nothing here is sent.

const POLL_MS = 4000;
const DONE = "Done";
const PRICE = /^\$?\d[\d,]*(\.\d{1,2})?$/;
const STEP_LABEL = { price: "Price", write: "Write", done: "Done" };
const ROW = "flex items-center justify-between gap-3 border-b-hairline border-zinc-200 py-3 last:border-b-0";

async function draftApi(bidId, path = "", options = {}) {
  const res = await adminFetch(`/admin/bid-desk/${bidId}/draft${path}`, options);
  if (res.ok && path.startsWith("/packet")) return res.blob();
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || "That did not work. Try again.");
  return body;
}

const stem = (name) => name.replace(/\.[^.]+$/, "").toLowerCase();
const fileText = (name) => name.replace(/^(Email, .*)\.txt$/, "$1");

// "p. 9" is a page of the main document (the longest file); a page of any other file carries that file's name.
function pageText(entry, documents) {
  const file = documents[entry.document - 1];
  if (file?.words) return fileText(file.name); // an email, a Word or an Excel file has no pages of its own
  if (!entry.page) return "";
  const main = documents.every((doc) => doc === file || (doc.pages || 0) < (file.pages || 0));
  return main ? `p. ${entry.page}` : `${file.name.replace(/\.pdf$/i, "")} p. ${entry.page}`;
}

function FileRow({ name, onRemove }) {
  return (
    <li className={ROW}>
      <span className="min-w-0 break-words text-ui-body">{name}</span>
      <CloseButton label={`Remove ${name}`} className="shrink-0" onClick={onRemove} />
    </li>
  );
}

function Missing({ rows, documents, busy, onWrite, onDone }) {
  return (
    <ul className="m-0 list-none p-0">
      {rows.map((row) => (
        <li key={row.id} className={ROW}>
          <div className="min-w-0 text-ui-body">
            <div className="break-words font-medium text-zinc-900">{row.name}</div>
            {row.fact && <div className={row.alert ? "text-alert-fg" : "text-ink-secondary"}>{row.fact}</div>}
            <div className="break-words text-ink-secondary">{pageText(row, documents)}</div>
          </div>
          {row.step === "kit" ? (
            <Link className={buttonStyles({ density: "comfortable", className: "shrink-0 no-underline" })} aria-label={`Kit: ${row.name}`} to={`/admin/bids?tab=kit&item=${encodeURIComponent(row.kit_item)}`}>Kit</Link>
          ) : (
            <Button className="shrink-0" disabled={busy} aria-label={`${STEP_LABEL[row.step]}: ${row.name}`} onClick={() => (row.step === "done" ? onDone(row) : onWrite(row))}>{STEP_LABEL[row.step]}</Button>
          )}
        </li>
      ))}
    </ul>
  );
}

// Saved when the operator leaves the field. What they typed stays if the save fails, and typing that is newer than the save
// (neither what the server had nor what was sent) is never replaced by the reply.
function AnswerField({ row, documents, onSave, onDirty }) {
  const [value, setValue] = useState(row.value);
  const dirty = value !== row.value;
  const settled = useRef([row.value]);
  useEffect(() => {
    const old = settled.current;
    settled.current = [row.value];
    setValue((cur) => (old.includes(cur) ? row.value : cur));
  }, [row.value]);
  useEffect(() => { onDirty(row.id, dirty); return () => onDirty(row.id, false); }, [dirty, onDirty, row.id]);
  const leave = () => {
    // Emptying a field that was not typed by hand puts the kit's (or the draft's) words back.
    const next = value.trim() || (row.source === "typed" ? "" : row.value);
    setValue(next);
    if (next === row.value) return;
    settled.current = [row.value, next];
    onSave(row.id, next);
  };
  const props = { value, maxLength: 12000, onChange: (event) => setValue(event.target.value), onBlur: leave };
  return (
    <Field id={`bid-draft-${row.id}`} label={[row.name, pageText(row, documents)].filter(Boolean).join(" · ")} className={row.long ? "md:col-span-2" : ""}>
      {row.long ? <Textarea rows={7} {...props} /> : <Input {...props} />}
    </Field>
  );
}

function Answers({ rows, documents, busy, onSave, onDirty }) {
  const typed = rows.filter((row) => row.source !== "paper" && row.source !== "done");
  const papers = rows.filter((row) => !typed.includes(row));
  return (
    <>
      <div className="grid gap-4 md:grid-cols-2">
        {typed.map((row) => <AnswerField key={row.id} row={row} documents={documents} onSave={onSave} onDirty={onDirty} />)}
      </div>
      <ul className="m-0 mt-2 list-none p-0">
        {papers.map((row) => (
          <li key={row.id} className={ROW}>
            <div className="min-w-0 text-ui-body">
              <div className="break-words font-medium text-zinc-900">{row.name}</div>
              <div className="break-words text-ink-secondary">{[row.value, pageText(row, documents)].filter(Boolean).join(" · ")}</div>
            </div>
            {row.source === "done" && <Button variant="ghost" className="shrink-0" disabled={busy} aria-label={`Undo: ${row.name}`} onClick={() => onSave(row.id, "")}>Undo</Button>}
          </li>
        ))}
      </ul>
    </>
  );
}

function Rules({ rows, documents }) {
  return (
    <ul className="m-0 list-none p-0">
      {rows.map((rule, index) => (
        <li key={`${rule.label}-${index}`} className={ROW}>
          <div className="min-w-0 text-ui-body">
            <div className="break-words text-ink-secondary">{rule.label}</div>
            <div className={`break-words font-medium ${rule.required ? "text-warn-fg" : "text-zinc-900"}`}>{rule.value}</div>
          </div>
          <span className="max-w-[45%] shrink-0 break-words text-right text-ui-body text-ink-secondary">{pageText(rule, documents)}</span>
        </li>
      ))}
    </ul>
  );
}

// The field locks and the dialog stays open while it saves, so neither a change made meanwhile nor a failed save loses the text.
function WriteDialog({ row, busy, error, onClose, onSave, onDirty }) {
  const [value, setValue] = useState(row.start || "");
  const typed = Boolean(value.trim()) && value !== row.start;
  useEffect(() => { onDirty("write", typed); return () => onDirty("write", false); }, [onDirty, typed]);
  const close = () => { if (!busy) onClose(); };
  const price = row.step === "price";
  const ready = price ? PRICE.test(value.trim()) : Boolean(value.trim());
  return (
    <Dialog open onClose={close} size="sm">
      <DialogHeader onClose={close}><DialogTitle>{row.name}</DialogTitle></DialogHeader>
      <DialogBody>
        <Field id="bid-draft-write" label={price ? "Dollars" : "Answer"}>
          {price
            ? <Input inputMode="decimal" disabled={busy} value={value} onChange={(event) => setValue(event.target.value)} />
            : <Textarea rows={row.start ? 12 : 5} maxLength={12000} disabled={busy} value={value} onChange={(event) => setValue(event.target.value)} />}
        </Field>
        {error && <ActionFeedback error className="mt-3">{error}</ActionFeedback>}
      </DialogBody>
      <DialogFooter><Button disabled={busy || !ready} onClick={() => onSave(row.id, price ? `$${value.trim().replace(/^\$/, "")}` : value.trim())}>Save</Button></DialogFooter>
    </Dialog>
  );
}

// Preview is the real file. Approve holds only for the packet as it stands: any change brings it back. Nothing here is sent.
function PacketBar({ draft, open, dueAt, locked, onPreview, onPrices, onApprove, onSubmitted }) {
  const { packet, missing } = draft;
  return (
    <>
      <div className="mb-3 flex gap-2">
        <Button disabled={locked} onClick={onPreview}>Preview</Button>
        {packet.prices_file_name && <Button disabled={locked} onClick={onPrices}>Prices</Button>}
        {open && !packet.approved && <Button disabled={locked || missing.length > 0} onClick={onApprove}>Approve</Button>}
        {open && packet.approved && <Button disabled={locked} onClick={onSubmitted}>Submitted</Button>}
      </div>
      {open && packet.approved && (
        <div className="mb-3 text-ui-body text-warn-fg">
          <p className="m-0">Not turned in yet.{dueAt ? ` Due ${dueText(dueAt)}.` : ""}</p>
          {packet.by_hand.length > 0 && <p className="m-0 break-words">Not in the packet: {packet.by_hand.join(", ")}.</p>}
        </div>
      )}
    </>
  );
}

function DraftTabs({ draft, busy, onWrite, onSave, onDirty }) {
  const [tab, setTab] = useState("missing");
  const { documents, missing, answers, rules } = draft;
  const shown = tab === "missing" && !missing.length ? "answers" : tab;
  return (
    <Tabs value={shown} onValueChange={setTab}>
      <TabList aria-label="Draft">
        {missing.length > 0 && <Tab value="missing">Missing {missing.length}</Tab>}
        <Tab value="answers">Answers</Tab>
        <Tab value="rules">Rules</Tab>
      </TabList>
      <TabPanel value="missing"><Missing rows={missing} documents={documents} busy={busy} onWrite={onWrite} onDone={(row) => onSave(row.id, DONE)} /></TabPanel>
      <TabPanel value="answers" keepMounted><Answers rows={answers} documents={documents} busy={busy} onSave={onSave} onDirty={onDirty} /></TabPanel>
      <TabPanel value="rules"><Rules rows={rules} documents={documents} /></TabPanel>
    </Tabs>
  );
}

// The files the next Draft would read: the bid's emails and files, less any taken off, and the ones just added.
function useFiles(draft) {
  const [added, setAdded] = useState([]);
  const [removed, setRemoved] = useState([]);
  const emailed = draft.files.filter((file) => !removed.includes(file.id));
  const readBefore = new Set((draft.documents || []).flatMap((doc) => doc.attachment_ids));
  const unread = emailed.some((file) => !readBefore.has(file.id));
  const lost = (draft.documents || []).filter((doc) => !doc.attachment_ids.length && !added.some((file) => file.name === doc.name));
  return {
    added, emailed, lost,
    due: !draft.missing || draft.status === "failed" || added.length > 0 || unread,
    add: (list) => setAdded((cur) => [...cur, ...list]),
    drop: (file) => setAdded((cur) => cur.filter((entry) => entry !== file)),
    // It stays named until the same file is added in a kind Draft can open.
    unreadable: (draft.unreadable || []).filter((name) => ![...(draft.documents || []), ...added].some((file) => stem(file.name) === stem(name))),
    remove: (id) => setRemoved((cur) => [...cur, id]),
    clear: () => setAdded([]),
  };
}

// Draft waits for typing to be saved: a new read may drop the question it answers, and only saved answers are carried over.
function DraftFiles({ files, reading, busy, unsaved, onDraft }) {
  const input = useRef(null);
  const count = files.emailed.length + files.added.length;
  if (reading) return <div role="status" className="mb-3"><Badge tone="accent" active>Reading</Badge></div>;
  return (
    <>
      <div className="mb-3 flex gap-2">
        {files.due && count > 0 && <Button disabled={busy || unsaved} onClick={onDraft}>Draft</Button>}
        <Button disabled={busy} onClick={() => input.current.click()}>Add files</Button>
        <input ref={input} type="file" accept="application/pdf,.pdf,.docx,.xlsx,.txt,.csv" multiple aria-label="Bid files" className="hidden" onChange={(event) => { files.add(Array.from(event.target.files || [])); event.target.value = ""; }} />
      </div>
      {files.due && count > 0 && (
        <ul className="m-0 mb-3 list-none p-0">
          {files.emailed.map((file) => <FileRow key={file.id} name={fileText(file.name)} onRemove={() => files.remove(file.id)} />)}
          {files.added.map((file, index) => <FileRow key={`${file.name}-${index}`} name={file.name} onRemove={() => files.drop(file)} />)}
        </ul>
      )}
      {files.due && count > 0 && files.lost.length > 0 && <p className="mb-3 text-ui-body text-warn-fg">Add {files.lost.map((doc) => doc.name).join(", ")} again, or the new draft leaves it out.</p>}
      {files.unreadable.length > 0 && <p className="mb-3 break-words text-ui-body text-warn-fg">Draft cannot open {files.unreadable.join(", ")}. Add {files.unreadable.length > 1 ? "them as PDFs" : "it as a PDF"}.</p>}
    </>
  );
}

// Asks again while a read runs. One failed look is not an error: the next one may answer. A reply
// that comes after the read ended is dropped, so it cannot undo a save made since.
function usePoll(bidId, reading, setDraft) {
  useEffect(() => {
    if (!reading) return undefined;
    let live = true;
    const timer = setInterval(async () => {
      try {
        const next = (await draftApi(bidId)).draft;
        if (live) setDraft(next);
      } catch { /* the next look may answer */ }
    }, POLL_MS);
    return () => { live = false; clearInterval(timer); };
  }, [bidId, reading, setDraft]);
}

// `onSubmitted(say)` is the page's own save: it answers true once the bid is marked, or says why not.
export default function BidDraftSection({ bidId, dueAt, bidStatus, initial, onDirtyChange, onSubmitted, onRead }) {
  const [draft, setDraft] = useState(initial);
  const [writing, setWriting] = useState(null);
  const [busy, setBusy] = useState(false);
  const [unsaved, setUnsaved] = useState(false);
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState("");
  const files = useFiles(draft);
  const dirtyIds = useRef(new Set());
  const reading = draft.status === "reading";
  usePoll(bidId, reading, setDraft);
  // Added files stay on the list until a read of them succeeds, so trying again after a failure reads them too.
  const wasReading = useRef(reading);
  useEffect(() => {
    if (wasReading.current && draft.status === "ready") { files.clear(); onRead?.(); }
    wasReading.current = reading;
  }, [reading]);
  const onDirty = useCallback((id, dirty) => {
    if (dirty) dirtyIds.current.add(id); else dirtyIds.current.delete(id);
    setUnsaved(dirtyIds.current.size > 0);
    onDirtyChange(dirtyIds.current.size > 0);
  }, [onDirtyChange]);

  // One at a time and in order, so an earlier reply can never land on top of a later save.
  const queue = useRef(Promise.resolve());
  const refresh = async () => setDraft((await draftApi(bidId)).draft);
  const run = (work, { keepError = false } = {}) => {
    queue.current = queue.current.then(async () => {
      setBusy(true);
      if (!keepError) setError("");
      try { await work(); } catch (err) { setError(err.message); } finally { setBusy(false); }
    });
    return queue.current;
  };
  // A new due date can outlast a kit paper, so what counts as answered is worked out again. A page reload is too: it asks in
  // turn after any save, because the reload's own copy may be older than that save.
  const checkedFor = useRef({ dueAt, initial });
  useEffect(() => {
    if (checkedFor.current.dueAt === dueAt && checkedFor.current.initial === initial) return;
    checkedFor.current = { dueAt, initial };
    run(refresh, { keepError: true });
  });
  const start = () => run(async () => {
    const form = new FormData();
    files.emailed.forEach((file) => form.append("attachment_ids", file.id));
    files.added.forEach((file) => form.append("files", file));
    await draftApi(bidId, "", { method: "POST", body: form });
    setDraft((cur) => ({ ...cur, status: "reading", error: null }));
  });
  const save = (id, value) => run(async () => {
    const data = await draftApi(bidId, "/answer", { method: "PATCH", body: { read_id: draft.read_id, item_id: id, value } });
    setDraft(data.draft);
    setWriting(null);
  });
  const openPreview = () => run(async () => setPreview({ title: "Packet", blob: await draftApi(bidId, "/packet"), filename: draft.packet.file_name }));
  // An agency that wants prices apart gets them as a second file.
  const openPrices = () => run(async () => setPreview({ title: "Prices", blob: await draftApi(bidId, "/packet?part=prices"), filename: draft.packet.prices_file_name }));
  // Refused means something behind the packet changed (the kit, a new email), so the page shows it as it is now.
  const approve = () => run(async () => {
    try {
      setDraft((await draftApi(bidId, "/approve", { method: "POST", body: { packet: draft.packet.id } })).draft);
    } catch (err) {
      await refresh().catch(() => {});
      throw err;
    }
  });
  const submitted = () => run(async () => { if (await onSubmitted(setError)) setError(""); });
  const problem = error || (draft.status === "failed" ? draft.error : "");
  return (
    <section aria-label="Draft" className="mb-4 border-t-hairline border-zinc-200 pt-3">
      <DraftFiles files={files} reading={reading} busy={busy} unsaved={unsaved} onDraft={start} />
      {problem && !writing && <ActionFeedback error className="mb-3">{problem}</ActionFeedback>}
      {draft.missing && (
        <div hidden={reading}>
          <PacketBar draft={draft} open={["new", "bid"].includes(bidStatus)} dueAt={dueAt} locked={busy || unsaved} onPreview={openPreview} onPrices={openPrices} onApprove={approve} onSubmitted={submitted} />
          <DraftTabs draft={draft} busy={busy} onWrite={(row) => { setError(""); setWriting(row); }} onSave={save} onDirty={onDirty} />
        </div>
      )}
      {preview && <PdfViewer title={preview.title} pdf={preview} onClose={() => setPreview(null)} />}
      {writing && <WriteDialog row={writing} busy={busy} error={error} onClose={() => setWriting(null)} onSave={save} onDirty={onDirty} />}
    </section>
  );
}
