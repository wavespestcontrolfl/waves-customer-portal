// admin-ui-standard: v1
// What else may go in the tank with a product (owner 2026-11-27: a warning, it never blocks a visit). Until another product is picked it
// lists the rules on file for this one, then the server's answer for each pair in the tank.
import React, { useState } from "react";
import useAnswer from "../../hooks/useAnswer";
import { staffProductName } from "../../lib/staff-product-name";
import { ActionFeedback, Select, cn } from "../ui";
import { groupProducts } from "./mixUses";
import { OpenRow, RowCard, TakeOff } from "./SheetRows";

const TANK_MAX = 5;
// From the strictest. The words are the office's own on Services, Mixing, Safety.
const VERDICTS = { never: "Never", caution: "Caution", unknown: "No rule", ok: "Yes" };
const ORDER = Object.keys(VERDICTS);

const option = ({ id, name }) => <option key={id} value={id}>{name}</option>;
export const ProductSelect = ({ label, products, lines, value, onChange }) => (
  <Select aria-label={label} value={value} onChange={(event) => onChange(event.target.value)}>
    <option value="">Product</option>
    {groupProducts(products, lines).map(([title, rows]) => (title ? rows.length > 0 && <optgroup key={title} label={title}>{rows.map(option)}</optgroup> : rows.map(option)))}
  </Select>
);

const said = (reasons, text) => reasons.some((reason) => reason.toLowerCase().includes(text.toLowerCase().replace(/\.$/, "")));
const withJarTest = (reasons, { jarTestRequired, verdict }) => (jarTestRequired && verdict !== "never" && !said(reasons, "Jar test first.") ? [...reasons, "Jar test first."] : reasons);

// Why a pair may or may not mix. One reason is enough for a no. Another product's own label note shows with that product, not here.
function reasonsOf(id, pair) {
  const others = pair.verdict === "never" ? [] : pair.entries.filter(({ field, productId, verdict }) => (field !== "compatibility_notes" || productId === id) && (verdict !== "ok" || pair.verdict === "ok"));
  const first = pair.reason.replace(/^No rule on file\. /, ""); // the row says that already
  return withJarTest(others.reduce((reasons, { reason }) => (said(reasons, reason) ? reasons : [...reasons, reason]), [first]), pair);
}

const rulesOf = (id, rules) => rules.filter(({ productAId, productBId }) => [productAId, productBId].includes(id))
  .map((rule) => ({ ...rule, other: rule.groupLabel || (rule.productAId === id ? rule.productBName : rule.productAName) }))
  .sort((a, b) => ORDER.indexOf(a.verdict) - ORDER.indexOf(b.verdict));

const VerdictRow = ({ verdict, word = VERDICTS[verdict], lines, children, ...row }) => (
  <OpenRow value={<span className={cn(verdict === "never" && "text-alert-fg")}>{word}</span>} expanded={lines.length > 0 || Boolean(children)} {...row}>
    <div className="space-y-1 px-4 pb-3">{lines.map((line, i) => <div key={i}>{line}</div>)}{children}</div>
  </OpenRow>
);

// The server's answer for a product of the same visit. A yes or a "No rule" has nothing to add to its word.
function PairRow({ id, pair }) {
  const plain = ["ok", "unknown"].includes(pair.verdict);
  return <VerdictRow name={staffProductName(pair.productBName).both} verdict={pair.verdict} word={pair.verdict === "ok" && pair.jarTestRequired ? "Yes, jar test" : undefined} lines={plain ? [] : reasonsOf(id, pair)} />;
}
const strictestFirst = (pairs) => [...pairs].sort((a, b) => ORDER.indexOf(a.verdict) - ORDER.indexOf(b.verdict));

// A product added to the tank, with each one that was in it before.
function AddedRow({ product: { id, name }, before, onTakeOff }) {
  const { data, error, retry } = useAnswer(`/admin/product-mix-rules/check?productIds=${[id, ...before].join(",")}`);
  const pairs = data ? data.pairs.filter(({ productAId }) => productAId === id) : [];
  const lines = pairs.flatMap((pair) => reasonsOf(id, pair).map((text, i) => (before.length > 1 && !i ? `${pair.productBName}: ${VERDICTS[pair.verdict]}. ${text}` : text)));
  return (
    <VerdictRow name={name} verdict={ORDER.find((word) => pairs.some(({ verdict }) => verdict === word))} lines={lines} aria-live="polite" action={<TakeOff label={`Remove ${name}`} onClick={onTakeOff} />}>
      {error && <ActionFeedback error onRetry={retry}>Could not check. Read both labels and jar test before mixing.</ActionFeedback>}
      {!data && !error && <ActionFeedback>Checking</ActionFeedback>}
    </VerdictRow>
  );
}

/** `pairs`: the answers for what else goes down on the same visit, shown in place of the rules on file. */
export default function MixWith({ product, products, lines, rules = [], pairs }) {
  const [added, setAdded] = useState([]);
  const tank = [product, ...added].map(({ id }) => id);
  const add = (picked) => setAdded([...added, products.find(({ id }) => id === picked)]);
  return (
    <RowCard title="Mix with">
      {tank.length < TANK_MAX && <li className="px-4 py-3">
        <ProductSelect label="Mix with" products={products.filter(({ id }) => !tank.includes(id))} lines={lines} value="" onChange={add} />
      </li>}
      {added.map((one, i) => <AddedRow key={one.id} product={one} before={tank.slice(0, i + 1)} onTakeOff={() => setAdded(added.filter((other) => other !== one))} />)}
      {!added.length && pairs && strictestFirst(pairs).map((pair) => <PairRow key={pair.productBId} id={product.id} pair={pair} />)}
      {!added.length && !pairs && rulesOf(product.id, rules).map((rule) => <VerdictRow key={rule.id} name={rule.other} verdict={rule.verdict} lines={withJarTest([rule.reason], rule)} />)}
    </RowCard>
  );
}
