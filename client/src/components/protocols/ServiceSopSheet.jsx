// admin-ui-standard: v1
import React from "react";
import { EPA_REG_PATTERN, productLabelLink } from "../../lib/product-label";
import { ProductPicture, Section, gearPicture } from "../schedule/SlideParts";
import { Slide } from "../schedule/SlideRow";
import { Button, Sheet, SheetBody, SheetHeader, UiSurface } from "../ui";
import SheetRows from "./SheetRows";

function DocLink({ href, children }) {
  return <a href={href} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center text-16 font-medium text-[var(--waves-ocean)] no-underline u-focus-ring">{children}</a>;
}

function ProductSlide({ product }) {
  const label = productLabelLink({ labelUrl: product.labelUrl, epaRegNumber: product.epa });
  return (
    <Slide picture={<ProductPicture productId={product.id} />} name={product.product} note={EPA_REG_PATTERN.test(product.epa || "") && `EPA ${product.epa}`}>
      {product.documentNote && <p className="m-0 mb-1">{product.documentNote}</p>}
      <span className="flex flex-wrap items-center gap-x-5">
        {label ? <DocLink href={label.href}>{product.archived ? "Archived label" : label.text}</DocLink> : <span>No label on file</span>}
        {product.sdsUrl ? <DocLink href={product.sdsUrl}>SDS</DocLink> : <span>No SDS on file</span>}
      </span>
    </Slide>
  );
}

// Section titles and the notice come from the server, which prints the same ones on the PDF.
function SopContent({ sop, download }) {
  const [safety, steps, ifNeeded, notes] = sop.labels.sections;
  // An SOP saved with a visit before 2026-12-25 names no equipment.
  const gear = sop.gear || [];
  return <>
    {download}
    {sop.products.length > 0 && <Section title="Products">{sop.products.map((product, i) => <ProductSlide key={i} product={product} />)}</Section>}
    {gear.length > 0 && <Section title="Equipment">{gear.map((item) => <Slide key={item.key} picture={gearPicture(item)} name={item.name} />)}</Section>}
    <SheetRows title={safety} lines={[sop.labels.notice, ...sop.safetyRules]} />
    <SheetRows title={steps} lines={sop.primaryLines} ordered />
    <SheetRows title={ifNeeded} lines={sop.secondaryLines} />
    <SheetRows title={notes} lines={[sop.mainGoal && `Goal: ${sop.mainGoal}`, ...sop.notes]} />
    <p className="m-0 text-14 text-ink-secondary">{[`Revision ${sop.revision}`, sop.effectiveDate && `Effective ${sop.effectiveDate}`].filter(Boolean).join(" · ")}</p>
  </>;
}

function LoadError({ retry }) {
  return <div role="alert" className="space-y-3">
    <p className="m-0">{navigator.onLine === false
      ? "You are offline. This SOP opens when the connection is back."
      : "Could not load this SOP."}</p>
    <Button variant="primary" className="min-h-12 w-full" onClick={retry}>Retry</Button>
  </div>;
}

function SopBody({ detail, retry, download }) {
  if (detail.error) return <LoadError retry={retry} />;
  if (!detail.data) return <p role="status" className="m-0">Loading…</p>;
  if (!detail.data.available) return <p role="alert" className="m-0">{detail.data.unavailableReason || "SOP unavailable."}</p>;
  return <SopContent sop={detail.data} download={download} />;
}

export default function ServiceSopSheet({ service, detail, retry, onClose, onDownload, saving, busy, message, after = null }) {
  const sop = detail.data?.available ? detail.data : null;
  const visit = sop && [sop.grass, sop.service.month, sop.service.visitTitle !== service.name && sop.service.visitTitle].filter(Boolean).join(" · ");
  return (
    <Sheet swipeToClose={!after} open onClose={onClose} width="lg" ariaLabel={service.name + (service.checklist ? " checklist" : " SOP")}>
      <SheetHeader className="gap-3">
        <div className="min-w-0">
          <h2 className="m-0 break-words text-18 font-medium text-zinc-900">{service.name}</h2>
          {visit && <div className="text-14 text-ink-secondary">{visit}</div>}
        </div>
        <Button variant="ghost" density="comfortable" onClick={onClose} className="shrink-0">Close</Button>
      </SheetHeader>
      <SheetBody>
        <UiSurface density="comfortable" className="space-y-5 text-16 text-zinc-900">
          {message && <p role="alert" className="m-0">{message}</p>}
          <SopBody detail={detail} retry={retry} download={
            <Button variant="primary" disabled={busy} onClick={onDownload} className="min-h-12 w-full sm:w-auto">{saving ? "Saving…" : "Download"}</Button>} />
          {after}
        </UiSurface>
      </SheetBody>
    </Sheet>
  );
}
