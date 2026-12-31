// admin-ui-standard: v1
import React from "react";
import { EPA_REG_PATTERN, productLabelLink } from "../../lib/product-label";
import EquipmentSection from "../schedule/EquipmentSection";
import { ProductPicture, Section } from "../schedule/SlideParts";
import { Slide } from "../schedule/SlideRow";
import PdfActions from "../PdfActions";
import ProductDocumentLink from "../ProductDocumentLink";
import { Button } from "../ui";
import SheetRows, { InfoSheet, OpenRow, RowCard } from "./SheetRows";
import StepCard, { stepCardKey } from "./StepCard";

/** A link's look. `document` is what ProductDocumentLink opens inside the portal; without one it is a link to `href`. */
export function DocLink({ href, document = { product: {} }, children }) {
  return <ProductDocumentLink {...document} url={href} className="inline-flex min-h-11 cursor-pointer items-center border-0 bg-transparent p-0 text-left text-16 font-medium text-[var(--waves-ocean)] no-underline u-focus-ring">{children}</ProductDocumentLink>;
}

/** What an SOP's product is to the viewer, for one of its documents. */
export const documentsOf = ({ id, product, name, sections }) => (type, page) => ({ product: { id, name: product || name, labelSections: sections }, type, page });

export function ProductLinks({ product }) {
  const label = productLabelLink({ labelUrl: product.labelUrl, epaRegNumber: product.epa });
  const document = documentsOf(product);
  return <>
    {product.documentNote && <p className="m-0 mb-1">{product.documentNote}</p>}
    <span className="flex flex-wrap items-center gap-x-5">
      {label ? <DocLink href={label.href} document={document(product.labelUrl && "label")}>{product.archived ? "Archived label" : label.text}</DocLink> : <span>No label on file</span>}
      {product.sdsUrl ? <DocLink href={product.sdsUrl} document={document("sds")}>SDS</DocLink> : <span>No SDS on file</span>}
    </span>
  </>;
}

const ProductSlide = ({ product, onOpen }) => (
  <Slide picture={<ProductPicture productId={product.id} />} name={product.product} onOpen={onOpen} note={EPA_REG_PATTERN.test(product.epa || "") && `EPA ${product.epa}`}>
    <ProductLinks product={product} />
  </Slide>
);

/** The steps. Our protocols write a visit's own title above them, and the pop-up has that at the top. */
export const mainSteps = ({ service, primaryLines }) => primaryLines.filter((line) => ![service.name, service.visitTitle].includes(line));

// Section titles and the notice come from the server, which prints the same ones on the PDF.
function SopContent({ sop, pdf, layer, onProduct }) {
  const [safety, steps, ifNeeded, notes] = sop.labels.sections;
  const products = (title) => sop.products.length > 0 && <Section title={title}>{sop.products.map((product, i) => <ProductSlide key={i} product={product} onOpen={onProduct && (() => onProduct(product))} />)}</Section>;
  const card = sop[stepCardKey(sop)];
  if (card) return <>
    {/* A step card has its own safety, on its steps. What every visit starts with stands above it; the lawn's is in its list below. */}
    {!sop.lawn && <SheetRows title={safety} lines={sop.everyVisit || []} />}
    <StepCard of={sop} note={card.note} labels={products("Labels")} grass={sop.grass} layer={layer} />
    {sop.lawn && <><SheetRows title={safety} lines={[sop.labels.notice, ...sop.safetyRules]} /><SheetRows title={notes} lines={sop.notes} /></>}
    {/* Its products' labels and safety sheets. The general pest card has them in its Bring step. */}
    {!sop.pestCard && products("Labels")}
    {pdf}
  </>;
  return <>
    {pdf}
    {products("Products")}
    {/* An SOP saved with a visit before 2026-12-25 names no equipment. */}
    <EquipmentSection gear={sop.gear} layer={layer} />
    {(sop.priceList || []).map(({ title, rows }) => <RowCard key={title} title={title}>{rows.map(({ label, price }) => <OpenRow key={label} name={label} value={price} />)}</RowCard>)}
    <SheetRows title={safety} lines={[sop.labels.notice, ...sop.safetyRules]} />
    <SheetRows title={steps} lines={mainSteps(sop)} ordered />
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

function SopBody({ detail, retry, ...content }) {
  if (detail.error) return <LoadError retry={retry} />;
  if (!detail.data) return <p role="status" className="m-0">Loading…</p>;
  if (!detail.data.available) return <p role="alert" className="m-0">{detail.data.unavailableReason || "SOP unavailable."}</p>;
  return <SopContent sop={detail.data} {...content} />;
}

// `choice` is what the SOP is picked by, its grass and month. Until it says one, `detail` is null. `onProduct` opens a product's own
// pop-up, in the library only.
export default function ServiceSopSheet({ service, choice, detail, retry, layer, onClose, getPdf, onProduct, onMessage, after = null }) {
  const sop = detail?.data?.available ? detail.data : null;
  const perYear = sop?.treeShrub?.perYear;
  const visit = sop && [perYear && `${perYear} a year`, !choice && sop.grass, !choice && sop.service.month, sop.service.visitTitle !== service.name && sop.service.visitTitle].filter(Boolean).join(" · ");
  return (
    <InfoSheet title={service.name} note={visit} ariaLabel={service.name + (service.checklist ? " checklist" : " SOP")} swipeToClose={!after} layer={layer} onClose={onClose}>
      {choice}
      {detail && <SopBody detail={detail} retry={retry} layer={layer} onProduct={onProduct} pdf={<PdfActions title={service.name} getPdf={getPdf} onMessage={onMessage} />} />}
      {after}
    </InfoSheet>
  );
}
