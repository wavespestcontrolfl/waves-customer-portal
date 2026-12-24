// admin-ui-standard: v1
import React from "react";
import { Button, Sheet, SheetBody, SheetFooter, SheetHeader } from "../ui";
import TechMixSafetySection from "../tech/TechMixSafetySection";
import { formatGenericTag } from "../../lib/approved-product-generics";
import { EPA_REG_PATTERN, productLabelLink } from "../../lib/product-label";
import "./protocol-glance.css";

function splitCustomerNote(notesText) {
  const raw = String(notesText || "").trim();
  const match = raw.match(/(.*?)Tell the customer:\s*(.+)$/is);
  return match ? { general: match[1].trim(), tellCustomer: match[2].trim() } : { general: raw, tellCustomer: "" };
}

export function LabelRow({ product }) {
  const epa = String(product.epa || product.epaRegNumber || "").trim();
  const labelLink = productLabelLink({ labelUrl: product.labelUrl, epaRegNumber: epa });
  return (
    <div className="pg-tile p-3.5 space-y-1">
      <div className="text-[16px] font-bold pg-heading">{product.name}{product.generic && <span className="font-normal pg-muted">{formatGenericTag(product.generic)}</span>}</div>
      {EPA_REG_PATTERN.test(epa) && <div className="text-[14px] pg-muted tabular-nums">EPA Reg. No. {epa}</div>}
      {product.documentNote && <div className="text-[14px]">{product.documentNote}</div>}
      <div className="flex flex-wrap gap-4">
        {labelLink ? <a href={labelLink.href} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-[48px] items-center text-[14px] font-bold pg-link underline">{product.archived ? "Archived label" : labelLink.text}</a> : <span className="inline-flex min-h-[48px] items-center text-[14px] pg-muted">Label not on file</span>}
        {product.sdsUrl ? <a href={product.sdsUrl} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-[48px] items-center text-[14px] font-bold pg-link underline">SDS</a> : <span className="inline-flex min-h-[48px] items-center text-[14px] pg-muted">SDS not on file</span>}
      </div>
    </div>
  );
}

function SopNotesSection({ mainGoal, visitNotes, programNotes }) {
  const { general, tellCustomer } = splitCustomerNote(visitNotes);
  if (!mainGoal && !general && !tellCustomer && !programNotes.length) return null;
  return (
    <section aria-label="Notes" className="space-y-2">
      <h3 className="m-0 text-[16px] font-bold pg-heading">Notes</h3>
      {mainGoal && <p className="m-0"><strong className="font-bold">Goal:</strong> {mainGoal}</p>}
      {tellCustomer && <div className="pg-tile p-3.5"><div className="text-[14px] font-bold pg-heading">Tell the customer</div><p className="m-0 mt-1">{tellCustomer}</p></div>}
      {general && <p className="m-0 pg-muted">{general}</p>}
      {programNotes.length > 0 && <ul className="m-0 list-disc pl-5 space-y-1 pg-muted">{programNotes.map((n, i) => <li key={i}>{n}</li>)}</ul>}
    </section>
  );
}

export function SopSafety({ title = "Safety", rules }) {
  if (!rules.length) return null;
  return (
    <section aria-label="Safety rules" className="pg-danger p-3.5 space-y-1.5">
      <h3 className="m-0 text-[16px] font-bold pg-danger-text">{title}</h3>
      <ul className="m-0 list-disc pl-5 space-y-1">{rules.map((rule, i) => <li key={i}>{rule}</li>)}</ul>
    </section>
  );
}

export function SopStepList({ title, ariaLabel, items, ordered = false }) {
  if (!items.length) return null;
  const ListTag = ordered ? "ol" : "ul";
  return (
    <section aria-label={ariaLabel} className="space-y-2">
      <h3 className="m-0 text-[16px] font-bold pg-heading">{title}</h3>
      <ListTag className={`m-0 ${ordered ? "list-decimal" : "list-disc"} pl-5 space-y-1.5`}>{items.map((line, i) => <li key={i}>{line}</li>)}</ListTag>
    </section>
  );
}

export default function ProtocolSopSheet({
  open, onClose, inField = false, serviceName, visitTitle, safetyRules = [],
  primaryLines = [], secondaryLines = [], mainGoal = "",
  visitNotes = "", programNotes = [], labelProducts = [],
}) {
  const { sheetClass, closeDensity } = inField
    ? { sheetClass: "protocol-sop-sheet tech-field-portal font-sans", closeDensity: "touch" }
    : { sheetClass: "protocol-sop-sheet font-sans", closeDensity: "comfortable" };
  return (
    <Sheet swipeToClose open={open} onClose={onClose} width="lg" ariaLabel={`${visitTitle || "Protocol"} Full SOP`} className={sheetClass}>
      <SheetHeader className="gap-3">
        <div className="min-w-0">
          <h2 className="m-0 text-[20px] font-bold leading-snug pg-heading">{visitTitle || "Full SOP"}</h2>
          {serviceName && <div className="text-[14px] pg-muted">{serviceName}</div>}
        </div>
        <Button type="button" variant="ghost" density={closeDensity} onClick={onClose} className="shrink-0">Close</Button>
      </SheetHeader>
      <SheetBody className="space-y-5 text-[14px] leading-relaxed">
        <SopSafety rules={safetyRules} />
        <SopStepList title="Steps" ariaLabel="Primary steps" items={primaryLines} ordered />
        <SopStepList title="Secondary and conditional steps" ariaLabel="Secondary steps" items={secondaryLines} />
        <SopNotesSection mainGoal={mainGoal} visitNotes={visitNotes} programNotes={programNotes} />
        {labelProducts.length > 0 && <section aria-label="Labels and SDS" className="space-y-2"><h3 className="m-0 text-[16px] font-bold pg-heading">Labels and SDS</h3><div className="space-y-2">{labelProducts.map((p, i) => <LabelRow key={`${p.name}-${i}`} product={p} />)}</div></section>}
        <section aria-label="Tank mix-safety checker" className="space-y-2"><h3 className="m-0 text-[16px] font-bold pg-heading">Tank mix-safety check</h3><TechMixSafetySection /></section>
      </SheetBody>
      <SheetFooter>
        <Button type="button" variant="ghost" density={closeDensity} onClick={onClose} className="w-full">Close</Button>
      </SheetFooter>
    </Sheet>
  );
}
