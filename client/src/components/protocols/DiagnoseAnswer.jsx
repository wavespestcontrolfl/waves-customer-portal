// admin-ui-standard: v1
// What to do about one problem Diagnose names: use a product, leave it, or ask Adam. The words and amounts are the approved answer's
// own (server/data/diagnose-answers.json); nothing here comes from a photo.
import React from "react";
import ProductName from "../admin/ProductName";
import { UiSurface } from "../ui";

const RED = { color: "var(--waves-ring-alert)" };
const QUIET = "text-ink-secondary";

// Two products go on together, so their one amount comes under both.
function Products({ products, amount }) {
  if (products.length === 1) return <ProductName product={products[0]} amount={amount} />;
  return <>{products.map((product) => <div key={product.name} className="mb-2"><ProductName product={product} /></div>)}<div className="font-medium">{amount}</div></>;
}

// The rest of what he approves: when it may go on again, the label's limits, and what the grass changes.
export function Limits({ part, named = false }) {
  const grass = part?.grass || [];
  if (!part?.repeat && !part?.limits && !grass.length) return null;
  return <div className="mt-2 text-14 text-ink-secondary">
    {named && <div className="font-medium">{part.products.map(({ name }) => name).join(" + ")}</div>}
    {part.repeat && <div>{`Again: ${part.repeat}`}</div>}
    {part.limits && <div>{`Limits: ${part.limits}`}</div>}
    {grass.map((text) => <div key={text}>{text}</div>)}
  </div>;
}

// `actions(part, better)`: the buttons under a product, where there are any.
function Use({ answer: { use, better, first, where, never }, actions }) {
  return <>
    {first && <div className="mb-2">{first}</div>}
    <Products {...use} />
    <div className="mt-2">{where}</div>
    {never && <div style={RED}>{never}</div>}
    {actions && <><Limits part={use} />{actions(use, false)}</>}
    {better && <div className="mt-4 border-0 border-t border-solid border-zinc-200 pt-3">
      <div className={QUIET}>{better.line} Not on our shelf yet.</div>
      <Products {...better} />
      {actions && <><Limits part={better} />{actions(better, true)}</>}
    </div>}
  </>;
}

export default function DiagnoseAnswer({ answer, actions }) {
  const { line, opens = [] } = answer;
  return <UiSurface density="touch" className="text-16">
    {answer.answer === "use" && <Use answer={answer} actions={actions} />}
    {answer.answer === "adam" && <div style={RED}>{answer.urgent ? "Do not treat or quote it. Call Adam now." : "Do not treat or quote it. Finish the visit."}</div>}
    {line && <div>{line}</div>}
    {opens.length > 0 && <div className={QUIET}>{opens.join(", ")}</div>}
  </UiSurface>;
}
