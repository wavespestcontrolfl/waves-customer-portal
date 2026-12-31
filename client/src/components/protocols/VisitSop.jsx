// admin-ui-standard: v1
// The SOP on a technician's visit: one tap from the visit opens it for that service, grass and month, and "This step is wrong"
// reports one step to the office. It never edits the SOP.
import React, { useEffect, useState } from "react";
import { adminFetch } from "../../lib/adminFetch";
import { fetchPdf } from "../PdfActions";
import { ActionFeedback, Button, Field, Select, Textarea } from "../ui";
import ServiceSopSheet, { mainSteps } from "./ServiceSopSheet";
import SopPhotos from "./PestPhotos";
import { stepCardKey } from "./StepCard";

const serviceName = (row) => row.serviceTypeDisplay || row.serviceType || row.service_type || "Service";
const photoLine = (category = "") => category.replace(/_(care|control)$/, "");
const stepsOf = (sop) => {
  const card = sop[stepCardKey(sop)];
  if (card) return [["Steps", card.parts]];
  const [safety, steps, ifNeeded, notes] = sop.labels.sections;
  return [[steps, mainSteps(sop)], [ifNeeded, sop.secondaryLines], [safety, sop.safetyRules], [notes, sop.notes]].filter(([, lines]) => lines.length);
};

function StepReport({ sop, visitId }) {
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState("");
  const [note, setNote] = useState("");
  const [state, setState] = useState({});
  const send = async (event) => {
    event.preventDefault();
    setState({ sending: true });
    try {
      const res = await adminFetch(`/admin/protocols/visit-sop/${visitId}/reports`, { method: "POST", body: { revision: sop.revision, step, note: note.trim() } });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error);
      setStep(""); setNote(""); setOpen(false);
      setState({ sent: true });
    } catch (err) {
      // The words stay in the form, so a report typed without signal can be sent again.
      setState({ error: navigator.onLine === false ? "You are offline. Send it again when the connection is back." : err.message || "Could not send it. Try again." });
    }
  };
  if (!open) return <div className="space-y-2">
    {state.sent && <p role="status" className="m-0">Sent to the office.</p>}
    <Button variant="primary" density="touch" className="w-full" onClick={() => { setState({}); setOpen(true); }}>This step is wrong</Button>
  </div>;
  return <form onSubmit={send} className="space-y-3" aria-label="This step is wrong">
    <Field label="Step"><Select required density="touch" value={step} onChange={(event) => setStep(event.target.value)}>
      <option value="">Choose a step</option>
      {stepsOf(sop).map(([title, lines]) => <optgroup key={title} label={title}>{lines.map((line, i) => <option key={i} value={line}>{line}</option>)}</optgroup>)}
    </Select></Field>
    <Field label="What is wrong"><Textarea required density="touch" rows={3} maxLength={1000} value={note} onChange={(event) => setNote(event.target.value)} /></Field>
    {state.error && <ActionFeedback error>{state.error}</ActionFeedback>}
    <div className="flex gap-2">
      <Button variant="ghost" density="touch" className="flex-1" onClick={() => setOpen(false)}>Cancel</Button>
      <Button type="submit" variant="primary" density="touch" className="flex-1" disabled={state.sending || !step || !note.trim()}>{state.sending ? "Sending…" : "Send"}</Button>
    </div>
  </form>;
}

export function VisitSopSheet({ visit, layer, onClose }) {
  const [detail, setDetail] = useState({});
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setDetail({});
    adminFetch(`/admin/protocols/visit-sop/${visit.id}`, { signal: controller.signal })
      .then(async (res) => { if (!res.ok) throw new Error(); setDetail({ data: await res.json() }); })
      .catch((err) => { if (err.name !== "AbortError") setDetail({ error: true }); });
    return () => controller.abort();
  }, [visit.id, attempt]);
  const sop = detail.data?.available ? detail.data : null;
  return <ServiceSopSheet service={sop?.service || { name: serviceName(visit) }} detail={detail} retry={() => setAttempt((n) => n + 1)}
    layer={layer} onClose={onClose} getPdf={() => fetchPdf(sop.service.pdfUrl.replace(/^\/api/, ""))}
    after={sop && <><StepReport sop={sop} visitId={visit.id} /><SopPhotos line={photoLine(sop.service.category)} layer={layer} /></>} />;
}

/** One SOP button per service on the stop, named by its service when there are several. */
export default function VisitSopButtons({ services }) {
  const [visit, setVisit] = useState(null);
  return <>
    {services.map((row) => <button key={row.id} type="button" className="tf-button tf-btn-outline" onClick={(event) => { event.currentTarget.focus({ preventScroll: true }); setVisit(row); }}>
      {services.length > 1 ? `SOP: ${serviceName(row)}` : "SOP"}
    </button>)}
    {visit && <VisitSopSheet visit={visit} onClose={() => setVisit(null)} />}
  </>;
}
