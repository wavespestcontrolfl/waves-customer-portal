// admin-ui-standard: v1
// Open "this step is wrong" reports, above the SOP library. Closing one never edits an SOP. Nothing open: nothing shows.
import React, { useCallback, useEffect, useState } from "react";
import { adminFetch } from "../../lib/adminFetch";
import { formatETDate, formatETDateOnly } from "../../lib/timezone";
import { ActionFeedback, Button, Card, CardBody, CardHeader, CardTitle } from "../ui";

export default function SopStepReports() {
  const [reports, setReports] = useState([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const load = useCallback(async () => {
    const res = await adminFetch("/admin/protocols/step-reports").catch(() => null);
    if (!res?.ok) { setError("Could not load the SOP step reports."); return; }
    setReports((await res.json()).reports); setError("");
  }, []);
  useEffect(() => { load(); }, [load]);
  const close = async (id, outcome) => {
    setBusy(id);
    const res = await adminFetch(`/admin/protocols/step-reports/${id}/close`, { method: "POST", body: { outcome } }).catch(() => null);
    setBusy("");
    // 404: someone else closed it first, so the list is what is out of date.
    if (res?.ok || res?.status === 404) await load();
    else setError("Could not close the report. Try again.");
  };
  if (!reports.length && !error) return null;
  return <Card className="mb-4">
    <CardHeader><CardTitle>Steps marked wrong</CardTitle></CardHeader>
    <CardBody className="space-y-4">
      {error && <ActionFeedback error action={<Button onClick={load}>Retry</Button>}>{error}</ActionFeedback>}
      {reports.map((report) => <section key={report.id} aria-label={`${report.service_name} step report`} className="space-y-2 border-b border-zinc-200 pb-4 text-ui-body last:border-0 last:pb-0">
        <h3 className="m-0 text-16 font-medium text-zinc-900">{report.service_name}</h3>
        <p className="m-0"><span className="text-ink-secondary">Step: </span>{report.step}</p>
        <p className="m-0"><span className="text-ink-secondary">What is wrong: </span>{report.note}</p>
        <p className="m-0 text-ink-secondary">{[report.technician_name, `sent ${formatETDate(report.created_at)}`, report.visit_date && `visit ${formatETDateOnly(report.visit_date)}`].filter(Boolean).join(" · ")}</p>
        <div className="flex flex-wrap gap-2">
          <Button disabled={busy === report.id} onClick={() => close(report.id, "sop_changed")}>Mark as fixed</Button>
          <Button variant="ghost" disabled={busy === report.id} onClick={() => close(report.id, "no_change")}>Close, no change</Button>
        </div>
      </section>)}
    </CardBody>
  </Card>;
}
