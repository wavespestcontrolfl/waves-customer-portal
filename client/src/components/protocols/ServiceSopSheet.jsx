// admin-ui-standard: v1
import React from "react";
import { ArrowDownToLine } from "lucide-react";
import { Button, Sheet, SheetBody, SheetHeader } from "../ui";
import { LabelRow, SopSafety, SopStepList } from "./ProtocolSopSheet";
import "./protocol-glance.css";

// Section titles and the notice come from the server, which prints the same ones on the PDF.
function SopContent({ sop, download }) {
  const [safety, steps, ifNeeded, notes] = sop.labels.sections;
  return <>
    <div className="space-y-2">
      {download}
      {sop.effectiveDate && <p className="m-0 text-[14px] pg-muted">Effective {sop.effectiveDate}</p>}
      {sop.mainGoal && <p className="m-0"><strong className="font-bold">Goal:</strong> {sop.mainGoal}</p>}
      <p className="m-0">{sop.labels.notice}</p>
    </div>
    {sop.service.checklist
      ? <SopStepList title={safety} ariaLabel={safety} items={sop.safetyRules} />
      : <SopSafety title={safety} rules={sop.safetyRules} />}
    <SopStepList title={steps} ariaLabel={steps} items={sop.primaryLines} ordered />
    <SopStepList title={ifNeeded} ariaLabel={ifNeeded} items={sop.secondaryLines} />
    <SopStepList title={notes} ariaLabel={notes} items={sop.notes} />
    {sop.products.length > 0 && <section aria-label="Products" className="space-y-2">
      <h3 className="m-0 text-[16px] font-bold pg-heading">Products</h3>
      {sop.products.map((p, i) => <LabelRow key={i} product={{ ...p, name: p.product }} />)}
    </section>}
    <p className="m-0 text-[14px] pg-muted">Revision {sop.revision}</p>
  </>;
}

function LoadError({ retry }) {
  return <div role="alert" className="space-y-3">
    <p className="m-0">{navigator.onLine === false
      ? "You are offline. This SOP opens when the connection is back."
      : "Could not load this SOP."}</p>
    <Button variant="primary" density="touch" className="w-full" onClick={retry}>Retry</Button>
  </div>;
}

function SopBody({ detail, retry, download }) {
  if (detail.error) return <LoadError retry={retry} />;
  if (!detail.data) return <p role="status" className="m-0">Loading…</p>;
  if (!detail.data.available) return <p role="alert" className="m-0">{detail.data.unavailableReason || "SOP unavailable."}</p>;
  return <SopContent sop={detail.data} download={download} />;
}

export default function ServiceSopSheet({ service, inField, detail, retry, onClose, onDownload, saving, busy, message, after = null }) {
  const sop = detail.data?.available ? detail.data : null;
  const visit = sop && [sop.grass, sop.service.month, sop.service.visitTitle !== service.name && sop.service.visitTitle].filter(Boolean).join(" · ");
  return (
    <Sheet swipeToClose={!after} open onClose={onClose} width="lg" ariaLabel={service.name + (service.checklist ? " checklist" : " SOP")}
      className={"protocol-sop-sheet" + (inField ? " tech-field-portal" : "")}>
      <SheetHeader className="gap-3">
        <div className="min-w-0">
          <h2 className="m-0 text-[20px] font-bold leading-snug pg-heading break-words">{service.name}</h2>
          {visit && <div className="text-[14px] pg-muted">{visit}</div>}
        </div>
        <Button variant="ghost" density="touch" onClick={onClose} className="shrink-0">Close</Button>
      </SheetHeader>
      <SheetBody className="space-y-5 text-[16px] leading-normal">
        {message && <p role="alert" className="m-0">{message}</p>}
        <SopBody detail={detail} retry={retry} download={
          <Button variant="primary" density="touch" disabled={busy} onClick={onDownload} className="w-full sm:w-auto gap-1 px-4">
            {saving ? "Saving…" : "Download PDF"}<ArrowDownToLine className="shrink-0" size={16} aria-hidden />
          </Button>} />
        {after}
      </SheetBody>
    </Sheet>
  );
}
