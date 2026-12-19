import React from "react";
import { Sheet, SheetBody, SheetFooter, SheetHeader } from "../ui";
import TechMixSafetySection from "../tech/TechMixSafetySection";
import { formatGenericTag } from "../../lib/approved-product-generics";
import { EPA_REG_PATTERN, productLabelLink } from "../../lib/product-label";

function splitCustomerNote(notesText) {
  const raw = String(notesText || "").trim();
  const match = raw.match(/(.*?)Tell the customer:\s*(.+)$/is);
  return match ? { general: match[1].trim(), tellCustomer: match[2].trim() } : { general: raw, tellCustomer: "" };
}

function LabelRow({ product }) {
  const epa = String(product.epa || product.epaRegNumber || "").trim();
  const labelLink = productLabelLink({ labelUrl: product.labelUrl, epaRegNumber: epa });
  return (
    <div className="rounded-[4px] bg-[#F4F4F5] p-3 space-y-1">
      <div className="text-[16px] font-bold text-[#111827]">
        {product.name}
        {product.generic && <span className="font-normal text-[#52525B]">{formatGenericTag(product.generic)}</span>}
      </div>
      {EPA_REG_PATTERN.test(epa) && <div className="text-[14px] text-[#52525B] tabular-nums">EPA Reg. No. {epa}</div>}
      <div className="flex flex-wrap gap-4">
        {labelLink
          ? <a href={labelLink.href} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-[48px] items-center text-[14px] font-bold text-[#065A8C] underline">{labelLink.text}</a>
          : <span className="inline-flex min-h-[48px] items-center text-[14px] text-[#52525B]">Label not on file</span>}
        {product.sdsUrl
          ? <a href={product.sdsUrl} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-[48px] items-center text-[14px] font-bold text-[#065A8C] underline">SDS</a>
          : <span className="inline-flex min-h-[48px] items-center text-[14px] text-[#52525B]">SDS not on file</span>}
      </div>
    </div>
  );
}

function SopNotesSection({ mainGoal, visitNotes, programNotes }) {
  const { general, tellCustomer } = splitCustomerNote(visitNotes);
  if (!mainGoal && !general && !tellCustomer && !programNotes.length) return null;
  return (
    <section aria-label="Notes" className="space-y-2">
      <h3 className="m-0 text-[16px] font-bold text-[#111827]">Notes</h3>
      {mainGoal && <p className="m-0"><strong className="font-bold">Goal:</strong> {mainGoal}</p>}
      {tellCustomer && (
        <div className="rounded-[4px] bg-[#F4F4F5] p-3">
          <div className="text-[14px] font-bold text-[#111827]">Tell the customer</div>
          <p className="m-0 mt-1">{tellCustomer}</p>
        </div>
      )}
      {general && <p className="m-0 text-[#52525B]">{general}</p>}
      {programNotes.length > 0 && <ul className="m-0 list-disc pl-5 space-y-1 text-[#52525B]">{programNotes.map((n, i) => <li key={i}>{n}</li>)}</ul>}
    </section>
  );
}

function SopStepList({ title, ariaLabel, items, ordered = false }) {
  if (!items.length) return null;
  const ListTag = ordered ? "ol" : "ul";
  return (
    <section aria-label={ariaLabel} className="space-y-2">
      <h3 className="m-0 text-[16px] font-bold text-[#111827]">{title}</h3>
      <ListTag className={`m-0 ${ordered ? "list-decimal" : "list-disc"} pl-5 space-y-1.5`}>{items.map((line, i) => <li key={i}>{line}</li>)}</ListTag>
    </section>
  );
}

export default function ProtocolSopSheet({
  open, onClose, serviceName, visitTitle, safetyRules = [],
  primaryLines = [], secondaryLines = [], mainGoal = "",
  visitNotes = "", programNotes = [], labelProducts = [],
}) {
  return (
    <Sheet open={open} onClose={onClose} width="lg" ariaLabel={`${visitTitle || "Protocol"} Full SOP`} className="font-sans text-[#111827]">
      <SheetHeader className="gap-3">
        <div className="min-w-0">
          <h2 className="m-0 text-[20px] font-bold leading-snug text-[#111827]">{visitTitle || "Full SOP"}</h2>
          {serviceName && <div className="text-[14px] text-[#52525B]">{serviceName}</div>}
        </div>
        <button type="button" onClick={onClose} className="min-h-[48px] shrink-0 rounded-[4px] border-0 bg-[#F4F4F5] px-4 text-[14px] font-bold text-[#111827] cursor-pointer">Close</button>
      </SheetHeader>
      <SheetBody className="space-y-5 text-[14px] leading-relaxed text-[#111827]">
        {safetyRules.length > 0 && (
          <section aria-label="Safety rules" className="rounded-[4px] bg-[#FBEDEC] p-3 space-y-1.5">
            <h3 className="m-0 text-[16px] font-bold text-[#C8312F]">Safety</h3>
            <ul className="m-0 list-disc pl-5 space-y-1">{safetyRules.map((rule, i) => <li key={i}>{rule}</li>)}</ul>
          </section>
        )}
        <SopStepList title="Steps" ariaLabel="Primary steps" items={primaryLines} ordered />
        <SopStepList title="Secondary and conditional steps" ariaLabel="Secondary steps" items={secondaryLines} />
        <SopNotesSection mainGoal={mainGoal} visitNotes={visitNotes} programNotes={programNotes} />
        {labelProducts.length > 0 && <section aria-label="Labels and SDS" className="space-y-2"><h3 className="m-0 text-[16px] font-bold text-[#111827]">Labels and SDS</h3><div className="space-y-2">{labelProducts.map((p, i) => <LabelRow key={`${p.name}-${i}`} product={p} />)}</div></section>}
        <section aria-label="Tank mix-safety checker" className="space-y-2"><h3 className="m-0 text-[16px] font-bold text-[#111827]">Tank mix-safety check</h3><TechMixSafetySection /></section>
      </SheetBody>
      <SheetFooter>
        <button type="button" onClick={onClose} className="min-h-[48px] rounded-[4px] border-0 bg-[#111827] px-5 text-[14px] font-bold text-white cursor-pointer">Close</button>
      </SheetFooter>
    </Sheet>
  );
}
