// admin-ui-standard: v1
// Pricing > Margins > Price check: is each service priced too high, too low or about right, by size of home, and what
// customers said other companies charge (server/services/price-study.js, competitor-prices.js). Changes nothing.
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ActionFeedback, Button, Card, cn } from "../../components/ui";
import { BarRows, ChartSlides, Exhibit } from "../../components/dashboard/exhibits";
import PricingRow from "../../components/admin/PricingRow";
import { day } from "../../components/dashboard/slide-parts";
import { adminFetch } from "../../lib/adminFetch";
import { plural } from "./margin-heads";
import { costOfHigherPrices, nameOf, openedAndLost, wins } from "./price-check-heads";
import { requestReason } from "../../lib/requestReason";

const SHOWN = 5;
const VERDICTS = { high: "Too high", low: "Too low", right: "About right", unsure: "Not enough data" };
const UNITS = { per_month: " a month", per_quarter: " a quarter", per_year: " a year", per_application: " a visit", one_time: " one time" };
const dollars = (n) => `$${n.toLocaleString("en-US", { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`;
const priced = (n, per) => `${dollars(n)}${per === "month" ? " a month" : ""}`;

function Line({ name, from, value }) {
  return (
    <div className="flex items-baseline justify-between gap-3 px-4 py-1 text-14">
      <span className="min-w-0"><span className="text-ink-primary">{name}</span>{from && <span className="u-nums block text-ink-secondary">{from}</span>}</span>
      <span className="u-nums shrink-0 text-ink-primary">{value}</span>
    </div>
  );
}

function Numbers({ of: { price, usual, dearer, marginPct, targetPrice, openedALot, neverOpened }, per, targetPct }) {
  const from = (side) => plural(side.of, "estimate");
  return (
    <div>
      {price != null && <Line name="Middle price" value={priced(price, per)} />}
      {usual.of > 0 && <Line name="Won at the middle price or less" from={from(usual)} value={wins(usual)} />}
      {dearer.of > 0 && <Line name="Won at higher prices" from={from(dearer)} value={wins(dearer)} />}
      <Line name="Margin" from="Buyer, before office bills" value={marginPct == null ? "Too few visits" : `${Math.round(marginPct)}%`} />
      {targetPrice != null && <Line name={`Price for a ${targetPct}% margin`} value={priced(targetPrice, per)} />}
      {openedALot > 0 && <Line name="Lost after 5 or more opens" value={openedALot} />}
      {neverOpened > 0 && <Line name="Never opened, not counted" value={neverOpened} />}
    </div>
  );
}

function Row({ name, of, per, children }) {
  const [open, setOpen] = useState(false);
  const { decided, won, price, verdict } = of;
  const sure = verdict !== "unsure";
  const figure = <span className={cn("shrink-0 text-right", sure ? "text-16 font-semibold text-ink-primary" : "text-14 text-ink-secondary")}>{VERDICTS[verdict]}</span>;
  const facts = decided > 0 ? `${won} of ${decided} won, ${priced(price, per)}` : "None opened";
  return <PricingRow name={name} facts={facts} figure={figure} open={open} onToggle={() => setOpen(!open)}>{children}</PricingRow>;
}

function Service({ service, targetPct }) {
  const { per, sizes } = service;
  return (
    <Row name={nameOf(service)} of={service} per={per}>
      <div className="space-y-3 pb-4">
        <Numbers of={service} per={per} targetPct={targetPct} />
        <div className="pl-4">{sizes.map((size) => <Row key={size.key} name={size.name} of={size} per={per}><div className="pb-3"><Numbers of={size} per={per} targetPct={targetPct} /></div></Row>)}</div>
      </div>
    </Row>
  );
}

function Competitor({ told: { company, price, unit, service, day: on, ours, perMonth, customerId } }) {
  const body = (
    <>
      <span className="min-w-0">
        <span className="block break-words text-16 font-medium text-ink-primary">{company}</span>
        <span className="block text-ink-secondary">{[service, day(on)].filter(Boolean).join(", ")}</span>
      </span>
      <span className="u-nums shrink-0 text-right">
        <span className="block text-16 font-semibold text-ink-primary">{`${dollars(price)}${UNITS[unit] || ""}`}</span>
        {ours != null && perMonth != null && <span className="block text-ink-secondary">{unit === "per_month" ? `Ours ${dollars(ours)}` : `${dollars(perMonth)} a month, ours ${dollars(ours)}`}</span>}
      </span>
    </>
  );
  const look = "flex min-h-14 items-center justify-between gap-3 px-4 py-3 text-14";
  if (!customerId) return <div className={look}>{body}</div>;
  return <Link to={`/admin/customers?customerId=${encodeURIComponent(customerId)}`} className={cn(look, "no-underline hover:bg-[var(--surface-hover)] u-focus-ring")}>{body}</Link>;
}

function Competitors({ list }) {
  const [shown, setShown] = useState(SHOWN);
  return (
    <Card role="group" aria-label="Competitor prices" className="overflow-hidden">
      <p className="m-0 px-4 py-2 text-14 font-medium text-ink-secondary">Competitor prices</p>
      {!list.length && <p className="m-0 px-4 pb-3 text-14 text-ink-secondary">No customer has named one in 12 months</p>}
      {list.slice(0, shown).map((told, i) => <Competitor key={i} told={told} />)}
      {shown < list.length && <div className="py-2 text-center"><Button variant="ghost" onClick={() => setShown(list.length)}>Load</Button></div>}
    </Card>
  );
}

// What needs a look first, then the services with the most estimates.
const ORDER = { high: 0, low: 0, right: 1, unsure: 2 };
const byNeed = (a, b) => ORDER[a.verdict] - ORDER[b.verdict] || b.decided - a.decided;

function Study({ value: { services, competitors, targetPct, bundles, rareJobs } }) {
  const charts = [costOfHigherPrices(services), openedAndLost(services)].filter(Boolean);
  return (
    <div className="space-y-5">
      {charts.length > 0 && <ChartSlides label="Price check charts">{charts.map((chart) => <Exhibit key={chart.say} headline={chart}><BarRows rows={chart.rows} max={chart.max} /></Exhibit>)}</ChartSlides>}
      <Card role="group" aria-label="Services" className="overflow-hidden">
        <p className="m-0 px-4 py-2 text-14 font-medium text-ink-secondary">Last 12 months</p>
        {[...services].sort(byNeed).map((service) => <Service key={service.key} service={service} targetPct={targetPct} />)}
        {!services.length && <p className="m-0 px-4 pb-3 text-14 text-ink-secondary">No services to compare yet</p>}
        <div className="pb-3">
          {bundles > 0 && <Line name="Two or more services, not counted" value={bundles} />}
          {rareJobs > 0 && <Line name="Rare one-time jobs, not listed" value={rareJobs} />}
        </div>
      </Card>
      <Competitors list={competitors} />
    </div>
  );
}

export default function PriceCheck({ lastPriceRequest }) {
  const [attempt, setAttempt] = useState(0);
  const [{ value, error }, setAnswer] = useState({});
  useEffect(() => {
    let current = true;
    setAnswer({});
    lastPriceRequest.current // a price can still be on its way
      .then(() => adminFetch("/admin/job-costs/margins/price-check"))
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error(requestReason("", response.status)))))
      .then((next) => current && setAnswer({ value: next }))
      .catch(() => current && setAnswer({ error: true }));
    return () => { current = false; };
  }, [attempt, lastPriceRequest]);
  if (error) return <div className="space-y-3"><ActionFeedback error>The price check did not load.</ActionFeedback><Button onClick={() => setAttempt(attempt + 1)}>Retry</Button></div>;
  if (!value) return <ActionFeedback className="min-h-20">Loading price check…</ActionFeedback>;
  return <Study value={value} />;
}
