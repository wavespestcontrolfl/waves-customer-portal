// admin-ui-standard: v1
// One to five photos of one problem, read in one look: a pest, a lawn, a tree or shrub, a product label or a gate code (owner
// 2026-12-26). It is for staff only, never for a customer. The read says what it is; on a lawn, what to use for it comes from our own
// program. Photos are never kept, and a read is paid, so it starts only with Diagnose. Only the owner's login has it for now; it takes
// the place of DiagnoseSheet and IdentifySheet.
import React, { useRef, useState } from "react";
import { adminFetch } from "../../lib/adminFetch";
import { problemName } from "../../lib/lawn-problems";
import { ActionFeedback, Button } from "../ui";
import { Photos, useDiagnosis } from "./DiagnoseSheet";
import { Found, GRASSES, LEVELS, LabelJob, SaveExample } from "./IdentifySheet";
import LawnProducts from "./LawnProducts";
import SheetRows, { InfoSheet, OpenRow, RowCard } from "./SheetRows";

const MAX = 5;

async function readPhotos(photos, ask) {
  const body = { ...ask, images: photos.map(({ data, mediaType }) => ({ data, mediaType })) };
  const res = await adminFetch("/tech/snap-id/diagnose", { method: "POST", body }).catch(() => { throw new Error("Check your connection and try again."); });
  const answer = await res.json().catch(() => ({}));
  if (!res.ok || !answer.result) throw new Error(answer.error || "Could not read the photos. Try again.");
  return answer.result;
}

function Findings({ findings }) {
  return <>
    {findings.some(({ inspect }) => inspect) && <ActionFeedback error>Needs Adam&apos;s look. Confirm before treating or quoting.</ActionFeedback>}
    <RowCard title="Likely">{findings.map(({ name, confidence }) => <OpenRow key={name} name={name} value={LEVELS[confidence]} />)}</RowCard>
    <SheetRows title="Check next" lines={[...new Set(findings.map(({ check }) => check))]} />
  </>;
}

// `grass`: the one this lawn is taken to be. Another one in the photo comes before any product.
function Answer({ result: { shows, findings, text, grass: seen }, line, grass, use }) {
  if (shows === "unreadable") return <ActionFeedback error>Could not see enough. Take closer photos.</ActionFeedback>;
  if (text) return <Found result={{ ...text, summary: null }} />;
  if (!findings.length) return <ActionFeedback>Nothing wrong in these photos.</ActionFeedback>;
  const names = findings.map(({ name, problem }) => problemName(problem) || name);
  const products = use || (line === "lawn" && ((found) => <LawnProducts names={found} />));
  return <>
    <Findings findings={findings} />
    {grass && GRASSES[seen] && seen !== grass && <ActionFeedback error>{`Check the grass. It looks like ${GRASSES[seen]}.`}</ActionFeedback>}
    {products && products(names)}
  </>;
}

// The photos, and the two buttons a read takes.
function PhotoPicker({ photos, busy, waiting, onAdd, onRemove, onRead }) {
  const input = useRef(null);
  const onFiles = (event) => {
    const files = [...event.target.files];
    event.target.value = "";
    if (files.length) onAdd(files);
  };
  return <>
    {/* No capture on the input, so a phone offers its camera and its photos. */}
    <input ref={input} type="file" accept="image/*" multiple aria-label="Photos to diagnose" hidden onChange={onFiles} />
    {photos.length < MAX && <Button className="w-full" loading={busy === "add"} disabled={Boolean(busy)} onClick={() => input.current.click()}>Add photo</Button>}
    {photos.length > 0 && <Photos photos={photos} onRemove={!busy && onRemove} />}
    {waiting && <Button className="w-full" loading={busy === "read"} disabled={Boolean(busy)} onClick={onRead}>{busy === "read" ? "Reading" : "Diagnose"}</Button>}
  </>;
}

/** `line`: the service line it was opened from. `grass`: a visit's own. `use(names)`: on a visit, what that visit has for the findings. */
export default function PhotoDiagnosis({ line = "", grass = "st_augustine", canSaveExample, use, layer, onClose }) {
  const lawnGrass = (line === "lawn" && grass) || "";
  const { photos, busy, error, answer: result, add, remove, diagnose } = useDiagnosis(readPhotos);
  const [job, setJob] = useState({ serviceType: line, grassType: lawnGrass });
  const [finding] = result?.findings || [];
  // Which of several photos shows the finding is not known.
  const example = canSaveExample && photos.length === 1 && finding;
  return (
    <InfoSheet title="Diagnose" layer={layer} onClose={onClose}>
      <PhotoPicker photos={photos} busy={busy} waiting={photos.length > 0 && !result} onAdd={add} onRemove={remove} onRead={() => diagnose({ line, grassType: lawnGrass })} />
      {error && <ActionFeedback error>{error}</ActionFeedback>}
      <div aria-live="polite" className="space-y-5 empty:hidden">{result && <Answer result={result} line={line} grass={lawnGrass} use={use} />}</div>
      {result?.shows === "label" && <SheetRows title="Check for" lines={[<LabelJob key="job" job={job} onJob={setJob} onCheck={() => diagnose({ line: job.serviceType, grassType: job.grassType })} />]} />}
      {example && <SaveExample file={photos[0].file} result={{ category: "pest", name: finding.name }} />}
    </InfoSheet>
  );
}
