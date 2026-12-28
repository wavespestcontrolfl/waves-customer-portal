// admin-ui-standard: v1
// One product of the SOP library: its picture, label and SDS, how to use it safely, its reviewed rates in the label's own words, and the
// label's pages.
import React, { useState } from "react";
import { moaText } from "../../lib/moa-text";
import { EPA_REG_PATTERN } from "../../lib/product-label";
import { ProductPicture } from "../schedule/SlideParts";
import { ProductDocument } from "../ProductDocumentLink";
import { ActionFeedback, Card, CardBody } from "../ui";
import { matchingProducts } from "./fieldProductSearch";
import { counted } from "./mixUses";
import { DocLink, ProductLinks, documentsOf } from "./ServiceSopSheet";
import SheetRows, { InfoSheet, OpenRow, RowCard } from "./SheetRows";
import useLibraryData from "./useLibraryData";
import useProducts from "./useProducts";

export const productNote = ({ formulation, epa, archived }) => [formulation, EPA_REG_PATTERN.test(epa || "") && `EPA ${epa}`, archived && "Archived"].filter(Boolean).join(" · ");

const PART = { heading: "Table heading", instructions: "Instructions", restriction: "Restriction" };

const sameFile = (page, label) => Boolean(label) && page.split("#")[0] === label.split("#")[0];

// The label's own table heading, the rate, then what the label says about using it, each with its page.
function RatePassage({ product, use }) {
  const context = use.context || [];
  const headings = context.filter((part) => part.kind === "heading");
  return (
    <div className="space-y-2 px-4 pb-3">
      {[...headings, use, ...context.filter((part) => !headings.includes(part))].map((part, i) => (
        <div key={i}>
          <p className="m-0 whitespace-pre-line break-words">{part.quote}</p>
          {/* A page number is only good in the edition it was read from. */}
          <DocLink href={part.url} document={sameFile(part.url, product.labelUrl) ? documentsOf(product)("label", part.page) : undefined}>{`${PART[part.kind] || "Label"} · Page ${part.page}`}</DocLink>
        </div>
      ))}
    </div>
  );
}

// A rate is for one use on the label, so the person picks the use. Only a question that names one use exactly opens on it.
function Rates({ product, question }) {
  const [match] = matchingProducts([product], question);
  const uses = (match.noMatch ? match.uses : match.directions) || [];
  const direct = uses.length === 1 && Boolean(match.qualified) && !match.noMatch;
  const [open, setOpen] = useState(direct ? 0 : null);
  if (!uses.length) return <SheetRows title="Rates" lines={["Rate not verified. Check the label."]} />;
  return (
    <RowCard title="Rates">
      {match.noMatch && <li className="px-4 py-3">No reviewed match for those words. Choose a use only if it matches the job. If none does, check the label.</li>}
      {!match.noMatch && !direct && <li className="px-4 py-3">Choose the label use that matches the job.</li>}
      {uses.map((use, i) => (
        <OpenRow key={i} name={[use.useSite, use.targets, use.method].filter(Boolean).join(" · ")} expanded={open === i} onOpen={() => setOpen(open === i ? null : i)}>
          <RatePassage product={product} use={use} />
        </OpenRow>
      ))}
    </RowCard>
  );
}

// What the catalog has from its label. A label document of no product has none of it.
function LabelFacts({ id }) {
  const { data, error, retry } = useProducts();
  const facts = data?.find((product) => product.id === id) || {};
  return <>
    {error && <ActionFeedback error onRetry={retry}>{data ? "Safety is not up to date." : "Could not load Safety. Check the label."}</ActionFeedback>}
    <SheetRows title="Safety" lines={[
      facts.burnOrSiteWarning,
      facts.restrictedUse && "Restricted Use Pesticide (RUP) — check license and label before applying.",
      facts.techSelectable === false && "Office only — hidden from residential technician pickers.",
      facts.signalWord && `Signal word: ${facts.signalWord}`,
      facts.reentry,
      facts.reiHours && `Re-entry: ${counted(facts.reiHours, "hours")}`,
      facts.rainFreeHours && `Rain-free: ${counted(facts.rainFreeHours, "hours")}`,
      facts.maxWindMph && `Wind: at most ${facts.maxWindMph} mph`,
      facts.pollinatorPrecautions,
    ]} />
    <SheetRows title="Active ingredient" lines={[facts.activeIngredient, facts.moaGroup && `MOA ${moaText(facts.moaGroup)}`]} />
  </>;
}

/** `product` as the search or an SOP names it. An SOP's product and a label document are whole; the search's asks for the rest. */
export default function ProductSheet({ product, question = "", onClose }) {
  const whole = product.directions || product.documentOnly;
  const { data, error, retry } = useLibraryData(whole ? "" : `productId=${product.id}`);
  const full = whole ? product : data?.products?.[0];
  const [page, setPage] = useState(null);
  return (
    <InfoSheet title={product.product} note={productNote(full || product)} onClose={onClose}>
      {error && <ActionFeedback error onRetry={retry}>Could not load this product.</ActionFeedback>}
      {!full && !error && <ActionFeedback>Loading</ActionFeedback>}
      {full && <>
        <Card><CardBody className="flex items-center gap-4">
          <span className="slide-picture"><ProductPicture productId={product.id} /></span>
          <span className="min-w-0 flex-1"><ProductLinks product={full} /></span>
        </CardBody></Card>
        <LabelFacts id={product.id} />
        <Rates product={full} question={question} />
        {full.sections?.length > 0 && <RowCard title="Label pages">
          {full.sections.map((section) => <OpenRow key={section.page} name={section.title} note={`Page ${section.page}`} onOpen={() => setPage(section.page)} />)}
        </RowCard>}
        {page && <ProductDocument {...documentsOf(full)("label", page)} url={full.labelUrl} onClose={() => setPage(null)} />}
      </>}
    </InfoSheet>
  );
}
