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

function Use({ answer: { use, better, first, where, never } }) {
  return <>
    {first && <div className="mb-2">{first}</div>}
    <Products {...use} />
    <div className="mt-2">{where}</div>
    {never && <div style={RED}>{never}</div>}
    {better && <div className="mt-4 border-0 border-t border-solid border-zinc-200 pt-3">
      <div className={QUIET}>{better.line} Not on our shelf yet.</div>
      <Products {...better} />
    </div>}
  </>;
}

export default function DiagnoseAnswer({ answer }) {
  const { line, opens = [] } = answer;
  return <UiSurface density="touch" className="text-16">
    {answer.answer === "use" && <Use answer={answer} />}
    {answer.answer === "adam" && <div style={RED}>{answer.urgent ? "Do not treat or quote it. Call Adam now." : "Do not treat or quote it. Finish the visit."}</div>}
    {line && <div>{line}</div>}
    {opens.length > 0 && <div className={QUIET}>{opens.join(", ")}</div>}
  </UiSurface>;
}
