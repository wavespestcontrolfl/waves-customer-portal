// admin-ui-standard: v1
// The lawn mixing sheet, in the rows an SOP is made of (SheetRows.jsx). Its words come from shared/tank-sheet.cjs, which the PDF reads too.
import React from "react";
import { buildTankSheet } from "@tank-sheet";
import PdfActions, { fetchPdf } from "../../components/PdfActions";
import { ProductPhotoById } from "../../components/ProductPhoto";
import { DocLink } from "../../components/protocols/ServiceSopSheet";
import { OpenRow, RowCard } from "../../components/protocols/SheetRows";
import { UiSurface, cn } from "../../components/ui";

const TONES = { alert: "text-alert-fg", strong: "font-medium", "strong-alert": "font-medium text-alert-fg" };

const TextRow = ({ children }) => <li className="break-words border-t border-hairline border-zinc-200 px-4 py-3 first:border-t-0">{children}</li>;

function Block({ block }) {
  if (block.name) return <OpenRow name={block.name} value={block.value} />;
  if (block.fact) {
    return <TextRow>
      <div className="text-14 text-ink-secondary">{block.fact}</div>
      <div>{block.text}</div>
      {block.alerts.map((text) => <div key={text} className="font-medium text-alert-fg">{text}</div>)}
    </TextRow>;
  }
  if (block.fold) {
    return <TextRow>
      <details>
        <summary className="cursor-pointer font-medium">{block.fold} ({block.lines.length})</summary>
        {block.lines.map((line) => <p key={line} className="m-0 mt-2 text-alert-fg">{line}</p>)}
      </details>
    </TextRow>;
  }
  if (block.links) {
    return <TextRow>
      <div className="flex flex-wrap items-center gap-x-5">
        {block.links.map(({ text, href }) => (href ? <DocLink key={text} href={href}>{text}</DocLink> : <span key={text}>{text}</span>))}
      </div>
    </TextRow>;
  }
  return <TextRow><p className={cn("m-0", TONES[block.tone])}>{block.text}</p></TextRow>;
}

/** `pdfPath` is the request the plan came from, as a PDF. */
export default function ProtocolTankSheet({ plan, safetyRules = [], pdfPath }) {
  const sheet = buildTankSheet(plan, safetyRules);
  return (
    <UiSurface density="comfortable" className="space-y-5 text-16 text-zinc-900">
      {pdfPath && <PdfActions key={pdfPath} title={sheet.title} getPdf={() => fetchPdf(pdfPath)} />}
      {sheet.sections.map(({ title, productId, amount, blocks }, index) => (
        <RowCard key={`${title}-${index}`} title={title}>
          {amount && <OpenRow picture={<ProductPhotoById productId={productId} size={44} />} name={amount} />}
          {blocks.map((block, i) => <Block key={i} block={block} />)}
        </RowCard>
      ))}
    </UiSurface>
  );
}
