// admin-ui-standard: v1
// What to do about one problem Diagnose names: use a product, leave it, or ask Adam. The words and amounts are the approved answer's
// own (server/data/diagnose-answers.json); nothing here comes from a photo.
import React from "react";
import ProductName from "../admin/ProductName";
import ProductPhoto from "../ProductPhoto";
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

// What puts it down, from our own Equipment. Two of them: either one does it. `order(tool)`: the button for one we do not have.
function Gear({ gear = [], order }) {
  if (!gear.length) return null;
  return <ul className="m-0 my-3 list-none space-y-2 p-0" aria-label="Equipment">
    {gear.map(({ key, name, note, photo, missing, asked }, i) => <li key={key} className="flex items-center gap-3">
      <ProductPhoto url={photo} size={52} />
      <div className="min-w-0 flex-1">
        <div className="font-medium">{i > 0 && "or "}{name}</div>
        {note && <div className="text-14 text-ink-secondary">{note}</div>}
        {missing && <div className="text-14" style={RED}>Not in Equipment</div>}
      </div>
      {missing && order?.({ kind: "equipment", name, asked })}
    </li>)}
  </ul>;
}

// `actions(part, better)`: the buttons under a product, where there are any.
function Use({ answer: { use, better, first, where, never, gear }, actions, order }) {
  return <>
    {first && <div className="mb-2">{first}</div>}
    <Products {...use} />
    <div className="mt-2">{where}</div>
    {never && <div style={RED}>{never}</div>}
    <Gear gear={gear} order={order} />
    {actions && <><Limits part={use} />{actions(use, false)}</>}
    {better && <div className="mt-4 border-0 border-t border-solid border-zinc-200 pt-3">
      <div className={QUIET}>{better.line} Not on our shelf yet.</div>
      <Products {...better} />
      {actions && <><Limits part={better} />{actions(better, true)}</>}
    </div>}
  </>;
}

export default function DiagnoseAnswer({ answer, actions, order }) {
  const { line, opens = [] } = answer;
  return <UiSurface density="touch" className="text-16">
    {answer.answer === "use" && <Use answer={answer} actions={actions} order={order} />}
    {answer.answer === "adam" && <div style={RED}>{answer.urgent ? "Do not treat or quote it. Call Adam now." : "Do not treat or quote it. Finish the visit."}</div>}
    {line && <div>{line}</div>}
    {opens.length > 0 && <div className={QUIET}>{opens.join(", ")}</div>}
  </UiSurface>;
}
