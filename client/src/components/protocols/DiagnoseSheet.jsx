// admin-ui-standard: v1
// Up to five photos of one lawn, read together: what it likely is and what to check on the ground (owner 2026-12-24). Photos are
// never kept. A read is paid, so it starts only with Diagnose, once for all the photos.
import React, { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { fileToImagePart } from "../../utils/ibImages";
import { ActionFeedback, Button } from "../ui";
import DiagnosisReport, { postDiagnosis } from "./DiagnosisReport";
import SheetRows, { InfoSheet, OpenRow, RowCard } from "./SheetRows";

const MAX = 5;
const LEVELS = { high: "High", moderate: "Medium", low: "Low" };

// One at a time, so five large photos never sit in a phone's memory together. One that cannot be opened leaves the others.
async function openPhotos(files) {
  const photos = [];
  for (const [i, file] of files.entries()) {
    const part = await fileToImagePart(file).catch(() => null);
    if (part) photos.push({ id: `${Date.now()}-${i}`, file, ...part });
  }
  return photos;
}

async function readPhotos(photos) {
  const answer = await postDiagnosis("/analyze", { photos: photos.map(({ data, mediaType }) => ({ data, mimeType: mediaType })) });
  // Nobody read them: that is not a lawn with nothing wrong.
  if (!answer.aiAvailable || !answer.reportContract) throw new Error("Could not read the photos. Try again.");
  return answer;
}

// The photos and the answer `read` has for them: another photo drops it. Closing the pop-up drops one still on its way.
export function useDiagnosis(read) {
  const [photos, setPhotos] = useState([]);
  const [state, setState] = useState({}); // { busy, error, answer }
  const turn = useRef(0);
  useEffect(() => () => { turn.current += 1; }, []);
  const start = (busy) => {
    turn.current += 1;
    const mine = turn.current;
    setState({ busy });
    return (next, kept = photos) => { if (turn.current === mine) { setPhotos(kept); setState(next); } };
  };
  const add = async (files) => {
    const finish = start("add");
    const chosen = files.slice(0, MAX - photos.length);
    const added = await openPhotos(chosen);
    const error = (added.length < chosen.length && "Could not open every photo.") || (chosen.length < files.length && `Only ${MAX} photos at a time.`);
    finish({ error }, [...photos, ...added]);
  };
  // `from`: photos to put here and read, in place of the ones that are.
  const diagnose = async (ask, from = photos) => {
    const finish = start("read");
    setPhotos(from);
    await read(from, ask).then((answer) => finish({ answer }, from), (err) => finish({ error: err.message, answer: ask?.label && state.answer }, from)); // a label check that failed keeps the label
  };
  const remove = (id) => start()({}, photos.filter((photo) => photo.id !== id));
  return { photos, ...state, add, remove, diagnose };
}

// Each comes off with the × in its corner (owner 2026-12-24).
export function PhotoTile({ photo: { id, previewUrl }, number, onRemove }) {
  return (
    <div className="relative">
      <img src={previewUrl} alt={`Photo ${number}`} className="block aspect-square w-full rounded-[14px] object-cover" />
      {onRemove && (
        <button type="button" aria-label={`Remove photo ${number}`} onClick={() => onRemove(id)}
          className="absolute right-0 top-0 flex h-11 w-11 items-center justify-center border-0 bg-transparent p-0 text-zinc-900 u-focus-ring">
          <span aria-hidden="true" className="flex h-7 w-7 items-center justify-center rounded-full bg-white"><X size={18} /></span>
        </button>
      )}
    </div>
  );
}

export function Photos({ photos, onRemove }) {
  return (
    <ul aria-label="Photos" className="m-0 grid list-none grid-cols-3 gap-3 p-0">
      {photos.map((photo, i) => <li key={photo.id}><PhotoTile photo={photo} number={i + 1} onRemove={onRemove} /></li>)}
    </ul>
  );
}

// It opens to what can be told to the customer.
function Finding({ finding: { name, confidence, customer_wording: wording } }) {
  const [open, setOpen] = useState(false);
  return (
    <OpenRow name={name} value={LEVELS[confidence]} expanded={wording ? open : undefined} onOpen={wording && (() => setOpen(!open))}>
      <p className="m-0 px-4 pb-4">{wording}</p>
    </OpenRow>
  );
}

function Findings({ findings }) {
  if (!findings.length) return <ActionFeedback>No clear finding in these photos.</ActionFeedback>;
  return <>
    <RowCard title="Likely">{findings.map((finding) => <Finding key={finding.finding_id} finding={finding} />)}</RowCard>
    <SheetRows title="Check next" lines={[...new Set(findings.map((finding) => finding.confirmation_step))]} />
  </>;
}

const findingsOf = (answer) => answer?.reportContract.diagnosis?.findings || [];

/** `use()`: on a visit, the way to its other products; the report for a prospect is then left out. */
export default function DiagnoseSheet({ use, layer, onClose }) {
  const { photos, busy, error, answer, add, remove, diagnose } = useDiagnosis(readPhotos);
  const input = useRef(null);
  const found = findingsOf(answer);
  const waiting = photos.length > 0 && !answer; // photos nobody has read yet
  const onFiles = (event) => {
    const files = [...event.target.files];
    event.target.value = "";
    if (files.length) add(files);
  };
  return (
    <InfoSheet title="Diagnose" layer={layer} onClose={onClose}>
      {/* No capture on the input, so a phone offers its camera and its photos. */}
      <input ref={input} type="file" accept="image/*" multiple aria-label="Photos to diagnose" hidden onChange={onFiles} />
      {photos.length < MAX && <Button className="w-full" loading={busy === "add"} disabled={Boolean(busy)} onClick={() => input.current.click()}>Add photo</Button>}
      {photos.length > 0 && <Photos photos={photos} onRemove={!busy && remove} />}
      {waiting && <Button className="w-full" loading={busy === "read"} disabled={Boolean(busy)} onClick={() => diagnose()}>{busy === "read" ? "Reading" : "Diagnose"}</Button>}
      {error && <ActionFeedback error>{error}</ActionFeedback>}
      <div aria-live="polite" className="space-y-5 empty:hidden">{answer && <Findings findings={found} />}{found.length > 0 && use?.()}</div>
      {answer && !use && <DiagnosisReport answer={answer} photos={photos} />}
    </InfoSheet>
  );
}
