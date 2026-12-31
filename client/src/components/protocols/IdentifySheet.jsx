// admin-ui-standard: v1
// One photo, named: a pest, a weed or lawn problem, a product label or a gate code (owner 2026-12-24). Photos are never kept.
// A label can also be checked against the job before it is mixed. Each photo is one paid read, so nothing is read twice by itself.
import React, { useEffect, useRef, useState } from "react";
import { PHOTO_TOOLS_KEY } from "../../lib/adminAuth";
import { adminFetch } from "../../lib/adminFetch";
import { fileToImagePart } from "../../utils/ibImages";
import { ActionFeedback, Button, Select } from "../ui";
import PestPhotoForm from "./PestPhotoForm";
import SheetRows, { CopyText, InfoSheet, OpenRow, RowCard } from "./SheetRows";

const SERVICES = { lawn: "Lawn care", tree_shrub: "Tree & shrub", pest: "Pest", termite: "Termite", rodent: "Rodent", mosquito: "Mosquito" };
export const GRASSES = { st_augustine: "St. Augustine", bermuda: "Bermuda", zoysia: "Zoysia", bahia: "Bahia" };
export const LEVELS = { high: "High", medium: "Medium", low: "Low" };
const OFFLINE = "Check your connection and try again.";

// Diagnose keeps photos for later with no signal, so what the server last said about it is kept for this login. Nothing else works then.
const keepTools = (tools) => { try { localStorage.setItem(PHOTO_TOOLS_KEY, JSON.stringify(tools)); } catch { /* storage unavailable */ } };
function keptTools() {
  try { const tools = JSON.parse(localStorage.getItem(PHOTO_TOOLS_KEY)); return tools?.diagnose ? tools : null; } catch { return null; }
}

/** What the server says about the photo tools for this login: undefined until it answers, null when they are off. Out of reach: null too,
 *  unless this login has Diagnose. */
export function useIdentify() {
  const [identify, setIdentify] = useState();
  useEffect(() => {
    const controller = new AbortController();
    adminFetch("/tech/snap-id", { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((answer) => {
        if (controller.signal.aborted) return;
        const tools = answer?.enabled ? answer : null;
        if (answer) keepTools(tools);
        setIdentify(tools);
      })
      .catch(() => { if (!controller.signal.aborted) setIdentify(keptTools()); });
    return () => controller.abort();
  }, []);
  return identify;
}

async function readPhoto(part, ask) {
  const body = { ...ask, image: { data: part.data, mediaType: part.mediaType } };
  const res = await adminFetch("/tech/snap-id/analyze", { method: "POST", body }).catch(() => { throw new Error(OFFLINE); });
  const answer = await res.json().catch(() => ({}));
  if (!res.ok || !answer.result) throw new Error(answer.error || "Could not read that photo. Try again.");
  return answer.result;
}

// The photo and its answer. Closing the pop-up, or another photo, drops an answer still on its way. A photo that was not read
// stays, so Retry sends the same one.
function usePhotoReader() {
  const [state, setState] = useState({});
  const turn = useRef(0);
  useEffect(() => () => { turn.current += 1; }, []);
  async function read({ file, part }, ask) {
    turn.current += 1;
    const mine = turn.current;
    const show = (next) => { if (turn.current === mine) setState(next); };
    let photo = part && { file, part };
    show({ busy: true, photo });
    try {
      photo ||= { file, part: await fileToImagePart(file) };
      show({ busy: true, photo });
      show({ photo, result: await readPhoto(photo.part, ask) });
    } catch (err) {
      show({ photo, error: err.message, retry: photo && (() => read(photo, ask)) });
    }
  }
  return { ...state, read };
}

const options = (list) => Object.entries(list).map(([value, name]) => <option key={value} value={value}>{name}</option>);

// The job a product label is checked for, and on a lawn its grass. `known`: what the stop already says, which is not asked.
export function LabelJob({ job: picked, known, onJob, busy, onCheck }) {
  const job = { serviceType: known?.line || picked.serviceType, grassType: known?.grassType || picked.grassType };
  const lawn = job.serviceType === "lawn";
  return (
    <div className="space-y-3">
      {!known?.line && <Select aria-label="Service" value={job.serviceType} onChange={(event) => onJob({ serviceType: event.target.value, grassType: "" })}>
        <option value="">Service</option>{options(SERVICES)}
      </Select>}
      {lawn && !known?.grassType && <Select aria-label="Grass type" value={job.grassType} onChange={(event) => onJob({ ...job, grassType: event.target.value })}>
        <option value="">Grass type</option>{options(GRASSES)}
      </Select>}
      <Button className="w-full" disabled={busy || !job.serviceType || (lawn && !job.grassType)} onClick={onCheck}>Check</Button>
    </div>
  );
}

function Finding({ name, note, level }) {
  return (
    <div className="flex items-center gap-3 font-medium">
      <span className="min-w-0 flex-1 break-words">{name}{note && <span className="block text-14 font-normal italic text-ink-secondary">{note}</span>}</span>
      <span className="shrink-0">{level}</span>
    </div>
  );
}

function OurProduct({ name, rate, sprayVolume, where, limit }) {
  const amount = [rate, sprayVolume && (rate ? `(${sprayVolume})` : sprayVolume)].filter(Boolean).join(" ");
  return <>
    <span className="font-medium">{name}</span>
    {[amount, where, limit].filter(Boolean).map((line) => <span key={line} className="block text-14 text-ink-secondary">{line}</span>)}
  </>;
}

// Our own protocol for what was found: its rules come before its products and rates.
function OurProtocol({ protocol }) {
  const products = protocol.approvedProducts || [];
  return <>
    <SheetRows title={protocol.title} lines={products.map((product) => <OurProduct key={product.name} {...product} />)} />
    <SheetRows title="Notes" lines={protocol.notes || []} />
  </>;
}

// What a label warns about comes right under its name: that is the question a jug is photographed for.
export function Found({ result }) {
  const { protocol } = result;
  const label = result.category === "label";
  const rules = [...result.safetyNotes, ...(protocol?.safetyRules || []), protocol?.approvedProducts?.length > 0 && protocol.labelReminder];
  const safety = <SheetRows title="Safety" lines={rules} />;
  return <>
    {result.needsConfirmation && <ActionFeedback error>Needs Adam&apos;s look. Confirm before treating or quoting.</ActionFeedback>}
    <SheetRows title="Likely" lines={[<Finding key="name" name={result.name} note={result.scientificName} level={LEVELS[result.confidence]} />, result.summary]} />
    {label && safety}
    {result.extractedText && <SheetRows title="Text" lines={[<CopyText key={result.extractedText} text={result.extractedText} />]} />}
    <SheetRows title="Check next" lines={result.fieldGuidance} />
    {!label && safety}
    {protocol && <OurProtocol protocol={protocol} />}
  </>;
}

// The owner may keep this photo as an example in the Pest ID list, for a pest or a lawn finding only.
export function SaveExample({ file, result }) {
  const [step, setStep] = useState("");
  if (!["pest", "weed_lawn"].includes(result.category)) return null;
  if (step === "saved") return <ActionFeedback>Saved. Approve it in Pest ID photos.</ActionFeedback>;
  return <>
    <Button className="w-full" onClick={() => setStep("open")}>Save example</Button>
    {step === "open" && <PestPhotoForm file={file} name={result.name} onClose={() => setStep("")} onSaved={() => setStep("saved")} />}
  </>;
}

// On a visit, what it is and the way to its other products; off one, how to treat it too.
const Result = ({ result, use }) => (use ? <><Found result={{ ...result, protocol: null }} />{use()}</> : <Found result={result} />);

/** `line` is the service line of the view it was opened from, and starts a label check. `use()`: on a visit, the way to its other products. */
export default function IdentifySheet({ title = "Identify", mode = "auto", line = "", canSaveExample = false, use, layer, onClose }) {
  const { busy, error, retry, photo, result, read } = usePhotoReader();
  const [job, setJob] = useState({ serviceType: line, grassType: "" });
  const [checking, setChecking] = useState(false);
  const input = useRef(null);
  const ask = useRef({});
  // No capture on the input, so a phone offers its camera and its photos.
  const take = (next) => { ask.current = next; input.current.click(); };
  const onFile = (event) => {
    const [file] = event.target.files;
    event.target.value = "";
    if (file) read({ file }, ask.current);
  };
  const check = { mode: "epa_jug", ...job };
  const labelJob = (onCheck) => <LabelJob job={job} onJob={setJob} busy={busy} onCheck={onCheck} />;

  return (
    <InfoSheet title={title} layer={layer} onClose={onClose}>
      <input ref={input} type="file" accept="image/*" aria-label="Photo to identify" hidden onChange={onFile} />
      <Button className="w-full" loading={Boolean(busy)} onClick={() => take({ mode })}>{busy ? "Reading" : "Take photo"}</Button>
      {error && <ActionFeedback error onRetry={retry}>{error}</ActionFeedback>}
      {photo && <img src={photo.part.previewUrl} alt="" className="block max-h-[200px] max-w-full rounded-[14px]" />}
      <div aria-live="polite" className="space-y-5 empty:hidden">{result && <Result result={result} use={use} />}</div>
      {result?.category === "label" && <SheetRows title="Check for" lines={[labelJob(() => read(photo, check))]} />}
      {result && canSaveExample && <SaveExample key={result.name} file={photo.file} result={result} />}
      {!photo && !use && <RowCard title="Reads">
        <OpenRow name="Pest" onOpen={() => take({ mode: "pest" })} />
        <OpenRow name="Weed or lawn" onOpen={() => take({ mode: "weed_lawn" })} />
        <OpenRow name="Product label" expanded={checking} onOpen={() => setChecking(!checking)}><div className="px-4 pb-4">{labelJob(() => take(check))}</div></OpenRow>
        <OpenRow name="Gate code" onOpen={() => take({ mode: "gate_code" })} />
      </RowCard>}
    </InfoSheet>
  );
}
