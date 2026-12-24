// admin-ui-standard: v1
// "Find the rest" for a new product or tool (owner 2026-12-23): its maker's page, manual, safety sheet and store prices, found by
// the office Mac. All of it is shown with its link and none of it is saved.
import { useEffect, useRef, useState } from "react";
import { ActionFeedback, Button, Field, Input } from "../../components/ui";
import { adminFetch, safeExternalHref } from "./inventoryCompactHelpers";

const POLL_MS = 5000;
const PAGES = {
  equipment: [["maker", "Maker"], ["model", "Model"], ["photo_page", "Maker's page"], ["manual", "Manual"]],
  product: [["maker", "Maker"], ["photo_page", "Maker's page"], ["safety_sheet", "Safety sheet"]],
};
const NO_PRICE = { not_found: "Not found at", blocked: "Turned us away", error: "Did not answer" };
const NOT_NOW = { out_of_stock: "out of stock", backorder: "on backorder", restricted: "not sold to Florida" };
// Shown by what was found, and only when found. Every other page is shown by its site, never in the helper's words.
const NAMED = new Set(["maker", "model"]);
const usd = (value) => `$${Number(value).toFixed(2)}`;

const siteOf = (href) => new URL(href).hostname.replace(/^www\./, "");
// Lowest known delivered price per ounce first, as the server picks the best, then prices with an unknown delivery cost, then links to open.
const rank = ({ offer }) => (offer ? offer.deliveredPerOz ?? 1e6 + offer.priceUsd : Infinity);
const byPrice = (a, b) => (rank(a) === rank(b) ? 0 : rank(a) - rank(b));

function PageLink({ href, children }) {
  const url = safeExternalHref(href);
  return url ? <a className="inline-flex min-h-11 items-center text-zinc-900 underline underline-offset-2" href={url} target="_blank" rel="noopener noreferrer">{children}</a> : <span>{children}</span>;
}

function Row({ label, children }) {
  return (
    <li className="grid grid-cols-3 items-center gap-2 border-0 border-t border-solid border-zinc-200 py-2">
      <span className="text-ink-secondary">{label}</span>
      <span className="col-span-2 u-nums">{children}</span>
    </li>
  );
}

function WebPage({ label, fact }) {
  if (!fact) return <Row label={label}>Not found</Row>;
  return <Row label={label}><PageLink href={fact.url}>{NAMED.has(fact.kind) ? fact.value : siteOf(fact.url)}</PageLink>{fact.namesItem === "opens" && <div className="text-ink-secondary">A PDF. Open it to check it is the right one.</div>}</Row>;
}

function offerText({ priceUsd, pack, shippingUsd, shippingEstimated, deliveredUsd, deliveredPerOz, availability }) {
  const delivery = shippingEstimated ? "delivery cost not known" : shippingUsd ? `${usd(deliveredUsd)} delivered` : "free delivery";
  const perOunce = deliveredPerOz ? `${usd(deliveredPerOz)} per oz` : "";
  return [`${usd(priceUsd)}${pack ? ` for ${pack.replace(/\bounces?\b/i, "oz")}` : ""}`, delivery, perOunce, NOT_NOW[availability]].filter(Boolean).join(" \u00b7 ");
}

function StoreRow({ row, best }) {
  if (row.status === "unproven") return <Row label={row.store}><PageLink href={row.url}>Same name, not confirmed</PageLink></Row>;
  return <Row label={row.store}><PageLink href={row.url}>{offerText(row.offer)}</PageLink>{best && <div className="font-semibold">Lowest known price per ounce, delivered</div>}</Row>;
}

function ToolStore({ fact }) {
  return <Row label={siteOf(fact.url)}><PageLink href={fact.url}>{fact.priceUsd ? `${usd(fact.priceUsd)} \u00b7 delivery not checked` : "Open to see the price"}</PageLink>{fact.soldAs && <div className="text-ink-secondary">{fact.soldAs}</div>}</Row>;
}

function Finds({ kind, finds }) {
  const facts = finds.web?.facts || [];
  const stores = finds.stores?.stores || [];
  const listed = stores.filter((row) => !NO_PRICE[row.status]).sort(byPrice);
  const tools = kind === "equipment" ? facts.filter((fact) => fact.kind === "store_page") : [];
  return (
    <div className="grid gap-2">
      {!finds.web && <ActionFeedback error>The web search did not finish.</ActionFeedback>}
      {!finds.stores && <ActionFeedback error>The store search did not finish.</ActionFeedback>}
      <ul className="m-0 list-none p-0" aria-label="What was found">
        {finds.web && PAGES[kind].map(([key, label]) => [key, label, facts.find((fact) => fact.kind === key)])
          .filter(([key, , fact]) => fact || !NAMED.has(key)).map(([key, label, fact]) => <WebPage key={key} label={label} fact={fact} />)}
        {listed.map((row) => <StoreRow key={row.store} row={row} best={row.store === finds.stores.best} />)}
        {Object.entries(NO_PRICE).map(([status, label]) => {
          const names = stores.filter((row) => row.status === status).map((row) => row.store);
          return names.length > 0 && <Row key={status} label={label}>{names.join(", ")}</Row>;
        })}
        {tools.map((fact) => <ToolStore key={fact.url} fact={fact} />)}
      </ul>
      <p className="m-0 text-ink-secondary">Checked {new Date(finds.foundAt).toLocaleString("en-US", { timeZone: "America/New_York", dateStyle: "medium", timeStyle: "short" })}. Nothing here is saved.</p>
    </div>
  );
}

// Asks, then checks every few seconds until the office Mac has answered. A closed form or a changed request stops it.
function useFinds(request) {
  const [finds, setFinds] = useState(null);
  const [error, setError] = useState("");
  const turn = useRef(0);
  const asked = JSON.stringify(request); // another name, size or EPA number is another lookup
  useEffect(() => {
    setFinds(null);
    setError("");
    return () => { turn.current += 1; };
  }, [asked]);
  const ask = async () => {
    turn.current += 1;
    const mine = turn.current;
    const current = () => turn.current === mine;
    setError("");
    setFinds({ status: "waiting" });
    try {
      let next = await adminFetch("/admin/inventory/item-finds", { method: "POST", body: asked });
      while (current() && ["waiting", "working"].includes(next.status)) {
        await new Promise((resolve) => { setTimeout(resolve, POLL_MS); });
        if (current()) next = await adminFetch(`/admin/inventory/item-finds/${next.id}`);
      }
      if (!current()) return;
      setFinds(next.status === "done" ? next : null);
      if (next.status === "failed") setError(next.error);
    } catch (err) {
      if (!current()) return;
      setFinds(null);
      setError(err.message);
    }
  };
  return { finds, error, ask };
}

export default function ItemFinds({ kind, name: typed, registration }) {
  const name = (typed || "").replace(/\s+/g, " ").trim();
  const [size, setSize] = useState("");
  const product = kind === "product";
  const { finds, error, ask } = useFinds({ kind, name, ...(product && { size: size.trim(), registration }) });
  const busy = Boolean(finds) && finds.status !== "done";
  return (
    <div className="grid gap-2">
      {product && <Field label="Pack size" help="Stores show a price only for a known size"><Input value={size} maxLength={40} placeholder="78 oz" onChange={(e) => setSize(e.target.value)} /></Field>}
      <Button variant="ghost" disabled={!name || busy} onClick={ask}>{busy ? "Looking…" : "Find pages and prices"}</Button>
      {busy && <p role="status" className="m-0 text-ink-secondary">The office Mac is looking. This takes a minute or two.</p>}
      {error && <ActionFeedback error>{error}</ActionFeedback>}
      {finds?.status === "done" && <Finds kind={kind} finds={finds} />}
    </div>
  );
}
