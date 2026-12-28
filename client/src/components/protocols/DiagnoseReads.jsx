// admin-ui-standard: v1
// The photo reads Diagnose saved, by service (owner 2026-12-27): he says what each one really was, and that counts it right or wrong.
import React, { useCallback, useEffect, useId, useState } from "react";
import { adminFetch } from "../../lib/adminFetch";
import { formatETDateTime } from "../../lib/timezone";
import { PestPhotoStrip } from "../tech/PestPhotos";
import { ActionFeedback, Card, Radio } from "../ui";
import { InfoSheet, OpenRow, RowCard } from "./SheetRows";

const PATH = "/admin/protocols/diagnose-reads";
const otherAnswers = (section) => [{ slug: "nothing", name: section === "Pest" ? "No pest" : "Healthy" }, { slug: "other", name: "Something else" }];
const RED = { color: "var(--waves-ring-alert)" };

// What Diagnose did shows only once he has answered: it says why a read counts as wrong, and never sways him before.
function Read({ read: { id, by, at, photos, names, answer, right }, section, busy, onName }) {
  const group = useId();
  const did = ({ opened, used }) => right !== null && [opened && " · opened by itself", used && " · Use tapped"].filter(Boolean).join("");
  const when = [by, formatETDateTime(at, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })].filter(Boolean).join(" · ");
  return <Card><section aria-label={when} className="space-y-3 p-4">
    <PestPhotoStrip photos={photos} name="Saved read" />
    <div className="text-14 text-ink-secondary">{when}</div>
    <div className="flex items-center justify-between gap-3">
      <h3 id={group} className="m-0 text-16 font-medium">What was it?</h3>
      {right !== null && <span className="font-medium" style={right ? undefined : RED}>{right ? "Right" : "Wrong"}</span>}
    </div>
    <div role="radiogroup" aria-labelledby={group}>
      {[...names, ...otherAnswers(section)].map(({ slug, name, ...row }) => (
        <label key={slug} className="flex min-h-11 cursor-pointer items-center gap-3">
          <Radio name={group} value={slug} checked={answer === slug} disabled={busy} onChange={() => onName(id, slug)} />
          <span>{name}<span className="text-ink-secondary">{did(row)}</span></span>
        </label>
      ))}
    </div>
  </section></Card>;
}

// One read named, counted where it stands: it keeps its place in the list.
const named = (id, answer, right) => (section) => {
  const had = section.reads.find((read) => read.id === id);
  if (!had) return section;
  const first = had.right === null;
  return {
    ...section, waiting: section.waiting - Number(first), named: section.named + Number(first), right: section.right + Number(right) - Number(had.right === true),
    reads: section.reads.map((read) => (read.id === id ? { ...read, answer, right } : read)),
  };
};

function useReads() {
  const [sections, setSections] = useState([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const res = await adminFetch(PATH).catch(() => null);
    if (res?.status === 403) return; // the owner's login only, so anyone else sees no card
    if (!res?.ok) { setError("Could not load the Diagnose photos."); return; }
    setSections((await res.json()).sections); setError("");
  }, []);
  useEffect(() => { load(); }, [load]);
  const name = async (id, answer) => {
    setBusy(true);
    const res = await adminFetch(`${PATH}/${id}`, { method: "POST", body: { answer } }).catch(() => null);
    const saved = res?.ok && await res.json();
    setBusy(false);
    setError(saved ? "" : "Could not save it. Try again.");
    if (saved) setSections((had) => had.map(named(id, answer, saved.right)));
  };
  return { sections, error, busy, load, name };
}

export default function DiagnoseReads() {
  const { sections, error, busy, load, name } = useReads();
  const [open, setOpen] = useState(null);
  const shown = sections.find((section) => section.name === open);
  return <>
    {!shown && error && <ActionFeedback error onRetry={load}>{error}</ActionFeedback>}
    {sections.length > 0 && <RowCard title="Was Diagnose right?" className="mb-4">
      {sections.map((section) => <OpenRow key={section.name} name={section.name} note={section.waiting > 0 && `${section.waiting} to check`} value={section.named > 0 && `${section.right} of ${section.named} right`} onOpen={() => setOpen(section.name)} />)}
    </RowCard>}
    {shown && <InfoSheet title={`${shown.name} photos`} onClose={() => setOpen(null)}>
      {error && <ActionFeedback error>{error}</ActionFeedback>}
      {shown.reads.map((read) => <Read key={read.id} read={read} section={shown.name} busy={busy} onName={name} />)}
    </InfoSheet>}
  </>;
}
