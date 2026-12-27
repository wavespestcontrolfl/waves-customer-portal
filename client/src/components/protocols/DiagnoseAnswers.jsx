// admin-ui-standard: v1
// The owner's list of what Diagnose tells a technician to do, by service (owner 2026-12-27). Each line reads as the technician will
// see it. Until he approves it, that problem says Ask Adam.
import React, { useCallback, useEffect, useState } from "react";
import { adminFetch } from "../../lib/adminFetch";
import { PestPhotoThumb } from "../tech/PestPhotos";
import { ActionFeedback, Button, Card } from "../ui";
import DiagnoseAnswer from "./DiagnoseAnswer";
import { InfoSheet, OpenRow, RowCard } from "./SheetRows";

const PATH = "/admin/protocols/diagnose-answers";
// The rest of what he approves: when it may go on again, and the label's limits.
function Limits({ part }) {
  const grass = part?.grass || [];
  if (!part?.repeat && !part?.limits && !grass.length) return null;
  return <div className="text-14 text-ink-secondary">
    <div className="font-medium">{part.products.map(({ name }) => name).join(" + ")}</div>
    {part.repeat && <div>{`Again: ${part.repeat}`}</div>}
    {part.limits && <div>{`Limits: ${part.limits}`}</div>}
    {grass.map((text) => <div key={text}>{text}</div>)}
  </div>;
}

const productsOf = ({ use, better }) => [use, better].flatMap((part) => part?.products || []);

function Line({ answer, busy, onDecide }) {
  return <Card><section aria-label={answer.name} className="space-y-3 p-4">
    <div className="flex items-center gap-3">
      {answer.photo && <PestPhotoThumb photo={answer.photo} />}
      <div className="min-w-0 flex-1">
        <h3 className="m-0 text-16 font-medium">{answer.name}</h3>
        <div className="text-14 text-ink-secondary">{answer.sign}</div>
        <div className="text-14 text-ink-secondary">{answer.check}</div>
      </div>
    </div>
    <DiagnoseAnswer answer={answer} />
    <Limits part={answer.use} />
    <Limits part={answer.better} />
    {productsOf(answer).filter(({ ready }) => !ready).map(({ name }) => <div key={name} className="text-14 text-ink-secondary">{`Technicians cannot see ${name} yet.`}</div>)}
    {answer.approved
      ? <div className="flex items-center justify-between gap-3"><span className="font-medium">Approved</span><Button variant="ghost" disabled={busy} onClick={() => onDecide(answer, false)}>Undo</Button></div>
      : <Button className="w-full" disabled={busy} onClick={() => onDecide(answer, true)}>Approve</Button>}
  </section></Card>;
}

function useAnswers() {
  const [answers, setAnswers] = useState([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const res = await adminFetch(PATH).catch(() => null);
    if (res?.status === 403) return; // the list is the owner's login only, so anyone else sees no card
    if (!res?.ok) { setError("Could not load the Diagnose answers."); return; }
    setAnswers((await res.json()).answers); setError("");
  }, []);
  useEffect(() => { load(); }, [load]);
  const decide = async ({ slug, hash }, approved) => {
    setBusy(true);
    const res = await adminFetch(`${PATH}/${slug}/approve`, approved ? { method: "POST", body: { hash } } : { method: "DELETE" }).catch(() => null);
    setBusy(false);
    if (res?.ok) { setError(""); setAnswers((had) => had.map((one) => (one.slug === slug ? { ...one, approved } : one))); return; }
    // It changed since he read it: the new words load, still waiting.
    if (res?.status === 409) await load();
    setError(res?.status === 409 ? "That line changed. Read it again." : "Could not save it. Try again.");
  };
  return { answers, error, busy, load, decide };
}

export default function DiagnoseAnswers() {
  const { answers, error, busy, load, decide } = useAnswers();
  const [open, setOpen] = useState(null);
  const sections = [...new Set(answers.map(({ section }) => section))];
  const linesOf = (section) => answers.filter((one) => one.section === section);
  const failed = error && <ActionFeedback error onRetry={load}>{error}</ActionFeedback>;
  return <>
    {!open && failed}
    {sections.length > 0 && <RowCard title="Diagnose answers" className="mb-4">
      {sections.map((section) => <OpenRow key={section} name={section} value={`${linesOf(section).filter(({ approved }) => approved).length} of ${linesOf(section).length} approved`} onOpen={() => setOpen(section)} />)}
    </RowCard>}
    {open && <InfoSheet title={`${open} answers`} onClose={() => setOpen(null)}>
      {failed}
      {linesOf(open).map((answer) => <Line key={answer.slug} answer={answer} busy={busy} onDecide={decide} />)}
    </InfoSheet>}
  </>;
}
